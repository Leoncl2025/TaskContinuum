import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { AhpClient, RpcError } from '@microsoft/agent-host-protocol/client'
import type { AhpTransport, ServerRequestHandler, Subscription } from '@microsoft/agent-host-protocol/client'
import { MessageKind, sessionReducer, terminalReducer } from '@microsoft/agent-host-protocol'
import type { ActionEnvelope, ChatAction, ChatConfigChangedAction, ChatInputCompletedAction, ChatPendingMessageRemovedAction, ChatPendingMessageSetAction, ChatState, ChatToolCallCompleteAction, ChatToolCallConfirmedAction, ChatToolCallResultConfirmedAction, ChatTurnStartedAction, ChatTurnCancelledAction, InitializeResult, MessageEmbeddedResourceAttachment, ModelSelection, PendingMessageKind, SessionActiveClientRemovedAction, SessionActiveClientSetAction, SessionConfigChangedAction, SessionConfigPropertySchema, SessionConfigState, SessionModelInfo, SessionState, SessionTitleChangedAction, Snapshot, TerminalState } from '@microsoft/agent-host-protocol'
import type { AgentHostHistoryTransfer, AgentHostInputSubmission, AgentHostProtocolVersion, AgentHostSessionConfigOption, AgentHostSessionConfigPatch, AgentHostSessionConfigProperty, AgentHostSessionConfigView, AgentHostTarget, AgentHostToolConfirmation, AgentHostView } from '../shared/agentHost'
import { agentHostProtocolVersions, MAX_QUEUED_CHAT_MESSAGES, MAX_SESSION_TITLE_LENGTH } from '../shared/agentHost'
import { chatSubmissionSchema } from '../shared/chatAttachments'
import type { ChatImageAttachment } from '../shared/chatAttachments'
import { COLLABORATION_LIMITS, CollaborationError, RELAYED_COLLABORATION_SOURCE_KEY, taskContinuumCollaborationSendMetaSchema } from '../shared/sessionCollaboration'
import type { TaskContinuumCollaborationMeta } from '../shared/sessionCollaboration'
import { modelConfigErrors, sanitizeInheritedModelSelection } from '../shared/agentHostModelConfig'
import { AgentHostChatState, AgentHostHistoryCursorError } from './agentHostState'
import { agentHostDiagnosticChannel, logAgentHostDiagnostic } from './agentHostDiagnostics'
import type { AgentHostDiagnosticDetails, AgentHostDiagnosticEvent } from './agentHostDiagnostics'
import { agentHostInputSubmissionSchema, agentHostKey, agentHostModelInfoSchema, agentHostModelSelectionSchema, agentHostSessionConfigPatchSchema, agentHostTargetSchema, agentHostTerminalIdSchema, agentHostToolConfirmationSchema, requireAgentHostProtocolVersion } from './agentHostProtocol'
import { JsonFileSizeError, readJsonBounded, writeJsonAtomic, writeTextAtomic } from './shared/storage'
import { abortable } from './shared/abortable'
import { AGENT_HOST_LIMITS, AgentHostSizeLimitError, agentHostSizeLimit } from './agentHostLimits'
import {
  AgentHostQueueBusyError,
  AgentHostQueueLimitError,
  AgentHostQueueNotDispatchedError,
  AgentHostQueuedMessageAlreadyStartedError,
  AgentHostQueuedMessageNotFoundError,
  AgentHostTurnNotDispatchedError,
  BOUNDED_QUEUE_DEDUP_CAPABILITY,
  INTERACTIVE_ACTIONS_CAPABILITY,
  interactionReceiptSchema,
  interactionRejectionMessage,
  interactiveActionsVersion,
  QUEUE_DELIVERY_CAPABILITY,
  queueDeliveryReceiptSchema,
  REMOVE_QUEUE_METHOD,
  removeQueuedReceiptSchema,
  SUBMISSION_ID_META_KEY,
  SUBMIT_INTERACTION_METHOD,
  SUBMIT_QUEUE_METHOD,
  SUBMIT_TURN_METHOD,
  TURN_DELIVERY_CAPABILITY,
  turnDeliveryReceiptSchema,
  VERIFY_HISTORY_META_KEY,
} from './agentHostDelivery'
import {
  AgentHostSnapshotSupersededError, SNAPSHOT_TRANSFER_LIMITS, SNAPSHOT_TRANSFER_METHODS, chatSnapshotCacheCapabilitySchema, chunkedSnapshotCapabilitySchema,
  historyContainsTurnResponseSchema, isAgentHostSnapshotSuperseded, pagedChatHistoryCapabilitySchema,
  receiveChunkedChatSnapshot, removePartialSnapshotFiles, snapshotHistoryPageSchema,
} from './agentHostSnapshotTransfer'
import type { ChunkedSnapshotCapability, SnapshotHistoryPage } from './agentHostSnapshotTransfer'
import type { NativeToolChannel } from './taskContinuumAgentHostTools'
import {
  TOOL_RELAY_CAPABILITY, TOOL_RELAY_LIMITS, TOOL_RELAY_METHOD, toolRelayCapabilitySchema, toolRelayRequestSchema,
} from './taskContinuumToolRelay'
import type { ExecuteRelayedTool, RelayToolToCaller, ToolRelayResult } from './taskContinuumToolRelay'
import { taskContinuumToolFailure } from './taskContinuumTools'

export type AgentHostEvent = { type: 'action'; envelope: ActionEnvelope } | { type: 'snapshot'; snapshot: Snapshot } | { type: 'state' | 'history-progress' }
export function isAgentHostTurnBoundary(event: AgentHostEvent): boolean {
  return event.type === 'action' && ['chat/turnStarted', 'chat/turnComplete', 'chat/turnCancelled', 'chat/error', 'chat/turnResume'].includes(event.envelope.action.type)
}
const commandSchema = z.object({
  id: z.uuid(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.enum(['pending', 'uncertain', 'confirmed', 'failed', 'abandoned']),
}).strict()
const legacyReadCommandSchema = commandSchema.extend({
  kind: z.enum(['turn', 'queue']).optional(),
}).strict()
const ledgerSchema = z.object({ schemaVersion: z.literal(2), target: agentHostTargetSchema, commands: z.array(commandSchema).max(1000) }).strict()
const legacyReadLedgerSchema = z.object({ schemaVersion: z.literal(2), target: agentHostTargetSchema, commands: z.array(legacyReadCommandSchema).max(1000) }).strict()
const MAX_EVICTED_QUEUE_IDS = 10_000
const MAX_UNTRACKED_DEDUP_PAGES = 8
const MAX_UNTRACKED_DEDUP_MS = 8_000
const queueLedgerReadSchema = z.discriminatedUnion('schemaVersion', [
  z.object({
    schemaVersion: z.literal(1),
    target: agentHostTargetSchema,
    commands: z.array(commandSchema).max(1000),
    evicted: z.boolean().optional(),
  }).strict(),
  z.object({
    schemaVersion: z.literal(2),
    target: agentHostTargetSchema,
    commands: z.array(commandSchema).max(1000),
    evictedIds: z.array(z.uuid()).max(MAX_EVICTED_QUEUE_IDS).optional(),
    untrackedEviction: z.boolean().optional(),
  }).strict(),
])
const queueLedgerWriteSchema = z.object({
  schemaVersion: z.literal(2),
  target: agentHostTargetSchema,
  commands: z.array(commandSchema).max(1000),
  evictedIds: z.array(z.uuid()).max(MAX_EVICTED_QUEUE_IDS).optional(),
  untrackedEviction: z.boolean().optional(),
}).strict()
const cacheSchema = z.discriminatedUnion('schemaVersion', [
  z.object({ schemaVersion: z.literal(2), target: agentHostTargetSchema, chat: z.unknown() }).strict(),
  z.object({ schemaVersion: z.literal(3), target: agentHostTargetSchema, chat: z.unknown(), history: snapshotHistoryPageSchema.optional() }).strict(),
])
type Command = z.infer<typeof commandSchema>
type ModelCatalog = Pick<SessionModelInfo, 'id' | 'name' | 'provider' | 'configSchema'>[]
const TURN_CONFIRMATION_TIMEOUT_MS = 15_000
const SAFE_SESSION_CONFIG_PROPERTY_KEYS = ['mode', 'autoApprove'] as const
const SAFE_SESSION_CONFIG_VALUE_KEYS = ['mode', 'autoApprove', 'availableApprovalModes', 'effectiveApprovalMode'] as const

function isSafePrimitiveConfigValue(value: unknown): value is string | boolean {
  return (typeof value === 'string' && value.length <= 64) || typeof value === 'boolean'
}

export function sanitizeGatewaySessionConfigPatch(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const source = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of SAFE_SESSION_CONFIG_VALUE_KEYS) {
    if (!Object.hasOwn(source, key)) continue
    const val = source[key]
    if ((key === 'mode' || key === 'autoApprove') && isSafePrimitiveConfigValue(val)) {
      out[key] = val
    } else if (key === 'effectiveApprovalMode' && typeof val === 'string' && val.length <= 64) {
      out[key] = val
    } else if (key === 'availableApprovalModes' && Array.isArray(val) && val.length <= 16 && val.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 64)) {
      out[key] = [...val]
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeGatewaySessionConfig(config: SessionConfigState | undefined): SessionConfigState | undefined {
  if (!config?.schema?.properties || typeof config.schema.properties !== 'object') return undefined
  const safeProperties: Record<string, SessionConfigPropertySchema> = {}
  for (const key of SAFE_SESSION_CONFIG_PROPERTY_KEYS) {
    const prop = config.schema.properties[key]
    if (!prop || typeof prop !== 'object') continue
    if (prop.type !== 'string' && prop.type !== 'boolean') continue
    safeProperties[key] = {
      type: prop.type,
      title: typeof prop.title === 'string' ? prop.title.slice(0, 120) : key,
      ...(typeof prop.description === 'string' ? { description: prop.description.slice(0, 500) } : {}),
      ...(Array.isArray(prop.enum) ? { enum: prop.enum.filter(isSafePrimitiveConfigValue).slice(0, 16) } : {}),
      ...(Array.isArray(prop.enumLabels) ? { enumLabels: prop.enumLabels.filter((s): s is string => typeof s === 'string').map((s) => s.slice(0, 80)).slice(0, 16) } : {}),
      ...(Array.isArray(prop.enumDescriptions) ? { enumDescriptions: prop.enumDescriptions.filter((s): s is string => typeof s === 'string').map((s) => s.slice(0, 300)).slice(0, 16) } : {}),
      ...(isSafePrimitiveConfigValue(prop.default) ? { default: prop.default } : {}),
      ...(typeof prop.readOnly === 'boolean' ? { readOnly: prop.readOnly } : {}),
      ...(typeof prop.sessionMutable === 'boolean' ? { sessionMutable: prop.sessionMutable } : {}),
      ...(typeof prop.chatMutable === 'boolean' ? { chatMutable: prop.chatMutable } : {}),
    }
  }
  if (Object.keys(safeProperties).length === 0) return undefined
  return {
    schema: { type: 'object', properties: safeProperties },
    values: sanitizeGatewaySessionConfigPatch(config.values) ?? {},
  }
}

function describeModeOption(value: string | boolean, hostLabel?: string, hostDesc?: string): AgentHostSessionConfigOption {
  if (value === 'interactive' || value === 'default') {
    return { value, label: hostLabel ?? 'Interactive', description: hostDesc ?? 'Step-by-step collaboration', icon: 'comment-discussion' }
  }
  if (value === 'plan') {
    return { value, label: hostLabel ?? 'Plan', description: hostDesc ?? 'Plan first, execute when ready', icon: 'tasklist' }
  }
  if (value === 'autopilot') {
    return { value, label: hostLabel ?? 'Autopilot', description: hostDesc ?? 'Works autonomously within permissions', icon: 'rocket' }
  }
  return { value, label: hostLabel ?? String(value), ...(hostDesc ? { description: hostDesc } : {}) }
}

function describeAutoApproveOption(value: string | boolean, hostLabel?: string, hostDesc?: string): AgentHostSessionConfigOption {
  if (value === 'default' || value === 'none' || value === false) {
    return { value, label: hostLabel ?? 'Manual', description: hostDesc ?? 'Asks when approval settings don’t apply', icon: 'key' }
  }
  if (value === 'assisted') {
    return { value, label: hostLabel ?? 'Assisted', description: hostDesc ?? 'Evaluates risk before running tools', icon: 'sparkle' }
  }
  if (value === 'autoApprove' || value === true) {
    return { value, label: hostLabel ?? 'Allow all', description: hostDesc ?? 'Runs tool calls without asking', icon: 'warning' }
  }
  return { value, label: hostLabel ?? String(value), ...(hostDesc ? { description: hostDesc } : {}) }
}

function extractSessionConfigView(sessionState: SessionState | undefined, chatState: ChatState | undefined): AgentHostSessionConfigView | undefined {
  const chatConfig = chatState?.config as { schema?: { properties?: Record<string, SessionConfigPropertySchema> }; values?: Record<string, unknown> } | undefined
  const sessionConfig = sessionState?.config
  const chatProps = chatConfig?.schema?.properties
  const sessionProps = sessionConfig?.schema?.properties
  if (!chatProps && !sessionProps) return undefined

  const chatValues = chatConfig?.values
  const sessionValues = sessionConfig?.values
  const availableApprovalModes = Array.isArray(chatValues?.availableApprovalModes)
    ? chatValues.availableApprovalModes
    : Array.isArray(sessionValues?.availableApprovalModes)
      ? sessionValues.availableApprovalModes
      : undefined
  const effectiveApprovalMode = typeof chatValues?.effectiveApprovalMode === 'string'
    ? chatValues.effectiveApprovalMode
    : typeof sessionValues?.effectiveApprovalMode === 'string'
      ? sessionValues.effectiveApprovalMode
      : undefined

  function buildProperty(key: 'mode' | 'autoApprove'): AgentHostSessionConfigProperty | undefined {
    const prop = chatProps?.[key] ?? sessionProps?.[key]
    if (!prop || prop.readOnly === true || (prop.sessionMutable !== true && prop.chatMutable !== true)) return undefined
    const rawChoices = Array.isArray(prop.enum)
      ? prop.enum.filter(isSafePrimitiveConfigValue)
      : prop.type === 'boolean'
        ? [false, true]
        : []
    if (rawChoices.length === 0) return undefined

    const rawCurrent = chatValues && Object.hasOwn(chatValues, key)
      ? chatValues[key]
      : sessionValues && Object.hasOwn(sessionValues, key)
        ? sessionValues[key]
        : prop.default
    const currentValue = isSafePrimitiveConfigValue(rawCurrent) ? rawCurrent : rawChoices[0]

    const allowedSet = key === 'autoApprove' && availableApprovalModes && availableApprovalModes.length > 0
      ? new Set<unknown>([...availableApprovalModes, currentValue])
      : undefined
    const options: AgentHostSessionConfigOption[] = []
    rawChoices.forEach((choice, idx) => {
      if (allowedSet && typeof choice === 'string' && !allowedSet.has(choice)) return
      const hostLabel = prop.enumLabels?.[idx]
      const hostDesc = prop.enumDescriptions?.[idx]
      options.push(key === 'mode' ? describeModeOption(choice, hostLabel, hostDesc) : describeAutoApproveOption(choice, hostLabel, hostDesc))
    })
    if (options.length < 2) return undefined

    const channel: 'session' | 'chat' = prop.chatMutable === true && prop.sessionMutable !== true ? 'chat' : 'session'
    return {
      key,
      title: key === 'mode' ? 'Agent mode' : 'Permissions',
      ...(typeof prop.description === 'string' ? { description: prop.description } : {}),
      options,
      currentValue,
      ...(isSafePrimitiveConfigValue(prop.default) ? { defaultValue: prop.default } : {}),
      channel,
    }
  }

  const mode = buildProperty('mode')
  const autoApprove = buildProperty('autoApprove')
  if (!mode && !autoApprove) return undefined
  return {
    ...(mode ? { mode } : {}),
    ...(autoApprove ? { autoApprove } : {}),
    ...(effectiveApprovalMode ? { effectiveApprovalMode } : {}),
  }
}
type ActiveConnection = {
  client: AhpClient; clientId: string; abort: AbortController; traceId: string; toolCalls?: Set<string>
  remoteTurn?: { id: string; relay?: RelayToolToCaller }
  sentTurn?: { id: string; calls: Set<string>; running: number }
  remoteQueuedRelays?: Map<string, RelayToolToCaller | undefined>
  queuedTurns?: Set<string>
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
  private readonly snapshots = new Map<string, Snapshot>()
  private readonly listeners = new Set<(event: AgentHostEvent) => void>()
  private readonly dispatchWaiters = new Set<(envelope: ActionEnvelope, stateChanged: boolean) => void>()
  private retainers = 0
  private readonly subscribing = new Set<string>()
  private readonly terminalSubscriptions = new Map<string, Subscription>()
  private readonly terminalRequests = new Map<string, Promise<Snapshot>>()
  private readonly terminalLeases = new Map<string, number>()
  private readonly terminalStatus = new Map<string, { state: 'loading' | 'error'; error?: string }>()
  private referencedTerminals = new Set<string>()
  private activeTerminals = new Set<string>()
  private commands: Command[] = []
  private queueCommands: Command[] = []
  private evictedQueueIds = new Set<string>()
  private untrackedQueueEviction = false
  private loaded?: Promise<void>
  private writing: Promise<void> = Promise.resolve()
  private sending = false
  private reviewing = false
  private retry?: ReturnType<typeof setTimeout>
  private heartbeat?: ReturnType<typeof setInterval>
  private failures = 0
  private readonly file: string
  private initialized?: InitializeResult & { protocolVersion: AgentHostProtocolVersion }
  private modelWaiters = 0
  private modelCatalog?: {
    active: ActiveConnection
    models?: ModelCatalog
    pending?: Promise<ModelCatalog>
    failed?: boolean
  }

  constructor(readonly target: AgentHostTarget, directory: string, private readonly transport: (signal: AbortSignal, traceId: string) => Promise<AhpTransport>,
    readonly isNative = false, private readonly executeRelayedTool?: ExecuteRelayedTool) {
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
  get title(): string | undefined { return this.chat.title || (this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined)?.title }
  get supportsNativeCollaborationSource(): boolean {
    const capability = this.initialized?._meta?.taskcontinuumCollaboration
    return typeof capability === 'object' && capability !== null && 'nativeSource' in capability && capability.nativeSource === true
  }

  nativeToolChannel(): NativeToolChannel | undefined {
    const active = this.current
    const state = this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined
    if (!this.isNative || !active || !state || !this.connected || this.initialized?.protocolVersion !== '1.0.0') return undefined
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
    const queued = this.current?.remoteQueuedRelays
    if (queued) {
      for (const [queuedId, entryRelay] of queued) {
        if (entryRelay === relay) queued.set(queuedId, undefined)
      }
    }
  }

  private async receiveRelayedTool(active: ActiveConnection, value: unknown): Promise<ToolRelayResult> {
    const accepted = toolRelayRequestSchema.safeParse(value)
    if (!accepted.success || Buffer.byteLength(JSON.stringify(value)) > COLLABORATION_LIMITS.maxToolRequestBytes) {
      return taskContinuumToolFailure(new CollaborationError('INVALID_REQUEST', ''))
    }
    const request = accepted.data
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

  private get unresolvedCommand(): Command | undefined {
    return this.commands.find((command) => command.state === 'pending' || command.state === 'uncertain')
      ?? this.queueCommands.find((command) => command.state === 'pending' || command.state === 'uncertain')
  }

  canEvict(options?: { allowRemoteChatActivity?: boolean; protectNativeEmptySession?: boolean }): boolean {
    if (this.closed || this.retainers > 0 || this.listeners.size > 0) return false
    if (this.opening !== undefined || this.historyLoading !== undefined || this.nativeHistoryLoading !== undefined) return false
    if (this.modelCatalog?.pending !== undefined || this.terminalRequests.size > 0 || this.terminalLeases.size > 0) return false
    if (this.sending || this.reviewing || this.unresolvedCommand !== undefined) return false
    if (options?.protectNativeEmptySession && this.connected) {
      const sessionState = this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined
      if (!this.chat.loaded || sessionState?.lifecycle === 'creating'
        || (this.chat.completedTurns === 0 && !this.chat.nativeHistoryCursor && !this.chat.sendState.activeTurnId)) return false
    }
    if (!options?.allowRemoteChatActivity && (this.hasActiveWork || this.activeTerminals.size > 0 || this.terminalSubscriptions.size > 0)) return false
    return true
  }

  peekChat(): Readonly<ChatState> | undefined {
    return this.chat.peek()
  }

  get view(): AgentHostView {
    return this.buildView()
  }

  viewSince(knownTurnsRevision?: string): AgentHostView {
    return this.buildView(knownTurnsRevision, true)
  }

  private buildView(knownTurnsRevision?: string, includeRevision = false): AgentHostView {
    const chat = includeRevision ? this.chat.valueSince(knownTurnsRevision) : this.chat.value
    const sessionState = this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined
    const provider = sessionState?.provider ?? (this.target.sessionId.startsWith('codex:/') ? 'codex' : undefined)
    const pending = this.unresolvedCommand
    const readOnly = this.readOnly
    const draftBlocksSend = provider !== 'codex' && Boolean(chat?.draft?.text || chat?.draft?.attachments?.length)
    const sessionConfig = provider === 'codex' ? undefined : extractSessionConfigView(sessionState, chat)
    return { target: this.target, state: this.state, ...(provider ? { provider } : {}), protocolVersion: this.initialized?.protocolVersion,
      ...(sessionState?.title ? { sessionTitle: sessionState.title } : {}),
      ...(sessionConfig ? { sessionConfig } : {}),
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
      canSend: this.connected && !readOnly && !pending && !this.sending && !chat?.activeTurn && !draftBlocksSend && !chat?.queuedMessages?.length,
      queueSupported: !this.isGateway || this.initialized?._meta?.taskcontinuumQueueDelivery === QUEUE_DELIVERY_CAPABILITY.taskcontinuumQueueDelivery,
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

  private hasVerifiedTurn(id: string): boolean {
    return this.chat.hasTurn(id) && !this.unverifiedCacheTurns.has(id)
  }

  private hasVerifiedQueue(id: string): boolean {
    if (this.chat.hasQueuedMessage(id) || this.chat.activeTurnMatchesSubmission(id)) return true
    const completedId = this.chat.completedTurnIdForSubmission(id)
    return completedId !== undefined && !this.unverifiedCacheTurns.has(completedId)
  }

  private async originalHasTurn(id: string, active: ActiveConnection, includeSubmissions = false): Promise<boolean> {
    if (this.current !== active) throw new Error('The connection changed while checking original history.')
    if (this.historyPage && this.pagedHistory) {
      const found = historyContainsTurnResponseSchema.parse(await this.requestExtension(active, SNAPSHOT_TRANSFER_METHODS.containsTurn, {
        channel: this.target.chatId, turnId: id,
      }))
      if (this.current !== active || found.epoch !== this.historyPage.epoch) throw new Error('The original history changed while checking delivery. Reconnect before reviewing it.')
      if (found.found) {
        this.unverifiedCacheTurns.delete(id)
        const mapped = this.chat.completedTurnIdForSubmission(id)
        if (mapped) this.unverifiedCacheTurns.delete(mapped)
      }
      return found.found
    }
    const matches = () => includeSubmissions ? this.chat.hasSubmission(id) : this.chat.hasTurn(id)
    if (matches()) return true
    while (this.chat.nativeHistoryCursor && !matches()) await this.fetchNativeHistory(active)
    if (this.current !== active) throw new Error('The connection changed while checking original history.')
    return matches()
  }

  async containsTurn(id: string): Promise<boolean> {
    z.uuid().parse(id)
    const active = this.current
    if (!active || !this.connected) throw new Error('The original Agent Host is offline.')
    return this.originalHasTurn(id, active, true)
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
      const sanitizedConfig = sanitizeGatewaySessionConfig(state.config)
      return { ...snapshot, state: { provider: state.provider, title: state.title, lifecycle: state.lifecycle, status: state.status,
        activeClients: [], chats: structuredClone(state.chats.filter((chat) => chat.resource === this.target.chatId)), defaultChat: this.target.chatId,
        ...(sanitizedConfig ? { config: sanitizedConfig } : {}),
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
      const queueById = new Map<string, Command>()
      try {
        const savedQueue = queueLedgerReadSchema.parse(await readJsonBounded(`${this.file}.queue-commands.json`))
        if (agentHostKey(savedQueue.target) !== agentHostKey(this.target)) throw new Error('Queue ledger identity changed.')
        if (savedQueue.schemaVersion === 1) {
          // Legacy v1 files from e8f9534 had no evictedIds ring; if full (1000) or marked evicted, older confirmed IDs may be untracked.
          if (savedQueue.evicted || savedQueue.commands.length >= 1000) {
            this.untrackedQueueEviction = true
          }
        } else {
          for (const evictedId of savedQueue.evictedIds ?? []) this.evictedQueueIds.add(evictedId)
          if (savedQueue.untrackedEviction) this.untrackedQueueEviction = true
        }
        for (const item of savedQueue.commands) {
          queueById.set(item.id, item.state === 'pending' ? { ...item, state: 'uncertain' } : item)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error('Agent Host delivery records are unreadable. No message was sent.')
        }
      }
      try {
        const saved = legacyReadLedgerSchema.parse(await readJsonBounded(`${this.file}.commands.json`))
        if (agentHostKey(saved.target) !== agentHostKey(this.target)) throw new Error('Identity changed.')
        const sendCommands: Command[] = []
        for (const raw of saved.commands) {
          const normalizedState = raw.state === 'pending' ? 'uncertain' : raw.state
          const clean: Command = { id: raw.id, hash: raw.hash, state: normalizedState }
          const existingQueue = queueById.get(raw.id)
          if (existingQueue) {
            // If an uncertain mirrored queue record was resolved during a downgrade to an older build, adopt that terminal state.
            if (normalizedState !== 'uncertain') {
              queueById.set(raw.id, { ...existingQueue, state: normalizedState })
            }
            continue
          }
          if (raw.kind === 'queue') {
            queueById.set(raw.id, clean)
            continue
          }
          sendCommands.push(clean)
        }
        this.commands = sendCommands
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error('Agent Host delivery records are unreadable. No message was sent.')
        }
      }
      const allQueueValues = [...queueById.values()]
      if (allQueueValues.length > 1000) {
        for (const overflow of allQueueValues.slice(0, allQueueValues.length - 1000)) {
          if (overflow.state === 'confirmed') this.recordEvictedQueueId(overflow.id)
        }
      }
      this.queueCommands = allQueueValues.slice(-1000)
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
    // Mirror ONLY unresolved (pending/uncertain) queue records into .commands.json using strict v2 { id, hash, state }
    // so downgrading to older builds keeps full readability AND preserves unresolved delivery guards without consuming send quota.
    const mainCommands: Command[] = [...this.commands]
    for (const item of this.queueCommands) {
      if ((item.state === 'pending' || item.state === 'uncertain') && mainCommands.length < 1000 && !mainCommands.some((existing) => existing.id === item.id)) {
        mainCommands.push({ id: item.id, hash: item.hash, state: item.state })
      }
    }
    const ledger = ledgerSchema.parse({ schemaVersion: 2, target: this.target, commands: mainCommands })
    const evictedIds = [...this.evictedQueueIds]
    const queueLedger = queueLedgerWriteSchema.parse({
      schemaVersion: 2,
      target: this.target,
      commands: this.queueCommands,
      ...(evictedIds.length > 0 ? { evictedIds } : {}),
      ...(this.untrackedQueueEviction ? { untrackedEviction: true } : {}),
    })
    const operation = this.writing.then(async () => {
      if (queueLedger.commands.length > 0 || evictedIds.length > 0 || queueLedger.untrackedEviction) {
        await writeJsonAtomic(`${this.file}.queue-commands.json`, queueLedger)
      }
      await writeJsonAtomic(`${this.file}.commands.json`, ledger)
    })
    this.writing = operation.catch(() => undefined)
    return operation
  }

  private recordEvictedQueueId(id: string): boolean {
    if (!z.uuid().safeParse(id).success) return false
    if (this.evictedQueueIds.has(id)) return false
    let overflowed = false
    if (this.evictedQueueIds.size >= MAX_EVICTED_QUEUE_IDS) {
      const oldest = this.evictedQueueIds.values().next().value
      if (oldest !== undefined) this.evictedQueueIds.delete(oldest)
      this.untrackedQueueEviction = true
      overflowed = true
    }
    this.evictedQueueIds.add(id)
    return overflowed
  }

  private harvestKnownQueueIdsFromLoadedHistory(): void {
    let overflowed = false
    for (const knownId of this.chat.knownSubmissionIds()) {
      if (!this.queueCommands.some((item) => item.id === knownId)) {
        if (this.recordEvictedQueueId(knownId)) overflowed = true
      }
    }
    if (!overflowed && this.evictedQueueIds.size <= MAX_EVICTED_QUEUE_IDS) {
      this.untrackedQueueEviction = false
    }
  }

  private async verifyUntrackedQueueMembership(id: string, active: ActiveConnection): Promise<boolean> {
    if (this.current !== active) throw new Error('The connection changed before queueing. Nothing was queued.')
    if (this.chat.hasSubmission(id)) {
      if (!this.chat.nativeHistoryCursor && !this.historyPage?.beforeTurnId && this.untrackedQueueEviction) {
        this.harvestKnownQueueIdsFromLoadedHistory()
        await this.save()
      }
      return true
    }
    const scanStarted = performance.now()
    let scannedPages = 0
    while (this.chat.nativeHistoryCursor && !this.chat.hasSubmission(id)) {
      const remainingMs = Math.floor(MAX_UNTRACKED_DEDUP_MS - (performance.now() - scanStarted))
      if (scannedPages >= MAX_UNTRACKED_DEDUP_PAGES || remainingMs <= 50) {
        throw new AgentHostQueueNotDispatchedError(
          'unavailable',
          undefined,
          'Earlier chat history exceeds the deduplication scan budget on this migrated profile. Load earlier messages before queueing.',
        )
      }
      scannedPages += 1
      try {
        await abortable(this.fetchNativeHistory(active), AbortSignal.timeout(remainingMs))
      } catch (error) {
        if (error instanceof DOMException && error.name === 'TimeoutError' || (error as { name?: string })?.name === 'TimeoutError') {
          throw new AgentHostQueueNotDispatchedError(
            'unavailable',
            { cause: error },
            'Earlier chat history check timed out before queueing. Load earlier messages before queueing.',
          )
        }
        throw error
      }
      if (this.current !== active) throw new Error('The connection changed before queueing. Nothing was queued.')
      // Re-verify the strict 8s monotonic deadline after each page resolves (including the final page if synchronous processing ran past the timer).
      if (performance.now() - scanStarted >= MAX_UNTRACKED_DEDUP_MS) {
        if (!this.chat.nativeHistoryCursor && this.untrackedQueueEviction) {
          this.harvestKnownQueueIdsFromLoadedHistory()
          await this.save()
        }
        if (this.chat.hasSubmission(id)) return true
        throw new AgentHostQueueNotDispatchedError(
          'unavailable',
          undefined,
          'Earlier chat history check timed out before queueing. Load earlier messages before queueing.',
        )
      }
    }
    const found = this.chat.hasSubmission(id)
    if (!this.chat.nativeHistoryCursor && this.untrackedQueueEviction) {
      // Complete chat history is now indexed; capture all historical turn/submission UUIDs into evictedIds so future queues never page again.
      this.harvestKnownQueueIdsFromLoadedHistory()
      await this.save()
    }
    return found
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
      if (this.chat.loaded || this.cacheError !== undefined) {
        this.emit({ type: 'state' })
      }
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
            if (method !== TOOL_RELAY_METHOD) throw new RpcError(-32601, 'Unsupported TaskContinuum reverse request.')
            return this.receiveRelayedTool(opened, value)
          }
          client.setServerRequestHandler(handleTool as ServerRequestHandler)
        }
        client.connect()
        const clientInfo = { name: 'TaskContinuum', version: '1', ...TOOL_RELAY_CAPABILITY }
        const initialized = await client.request('initialize', {
          channel: 'ahp-root://',
          clientId: active.clientId,
          protocolVersions: [...agentHostProtocolVersions],
          initialSubscriptions: [this.target.sessionId],
          ...(this.executeRelayedTool ? { clientInfo } : {}),
        })
        this.initialized = { ...initialized, protocolVersion: requireAgentHostProtocolVersion(initialized.protocolVersion) }
        advance('session')
        this.snapshots.clear()
        this.subscribing.clear()
        this.terminalSubscriptions.clear()
        this.terminalRequests.clear()
        this.terminalStatus.clear()
        this.referencedTerminals.clear()
        this.activeTerminals.clear()
        const inlineSessionSnapshot = Array.isArray(initialized.snapshots)
          ? initialized.snapshots.find((item) => item?.resource === this.target.sessionId)
          : undefined
        if (inlineSessionSnapshot) {
          this.subscribing.add(this.target.sessionId)
          const sessionSubscription = active.client.attachSubscription(this.target.sessionId)
          try {
            this.acceptSnapshot(inlineSessionSnapshot)
            void this.pump(sessionSubscription, active, this.target.sessionId)
          } catch (error) {
            this.subscribing.delete(this.target.sessionId)
            await sessionSubscription.close()
            try { await active.client.unsubscribe(this.target.sessionId) } catch { /* Best-effort cleanup */ }
            throw error
          }
        } else {
          await this.subscribe(this.target.sessionId, active)
        }
        if (this.current === active && this.error !== undefined) {
          this.error = undefined
          this.emit({ type: 'state' })
        }
        // If a UI caller already requested models(), pipeline `ahp-root://` concurrently with chat subscription!
        if (
          this.modelWaiters > 0
          && !(this.initialized?._meta?.taskcontinuumCanSend !== undefined && this.initialized._meta.taskcontinuumModelSelection !== true)
        ) {
          void this.ensureModelCatalog(active).pending?.catch(() => undefined)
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
        if (envelope.channel === this.target.chatId) {
          if (envelope.action.type === 'chat/truncated' && this.historyPage) {
            this.offline(active, 'stream-error', new AgentHostSnapshotSupersededError('The original history was edited. Reloading its recent window.'))
            return
          }
          const loading = this.historyLoading
          const previousCount = this.chat.completedTurns
          const beforeState = this.chat.stateIdentity
          const applied = this.chat.apply(envelope)
          const stateChanged = applied && this.chat.stateIdentity !== beforeState
          for (const waiter of [...this.dispatchWaiters]) waiter(envelope, stateChanged)
          if (!applied) continue
          if (envelope.rejectionReason === undefined) {
            if (envelope.action.type === 'chat/turnStarted') {
              const started = envelope.action as ChatTurnStartedAction
              if (started.queuedMessageId) {
                if (active.remoteQueuedRelays?.has(started.queuedMessageId)) {
                  const relay = active.remoteQueuedRelays.get(started.queuedMessageId)
                  active.remoteQueuedRelays.delete(started.queuedMessageId)
                  active.remoteTurn = { id: started.turnId, relay }
                }
                if (active.queuedTurns?.delete(started.queuedMessageId)) {
                  active.sentTurn = { id: started.turnId, calls: new Set(), running: 0 }
                }
              }
            } else if (envelope.action.type === 'chat/pendingMessageRemoved') {
              const removed = envelope.action as ChatPendingMessageRemovedAction
              active.remoteQueuedRelays?.delete(removed.id)
              active.queuedTurns?.delete(removed.id)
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
        this.emit({ type: 'action', envelope })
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
      const found = authoritative && active
        ? await this.originalHasTurn(command.id, active, false)
        : this.hasVerifiedTurn(command.id)
      if (found) { command.state = 'confirmed'; changed = true }
    }
    for (const command of this.queueCommands) {
      if (command.state !== 'pending' && command.state !== 'uncertain') continue
      const active = this.current
      const found = authoritative && active
        ? await this.originalHasTurn(command.id, active, true)
        : this.hasVerifiedQueue(command.id)
      if (found) { command.state = 'confirmed'; changed = true }
    }
    if (changed) { await this.save(); this.emit({ type: 'state' }) }
  }

  private ensureModelCatalog(active: ActiveConnection): NonNullable<typeof this.modelCatalog> {
    let catalog = this.modelCatalog
    if (catalog?.active !== active || (!catalog.pending && (catalog.failed || !catalog.models))) {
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
    return catalog
  }

  async models(parentTraceId?: string): Promise<ModelCatalog> {
    const started = performance.now()
    let step: NonNullable<AgentHostDiagnosticDetails['step']> = 'load'
    let traceId = this.current?.traceId
    this.diagnose('connection.models', { traceId, parentTraceId, status: 'begin', step })
    const alreadyConnected = this.connected
    this.modelWaiters++
    try {
      await this.open()
      const active = this.current!
      traceId = active.traceId
      if (this.initialized?._meta?.taskcontinuumCanSend !== undefined && this.initialized._meta.taskcontinuumModelSelection !== true) throw new Error('Update Task Continuum on the owner device to select remote models.')
      step = 'root'
      // Explicit models() call when already connected refreshes the catalog; pipelined open() reuses the concurrent request.
      let catalog = this.modelCatalog
      if (alreadyConnected && catalog?.active === active && !catalog.pending) {
        this.modelCatalog = undefined
      }
      catalog = this.ensureModelCatalog(active)
      const models = catalog.pending ? await catalog.pending : catalog.models!
      this.diagnose('connection.models', { traceId: active.traceId, parentTraceId, status: 'ok', step, elapsedMs: performance.now() - started, count: models.length })
      return structuredClone(models)
    } catch (error) {
      this.diagnose('connection.models', { traceId, parentTraceId, status: 'error', step, elapsedMs: performance.now() - started, error })
      throw error
    } finally {
      this.modelWaiters--
    }
  }

  private async loadModels(active: NonNullable<typeof this.current>): Promise<ModelCatalog> {
    const { result, subscription } = await active.client.subscribe('ahp-root://')
    try {
      if (this.current !== active || result.snapshot?.resource !== 'ahp-root://') throw new Error('The model catalog is unavailable.')
      const root = z.object({ agents: z.array(z.object({ provider: z.string(), models: z.array(agentHostModelInfoSchema).max(1000) })).max(100) }).parse(result.snapshot.state)
      const provider = (this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined)?.provider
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
    const provider = (this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined)?.provider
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
      const provider = (this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined)?.provider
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
      const prior = this.commands.find((item) => item.id === id) ?? this.queueCommands.find((item) => item.id === id)
      if (prior) { if (prior.hash !== hash) throw new Error('This message ID belongs to different content.'); if (prior.state === 'confirmed') return; throw new Error('This message was already attempted. Inspect the original; it was not replayed.') }
      const sessionProvider = (this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined)?.provider
      const ignoreDraft = sessionProvider === 'codex' || this.target.sessionId.startsWith('codex:/')
      const chat = this.chat.sendState
      if (this.readOnly || this.unresolvedCommand !== undefined || chat.activeTurnId || (!ignoreDraft && chat.hasDraft) || chat.hasQueuedMessages) throw new Error('The original chat is busy, has a draft, is read-only, or has an uncertain delivery.')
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
      if (this.readOnly || latest.activeTurnId || (!ignoreDraft && latest.hasDraft) || latest.hasQueuedMessages) throw new Error('The original chat became busy or has a new draft. Nothing was sent.')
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
      const sendRecord = this.commands.find((command) => command.id === id)
      const queueRecord = sendRecord ? undefined : this.queueCommands.find((command) => command.id === id)
      const isQueue = Boolean(queueRecord)
      const record = sendRecord ?? queueRecord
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
      const latest = (isQueue ? this.queueCommands : this.commands).find((command) => command.id === id)
      if (latest?.state === 'confirmed') return 'confirmed'
      if (latest !== record || latest.state !== 'uncertain') throw new Error('The delivery record changed while reviewing it.')
      if (action === 'check') return 'not-found'
      if (await this.originalHasTurn(id, active, isQueue)) {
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

  private matchesDispatchedChatAction(candidate: Record<string, unknown>, sent: Record<string, unknown>): boolean {
    if (candidate.type !== sent.type) return false
    switch (sent.type) {
      case 'chat/pendingMessageSet':
        return candidate.kind === sent.kind && candidate.id === sent.id
      case 'chat/toolCallConfirmed':
        return candidate.turnId === sent.turnId
          && candidate.toolCallId === sent.toolCallId
          && candidate.approved === sent.approved
          && (
            sent.selectedOptionId === undefined
            || candidate.selectedOptionId === undefined
            || candidate.selectedOptionId === sent.selectedOptionId
          )
      case 'chat/toolCallResultConfirmed':
        return candidate.turnId === sent.turnId
          && candidate.toolCallId === sent.toolCallId
          && candidate.approved === sent.approved
      case 'chat/inputCompleted':
        return candidate.requestId === sent.requestId && candidate.response === sent.response
      case 'chat/turnCancelled':
        return candidate.turnId === sent.turnId
      default:
        return false
    }
  }

  private verifyAuthoritativeChatOutcome(sent: Record<string, unknown>): boolean {
    const state = this.chat.value
    if (!state) return false
    switch (sent.type) {
      case 'chat/pendingMessageSet':
        return sent.kind === 'steering' ? state.steeringMessage?.id === sent.id : Boolean(state.queuedMessages?.some((m) => m.id === sent.id))
      case 'chat/toolCallConfirmed':
      case 'chat/toolCallResultConfirmed': {
        const turnParts = typeof sent.turnId === 'string' && state.activeTurn?.id === sent.turnId
          ? state.activeTurn.responseParts
          : state.turns.find((t) => t.id === sent.turnId)?.responseParts
        const part = turnParts?.find((p) => p.kind === 'toolCall' && p.toolCall.toolCallId === sent.toolCallId)
        if (!part || part.kind !== 'toolCall') return false
        if (sent.approved === true) {
          if (part.toolCall.status === 'cancelled' || part.toolCall.status === 'pending-confirmation') return false
          if (sent.type === 'chat/toolCallResultConfirmed' && part.toolCall.status === 'pending-result-confirmation') return false
          if (
            typeof sent.selectedOptionId === 'string'
            && 'selectedOption' in part.toolCall
            && part.toolCall.selectedOption !== undefined
            && part.toolCall.selectedOption.id !== sent.selectedOptionId
          ) {
            return false
          }
          return true
        }
        return part.toolCall.status === 'cancelled'
      }
      case 'chat/inputCompleted': {
        const parts = state.activeTurn?.responseParts ?? state.turns.at(-1)?.responseParts ?? []
        const part = parts.find((p) => p.kind === 'inputRequest' && p.request.id === sent.requestId)
        return Boolean(part && part.kind === 'inputRequest' && part.response === sent.response)
      }
      case 'chat/turnCancelled':
        return state.activeTurn?.id !== sent.turnId
      default:
        return true
    }
  }

  private waitForDispatchedChatAction(active: ActiveConnection, action: Record<string, unknown>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let clientSeq = -1
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error('The Agent Host did not confirm the interactive action in time.'))
      }, 3_000)
      const onEnvelope = (envelope: ActionEnvelope, stateChanged: boolean) => {
        if (envelope.channel !== this.target.chatId) return
        // Through AgentHostGateway, envelope.origin carries the owner connection's clientId rather than the downstream caller's active.clientId.
        const matches = !this.isGateway && envelope.origin !== undefined
          ? envelope.origin.clientId === active.clientId && envelope.origin.clientSeq === clientSeq
          : this.matchesDispatchedChatAction(envelope.action as unknown as Record<string, unknown>, action)
        if (!matches) return
        cleanup()
        if (envelope.rejectionReason !== undefined) {
          reject(new Error(envelope.rejectionReason || 'The Agent Host rejected the interactive action.'))
          return
        }
        if (!stateChanged || !this.verifyAuthoritativeChatOutcome(action)) {
          reject(new Error('The Agent Host ignored the interactive action because the turn or prompt state changed.'))
          return
        }
        resolve()
      }
      const onState = () => {
        if (this.current !== active) {
          cleanup()
          reject(new Error('Disconnected from Agent Host before action confirmation.'))
        }
      }
      const unlistenState = this.listen(onState)
      this.dispatchWaiters.add(onEnvelope)
      const cleanup = () => {
        clearTimeout(timer)
        this.dispatchWaiters.delete(onEnvelope)
        unlistenState()
      }
      try {
        clientSeq = active.client.dispatch(this.target.chatId, action as unknown as ChatAction).clientSeq
      } catch (error) {
        cleanup()
        reject(error)
      }
    })
  }

  private async dispatchInteractiveAction(active: ActiveConnection, action: Record<string, unknown>, minVersion = 1): Promise<void> {
    const cap = interactiveActionsVersion(this.initialized?._meta as Record<string, unknown> | undefined)
    if (this.isGateway) {
      if (cap < minVersion) {
        throw new Error('Update Task Continuum on the owner device to confirm tool calls, respond to input prompts, or steer active turns.')
      }
      const rawReceipt = await abortable(
        this.requestExtension(active, SUBMIT_INTERACTION_METHOD, { channel: this.target.chatId, action }),
        AbortSignal.timeout(TURN_CONFIRMATION_TIMEOUT_MS),
      )
      const receipt = interactionReceiptSchema.parse(rawReceipt)
      if (receipt.status === 'rejected') {
        throw new Error(interactionRejectionMessage(receipt.reason))
      }
      return
    }
    if (cap >= minVersion) {
      await abortable(
        this.requestExtension(active, SUBMIT_INTERACTION_METHOD, { channel: this.target.chatId, action }),
        AbortSignal.timeout(TURN_CONFIRMATION_TIMEOUT_MS),
      )
      return
    }
    await this.waitForDispatchedChatAction(active, action)
  }

  async steer(
    id: string,
    text: string,
    images: ChatImageAttachment[] | undefined,
    authorize: () => Promise<void>,
    actor?: { clientId: string; machineName: string; username?: string; displayName?: string },
    expectedTurnId?: string,
  ): Promise<void> {
    const command = chatSubmissionSchema.parse({ id, text, ...(images?.length ? { images } : {}) })
    await this.open()
    const targetTurnId = expectedTurnId ?? this.chat.sendState.activeTurnId
    if (!targetTurnId) {
      throw new Error('No active turn is currently running to steer, or control is not permitted.')
    }
    await authorize()
    const active = this.current
    if (!active || !this.connected || this.readOnly || this.chat.sendState.activeTurnId !== targetTurnId) {
      throw new Error('No active turn is currently running to steer, or control is not permitted.')
    }
    const attachments: MessageEmbeddedResourceAttachment[] | undefined = command.images?.map((image) => ({
      type: 'embeddedResource' as MessageEmbeddedResourceAttachment['type'],
      label: image.name,
      displayKind: 'image',
      contentType: image.mimeType,
      data: image.data,
      _meta: { taskcontinuumImageId: image.id },
    }))
    const metaPayload: Record<string, unknown> = {
      taskcontinuumExpectedTurnId: targetTurnId,
      ...(actor ? { taskcontinuumActor: actor } : {}),
    }
    const action = {
      type: 'chat/pendingMessageSet',
      kind: 'steering',
      id: command.id,
      message: {
        text: command.text,
        origin: { kind: MessageKind.User },
        ...(attachments?.length ? { attachments } : {}),
        _meta: metaPayload,
      },
    } as unknown as ChatPendingMessageSetAction
    await this.dispatchInteractiveAction(active, action as unknown as Record<string, unknown>)
  }

  async confirmToolCall(confirmationInput: AgentHostToolConfirmation, authorize: () => Promise<void>): Promise<void> {
    const confirmation = agentHostToolConfirmationSchema.parse(confirmationInput)
    await this.open()
    await authorize()
    const active = this.current
    if (!active || !this.connected || this.readOnly) {
      throw new Error('The original Agent Host is offline or read-only.')
    }
    if (confirmation.resultConfirmation) {
      const resultAction = {
        type: 'chat/toolCallResultConfirmed',
        turnId: confirmation.turnId,
        toolCallId: confirmation.toolCallId,
        approved: confirmation.approved,
      } as unknown as ChatToolCallResultConfirmedAction
      await this.dispatchInteractiveAction(active, resultAction as unknown as Record<string, unknown>)
      return
    }
    const action = (confirmation.approved
      ? {
          type: 'chat/toolCallConfirmed',
          turnId: confirmation.turnId,
          toolCallId: confirmation.toolCallId,
          approved: true,
          confirmed: 'user-action',
          ...(confirmation.selectedOptionId ? { selectedOptionId: confirmation.selectedOptionId } : {}),
        }
      : {
          type: 'chat/toolCallConfirmed',
          turnId: confirmation.turnId,
          toolCallId: confirmation.toolCallId,
          approved: false,
          reason: 'denied',
          ...(confirmation.reasonMessage ? { reasonMessage: confirmation.reasonMessage } : {}),
          ...(confirmation.selectedOptionId ? { selectedOptionId: confirmation.selectedOptionId } : {}),
        }) as unknown as ChatToolCallConfirmedAction
    await this.dispatchInteractiveAction(active, action as unknown as Record<string, unknown>)
  }

  async respondToInput(submissionInput: AgentHostInputSubmission, authorize: () => Promise<void>): Promise<void> {
    const submission = agentHostInputSubmissionSchema.parse(submissionInput)
    await this.open()
    await authorize()
    const active = this.current
    if (!active || !this.connected || this.readOnly) {
      throw new Error('The original Agent Host is offline or read-only.')
    }
    const action = {
      type: 'chat/inputCompleted',
      requestId: submission.requestId,
      response: submission.response,
      ...(submission.answers ? { answers: submission.answers } : {}),
    } as unknown as ChatInputCompletedAction
    await this.dispatchInteractiveAction(active, action as unknown as Record<string, unknown>)
  }

  async cancel(turnId: string, authorize: () => Promise<void>): Promise<void> {
    await authorize()
    const active = this.current
    if (!active || !this.connected || this.readOnly || this.chat.sendState.activeTurnId !== turnId) throw new Error('This exact turn is no longer running or control is not permitted.')
    const cancelAction = { type: 'chat/turnCancelled' as ChatTurnCancelledAction['type'], turnId, duration: 0 } as unknown as Record<string, unknown>
    const cap = interactiveActionsVersion(this.initialized?._meta as Record<string, unknown> | undefined)
    if (cap >= INTERACTIVE_ACTIONS_CAPABILITY.taskcontinuumInteractiveActions) {
      await this.dispatchInteractiveAction(active, cancelAction, INTERACTIVE_ACTIONS_CAPABILITY.taskcontinuumInteractiveActions)
      return
    }
    await this.waitForDispatchedChatAction(active, cancelAction)
  }

  async queue(
    id: string,
    text: string,
    images: ChatImageAttachment[] | undefined,
    authorize: () => Promise<void>,
    actor?: { clientId: string; machineName: string; username?: string; displayName?: string },
    model?: ModelSelection,
    remoteOrigin?: { relay?: RelayToolToCaller; acknowledgeDelivery?: boolean; requireBoundedHistoryCheck?: boolean },
  ): Promise<void> {
    const command = {
      ...chatSubmissionSchema.parse({ id, text, ...(images?.length ? { images } : {}) }),
      ...(model === undefined ? {} : { model: agentHostModelSelectionSchema.parse(model) }),
    }
    if (this.sending || this.reviewing) {
      const error = new AgentHostQueueBusyError()
      this.diagnose('connection.send', { traceId: this.current?.traceId, status: 'error', step: 'validation', dispatched: false, error })
      if (remoteOrigin?.acknowledgeDelivery) throw new AgentHostQueueNotDispatchedError('busy', { cause: error })
      throw error
    }
    this.sending = true
    const started = performance.now()
    let step: NonNullable<AgentHostDiagnosticDetails['step']> = 'load'
    let traceId = this.current?.traceId
    let record: Command | undefined
    let pendingGatewaySubmission: { promise: Promise<unknown>; active: ActiveConnection } | undefined
    let dispatched = false
    let ledgerLoaded = false
    this.diagnose('connection.send', { traceId, status: 'begin', step, dispatched: false })
    try {
      await this.load()
      ledgerLoaded = true
      await this.open()
      traceId = this.current?.traceId
      if (this.isGateway && this.initialized?._meta?.taskcontinuumQueueDelivery !== QUEUE_DELIVERY_CAPABILITY.taskcontinuumQueueDelivery) {
        throw new Error('Update Task Continuum on the owner device to queue messages while responding.')
      }
      step = 'authorization'
      await authorize()
      if (command.model) {
        step = 'models'
        this.validateModel(command.model, await this.modelsForSend())
      }
      const active = this.current!
      if (this.initialized?._meta?.taskcontinuumCanSend === undefined || this.initialized._meta.taskcontinuumStreamedSendValidation !== true) {
        step = 'snapshot'
        const fresh = await active.client.request('subscribe', { channel: this.target.chatId })
        if (this.current !== active || !fresh.snapshot) throw new Error('The connection changed before queueing. Nothing was queued.')
        step = 'snapshot-apply'
        this.acceptSnapshot(fresh.snapshot)
      }
      step = 'reconcile'
      if (this.current !== active || !this.connected || !this.chat.loaded) throw new Error('The connection changed before queueing. Nothing was queued.')
      await this.reconcile()
      step = 'validation'
      const hash = createHash('sha256').update(JSON.stringify({ kind: 'queue', ...command })).digest('hex')
      const prior = this.queueCommands.find((item) => item.id === id) ?? this.commands.find((item) => item.id === id)
      if (prior) {
        if (prior.hash !== hash) {
          throw new AgentHostQueueNotDispatchedError('validation', undefined, 'This message ID belongs to different content.')
        }
        if (prior.state === 'confirmed') return
        if (prior.state === 'failed' || prior.state === 'abandoned') {
          throw new AgentHostQueueNotDispatchedError('validation', undefined, 'This message was already attempted. Inspect the original; it was not replayed.')
        }
        throw new Error('This message was already attempted. Inspect the original; it was not replayed.')
      }
      if (this.readOnly || this.unresolvedCommand !== undefined) {
        throw new Error('The original chat is read-only or has an uncertain delivery.')
      }
      if (this.evictedQueueIds.has(id) || this.hasVerifiedQueue(id) || this.hasVerifiedTurn(id)) {
        throw new AgentHostQueueNotDispatchedError('validation', undefined, 'This message ID already exists in the original chat; it was not replayed.')
      }
      const isGateway = this.isGateway
      let forwardBoundedCheckToOwner = false
      if (this.untrackedQueueEviction || remoteOrigin?.requireBoundedHistoryCheck) {
        if (isGateway) {
          if (!this.historyPage?.beforeTurnId && !this.chat.nativeHistoryCursor) {
            // Entire history is genuinely present in caller's loaded window (both cursors empty); harvest locally with zero RPCs.
            this.harvestKnownQueueIdsFromLoadedHistory()
            await this.save()
          } else if (this.initialized?._meta?.taskcontinuumBoundedQueueDedup === BOUNDED_QUEUE_DEDUP_CAPABILITY.taskcontinuumBoundedQueueDedup) {
            forwardBoundedCheckToOwner = true
          } else {
            throw new AgentHostQueueNotDispatchedError(
              'unavailable',
              undefined,
              'Update Task Continuum on the owner device or load earlier messages before queueing on this migrated session.',
            )
          }
        } else {
          const foundInHistory = await this.verifyUntrackedQueueMembership(id, active)
          if (this.current !== active || !this.connected) {
            throw new Error('The connection changed before queueing. Nothing was queued.')
          }
          if (foundInHistory) {
            throw new AgentHostQueueNotDispatchedError('validation', undefined, 'This message ID already exists in the original chat; it was not replayed.')
          }
        }
      }
      if (this.chat.queuedCount >= MAX_QUEUED_CHAT_MESSAGES) {
        throw new AgentHostQueueLimitError(MAX_QUEUED_CHAT_MESSAGES)
      }
      // Guarantee unresolved queue records always fit into .commands.json (<=1000) for strict v2 downgrade safety.
      if (this.commands.length >= 1000) {
        throw new Error('Delivery record limit reached. No message was queued.')
      }
      while (this.queueCommands.length >= 1000) {
        const failedOrAbandonedIdx = this.queueCommands.findIndex(
          (item) => (item.state === 'failed' || item.state === 'abandoned') && !this.chat.hasQueuedMessage(item.id),
        )
        const confirmedNotQueuedIdx = failedOrAbandonedIdx >= 0
          ? failedOrAbandonedIdx
          : this.queueCommands.findIndex((item) => item.state === 'confirmed' && !this.chat.hasQueuedMessage(item.id))
        if (confirmedNotQueuedIdx < 0) throw new Error('Delivery record limit reached. No message was queued.')
        const [evictedEntry] = this.queueCommands.splice(confirmedNotQueuedIdx, 1)
        if (evictedEntry.state === 'confirmed') this.recordEvictedQueueId(evictedEntry.id)
      }
      step = 'ledger'
      record = { id, hash, state: 'pending' }
      this.queueCommands.push(record)
      await this.save()
      step = 'authorization'
      await authorize()
      step = 'validation'
      if (this.current !== active || !this.connected || this.readOnly) {
        throw new Error('The connection changed before queueing. Nothing was queued.')
      }
      if (this.chat.queuedCount >= MAX_QUEUED_CHAT_MESSAGES) {
        throw new AgentHostQueueLimitError(MAX_QUEUED_CHAT_MESSAGES)
      }
      if (command.model) {
        const catalog = this.modelCatalog
        if (catalog?.active !== active || !catalog.models || catalog.pending || catalog.failed) {
          throw new Error('The model catalog changed before queueing. Retry after loading models. Nothing was queued.')
        }
        this.validateModel(command.model, catalog.models)
      }
      const selection = isGateway ? undefined : this.chat.selection
      const selectedModel = command.model ?? (isGateway ? undefined : this.inheritedModel(selection?.model, active))
      const attachments: MessageEmbeddedResourceAttachment[] | undefined = command.images?.map((image) => ({
        type: 'embeddedResource' as MessageEmbeddedResourceAttachment['type'],
        label: image.name,
        displayKind: 'image',
        contentType: image.mimeType,
        data: image.data,
        _meta: { taskcontinuumImageId: image.id },
      }))
      const action: ChatPendingMessageSetAction = {
        type: 'chat/pendingMessageSet' as ChatPendingMessageSetAction['type'],
        kind: 'queued' as PendingMessageKind.Queued,
        id,
        message: {
          text: command.text,
          origin: { kind: MessageKind.User },
          ...(attachments?.length ? { attachments } : {}),
          ...(selection?.agent ? { agent: selection.agent } : {}),
          ...(selectedModel ? { model: selectedModel } : {}),
          _meta: {
            [SUBMISSION_ID_META_KEY]: id,
            ...(actor ? { taskcontinuumActor: actor } : {}),
            ...(forwardBoundedCheckToOwner ? { [VERIFY_HISTORY_META_KEY]: true } : {}),
          },
        },
      }
      step = 'dispatch'
      if (remoteOrigin?.relay) {
        const relays = active.remoteQueuedRelays ??= new Map()
        if (relays.size >= MAX_QUEUED_CHAT_MESSAGES * 2) relays.delete(relays.keys().next().value!)
        relays.set(id, remoteOrigin.relay)
      }
      if (this.executeRelayedTool && toolRelayCapabilitySchema.safeParse(this.initialized?._meta?.taskcontinuumCollaboration).success) {
        const queuedTurns = active.queuedTurns ??= new Set()
        if (queuedTurns.size >= MAX_QUEUED_CHAT_MESSAGES * 2) queuedTurns.delete(queuedTurns.values().next().value!)
        queuedTurns.add(id)
      }
      dispatched = true
      if (isGateway) {
        const submission = this.requestExtension(active, SUBMIT_QUEUE_METHOD, { channel: this.target.chatId, action })
        pendingGatewaySubmission = { promise: submission, active }
        this.emit({ type: 'state' })
        step = 'confirmation'
        try {
          const receipt = queueDeliveryReceiptSchema.parse(await abortable(submission, AbortSignal.timeout(TURN_CONFIRMATION_TIMEOUT_MS)))
          if (receipt.id !== id) throw new Error('The owner replied for a different queued message. No execution was replayed.')
          if (receipt.status === 'rejected') throw new AgentHostQueueNotDispatchedError(receipt.reason)
        } catch (error) {
          if (!this.hasVerifiedQueue(id)) {
            if (error instanceof AgentHostQueueNotDispatchedError) dispatched = false
            throw error
          }
        }
        record.state = 'confirmed'
        try { await this.save() }
        catch (error) { record.state = 'uncertain'; throw error }
      } else {
        const confirmation = this.waitForQueued(id, active)
        active.client.dispatch(this.target.chatId, action)
        this.emit({ type: 'state' })
        step = 'confirmation'
        try {
          await confirmation
        } catch (error) {
          if (error instanceof AgentHostQueueNotDispatchedError && !this.hasVerifiedQueue(id)) {
            dispatched = false
          }
          throw error
        }
        record.state = 'confirmed'
        try { await this.save() }
        catch (error) { record.state = 'uncertain'; throw error }
      }
      this.diagnose('connection.send', { traceId: active.traceId, status: 'ok', step, elapsedMs: performance.now() - started, dispatched })
    } catch (error) {
      this.current?.remoteQueuedRelays?.delete(id)
      this.current?.queuedTurns?.delete(id)
      this.diagnose('connection.send', { traceId, status: 'error', step, elapsedMs: performance.now() - started, dispatched, error })
      if (record && record.state !== 'confirmed') {
        record.state = dispatched ? 'uncertain' : 'failed'
        try {
          await this.save()
        } finally {
          if (record.state === 'uncertain' && pendingGatewaySubmission) {
            const currentRecord = record
            const { promise, active: gatewayActive } = pendingGatewaySubmission
            // Settle a late authoritative rejection receipt after the initial save attempt finishes (even if that initial save failed).
            void promise.then(async (raw) => {
              const parsed = queueDeliveryReceiptSchema.safeParse(raw)
              if (!parsed.success || parsed.data.status !== 'rejected' || parsed.data.id !== id) return
              if (this.current !== gatewayActive || currentRecord.state !== 'uncertain' || this.hasVerifiedQueue(id)) return
              currentRecord.state = 'failed'
              try {
                await this.save()
                this.emit({ type: 'state' })
              } catch {
                if (currentRecord.state === 'failed') currentRecord.state = 'uncertain'
                this.error = 'Delivery confirmation could not be saved. Inspect the owner before retrying.'
                this.emit({ type: 'state' })
              }
            }).catch(() => undefined)
          }
        }
      }
      if (remoteOrigin?.acknowledgeDelivery && ledgerLoaded && !dispatched) {
        if (error instanceof AgentHostQueueNotDispatchedError) throw error
        if (!this.chat.hasSubmission(id)) {
          const hasPriorAttempt = this.queueCommands.some((item) => item.id === id && item !== record && item.state !== 'failed')
            || this.commands.some((item) => item.id === id && item.state !== 'failed')
          if (!hasPriorAttempt) {
            throw AgentHostQueueNotDispatchedError.fromQueuePhase(step, error)
          }
        }
      }
      throw error
    } finally {
      this.sending = false
      this.emit({ type: 'state' })
    }
  }

  async removeQueued(id: string, authorize: () => Promise<void>): Promise<void> {
    const checkedId = z.string().min(1).max(200).parse(id)
    if (this.sending || this.reviewing) {
      throw new AgentHostQueueBusyError('Wait for the current delivery attempt to finish before modifying queued messages.')
    }
    await this.open()
    if (this.isGateway && this.initialized?._meta?.taskcontinuumQueueDelivery !== QUEUE_DELIVERY_CAPABILITY.taskcontinuumQueueDelivery) {
      throw new Error('Update Task Continuum on the owner device to cancel queued messages.')
    }
    await authorize()
    const active = this.current
    if (!active || !this.connected || this.readOnly) {
      throw new Error('The original Agent Host is offline or read-only.')
    }
    if (!this.chat.hasQueuedMessage(checkedId)) {
      if (this.chat.hasPromotedOrTurn(checkedId)) {
        throw new AgentHostQueuedMessageAlreadyStartedError()
      }
      throw new AgentHostQueuedMessageNotFoundError()
    }
    const action: ChatPendingMessageRemovedAction = {
      type: 'chat/pendingMessageRemoved' as ChatPendingMessageRemovedAction['type'],
      kind: 'queued' as PendingMessageKind.Queued,
      id: checkedId,
    }
    if (this.isGateway) {
      const receipt = removeQueuedReceiptSchema.parse(
        await abortable(this.requestExtension(active, REMOVE_QUEUE_METHOD, { channel: this.target.chatId, action }), AbortSignal.timeout(TURN_CONFIRMATION_TIMEOUT_MS)),
      )
      if (receipt.id !== checkedId) throw new Error('The owner replied for a different queued message.')
      if (receipt.status === 'rejected') {
        if (receipt.reason === 'already-started') throw new AgentHostQueuedMessageAlreadyStartedError()
        if (receipt.reason === 'not-found') throw new AgentHostQueuedMessageNotFoundError()
        if (receipt.reason === 'busy') throw new AgentHostQueueBusyError('Wait for the current delivery attempt to finish before modifying queued messages.')
        if (receipt.reason === 'authorization') throw new Error('The original Agent Host is offline or read-only.')
        throw new Error('The queued message could not be cancelled.')
      }
      if (this.chat.hasQueuedMessage(checkedId)) await this.waitForQueuedRemoved(checkedId, active)
      await this.markQueueRecordCancelled(checkedId)
      return
    }
    const expected: { seq?: number } = {}
    const confirmation = this.waitForQueuedRemoved(checkedId, active, expected)
    expected.seq = active.client.dispatch(this.target.chatId, action).clientSeq
    await confirmation
    await this.markQueueRecordCancelled(checkedId)
  }

  private async markQueueRecordCancelled(id: string): Promise<void> {
    const existing = this.queueCommands.find((item) => item.id === id)
    if (existing && existing.state === 'confirmed') {
      existing.state = 'abandoned'
      await this.save()
    }
  }

  private waitForQueued(id: string, active: NonNullable<typeof this.current>): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        stop()
        reject(new Error('Queued message was not confirmed. Inspect the original chat before retrying.'))
      }, TURN_CONFIRMATION_TIMEOUT_MS)
      const check = (event?: AgentHostEvent) => {
        if (event?.type === 'action' && event.envelope.channel === this.target.chatId) {
          const { action, rejectionReason } = event.envelope
          if (rejectionReason !== undefined && action.type === 'chat/pendingMessageSet' && 'id' in action && action.id === id) {
            stop()
            reject(new AgentHostQueueNotDispatchedError('validation', { cause: new Error(rejectionReason || 'The Agent Host rejected the queued message.') }))
            return
          }
          if (rejectionReason === undefined && (
            (action.type === 'chat/pendingMessageSet' && 'id' in action && action.id === id)
            || (action.type === 'chat/turnStarted' && ('queuedMessageId' in action && action.queuedMessageId === id || action.turnId === id))
          )) {
            stop()
            resolve()
            return
          }
        }
        if (this.hasVerifiedQueue(id)) {
          stop()
          resolve()
        } else if (this.current !== active) {
          stop()
          reject(new Error('Disconnected before confirmation. Inspect the original chat before retrying.'))
        }
      }
      const unlisten = this.listen(check)
      const stop = () => { clearTimeout(timer); unlisten() }
      check()
    })
  }

  private waitForQueuedRemoved(
    id: string,
    active: NonNullable<typeof this.current>,
    expected?: { readonly seq?: number },
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let serverRemoveSettleTimer: ReturnType<typeof setTimeout> | undefined
      let serverRemovedWithoutOrigin = false
      const timer = setTimeout(() => {
        stop()
        reject(new Error('Queued message removal was not confirmed by the Agent Host.'))
      }, TURN_CONFIRMATION_TIMEOUT_MS)
      const settleServerRemoval = () => {
        stop()
        if (this.chat.hasPromotedOrTurn(id)) {
          reject(new AgentHostQueuedMessageAlreadyStartedError())
        } else {
          reject(new AgentHostQueuedMessageNotFoundError())
        }
      }
      const check = (event?: AgentHostEvent) => {
        if (event?.type === 'action' && event.envelope.channel === this.target.chatId) {
          const { action, origin, rejectionReason } = event.envelope
          if (rejectionReason === undefined && action.type === 'chat/turnStarted') {
            const started = action as ChatTurnStartedAction
            if (started.queuedMessageId === id || started.turnId === id || started.message._meta?.[SUBMISSION_ID_META_KEY] === id) {
              stop()
              reject(new AgentHostQueuedMessageAlreadyStartedError())
              return
            }
          }
          if (action.type === 'chat/pendingMessageRemoved' && 'id' in action && action.id === id) {
            if (rejectionReason !== undefined) {
              if (this.chat.hasPromotedOrTurn(id)) {
                stop()
                reject(new AgentHostQueuedMessageAlreadyStartedError())
                return
              }
              if (serverRemovedWithoutOrigin) {
                // Keep observing the remaining 60ms window in case chat/turnStarted arrives right behind this rejection!
                serverRemoveSettleTimer ??= setTimeout(settleServerRemoval, 60)
                serverRemoveSettleTimer.unref?.()
                return
              }
              stop()
              reject(new Error(rejectionReason || 'The Agent Host could not remove the queued message.'))
              return
            }
            // Server-emitted pendingMessageRemoved (origin === undefined) indicates either turn consumption
            // (followed shortly by chat/turnStarted) or Host-side withdrawal (no turnStarted).
            if (origin === undefined) {
              if (this.chat.hasPromotedOrTurn(id)) {
                stop()
                reject(new AgentHostQueuedMessageAlreadyStartedError())
                return
              }
              serverRemovedWithoutOrigin = true
              serverRemoveSettleTimer ??= setTimeout(settleServerRemoval, 60)
              serverRemoveSettleTimer.unref?.()
              return
            }
            if (expected) {
              if (expected.seq !== undefined && origin.clientId === active.clientId && origin.clientSeq === expected.seq) {
                if (serverRemovedWithoutOrigin) {
                  // Server already removed/consumed the item before our cancel landed; wait for turnStarted or settle as NotFound.
                  serverRemoveSettleTimer ??= setTimeout(settleServerRemoval, 60)
                  serverRemoveSettleTimer.unref?.()
                  return
                }
                stop()
                if (this.chat.hasPromotedOrTurn(id)) {
                  reject(new AgentHostQueuedMessageAlreadyStartedError())
                } else {
                  resolve()
                }
                return
              }
            }
          }
        }
        // Only fall back to mirror disappearance after owner gateway already verified the exact origin receipt.
        if (!expected && !serverRemovedWithoutOrigin && !this.chat.hasQueuedMessage(id)) {
          stop()
          if (this.chat.hasPromotedOrTurn(id)) {
            reject(new AgentHostQueuedMessageAlreadyStartedError())
          } else {
            resolve()
          }
        } else if (this.current !== active) {
          stop()
          reject(new Error('Disconnected before queued message removal was confirmed.'))
        }
      }
      const unlisten = this.listen(check)
      const stop = () => {
        clearTimeout(timer)
        if (serverRemoveSettleTimer !== undefined) clearTimeout(serverRemoveSettleTimer)
        unlisten()
      }
      check()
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

  async setSessionConfig(
    patchInput: AgentHostSessionConfigPatch,
    authorize: () => Promise<void>,
    preferredChannel?: 'session' | 'chat',
  ): Promise<void> {
    const patch = agentHostSessionConfigPatchSchema.parse(patchInput)
    await this.open()
    await authorize()
    const active = this.current
    if (!active || !this.connected || this.readOnly) {
      throw new Error('The original Agent Host is offline or read-only.')
    }
    const sessionState = this.snapshots.get(this.target.sessionId)?.state as SessionState | undefined
    const configView = extractSessionConfigView(sessionState, this.chat.value)
    if (!configView) {
      throw new Error('The Host does not advertise mutable mode or permission settings for this session.')
    }

    const sessionUpdates: Record<string, unknown> = {}
    const chatUpdates: Record<string, unknown> = {}

    if (patch.mode !== undefined) {
      const prop = configView.mode
      if (!prop || !prop.options.some((opt) => opt.value === patch.mode)) {
        throw new Error('The selected Agent mode is not advertised by this Host.')
      }
      const channel = preferredChannel ?? prop.channel
      if (channel === 'chat') chatUpdates.mode = patch.mode
      else sessionUpdates.mode = patch.mode
    }

    if (patch.autoApprove !== undefined) {
      const prop = configView.autoApprove
      if (!prop || !prop.options.some((opt) => opt.value === patch.autoApprove)) {
        throw new Error('The selected permission mode is not available on this Host.')
      }
      const channel = preferredChannel ?? prop.channel
      if (channel === 'chat') chatUpdates.autoApprove = patch.autoApprove
      else sessionUpdates.autoApprove = patch.autoApprove
    }

    const submitAction = async (channel: string, action: Record<string, unknown>): Promise<void> => {
      if (this.isGateway) {
        const rawReceipt = await abortable(
          this.requestExtension(active, SUBMIT_INTERACTION_METHOD, { channel, action }),
          AbortSignal.timeout(TURN_CONFIRMATION_TIMEOUT_MS),
        )
        const receipt = interactionReceiptSchema.parse(rawReceipt)
        if (receipt.status === 'rejected') {
          throw new Error(interactionRejectionMessage(receipt.reason))
        }
        return
      }
      active.client.dispatch(channel, action as unknown as SessionConfigChangedAction)
    }

    if (Object.keys(sessionUpdates).length > 0) {
      await submitAction(this.target.sessionId, {
        type: 'session/configChanged' as SessionConfigChangedAction['type'],
        config: sessionUpdates,
      })
    }
    if (Object.keys(chatUpdates).length > 0) {
      await submitAction(this.target.chatId, {
        type: 'chat/configChanged' as ChatConfigChangedAction['type'],
        config: chatUpdates,
      })
    }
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

  wake(): void {
    if (this.closed || this.connected || this.opening || this.lastSizeFailure || (!this.listeners.size && !this.retainers)) return
    clearTimeout(this.retry)
    this.retry = undefined
    this.failures = 0
    void this.open().catch(() => undefined)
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