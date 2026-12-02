import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { AhpClient, RpcError } from '@microsoft/agent-host-protocol/client'
import type { AhpTransport, ServerRequestHandler, Subscription } from '@microsoft/agent-host-protocol/client'
import { compareProtocolVersions, MessageKind, sessionReducer, terminalReducer } from '@microsoft/agent-host-protocol'
import type {
  ActionEnvelope,
  ChatConfigChangedAction,
  ChatInputCompletedAction,
  ChatInputRequest,
  ChatInputResponseKind,
  ChatPendingMessageRemovedAction,
  ChatPendingMessageSetAction,
  ChatQueuedMessagesReorderedAction,
  ChatToolCallCompleteAction,
  ChatToolCallConfirmedAction,
  ChatToolCallResultConfirmedAction,
  ChatTurnCancelledAction,
  ChatTurnStartedAction,
  InitializeResult,
  MessageEmbeddedResourceAttachment,
  ModelSelection,
  PendingMessageKind,
  SessionActiveClientRemovedAction,
  SessionActiveClientSetAction,
  SessionInputRequest,
  SessionModelInfo,
  SessionState,
  SessionTitleChangedAction,
  Snapshot,
  TerminalState,
  ToolCallCancellationReason,
  ToolCallConfirmationReason,
} from '@microsoft/agent-host-protocol'
import type {
  AgentHostHistoryTransfer,
  AgentHostInputCompletion,
  AgentHostPendingMessageKind,
  AgentHostPendingMessageUpdate,
  AgentHostProtocolVersion,
  AgentHostTarget,
  AgentHostToolConfirmation,
  AgentHostView,
} from '../shared/agentHost'
import { agentHostProtocolVersions, MAX_SESSION_TITLE_LENGTH } from '../shared/agentHost'
import { chatContentSchema, chatSubmissionSchema } from '../shared/chatAttachments'
import type { ChatImageAttachment } from '../shared/chatAttachments'
import { projectChatSessionConfig, validateChatConfigPatch } from '../shared/agentHostChatConfig'
import type { ChatConfigScalar } from '../shared/agentHostChatConfig'
import { COLLABORATION_LIMITS, CollaborationError, RELAYED_COLLABORATION_SOURCE_KEY, taskContinuumCollaborationSendMetaSchema } from '../shared/sessionCollaboration'
import type { TaskContinuumCollaborationMeta } from '../shared/sessionCollaboration'
import { modelConfigErrors, sanitizeInheritedModelSelection } from '../shared/agentHostModelConfig'
import { AgentHostChatState, AgentHostHistoryCursorError } from './agentHostState'
import { agentHostDiagnosticChannel, logAgentHostDiagnostic } from './agentHostDiagnostics'
import type { AgentHostDiagnosticDetails, AgentHostDiagnosticEvent } from './agentHostDiagnostics'
import {
  agentHostInputCompletionSchema,
  agentHostKey,
  agentHostModelInfoSchema,
  agentHostModelSelectionSchema,
  agentHostPendingIdSchema,
  agentHostPendingKindSchema,
  agentHostPendingUpdateSchema,
  agentHostTargetSchema,
  agentHostTerminalIdSchema,
  agentHostToolConfirmationSchema,
  agentHostTurnIdRefSchema,
  requireAgentHostProtocolVersion,
} from './agentHostProtocol'
import { JsonFileSizeError, readJsonBounded, writeJsonAtomic, writeTextAtomic } from './shared/storage'
import { abortable } from './shared/abortable'
import { AGENT_HOST_LIMITS, AgentHostSizeLimitError, agentHostSizeLimit } from './agentHostLimits'
import {
  AgentHostInteractiveActionRejectedError,
  AgentHostTurnNotDispatchedError,
  DISPATCH_ACTION_RPC_METHOD,
  INTERACTIVE_ACTIONS_CAPABILITY,
  PENDING_RELAY_TOKEN_CAPABILITY,
  interactiveActionReceiptSchema,
  SUBMIT_TURN_METHOD,
  TURN_DELIVERY_CAPABILITY,
  turnDeliveryReceiptSchema,
} from './agentHostDelivery'
import type { InteractiveRejectionReason } from './agentHostDelivery'
import {
  AgentHostSnapshotSupersededError, SNAPSHOT_TRANSFER_LIMITS, SNAPSHOT_TRANSFER_METHODS, chatSnapshotCacheCapabilitySchema, chunkedSnapshotCapabilitySchema,
  historyContainsTurnResponseSchema, isAgentHostSnapshotSuperseded, pagedChatHistoryCapabilitySchema,
  receiveChunkedChatSnapshot, removePartialSnapshotFiles, snapshotHistoryPageSchema,
} from './agentHostSnapshotTransfer'
import type { ChunkedSnapshotCapability, SnapshotHistoryPage } from './agentHostSnapshotTransfer'
import type { NativeToolChannel } from './taskContinuumAgentHostTools'
import {
  PENDING_RELAY_RELEASED_METHOD, TOOL_RELAY_CAPABILITY, TOOL_RELAY_LIMITS, TOOL_RELAY_METHOD,
  pendingRelayReleasedSchema, toolRelayCapabilitySchema, toolRelayRequestSchema,
} from './taskContinuumToolRelay'
import type { ExecuteRelayedTool, RelayToolToCaller, ToolRelayResult } from './taskContinuumToolRelay'
import { taskContinuumToolFailure } from './taskContinuumTools'

export type AgentHostEvent =
  | { type: 'action'; envelope: ActionEnvelope; editProbeRemoval?: boolean }
  | {
      type: 'pending-relay-released'
      id: string
      serverSeq: number
      targetRelay?: RelayToolToCaller
      targetClientKey?: string
      relayToken?: string
    }
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'state' | 'history-progress' }
export function isAgentHostTurnBoundary(event: AgentHostEvent): boolean {
  return event.type === 'action' && ['chat/turnStarted', 'chat/turnComplete', 'chat/turnCancelled', 'chat/error', 'chat/turnResume'].includes(event.envelope.action.type)
}
const commandSchema = z.object({ id: z.uuid(), hash: z.string().regex(/^[a-f0-9]{64}$/), state: z.enum(['pending', 'uncertain', 'confirmed', 'failed', 'abandoned']) }).strict()
const ledgerSchema = z.object({ schemaVersion: z.literal(2), target: agentHostTargetSchema, commands: z.array(commandSchema).max(1000) }).strict()
const cacheSchema = z.discriminatedUnion('schemaVersion', [
  z.object({ schemaVersion: z.literal(2), target: agentHostTargetSchema, chat: z.unknown() }).strict(),
  z.object({ schemaVersion: z.literal(3), target: agentHostTargetSchema, chat: z.unknown(), history: snapshotHistoryPageSchema.optional() }).strict(),
])
type Command = z.infer<typeof commandSchema>
type ModelCatalog = Pick<SessionModelInfo, 'id' | 'name' | 'provider' | 'configSchema'>[]
const TURN_CONFIRMATION_TIMEOUT_MS = 15_000
const MAX_PENDING_CHAT_MESSAGES = 32
type InternalNativeActionGuard = {
  preservePendingRelayOnRemove?: boolean
  captureBeforeApply?: () => void
  onEcho(outcome: { ok: true } | { ok: false; error: Error }): void
}
type RemotePendingRelayTarget = {
  relay: RelayToolToCaller
  clientKey?: string
  relayToken?: string
}
type ActiveConnection = {
  client: AhpClient; clientId: string; abort: AbortController; traceId: string; toolCalls?: Set<string>
  remoteTurn?: { id: string; relay?: RelayToolToCaller }
  sentTurn?: { id: string; calls: Set<string>; running: number }
  remotePendingRelays?: Map<string, RelayToolToCaller>
  remotePendingRelayTargets?: Map<string, RemotePendingRelayTarget[]>
  sentPendingIds?: Set<string>
  sentPendingRelayTokens?: Map<string, string>
  seenOnStreamPendingIds?: Set<string>
  editProbePendingIds?: Set<string>
  unconfirmedPendingIds?: Set<string>
  recentServerDequeuedIds?: Set<string>
  inFlightNativePendingSets?: Map<string, Set<number>>
  lastPendingSetSeq?: Map<string, number>
  deferredRelayReleases?: Map<string, { serverSeq: number; relayToken?: string }[]>
  nativeActionGuards?: Map<number, InternalNativeActionGuard>
}

function scopedSessionInputNeeded(sessionState: SessionState | undefined, chatId: string): SessionInputRequest[] {
  return (sessionState?.inputNeeded ?? [])
    .filter((entry) => entry.chat === chatId && entry.kind !== 'toolClientExecution')
    .map((entry) => structuredClone(entry))
}

export class AgentHostConnection {
  private current?: ActiveConnection
  private opening?: Promise<void>
  private closed = false
  private connected = false
  private error?: string
  private cacheError?: string
  private lastSizeFailure?: AgentHostSizeLimitError
  private historyTransfer?: AgentHostHistoryTransfer
  private historyPage?: SnapshotHistoryPage
  private historyError?: string
  private historyGeneration = randomUUID()
  private historyLoading?: { active: ActiveConnection; promise: Promise<void>; counts: { sequence: number; delta: number }[] }
  private unverifiedCacheTurns = new Set<string>()
  private nativeHistoryLoading?: { active: ActiveConnection; promise: Promise<void> }
  private chat: AgentHostChatState
  private lastAcceptedChatSeq = -1
  private readonly snapshots = new Map<string, Snapshot>()
  private readonly listeners = new Set<(event: AgentHostEvent) => void>()
  private retainers = 0
  private readonly subscribing = new Set<string>()
  private readonly terminalSubscriptions = new Map<string, Subscription>()
  private readonly terminalRequests = new Map<string, Promise<Snapshot>>()
  private readonly terminalLeases = new Map<string, number>()
  private readonly terminalStatus = new Map<string, { state: 'loading' | 'error'; error?: string }>()
  private referencedTerminals = new Set<string>()
  private activeTerminals = new Set<string>()
  private commands: Command[] = []
  private loaded?: Promise<void>
  private writing: Promise<void> = Promise.resolve()
  private pendingMutationTail: Promise<void> = Promise.resolve()
  private sending = false
  private reviewing = false
  private retry?: ReturnType<typeof setTimeout>
  private heartbeat?: ReturnType<typeof setInterval>
  private failures = 0
  private readonly file: string
  private initialized?: InitializeResult & { protocolVersion: AgentHostProtocolVersion }
  private modelCatalog?: {
    active: ActiveConnection
    models?: ModelCatalog
    pending?: Promise<ModelCatalog>
    failed?: boolean
  }

  constructor(readonly target: AgentHostTarget, directory: string, private readonly transport: (signal: AbortSignal, traceId: string) => Promise<AhpTransport>,
    readonly isNative = false, private readonly executeRelayedTool?: ExecuteRelayedTool,
    private readonly confirmationTimeoutMs = TURN_CONFIRMATION_TIMEOUT_MS) {
    agentHostTargetSchema.parse(target)
    this.chat = new AgentHostChatState(target.chatId)
    this.file = join(directory, 'agent-host', createHash('sha256').update(agentHostKey(target)).digest('hex'))
  }

  private diagnose(event: AgentHostDiagnosticEvent, details: AgentHostDiagnosticDetails): void {
    logAgentHostDiagnostic(event, { target: this.target, ...details })
  }

  private updateHistoryProgress(progress: AgentHostHistoryTransfer | undefined): void {
    const phaseChanged = Boolean(progress) !== Boolean(this.historyTransfer)
    this.historyTransfer = progress
    this.emit({ type: phaseChanged ? 'state' : 'history-progress' })
  }

  get state(): AgentHostView['state'] { return this.connected ? 'connected' : this.opening ? 'connecting' : 'offline' }
  get isClosed(): boolean { return this.closed }
  get sizeLimitError(): AgentHostSizeLimitError | undefined { return this.lastSizeFailure }
  get historyEpoch(): string { return this.historyGeneration }
  get historyProgress(): AgentHostHistoryTransfer | undefined { return this.historyTransfer ? { ...this.historyTransfer } : undefined }
  get readOnly(): boolean { return this.initialized?._meta?.taskcontinuumCanSend === false || this.chat.sendState.readOnly }
  private get isGateway(): boolean { return !this.isNative && this.initialized?._meta?.taskcontinuumCanSend !== undefined }
  private get supportsInteractiveActions(): boolean {
    return !this.isGateway || this.initialized?._meta?.taskcontinuumInteractiveActions === INTERACTIVE_ACTIONS_CAPABILITY.taskcontinuumInteractiveActions
  }
  private get supportsPendingRelayTokens(): boolean {
    return !this.isGateway || this.initialized?._meta?.taskcontinuumPendingRelayTokens === PENDING_RELAY_TOKEN_CAPABILITY.taskcontinuumPendingRelayTokens
  }
  get title(): string | undefined { return this.chat.title || (this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined)?.title }
  get supportsNativeCollaborationSource(): boolean {
    const capability = this.initialized?._meta?.taskcontinuumCollaboration
    return typeof capability === 'object' && capability !== null && 'nativeSource' in capability && capability.nativeSource === true
  }

  nativeToolChannel(): NativeToolChannel | undefined {
    const active = this.current
    const state = this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined
    if (!this.isNative || !active || !state || !this.connected || !this.initialized
      || compareProtocolVersions(this.initialized.protocolVersion, '1.0.0') < 0) return undefined
    const dispatch = (channel: string, action: Parameters<AhpClient['dispatch']>[1]) => {
      if (this.current !== active || !this.connected || active.abort.signal.aborted) throw new Error('The native tool connection changed.')
      return active.client.dispatch(channel, action).clientSeq
    }
    return {
      clientId: active.clientId, state,
      claimCall: (key) => {
        if (this.current !== active || !this.connected) return false
        const calls = active.toolCalls ??= new Set()
        if (calls.has(key)) return false
        if (calls.size >= 2048) calls.delete(calls.values().next().value!)
        calls.add(key)
        return true
      },
      publish: (tools) => dispatch(this.target.sessionId, {
        type: 'session/activeClientSet' as SessionActiveClientSetAction['type'],
        activeClient: { clientId: active.clientId, displayName: 'TaskContinuum', tools },
      }),
      remove: () => {
        dispatch(this.target.sessionId, { type: 'session/activeClientRemoved' as SessionActiveClientRemovedAction['type'], clientId: active.clientId })
      },
      complete: (request, result) => {
        dispatch(request.chat, {
          type: 'chat/toolCallComplete' as ChatToolCallCompleteAction['type'],
          toolCallId: request.toolCall.toolCallId, turnId: request.turnId, result,
        })
      },
    }
  }

  nativeToolRoute(turnId: string): 'local' | RelayToolToCaller {
    const turn = this.chat.activeMessage
    const chat = this.nativeToolChannel()?.state.chats.find(({ resource }) => resource === this.target.chatId)
    if (!chat || chat.interactivity === 'read-only' || chat.interactivity === 'hidden'
      || this.readOnly || turn?.id !== turnId || turn.message.origin.kind !== MessageKind.User) {
      throw new CollaborationError('ACCESS_DENIED', 'This tool call is not from a live, writable chat turn.')
    }
    const remote = this.current?.remoteTurn
    if (remote?.id === turnId && remote.relay) return remote.relay
    const actor = turn.message._meta?.taskcontinuumActor
    if (remote?.id === turnId || actor !== undefined
      && !(typeof actor === 'object' && actor !== null && 'clientId' in actor && actor.clientId === this.target.owner.clientId)) {
      throw new CollaborationError('UNAVAILABLE', 'No live TaskContinuum connection can run tools for this remote turn. Update both devices if needed and start a new turn.')
    }
    return 'local'
  }

  closeToolRelay(relay: RelayToolToCaller): void {
    const turn = this.current?.remoteTurn
    if (turn?.relay === relay) turn.relay = undefined
    const pending = this.current?.remotePendingRelays
    if (pending) {
      for (const [key, candidate] of pending) {
        if (candidate === relay) pending.delete(key)
      }
    }
  }

  private async receiveRelayedTool(active: ActiveConnection, value: unknown): Promise<ToolRelayResult> {
    const accepted = toolRelayRequestSchema.safeParse(value)
    if (!accepted.success || Buffer.byteLength(JSON.stringify(value)) > COLLABORATION_LIMITS.maxToolRequestBytes) {
      return taskContinuumToolFailure(new CollaborationError('INVALID_REQUEST', ''))
    }
    const request = accepted.data
    if (active.sentTurn?.id !== request.turnId && (active.sentPendingIds?.size ?? 0) > 0 && request.channel === this.target.chatId) {
      try { await this.waitForTurn(request.turnId, active) } catch { /* fall through to authoritative check() */ }
    }
    const turn = active.sentTurn
    const execute = this.executeRelayedTool
    const check = () => {
      if (!execute || !turn || this.current !== active || !this.connected || active.abort.signal.aborted || this.readOnly
        || active.sentTurn !== turn || turn.id !== request.turnId || request.channel !== this.target.chatId) {
        throw new CollaborationError('ACCESS_DENIED', 'The tool call does not belong to a turn sent on this connection.')
      }
    }
    try { check() } catch (error) { return taskContinuumToolFailure(error) }
    if (!turn || !execute) return taskContinuumToolFailure(new CollaborationError('ACCESS_DENIED', ''))
    if (turn.calls.has(request.toolCallId)) return taskContinuumToolFailure(new CollaborationError('CONFLICT', 'This tool call was already received. It was not replayed.'))
    if (turn.running >= TOOL_RELAY_LIMITS.perSocket) return taskContinuumToolFailure(new CollaborationError('BUSY', ''))
    if (turn.calls.size >= 2048) turn.calls.delete(turn.calls.values().next().value!)
    turn.calls.add(request.toolCallId)
    turn.running++
    const deadline = AbortSignal.timeout(TOOL_RELAY_LIMITS.executionMs)
    const verify = async () => {
      deadline.throwIfAborted()
      check()
      if (this.chat.activeMessage?.id !== turn.id) throw new CollaborationError('ACCESS_DENIED', 'The originating chat turn is no longer active.')
    }
    try {
      if (this.chat.activeMessage?.id !== turn.id) await this.waitForTurn(turn.id, active)
      await verify()
      const result = await execute(request, verify)
      await verify()
      return result
    } catch (error) { return taskContinuumToolFailure(error) }
    finally { turn.running-- }
  }

  get hasActiveWork(): boolean {
    const send = this.chat.sendState
    return this.sending || this.reviewing || this.commands.some(command => command.state === 'pending' || command.state === 'uncertain')
      || Boolean(send.activeTurnId) || send.hasDraft || send.hasQueuedMessages
  }

  retain(): () => void {
    if (this.closed) throw new Error('Agent Host view is closed.')
    this.retainers++
    let released = false
    return () => {
      if (released) return
      released = true
      this.retainers--
    }
  }

  canEvict(options?: { allowRemoteChatActivity?: boolean; protectNativeEmptySession?: boolean }): boolean {
    if (this.closed || this.retainers > 0 || this.listeners.size > 0) return false
    if (this.opening !== undefined || this.historyLoading !== undefined || this.nativeHistoryLoading !== undefined) return false
    if (this.modelCatalog?.pending !== undefined || this.terminalRequests.size > 0 || this.terminalLeases.size > 0) return false
    if (this.sending || this.reviewing || this.commands.some((command) => command.state === 'pending' || command.state === 'uncertain')) return false
    if (options?.protectNativeEmptySession && this.connected) {
      const sessionState = this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined
      if (!this.chat.loaded || sessionState?.lifecycle === 'creating'
        || (this.chat.completedTurns === 0 && !this.chat.nativeHistoryCursor && !this.chat.sendState.activeTurnId)) return false
    }
    if (!options?.allowRemoteChatActivity && (this.hasActiveWork || this.activeTerminals.size > 0 || this.terminalSubscriptions.size > 0)) return false
    return true
  }

  get view(): AgentHostView {
    const chat = this.chat.value
    const sessionState = this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined
    const sessionConfig = projectChatSessionConfig(sessionState?.config)
    const inputNeeded = scopedSessionInputNeeded(sessionState, this.target.chatId)
    const pending = this.commands.find((command) => command.state === 'pending' || command.state === 'uncertain')
    const readOnly = this.readOnly
    const writableReady = this.connected && !readOnly && !pending && !this.sending
    const interactiveSupported = this.supportsInteractiveActions
    const hasPendingQueue = Boolean(chat?.queuedMessages?.length || chat?.steeringMessage)
    return { target: this.target, state: this.state, protocolVersion: this.initialized?.protocolVersion,
      ...(sessionState?.title ? { sessionTitle: sessionState.title } : {}),
      ...(sessionConfig ? { sessionConfig } : {}),
      ...(inputNeeded.length ? { inputNeeded } : {}),
      chat,
      ...(this.historyTransfer ? { historyTransfer: { ...this.historyTransfer } } : {}),
      ...(this.historyPage || this.chat.nativeHistoryCursor ? { history: {
        hasMore: Boolean(this.historyPage?.beforeTurnId || this.chat.nativeHistoryCursor),
        loadedTurns: this.chat.completedTurns,
        totalTurns: this.historyPage?.totalTurns,
        loading: this.current !== undefined && (this.historyLoading?.active === this.current || this.nativeHistoryLoading?.active === this.current),
        ...(this.historyError ? { error: this.historyError } : {}),
      } } : {}),
      terminals: Object.fromEntries([...this.snapshots].filter(([resource]) => this.referencedTerminals.has(resource)).map(([resource, snapshot]) => [resource, structuredClone(snapshot.state) as TerminalState])),
      terminalStatus: Object.fromEntries([...this.terminalStatus].filter(([resource]) => this.referencedTerminals.has(resource)).map(([resource, status]) => [resource, { ...status }])),
      canSend: writableReady && !chat?.activeTurn && !chat?.draft?.text && !chat?.draft?.attachments?.length && !hasPendingQueue,
      canSteer: writableReady && interactiveSupported && Boolean(chat?.activeTurn),
      canQueue: writableReady && interactiveSupported && Boolean(chat?.activeTurn || hasPendingQueue),
      supportsInteractiveActions: interactiveSupported,
      readOnly,
      error: [this.error, this.cacheError].filter(Boolean).join(' ') || undefined, ...(pending ? { pendingTurn: { id: pending.id, state: pending.state as 'pending' | 'uncertain' } } : {}) }
  }

  private chunkedSnapshotCapability(): ChunkedSnapshotCapability | undefined {
    const parsed = chunkedSnapshotCapabilitySchema.safeParse(this.initialized?._meta?.taskcontinuumChunkedChatSnapshot)
    return parsed.success ? parsed.data : undefined
  }

  private get pagedHistory(): boolean {
    return pagedChatHistoryCapabilitySchema.safeParse(this.initialized?._meta?.taskcontinuumPagedChatHistory).success
  }

  private requestExtension(active: ActiveConnection, method: string, params: Record<string, unknown>): Promise<unknown> {
    return active.client.request(method as Parameters<AhpClient['request']>[0], params as never)
  }

  private runPendingMutation<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.pendingMutationTail
    let release!: () => void
    this.pendingMutationTail = new Promise<void>((resolve) => { release = resolve })
    return previous.then(operation).finally(release)
  }

  private pruneInactivePendingRelays(active: ActiveConnection): void {
    const chatValue = this.chat.value
    const liveIds = new Set<string>((chatValue?.queuedMessages ?? []).map((item) => item.id))
    if (chatValue?.steeringMessage?.id) liveIds.add(chatValue.steeringMessage.id)
    for (const probeId of active.editProbePendingIds ?? []) liveIds.add(probeId)
    for (const unconfirmedId of active.unconfirmedPendingIds ?? []) liveIds.add(unconfirmedId)
    for (const dequeuedId of active.recentServerDequeuedIds ?? []) liveIds.add(dequeuedId)
    // Only reclaim IDs that were seen on the stream, are absent from the queue, and are neither temporarily invisible (`editProbePendingIds`)
    // nor awaiting an unconfirmed delayed echo (`unconfirmedPendingIds`).
    if (active.sentPendingIds) {
      for (const candidateId of [...active.sentPendingIds]) {
        if (active.seenOnStreamPendingIds?.has(candidateId) && !liveIds.has(candidateId)) {
          active.sentPendingIds.delete(candidateId)
          active.sentPendingRelayTokens?.delete(candidateId)
          active.seenOnStreamPendingIds.delete(candidateId)
        }
      }
    }
    if (active.remotePendingRelays) {
      for (const candidateId of [...active.remotePendingRelays.keys()]) {
        if (active.seenOnStreamPendingIds?.has(candidateId) && !liveIds.has(candidateId)) {
          active.remotePendingRelays.delete(candidateId)
          active.remotePendingRelayTargets?.delete(candidateId)
          active.seenOnStreamPendingIds.delete(candidateId)
        }
      }
    }
  }

  private releaseConfirmedRemovedRelay(active: ActiveConnection, id: string): void {
    const inFlightForId = active.inFlightNativePendingSets?.get(id)?.size ?? 0
    if (
      this.current !== active
      || !this.connected
      || inFlightForId > 0
      || this.chat.findPendingMessage(id)
      || this.chat.hasConsumedPendingMessage(id)
    ) {
      return
    }
    const deletedSent = Boolean(active.sentPendingIds?.delete(id))
    const deletedRemote = Boolean(active.remotePendingRelays?.delete(id))
    const deletedSeen = Boolean(active.seenOnStreamPendingIds?.delete(id))
    const deletedProbe = Boolean(active.editProbePendingIds?.delete(id))
    const deletedUnconfirmed = Boolean(active.unconfirmedPendingIds?.delete(id))
    active.sentPendingRelayTokens?.delete(id)
    const targets = [...(active.remotePendingRelayTargets?.get(id) ?? [])]
    active.remotePendingRelayTargets?.delete(id)
    active.lastPendingSetSeq?.delete(id)
    const hadTrackedRelay = deletedSent || deletedRemote || deletedSeen || deletedProbe || deletedUnconfirmed
    if (hadTrackedRelay && this.isNative) {
      for (const target of targets) {
        this.emit({
          type: 'pending-relay-released',
          id,
          serverSeq: this.lastAcceptedChatSeq,
          targetRelay: target.relay,
          ...(target.clientKey ? { targetClientKey: target.clientKey } : {}),
          ...(target.relayToken ? { relayToken: target.relayToken } : {}),
        })
      }
    }
  }

  private applyPendingRelayRelease(active: ActiveConnection, id: string, serverSeq: number, relayToken?: string): void {
    if (this.current !== active) return
    const currentToken = active.sentPendingRelayTokens?.get(id)
    if (relayToken !== undefined && currentToken !== undefined && currentToken !== relayToken) {
      return
    }
    if (this.chat.lastSequence < serverSeq) {
      active.deferredRelayReleases ??= new Map()
      if (!active.deferredRelayReleases.has(id) && active.deferredRelayReleases.size >= MAX_PENDING_CHAT_MESSAGES * 4) {
        active.deferredRelayReleases.delete(active.deferredRelayReleases.keys().next().value!)
      }
      const list = active.deferredRelayReleases.get(id) ?? []
      if (list.length < 8) {
        list.push({ serverSeq, ...(relayToken ? { relayToken } : {}) })
        active.deferredRelayReleases.set(id, list)
      }
      return
    }
    const lastSetSeq = active.lastPendingSetSeq?.get(id) ?? -1
    const matchesRegistration = relayToken !== undefined
      ? currentToken === relayToken
      : lastSetSeq <= serverSeq && !this.chat.findPendingMessage(id) && !this.chat.hasConsumedPendingMessage(id)
    if (matchesRegistration && !this.chat.hasConsumedPendingMessage(id)) {
      active.sentPendingIds?.delete(id)
      active.sentPendingRelayTokens?.delete(id)
      active.seenOnStreamPendingIds?.delete(id)
      active.editProbePendingIds?.delete(id)
      active.unconfirmedPendingIds?.delete(id)
      active.lastPendingSetSeq?.delete(id)
    }
  }

  private receivePendingRelayReleased(active: ActiveConnection, value: unknown): { ok: true } {
    const parsed = pendingRelayReleasedSchema.safeParse(value)
    if (parsed.success && parsed.data.channel === this.target.chatId) {
      this.applyPendingRelayRelease(active, parsed.data.id, parsed.data.serverSeq, parsed.data.relayToken)
    }
    return { ok: true }
  }

  private async dispatchNativeConfirmedChatAction(
    active: ActiveConnection,
    action: Parameters<AhpClient['dispatch']>[1],
    options?: { preservePendingRelayOnRemove?: boolean; captureBeforeApply?: () => void },
  ): Promise<void> {
    let clientSeq = -1
    let settled = false
    let settle!: { resolve(): void; reject(error: Error): void }
    const confirmed = new Promise<void>((resolve, reject) => { settle = { resolve, reject } })
    const finish = (outcome: { ok: true } | { ok: false; error: Error }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unlisten()
      if (clientSeq > 0) active.nativeActionGuards?.delete(clientSeq)
      if (outcome.ok) settle.resolve()
      else settle.reject(outcome.error)
    }
    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: clientSeq > 0
          ? new AgentHostInteractiveActionRejectedError('unconfirmed')
          : new Error('The Agent Host did not confirm the chat action in time.'),
      })
    }, this.confirmationTimeoutMs)
    timer.unref?.()
    const unlisten = this.listen(() => {
      if (this.current !== active || !this.connected) {
        finish({
          ok: false,
          error: clientSeq > 0
            ? new AgentHostInteractiveActionRejectedError('unconfirmed')
            : new Error('Disconnected before the Agent Host confirmed the chat action.'),
        })
      }
    })
    try {
      clientSeq = active.client.dispatch(this.target.chatId, action).clientSeq
      if (action.type === 'chat/pendingMessageSet') {
        const setId = (action as ChatPendingMessageSetAction).id
        active.inFlightNativePendingSets ??= new Map()
        let seqs = active.inFlightNativePendingSets.get(setId)
        if (!seqs) {
          seqs = new Set()
          active.inFlightNativePendingSets.set(setId, seqs)
        }
        seqs.add(clientSeq)
      }
      active.nativeActionGuards ??= new Map()
      active.nativeActionGuards.set(clientSeq, {
        preservePendingRelayOnRemove: options?.preservePendingRelayOnRemove,
        captureBeforeApply: options?.captureBeforeApply,
        onEcho: finish,
      })
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error : new Error(String(error)) })
    }
    await confirmed
  }

  private async dispatchInteractiveChatAction(
    active: ActiveConnection,
    action: Parameters<AhpClient['dispatch']>[1],
    options?: { expectedTurnId?: string; relayToken?: string; captureBeforeApply?: () => void },
  ): Promise<void> {
    if (this.isGateway) {
      if (!this.supportsInteractiveActions) {
        throw new AgentHostInteractiveActionRejectedError('unsupported')
      }
      let rawReceipt: unknown
      try {
        rawReceipt = await abortable(
          this.requestExtension(active, DISPATCH_ACTION_RPC_METHOD, {
            version: 2,
            channel: this.target.chatId,
            action,
            ...(options?.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}),
            ...(options?.relayToken && this.supportsPendingRelayTokens ? { relayToken: options.relayToken } : {}),
          }),
          AbortSignal.timeout(this.confirmationTimeoutMs),
        )
      } catch (rpcError) {
        throw new AgentHostInteractiveActionRejectedError('unconfirmed', { cause: rpcError })
      }
      const receipt = interactiveActionReceiptSchema.parse(rawReceipt)
      if (receipt.status === 'rejected') {
        throw new AgentHostInteractiveActionRejectedError(receipt.reason)
      }
      return
    }
    await this.dispatchNativeConfirmedChatAction(active, action, { captureBeforeApply: options?.captureBeforeApply })
  }

  historySnapshot(beforeTurnId?: string): ReturnType<AgentHostChatState['historySnapshot']> {
    if (!this.connected || !this.chat.loaded) throw new Error('This Agent Host channel is unavailable.')
    if (this.historyPage?.beforeTurnId) throw new Error('A partial remote history cannot be exported as complete owner history.')
    return this.chat.historySnapshot(beforeTurnId)
  }

  async ensureEarlierHistory(epoch: string, beforeTurnId: string): Promise<void> {
    if (epoch !== this.historyEpoch) throw new AgentHostSnapshotSupersededError()
    const active = this.current
    if (!active || !this.connected) throw new Error('The original Agent Host is offline.')
    if (this.chat.oldestTurnId === beforeTurnId && this.chat.nativeHistoryCursor) await this.fetchNativeHistory(active)
    if (this.current !== active || epoch !== this.historyEpoch) throw new AgentHostSnapshotSupersededError()
  }

  async fetchHistory(cursor?: string): Promise<void> {
    const active = this.current
    if (!active || !this.connected) throw new Error('The original Agent Host is offline.')
    if (cursor !== undefined && cursor !== this.chat.nativeHistoryCursor) throw new Error('The native history cursor changed. Reconnect before loading it.')
    await this.fetchNativeHistory(active)
  }

  private fetchNativeHistory(active: ActiveConnection): Promise<void> {
    if (this.nativeHistoryLoading?.active === active) return this.nativeHistoryLoading.promise
    const cursor = this.chat.nativeHistoryCursor
    if (!cursor) throw new Error('The native Agent Host has no earlier history cursor.')
    const previousCount = this.chat.completedTurns
    let notify!: () => void
    let timer: ReturnType<typeof setTimeout>
    const updated = new Promise<void>((resolve, reject) => {
      notify = () => {
        if (this.current !== active || this.chat.nativeHistoryCursor !== cursor || this.chat.completedTurns !== previousCount) resolve()
      }
      timer = setTimeout(() => reject(new Error('The native Agent Host did not publish the requested history page.')), 60000)
      timer.unref()
    })
    const unlisten = this.listen(notify)
    const operation = Promise.all([active.client.request('fetchTurns', { channel: this.target.chatId, cursor }), updated])
      .then(() => {
        if (this.current !== active || !this.connected) throw new Error('The connection changed while loading native history.')
      }).finally(() => {
        clearTimeout(timer)
        unlisten()
        if (this.nativeHistoryLoading?.promise === operation) this.nativeHistoryLoading = undefined
      })
    this.nativeHistoryLoading = { active, promise: operation }
    return operation
  }

  private async originalHasTurn(id: string, active: ActiveConnection): Promise<boolean> {
    if (this.current !== active) throw new Error('The connection changed while checking original history.')
    if (this.historyPage && this.pagedHistory) {
      const found = historyContainsTurnResponseSchema.parse(await this.requestExtension(active, SNAPSHOT_TRANSFER_METHODS.containsTurn, {
        channel: this.target.chatId, turnId: id,
      }))
      if (this.current !== active || found.epoch !== this.historyPage.epoch) throw new Error('The original history changed while checking delivery. Reconnect before reviewing it.')
      if (found.found) this.unverifiedCacheTurns.delete(id)
      return found.found
    }
    if (this.chat.hasTurn(id)) return true
    while (this.chat.nativeHistoryCursor && !this.chat.hasTurn(id)) await this.fetchNativeHistory(active)
    if (this.current !== active) throw new Error('The connection changed while checking original history.')
    return this.chat.hasTurn(id)
  }

  async containsTurn(id: string): Promise<boolean> {
    z.uuid().parse(id)
    const active = this.current
    if (!active || !this.connected) throw new Error('The original Agent Host is offline.')
    return this.originalHasTurn(id, active)
  }

  loadHistory(): Promise<void> {
    const active = this.current
    if (!active || !this.connected) throw new Error('Reconnect to the original Agent Host before loading earlier history.')
    if (this.historyLoading?.active === active) return this.historyLoading.promise
    const beforeTurnId = this.historyPage?.beforeTurnId
    if (!beforeTurnId && !this.chat.nativeHistoryCursor) throw new Error('No earlier history remains to load.')
    const epoch = this.historyPage?.epoch
    const capability = this.chunkedSnapshotCapability()
    const pageFile = `${this.file}.history-${active.traceId}`
    const started = performance.now()
    this.historyError = undefined
    this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'begin', channel: 'chat', step: 'snapshot' })
    const operation: Promise<void> = Promise.resolve().then(async () => {
      try {
        if (beforeTurnId && epoch && capability && this.pagedHistory) {
          const received = await receiveChunkedChatSnapshot({
            baseFilePath: pageFile, target: this.target, subscribe: false, signal: active.abort.signal,
            capability, history: { before: { epoch, turnId: beforeTurnId } },
            request: (method, params) => this.requestExtension(active, method, params),
            onProgress: (progress) => {
              if (this.current !== active) return
              this.updateHistoryProgress(progress && { ...progress, kind: 'earlier' })
            },
            onChunkSaved: () => { if (this.current === active) this.failures = 0 },
          })
          if (this.current !== active || this.historyPage?.epoch !== epoch || this.historyPage.beforeTurnId !== beforeTurnId
            || !received.history) throw new AgentHostSnapshotSupersededError()
          const loading = this.historyLoading
          if (!loading || loading.active !== active) throw new AgentHostSnapshotSupersededError()
          this.chat.prependHistory(received.snapshot, beforeTurnId)
          this.historyPage = {
            ...received.history,
            ...(received.history.totalTurns !== undefined ? {
              totalTurns: received.history.totalTurns + loading.counts.filter((item) => item.sequence > received.snapshot.fromSeq).reduce((total, item) => total + item.delta, 0),
            } : {}),
          }
          this.refreshTerminals()
          this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'ok', channel: 'chat', step: 'snapshot',
            elapsedMs: performance.now() - started, bytes: received.totalBytes, count: received.chunksTransferred })
        } else {
          await this.fetchNativeHistory(active)
          this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'ok', channel: 'chat', step: 'snapshot', elapsedMs: performance.now() - started })
        }
      } catch (error) {
        this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'error', channel: 'chat', step: 'snapshot', elapsedMs: performance.now() - started, error })
        if (this.current === active) {
          this.historyError = error instanceof Error ? error.message : 'Earlier history could not be loaded. Retry when the owner is available.'
          if (isAgentHostSnapshotSuperseded(error) || error instanceof AgentHostHistoryCursorError) this.offline(active, 'stream-error', error)
        }
        throw error
      } finally {
        if (beforeTurnId) await removePartialSnapshotFiles(pageFile)
        if (this.historyLoading?.promise === operation) this.historyLoading = undefined
        if (this.current === active) {
          this.historyTransfer = undefined
          this.emit({ type: 'state' })
        }
      }
    })
    this.historyLoading = { active, promise: operation, counts: [] }
    this.emit({ type: 'state' })
    return operation
  }

  get handshake(): InitializeResult {
    if (!this.initialized || !this.connected) throw new Error('Agent Host is offline.')
    return { protocolVersion: this.initialized.protocolVersion, serverSeq: Math.max(0, this.chat.lastSequence, ...[...this.snapshots.values()].map((snapshot) => snapshot.fromSeq)), snapshots: [], terminalCommandPrefix: this.initialized.terminalCommandPrefix }
  }

  snapshot(resource: string): Snapshot {
    if (resource === this.target.chatId) {
      if (!this.connected || !this.chat.loaded) throw new Error('This Agent Host channel is unavailable.')
      return this.chat.toSnapshot()!
    }
    const snapshot = this.snapshots.get(resource)
    if (!this.connected || !snapshot) throw new Error('This Agent Host channel is unavailable.')
    if (resource === this.target.sessionId) {
      const state = snapshot.state as SessionState
      const config = projectChatSessionConfig(state.config)
      const inputNeeded = scopedSessionInputNeeded(state, this.target.chatId)
      return { ...snapshot, state: { provider: state.provider, title: state.title, lifecycle: state.lifecycle, status: state.status,
        activeClients: [], chats: structuredClone(state.chats.filter((chat) => chat.resource === this.target.chatId)), defaultChat: this.target.chatId,
        ...(config ? { config } : {}),
        ...(inputNeeded.length ? { inputNeeded } : {}),
        ...(state.workingDirectories ? { workingDirectories: structuredClone(state.workingDirectories) } : {}) } }
    }
    return structuredClone(snapshot)
  }

  allowedChannel(resource: string): boolean { return resource === this.target.sessionId || resource === this.target.chatId || this.referencedTerminals.has(resource) }

  isActiveTerminal(resource: string): boolean { return this.activeTerminals.has(resource) }

  retainTerminal(resource: string): void {
    if (!agentHostTerminalIdSchema.safeParse(resource).success || !this.allowedChannel(resource)) throw new Error('Channel not authorized.')
    this.terminalLeases.set(resource, (this.terminalLeases.get(resource) ?? 0) + 1)
  }

  releaseTerminal(resource: string): void {
    const count = this.terminalLeases.get(resource)
    if (!count) return
    if (count > 1) { this.terminalLeases.set(resource, count - 1); return }
    this.terminalLeases.delete(resource)
    if (!this.activeTerminals.has(resource) && !this.terminalRequests.has(resource)) this.stopTerminal(resource)
  }

  async terminal(resource: string, retry = false): Promise<Snapshot> {
    await this.open()
    if (!agentHostTerminalIdSchema.safeParse(resource).success || !this.allowedChannel(resource)) throw new Error('Channel not authorized.')
    const active = this.current
    if (!active || !this.connected) throw new Error('Agent Host is offline.')
    const pending = this.terminalRequests.get(resource)
    if (pending) return pending
    const cached = this.terminalSubscriptions.has(resource) ? this.snapshots.get(resource) : undefined
    if (cached) return structuredClone(cached)
    if (this.terminalStatus.get(resource)?.state === 'error' && !retry) throw new Error('Terminal output is unavailable. Retry manually.')
    this.terminalStatus.set(resource, { state: 'loading' })
    this.emit({ type: 'state' })
    const operation = this.subscribe(resource, active).then(() => {
        if (this.current !== active || !this.connected) throw new Error('Agent Host connection changed.')
        return this.snapshot(resource)
      }).catch((error: unknown) => {
        if (this.current === active && this.allowedChannel(resource)) {
          this.terminalStatus.set(resource, { state: 'error', error: 'The owner Host could not load this terminal output. Retry manually.' })
          this.emit({ type: 'state' })
        }
        throw error
      }).finally(() => {
        if (this.terminalRequests.get(resource) === operation) this.terminalRequests.delete(resource)
        if (this.current === active) {
          if (this.terminalStatus.get(resource)?.state === 'loading') this.terminalStatus.delete(resource)
          if (!this.terminalLeases.has(resource) && !this.activeTerminals.has(resource)) this.stopTerminal(resource)
          this.emit({ type: 'state' })
        }
      })
    this.terminalRequests.set(resource, operation)
    return operation
  }

  listen(listener: (event: AgentHostEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener); if (!this.listeners.size) { clearTimeout(this.retry); this.retry = undefined } }
  }

  private emit(event: AgentHostEvent): void { for (const listener of this.listeners) listener(event) }

  private load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const saved = ledgerSchema.parse(await readJsonBounded(`${this.file}.commands.json`))
        if (agentHostKey(saved.target) !== agentHostKey(this.target)) throw new Error('Identity changed.')
        this.commands = saved.commands.map((command) => command.state === 'pending' ? { ...command, state: 'uncertain' } : command)
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Agent Host delivery records are unreadable. No message was sent.') }
      try {
        const saved = cacheSchema.parse(await readJsonBounded(`${this.file}.cache.json`, AGENT_HOST_LIMITS.cacheBytes))
        if (agentHostKey(saved.target) !== agentHostKey(this.target)) throw new Error('Cached chat identity changed.')
        const chat = new AgentHostChatState(this.target.chatId)
        chat.snapshot(saved.chat as Snapshot)
        const history = saved.schemaVersion === 3 ? saved.history : undefined
        if (history?.beforeTurnId && history.beforeTurnId !== chat.oldestTurnId) throw new Error('The cached history page boundary changed.')
        this.chat = chat
        this.historyPage = history
        this.refreshTerminals()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        const failure = error instanceof JsonFileSizeError ? new AgentHostSizeLimitError('cache', error.limitBytes, error.actualBytes) : error
        this.cacheError = agentHostSizeLimit(failure)?.message ?? 'Offline chat history could not be read. Reconnect to the original Host to restore history.'
        this.diagnose('connection.cache', { status: 'error', step: 'load', error: failure })
      }
    })()
    return this.loaded
  }

  private save(): Promise<void> {
    const ledger = ledgerSchema.parse({ schemaVersion: 2, target: this.target, commands: this.commands })
    const operation = this.writing.then(() => writeJsonAtomic(`${this.file}.commands.json`, ledger))
    this.writing = operation.catch(() => undefined)
    return operation
  }

  async open(): Promise<void> {
    if (this.closed) throw new Error('Agent Host view is closed.')
    if (this.connected) return
    if (this.opening) return this.opening
    clearTimeout(this.retry)
    this.retry = undefined
    this.lastSizeFailure = undefined
    const traceId = randomUUID()
    const started = performance.now()
    this.diagnose('connection.open', { traceId, status: 'begin', step: 'load' })
    const operation = (async () => {
      try { await this.load() }
      catch (error) {
        this.diagnose('connection.open', { traceId, status: 'error', step: 'load', elapsedMs: performance.now() - started, error })
        throw error
      }
      this.diagnose('connection.open', { traceId, status: 'ok', step: 'load', elapsedMs: performance.now() - started })
      if (this.closed) throw new Error('Agent Host view is closed.')
      const abort = new AbortController()
      let active: typeof this.current
      let step: NonNullable<AgentHostDiagnosticDetails['step']> = 'transport'
      let stepStarted = performance.now()
      const advance = (next: NonNullable<AgentHostDiagnosticDetails['step']>) => {
        this.diagnose('connection.open', { traceId, status: 'ok', step, elapsedMs: performance.now() - stepStarted })
        step = next
        stepStarted = performance.now()
      }
      try {
        const client = new AhpClient(await this.transport(abort.signal, traceId), { requestTimeoutMs: 60000, subscriptionBuffer: 4096 })
        const opened: ActiveConnection = { client, clientId: randomUUID(), abort, traceId }
        active = opened
        if (this.closed) { abort.abort(); await client.shutdown(); throw new Error('Agent Host view is closed.') }
        advance('initialize')
        this.current = active
        this.modelCatalog = undefined
        if (this.executeRelayedTool) {
          // The SDK handles extension methods at runtime; its type map only includes standard AHP methods.
          const handleTool = async (method: string, value: unknown) => {
            if (method === PENDING_RELAY_RELEASED_METHOD) {
              return this.receivePendingRelayReleased(opened, value)
            }
            if (method !== TOOL_RELAY_METHOD) throw new RpcError(-32601, 'Unsupported TaskContinuum reverse request.')
            return this.receiveRelayedTool(opened, value)
          }
          client.setServerRequestHandler(handleTool as ServerRequestHandler)
        }
        client.connect()
        const clientInfo = { name: 'TaskContinuum', version: '1', ...TOOL_RELAY_CAPABILITY, ...PENDING_RELAY_TOKEN_CAPABILITY }
        const initialized = await client.request('initialize', { channel: 'ahp-root://', clientId: active.clientId, protocolVersions: [...agentHostProtocolVersions],
          ...(this.executeRelayedTool ? { clientInfo } : {}) })
        this.initialized = { ...initialized, protocolVersion: requireAgentHostProtocolVersion(initialized.protocolVersion) }
        advance('session')
        this.snapshots.clear()
        this.subscribing.clear()
        this.terminalSubscriptions.clear()
        this.terminalRequests.clear()
        this.terminalStatus.clear()
        this.referencedTerminals.clear()
        this.activeTerminals.clear()
        await this.subscribe(this.target.sessionId, active)
        if (this.current === active && this.error !== undefined) {
          this.error = undefined
          this.emit({ type: 'state' })
        }
        advance('chat')
        await this.subscribe(this.target.chatId, active, true)
        advance('reconcile')
        if (this.current !== active || abort.signal.aborted) throw new Error('Agent Host connection changed.')
        this.connected = true
        this.failures = 0
        this.error = undefined
        await this.reconcile(true)
        this.emit({ type: 'state' })
        this.discoverActiveTerminals()
        this.heartbeat = setInterval(() => {
          const sent = performance.now()
          void client.ping().then(() => {
            if (this.current === active) this.diagnose('connection.heartbeat', { traceId, status: 'ok', elapsedMs: performance.now() - sent })
          }).catch((error: unknown) => {
            this.diagnose('connection.heartbeat', { traceId, status: 'error', elapsedMs: performance.now() - sent, error })
            this.offline(active!, 'heartbeat-failed')
          })
        }, 15000)
        this.heartbeat.unref()
        void (async () => { for await (const state of client.stateChanges()) if (state.status === 'closed') this.offline(active!, 'transport-closed') })()
        advance('response')
        this.diagnose('connection.open', { traceId, status: 'ok', step: 'response', elapsedMs: performance.now() - started })
      } catch (error) {
        this.diagnose('connection.open', { traceId, status: 'error', step, elapsedMs: performance.now() - stepStarted, error })
        if (active) { this.offline(active, 'stream-error', error); await active.client.shutdown() }
        else abort.abort()
        this.lastSizeFailure = agentHostSizeLimit(error) ?? this.lastSizeFailure
        this.error = this.lastSizeFailure?.message ?? 'Agent Host is unavailable, unsupported, or no longer authorized. No session was created and no message was replayed.'
        this.emit({ type: 'state' })
        this.scheduleRecovery()
        throw error
      }
    })()
    this.opening = operation
    try { await operation } finally { this.opening = undefined; this.emit({ type: 'state' }) }
  }

  private async subscribe(resource: string, active: NonNullable<typeof this.current>, freshChat = false): Promise<void> {
    if (this.subscribing.has(resource)) return
    const channel = agentHostDiagnosticChannel(resource, this.target)
    const started = performance.now()
    this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'begin', channel })
    if (!this.allowedChannel(resource)) {
      const error = new Error('This channel does not belong to the linked chat.')
      this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'error', channel, elapsedMs: performance.now() - started, error })
      throw error
    }
    this.subscribing.add(resource)
    try {
      const chunkedCapability = resource === this.target.chatId ? this.chunkedSnapshotCapability() : undefined
      if (chunkedCapability) {
        const subscription = active.client.attachSubscription(resource)
        let activatedOnServer = false
        try {
          const cacheSupported = chatSnapshotCacheCapabilitySchema.safeParse(this.initialized?._meta?.taskcontinuumChatSnapshotCache).success
          const cachedSnapshot = this.chat.loaded
            ? this.pagedHistory ? this.chat.historySnapshot().snapshot : this.chat.toSnapshot()
            : undefined
          const received = await receiveChunkedChatSnapshot({
            baseFilePath: this.file,
            target: this.target,
            subscribe: true,
            signal: active.abort.signal,
            capability: chunkedCapability,
            ...(this.pagedHistory ? { history: {} } : {}),
            ...(cachedSnapshot ? { cachedSnapshot } : {}),
            cacheValidation: cacheSupported,
            request: (method, params) => this.requestExtension(active, method, params),
            onProgress: (progress) => {
              if (this.current !== active) return
              this.updateHistoryProgress(progress && { ...progress, ...(this.pagedHistory ? { kind: 'recent' as const } : {}) })
            },
            onChunkSaved: () => {
              if (this.current === active) this.failures = 0
            },
          })
          activatedOnServer = true
          if (this.current !== active) {
            this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'closed', channel, reason: 'transport-closed', elapsedMs: performance.now() - started })
            return
          }
          this.acceptSnapshot(received.snapshot, freshChat, received.history)
          if (cachedSnapshot) this.diagnose('connection.cache', {
            traceId: active.traceId, status: 'ok', step: 'cache', reason: received.fromCache ? 'cache-hit' : 'cache-miss',
          })
          this.diagnose('connection.subscribe', {
            traceId: active.traceId, status: 'ok', channel, elapsedMs: performance.now() - started,
            bytes: received.totalBytes, count: received.chunksTransferred,
          })
          void this.pump(subscription, active, resource)
        } catch (error) {
          await subscription.close()
          if (activatedOnServer && this.current === active) {
            try { await active.client.unsubscribe(resource) }
            catch (failure) { this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'error', channel, step: 'response', error: failure }) }
          }
          throw error
        } finally {
          if (this.current !== active || !this.subscribing.has(resource)) await subscription.close()
        }
        return
      }
      const { result, subscription } = await active.client.subscribe(resource, { delivery: { maxLatencyMs: 25 } })
      try {
        if (this.current !== active) {
          this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'closed', channel, reason: 'transport-closed', elapsedMs: performance.now() - started })
          return
        }
        if (!result.snapshot || result.snapshot.resource !== resource) throw new Error('Agent Host did not return the requested snapshot.')
        this.acceptSnapshot(result.snapshot, freshChat)
        if (resource === this.target.chatId) void removePartialSnapshotFiles(this.file)
        if (agentHostTerminalIdSchema.safeParse(resource).success) this.terminalSubscriptions.set(resource, subscription)
        this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'ok', channel, elapsedMs: performance.now() - started })
        void this.pump(subscription, active, resource)
      } catch (error) {
        if (this.current === active) {
          try { await active.client.unsubscribe(resource) }
          catch (failure) { this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'error', channel, step: 'response', error: failure }) }
        }
        throw error
      } finally {
        if (this.current !== active || !this.subscribing.has(resource)) await subscription.close()
      }
    } catch (error) {
      if (this.current === active) this.subscribing.delete(resource)
      this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'error', channel, elapsedMs: performance.now() - started, error })
      throw error
    }
  }

  private acceptSnapshot(snapshot: Snapshot, freshChat = false, history?: SnapshotHistoryPage): void {
    if (!Number.isSafeInteger(snapshot.fromSeq) || snapshot.fromSeq < 0 || !this.allowedChannel(snapshot.resource)) throw new Error('Invalid Agent Host snapshot identity.')
    const replaceChat = freshChat && snapshot.resource === this.target.chatId
    if (!replaceChat && (snapshot.resource === this.target.chatId ? this.chat.lastSequence : this.snapshots.get(snapshot.resource)?.fromSeq ?? -1) > snapshot.fromSeq) return
    if (snapshot.resource === this.target.sessionId && !(snapshot.state as SessionState).chats?.some((chat) => chat.resource === this.target.chatId && chat.interactivity !== 'hidden')) throw new Error('The chat is not a visible member of this original session.')
    if (agentHostTerminalIdSchema.safeParse(snapshot.resource).success) {
      const state = snapshot.state as TerminalState
      if (!Array.isArray(state.content) || state.claim?.kind !== 'session' || state.claim.session !== this.target.sessionId || state.claim.chat !== this.target.chatId) throw new Error('The terminal does not belong to the linked chat.')
    }
    if (snapshot.resource === this.target.chatId) {
      // A reconnect may restart serverSeq; keep displayed history until validation succeeds.
      const previous = this.chat
      const previousHistory = this.historyPage
      const wasLoaded = previous.loaded
      const chat = replaceChat ? new AgentHostChatState(this.target.chatId) : this.chat
      chat.snapshot(snapshot)
      if (replaceChat) chat.retainConsumedPendingMessages(previous)
      this.unverifiedCacheTurns.clear()
      if (replaceChat && history && previousHistory?.epoch === history.epoch) {
        const retained = chat.retainEarlierHistory(previous)
        if (retained.length) {
          this.unverifiedCacheTurns = new Set(retained)
          const hasMore = Boolean(previousHistory.beforeTurnId) || history.totalTurns === undefined
            || history.totalTurns > chat.completedTurns
          history = { ...history, beforeTurnId: hasMore ? chat.oldestTurnId : undefined }
        }
      }
      this.chat = chat
      this.lastAcceptedChatSeq = snapshot.fromSeq
      this.historyPage = history
      this.historyError = undefined
      this.cacheError = undefined
      if (replaceChat || !wasLoaded) this.historyGeneration = randomUUID()
    } else this.snapshots.set(snapshot.resource, structuredClone(snapshot))
    if (snapshot.resource === this.target.chatId) this.refreshTerminals()
    this.emit({ type: 'snapshot', snapshot })
  }

  private async pump(subscription: Subscription, active: NonNullable<typeof this.current>, resource: string): Promise<void> {
    const channel = agentHostDiagnosticChannel(resource, this.target)
    const terminal = agentHostTerminalIdSchema.safeParse(resource).success
    try {
      for await (const event of subscription) {
        if (this.current !== active || terminal && this.terminalSubscriptions.get(resource) !== subscription) return
        if (event.type === 'authRequired') {
          this.diagnose('connection.stream', { traceId: active.traceId, status: 'error', channel, reason: 'auth-required' })
          if (this.terminalSubscriptions.get(resource) === subscription) {
            this.terminalStatus.set(resource, { state: 'error', error: 'Terminal output requires attention on the owner Host. Retry manually.' })
            this.stopTerminal(resource)
          } else this.error = 'Authentication is required in the owner Agent Host.'
          this.emit({ type: 'state' })
          continue
        }
        if (event.type !== 'action') continue
        const envelope = event.params
        if (!this.allowedChannel(envelope.channel) || !Number.isSafeInteger(envelope.serverSeq)) throw new Error('Agent Host event identity changed.')
        let confirmedGuard: InternalNativeActionGuard | undefined
        let editProbeRemoval = false
        if (envelope.channel === this.target.chatId) {
          if (envelope.action.type === 'chat/truncated' && envelope.rejectionReason === undefined && this.historyPage) {
            this.offline(active, 'stream-error', new AgentHostSnapshotSupersededError('The original history was edited. Reloading its recent window.'))
            return
          }
          const loading = this.historyLoading
          const previousCount = this.chat.completedTurns
          const ownClientSeq = envelope.origin?.clientId === active.clientId ? envelope.origin.clientSeq : undefined
          if (ownClientSeq !== undefined && envelope.action.type === 'chat/pendingMessageSet') {
            const setId = (envelope.action as ChatPendingMessageSetAction).id
            const seqs = active.inFlightNativePendingSets?.get(setId)
            if (seqs) {
              seqs.delete(ownClientSeq)
              if (seqs.size === 0) active.inFlightNativePendingSets?.delete(setId)
            }
          }
          const actionGuard = ownClientSeq !== undefined ? active.nativeActionGuards?.get(ownClientSeq) : undefined
          if (actionGuard && ownClientSeq !== undefined) {
            active.nativeActionGuards?.delete(ownClientSeq)
          }
          if (envelope.rejectionReason === undefined) {
            actionGuard?.captureBeforeApply?.()
          }
          // Distinguish server-initiated dequeues (`origin === undefined`), Owner-tagged Phase 1 edit probes, and genuine client cancellations:
          // - Server dequeues precede `chat/turnStarted(queuedMessageId)` and are retained briefly in `recentServerDequeuedIds`.
          // - Phase 1 edit probes (`preservePendingRelayOnRemove` on Owner, `_meta.taskcontinuumEditProbe` on forwarded Gateway envelopes)
          //   retain relays across all connections regardless of whether the edit RPC receipt arrived before the batched stream event.
          // - Genuine client cancellations immediately release relay tracking on both Owner and Remote.
          const removedPendingId = envelope.rejectionReason === undefined && envelope.action.type === 'chat/pendingMessageRemoved'
            ? (envelope.action as ChatPendingMessageRemovedAction).id
            : undefined
          const isEditProbeEnvelope = (
            envelope as ActionEnvelope & { _meta?: { taskcontinuumEditProbe?: unknown } }
          )._meta?.taskcontinuumEditProbe === true
          const isEditProbeRemoval = Boolean(
            removedPendingId && (actionGuard?.preservePendingRelayOnRemove || isEditProbeEnvelope),
          )
          editProbeRemoval = isEditProbeRemoval
          const existedBeforeApply = removedPendingId ? Boolean(this.chat.findPendingMessage(removedPendingId)) : false
          if (!this.chat.apply(envelope)) {
            if (envelope.rejectionReason !== undefined) {
              if (
                ownClientSeq !== undefined
                && envelope.action.type === 'chat/pendingMessageSet'
              ) {
                const rejectedSetId = (envelope.action as ChatPendingMessageSetAction).id
                this.releaseConfirmedRemovedRelay(active, rejectedSetId)
              }
              this.emit({ type: 'action', envelope })
              if (actionGuard) {
                const reason: InteractiveRejectionReason = /stale|already|not active|no active|no longer|finished|completed|cancelled|not found|missing/i.test(envelope.rejectionReason)
                  ? 'staleState'
                  : 'validation'
                actionGuard.onEcho({ ok: false, error: new AgentHostInteractiveActionRejectedError(reason) })
              }
            }
            continue
          }
          this.lastAcceptedChatSeq = envelope.serverSeq
          if (removedPendingId && existedBeforeApply && !this.chat.findPendingMessage(removedPendingId)) {
            if (envelope.origin === undefined) {
              active.recentServerDequeuedIds ??= new Set()
              active.recentServerDequeuedIds.delete(removedPendingId)
              if (active.recentServerDequeuedIds.size >= 8) {
                active.recentServerDequeuedIds.delete(active.recentServerDequeuedIds.values().next().value!)
              }
              active.recentServerDequeuedIds.add(removedPendingId)
            } else if (isEditProbeRemoval) {
              // Mark temporarily invisible between Phase 1 removal and Phase 2 re-insertion so concurrent submissions never prune its relay!
              active.seenOnStreamPendingIds?.delete(removedPendingId)
              active.editProbePendingIds ??= new Set()
              active.editProbePendingIds.delete(removedPendingId)
              if (active.editProbePendingIds.size >= MAX_PENDING_CHAT_MESSAGES * 2) {
                active.editProbePendingIds.delete(active.editProbePendingIds.values().next().value!)
              }
              active.editProbePendingIds.add(removedPendingId)
            } else {
              active.sentPendingIds?.delete(removedPendingId)
              active.sentPendingRelayTokens?.delete(removedPendingId)
              active.remotePendingRelays?.delete(removedPendingId)
              active.remotePendingRelayTargets?.delete(removedPendingId)
              active.recentServerDequeuedIds?.delete(removedPendingId)
              active.seenOnStreamPendingIds?.delete(removedPendingId)
              active.editProbePendingIds?.delete(removedPendingId)
              active.unconfirmedPendingIds?.delete(removedPendingId)
              active.lastPendingSetSeq?.delete(removedPendingId)
            }
          }
          if (envelope.action.type === 'chat/pendingMessageSet') {
            const setAction = envelope.action as ChatPendingMessageSetAction
            active.editProbePendingIds?.delete(setAction.id)
            active.unconfirmedPendingIds?.delete(setAction.id)
            if (setAction.kind === 'steering') {
              active.sentPendingIds?.delete(setAction.id)
              active.sentPendingRelayTokens?.delete(setAction.id)
              active.remotePendingRelays?.delete(setAction.id)
              active.remotePendingRelayTargets?.delete(setAction.id)
              active.recentServerDequeuedIds?.delete(setAction.id)
              active.seenOnStreamPendingIds?.delete(setAction.id)
              active.lastPendingSetSeq?.delete(setAction.id)
            } else {
              active.seenOnStreamPendingIds ??= new Set()
              active.seenOnStreamPendingIds.delete(setAction.id)
              if (active.seenOnStreamPendingIds.size >= MAX_PENDING_CHAT_MESSAGES * 4) {
                active.seenOnStreamPendingIds.delete(active.seenOnStreamPendingIds.values().next().value!)
              }
              active.seenOnStreamPendingIds.add(setAction.id)
              active.lastPendingSetSeq ??= new Map()
              active.lastPendingSetSeq.delete(setAction.id)
              if (active.lastPendingSetSeq.size >= MAX_PENDING_CHAT_MESSAGES * 4) {
                active.lastPendingSetSeq.delete(active.lastPendingSetSeq.keys().next().value!)
              }
              active.lastPendingSetSeq.set(setAction.id, envelope.serverSeq)
            }
          }
          if (envelope.action.type === 'chat/turnStarted') {
            const startedAction = envelope.action as ChatTurnStartedAction
            const consumedId = startedAction.queuedMessageId
            if (consumedId) {
              active.recentServerDequeuedIds?.delete(consumedId)
              active.seenOnStreamPendingIds?.delete(consumedId)
              active.editProbePendingIds?.delete(consumedId)
              active.unconfirmedPendingIds?.delete(consumedId)
              active.lastPendingSetSeq?.delete(consumedId)
              active.sentPendingRelayTokens?.delete(consumedId)
              active.remotePendingRelayTargets?.delete(consumedId)
            }
            if (consumedId && active.sentPendingIds?.delete(consumedId)) {
              active.sentTurn = { id: startedAction.turnId, calls: new Set(), running: 0 }
            }
            const pendingRelay = consumedId ? active.remotePendingRelays?.get(consumedId) : undefined
            if (consumedId && pendingRelay) {
              active.remotePendingRelays?.delete(consumedId)
              active.remoteTurn = { id: startedAction.turnId, relay: pendingRelay }
            }
          }
          if (isAgentHostTurnBoundary({ type: 'action', envelope })) {
            const activeTurn = this.chat.activeMessage?.id
            if (active.sentTurn && active.sentTurn.id !== activeTurn && this.chat.hasTurn(active.sentTurn.id)) active.sentTurn = undefined
            if (active.remoteTurn && active.remoteTurn.id !== activeTurn && this.chat.hasTurn(active.remoteTurn.id)) active.remoteTurn = undefined
          }
          if (loading?.active === active && this.chat.completedTurns !== previousCount) {
            if (loading.counts.length >= SNAPSHOT_TRANSFER_LIMITS.maxTailEvents) throw new AgentHostSnapshotSupersededError('History changed too quickly while loading a page.')
            loading.counts.push({ sequence: envelope.serverSeq, delta: this.chat.completedTurns - previousCount })
          }
          if (envelope.action.type === 'chat/truncated') this.historyGeneration = randomUUID()
          if (this.historyPage?.totalTurns !== undefined) this.historyPage.totalTurns += this.chat.completedTurns - previousCount
          this.refreshTerminals()
          if (active.deferredRelayReleases?.size) {
            for (const [relId, entries] of [...active.deferredRelayReleases]) {
              const remaining = entries.filter((entry) => this.chat.lastSequence < entry.serverSeq)
              if (remaining.length > 0) active.deferredRelayReleases.set(relId, remaining)
              else active.deferredRelayReleases.delete(relId)
              for (const entry of entries) {
                if (this.chat.lastSequence >= entry.serverSeq) {
                  this.applyPendingRelayRelease(active, relId, entry.serverSeq, entry.relayToken)
                }
              }
            }
          }
          confirmedGuard = actionGuard
        } else {
          const prior = this.snapshots.get(envelope.channel)
          if (!prior) throw new Error('Agent Host channel needs a snapshot.')
          if (envelope.serverSeq <= prior.fromSeq) continue
          let state: Snapshot['state']
          if (envelope.channel === this.target.sessionId && envelope.action.type.startsWith('session/')) state = envelope.rejectionReason === undefined
            ? sessionReducer(prior.state as SessionState, envelope.action as Parameters<typeof sessionReducer>[1])
            : prior.state
          else if (agentHostTerminalIdSchema.safeParse(envelope.channel).success && envelope.action.type.startsWith('terminal/')) state = terminalReducer(prior.state as TerminalState, envelope.action as Parameters<typeof terminalReducer>[1])
          else throw new Error('Unexpected Agent Host action.')
          if (envelope.channel === this.target.sessionId && !(state as SessionState).chats.some((chat) => chat.resource === this.target.chatId && chat.interactivity !== 'hidden')) throw new Error('The selected chat is no longer available in this session.')
          if (agentHostTerminalIdSchema.safeParse(envelope.channel).success) {
            const terminal = state as TerminalState
            if (terminal.claim.kind !== 'session' || terminal.claim.session !== this.target.sessionId || terminal.claim.chat !== this.target.chatId) throw new Error('The terminal changed ownership.')
          }
          this.snapshots.set(envelope.channel, { resource: envelope.channel, fromSeq: envelope.serverSeq, state })
        }
        this.emit({ type: 'action', envelope, ...(editProbeRemoval ? { editProbeRemoval: true } : {}) })
        confirmedGuard?.onEcho({ ok: true })
        void this.reconcile().catch(() => { this.error = 'Delivery confirmation could not be saved. Inspect the owner before retrying.'; this.emit({ type: 'state' }) })
        if (envelope.channel === this.target.chatId) this.discoverActiveTerminals()
      }
      this.diagnose('connection.stream', { traceId: active.traceId, status: 'closed', channel, reason: 'stream-ended' })
      if (terminal) {
        if (this.terminalSubscriptions.get(resource) === subscription) this.failTerminalStream(resource)
      } else this.offline(active, 'stream-ended')
    } catch (error) {
      this.diagnose('connection.stream', { traceId: active.traceId, status: 'error', channel, reason: 'stream-error', error })
      if (terminal) {
        if (this.terminalSubscriptions.get(resource) === subscription) this.failTerminalStream(resource)
      } else this.offline(active, 'stream-error')
    }
  }

  private refreshTerminals(): void {
    const { referenced, active } = this.chat.terminalResources
    this.referencedTerminals = referenced
    this.activeTerminals = active
    for (const resource of this.terminalSubscriptions.keys()) if (!referenced.has(resource) || !active.has(resource) && !this.terminalLeases.has(resource)) this.stopTerminal(resource)
    for (const resource of this.terminalStatus.keys()) if (!referenced.has(resource)) this.terminalStatus.delete(resource)
  }

  private discoverActiveTerminals(): void {
    for (const resource of this.activeTerminals) if (!this.subscribing.has(resource) && !this.terminalRequests.has(resource) && this.terminalStatus.get(resource)?.state !== 'error') {
      void this.terminal(resource).catch(() => {})
    }
  }

  private stopTerminal(resource: string): void {
    const subscription = this.terminalSubscriptions.get(resource)
    if (!subscription) return
    this.terminalSubscriptions.delete(resource)
    this.subscribing.delete(resource)
    this.snapshots.delete(resource)
    const active = this.current
    void subscription.close().catch((error: unknown) => { this.diagnose('connection.subscribe', { traceId: active?.traceId, status: 'error', channel: 'terminal', step: 'response', error }) })
    if (active) void active.client.unsubscribe(resource).catch((error: unknown) => { this.diagnose('connection.subscribe', { traceId: active.traceId, status: 'error', channel: 'terminal', step: 'response', error }) })
    this.emit({ type: 'state' })
  }

  private failTerminalStream(resource: string): void {
    this.terminalStatus.set(resource, { state: 'error', error: 'The terminal output stream stopped. Retry manually.' })
    this.stopTerminal(resource)
  }

  private async reconcile(authoritative = false): Promise<void> {
    let changed = false
    for (const command of this.commands) {
      if (command.state !== 'pending' && command.state !== 'uncertain') continue
      const active = this.current
      const found = authoritative && active ? await this.originalHasTurn(command.id, active)
        : this.chat.hasTurn(command.id) && !this.unverifiedCacheTurns.has(command.id)
      if (found) { command.state = 'confirmed'; changed = true }
    }
    if (changed) { await this.save(); this.emit({ type: 'state' }) }
  }

  async models(parentTraceId?: string): Promise<ModelCatalog> {
    const started = performance.now()
    let step: NonNullable<AgentHostDiagnosticDetails['step']> = 'load'
    let traceId = this.current?.traceId
    this.diagnose('connection.models', { traceId, parentTraceId, status: 'begin', step })
    try {
      await this.open()
      const active = this.current!
      traceId = active.traceId
      if (this.initialized?._meta?.taskcontinuumCanSend !== undefined && this.initialized._meta.taskcontinuumModelSelection !== true) throw new Error('Update Task Continuum on the owner device to select remote models.')
      step = 'root'
      let catalog = this.modelCatalog
      if (catalog?.active !== active || !catalog.pending) {
        catalog = { active }
        this.modelCatalog = catalog
        const selected = catalog
        selected.pending = this.loadModels(active).then((models) => {
          if (this.current !== active || this.modelCatalog !== selected) throw new Error('The connection changed while loading models.')
          selected.models = models
          return models
        }).catch((error: unknown) => {
          selected.failed = true
          throw error
        }).finally(() => { selected.pending = undefined })
      }
      const models = await catalog.pending!
      this.diagnose('connection.models', { traceId: active.traceId, parentTraceId, status: 'ok', step, elapsedMs: performance.now() - started, count: models.length })
      return structuredClone(models)
    } catch (error) {
      this.diagnose('connection.models', { traceId, parentTraceId, status: 'error', step, elapsedMs: performance.now() - started, error })
      throw error
    }
  }

  private effectiveProvider(): string | undefined {
    return this.chat.provider ?? (this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined)?.provider
  }

  private async loadModels(active: NonNullable<typeof this.current>): Promise<ModelCatalog> {
    const { result, subscription } = await active.client.subscribe('ahp-root://')
    try {
      if (this.current !== active || result.snapshot?.resource !== 'ahp-root://') throw new Error('The model catalog is unavailable.')
      const root = z.object({ agents: z.array(z.object({ provider: z.string(), models: z.array(agentHostModelInfoSchema).max(1000) })).max(100) }).parse(result.snapshot.state)
      const provider = this.effectiveProvider()
      const agent = root.agents.find((item) => item.provider === provider)
      if (!agent) throw new Error('The original session provider has no model catalog.')
      return agent.models.filter((model) => model.provider === provider && model.policyState !== 'disabled').map(({ id, name, provider, configSchema }) => ({ id, name, provider, ...(configSchema ? { configSchema } : {}) }))
    } finally { await subscription.close() }
  }

  private async modelsForSend(): Promise<ModelCatalog> {
    const catalog = this.modelCatalog
    if (catalog && catalog.active === this.current) {
      if (catalog.pending) return catalog.pending
      if (catalog.failed) throw new Error('The model catalog could not be refreshed. Retry loading models before sending.')
      if (catalog.models) return catalog.models
    }
    return this.models()
  }

  private validateModel(model: ModelSelection, models: ModelCatalog): void {
    const provider = this.effectiveProvider()
    const selected = models.find((item) => item.id === model.id && item.provider === provider)
    if (!selected) throw new Error('The selected model is no longer available. Refresh the model list and choose another model.')
    if (Object.keys(model.config ?? {}).length && this.initialized?._meta?.taskcontinuumCanSend !== undefined && this.initialized._meta.taskcontinuumModelConfig !== true) throw new Error('Update Task Continuum on the owner device to configure remote models.')
    const errors = modelConfigErrors(selected.configSchema, model.config ?? {})
    if (errors.length) throw new Error(errors.join(' '))
  }

  private inheritedModel(model: ModelSelection | undefined, active: ActiveConnection): ModelSelection | undefined {
    if (!model) return undefined
    const catalog = this.modelCatalog
    if (catalog?.active === active && catalog.models && !catalog.pending && !catalog.failed) {
      const provider = this.effectiveProvider()
      const selected = catalog.models.find((item) => item.id === model.id && item.provider === provider)
      if (!selected) return undefined
      return sanitizeInheritedModelSelection(model, selected.configSchema ?? { type: 'object', properties: {} })
    }
    return sanitizeInheritedModelSelection(model)
  }

  async send(id: string, text: string, images: ChatImageAttachment[] | undefined, authorize: () => Promise<void>, actor?: { clientId: string; machineName: string; username?: string; displayName?: string }, model?: ModelSelection, collaboration?: TaskContinuumCollaborationMeta,
    remoteOrigin?: { relay?: RelayToolToCaller; acknowledgeDelivery?: boolean }): Promise<void> {
    const validatedCollaboration = collaboration === undefined ? undefined : taskContinuumCollaborationSendMetaSchema.parse(collaboration)
    if (validatedCollaboration && validatedCollaboration.messageId !== id) throw new Error('Collaboration messageId must match the turn ID.')
    const command = {
      ...chatSubmissionSchema.parse({ id, text, ...(images?.length ? { images } : {}) }),
      ...(model === undefined ? {} : { model: agentHostModelSelectionSchema.parse(model) }),
      ...(validatedCollaboration === undefined ? {} : { collaboration: validatedCollaboration }),
    }
    if (this.sending || this.reviewing) {
      const error = new Error('Another delivery or review is in progress for this chat.')
      this.diagnose('connection.send', { traceId: this.current?.traceId, status: 'error', step: 'validation', dispatched: false, error })
      throw error
    }
    this.sending = true
    const started = performance.now()
    let step: NonNullable<AgentHostDiagnosticDetails['step']> = 'load'
    let traceId = this.current?.traceId
    this.diagnose('connection.send', { traceId, status: 'begin', step, dispatched: false })
    let record: Command | undefined
    let dispatched = false
    let ledgerLoaded = false
    let phaseStarted = started
    const phase = (next: NonNullable<AgentHostDiagnosticDetails['step']>) => {
      this.diagnose('connection.send.phase', { traceId, status: 'ok', step, elapsedMs: performance.now() - phaseStarted, dispatched })
      step = next
      phaseStarted = performance.now()
    }
    try {
      await this.load()
      ledgerLoaded = true
      await this.open()
      traceId = this.current?.traceId
      phase('authorization')
      await authorize()
      if (command.model) {
        phase('models')
        this.validateModel(command.model, await this.modelsForSend())
      }
      const active = this.current!
      if (this.initialized?._meta?.taskcontinuumCanSend === undefined || this.initialized._meta.taskcontinuumStreamedSendValidation !== true) {
        phase('snapshot')
        const fresh = await active.client.request('subscribe', { channel: this.target.chatId })
        if (this.current !== active || !fresh.snapshot) throw new Error('The connection changed before sending. Nothing was sent.')
        phase('snapshot-apply')
        this.acceptSnapshot(fresh.snapshot)
      }
      phase('reconcile')
      if (this.current !== active || !this.connected || !this.chat.loaded) throw new Error('The connection changed before sending. Nothing was sent.')
      await this.reconcile()
      phase('validation')
      const hash = createHash('sha256').update(JSON.stringify(command)).digest('hex')
      const prior = this.commands.find((item) => item.id === id)
      if (prior) { if (prior.hash !== hash) throw new Error('This message ID belongs to different content.'); if (prior.state === 'confirmed') return; throw new Error('This message was already attempted. Inspect the original; it was not replayed.') }
      const chat = this.chat.sendState
      if (this.readOnly || this.commands.some((item) => item.state === 'pending' || item.state === 'uncertain') || chat.activeTurnId || chat.hasDraft || chat.hasQueuedMessages) throw new Error('The original chat is busy, has a draft, is read-only, or has an uncertain delivery.')
      if (this.commands.length >= 1000) throw new Error('Delivery record limit reached. No message was sent.')
      phase('ledger')
      record = { id, hash, state: 'pending' }
      this.commands.push(record)
      await this.save()
      phase('authorization')
      await authorize()
      phase('validation')
      if (this.current !== active || !this.connected) throw new Error('The connection changed before sending. Nothing was sent.')
      const latest = this.chat.sendState
      if (this.readOnly || latest.activeTurnId || latest.hasDraft || latest.hasQueuedMessages) throw new Error('The original chat became busy or has a new draft. Nothing was sent.')
      if (command.model) {
        const catalog = this.modelCatalog
        if (catalog?.active !== active || !catalog.models || catalog.pending || catalog.failed) throw new Error('The model catalog changed before sending. Retry after loading models. Nothing was sent.')
        this.validateModel(command.model, catalog.models)
      }
      const isGateway = this.isGateway
      const selection = isGateway ? undefined : this.chat.selection
      const selectedModel = command.model ?? (isGateway || validatedCollaboration ? undefined : this.inheritedModel(selection?.model, active))
      const attachments: MessageEmbeddedResourceAttachment[] | undefined = command.images?.map((image) => ({ type: 'embeddedResource' as MessageEmbeddedResourceAttachment['type'], label: image.name, displayKind: 'image', contentType: image.mimeType, data: image.data, _meta: { taskcontinuumImageId: image.id } }))
      const { relayedSourceTarget, ...collaborationMeta } = validatedCollaboration ?? {}
      const messageMeta = actor || validatedCollaboration ? {
        ...(actor ? { taskcontinuumActor: actor } : {}),
        ...(validatedCollaboration ? { taskcontinuumCollaboration: collaborationMeta } : {}),
        ...(relayedSourceTarget ? { [RELAYED_COLLABORATION_SOURCE_KEY]: relayedSourceTarget } : {}),
      } : undefined
      const action: ChatTurnStartedAction = { type: 'chat/turnStarted' as ChatTurnStartedAction['type'], turnId: id, startedAt: new Date().toISOString(), message: { text: command.text, origin: { kind: MessageKind.User }, ...(attachments?.length ? { attachments } : {}), ...(selection?.agent ? { agent: selection.agent } : {}), ...(selectedModel ? { model: selectedModel } : {}), ...(messageMeta ? { _meta: messageMeta } : {}) } }
      phase('dispatch')
      active.remoteTurn = remoteOrigin && { id, ...remoteOrigin }
      if (this.executeRelayedTool && toolRelayCapabilitySchema.safeParse(this.initialized?._meta?.taskcontinuumCollaboration).success) {
        active.sentTurn = { id, calls: new Set(), running: 0 }
      }
      dispatched = true
      if (isGateway && this.initialized?._meta?.taskcontinuumTurnDelivery === TURN_DELIVERY_CAPABILITY.taskcontinuumTurnDelivery) {
        const submission = this.requestExtension(active, SUBMIT_TURN_METHOD, { channel: this.target.chatId, action })
        this.emit({ type: 'state' })
        phase('confirmation')
        try {
          const receipt = turnDeliveryReceiptSchema.parse(await abortable(submission, AbortSignal.timeout(TURN_CONFIRMATION_TIMEOUT_MS)))
          if (receipt.turnId !== id) throw new Error('The owner replied for a different turn. No execution was replayed.')
          if (receipt.status === 'rejected') throw new AgentHostTurnNotDispatchedError(receipt.reason)
        } catch (error) {
          // A receipt may be lost after the original turn was already observed in the stream.
          if (this.unverifiedCacheTurns.has(id) || !this.chat.hasTurn(id)) {
            if (error instanceof AgentHostTurnNotDispatchedError) dispatched = false
            throw error
          }
        }
        record.state = 'confirmed'
        try { await this.save() }
        catch (error) { record.state = 'uncertain'; throw error }
      } else {
        active.client.dispatch(this.target.chatId, action)
        this.emit({ type: 'state' })
        phase('confirmation')
        await this.waitForTurn(id, active)
      }
      this.diagnose('connection.send.phase', { traceId, status: 'ok', step, elapsedMs: performance.now() - phaseStarted, dispatched })
      this.diagnose('connection.send', { traceId: active.traceId, status: 'ok', step, elapsedMs: performance.now() - started, dispatched })
    } catch (error) {
      this.diagnose('connection.send.phase', { traceId, status: 'error', step, elapsedMs: performance.now() - phaseStarted, dispatched, error })
      this.diagnose('connection.send', { traceId, status: 'error', step, elapsedMs: performance.now() - started, dispatched, error })
      if (record && record.state !== 'confirmed') { record.state = dispatched ? 'uncertain' : 'failed'; await this.save() }
      if (remoteOrigin?.acknowledgeDelivery && ledgerLoaded && !dispatched && !this.chat.hasTurn(id)) {
        const hasPriorAttempt = this.commands.some((item) => item.id === id && item !== record && item.state !== 'failed')
        // A failed new attempt cannot prove non-delivery for an earlier attempt with this ID.
        if (!hasPriorAttempt) {
          throw AgentHostTurnNotDispatchedError.fromSendPhase(step, error)
        }
      }
      throw error
    } finally { this.sending = false; this.emit({ type: 'state' }) }
  }

  private waitForTurn(id: string, active: NonNullable<typeof this.current>): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { stop(); reject(new Error('Delivery was not confirmed. Inspect the original chat; no automatic replay.')) }, TURN_CONFIRMATION_TIMEOUT_MS)
      const check = () => {
        if (this.chat.hasTurn(id)) { stop(); resolve() }
        else if (this.current !== active) { stop(); reject(new Error('Disconnected before confirmation. Inspect the original chat; no automatic replay.')) }
      }
      const unlisten = this.listen(check)
      const stop = () => { clearTimeout(timer); unlisten() }
      check()
    })
  }

  async resolveDelivery(id: string, action: 'check' | 'abandon', authorize: () => Promise<void>): Promise<'confirmed' | 'not-found' | 'abandoned'> {
    z.uuid().parse(id)
    if (action !== 'check' && action !== 'abandon') throw new Error('Invalid delivery review action.')
    if (this.sending) throw new Error('Wait for the current delivery attempt to finish before reviewing it.')
    if (this.reviewing) throw new Error('A delivery review is already in progress.')
    this.reviewing = true
    try {
      await this.load()
      const record = this.commands.find((command) => command.id === id)
      if (!record) throw new Error('No delivery attempt matches this turn.')
      if (record.state === 'confirmed' || record.state === 'abandoned') return record.state
      if (record.state !== 'uncertain') throw new Error('Only an uncertain delivery can be reviewed.')
      await authorize()
      await this.open()
      const active = this.current
      if (!active || !this.connected) throw new Error('Reconnect to the original Agent Host before reviewing delivery.')
      const chunkedCapability = this.chunkedSnapshotCapability()
      const snapshot = this.pagedHistory ? undefined : chunkedCapability
        ? (await receiveChunkedChatSnapshot({
          baseFilePath: this.file,
          target: this.target,
          subscribe: false,
          signal: active.abort.signal,
          capability: chunkedCapability,
          request: (method, params) => this.requestExtension(active, method, params),
          onChunkSaved: () => { if (this.current === active) this.failures = 0 },
        })).snapshot
        : (await active.client.request('subscribe', { channel: this.target.chatId })).snapshot
      if (this.current !== active || !this.connected || !this.pagedHistory && !snapshot) throw new Error('The Agent Host connection changed while reviewing delivery.')
      if (snapshot) this.acceptSnapshot(snapshot)
      await this.reconcile(true)
      await authorize()
      if (this.current !== active || !this.connected) throw new Error('The Agent Host connection changed while reviewing delivery.')
      const latest = this.commands.find((command) => command.id === id)
      if (latest?.state === 'confirmed') return 'confirmed'
      if (latest !== record || latest.state !== 'uncertain') throw new Error('The delivery record changed while reviewing it.')
      if (action === 'check') return 'not-found'
      if (await this.originalHasTurn(id, active)) {
        record.state = 'confirmed'
        try { await this.save() } catch (error) { if (record.state === 'confirmed') record.state = 'uncertain'; throw error }
        this.emit({ type: 'state' })
        return 'confirmed'
      }
      // Only an explicit user decision retires the old UUID; it is never replayed.
      record.state = 'abandoned'
      try { await this.save() } catch (error) { if (record.state === 'abandoned') record.state = 'uncertain'; throw error }
      this.emit({ type: 'state' })
      return 'abandoned'
    } finally { this.reviewing = false }
  }

  async cancel(turnId: string, authorize: () => Promise<void>): Promise<void> {
    await authorize()
    const active = this.current
    if (!active || !this.connected || this.readOnly || this.chat.sendState.activeTurnId !== turnId) throw new Error('This exact turn is no longer running or control is not permitted.')
    active.client.dispatch(this.target.chatId, { type: 'chat/turnCancelled' as ChatTurnCancelledAction['type'], turnId, duration: 0 })
  }

  async setPendingMessage(
    rawId: string,
    rawKind: AgentHostPendingMessageKind,
    text: string,
    images: ChatImageAttachment[] | undefined,
    authorize: () => Promise<void>,
    actor?: { clientId: string; machineName: string; username?: string; displayName?: string },
    model?: ModelSelection,
    collaboration?: TaskContinuumCollaborationMeta,
    remoteOrigin?: { relay?: RelayToolToCaller; clientKey?: string; relayToken?: string },
    rawExpectedTurnId?: string,
  ): Promise<void> {
    const id = agentHostPendingIdSchema.parse(rawId)
    const kind = agentHostPendingKindSchema.parse(rawKind)
    const expectedTurnId = rawExpectedTurnId === undefined ? undefined : agentHostTurnIdRefSchema.parse(rawExpectedTurnId)
    const content = chatContentSchema.parse({ text, ...(images?.length ? { images } : {}) })
    const explicitModel = model === undefined ? undefined : agentHostModelSelectionSchema.parse(model)
    const validatedCollaboration = collaboration === undefined ? undefined : taskContinuumCollaborationSendMetaSchema.parse(collaboration)
    if (validatedCollaboration && validatedCollaboration.messageId !== id) {
      throw new Error('Collaboration messageId must match the pending message ID.')
    }
    if (this.sending || this.reviewing) throw new Error('Another delivery or review is in progress for this chat.')
    await this.load()
    await this.open()
    await authorize()
    if (explicitModel) this.validateModel(explicitModel, await this.modelsForSend())
    const active = this.current
    if (!active || !this.connected || !this.chat.loaded || this.readOnly) {
      throw new Error('The original Agent Host is offline or read-only.')
    }
    if (this.isGateway && !this.supportsInteractiveActions) {
      throw new AgentHostInteractiveActionRejectedError('unsupported')
    }
    if (this.commands.some((item) => item.state === 'pending' || item.state === 'uncertain')) {
      throw new Error('Resolve the uncertain delivery before queueing or steering this chat.')
    }
    if (this.chat.hasTurn(id) || this.chat.hasConsumedPendingMessage(id) || this.chat.findPendingMessage(id)) {
      throw new AgentHostInteractiveActionRejectedError('staleState')
    }
    const currentChat = this.chat.value!
    const targetSteeringTurnId = kind === 'steering' ? (expectedTurnId ?? currentChat.activeTurn?.id) : undefined
    if (kind === 'steering') {
      if (!currentChat.activeTurn) {
        throw new Error('No turn is currently running to steer. Send or queue the message instead.')
      }
      if (targetSteeringTurnId !== currentChat.activeTurn.id) {
        throw new AgentHostInteractiveActionRejectedError('staleState')
      }
    }
    if (this.chat.pendingCount >= MAX_PENDING_CHAT_MESSAGES) {
      throw new Error('Too many pending messages are queued in this chat.')
    }
    return this.runPendingMutation(async () => {
      await authorize()
      if (this.current !== active || !this.connected || this.readOnly) {
        throw new Error('The connection changed before queueing the message. Nothing was sent.')
      }
      if (this.chat.hasTurn(id) || this.chat.hasConsumedPendingMessage(id) || this.chat.findPendingMessage(id)) {
        throw new AgentHostInteractiveActionRejectedError('staleState')
      }
      if (this.chat.pendingCount >= MAX_PENDING_CHAT_MESSAGES) {
        throw new Error('Too many pending messages are queued in this chat.')
      }
      if (kind === 'steering') {
        if (!this.chat.sendState.activeTurnId) {
          throw new Error('The running turn finished before steering could be sent. Send or queue the message instead.')
        }
        if (this.chat.sendState.activeTurnId !== targetSteeringTurnId) {
          throw new AgentHostInteractiveActionRejectedError('staleState')
        }
      }
      if (explicitModel) {
        const catalog = this.modelCatalog
        if (catalog?.active !== active || !catalog.models || catalog.pending || catalog.failed) {
          throw new Error('The model catalog changed before queueing. Retry after loading models.')
        }
        this.validateModel(explicitModel, catalog.models)
      }
      const isGateway = this.isGateway
      const selection = isGateway ? undefined : this.chat.selection
      const selectedModel = explicitModel ?? (isGateway || validatedCollaboration ? undefined : this.inheritedModel(selection?.model, active))
      const attachments: MessageEmbeddedResourceAttachment[] | undefined = content.images?.map((image) => ({
        type: 'embeddedResource' as MessageEmbeddedResourceAttachment['type'],
        label: image.name,
        displayKind: 'image',
        contentType: image.mimeType,
        data: image.data,
        _meta: { taskcontinuumImageId: image.id },
      }))
      const { relayedSourceTarget, ...collaborationMeta } = validatedCollaboration ?? {}
      const messageMeta = actor || validatedCollaboration ? {
        ...(actor ? { taskcontinuumActor: actor } : {}),
        ...(validatedCollaboration ? { taskcontinuumCollaboration: collaborationMeta } : {}),
        ...(relayedSourceTarget ? { [RELAYED_COLLABORATION_SOURCE_KEY]: relayedSourceTarget } : {}),
      } : undefined
      let addedSentPending = false
      let addedRemoteRelay = false
      let localRelayToken: string | undefined
      if (kind === 'queued') {
        this.pruneInactivePendingRelays(active)
        if (this.executeRelayedTool && toolRelayCapabilitySchema.safeParse(this.initialized?._meta?.taskcontinuumCollaboration).success) {
          localRelayToken = randomUUID()
          active.sentPendingIds ??= new Set()
          active.sentPendingIds.add(id)
          active.sentPendingRelayTokens ??= new Map()
          active.sentPendingRelayTokens.set(id, localRelayToken)
          addedSentPending = true
        }
        if (remoteOrigin?.relay) {
          active.remotePendingRelays ??= new Map()
          active.remotePendingRelays.set(id, remoteOrigin.relay)
          active.remotePendingRelayTargets ??= new Map()
          active.remotePendingRelayTargets.set(id, [{
            relay: remoteOrigin.relay,
            ...(remoteOrigin.clientKey ? { clientKey: remoteOrigin.clientKey } : {}),
            ...(remoteOrigin.relayToken ? { relayToken: remoteOrigin.relayToken } : {}),
          }])
          addedRemoteRelay = true
        }
      }
      let nativeCollisionBeforeApply = false
      let nativeTurnMismatchBeforeApply = false
      try {
        await this.dispatchInteractiveChatAction(active, {
          type: 'chat/pendingMessageSet' as ChatPendingMessageSetAction['type'],
          kind: kind as PendingMessageKind,
          id,
          message: {
            text: content.text,
            origin: { kind: MessageKind.User },
            ...(attachments?.length ? { attachments } : {}),
            ...(selection?.agent ? { agent: selection.agent } : {}),
            ...(selectedModel ? { model: selectedModel } : {}),
            ...(messageMeta ? { _meta: messageMeta } : {}),
          },
        }, {
          ...(targetSteeringTurnId ? { expectedTurnId: targetSteeringTurnId } : {}),
          ...(localRelayToken ? { relayToken: localRelayToken } : {}),
          captureBeforeApply: () => {
            if (this.chat.findPendingMessage(id) || this.chat.hasTurn(id) || this.chat.hasConsumedPendingMessage(id)) {
              nativeCollisionBeforeApply = true
            }
            if (kind === 'steering') {
              const currentTurnId = this.chat.sendState.activeTurnId
              if (!currentTurnId || (targetSteeringTurnId && currentTurnId !== targetSteeringTurnId)) {
                nativeTurnMismatchBeforeApply = true
              }
            }
          },
        })
      } catch (error) {
        const unconfirmed = error instanceof AgentHostInteractiveActionRejectedError && error.reason === 'unconfirmed'
        if (addedSentPending && !unconfirmed) {
          active.sentPendingIds?.delete(id)
          if (localRelayToken && active.sentPendingRelayTokens?.get(id) === localRelayToken) {
            active.sentPendingRelayTokens.delete(id)
          }
        }
        if (addedRemoteRelay && !unconfirmed) {
          active.remotePendingRelays?.delete(id)
          active.remotePendingRelayTargets?.delete(id)
        }
        throw error
      }
      if (!isGateway && (nativeCollisionBeforeApply || nativeTurnMismatchBeforeApply)) {
        if (nativeTurnMismatchBeforeApply && !nativeCollisionBeforeApply && kind === 'steering' && this.chat.findPendingMessage(id)) {
          const stillAuthorized = await authorize().then(() => true, () => false)
          if (stillAuthorized && this.current === active && this.connected && !this.readOnly && this.chat.findPendingMessage(id)) {
            await this.dispatchNativeConfirmedChatAction(active, {
              type: 'chat/pendingMessageRemoved' as ChatPendingMessageRemovedAction['type'],
              kind: 'steering' as PendingMessageKind,
              id,
            }).catch(() => {})
          }
        }
        throw new AgentHostInteractiveActionRejectedError('unconfirmed')
      }
    })
  }

  async updatePendingMessage(
    rawId: string,
    rawUpdate: AgentHostPendingMessageUpdate,
    authorize: () => Promise<void>,
    remoteOrigin?: { relay?: RelayToolToCaller; clientKey?: string; relayToken?: string },
    editorActor?: { clientId: string; machineName: string; username?: string; displayName?: string },
  ): Promise<void> {
    const id = agentHostPendingIdSchema.parse(rawId)
    const update = agentHostPendingUpdateSchema.parse(rawUpdate)
    if (this.sending || this.reviewing) throw new Error('Another delivery or review is in progress for this chat.')
    await this.open()
    await authorize()
    const active = this.current
    if (!active || !this.connected || !this.chat.loaded || this.readOnly) {
      throw new Error('The original Agent Host is offline or read-only.')
    }
    if (this.isGateway && !this.supportsInteractiveActions) {
      throw new AgentHostInteractiveActionRejectedError('unsupported')
    }
    const assertAuthoritativeEditor = (entry: NonNullable<ReturnType<AgentHostChatState['findPendingMessage']>>) => {
      if (this.isGateway) return
      const meta = entry.message._meta as {
        taskcontinuumActor?: { clientId?: string }
        taskcontinuumCollaboration?: unknown
      } | undefined
      if (meta?.taskcontinuumCollaboration !== undefined) {
        throw new AgentHostInteractiveActionRejectedError('authorization')
      }
      const existingAuthorClientId = meta?.taskcontinuumActor?.clientId
      if (existingAuthorClientId !== editorActor?.clientId) {
        throw new AgentHostInteractiveActionRejectedError('authorization')
      }
      if (active.remotePendingRelays?.has(id) && !remoteOrigin?.relay) {
        throw new AgentHostInteractiveActionRejectedError('authorization')
      }
    }
    const initial = this.chat.findPendingMessage(id)
    if (!initial || (initial.kind ?? 'queued') !== update.expectedKind || this.chat.hasTurn(id) || this.chat.hasConsumedPendingMessage(id)) {
      throw new AgentHostInteractiveActionRejectedError('staleState')
    }
    assertAuthoritativeEditor(initial)
    const effectiveKind = update.nextKind ?? update.expectedKind
    const targetSteeringTurnId = effectiveKind === 'steering'
      ? (update.expectedTurnId ?? this.chat.sendState.activeTurnId)
      : undefined
    if (effectiveKind === 'steering') {
      if (!this.chat.sendState.activeTurnId) {
        throw new Error('No turn is currently running to steer.')
      }
      if (targetSteeringTurnId !== this.chat.sendState.activeTurnId) {
        throw new AgentHostInteractiveActionRejectedError('staleState')
      }
    }
    return this.runPendingMutation(async () => {
      await authorize()
      if (this.current !== active || !this.connected || this.readOnly) {
        throw new Error('The connection changed before updating the pending message.')
      }
      const latest = this.chat.findPendingMessage(id)
      if (!latest || (latest.kind ?? 'queued') !== update.expectedKind || this.chat.hasTurn(id) || this.chat.hasConsumedPendingMessage(id)) {
        throw new AgentHostInteractiveActionRejectedError('staleState')
      }
      assertAuthoritativeEditor(latest)
      if (effectiveKind === 'steering' && this.chat.sendState.activeTurnId !== targetSteeringTurnId) {
        throw new AgentHostInteractiveActionRejectedError('staleState')
      }
      if (this.isGateway) {
        this.pruneInactivePendingRelays(active)
        let addedSentPending = false
        let localRelayToken = active.sentPendingRelayTokens?.get(id)
        const alreadyTrackedLocally = Boolean(active.sentPendingIds?.has(id))
        if (effectiveKind === 'queued' && !alreadyTrackedLocally
          && this.executeRelayedTool && toolRelayCapabilitySchema.safeParse(this.initialized?._meta?.taskcontinuumCollaboration).success) {
          localRelayToken = randomUUID()
          active.sentPendingIds ??= new Set()
          active.sentPendingIds.add(id)
          active.sentPendingRelayTokens ??= new Map()
          active.sentPendingRelayTokens.set(id, localRelayToken)
          addedSentPending = true
        }
        try {
          let rawReceipt: unknown
          try {
            rawReceipt = await abortable(
              this.requestExtension(active, DISPATCH_ACTION_RPC_METHOD, {
                version: 2,
                channel: this.target.chatId,
                ...(localRelayToken && this.supportsPendingRelayTokens ? { relayToken: localRelayToken } : {}),
                updatePending: {
                  id,
                  expectedKind: update.expectedKind,
                  ...(update.nextKind ? { nextKind: update.nextKind } : {}),
                  ...(update.text !== undefined ? { text: update.text } : {}),
                  ...(targetSteeringTurnId ? { expectedTurnId: targetSteeringTurnId } : {}),
                },
              }),
              AbortSignal.timeout(this.confirmationTimeoutMs),
            )
          } catch (rpcError) {
            throw new AgentHostInteractiveActionRejectedError('unconfirmed', { cause: rpcError })
          }
          const receipt = interactiveActionReceiptSchema.parse(rawReceipt)
          if (receipt.status === 'rejected') {
            throw new AgentHostInteractiveActionRejectedError(receipt.reason)
          }
        } catch (error) {
          const unconfirmed = error instanceof AgentHostInteractiveActionRejectedError && error.reason === 'unconfirmed'
          if (unconfirmed) {
            active.unconfirmedPendingIds ??= new Set()
            active.unconfirmedPendingIds.delete(id)
            if (active.unconfirmedPendingIds.size >= MAX_PENDING_CHAT_MESSAGES * 2) {
              active.unconfirmedPendingIds.delete(active.unconfirmedPendingIds.values().next().value!)
            }
            active.unconfirmedPendingIds.add(id)
          } else if (addedSentPending) {
            // Only undo a registration created by THIS operation; never wipe pre-existing relays when a follow-up edit is rejected!
            active.sentPendingIds?.delete(id)
            if (localRelayToken && active.sentPendingRelayTokens?.get(id) === localRelayToken) {
              active.sentPendingRelayTokens.delete(id)
            }
          }
          throw error
        }
        return
      }
      // Phase 1: Atomically dequeue on the Native Host BEFORE sending `chat/pendingMessageSet`.
      // If the item was already promoted/removed or changed kind before Phase 1 applied on the Native Host,
      // `chat/pendingMessageRemoved` is a pure Native no-op and Phase 2 is NEVER sent (zero duplicate turns).
      let removedEntry: ReturnType<AgentHostChatState['findPendingMessage']>
      let alreadyConsumedBeforeRemove = false
      let orderBeforeRemove: string[] = []
      await this.dispatchNativeConfirmedChatAction(active, {
        type: 'chat/pendingMessageRemoved' as ChatPendingMessageRemovedAction['type'],
        kind: update.expectedKind as PendingMessageKind,
        id,
      }, {
        preservePendingRelayOnRemove: true,
        captureBeforeApply: () => {
          removedEntry = this.chat.findPendingMessage(id)
          alreadyConsumedBeforeRemove = this.chat.hasTurn(id) || this.chat.hasConsumedPendingMessage(id)
          orderBeforeRemove = (this.chat.value?.queuedMessages ?? []).map((item) => item.id)
        },
      })
      if (!removedEntry || (removedEntry.kind ?? 'queued') !== update.expectedKind || alreadyConsumedBeforeRemove) {
        throw new AgentHostInteractiveActionRejectedError('staleState')
      }
      assertAuthoritativeEditor(removedEntry)
      const originalIndex = orderBeforeRemove.indexOf(id)
      const predecessorsBeforeRemove = new Set(originalIndex > 0 ? orderBeforeRemove.slice(0, originalIndex) : [])
      const successorsBeforeRemove = originalIndex >= 0 ? orderBeforeRemove.slice(originalIndex + 1) : []
      const hasSuccessorPromotedAhead = () => successorsBeforeRemove.some(
        (succId) => this.chat.hasConsumedPendingMessage(succId) || this.chat.hasTurn(succId),
      )
      const computeRelativeOrder = (currentIds: readonly string[]): string[] | undefined => {
        if (!currentIds.includes(id) || currentIds.length <= 1) return undefined
        const others = currentIds.filter((itemId) => itemId !== id)
        let insertAfter = -1
        for (let i = 0; i < others.length; i++) {
          if (predecessorsBeforeRemove.has(others[i])) insertAfter = i
        }
        const targetIndex = insertAfter + 1
        if (currentIds.indexOf(id) === targetIndex) return undefined
        const nextOrder = others.slice()
        nextOrder.splice(targetIndex, 0, id)
        return nextOrder
      }
      const restoreRelativeOrder = async () => {
        let desiredOrder = computeRelativeOrder((this.chat.value?.queuedMessages ?? []).map((item) => item.id))
        if (!desiredOrder) return
        for (let attempt = 0; attempt < 2; attempt++) {
          await authorize()
          if (this.current !== active || !this.connected || this.readOnly || !this.chat.findPendingMessage(id)) {
            throw new AgentHostInteractiveActionRejectedError('unconfirmed')
          }
          let idsBeforeReorder: string[] = []
          await this.dispatchNativeConfirmedChatAction(active, {
            type: 'chat/queuedMessagesReordered' as ChatQueuedMessagesReorderedAction['type'],
            order: desiredOrder,
          }, {
            captureBeforeApply: () => {
              idsBeforeReorder = (this.chat.value?.queuedMessages ?? []).map((item) => item.id)
            },
          })
          const expectedAtEcho = computeRelativeOrder(idsBeforeReorder) ?? idsBeforeReorder
          const actualAfterEcho = (this.chat.value?.queuedMessages ?? []).map((item) => item.id)
          const cleanMatch = actualAfterEcho.includes(id)
            && expectedAtEcho.length === actualAfterEcho.length
            && expectedAtEcho.every((itemId, idx) => actualAfterEcho[idx] === itemId)
          if (cleanMatch) return
          desiredOrder = expectedAtEcho
        }
        throw new AgentHostInteractiveActionRejectedError('unconfirmed')
      }
      const cleanupConfirmedRemovedRelay = () => {
        this.releaseConfirmedRemovedRelay(active, id)
      }
      const markOutcomeUnknownRelay = () => {
        active.unconfirmedPendingIds ??= new Set()
        active.unconfirmedPendingIds.delete(id)
        if (active.unconfirmedPendingIds.size >= MAX_PENDING_CHAT_MESSAGES * 2) {
          active.unconfirmedPendingIds.delete(active.unconfirmedPendingIds.values().next().value!)
        }
        active.unconfirmedPendingIds.add(id)
      }
      try {
        await authorize()
      } catch (authError) {
        cleanupConfirmedRemovedRelay()
        throw new AgentHostInteractiveActionRejectedError('unconfirmed', { cause: authError })
      }
      if (this.current !== active || !this.connected || this.readOnly) {
        cleanupConfirmedRemovedRelay()
        throw new AgentHostInteractiveActionRejectedError('unconfirmed')
      }
      if (effectiveKind === 'steering' && this.chat.sendState.activeTurnId !== targetSteeringTurnId) {
        if (update.expectedKind === 'queued' && this.chat.sendState.activeTurnId !== undefined) {
          try {
            await this.dispatchNativeConfirmedChatAction(active, {
              type: 'chat/pendingMessageSet' as ChatPendingMessageSetAction['type'],
              kind: 'queued' as PendingMessageKind,
              id,
              message: structuredClone(removedEntry.message),
            })
            await restoreRelativeOrder()
          } catch (restoreError) {
            const restoreUnconfirmed = restoreError instanceof AgentHostInteractiveActionRejectedError && restoreError.reason === 'unconfirmed'
            if (restoreUnconfirmed) markOutcomeUnknownRelay()
            else cleanupConfirmedRemovedRelay()
            throw new AgentHostInteractiveActionRejectedError('unconfirmed', { cause: restoreError })
          }
        } else {
          cleanupConfirmedRemovedRelay()
        }
        throw new AgentHostInteractiveActionRejectedError('unconfirmed')
      }
      this.pruneInactivePendingRelays(active)
      let addedRemoteRelay = false
      const hadExistingRemoteRelay = Boolean(active.remotePendingRelays?.has(id))
      if (effectiveKind === 'queued' && remoteOrigin?.relay) {
        active.remotePendingRelays ??= new Map()
        active.remotePendingRelays.set(id, remoteOrigin.relay)
        active.remotePendingRelayTargets ??= new Map()
        const existingTargets = active.remotePendingRelayTargets.get(id) ?? []
        const updatedTargets = existingTargets.filter(
          (entry) => entry.relay !== remoteOrigin.relay && (!remoteOrigin.clientKey || entry.clientKey !== remoteOrigin.clientKey),
        )
        if (updatedTargets.length >= 8) updatedTargets.shift()
        updatedTargets.push({
          relay: remoteOrigin.relay,
          ...(remoteOrigin.clientKey ? { clientKey: remoteOrigin.clientKey } : {}),
          ...(remoteOrigin.relayToken ? { relayToken: remoteOrigin.relayToken } : {}),
        })
        active.remotePendingRelayTargets.set(id, updatedTargets)
        addedRemoteRelay = !hadExistingRemoteRelay
      }
      let phase2TurnMismatch = false
      try {
        await this.dispatchNativeConfirmedChatAction(active, {
          type: 'chat/pendingMessageSet' as ChatPendingMessageSetAction['type'],
          kind: effectiveKind as PendingMessageKind,
          id,
          message: {
            ...structuredClone(removedEntry.message),
            ...(update.text !== undefined ? { text: update.text } : {}),
          },
        }, {
          captureBeforeApply: () => {
            if (effectiveKind === 'steering') {
              const currentTurnId = this.chat.sendState.activeTurnId
              if (!currentTurnId || (targetSteeringTurnId && currentTurnId !== targetSteeringTurnId)) {
                phase2TurnMismatch = true
              }
            }
          },
        })
      } catch (error) {
        const unconfirmed = error instanceof AgentHostInteractiveActionRejectedError && error.reason === 'unconfirmed'
        if (unconfirmed) {
          markOutcomeUnknownRelay()
        } else {
          if (addedRemoteRelay) active.remotePendingRelays?.delete(id)
          cleanupConfirmedRemovedRelay()
        }
        throw new AgentHostInteractiveActionRejectedError('unconfirmed', { cause: error })
      }
      if (!phase2TurnMismatch && this.chat.findPendingMessage(id)) {
        try {
          await restoreRelativeOrder()
        } catch (reorderError) {
          throw new AgentHostInteractiveActionRejectedError('unconfirmed', { cause: reorderError })
        }
      }
      if (phase2TurnMismatch) {
        if (effectiveKind === 'steering' && this.chat.findPendingMessage(id)) {
          const stillAuthorized = await authorize().then(() => true, () => false)
          if (stillAuthorized && this.current === active && this.connected && !this.readOnly && this.chat.findPendingMessage(id)) {
            await this.dispatchNativeConfirmedChatAction(active, {
              type: 'chat/pendingMessageRemoved' as ChatPendingMessageRemovedAction['type'],
              kind: 'steering' as PendingMessageKind,
              id,
            }).catch(() => {})
          }
        }
        throw new AgentHostInteractiveActionRejectedError('unconfirmed')
      }
      if (hasSuccessorPromotedAhead()) {
        throw new AgentHostInteractiveActionRejectedError('unconfirmed')
      }
    })
  }

  async removePendingMessage(rawId: string, rawKind: AgentHostPendingMessageKind, authorize: () => Promise<void>): Promise<void> {
    const id = agentHostPendingIdSchema.parse(rawId)
    const kind = agentHostPendingKindSchema.parse(rawKind)
    await this.open()
    await authorize()
    const active = this.current
    if (!active || !this.connected || this.readOnly) {
      throw new Error('The original Agent Host is offline or read-only.')
    }
    return this.runPendingMutation(async () => {
      await authorize()
      if (this.current !== active || !this.connected || this.readOnly) {
        throw new Error('The original Agent Host is offline or read-only.')
      }
      // Keep sentPendingIds/remotePendingRelays until the Host confirms removal,
      // so an interleaved promotion into chat/turnStarted never loses its tool relay.
      await this.dispatchInteractiveChatAction(active, {
        type: 'chat/pendingMessageRemoved' as ChatPendingMessageRemovedAction['type'],
        kind: kind as PendingMessageKind,
        id,
      })
      if (this.isGateway && !this.chat.findPendingMessage(id) && !this.chat.hasConsumedPendingMessage(id)) {
        active.sentPendingIds?.delete(id)
        active.sentPendingRelayTokens?.delete(id)
      }
    })
  }

  async confirmToolCall(rawRequest: AgentHostToolConfirmation, authorize: () => Promise<void>): Promise<void> {
    const request = agentHostToolConfirmationSchema.parse(rawRequest)
    await this.open()
    await authorize()
    const active = this.current
    if (!active || !this.connected || !this.chat.loaded || this.readOnly) {
      throw new Error('The original Agent Host is offline or read-only.')
    }
    if (this.chat.sendState.activeTurnId !== request.turnId) {
      throw new Error('This tool call is no longer awaiting confirmation in the active turn.')
    }
    const partTool = this.chat.activeParts.find(
      (part): part is Extract<typeof part, { kind: 'toolCall' }> =>
        part.kind === 'toolCall' && part.toolCall.toolCallId === request.toolCallId,
    )?.toolCall
    const sessionState = this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined
    const sessionTool = scopedSessionInputNeeded(sessionState, this.target.chatId).find(
      (entry): entry is Extract<SessionInputRequest, { kind: 'toolConfirmation' }> =>
        entry.kind === 'toolConfirmation' && entry.turnId === request.turnId && entry.toolCall.toolCallId === request.toolCallId,
    )?.toolCall
    const toolCall = partTool ?? sessionTool
    if (!toolCall || toolCall.contributor?.kind === 'client') {
      throw new Error('This tool call is not eligible for user confirmation.')
    }
    await authorize()
    if (this.current !== active || !this.connected || this.readOnly || this.chat.sendState.activeTurnId !== request.turnId) {
      throw new Error('The connection or active turn changed before confirmation was sent.')
    }
    if (request.stage === 'parameter') {
      if (toolCall.status !== 'pending-confirmation') {
        throw new Error('This tool call is no longer awaiting parameter confirmation.')
      }
      if (request.selectedOptionId !== undefined) {
        const option = toolCall.options?.find((candidate) => candidate.id === request.selectedOptionId)
        if (!option || (option.kind === 'approve') !== request.approved) {
          throw new Error('The selected confirmation option is not valid for this tool call.')
        }
      }
      if (request.approved) {
        if (request.editedToolInput !== undefined && toolCall.editable !== true) {
          throw new Error('This tool call does not allow editing parameters.')
        }
        await this.dispatchInteractiveChatAction(active, {
          type: 'chat/toolCallConfirmed' as ChatToolCallConfirmedAction['type'],
          turnId: request.turnId,
          toolCallId: request.toolCallId,
          approved: true,
          confirmed: 'user-action' as ToolCallConfirmationReason,
          ...(request.selectedOptionId ? { selectedOptionId: request.selectedOptionId } : {}),
          ...(request.editedToolInput !== undefined ? { editedToolInput: request.editedToolInput } : {}),
        })
      } else {
        const reason = (request.reason ?? (request.selectedOptionId === 'skip' ? 'skipped' : 'denied')) as
          | ToolCallCancellationReason.Denied
          | ToolCallCancellationReason.Skipped
        await this.dispatchInteractiveChatAction(active, {
          type: 'chat/toolCallConfirmed' as ChatToolCallConfirmedAction['type'],
          turnId: request.turnId,
          toolCallId: request.toolCallId,
          approved: false,
          reason,
          ...(request.selectedOptionId ? { selectedOptionId: request.selectedOptionId } : {}),
          ...(request.reasonMessage ? { reasonMessage: request.reasonMessage } : {}),
        })
      }
      return
    }
    if (toolCall.status !== 'pending-result-confirmation') {
      throw new Error('This tool call is no longer awaiting result confirmation.')
    }
    await this.dispatchInteractiveChatAction(active, {
      type: 'chat/toolCallResultConfirmed' as ChatToolCallResultConfirmedAction['type'],
      turnId: request.turnId,
      toolCallId: request.toolCallId,
      approved: request.approved,
    })
  }

  async completeInput(rawRequest: AgentHostInputCompletion, authorize: () => Promise<void>): Promise<void> {
    const request = agentHostInputCompletionSchema.parse(rawRequest)
    await this.open()
    await authorize()
    const active = this.current
    if (!active || !this.connected || !this.chat.loaded || this.readOnly) {
      throw new Error('The original Agent Host is offline or read-only.')
    }
    const partRequest = this.chat.activeParts.find(
      (part): part is Extract<typeof part, { kind: 'inputRequest' }> =>
        part.kind === 'inputRequest' && part.response === undefined && part.request.id === request.requestId,
    )?.request
    const sessionState = this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined
    const sessionRequest = scopedSessionInputNeeded(sessionState, this.target.chatId).find(
      (entry): entry is Extract<SessionInputRequest, { kind: 'chatInput' }> =>
        entry.kind === 'chatInput' && entry.request.id === request.requestId,
    )?.request
    const targetRequest: ChatInputRequest | undefined = partRequest ?? sessionRequest
    if (!targetRequest) {
      throw new Error('This input request is no longer awaiting a response.')
    }
    const questions = targetRequest.questions ?? []
    const questionById = new Map(questions.map((question) => [question.id, question]))
    for (const [questionId, answer] of Object.entries(request.answers ?? {})) {
      const question = questionById.get(questionId)
      if (!question) throw new Error(`Unknown input question: ${questionId}.`)
      if (answer.state === 'skipped') continue
      if (question.kind === 'text' && answer.value.kind !== 'text') throw new Error(`Question '${questionId}' requires a text answer.`)
      if ((question.kind === 'number' || question.kind === 'integer') && (answer.value.kind !== 'number' || (question.kind === 'integer' && !Number.isInteger(answer.value.value)))) {
        throw new Error(`Question '${questionId}' requires a valid ${question.kind} answer.`)
      }
      if (question.kind === 'boolean' && answer.value.kind !== 'boolean') throw new Error(`Question '${questionId}' requires a boolean answer.`)
      if (question.kind === 'single-select' && answer.value.kind !== 'selected') throw new Error(`Question '${questionId}' requires a single selection.`)
      if (question.kind === 'multi-select' && answer.value.kind !== 'selected-many') throw new Error(`Question '${questionId}' requires a multi-select answer.`)
    }
    if (request.response === 'accept') {
      const merged = { ...(targetRequest.answers ?? {}), ...(request.answers ?? {}) }
      for (const question of questions) {
        if (!question.required) continue
        const submitted = merged[question.id]
        if (!submitted || submitted.state !== 'submitted') {
          throw new Error(`Answer required question '${question.title || question.message}' before submitting.`)
        }
        if (question.kind === 'text' && submitted.value.kind === 'text' && question.min !== undefined && submitted.value.value.length < question.min) {
          throw new Error(`Question '${question.title || question.message}' requires at least ${question.min} characters.`)
        }
      }
    }
    await authorize()
    if (this.current !== active || !this.connected || this.readOnly) {
      throw new Error('The connection changed before submitting the input response.')
    }
    await this.dispatchInteractiveChatAction(active, {
      type: 'chat/inputCompleted' as ChatInputCompletedAction['type'],
      requestId: request.requestId,
      response: request.response as ChatInputResponseKind,
      ...(request.answers && Object.keys(request.answers).length ? { answers: request.answers as ChatInputCompletedAction['answers'] } : {}),
    })
  }

  async setChatConfig(rawConfig: Record<string, ChatConfigScalar>, authorize: () => Promise<void>): Promise<void> {
    await this.open()
    await authorize()
    const active = this.current
    if (!active || !this.connected || !this.chat.loaded || this.readOnly) {
      throw new Error('The original Agent Host is offline or read-only.')
    }
    if (!this.initialized || compareProtocolVersions(this.initialized.protocolVersion, '1.1.0') < 0) {
      throw new Error('Update the Agent Host to AHP 1.1.0 or newer to change per-chat configuration.')
    }
    const sessionState = this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined
    const validated = validateChatConfigPatch(sessionState?.config, this.chat.config, rawConfig)
    await authorize()
    if (this.current !== active || !this.connected || this.readOnly) {
      throw new Error('The connection changed before updating per-chat configuration.')
    }
    await this.dispatchInteractiveChatAction(active, {
      type: 'chat/configChanged' as ChatConfigChangedAction['type'],
      config: validated,
    })
  }

  async rename(title: string, authorize: () => Promise<void>): Promise<void> {
    const trimmed = z.string().trim().min(1).max(MAX_SESSION_TITLE_LENGTH).parse(title)
    await this.open()
    await authorize()
    const active = this.current
    if (!active || !this.connected || this.readOnly) {
      throw new Error('The original Agent Host is offline or read-only.')
    }
    active.client.dispatch(this.target.sessionId, {
      type: 'session/titleChanged' as SessionTitleChangedAction['type'],
      title: trimmed,
    })
  }

  private offline(active: NonNullable<typeof this.current>, reason: NonNullable<AgentHostDiagnosticDetails['reason']>, error?: unknown): void {
    if (this.current !== active) return
    const state = active.client.connectionState
    this.lastSizeFailure = agentHostSizeLimit(error ?? (state.status === 'closed' && state.reason.type === 'transport' ? state.reason.error : undefined))
    this.diagnose('connection.offline', { traceId: active.traceId, status: 'closed', reason, ...(this.lastSizeFailure ? { error: this.lastSizeFailure } : {}) })
    this.current = undefined
    this.modelCatalog = undefined
    this.historyTransfer = undefined
    this.connected = false
    clearInterval(this.heartbeat)
    active.abort.abort()
    void active.client.shutdown()
    this.terminalSubscriptions.clear()
    this.terminalRequests.clear()
    this.subscribing.clear()
    for (const command of this.commands) if (command.state === 'pending') command.state = 'uncertain'
    void this.save().catch(() => undefined)
    this.error = this.lastSizeFailure?.message ?? 'Agent Host disconnected. Restoring state only; messages are never replayed.'
    this.emit({ type: 'state' })
    this.scheduleRecovery()
  }

  private scheduleRecovery(): void {
    if (this.closed || this.retry || this.lastSizeFailure || !this.listeners.size) return
    const attempt = this.failures + 1
    const retryMs = Math.min(30000, 1000 * 2 ** Math.min(this.failures++, 5))
    this.diagnose('connection.retry', { status: 'scheduled', attempt, retryMs })
    this.retry = setTimeout(() => { this.retry = undefined; void this.open().catch(() => undefined) }, retryMs)
    this.retry.unref()
  }

  async close(): Promise<void> {
    this.closed = true
    clearTimeout(this.retry)
    clearInterval(this.heartbeat)
    const active = this.current
    if (active) this.offline(active, 'shutdown')
    await active?.client.shutdown().catch(() => undefined)
    await this.opening?.catch(() => undefined)
    if (this.historyLoading) await Promise.allSettled([this.historyLoading.promise])
    if (this.nativeHistoryLoading) await Promise.allSettled([this.nativeHistoryLoading.promise])
    await this.writing
    const chat = this.chat.toSnapshot()
    try {
      if (chat) {
        const paged = Boolean(this.historyPage || this.chat.nativeHistoryCursor)
        const text = JSON.stringify({
          schemaVersion: paged ? 3 : 2, target: this.target, chat,
          ...(this.historyPage ? { history: this.historyPage } : {}),
        }) + '\n'
        const bytes = Buffer.byteLength(text)
        if (bytes > AGENT_HOST_LIMITS.cacheBytes) throw new AgentHostSizeLimitError('cache', AGENT_HOST_LIMITS.cacheBytes, bytes)
        await writeTextAtomic(`${this.file}.cache.json`, text)
        this.diagnose('connection.cache', { status: 'ok', step: 'cache', bytes })
      }
    } catch (error) {
      this.diagnose('connection.cache', { status: 'error', step: 'cache', error })
      throw error
    } finally {
      this.listeners.clear()
      this.diagnose('connection.close', { status: 'closed', reason: 'shutdown' })
    }
  }
}