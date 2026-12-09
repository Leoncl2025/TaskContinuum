import { randomUUID } from 'node:crypto'
import { mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  AhpErrorCodes,
  MessageKind,
  chatReducer,
  sessionReducer,
  terminalReducer,
} from '@microsoft/agent-host-protocol'
import type {
  ActionEnvelope,
  AgentInfo,
  ChatAction,
  ChatInputAnswer,
  ChatInputQuestion,
  ChatInputQuestionKind,
  ChatInputRequest,
  ChatInputResponseKind,
  ChatState,
  ChatSummary,
  ConfigPropertySchema,
  ConfigSchema,
  ConfirmationOption,
  ConfirmationOptionKind,
  Message,
  MessageAttachment,
  MessageAttachmentKind,
  PendingMessageKind,
  PolicyState,
  ResponsePart,
  ResponsePartKind,
  RootState,
  SessionActiveClient,
  SessionLifecycle,
  SessionModelInfo,
  SessionState,
  SessionStatus,
  SessionSummary,
  Snapshot,
  TerminalAction,
  TerminalState,
  ToolCallCancellationReason,
  ToolCallConfirmationReason,
  ToolCallContributorKind,
  ToolCallRiskAssessmentKind,
  ToolCallRiskAssessmentStatus,
  ToolCallState,
  ToolCallStatus,
  ToolDefinition,
  ToolResultContent,
  ToolResultContentType,
  Turn,
  TurnState,
} from '@microsoft/agent-host-protocol'
import { TransportError } from '@microsoft/agent-host-protocol/client'
import type { AhpTransport, JsonRpcMessage, TransportFrame } from '@microsoft/agent-host-protocol/client'
import { CODEX_LOCAL_HOST_ID } from '../../shared/agentHost'
import { INTERACTIVE_ACTIONS_CAPABILITY, SUBMIT_INTERACTION_METHOD } from '../agentHostDelivery'
import { canonicalPolicyRoot } from '../linkedSessionPolicy'
import { abortable } from '../shared/abortable'
import { CodexAppServerClient, CodexRequestExternallyResolvedError } from './codexAppServerClient'
import type {
  CodexActiveSharedEndpoint,
  CodexNotificationMessage,
  CodexRequestId,
  CodexServerRequestMessage,
} from './codexAppServerClient'
import { discoverCodexLaunchTargets, resolveCodexHome } from './codexDiscovery'
import type { CodexDiscoveryOptions, CodexLaunchTarget } from './codexDiscovery'
import { CodexSessionStore, codexCollaborationModeSchema, codexPermissionsPresetSchema } from './codexSessionStore'
import type { CodexCollaborationMode, CodexPermissionsPreset } from './codexSessionStore'

const MAX_TERMINAL_OUTPUT_CHARS = 512 * 1024

// Runtime constants mirroring @microsoft/agent-host-protocol ambient const enums (for verbatimModuleSyntax).
const POLICY_ENABLED = 'enabled' as PolicyState
const SESSION_READY = 'ready' as SessionLifecycle
const STATUS_IDLE = 1 as SessionStatus
const STATUS_ERROR = (1 << 1) as SessionStatus
const STATUS_IN_PROGRESS = (1 << 3) as SessionStatus
const STATUS_INPUT_NEEDED = ((1 << 3) | (1 << 4)) as SessionStatus
const PART_MARKDOWN = 'markdown' as ResponsePartKind.Markdown
const PART_REASONING = 'reasoning' as ResponsePartKind.Reasoning
const PART_TOOL_CALL = 'toolCall' as ResponsePartKind.ToolCall
const PART_ERROR = 'error' as ResponsePartKind.Error
const PART_SYSTEM_NOTIFICATION = 'systemNotification' as ResponsePartKind.SystemNotification
const TURN_COMPLETE = 'complete' as TurnState
const TURN_CANCELLED = 'cancelled' as TurnState
const TURN_ERROR = 'error' as TurnState
const TOOL_RUNNING = 'running' as ToolCallStatus.Running
const TOOL_COMPLETED = 'completed' as ToolCallStatus.Completed
const TOOL_CANCELLED = 'cancelled' as ToolCallStatus.Cancelled
const CANCEL_DENIED = 'denied' as ToolCallCancellationReason.Denied
const CONFIRM_NOT_NEEDED = 'not-needed' as ToolCallConfirmationReason
const CONTENT_TEXT = 'text' as ToolResultContentType.Text
const CONTENT_TERMINAL = 'terminal' as ToolResultContentType.Terminal
const CONTENT_FILE_EDIT = 'fileEdit' as ToolResultContentType.FileEdit
const CONTENT_SUBAGENT = 'subagent' as ToolResultContentType.Subagent
const ATTACH_EMBEDDED = 'embeddedResource' as MessageAttachmentKind.EmbeddedResource
const ATTACH_RESOURCE = 'resource' as MessageAttachmentKind.Resource
const PENDING_STEERING = 'steering' as PendingMessageKind
const PENDING_QUEUED = 'queued' as PendingMessageKind
const OPTION_APPROVE = 'approve' as ConfirmationOptionKind
const OPTION_DENY = 'deny' as ConfirmationOptionKind
const QUESTION_TEXT = 'text' as ChatInputQuestionKind.Text
const QUESTION_NUMBER = 'number' as ChatInputQuestionKind.Number
const QUESTION_BOOLEAN = 'boolean' as ChatInputQuestionKind.Boolean
const QUESTION_SINGLE_SELECT = 'single-select' as ChatInputQuestionKind.SingleSelect
const INPUT_ACCEPT = 'accept' as ChatInputResponseKind
const INPUT_DECLINE = 'decline' as ChatInputResponseKind
const INPUT_CANCEL = 'cancel' as ChatInputResponseKind
const CONTRIBUTOR_CLIENT = 'client' as ToolCallContributorKind.Client
const RISK_JUDGE = 'judge' as ToolCallRiskAssessmentKind.Judge
const RISK_LOADING = 'loading' as ToolCallRiskAssessmentStatus.Loading
const PLAN_MODE_INSTRUCTIONS = [
  'You are currently in Plan Mode.',
  'Analyze the codebase, clarify requirements using request_user_input if needed, and present a clear, actionable implementation plan.',
  'Do not modify files or run mutating commands until the user switches back to Agent mode or explicitly asks you to execute the plan.',
].join(' ')

class InMemoryEndpoint implements AhpTransport {
  private readonly inbox: Array<TransportFrame | null> = []
  private waiter: ((frame: TransportFrame | null) => void) | null = null
  private closed = false
  peer!: InMemoryEndpoint
  onClosed?: () => void

  send(message: JsonRpcMessage | string): void {
    if (this.closed) throw new TransportError('closed', 'Codex AHP transport is closed.')
    const text = typeof message === 'string' ? message : JSON.stringify(message)
    this.peer.deliver({ kind: 'text', text })
  }

  recv(): Promise<TransportFrame | null> {
    if (this.inbox.length > 0) return Promise.resolve(this.inbox.shift() ?? null)
    if (this.closed) return Promise.resolve(null)
    return new Promise((resolve) => {
      this.waiter = resolve
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.waiter) {
      const waiter = this.waiter
      this.waiter = null
      waiter(null)
    } else {
      this.inbox.push(null)
    }
    this.peer.deliverClose()
    this.onClosed?.()
  }

  private deliver(frame: TransportFrame): void {
    if (this.closed) return
    if (this.waiter) {
      const waiter = this.waiter
      this.waiter = null
      waiter(frame)
    } else {
      this.inbox.push(frame)
    }
  }

  private deliverClose(): void {
    if (this.closed) return
    this.closed = true
    if (this.waiter) {
      const waiter = this.waiter
      this.waiter = null
      waiter(null)
    } else {
      this.inbox.push(null)
    }
    this.onClosed?.()
  }
}

function createTransportPair(): { client: AhpTransport; server: InMemoryEndpoint } {
  const client = new InMemoryEndpoint()
  const server = new InMemoryEndpoint()
  client.peer = server
  server.peer = client
  return { client, server }
}

interface PendingApproval {
  readonly kind: 'command' | 'fileChange' | 'permissions'
  readonly serverRequestId: CodexRequestId
  readonly turnId: string
  readonly toolCallId: string
  readonly resultConfirmation: boolean
  readonly completeOnApprove?: boolean
  readonly pastTenseMessage?: string
  readonly requestedPermissions?: Record<string, unknown>
  resolve(decision: { approved: boolean; selectedOptionId?: string; reasonMessage?: string }): void
  reject(error: Error): void
}

interface PendingInput {
  readonly kind: 'userInput' | 'elicitation'
  readonly serverRequestId: CodexRequestId
  readonly turnId: string
  readonly requestId: string
  readonly questions: readonly ChatInputQuestion[]
  readonly secretQuestionIds: ReadonlySet<string>
  resolve(result: { response: ChatInputResponseKind; answers?: Record<string, ChatInputAnswer> }): void
  reject(error: Error): void
}

interface PendingDynamicTool {
  readonly serverRequestId: CodexRequestId
  readonly turnId: string
  readonly toolCallId: string
  readonly inputNeededId: string
  resolve(result: { success: boolean; text: string }): void
  reject(error: Error): void
}

interface PendingExternalTurnStart {
  readonly hostTurnId: string
  readonly codexTurnId: string
  readonly startedAtIso: string
  message?: Message
}

interface ManagedCodexSession {
  readonly sessionId: string
  readonly chatId: string
  threadId: string
  cwd: string
  createdAt: string
  createdViaTc: boolean
  hydrated: boolean
  resumedInClient: boolean
  firstTurnSent: boolean
  mode: CodexCollaborationMode
  permissionsPreset: CodexPermissionsPreset
  sessionState: SessionState
  chatState: ChatState
  activeHostTurnId?: string
  activeCodexTurnId?: string
  activeTurnStartedMs?: number
  pendingExternalTurn?: PendingExternalTurnStart
  initialUserMessageHandled: boolean
  readonly seenUserMessageItemIds: Set<string>
  readonly tcSentSteerTexts: string[]
  readonly bufferedTurnStartNotifications: CodexNotificationMessage[]
  inFlightStartHostTurnId?: string
  inFlightTurnStart?: { hostTurnId: string; promise: Promise<string | undefined> }
  turnDispatchChain: Promise<void>
  readonly cancellingHostTurns: Set<string>
  readonly cancelledHostTurns: Set<string>
  readonly hostTurnByCodexTurn: Map<string, string>
  readonly codexTurnByHostTurn: Map<string, string>
  readonly itemParts: Map<string, { kind: 'markdown' | 'plan' | 'reasoning' | 'toolCall'; partId: string; terminalResource?: string }>
  readonly terminals: Map<string, TerminalState>
  readonly pendingApprovals: Map<string, PendingApproval>
  readonly pendingInputs: Map<string, PendingInput>
  readonly pendingDynamicTools: Map<string, PendingDynamicTool>
  readonly tempAttachmentFiles: Set<string>
}

interface ConnectedAhpPeer {
  clientId?: string
  readonly transport: InMemoryEndpoint
  readonly subscriptions: Set<string>
}

function resolvePresetPermissions(preset: CodexPermissionsPreset): {
  approvalPolicy: 'on-request'
  sandbox: 'read-only' | 'workspace-write'
  approvalsReviewer: 'user' | 'auto_review'
} {
  switch (preset) {
    case 'auto-review':
      return { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' }
    case 'read-only':
      return { approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' }
    case 'default':
    default:
      return { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'user' }
  }
}

function buildTurnSandboxPolicy(
  sandbox: 'read-only' | 'workspace-write',
  cwd: string,
): Record<string, unknown> {
  if (sandbox === 'read-only') return { type: 'readOnly', access: { type: 'fullAccess' }, networkAccess: false }
  return {
    type: 'workspaceWrite',
    writableRoots: [cwd],
    readOnlyAccess: { type: 'fullAccess' },
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  }
}

function countDiffLines(diffText: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added++
    else if (line.startsWith('-')) removed++
  }
  return { added, removed }
}

function sanitizeIdSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'item'
}

function isoFromSeconds(seconds: unknown, fallback?: string): string {
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
    return new Date(seconds * 1000).toISOString()
  }
  return fallback ?? new Date().toISOString()
}

function firstLineTitle(text: unknown, fallback = 'Codex session'): string {
  if (typeof text !== 'string') return fallback
  const line = text.split(/\r?\n/).map((part) => part.trim()).find(Boolean)
  if (!line) return fallback
  return line.length <= 120 ? line : `${line.slice(0, 117)}...`
}

function buildModelConfigSchema(
  efforts: readonly string[],
  defaultEffort: string,
  serviceTiers: readonly { id: string; label: string }[],
  defaultTier?: string,
): ConfigSchema {
  const normalizedEfforts = efforts.length > 0 ? [...efforts] : ['low', 'medium', 'high', 'xhigh']
  const effortLabels = normalizedEfforts.map((value) => {
    switch (value) {
      case 'none': return 'None'
      case 'minimal': return 'Minimal'
      case 'low': return 'Low'
      case 'medium': return 'Medium'
      case 'high': return 'High'
      case 'xhigh': return 'Extra High'
      case 'max': return 'Max'
      default: return value
    }
  })
  const properties: Record<string, ConfigPropertySchema> = {
    reasoningEffort: {
      type: 'string',
      title: 'Reasoning effort',
      description: 'Controls how much reasoning budget Codex spends per turn.',
      enum: normalizedEfforts,
      enumLabels: effortLabels,
      default: normalizedEfforts.includes(defaultEffort) ? defaultEffort : normalizedEfforts[0],
    },
    mode: {
      type: 'string',
      title: 'Mode',
      description: 'Agent executes changes; Plan inspects and proposes an implementation plan first.',
      enum: ['interactive', 'plan'],
      enumLabels: ['Agent', 'Plan'],
      default: 'interactive',
    },
    permissionsPreset: {
      type: 'string',
      title: 'Permissions',
      description: 'Controls Codex sandbox boundaries and command/file approval behavior.',
      enum: ['default', 'auto-review', 'read-only'],
      enumLabels: ['Default (Ask)', 'Auto-Review', 'Read Only'],
      default: 'default',
    },
  }
  if (serviceTiers.length > 0) {
    const tierValues = ['default', ...serviceTiers.map((tier) => tier.id).filter((id) => id !== 'default')]
    const tierLabels = tierValues.map((id) => id === 'default' ? 'Standard' : (serviceTiers.find((t) => t.id === id)?.label ?? id))
    properties.serviceTier = {
      type: 'string',
      title: 'Speed tier',
      enum: tierValues,
      enumLabels: tierLabels,
      default: defaultTier && tierValues.includes(defaultTier) ? defaultTier : 'default',
    }
  }
  return { type: 'object', properties }
}

const FALLBACK_CODEX_MODELS: SessionModelInfo[] = [
  {
    id: 'gpt-5.3-codex',
    name: 'GPT-5.3 Codex',
    provider: 'codex',
    policyState: POLICY_ENABLED,
    configSchema: buildModelConfigSchema(['low', 'medium', 'high', 'xhigh'], 'high', []),
  },
  {
    id: 'gpt-5.4',
    name: 'GPT-5.4',
    provider: 'codex',
    policyState: POLICY_ENABLED,
    configSchema: buildModelConfigSchema(['low', 'medium', 'high', 'xhigh'], 'medium', []),
  },
]

export interface CodexAhpHostOptions {
  readonly stateDirectory: string
  readonly discovery?: CodexDiscoveryOptions
  readonly createAppServerClient?: (target: CodexLaunchTarget, signal?: AbortSignal) => Promise<CodexAppServerClient>
}

export class CodexAhpHost {
  readonly hostId = CODEX_LOCAL_HOST_ID
  private readonly store: CodexSessionStore
  private readonly discoveryOptions: CodexDiscoveryOptions
  private readonly customClientFactory?: CodexAhpHostOptions['createAppServerClient']
  private readonly sessions = new Map<string, ManagedCodexSession>()
  private readonly sessionIdByThreadId = new Map<string, string>()
  private readonly loadingSessions = new Map<string, Promise<ManagedCodexSession>>()
  private readonly reattachingSessions = new Map<string, Promise<void>>()
  private readonly hydratingThreadBuffers = new Map<string, CodexNotificationMessage[]>()
  private readonly peers = new Set<ConnectedAhpPeer>()
  private readonly hostAbort = new AbortController()
  private appClient?: CodexAppServerClient
  private connectingClient?: Promise<CodexAppServerClient>
  private cachedModels?: SessionModelInfo[]
  private sequence = 1
  private closed = false

  constructor(private readonly options: CodexAhpHostOptions) {
    this.store = new CodexSessionStore(options.stateDirectory)
    this.discoveryOptions = options.discovery ?? {}
    this.customClientFactory = options.createAppServerClient
  }

  get hasActiveWork(): boolean {
    for (const session of this.sessions.values()) {
      if (session.activeHostTurnId || session.pendingApprovals.size > 0 || session.pendingInputs.size > 0 || session.pendingDynamicTools.size > 0) {
        return true
      }
    }
    return false
  }

  get sharedEndpoint(): CodexActiveSharedEndpoint | undefined {
    return this.appClient && !this.appClient.isClosed ? this.appClient.sharedEndpoint : undefined
  }

  async checkAvailability(): Promise<{ available: boolean; target?: CodexLaunchTarget; error?: string }> {
    if (this.closed) return { available: false, error: 'Codex harness host is closed.' }
    const targets = await discoverCodexLaunchTargets(this.discoveryOptions)
    if (!targets.length) {
      return {
        available: false,
        error: 'Codex CLI or Codex app-server was not found on this machine. Install @openai/codex or open the Codex client.',
      }
    }
    return { available: true, target: targets[0] }
  }

  async hasLocalSessionFiles(): Promise<boolean> {
    const codexHome = resolveCodexHome(this.discoveryOptions.env)
    const [sessionEntries, rootEntries] = await Promise.all([
      readdir(join(codexHome, 'sessions')).catch(() => [] as string[]),
      readdir(codexHome).catch(() => [] as string[]),
    ])
    return sessionEntries.length > 0 || rootEntries.some((name) => /^state_\d+\.sqlite$/i.test(name))
  }

  connectClient(): AhpTransport {
    if (this.closed) throw new Error('Codex harness host is closed.')
    const { client, server } = createTransportPair()
    const peer: ConnectedAhpPeer = {
      transport: server,
      subscriptions: new Set(),
    }
    server.onClosed = () => {
      this.peers.delete(peer)
      if (peer.clientId) {
        for (const session of this.sessions.values()) {
          if (session.sessionState.activeClients.some((entry) => entry.clientId === peer.clientId)) {
            this.applySessionAction(session, {
              type: 'session/activeClientRemoved' as Parameters<typeof sessionReducer>[1]['type'],
              clientId: peer.clientId,
            } as Parameters<typeof sessionReducer>[1])
          }
        }
      }
    }
    this.peers.add(peer)
    void this.pumpPeer(peer)
    return client
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.hostAbort.abort(new Error('Codex harness host closed.'))
    for (const peer of [...this.peers]) {
      peer.transport.close()
    }
    this.peers.clear()
    const pendingConnect = this.connectingClient
    const client = this.appClient
    this.appClient = undefined
    if (client) await client.close().catch(() => undefined)
    if (pendingConnect) {
      await pendingConnect.then((late) => late.close()).catch(() => undefined)
    }
    for (const session of this.sessions.values()) {
      this.abortPendingSessionInteractions(session, new CodexRequestExternallyResolvedError())
      await this.cleanupSessionTempAttachments(session)
    }
  }

  private async ensureClient(signal?: AbortSignal): Promise<CodexAppServerClient> {
    if (this.closed) throw new Error('Codex harness host is closed.')
    await this.store.load()
    if (this.closed) throw new Error('Codex harness host is closed.')
    if (this.appClient && !this.appClient.isClosed) return this.appClient
    if (this.connectingClient) return this.connectingClient

    const connectOp = (async () => {
      const combinedSignal = signal ? AbortSignal.any([this.hostAbort.signal, signal]) : this.hostAbort.signal
      combinedSignal.throwIfAborted()
      const targets = await discoverCodexLaunchTargets(this.discoveryOptions)
      if (!targets.length) {
        throw new Error('Codex CLI or Codex app-server was not found on this machine. Install @openai/codex or open the Codex client.')
      }

      let connectedClient: CodexAppServerClient | undefined
      let lastError: unknown
      for (const candidate of targets) {
        combinedSignal.throwIfAborted()
        try {
          const connectPromise = this.customClientFactory
            ? this.customClientFactory(candidate, combinedSignal)
            : CodexAppServerClient.connect(candidate, { signal: combinedSignal, env: this.discoveryOptions.env })
          void connectPromise.then((late) => {
            if (this.closed || this.hostAbort.signal.aborted) {
              void late.close().catch(() => undefined)
            }
          }).catch(() => undefined)
          connectedClient = await abortable(connectPromise, combinedSignal)
          break
        } catch (err) {
          lastError = err
          if (combinedSignal.aborted) break
        }
      }
      if (!connectedClient) {
        throw lastError instanceof Error ? lastError : new Error('Codex app-server is unavailable.')
      }
      if (this.closed || this.hostAbort.signal.aborted) {
        await connectedClient.close().catch(() => undefined)
        throw new Error('Codex harness host is closed.')
      }

      const client = connectedClient
      client.setServerRequestHandler((request) => this.handleServerRequest(request))
      client.onNotification((notification) => this.handleServerNotification(notification))
      client.onClose((error) => {
        if (this.appClient === client) {
          this.appClient = undefined
          this.handleAppServerDisconnected(error)
        }
      })
      for (const session of this.sessions.values()) {
        session.resumedInClient = false
      }
      this.appClient = client
      for (const session of this.sessions.values()) {
        if (session.hydrated && session.threadId && this.hasSubscribedPeers(session)) {
          void this.reattachSessionOnClient(client, session).catch(() => undefined)
        }
      }
      return client
    })()

    this.connectingClient = connectOp
    try {
      return await connectOp
    } finally {
      if (this.connectingClient === connectOp) this.connectingClient = undefined
    }
  }

  private hasSubscribedPeers(session: ManagedCodexSession): boolean {
    for (const peer of this.peers) {
      if (peer.subscriptions.has(session.sessionId) || peer.subscriptions.has(session.chatId)) {
        return true
      }
    }
    return false
  }

  private handleAppServerDisconnected(error?: Error): void {
    const message = error?.message || 'Codex app-server disconnected unexpectedly.'
    for (const session of this.sessions.values()) {
      session.resumedInClient = false
      this.abortPendingSessionInteractions(session, new Error(message))
      void this.cleanupSessionTempAttachments(session)
      if (session.activeHostTurnId) {
        const turnId = session.activeHostTurnId
        const unemittedExternal = session.pendingExternalTurn?.hostTurnId === turnId
        const duration = session.activeTurnStartedMs ? Math.max(0, Date.now() - session.activeTurnStartedMs) : 0
        session.pendingExternalTurn = undefined
        session.activeHostTurnId = undefined
        session.activeCodexTurnId = undefined
        session.activeTurnStartedMs = undefined
        if (unemittedExternal) {
          this.syncChatStatusToSession(session, STATUS_IDLE)
        } else {
          this.applyChatAction(session, {
            type: 'chat/error' as ChatAction['type'],
            turnId,
            duration,
            part: {
              kind: PART_ERROR,
              error: { errorType: 'CodexAppServerDisconnected', message },
            },
          } as ChatAction)
          this.syncChatStatusToSession(session, STATUS_ERROR)
        }
      }
    }
  }

  private abortPendingSessionInteractions(session: ManagedCodexSession, error: Error): void {
    for (const [, pending] of session.pendingApprovals) pending.reject(error)
    session.pendingApprovals.clear()
    for (const [, pending] of session.pendingInputs) pending.reject(error)
    session.pendingInputs.clear()
    for (const [, pending] of session.pendingDynamicTools) {
      if (!this.closed) {
        this.applySessionAction(session, {
          type: 'session/inputNeededRemoved',
          id: pending.inputNeededId,
        } as Parameters<typeof sessionReducer>[1])
      }
      pending.reject(error)
    }
    session.pendingDynamicTools.clear()
  }

  private async cleanupSessionTempAttachments(session: ManagedCodexSession): Promise<void> {
    const files = [...session.tempAttachmentFiles]
    session.tempAttachmentFiles.clear()
    await Promise.all(files.map((file) => rm(file, { force: true }).catch(() => undefined)))
  }

  private async pumpPeer(peer: ConnectedAhpPeer): Promise<void> {
    try {
      for (;;) {
        const frame = await peer.transport.recv()
        if (!frame) break
        if (frame.kind !== 'text') continue
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(frame.text) as Record<string, unknown>
        } catch {
          continue
        }
        void this.handleAhpMessage(peer, parsed)
      }
    } catch {
      // Transport closed.
    }
  }

  private sendPeer(peer: ConnectedAhpPeer, payload: Record<string, unknown>): void {
    try {
      peer.transport.send(JSON.stringify(payload))
    } catch {
      // Peer disconnected.
    }
  }

  private broadcastAction(channel: string, action: unknown, origin?: ActionEnvelope['origin'], rejectionReason?: string): ActionEnvelope {
    const envelope = {
      channel,
      serverSeq: ++this.sequence,
      ...(origin ? { origin } : {}),
      ...(rejectionReason !== undefined ? { rejectionReason } : {}),
      action,
    } as ActionEnvelope
    for (const peer of this.peers) {
      if (peer.subscriptions.has(channel)) {
        this.sendPeer(peer, { jsonrpc: '2.0', method: 'action', params: envelope })
      }
    }
    return envelope
  }

  private applySessionAction(
    session: ManagedCodexSession,
    action: Parameters<typeof sessionReducer>[1],
    origin?: ActionEnvelope['origin'],
    rejectionReason?: string,
  ): void {
    if (rejectionReason === undefined) {
      session.sessionState = sessionReducer(session.sessionState, action)
    }
    this.broadcastAction(session.sessionId, action, origin, rejectionReason)
  }

  private applyChatAction(
    session: ManagedCodexSession,
    action: ChatAction,
    origin?: ActionEnvelope['origin'],
    rejectionReason?: string,
  ): void {
    if (rejectionReason === undefined) {
      session.chatState = chatReducer(session.chatState, action)
    }
    this.broadcastAction(session.chatId, action, origin, rejectionReason)
  }

  private applyTerminalAction(session: ManagedCodexSession, resource: string, action: TerminalAction): void {
    const current = session.terminals.get(resource)
    if (!current) return
    const next = terminalReducer(current, action)
    session.terminals.set(resource, next)
    this.broadcastAction(resource, action)
  }

  private syncChatStatusToSession(session: ManagedCodexSession, status: SessionStatus, activity?: string): void {
    const modifiedAt = new Date().toISOString()
    session.chatState = {
      ...session.chatState,
      status,
      modifiedAt,
      ...(activity !== undefined ? { activity } : {}),
    }
    this.applySessionAction(session, {
      type: 'session/chatUpdated' as Parameters<typeof sessionReducer>[1]['type'],
      chat: session.chatId,
      changes: {
        status,
        modifiedAt,
        title: session.chatState.title,
        ...(activity !== undefined ? { activity } : {}),
      },
    } as Parameters<typeof sessionReducer>[1])
  }

  private async handleAhpMessage(peer: ConnectedAhpPeer, msg: Record<string, unknown>): Promise<void> {
    const id = typeof msg.id === 'number' || typeof msg.id === 'string' ? msg.id : undefined
    const method = typeof msg.method === 'string' ? msg.method : ''
    const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
      ? msg.params as Record<string, unknown>
      : {}

    try {
      let result: unknown
      switch (method) {
        case 'initialize': {
          peer.clientId = typeof params.clientId === 'string' ? params.clientId : randomUUID()
          const initialSubs = Array.isArray(params.initialSubscriptions) ? params.initialSubscriptions : []
          const snapshots: Snapshot[] = []
          for (const sub of initialSubs) {
            if (typeof sub === 'string') {
              snapshots.push(await this.buildSnapshot(sub))
              peer.subscriptions.add(sub)
            }
          }
          result = {
            protocolVersion: '1.0.0',
            serverSeq: this.sequence,
            snapshots,
            _meta: { ...INTERACTIVE_ACTIONS_CAPABILITY },
          }
          break
        }
        case 'reconnect': {
          peer.clientId = typeof params.clientId === 'string' ? params.clientId : peer.clientId
          const subs = Array.isArray(params.subscriptions) ? params.subscriptions : []
          const snapshots: Snapshot[] = []
          for (const sub of subs) {
            if (typeof sub === 'string') {
              snapshots.push(await this.buildSnapshot(sub))
              peer.subscriptions.add(sub)
            }
          }
          result = { type: 'snapshot', snapshots }
          break
        }
        case 'ping': {
          result = {}
          break
        }
        case 'subscribe': {
          const channel = typeof params.channel === 'string' ? params.channel : ''
          const snapshot = await this.buildSnapshot(channel)
          peer.subscriptions.add(channel)
          result = { snapshot }
          break
        }
        case 'unsubscribe': {
          const channel = typeof params.channel === 'string' ? params.channel : ''
          peer.subscriptions.delete(channel)
          result = {}
          break
        }
        case 'listSessions': {
          result = await this.handleListSessions(params)
          break
        }
        case 'resolveSessionConfig': {
          result = this.handleResolveSessionConfig(params)
          break
        }
        case 'createSession': {
          await this.handleCreateSession(params)
          result = null
          break
        }
        case 'disposeSession': {
          const channel = typeof params.channel === 'string' ? params.channel : ''
          await this.disposeSession(channel)
          result = null
          break
        }
        case 'fetchTurns': {
          result = {}
          break
        }
        case 'dispatchAction':
        case SUBMIT_INTERACTION_METHOD: {
          await this.handleDispatchAction(peer, params)
          result = method === SUBMIT_INTERACTION_METHOD ? { status: 'confirmed' } : {}
          break
        }
        default: {
          if (id !== undefined) {
            this.sendPeer(peer, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported AHP method: ${method}` } })
          }
          return
        }
      }
      if (id !== undefined) {
        this.sendPeer(peer, { jsonrpc: '2.0', id, result })
      }
    } catch (error) {
      const errMessage = error instanceof Error ? error.message : 'Codex AHP request failed.'
      if (id !== undefined) {
        const code = error instanceof Error && (error as Error & { rpcCode?: number }).rpcCode
          ? (error as Error & { rpcCode: number }).rpcCode
          : -32000
        this.sendPeer(peer, {
          jsonrpc: '2.0',
          id,
          error: {
            code,
            message: errMessage,
          },
        })
      } else if (method === 'dispatchAction') {
        const channel = typeof params.channel === 'string' ? params.channel : ''
        const clientSeq = typeof params.clientSeq === 'number' ? params.clientSeq : undefined
        const action = params.action && typeof params.action === 'object' ? params.action : undefined
        if (channel && action) {
          const origin = peer.clientId && clientSeq !== undefined
            ? { clientId: peer.clientId, clientSeq }
            : undefined
          this.broadcastAction(channel, action, origin, errMessage)
        }
      }
    }
  }

  private async loadModels(): Promise<SessionModelInfo[]> {
    const client = await this.ensureClient()
    const models: SessionModelInfo[] = []
    let cursor: string | null | undefined
    try {
      do {
        const response = await client.request<{
          data?: Array<Record<string, unknown>>
          nextCursor?: string | null
        }>('model/list', { limit: 100, ...(cursor ? { cursor } : {}) }, 15_000)
        for (const item of response?.data ?? []) {
          if (item.hidden === true) continue
          const id = typeof item.id === 'string' && item.id ? item.id : typeof item.model === 'string' ? item.model : ''
          if (!id) continue
          const name = typeof item.displayName === 'string' && item.displayName ? item.displayName : id
          const rawEfforts = Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts : []
          const efforts = rawEfforts
            .map((entry) => {
              if (typeof entry === 'string') return entry
              if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).reasoningEffort === 'string') {
                return (entry as Record<string, unknown>).reasoningEffort as string
              }
              return ''
            })
            .filter(Boolean)
          const defaultEffort = typeof item.defaultReasoningEffort === 'string' ? item.defaultReasoningEffort : 'medium'
          const rawTiers = Array.isArray(item.serviceTiers) ? item.serviceTiers : []
          const tiers = rawTiers
            .map((tier) => {
              if (!tier || typeof tier !== 'object') return undefined
              const record = tier as Record<string, unknown>
              const tierId = typeof record.id === 'string' ? record.id : typeof record.serviceTier === 'string' ? record.serviceTier : ''
              if (!tierId) return undefined
              const label = typeof record.displayName === 'string' && record.displayName ? record.displayName : tierId
              return { id: tierId, label }
            })
            .filter((tier): tier is { id: string; label: string } => tier !== undefined)
          const defaultTier = typeof item.defaultServiceTier === 'string' ? item.defaultServiceTier : undefined
          models.push({
            id,
            name,
            provider: 'codex',
            policyState: POLICY_ENABLED,
            configSchema: buildModelConfigSchema(efforts, defaultEffort, tiers, defaultTier),
          })
        }
        cursor = response?.nextCursor
      } while (cursor && models.length < 500)
    } catch {
      if (this.cachedModels?.length) return this.cachedModels
      return FALLBACK_CODEX_MODELS
    }
    this.cachedModels = models.length > 0 ? models : FALLBACK_CODEX_MODELS
    return this.cachedModels
  }

  private async buildSnapshot(resource: string): Promise<Snapshot> {
    await this.store.load()
    if (resource === 'ahp-root://') {
      const models = await this.loadModels()
      const agents: AgentInfo[] = [{
        provider: 'codex',
        displayName: 'Codex',
        description: 'OpenAI Codex app-server harness',
        models,
      }]
      const state: RootState = {
        agents,
        activeSessions: this.sessions.size,
      }
      return { resource, fromSeq: this.sequence, state }
    }

    if (resource.startsWith('ahp-terminal:/codex/')) {
      for (const session of this.sessions.values()) {
        const terminal = session.terminals.get(resource)
        if (terminal) {
          return { resource, fromSeq: this.sequence, state: structuredClone(terminal) }
        }
      }
      throw Object.assign(new Error(`Codex terminal not found: ${resource}`), { rpcCode: -32001 })
    }

    if (resource.startsWith('codex:/')) {
      const session = await this.ensureSessionLoaded(resource)
      return { resource, fromSeq: this.sequence, state: structuredClone(session.sessionState) }
    }

    if (resource.startsWith('ahp-chat:/codex/')) {
      const idPart = resource.slice('ahp-chat:/codex/'.length)
      const sessionId = `codex:/${idPart}`
      const session = await this.ensureSessionLoaded(sessionId)
      return { resource, fromSeq: this.sequence, state: structuredClone(session.chatState) }
    }

    throw Object.assign(new Error(`Unknown Codex AHP channel: ${resource}`), { rpcCode: AhpErrorCodes.SessionNotFound })
  }

  private handleResolveSessionConfig(params: Record<string, unknown>) {
    const rawConfig = params.config && typeof params.config === 'object' && !Array.isArray(params.config)
      ? params.config as Record<string, unknown>
      : {}
    const modeParsed = codexCollaborationModeSchema.safeParse(rawConfig.mode)
    const presetParsed = codexPermissionsPresetSchema.safeParse(rawConfig['codex.permissionsPreset'])
    const mode: CodexCollaborationMode = modeParsed.success ? modeParsed.data : 'interactive'
    const preset: CodexPermissionsPreset = presetParsed.success ? presetParsed.data : 'default'
    return {
      schema: {
        type: 'object',
        properties: {
          isolation: { type: 'string', enum: ['folder'] },
          mode: { type: 'string', enum: ['interactive', 'plan'] },
          'codex.permissionsPreset': { type: 'string', enum: ['default', 'auto-review', 'read-only'] },
        },
        required: ['isolation'],
      },
      values: {
        isolation: 'folder',
        mode,
        'codex.permissionsPreset': preset,
      },
    }
  }

  private async handleCreateSession(params: Record<string, unknown>): Promise<void> {
    await this.store.load()
    const sessionId = typeof params.channel === 'string' ? params.channel : ''
    if (!sessionId.startsWith('codex:/')) {
      throw new Error('Codex session creation requires a codex:/ session URI.')
    }
    if (this.sessions.has(sessionId) || this.store.getBySessionId(sessionId)) {
      throw Object.assign(new Error(`Session already exists: ${sessionId}`), { rpcCode: AhpErrorCodes.SessionAlreadyExists })
    }
    // Verify app-server is reachable before acknowledging durable creation.
    await this.ensureClient()

    const dirs = Array.isArray(params.workingDirectories) ? params.workingDirectories : []
    const dirUri = typeof dirs[0] === 'string' ? dirs[0] : ''
    if (!dirUri.startsWith('file:')) {
      throw new Error('Codex session creation requires a local file:// working directory.')
    }
    const rawDir = fileURLToPath(dirUri)
    await canonicalPolicyRoot(rawDir)
    const cwd = await realpath(rawDir)
    const rawConfig = params.config && typeof params.config === 'object' && !Array.isArray(params.config)
      ? params.config as Record<string, unknown>
      : {}
    const mode = codexCollaborationModeSchema.safeParse(rawConfig.mode).data ?? 'interactive'
    const permissionsPreset = codexPermissionsPresetSchema.safeParse(rawConfig['codex.permissionsPreset']).data ?? 'default'
    const now = new Date().toISOString()

    await this.store.upsert({
      sessionId,
      threadId: '',
      cwd,
      createdAt: now,
      createdViaTc: true,
      title: 'New Codex chat',
      mode,
      permissionsPreset,
    })

    const managed = this.createInMemorySession({
      sessionId,
      threadId: '',
      cwd,
      createdAt: now,
      modifiedAt: now,
      title: 'New Codex chat',
      createdViaTc: true,
      hydrated: true,
      mode,
      permissionsPreset,
      turns: [],
    })

    if (params.activeClient && typeof params.activeClient === 'object' && !Array.isArray(params.activeClient)) {
      const activeClient = params.activeClient as SessionActiveClient
      if (typeof activeClient.clientId === 'string' && activeClient.clientId) {
        managed.sessionState = {
          ...managed.sessionState,
          activeClients: [activeClient],
        }
      }
    }

    this.sessions.set(sessionId, managed)
  }

  async forkSession(
    sourceSessionId: string,
    requestedTitle?: string,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; chatId: string; title: string; createdAt: string; updatedAt: string }> {
    if (this.closed) throw new Error('Codex harness host is closed.')
    const effectiveSignal = signal ? AbortSignal.any([this.hostAbort.signal, signal]) : this.hostAbort.signal
    effectiveSignal.throwIfAborted()
    const source = await abortable(this.ensureSessionLoaded(sourceSessionId), effectiveSignal)
    const baseTitle = source.chatState.title || 'Codex chat'
    const forkTitle = (requestedTitle?.trim() || `${baseTitle} (Fork)`).slice(0, 200)
    const now = new Date().toISOString()

    if (!source.threadId) {
      const idSuffix = randomUUID()
      const newSessionId = `codex:/${idSuffix}`
      const newChatId = `ahp-chat:/codex/${idSuffix}`
      await this.store.upsert({
        sessionId: newSessionId,
        threadId: '',
        cwd: source.cwd,
        createdAt: now,
        createdViaTc: true,
        title: forkTitle,
        mode: source.mode,
        permissionsPreset: source.permissionsPreset,
      })
      const managed = this.createInMemorySession({
        sessionId: newSessionId,
        threadId: '',
        cwd: source.cwd,
        createdAt: now,
        modifiedAt: now,
        title: forkTitle,
        createdViaTc: true,
        hydrated: true,
        mode: source.mode,
        permissionsPreset: source.permissionsPreset,
        turns: [],
      })
      this.sessions.set(newSessionId, managed)
      return { sessionId: newSessionId, chatId: newChatId, title: forkTitle, createdAt: now, updatedAt: now }
    }

    const client = await this.ensureClient(effectiveSignal)
    const forked = await abortable(
      client.request<{ thread?: Record<string, unknown> }>('thread/fork', {
        threadId: source.threadId,
        ...(source.cwd ? { cwd: source.cwd } : {}),
      }, 30_000),
      effectiveSignal,
    )
    const newThreadId = typeof forked?.thread?.id === 'string' && forked.thread.id ? forked.thread.id : ''
    if (!newThreadId) {
      throw new Error('Codex app-server did not return a forked thread ID.')
    }
    const newSessionId = `codex:/${newThreadId}`
    await this.store.upsert({
      sessionId: newSessionId,
      threadId: newThreadId,
      cwd: source.cwd,
      createdAt: now,
      createdViaTc: true,
      title: forkTitle,
      mode: source.mode,
      permissionsPreset: source.permissionsPreset,
    })
    await client.request('thread/name/set', { threadId: newThreadId, name: forkTitle }, 8_000).catch(() => undefined)
    const hydrated = await abortable(this.ensureSessionLoaded(newSessionId), effectiveSignal)
    return {
      sessionId: newSessionId,
      chatId: hydrated.chatId,
      title: hydrated.chatState.title || forkTitle,
      createdAt: hydrated.createdAt,
      updatedAt: hydrated.chatState.modifiedAt || now,
    }
  }

  async disposeSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (this.closed || !sessionId.startsWith('codex:/')) return
    const effectiveSignal = signal ? AbortSignal.any([this.hostAbort.signal, signal]) : this.hostAbort.signal
    await this.store.load()
    const persisted = this.store.getBySessionId(sessionId)
    const managed = this.sessions.get(sessionId)
    const rawFromUri = sessionId.slice('codex:/'.length)
    const threadId = managed?.threadId || persisted?.threadId || (/^tc-/i.test(rawFromUri) ? '' : rawFromUri)
    if (managed) {
      await this.cleanupSessionTempAttachments(managed).catch(() => undefined)
      if (managed.threadId) this.sessionIdByThreadId.delete(managed.threadId)
      this.sessions.delete(sessionId)
    }
    await this.store.remove(sessionId)
    if (threadId && !effectiveSignal.aborted) {
      try {
        const client = await abortable(this.ensureClient(effectiveSignal), effectiveSignal)
        await abortable(client.request('thread/archive', { threadId }, 10_000), effectiveSignal)
      } catch {
        // Best-effort native Codex thread archival; local store removal already completed.
      }
    }
  }

  private async handleListSessions(params: Record<string, unknown>): Promise<{ items: Array<SessionSummary & Record<string, unknown>>; nextCursor?: string }> {
    await this.store.load()
    const client = await this.ensureClient()
    const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.min(100, params.limit) : 50
    const cursor = typeof params.cursor === 'string' ? params.cursor : undefined

    const response = await client.request<{
      data?: Array<Record<string, unknown>>
      nextCursor?: string | null
    }>('thread/list', {
      limit,
      archived: false,
      modelProviders: [],
      ...(cursor ? { cursor } : {}),
    }, 15_000)

    const items: Array<SessionSummary & Record<string, unknown>> = []
    const seenSessionIds = new Set<string>()

    for (const rawThread of response?.data ?? []) {
      if (rawThread.parentThreadId !== null && rawThread.parentThreadId !== undefined) continue
      const threadId = typeof rawThread.id === 'string' ? rawThread.id : ''
      if (!threadId) continue

      const mapped = this.store.getByThreadId(threadId)
      const sessionId = mapped?.sessionId ?? `codex:/${threadId}`
      if (seenSessionIds.has(sessionId)) continue
      seenSessionIds.add(sessionId)

      const idSuffix = sessionId.slice('codex:/'.length)
      const chatId = `ahp-chat:/codex/${idSuffix}`
      const cwd = typeof rawThread.cwd === 'string' && rawThread.cwd ? rawThread.cwd : mapped?.cwd
      const createdAt = isoFromSeconds(rawThread.createdAt, mapped?.createdAt)
      const modifiedAt = isoFromSeconds(rawThread.recencyAt ?? rawThread.updatedAt, createdAt)
      const live = this.sessions.get(sessionId)
      const title = live?.chatState.title
        || (typeof rawThread.name === 'string' && rawThread.name.trim() ? rawThread.name.trim() : '')
        || mapped?.title
        || firstLineTitle(rawThread.preview, 'Codex chat')
      const status = live?.sessionState.status ?? STATUS_IDLE
      const workingDirectories = cwd ? [pathToFileURL(cwd).href] : undefined
      const chatSummary: ChatSummary = {
        resource: chatId,
        title,
        status,
        modifiedAt,
        ...(workingDirectories ? { workingDirectories } : {}),
      }
      items.push({
        resource: sessionId,
        provider: 'codex',
        title,
        status,
        createdAt,
        modifiedAt,
        chats: [chatSummary],
        ...(workingDirectories ? { workingDirectories } : {}),
      })
    }

    // Include newly created TC sessions (in-memory or persisted before Turn 1) whose first turn has not materialized a server thread yet.
    if (!cursor) {
      for (const session of this.sessions.values()) {
        if (seenSessionIds.has(session.sessionId)) continue
        seenSessionIds.add(session.sessionId)
        const workingDirectories = session.cwd ? [pathToFileURL(session.cwd).href] : undefined
        items.unshift({
          resource: session.sessionId,
          provider: 'codex',
          title: session.chatState.title,
          status: session.sessionState.status,
          createdAt: session.createdAt,
          modifiedAt: session.chatState.modifiedAt,
          chats: session.sessionState.chats,
          ...(workingDirectories ? { workingDirectories } : {}),
        })
      }
      for (const persisted of this.store.allSessions()) {
        if (persisted.threadId || seenSessionIds.has(persisted.sessionId)) continue
        seenSessionIds.add(persisted.sessionId)
        const idSuffix = persisted.sessionId.slice('codex:/'.length)
        const chatId = `ahp-chat:/codex/${idSuffix}`
        const title = persisted.title ?? 'New Codex chat'
        const workingDirectories = persisted.cwd ? [pathToFileURL(persisted.cwd).href] : undefined
        const chatSummary: ChatSummary = {
          resource: chatId,
          title,
          status: STATUS_IDLE,
          modifiedAt: persisted.createdAt,
          ...(workingDirectories ? { workingDirectories } : {}),
        }
        items.unshift({
          resource: persisted.sessionId,
          provider: 'codex',
          title,
          status: STATUS_IDLE,
          createdAt: persisted.createdAt,
          modifiedAt: persisted.createdAt,
          chats: [chatSummary],
          ...(workingDirectories ? { workingDirectories } : {}),
        })
      }
    }

    return {
      items,
      ...(response?.nextCursor ? { nextCursor: response.nextCursor } : {}),
    }
  }

  private createInMemorySession(init: {
    sessionId: string
    threadId: string
    cwd: string
    createdAt: string
    modifiedAt: string
    title: string
    createdViaTc: boolean
    hydrated: boolean
    mode: CodexCollaborationMode
    permissionsPreset: CodexPermissionsPreset
    turns: Turn[]
    terminals?: Map<string, TerminalState>
    turnMap?: Record<string, string>
  }): ManagedCodexSession {
    const idSuffix = init.sessionId.slice('codex:/'.length)
    const chatId = `ahp-chat:/codex/${idSuffix}`
    const workingDirectories = init.cwd ? [pathToFileURL(init.cwd).href] : undefined
    const chatSummary: ChatSummary = {
      resource: chatId,
      title: init.title,
      status: STATUS_IDLE,
      modifiedAt: init.modifiedAt,
      ...(workingDirectories ? { workingDirectories } : {}),
    }
    const sessionState: SessionState = {
      provider: 'codex',
      title: init.title,
      status: STATUS_IDLE,
      lifecycle: SESSION_READY,
      activeClients: [],
      chats: [chatSummary],
      defaultChat: chatId,
      ...(workingDirectories ? { workingDirectories } : {}),
    }
    const chatState: ChatState = {
      resource: chatId,
      title: init.title,
      status: STATUS_IDLE,
      modifiedAt: init.modifiedAt,
      turns: init.turns,
      ...(workingDirectories ? { workingDirectories } : {}),
    }
    const hostTurnByCodexTurn = new Map<string, string>()
    const codexTurnByHostTurn = new Map<string, string>()
    for (const [codexId, hostId] of Object.entries(init.turnMap ?? {})) {
      hostTurnByCodexTurn.set(codexId, hostId)
      codexTurnByHostTurn.set(hostId, codexId)
    }
    const managed: ManagedCodexSession = {
      sessionId: init.sessionId,
      chatId,
      threadId: init.threadId,
      cwd: init.cwd,
      createdAt: init.createdAt,
      createdViaTc: init.createdViaTc,
      hydrated: init.hydrated,
      resumedInClient: false,
      firstTurnSent: init.turns.length > 0,
      mode: init.mode,
      permissionsPreset: init.permissionsPreset,
      sessionState,
      chatState,
      initialUserMessageHandled: false,
      seenUserMessageItemIds: new Set(),
      tcSentSteerTexts: [],
      bufferedTurnStartNotifications: [],
      turnDispatchChain: Promise.resolve(),
      cancellingHostTurns: new Set(),
      cancelledHostTurns: new Set(),
      hostTurnByCodexTurn,
      codexTurnByHostTurn,
      itemParts: new Map(),
      terminals: init.terminals ?? new Map(),
      pendingApprovals: new Map(),
      pendingInputs: new Map(),
      pendingDynamicTools: new Map(),
      tempAttachmentFiles: new Set(),
    }
    if (init.threadId) {
      this.sessionIdByThreadId.set(init.threadId, init.sessionId)
    }
    return managed
  }

  private buildMergedTurnMap(session: ManagedCodexSession, persistedTurnMap?: Record<string, string>): Record<string, string> {
    const merged: Record<string, string> = { ...(persistedTurnMap ?? {}) }
    for (const [codexId, hostId] of session.hostTurnByCodexTurn) {
      merged[codexId] = hostId
    }
    return merged
  }

  private replayResponsePartsForTurn(session: ManagedCodexSession, turnId: string, responseParts: readonly ResponsePart[]): void {
    for (const part of responseParts) {
      if (part.kind === PART_ERROR) continue
      if (part.kind === PART_TOOL_CALL) {
        const tc = part.toolCall
        const invocationMessage = ('invocationMessage' in tc && tc.invocationMessage) ? tc.invocationMessage : tc.displayName
        const content = 'content' in tc ? tc.content : undefined
        this.applyChatAction(session, {
          type: 'chat/toolCallStart' as ChatAction['type'],
          turnId,
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          displayName: tc.displayName,
        } as ChatAction)
        if (tc.status === TOOL_CANCELLED) {
          this.applyChatAction(session, {
            type: 'chat/toolCallReady' as ChatAction['type'],
            turnId,
            toolCallId: tc.toolCallId,
            invocationMessage,
            options: [{ id: 'decline', label: 'Deny', kind: OPTION_DENY }],
          } as ChatAction)
          this.applyChatAction(session, {
            type: 'chat/toolCallConfirmed' as ChatAction['type'],
            turnId,
            toolCallId: tc.toolCallId,
            approved: false,
            reason: tc.reason ?? CANCEL_DENIED,
          } as ChatAction)
          continue
        }
        this.applyChatAction(session, {
          type: 'chat/toolCallReady' as ChatAction['type'],
          turnId,
          toolCallId: tc.toolCallId,
          invocationMessage,
          confirmed: CONFIRM_NOT_NEEDED,
        } as ChatAction)
        if (content?.length) {
          this.applyChatAction(session, {
            type: 'chat/toolCallContentChanged' as ChatAction['type'],
            turnId,
            toolCallId: tc.toolCallId,
            content,
          } as ChatAction)
        }
        if (tc.status === TOOL_COMPLETED) {
          this.applyChatAction(session, {
            type: 'chat/toolCallComplete' as ChatAction['type'],
            turnId,
            toolCallId: tc.toolCallId,
            result: {
              success: tc.success ?? true,
              pastTenseMessage: tc.pastTenseMessage ?? tc.displayName,
              ...(tc.content ? { content: tc.content } : {}),
              ...(tc.error ? { error: tc.error } : {}),
            },
          } as ChatAction)
        }
      } else {
        this.applyChatAction(session, {
          type: 'chat/responsePart' as ChatAction['type'],
          turnId,
          part,
        } as ChatAction)
      }
    }
  }

  private replayMissedCompletedTurn(session: ManagedCodexSession, turn: Turn): void {
    const startedAt = turn.startedAt ?? new Date().toISOString()
    this.applyChatAction(session, {
      type: 'chat/turnStarted' as ChatAction['type'],
      turnId: turn.id,
      startedAt,
      message: turn.message,
    } as ChatAction)
    this.replayResponsePartsForTurn(session, turn.id, turn.responseParts)
    if (turn.state === TURN_ERROR) {
      const errPart = turn.responseParts.find((p) => p.kind === PART_ERROR)
      this.applyChatAction(session, {
        type: 'chat/error' as ChatAction['type'],
        turnId: turn.id,
        duration: turn.duration ?? 0,
        part: errPart ?? {
          kind: PART_ERROR,
          error: { errorType: 'CodexTurnError', message: 'Codex turn failed.' },
        },
      } as ChatAction)
    } else if (turn.state === TURN_CANCELLED) {
      this.applyChatAction(session, {
        type: 'chat/turnCancelled' as ChatAction['type'],
        turnId: turn.id,
        duration: turn.duration ?? 0,
      } as ChatAction)
    } else {
      this.applyChatAction(session, {
        type: 'chat/turnComplete' as ChatAction['type'],
        turnId: turn.id,
        duration: turn.duration ?? 0,
      } as ChatAction)
    }
  }

  private hydrateLiveActiveTurnFromSnapshot(
    session: ManagedCodexSession,
    rawTurn: Record<string, unknown>,
    converted: Turn,
  ): void {
    const codexTurnId = typeof rawTurn.id === 'string' && rawTurn.id ? rawTurn.id : converted.id
    const startedAt = converted.startedAt ?? new Date().toISOString()
    session.hostTurnByCodexTurn.set(codexTurnId, converted.id)
    session.codexTurnByHostTurn.set(converted.id, codexTurnId)
    void this.store.recordTurnMapping(session.sessionId, session.threadId, session.cwd, codexTurnId, converted.id).catch(() => undefined)

    session.activeHostTurnId = converted.id
    session.activeCodexTurnId = codexTurnId
    session.activeTurnStartedMs = Date.parse(startedAt) || Date.now()
    session.pendingExternalTurn = undefined
    session.initialUserMessageHandled = Boolean(converted.message.text || converted.message.attachments?.length)
    session.seenUserMessageItemIds.clear()
    session.tcSentSteerTexts.length = 0
    session.itemParts.clear()

    const rawItems = Array.isArray(rawTurn.items) ? rawTurn.items as Array<Record<string, unknown>> : []
    const itemTypesById = new Map<string, string>()
    for (const item of rawItems) {
      const itemType = typeof item.type === 'string' ? item.type : ''
      const itemId = typeof item.id === 'string' ? item.id : ''
      if (!itemId) continue
      itemTypesById.set(itemId, itemType)
      if (itemType === 'userMessage') {
        session.seenUserMessageItemIds.add(itemId)
      }
    }
    const idSuffix = session.sessionId.slice('codex:/'.length)
    for (const part of converted.responseParts) {
      if (part.kind === PART_MARKDOWN && part.id) {
        const rawType = itemTypesById.get(part.id)
        session.itemParts.set(part.id, { kind: rawType === 'plan' ? 'plan' : 'markdown', partId: part.id })
      } else if (part.kind === PART_REASONING && part.id) {
        session.itemParts.set(part.id, { kind: 'reasoning', partId: part.id })
      } else if (part.kind === PART_TOOL_CALL) {
        const toolId = part.toolCall.toolCallId
        const rawType = itemTypesById.get(toolId)
        const termResource = `ahp-terminal:/codex/${idSuffix}/${sanitizeIdSegment(toolId)}`
        session.itemParts.set(toolId, {
          kind: 'toolCall',
          partId: toolId,
          ...(rawType === 'commandExecution' && session.terminals.has(termResource) ? { terminalResource: termResource } : {}),
        })
      }
    }

    this.applyChatAction(session, {
      type: 'chat/turnStarted' as ChatAction['type'],
      turnId: converted.id,
      startedAt,
      message: converted.message,
    } as ChatAction)
    this.replayResponsePartsForTurn(session, converted.id, converted.responseParts)
    this.syncChatStatusToSession(session, STATUS_IN_PROGRESS, 'Thinking...')
  }

  private async fetchAndSubscribeThread(
    client: CodexAppServerClient,
    threadId: string,
  ): Promise<{ rawThread: Record<string, unknown> | undefined; subscribed: boolean }> {
    try {
      const resumeRes = await client.request<{ thread?: Record<string, unknown> }>('thread/resume', {
        threadId,
      }, 20_000)
      if (resumeRes?.thread && typeof resumeRes.thread.id === 'string') {
        return { rawThread: resumeRes.thread, subscribed: true }
      }
    } catch {
      // Thread may be locked by a separate Codex Desktop process or server only supports thread/read; fall back to read-only.
    }

    const readRes = await client.request<{ thread?: Record<string, unknown> }>('thread/read', {
      threadId,
      includeTurns: true,
    }, 20_000)
    return { rawThread: readRes?.thread, subscribed: false }
  }

  private async reattachSessionOnClient(client: CodexAppServerClient, session: ManagedCodexSession): Promise<void> {
    if (!session.threadId || session.activeHostTurnId || session.resumedInClient) return
    const existingOp = this.reattachingSessions.get(session.sessionId)
    if (existingOp) return existingOp

    const op = (async () => {
      if (!session.threadId || session.activeHostTurnId || session.resumedInClient) return
      const threadId = session.threadId
      const buffer: CodexNotificationMessage[] = []
      this.hydratingThreadBuffers.set(threadId, buffer)
      try {
        const persisted = this.store.getBySessionId(session.sessionId)
        let rawThread: Record<string, unknown> | undefined
        let subscribed = false
        try {
          const fetched = await this.fetchAndSubscribeThread(client, threadId)
          rawThread = fetched.rawThread
          subscribed = fetched.subscribed
        } catch {
          return
        }
        session.resumedInClient = subscribed
        if (!rawThread || session.activeHostTurnId) return

        const idSuffix = session.sessionId.slice('codex:/'.length)
        const turnMap = this.buildMergedTurnMap(session, persisted?.turnMap)
        const rawTurns = Array.isArray(rawThread.turns) ? rawThread.turns as Array<Record<string, unknown>> : []
        const existingTurnIds = new Set(session.chatState.turns.map((t) => t.id))

        const lastRaw = rawTurns.at(-1)
        const hasLiveTail = subscribed && lastRaw?.status === 'inProgress'
        const completedRawTurns = hasLiveTail ? rawTurns.slice(0, -1) : rawTurns

        let replayedMissed = false
        for (const rawTurn of completedRawTurns) {
          const codexTurnId = typeof rawTurn.id === 'string' ? rawTurn.id : undefined
          const converted = this.convertHistoricalTurn(session.sessionId, session.chatId, idSuffix, rawTurn, turnMap, session.terminals, false)
          if (codexTurnId) {
            session.hostTurnByCodexTurn.set(codexTurnId, converted.id)
            session.codexTurnByHostTurn.set(converted.id, codexTurnId)
          }
          if (!existingTurnIds.has(converted.id)) {
            existingTurnIds.add(converted.id)
            this.replayMissedCompletedTurn(session, converted)
            replayedMissed = true
          }
        }
        if (replayedMissed) {
          this.syncChatStatusToSession(session, STATUS_IDLE)
        }

        if (hasLiveTail && lastRaw) {
          const convertedLive = this.convertHistoricalTurn(session.sessionId, session.chatId, idSuffix, lastRaw, turnMap, session.terminals, true)
          if (!existingTurnIds.has(convertedLive.id)) {
            this.hydrateLiveActiveTurnFromSnapshot(session, lastRaw, convertedLive)
          }
        }
      } finally {
        this.hydratingThreadBuffers.delete(threadId)
        for (const buffered of buffer) {
          this.handleServerNotification(buffered)
        }
      }
    })()

    this.reattachingSessions.set(session.sessionId, op)
    try {
      await op
    } finally {
      if (this.reattachingSessions.get(session.sessionId) === op) {
        this.reattachingSessions.delete(session.sessionId)
      }
    }
  }

  private async ensureSessionLoaded(requestedSessionId: string): Promise<ManagedCodexSession> {
    await this.store.load()
    const rawSuffix = requestedSessionId.startsWith('codex:/') ? requestedSessionId.slice('codex:/'.length) : ''
    const persistedByThread = rawSuffix ? this.store.getByThreadId(rawSuffix) : undefined
    const sessionId = persistedByThread?.sessionId ?? requestedSessionId

    const existing = this.sessions.get(sessionId)
    if (existing && existing.hydrated) {
      if (existing.threadId && !existing.resumedInClient && !existing.activeHostTurnId) {
        const client = await this.ensureClient()
        await this.reattachSessionOnClient(client, existing)
      }
      return existing
    }

    const pendingLoad = this.loadingSessions.get(sessionId)
    if (pendingLoad) return pendingLoad

    const loadOp = (async (): Promise<ManagedCodexSession> => {
      const persisted = this.store.getBySessionId(sessionId) ?? persistedByThread
      // Unmaterialized newly created TC session (awaiting first user message).
      if (persisted && !persisted.threadId) {
        const current = this.sessions.get(sessionId)
        if (current?.hydrated) return current
        const session = this.createInMemorySession({
          sessionId,
          threadId: '',
          cwd: persisted.cwd,
          createdAt: persisted.createdAt,
          modifiedAt: persisted.createdAt,
          title: persisted.title ?? 'New Codex chat',
          createdViaTc: persisted.createdViaTc ?? true,
          hydrated: true,
          mode: persisted.mode ?? 'interactive',
          permissionsPreset: persisted.permissionsPreset ?? 'default',
          turns: [],
          turnMap: persisted.turnMap,
        })
        this.sessions.set(sessionId, session)
        return session
      }

      const threadId = persisted?.threadId ?? sessionId.slice('codex:/'.length)
      if (!threadId) {
        throw Object.assign(new Error(`Invalid Codex session ID: ${sessionId}`), { rpcCode: AhpErrorCodes.SessionNotFound })
      }
      this.sessionIdByThreadId.set(threadId, sessionId)

      const client = await this.ensureClient()
      const buffer: CodexNotificationMessage[] = []
      this.hydratingThreadBuffers.set(threadId, buffer)
      let rawThread: Record<string, unknown> | undefined
      let subscribed = false
      try {
        try {
          const fetched = await this.fetchAndSubscribeThread(client, threadId)
          rawThread = fetched.rawThread
          subscribed = fetched.subscribed
        } catch (error) {
          throw Object.assign(
            new Error(`Codex session could not be found: ${sessionId}`),
            { rpcCode: AhpErrorCodes.SessionNotFound, cause: error },
          )
        }

        if (!rawThread || typeof rawThread.id !== 'string') {
          throw Object.assign(new Error(`Codex session not found: ${sessionId}`), { rpcCode: AhpErrorCodes.SessionNotFound })
        }

        const cwd = typeof rawThread.cwd === 'string' && rawThread.cwd ? rawThread.cwd : (persisted?.cwd ?? process.cwd())
        const createdAt = isoFromSeconds(rawThread.createdAt, persisted?.createdAt)
        const modifiedAt = isoFromSeconds(rawThread.recencyAt ?? rawThread.updatedAt, createdAt)
        const title = (typeof rawThread.name === 'string' && rawThread.name.trim() ? rawThread.name.trim() : '')
          || persisted?.title
          || firstLineTitle(rawThread.preview, 'Codex chat')

        const terminals = new Map<string, TerminalState>()
        const turnMap = persisted?.turnMap ?? {}
        const idSuffix = sessionId.slice('codex:/'.length)
        const chatId = `ahp-chat:/codex/${idSuffix}`
        const rawTurns = Array.isArray(rawThread.turns) ? rawThread.turns as Array<Record<string, unknown>> : []

        const lastRawTurn = rawTurns.at(-1)
        const hasLiveTail = subscribed && lastRawTurn?.status === 'inProgress'
        const completedRawTurns = hasLiveTail ? rawTurns.slice(0, -1) : rawTurns
        const turns = completedRawTurns.map((rawTurn) => this.convertHistoricalTurn(sessionId, chatId, idSuffix, rawTurn, turnMap, terminals, false))
        const mergedTurnMap: Record<string, string> = { ...turnMap }
        completedRawTurns.forEach((rawTurn, index) => {
          if (typeof rawTurn.id === 'string' && rawTurn.id && turns[index]) {
            mergedTurnMap[rawTurn.id] = turns[index].id
          }
        })

        const preExisting = this.sessions.get(sessionId)
        const session = this.createInMemorySession({
          sessionId,
          threadId: rawThread.id,
          cwd,
          createdAt,
          modifiedAt,
          title,
          createdViaTc: persisted?.createdViaTc ?? false,
          hydrated: true,
          mode: persisted?.mode ?? 'interactive',
          permissionsPreset: persisted?.permissionsPreset ?? 'default',
          turns,
          terminals,
          turnMap: mergedTurnMap,
        })
        session.resumedInClient = subscribed
        if (preExisting) {
          session.sessionState = {
            ...session.sessionState,
            activeClients: preExisting.sessionState.activeClients,
          }
        }
        if (hasLiveTail && lastRawTurn) {
          const convertedLive = this.convertHistoricalTurn(sessionId, chatId, idSuffix, lastRawTurn, mergedTurnMap, session.terminals, true)
          this.hydrateLiveActiveTurnFromSnapshot(session, lastRawTurn, convertedLive)
        }
        this.sessions.set(sessionId, session)
        return session
      } finally {
        if (!this.sessions.has(sessionId)) {
          this.sessionIdByThreadId.delete(threadId)
        }
        this.hydratingThreadBuffers.delete(threadId)
        if (rawThread && typeof rawThread.id === 'string' && rawThread.id !== threadId) {
          this.hydratingThreadBuffers.delete(rawThread.id)
        }
        for (const buffered of buffer) {
          this.handleServerNotification(buffered)
        }
      }
    })()

    this.loadingSessions.set(sessionId, loadOp)
    try {
      return await loadOp
    } finally {
      if (this.loadingSessions.get(sessionId) === loadOp) {
        this.loadingSessions.delete(sessionId)
      }
    }
  }

  private convertHistoricalTurn(
    sessionId: string,
    chatId: string,
    idSuffix: string,
    rawTurn: Record<string, unknown>,
    turnMap: Record<string, string>,
    terminals: Map<string, TerminalState>,
    isLiveTurn: boolean = false,
  ): Turn {
    const codexTurnId = typeof rawTurn.id === 'string' ? rawTurn.id : randomUUID()
    const items = Array.isArray(rawTurn.items) ? rawTurn.items as Array<Record<string, unknown>> : []
    let userText = ''
    let clientTurnId: string | undefined
    let seenInitialUserMessage = false
    const attachments: MessageAttachment[] = []
    const responseParts: ResponsePart[] = []

    for (const item of items) {
      const itemType = typeof item.type === 'string' ? item.type : ''
      const itemId = typeof item.id === 'string' ? item.id : randomUUID()
      if (itemType === 'userMessage') {
        const content = Array.isArray(item.content) ? item.content as Array<Record<string, unknown>> : []
        const textChunks: string[] = []
        const itemAttachments: MessageAttachment[] = []
        for (const block of content) {
          if (block.type === 'text' && typeof block.text === 'string') {
            textChunks.push(block.text)
          } else if (block.type === 'localImage' && typeof block.path === 'string') {
            itemAttachments.push({
              type: ATTACH_RESOURCE,
              uri: pathToFileURL(block.path).href,
              label: block.path.split(/[\\/]/).pop() || 'image',
              displayKind: 'image',
            })
          }
        }
        if (!seenInitialUserMessage) {
          seenInitialUserMessage = true
          if (typeof item.clientId === 'string' && item.clientId) clientTurnId = item.clientId
          if (textChunks.length > 0) userText = textChunks.join('\n')
          attachments.push(...itemAttachments)
        } else {
          const steerText = textChunks.join('\n').trim()
          if (steerText) {
            responseParts.push({
              kind: PART_SYSTEM_NOTIFICATION,
              content: `Steered: ${steerText}`,
            })
          }
        }
      } else if (itemType === 'agentMessage') {
        const text = typeof item.text === 'string' ? item.text : ''
        if (text) responseParts.push({ kind: PART_MARKDOWN, id: itemId, content: text })
      } else if (itemType === 'plan') {
        const text = typeof item.text === 'string' ? item.text : ''
        if (text) responseParts.push({ kind: PART_MARKDOWN, id: itemId, content: `### Plan\n\n${text}` })
      } else if (itemType === 'reasoning') {
        const summary = Array.isArray(item.summary) ? item.summary.filter((s): s is string => typeof s === 'string') : []
        const content = Array.isArray(item.content) ? item.content.filter((s): s is string => typeof s === 'string') : []
        const combined = [...summary, ...content].join('\n').trim()
        if (combined) responseParts.push({ kind: PART_REASONING, id: itemId, content: combined })
      } else {
        const toolCall = this.convertCompletedItemToToolCall(sessionId, chatId, idSuffix, item, terminals, isLiveTurn)
        if (toolCall) responseParts.push({ kind: PART_TOOL_CALL, toolCall })
      }
    }

    if (rawTurn.error && typeof rawTurn.error === 'object') {
      const errObj = rawTurn.error as Record<string, unknown>
      const errMsg = typeof errObj.message === 'string' ? errObj.message : 'Codex turn failed.'
      responseParts.push({
        kind: PART_ERROR,
        error: { errorType: 'CodexTurnError', message: errMsg },
      })
    }

    const hostTurnId = turnMap[codexTurnId] ?? clientTurnId ?? codexTurnId
    const statusStr = typeof rawTurn.status === 'string' ? rawTurn.status : 'completed'
    const turnState = statusStr === 'interrupted'
      ? TURN_CANCELLED
      : statusStr === 'failed'
        ? TURN_ERROR
        : TURN_COMPLETE
    const startedAt = typeof rawTurn.startedAt === 'number' ? isoFromSeconds(rawTurn.startedAt) : undefined
    const duration = typeof rawTurn.durationMs === 'number' ? rawTurn.durationMs : undefined

    return {
      id: hostTurnId,
      ...(startedAt ? { startedAt } : {}),
      ...(duration !== undefined ? { duration } : {}),
      message: {
        text: userText,
        origin: { kind: MessageKind.User },
        ...(attachments.length > 0 ? { attachments } : {}),
      },
      responseParts,
      usage: undefined,
      state: turnState,
    }
  }

  private convertCompletedItemToToolCall(
    sessionId: string,
    chatId: string,
    idSuffix: string,
    item: Record<string, unknown>,
    terminals: Map<string, TerminalState>,
    isLiveTurn: boolean = false,
  ): ToolCallState | undefined {
    const itemType = typeof item.type === 'string' ? item.type : ''
    const itemId = typeof item.id === 'string' ? item.id : randomUUID()
    const itemInProgress = isLiveTurn && item.status === 'inProgress'

    if (itemType === 'commandExecution') {
      const command = typeof item.command === 'string' ? item.command : 'shell command'
      const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : ''
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : undefined
      const status = typeof item.status === 'string' ? item.status : 'completed'
      const termResource = `ahp-terminal:/codex/${idSuffix}/${sanitizeIdSegment(itemId)}`
      terminals.set(termResource, {
        title: command.slice(0, 120),
        content: output ? [{ type: 'unclassified', value: output.slice(-MAX_TERMINAL_OUTPUT_CHARS) }] : [],
        lifecycle: itemInProgress
          ? { status: 'running' }
          : { status: 'exited', exitCode: exitCode ?? 0 },
        claim: { kind: 'session', session: sessionId, chat: chatId },
      } as TerminalState)
      if (itemInProgress) {
        return {
          status: TOOL_RUNNING,
          toolCallId: itemId,
          toolName: 'commandExecution',
          displayName: 'Run command',
          invocationMessage: `\`${command}\``,
          toolInput: command,
          confirmed: CONFIRM_NOT_NEEDED,
          content: [{
            type: CONTENT_TERMINAL,
            resource: termResource,
            title: command.slice(0, 120),
          }],
        }
      }
      if (status === 'declined') {
        return {
          status: TOOL_CANCELLED,
          toolCallId: itemId,
          toolName: 'commandExecution',
          displayName: 'Run command',
          invocationMessage: `\`${command}\``,
          reason: CANCEL_DENIED,
        }
      }
      const success = status !== 'failed' && (exitCode === undefined || exitCode === 0)
      return {
        status: TOOL_COMPLETED,
        toolCallId: itemId,
        toolName: 'commandExecution',
        displayName: 'Run command',
        invocationMessage: `\`${command}\``,
        pastTenseMessage: `Ran \`${command}\``,
        confirmed: CONFIRM_NOT_NEEDED,
        success,
        content: [{
          type: CONTENT_TERMINAL,
          resource: termResource,
          title: command.slice(0, 120),
          result: {
            exitCode,
            preview: output.slice(-4000),
            truncated: output.length > 4000,
          },
        }],
        ...(!success ? { error: { message: exitCode !== undefined ? `Command exited with code ${exitCode}.` : 'Command execution failed.' } } : {}),
      }
    }

    if (itemType === 'fileChange') {
      const changes = Array.isArray(item.changes) ? item.changes as Array<Record<string, unknown>> : []
      const status = typeof item.status === 'string' ? item.status : 'completed'
      const pathsLabel = changes.map((c) => typeof c.path === 'string' ? c.path.split(/[\\/]/).pop() : '').filter(Boolean).slice(0, 3).join(', ')
      if (itemInProgress) {
        return {
          status: TOOL_RUNNING,
          toolCallId: itemId,
          toolName: 'fileChange',
          displayName: 'Edit files',
          invocationMessage: pathsLabel ? `Editing ${pathsLabel}` : 'Applying file changes...',
          confirmed: CONFIRM_NOT_NEEDED,
        }
      }
      if (status === 'declined') {
        return {
          status: TOOL_CANCELLED,
          toolCallId: itemId,
          toolName: 'fileChange',
          displayName: 'Edit files',
          invocationMessage: `Modify ${changes.length} ${changes.length === 1 ? 'file' : 'files'}`,
          reason: CANCEL_DENIED,
        }
      }
      const content = this.buildFileEditContents(changes, this.sessions.get(sessionId)?.cwd)
      return {
        status: TOOL_COMPLETED,
        toolCallId: itemId,
        toolName: 'fileChange',
        displayName: 'Edit files',
        invocationMessage: pathsLabel ? `Edit ${pathsLabel}` : 'Apply file changes',
        pastTenseMessage: pathsLabel ? `Edited ${pathsLabel}` : `Edited ${changes.length} files`,
        confirmed: CONFIRM_NOT_NEEDED,
        success: status !== 'failed',
        content,
        ...(status === 'failed' ? { error: { message: 'Patch application failed.' } } : {}),
      }
    }

    if (itemType === 'mcpToolCall') {
      const server = typeof item.server === 'string' ? item.server : 'mcp'
      const tool = typeof item.tool === 'string' ? item.tool : 'tool'
      if (itemInProgress) {
        return {
          status: TOOL_RUNNING,
          toolCallId: itemId,
          toolName: `${server}/${tool}`,
          displayName: `${server}: ${tool}`,
          invocationMessage: `Calling ${server}/${tool}`,
          confirmed: CONFIRM_NOT_NEEDED,
        }
      }
      const status = typeof item.status === 'string' ? item.status : 'completed'
      const errorObj = item.error && typeof item.error === 'object' ? item.error as Record<string, unknown> : undefined
      const resultObj = item.result && typeof item.result === 'object' ? item.result as Record<string, unknown> : undefined
      const textBlocks: ToolResultContent[] = []
      if (resultObj && Array.isArray(resultObj.content)) {
        for (const block of resultObj.content as Array<Record<string, unknown>>) {
          if (typeof block.text === 'string') {
            textBlocks.push({ type: CONTENT_TEXT, text: block.text })
          }
        }
      }
      return {
        status: TOOL_COMPLETED,
        toolCallId: itemId,
        toolName: `${server}/${tool}`,
        displayName: `${server}: ${tool}`,
        invocationMessage: `Calling ${server}/${tool}`,
        pastTenseMessage: `Called ${server}/${tool}`,
        confirmed: CONFIRM_NOT_NEEDED,
        success: status !== 'failed' && !errorObj,
        ...(textBlocks.length ? { content: textBlocks } : {}),
        ...(errorObj && typeof errorObj.message === 'string' ? { error: { message: errorObj.message } } : {}),
      }
    }

    if (itemType === 'dynamicToolCall') {
      const tool = typeof item.tool === 'string' ? item.tool : 'tool'
      if (itemInProgress) {
        return {
          status: TOOL_RUNNING,
          toolCallId: itemId,
          toolName: tool,
          displayName: tool,
          invocationMessage: tool,
          confirmed: CONFIRM_NOT_NEEDED,
        }
      }
      const success = item.success !== false && item.status !== 'failed'
      const items = Array.isArray(item.contentItems) ? item.contentItems as Array<Record<string, unknown>> : []
      const content: ToolResultContent[] = items
        .filter((entry) => typeof entry.text === 'string')
        .map((entry) => ({ type: CONTENT_TEXT, text: entry.text as string }))
      return {
        status: TOOL_COMPLETED,
        toolCallId: itemId,
        toolName: tool,
        displayName: tool,
        invocationMessage: tool,
        pastTenseMessage: tool,
        confirmed: CONFIRM_NOT_NEEDED,
        success,
        ...(content.length ? { content } : {}),
      }
    }

    if (itemType === 'webSearch') {
      const query = typeof item.query === 'string' ? item.query : 'Web search'
      if (itemInProgress) {
        return {
          status: TOOL_RUNNING,
          toolCallId: itemId,
          toolName: 'webSearch',
          displayName: 'Web search',
          invocationMessage: query,
          confirmed: CONFIRM_NOT_NEEDED,
        }
      }
      return {
        status: TOOL_COMPLETED,
        toolCallId: itemId,
        toolName: 'webSearch',
        displayName: 'Web search',
        invocationMessage: query,
        pastTenseMessage: `Searched web: ${query}`,
        confirmed: CONFIRM_NOT_NEEDED,
        success: true,
      }
    }

    if (itemType === 'collabAgentToolCall') {
      const tool = typeof item.tool === 'string' ? item.tool : 'subagent'
      const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.filter((r): r is string => typeof r === 'string') : []
      const prompt = typeof item.prompt === 'string' ? item.prompt : undefined
      if (itemInProgress) {
        return {
          status: TOOL_RUNNING,
          toolCallId: itemId,
          toolName: `collab:${tool}`,
          displayName: `Subagent (${tool})`,
          invocationMessage: prompt ? prompt.slice(0, 140) : `Subagent ${tool}`,
          confirmed: CONFIRM_NOT_NEEDED,
        }
      }
      const content: ToolResultContent[] = receivers.map((threadId) => ({
        type: CONTENT_SUBAGENT,
        resource: `ahp-chat:/codex/${threadId}`,
        title: `Codex subagent ${threadId.slice(0, 8)}`,
        description: prompt?.slice(0, 200),
      } as ToolResultContent))
      return {
        status: TOOL_COMPLETED,
        toolCallId: itemId,
        toolName: `collab:${tool}`,
        displayName: `Subagent (${tool})`,
        invocationMessage: prompt ? prompt.slice(0, 140) : `Subagent ${tool}`,
        pastTenseMessage: `Completed subagent ${tool}`,
        confirmed: CONFIRM_NOT_NEEDED,
        success: item.status !== 'failed',
        ...(content.length ? { content } : {}),
      }
    }

    if (itemType === 'imageView') {
      const imageLabel = typeof item.path === 'string' ? item.path.split(/[\\/]/).pop() || 'View image' : 'View image'
      if (itemInProgress) {
        return {
          status: TOOL_RUNNING,
          toolCallId: itemId,
          toolName: 'imageView',
          displayName: 'View image',
          invocationMessage: imageLabel,
          confirmed: CONFIRM_NOT_NEEDED,
        }
      }
      return {
        status: TOOL_COMPLETED,
        toolCallId: itemId,
        toolName: 'imageView',
        displayName: 'View image',
        invocationMessage: imageLabel,
        pastTenseMessage: `Viewed ${imageLabel}`,
        confirmed: CONFIRM_NOT_NEEDED,
        success: item.status !== 'failed',
      }
    }

    return undefined
  }

  private buildFileEditContents(changes: ReadonlyArray<Record<string, unknown>>, baseCwd?: string): ToolResultContent[] {
    return changes.map((change) => {
      const rawPath = typeof change.path === 'string' ? change.path : 'file'
      const absPath = baseCwd ? resolve(baseCwd, rawPath) : resolve(rawPath)
      const fileUri = pathToFileURL(absPath).href
      const diffText = typeof change.diff === 'string' ? change.diff : ''
      const { added, removed } = countDiffLines(diffText)
      const kindObj = change.kind
      const changeKind = typeof kindObj === 'string'
        ? kindObj
        : kindObj && typeof kindObj === 'object' && typeof (kindObj as Record<string, unknown>).type === 'string'
          ? (kindObj as Record<string, unknown>).type as string
          : 'update'
      const fileEntry = { uri: fileUri, content: { uri: fileUri } }
      return {
        type: CONTENT_FILE_EDIT,
        ...(changeKind === 'add' ? {} : { before: fileEntry }),
        ...(changeKind === 'delete' ? {} : { after: fileEntry }),
        diff: { added, removed },
        _meta: {
          path: rawPath,
          kind: changeKind,
          patch: diffText.slice(0, 65536),
        },
      } as unknown as ToolResultContent
    })
  }

  private collectDynamicTools(session: ManagedCodexSession): Array<{ type: 'function'; name: string; description: string; inputSchema: Record<string, unknown> }> {
    const seen = new Set<string>()
    const collected: Array<{ type: 'function'; name: string; description: string; inputSchema: Record<string, unknown> }> = []
    for (const active of session.sessionState.activeClients) {
      for (const tool of active.tools ?? []) {
        if (seen.has(tool.name)) continue
        seen.add(tool.name)
        collected.push({
          type: 'function',
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: (tool.inputSchema as Record<string, unknown> | undefined) ?? { type: 'object', properties: {} },
        })
      }
    }
    return collected
  }

  private async handleDispatchAction(peer: ConnectedAhpPeer, params: Record<string, unknown>): Promise<void> {
    const channel = typeof params.channel === 'string' ? params.channel : ''
    const clientSeq = typeof params.clientSeq === 'number' ? params.clientSeq : 0
    const action = params.action && typeof params.action === 'object' && !Array.isArray(params.action)
      ? params.action as Record<string, unknown>
      : {}
    const actionType = typeof action.type === 'string' ? action.type : ''
    const origin = peer.clientId ? { clientId: peer.clientId, clientSeq } : undefined

    if (channel.startsWith('codex:/')) {
      const session = await this.ensureSessionLoaded(channel)
      if (actionType === 'session/activeClientSet' || actionType === 'session/activeClientRemoved') {
        this.applySessionAction(session, action as unknown as Parameters<typeof sessionReducer>[1], origin)
        return
      }
      if (actionType === 'session/titleChanged' && typeof action.title === 'string') {
        const nextTitle = action.title.trim()
        if (!nextTitle) return
        if (session.threadId) {
          const client = await this.ensureClient()
          await client.request('thread/name/set', { threadId: session.threadId, name: nextTitle }, 10_000)
        }
        this.applySessionAction(session, { type: 'session/titleChanged', title: nextTitle } as Parameters<typeof sessionReducer>[1], origin)
        session.chatState = { ...session.chatState, title: nextTitle }
        this.applySessionAction(session, {
          type: 'session/chatUpdated',
          chat: session.chatId,
          changes: { title: nextTitle },
        } as Parameters<typeof sessionReducer>[1])
        await this.store.upsert({
          sessionId: session.sessionId,
          threadId: session.threadId,
          cwd: session.cwd,
          createdAt: session.createdAt,
          createdViaTc: session.createdViaTc,
          title: nextTitle,
          mode: session.mode,
          permissionsPreset: session.permissionsPreset,
        })
        return
      }
      return
    }

    if (!channel.startsWith('ahp-chat:/codex/')) {
      throw new Error(`Unsupported dispatch channel: ${channel}`)
    }

    const sessionId = `codex:/${channel.slice('ahp-chat:/codex/'.length)}`
    const session = await this.ensureSessionLoaded(sessionId)

    if (actionType === 'chat/turnStarted') {
      if (session.activeHostTurnId) {
        throw new Error('A turn is already in progress on this Codex session. Steer, queue, or wait for it to finish.')
      }
      await this.startCodexTurn(session, action, origin)
      return
    }

    if (actionType === 'chat/turnCancelled') {
      const turnId = typeof action.turnId === 'string' ? action.turnId : ''
      if (!turnId || session.activeHostTurnId !== turnId) {
        throw new Error('This turn is no longer active.')
      }
      let codexTurnId = session.codexTurnByHostTurn.get(turnId) ?? session.activeCodexTurnId
      if (!codexTurnId && session.inFlightTurnStart?.hostTurnId === turnId) {
        session.cancellingHostTurns.add(turnId)
        try {
          codexTurnId = await abortable(session.inFlightTurnStart.promise, AbortSignal.timeout(10_000))
        } catch (error) {
          if (session.activeHostTurnId !== turnId) return
          throw error
        } finally {
          session.cancellingHostTurns.delete(turnId)
        }
      }
      if (session.threadId && codexTurnId) {
        const client = await this.ensureClient()
        try {
          await client.request('turn/interrupt', { threadId: session.threadId, turnId: codexTurnId }, 10_000)
        } catch (error) {
          // If the turn completed concurrently while turn/interrupt was in flight, do not treat completion as an error.
          if (session.activeHostTurnId !== turnId) return
          throw error
        }
        if (session.activeHostTurnId !== turnId) return
      }
      if (session.activeHostTurnId !== turnId) return
      this.ensureExternalTurnStarted(session)
      session.cancelledHostTurns.add(turnId)
      const duration = session.activeTurnStartedMs ? Math.max(0, Date.now() - session.activeTurnStartedMs) : 0
      session.pendingExternalTurn = undefined
      session.activeHostTurnId = undefined
      session.activeCodexTurnId = undefined
      session.activeTurnStartedMs = undefined
      this.cleanupTurnPendingInteractions(session, turnId, new CodexRequestExternallyResolvedError())
      this.applyChatAction(session, {
        type: 'chat/turnCancelled' as ChatAction['type'],
        turnId,
        duration,
      } as ChatAction, origin)
      this.syncChatStatusToSession(session, STATUS_IDLE)
      return
    }

    if (actionType === 'chat/pendingMessageSet') {
      const kind = action.kind as PendingMessageKind
      const message = action.message as Message | undefined
      const pendingId = typeof action.id === 'string' ? action.id : randomUUID()
      if (!message) return
      if (kind === PENDING_STEERING) {
        const rawMeta = message._meta && typeof message._meta === 'object' && !Array.isArray(message._meta)
          ? message._meta as Record<string, unknown>
          : undefined
        const requestedHostTurnId = typeof rawMeta?.taskcontinuumExpectedTurnId === 'string'
          ? rawMeta.taskcontinuumExpectedTurnId
          : undefined
        const boundHostTurnId = session.activeHostTurnId
        const boundCodexTurnId = session.activeCodexTurnId
        const boundThreadId = session.threadId
        if (
          !boundHostTurnId
          || !boundCodexTurnId
          || !boundThreadId
          || session.cancelledHostTurns.has(boundHostTurnId)
          || (requestedHostTurnId !== undefined && boundHostTurnId !== requestedHostTurnId)
        ) {
          throw new Error('No active Codex turn is available to steer.')
        }
        const client = await this.ensureClient()
        const inputs = await this.buildCodexUserInputs(session, message)
        if (
          session.activeHostTurnId !== boundHostTurnId
          || session.activeCodexTurnId !== boundCodexTurnId
          || session.threadId !== boundThreadId
          || session.cancelledHostTurns.has(boundHostTurnId)
        ) {
          throw new Error('The target Codex turn ended or changed before steering could be sent.')
        }
        const steerText = inputs
          .filter((entry) => entry.type === 'text' && typeof entry.text === 'string')
          .map((entry) => (entry.text as string).trim())
          .filter(Boolean)
          .join('\n')
        if (steerText) {
          session.tcSentSteerTexts.push(steerText)
        }
        try {
          await client.request('turn/steer', {
            threadId: boundThreadId,
            expectedTurnId: boundCodexTurnId,
            input: inputs,
          }, 15_000)
        } catch (steerErr) {
          if (steerText) {
            const idx = session.tcSentSteerTexts.lastIndexOf(steerText)
            if (idx >= 0) session.tcSentSteerTexts.splice(idx, 1)
          }
          throw steerErr
        }
        this.applyChatAction(session, action as unknown as ChatAction, origin)
        this.applyChatAction(session, {
          type: 'chat/pendingMessageRemoved' as ChatAction['type'],
          kind: PENDING_STEERING,
          id: pendingId,
        } as ChatAction)
      } else {
        this.applyChatAction(session, action as unknown as ChatAction, origin)
      }
      return
    }

    if (actionType === 'chat/pendingMessageRemoved') {
      this.applyChatAction(session, action as unknown as ChatAction, origin)
      return
    }

    if (actionType === 'chat/toolCallConfirmed' || actionType === 'chat/toolCallResultConfirmed') {
      const toolCallId = typeof action.toolCallId === 'string' ? action.toolCallId : ''
      const turnId = typeof action.turnId === 'string' ? action.turnId : ''
      const isResultConfirm = actionType === 'chat/toolCallResultConfirmed'
      const pending = session.pendingApprovals.get(toolCallId)
      if (!pending || pending.turnId !== turnId || pending.resultConfirmation !== isResultConfirm) {
        throw new Error('This tool confirmation is no longer pending or belongs to another turn.')
      }
      const approved = action.approved === true
      const selectedOptionId = typeof action.selectedOptionId === 'string' ? action.selectedOptionId : undefined
      const reasonMessage = typeof action.reasonMessage === 'string' ? action.reasonMessage : undefined
      session.pendingApprovals.delete(toolCallId)
      this.applyChatAction(session, action as unknown as ChatAction, origin)
      pending.resolve({ approved, selectedOptionId, reasonMessage })
      this.refreshSessionInputNeededStatus(session)
      return
    }

    if (actionType === 'chat/inputAnswerChanged') {
      const requestId = typeof action.requestId === 'string' ? action.requestId : ''
      const questionId = typeof action.questionId === 'string' ? action.questionId : ''
      const pending = session.pendingInputs.get(requestId)
      // Never broadcast or persist partial secret drafts in ChatState!
      if (pending?.secretQuestionIds.has(questionId)) return
      this.applyChatAction(session, action as unknown as ChatAction, origin)
      return
    }

    if (actionType === 'chat/inputCompleted') {
      const requestId = typeof action.requestId === 'string' ? action.requestId : ''
      const pending = session.pendingInputs.get(requestId)
      if (!pending || pending.turnId !== session.activeHostTurnId) {
        throw new Error('This input request is no longer pending.')
      }
      const response = (action.response as ChatInputResponseKind) ?? INPUT_CANCEL
      const rawAnswers = action.answers && typeof action.answers === 'object' && !Array.isArray(action.answers)
        ? action.answers as Record<string, ChatInputAnswer>
        : undefined
      session.pendingInputs.delete(requestId)

      // Strip secret/password/writeOnly answers completely before storing in ChatState, broadcasting, or caching on disk!
      let sanitizedAction: Record<string, unknown> = action
      if (rawAnswers && pending.secretQuestionIds.size > 0) {
        const publicAnswers: Record<string, ChatInputAnswer> = {}
        for (const [qId, ans] of Object.entries(rawAnswers)) {
          if (!pending.secretQuestionIds.has(qId)) {
            publicAnswers[qId] = ans
          }
        }
        const rest = { ...action }
        delete rest.answers
        sanitizedAction = Object.keys(publicAnswers).length > 0
          ? { ...rest, answers: publicAnswers }
          : rest
      }

      this.applyChatAction(session, sanitizedAction as unknown as ChatAction, origin)
      pending.resolve({ response, answers: rawAnswers })
      this.refreshSessionInputNeededStatus(session)
      return
    }

    if (actionType === 'chat/toolCallComplete') {
      const toolCallId = typeof action.toolCallId === 'string' ? action.toolCallId : ''
      this.applyChatAction(session, action as unknown as ChatAction, origin)
      const pendingTool = session.pendingDynamicTools.get(toolCallId)
      if (pendingTool) {
        session.pendingDynamicTools.delete(toolCallId)
        this.applySessionAction(session, {
          type: 'session/inputNeededRemoved',
          id: pendingTool.inputNeededId,
        } as Parameters<typeof sessionReducer>[1])
        const resultObj = action.result && typeof action.result === 'object' ? action.result as Record<string, unknown> : {}
        const success = resultObj.success !== false
        const contentArr = Array.isArray(resultObj.content) ? resultObj.content as Array<Record<string, unknown>> : []
        const texts = contentArr.filter((item) => item.type === 'text' && typeof item.text === 'string').map((item) => item.text as string)
        const fallback = typeof resultObj.pastTenseMessage === 'string' ? resultObj.pastTenseMessage : (success ? 'Completed.' : 'Failed.')
        pendingTool.resolve({ success, text: texts.length > 0 ? texts.join('\n') : fallback })
      }
      this.refreshSessionInputNeededStatus(session)
    }
  }

  private refreshSessionInputNeededStatus(session: ManagedCodexSession): void {
    if (!session.activeHostTurnId) return
    const blocked = session.pendingApprovals.size > 0 || session.pendingInputs.size > 0
    this.syncChatStatusToSession(session, blocked ? STATUS_INPUT_NEEDED : STATUS_IN_PROGRESS)
  }

  private async buildCodexUserInputs(
    session: ManagedCodexSession,
    message: Message,
  ): Promise<Array<Record<string, unknown>>> {
    const inputs: Array<Record<string, unknown>> = []
    const rawText = message.text ?? ''
    const effectiveText = session.mode === 'plan'
      ? `[Plan Mode — ${PLAN_MODE_INSTRUCTIONS}]\n\n${rawText}`
      : rawText
    if (effectiveText.length > 0 || !message.attachments?.length) {
      inputs.push({ type: 'text', text: effectiveText, text_elements: [] })
    }
    for (const attachment of message.attachments ?? []) {
      if (attachment.type === ATTACH_EMBEDDED && attachment.contentType.startsWith('image/')) {
        const ext = attachment.contentType === 'image/jpeg' ? 'jpg' : attachment.contentType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png'
        const dir = join(this.options.stateDirectory, 'codex-attachments')
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const filePath = join(dir, `${randomUUID()}.${ext}`)
        await writeFile(filePath, Buffer.from(attachment.data, 'base64'), { mode: 0o600 })
        session.tempAttachmentFiles.add(filePath)
        inputs.push({ type: 'localImage', path: filePath })
      } else if (attachment.type === ATTACH_RESOURCE && attachment.uri.startsWith('file:')) {
        inputs.push({ type: 'localImage', path: fileURLToPath(attachment.uri) })
      }
    }
    return inputs
  }

  private async startCodexTurn(
    session: ManagedCodexSession,
    action: Record<string, unknown>,
    origin?: ActionEnvelope['origin'],
  ): Promise<void> {
    const turnId = typeof action.turnId === 'string' ? action.turnId : randomUUID()
    const message = action.message as Message
    const modelSelection = message.model
    const modelConfig = modelSelection?.config ?? {}

    if (typeof modelConfig.mode === 'string') {
      const parsedMode = codexCollaborationModeSchema.safeParse(modelConfig.mode)
      if (parsedMode.success) session.mode = parsedMode.data
    }
    if (typeof modelConfig.permissionsPreset === 'string') {
      const parsedPreset = codexPermissionsPresetSchema.safeParse(modelConfig.permissionsPreset)
      if (parsedPreset.success) session.permissionsPreset = parsedPreset.data
    }

    const effort = typeof modelConfig.reasoningEffort === 'string' ? modelConfig.reasoningEffort : undefined
    const serviceTier = typeof modelConfig.serviceTier === 'string' ? modelConfig.serviceTier : undefined
    const permissions = resolvePresetPermissions(session.permissionsPreset)

    // Acknowledge turn start in AHP state immediately so client delivery confirmation resolves cleanly.
    session.activeHostTurnId = turnId
    session.activeCodexTurnId = undefined
    session.activeTurnStartedMs = Date.now()
    session.pendingExternalTurn = undefined
    session.initialUserMessageHandled = false
    session.seenUserMessageItemIds.clear()
    session.tcSentSteerTexts.length = 0
    session.bufferedTurnStartNotifications.length = 0
    session.itemParts.clear()
    this.applyChatAction(session, action as unknown as ChatAction, origin)
    this.syncChatStatusToSession(session, STATUS_IN_PROGRESS, 'Thinking...')

    const isTurnSuperseded = () => session.cancelledHostTurns.has(turnId) || session.activeHostTurnId !== turnId

    const runLaunch = async () => {
      try {
        if (isTurnSuperseded()) {
          await this.cleanupSessionTempAttachments(session)
          return
        }
        const client = await this.ensureClient()
        if (isTurnSuperseded()) {
          await this.cleanupSessionTempAttachments(session)
          return
        }
        if (!session.threadId) {
          const dynamicTools = this.collectDynamicTools(session)
          const started = await client.request<{ thread: { id: string } }>('thread/start', {
            cwd: session.cwd,
            ...(modelSelection?.id ? { model: modelSelection.id } : {}),
            approvalPolicy: permissions.approvalPolicy,
            approvalsReviewer: permissions.approvalsReviewer,
            sandbox: permissions.sandbox,
            ...(dynamicTools.length > 0 ? { dynamicTools } : {}),
          }, 30_000)
          session.threadId = started.thread.id
          session.resumedInClient = true
          this.sessionIdByThreadId.set(session.threadId, session.sessionId)
          await this.store.upsert({
            sessionId: session.sessionId,
            threadId: session.threadId,
            cwd: session.cwd,
            createdAt: session.createdAt,
            createdViaTc: session.createdViaTc,
            title: session.chatState.title,
            mode: session.mode,
            permissionsPreset: session.permissionsPreset,
          })
        } else if (!session.resumedInClient) {
          await client.request('thread/resume', {
            threadId: session.threadId,
            cwd: session.cwd,
            ...(modelSelection?.id ? { model: modelSelection.id } : {}),
            approvalPolicy: permissions.approvalPolicy,
            approvalsReviewer: permissions.approvalsReviewer,
            sandbox: permissions.sandbox,
            excludeTurns: true,
          }, 30_000)
          session.resumedInClient = true
        }

        if (isTurnSuperseded()) {
          await this.cleanupSessionTempAttachments(session)
          return
        }

        const inputs = await this.buildCodexUserInputs(session, message)
        if (isTurnSuperseded()) {
          await this.cleanupSessionTempAttachments(session)
          return
        }
        session.firstTurnSent = true

        // Update title automatically from first user prompt if still generic.
        if (session.chatState.turns.length === 0 && (session.chatState.title === 'New Codex chat' || session.chatState.title === 'Codex chat')) {
          const generatedTitle = firstLineTitle(message.text, session.chatState.title)
          if (generatedTitle !== session.chatState.title) {
            session.chatState = { ...session.chatState, title: generatedTitle }
            this.applySessionAction(session, { type: 'session/titleChanged', title: generatedTitle } as Parameters<typeof sessionReducer>[1])
            this.applySessionAction(session, {
              type: 'session/chatUpdated',
              chat: session.chatId,
              changes: { title: generatedTitle },
            } as Parameters<typeof sessionReducer>[1])
          }
        }

        let resolveStart!: (id: string | undefined) => void
        let rejectStart!: (err: unknown) => void
        const startPromise = new Promise<string | undefined>((res, rej) => {
          resolveStart = res
          rejectStart = rej
        })
        startPromise.catch(() => undefined)
        session.inFlightStartHostTurnId = turnId
        session.inFlightTurnStart = { hostTurnId: turnId, promise: startPromise }
        let turnStartRes: { turn?: { id?: string } } | undefined
        try {
          turnStartRes = await client.request<{ turn?: { id?: string } }>('turn/start', {
            threadId: session.threadId,
            clientUserMessageId: turnId,
            input: inputs,
            cwd: session.cwd,
            approvalPolicy: permissions.approvalPolicy,
            approvalsReviewer: permissions.approvalsReviewer,
            sandboxPolicy: buildTurnSandboxPolicy(permissions.sandbox, session.cwd),
            ...(modelSelection?.id ? { model: modelSelection.id } : {}),
            ...(effort ? { effort } : {}),
            ...(serviceTier ? { serviceTierForTurn: serviceTier } : {}),
          }, 30_000)
        } catch (startErr) {
          if (session.inFlightStartHostTurnId === turnId) {
            session.inFlightStartHostTurnId = undefined
          }
          if (session.inFlightTurnStart?.hostTurnId === turnId) {
            session.inFlightTurnStart = undefined
          }
          rejectStart(startErr)
          throw startErr
        }

        const codexTurnId = turnStartRes?.turn?.id
        if (codexTurnId) {
          session.hostTurnByCodexTurn.set(codexTurnId, turnId)
          session.codexTurnByHostTurn.set(turnId, codexTurnId)
          if (!isTurnSuperseded()) {
            session.activeCodexTurnId = codexTurnId
          }
        }
        if (session.inFlightStartHostTurnId === turnId) {
          session.inFlightStartHostTurnId = undefined
        }
        if (session.inFlightTurnStart?.hostTurnId === turnId) {
          session.inFlightTurnStart = undefined
        }
        resolveStart(codexTurnId)
        const bufferedAfterSuccess = session.bufferedTurnStartNotifications.splice(0)
        for (const bufferedNote of bufferedAfterSuccess) {
          this.handleServerNotification(bufferedNote)
        }
        if (codexTurnId) {
          await this.store.recordTurnMapping(session.sessionId, session.threadId, session.cwd, codexTurnId, turnId).catch(() => undefined)
        }
        if (codexTurnId && isTurnSuperseded() && !session.cancellingHostTurns.has(turnId)) {
          await client.request('turn/interrupt', { threadId: session.threadId, turnId: codexTurnId }, 10_000).catch(() => undefined)
          return
        }
      } catch (error) {
        const bufferedAfterError = session.bufferedTurnStartNotifications.splice(0)
        if (isTurnSuperseded()) {
          for (const bufferedNote of bufferedAfterError) {
            this.handleServerNotification(bufferedNote)
          }
          await this.cleanupSessionTempAttachments(session)
          return
        }
        const duration = session.activeTurnStartedMs ? Math.max(0, Date.now() - session.activeTurnStartedMs) : 0
        session.activeHostTurnId = undefined
        session.activeCodexTurnId = undefined
        session.activeTurnStartedMs = undefined
        this.cleanupTurnPendingInteractions(session, turnId, new CodexRequestExternallyResolvedError())
        const errMessage = error instanceof Error ? error.message : 'Codex could not start the turn.'
        this.applyChatAction(session, {
          type: 'chat/error' as ChatAction['type'],
          turnId,
          duration,
          part: {
            kind: PART_ERROR,
            error: { errorType: 'CodexTurnStartError', message: errMessage },
          },
        } as ChatAction)
        this.syncChatStatusToSession(session, STATUS_ERROR)
        for (const bufferedNote of bufferedAfterError) {
          this.handleServerNotification(bufferedNote)
        }
        await this.cleanupSessionTempAttachments(session)
      }
    }

    const chained = session.turnDispatchChain.then(runLaunch, runLaunch)
    session.turnDispatchChain = chained.catch(() => undefined)
    await chained
  }

  private cleanupTurnPendingInteractions(session: ManagedCodexSession, turnId: string, error: Error): void {
    for (const [key, pending] of session.pendingApprovals) {
      if (pending.turnId === turnId) {
        session.pendingApprovals.delete(key)
        pending.reject(error)
      }
    }
    for (const [key, pending] of session.pendingInputs) {
      if (pending.turnId === turnId) {
        session.pendingInputs.delete(key)
        pending.reject(error)
      }
    }
    for (const [key, pending] of session.pendingDynamicTools) {
      if (pending.turnId === turnId) {
        session.pendingDynamicTools.delete(key)
        if (!this.closed) {
          this.applySessionAction(session, {
            type: 'session/inputNeededRemoved',
            id: pending.inputNeededId,
          } as Parameters<typeof sessionReducer>[1])
        }
        pending.reject(error)
      }
    }
  }

  private isNotificationForActiveTurn(session: ManagedCodexSession, codexTurnId: unknown): boolean {
    if (!session.activeHostTurnId) return false
    if (typeof codexTurnId !== 'string' || !codexTurnId) return true
    const mappedHostTurn = session.hostTurnByCodexTurn.get(codexTurnId)
    if (mappedHostTurn !== undefined) {
      return mappedHostTurn === session.activeHostTurnId
    }
    if (session.activeCodexTurnId !== undefined) {
      return session.activeCodexTurnId === codexTurnId
    }
    return true
  }

  private resolveSessionForThread(threadId: unknown): ManagedCodexSession | undefined {
    if (typeof threadId !== 'string' || !threadId) return undefined
    const mappedId = this.sessionIdByThreadId.get(threadId) ?? this.store.getByThreadId(threadId)?.sessionId
    if (mappedId) return this.sessions.get(mappedId)
    return this.sessions.get(`codex:/${threadId}`)
  }

  private extractUserMessageFromItem(item: Record<string, unknown>): {
    message: Message
    clientTurnId?: string
  } {
    const clientTurnId = typeof item.clientId === 'string' && item.clientId ? item.clientId : undefined
    const content = Array.isArray(item.content) ? item.content as Array<Record<string, unknown>> : []
    const textChunks: string[] = []
    const attachments: MessageAttachment[] = []
    for (const block of content) {
      if (block.type === 'text' && typeof block.text === 'string') {
        textChunks.push(block.text)
      } else if (block.type === 'localImage' && typeof block.path === 'string') {
        attachments.push({
          type: ATTACH_RESOURCE,
          uri: pathToFileURL(block.path).href,
          label: block.path.split(/[\\/]/).pop() || 'image',
          displayKind: 'image',
        })
      }
    }
    const text = textChunks.length > 0
      ? textChunks.join('\n')
      : typeof item.text === 'string'
        ? item.text
        : ''
    return {
      clientTurnId,
      message: {
        text,
        origin: { kind: MessageKind.User },
        ...(attachments.length > 0 ? { attachments } : {}),
      },
    }
  }

  private extractUserMessageFromTurn(turnObj: Record<string, unknown> | undefined): {
    message: Message
    clientTurnId?: string
    itemId?: string
  } | undefined {
    const items = Array.isArray(turnObj?.items) ? turnObj.items as Array<Record<string, unknown>> : []
    for (const item of items) {
      if (item && typeof item === 'object' && item.type === 'userMessage') {
        const extracted = this.extractUserMessageFromItem(item)
        const itemId = typeof item.id === 'string' && item.id ? item.id : undefined
        return { ...extracted, itemId }
      }
    }
    return undefined
  }

  private maybeUpdateGenericTitleFromMessage(session: ManagedCodexSession, text: string): void {
    if (session.chatState.turns.length === 0 && (session.chatState.title === 'New Codex chat' || session.chatState.title === 'Codex chat')) {
      const generatedTitle = firstLineTitle(text, session.chatState.title)
      if (generatedTitle !== session.chatState.title) {
        session.chatState = { ...session.chatState, title: generatedTitle }
        this.applySessionAction(session, { type: 'session/titleChanged', title: generatedTitle } as Parameters<typeof sessionReducer>[1])
        this.applySessionAction(session, {
          type: 'session/chatUpdated',
          chat: session.chatId,
          changes: { title: generatedTitle },
        } as Parameters<typeof sessionReducer>[1])
      }
    }
  }

  private ensureExternalTurnStarted(session: ManagedCodexSession, overrideMessage?: Message): void {
    const pending = session.pendingExternalTurn
    if (!pending) return
    if (session.activeHostTurnId !== pending.hostTurnId) {
      session.pendingExternalTurn = undefined
      return
    }
    session.pendingExternalTurn = undefined
    const message = overrideMessage ?? pending.message ?? {
      text: '',
      origin: { kind: MessageKind.User },
    }
    session.firstTurnSent = true
    this.maybeUpdateGenericTitleFromMessage(session, message.text)
    this.applyChatAction(session, {
      type: 'chat/turnStarted' as ChatAction['type'],
      turnId: pending.hostTurnId,
      startedAt: pending.startedAtIso,
      message,
    } as ChatAction)
    this.syncChatStatusToSession(session, STATUS_IN_PROGRESS, 'Thinking...')
  }

  private handleUserMessageItemNotification(session: ManagedCodexSession, item: Record<string, unknown>): void {
    const itemId = typeof item.id === 'string' && item.id ? item.id : undefined
    if (itemId) {
      if (session.seenUserMessageItemIds.has(itemId)) return
      session.seenUserMessageItemIds.add(itemId)
    }
    const { message } = this.extractUserMessageFromItem(item)
    if (!session.initialUserMessageHandled) {
      session.initialUserMessageHandled = true
      this.ensureExternalTurnStarted(session, message)
      return
    }
    this.ensureExternalTurnStarted(session)
    const trimmed = (message.text ?? '').trim()
    if (!trimmed || !session.activeHostTurnId) return
    const tcIdx = session.tcSentSteerTexts.findIndex((sent) => trimmed === sent || trimmed.endsWith(`\n\n${sent}`))
    if (tcIdx >= 0) {
      session.tcSentSteerTexts.splice(tcIdx, 1)
      return
    }
    this.applyChatAction(session, {
      type: 'chat/responsePart' as ChatAction['type'],
      turnId: session.activeHostTurnId,
      part: {
        kind: PART_SYSTEM_NOTIFICATION,
        content: `Steered from Codex CLI: ${trimmed}`,
      },
    } as ChatAction)
  }

  private handleServerNotification(notification: CodexNotificationMessage): void {
    const { method, params } = notification
    const rawThreadId = typeof params.threadId === 'string' ? params.threadId : ''
    if (rawThreadId) {
      const hydratingBuffer = this.hydratingThreadBuffers.get(rawThreadId)
      if (hydratingBuffer) {
        hydratingBuffer.push(notification)
        return
      }
    }
    const session = this.resolveSessionForThread(params.threadId)
    if (!session) return

    if (session.inFlightStartHostTurnId && method !== 'thread/name/updated' && method !== 'serverRequest/resolved') {
      session.bufferedTurnStartNotifications.push(notification)
      return
    }

    switch (method) {
      case 'turn/started': {
        const turnObj = params.turn && typeof params.turn === 'object' ? params.turn as Record<string, unknown> : undefined
        const codexTurnId = typeof turnObj?.id === 'string' ? turnObj.id : undefined
        if (codexTurnId) {
          const extracted = this.extractUserMessageFromTurn(turnObj)
          const ownerHostTurnId = session.hostTurnByCodexTurn.get(codexTurnId)
          if (ownerHostTurnId) {
            session.hostTurnByCodexTurn.set(codexTurnId, ownerHostTurnId)
            session.codexTurnByHostTurn.set(ownerHostTurnId, codexTurnId)
            void this.store.recordTurnMapping(session.sessionId, session.threadId, session.cwd, codexTurnId, ownerHostTurnId).catch(() => undefined)
            if (session.cancelledHostTurns.has(ownerHostTurnId) || session.activeHostTurnId !== ownerHostTurnId) {
              if (!session.cancellingHostTurns.has(ownerHostTurnId) && session.threadId && this.appClient && !this.appClient.isClosed) {
                void this.appClient.request('turn/interrupt', { threadId: session.threadId, turnId: codexTurnId }, 10_000).catch(() => undefined)
              }
              break
            }
            session.activeCodexTurnId = codexTurnId
            break
          }

          // External turn initiated by another client (e.g. Codex CLI over shared WebSocket app-server)!
          const persistedTurnMap = this.store.getBySessionId(session.sessionId)?.turnMap
          const externalHostTurnId = persistedTurnMap?.[codexTurnId] ?? extracted?.clientTurnId ?? codexTurnId
          if (session.chatState.turns.some((t) => t.id === externalHostTurnId) || session.activeHostTurnId === externalHostTurnId) {
            break
          }

          if (session.activeHostTurnId && session.activeHostTurnId !== externalHostTurnId) {
            // Finalize any lingering active turn before starting the new external turn.
            this.ensureExternalTurnStarted(session)
            const prevTurnId = session.activeHostTurnId
            const wasUnsentLocalTurn = !session.codexTurnByHostTurn.has(prevTurnId)
            const prevDuration = session.activeTurnStartedMs ? Math.max(0, Date.now() - session.activeTurnStartedMs) : 0
            session.pendingExternalTurn = undefined
            session.activeHostTurnId = undefined
            session.activeCodexTurnId = undefined
            session.activeTurnStartedMs = undefined
            this.cleanupTurnPendingInteractions(session, prevTurnId, new CodexRequestExternallyResolvedError())
            if (wasUnsentLocalTurn) {
              this.applyChatAction(session, {
                type: 'chat/error' as ChatAction['type'],
                turnId: prevTurnId,
                duration: prevDuration,
                part: {
                  kind: PART_ERROR,
                  error: {
                    errorType: 'CodexTurnStartConflict',
                    message: 'Another Codex client started a turn concurrently before this turn could be dispatched.',
                  },
                },
              } as ChatAction)
            } else {
              this.applyChatAction(session, {
                type: 'chat/turnComplete' as ChatAction['type'],
                turnId: prevTurnId,
                duration: prevDuration,
              } as ChatAction)
            }
          }

          const startedAtIso = isoFromSeconds(turnObj?.startedAt, new Date().toISOString())
          session.hostTurnByCodexTurn.set(codexTurnId, externalHostTurnId)
          session.codexTurnByHostTurn.set(externalHostTurnId, codexTurnId)
          void this.store.recordTurnMapping(session.sessionId, session.threadId, session.cwd, codexTurnId, externalHostTurnId).catch(() => undefined)

          session.activeHostTurnId = externalHostTurnId
          session.activeCodexTurnId = codexTurnId
          session.activeTurnStartedMs = Date.parse(startedAtIso) || Date.now()
          session.seenUserMessageItemIds.clear()
          session.tcSentSteerTexts.length = 0
          session.itemParts.clear()

          if (extracted && (extracted.message.text || extracted.message.attachments?.length)) {
            session.initialUserMessageHandled = true
            if (extracted.itemId) session.seenUserMessageItemIds.add(extracted.itemId)
            session.pendingExternalTurn = {
              hostTurnId: externalHostTurnId,
              codexTurnId,
              startedAtIso,
              message: extracted.message,
            }
            this.ensureExternalTurnStarted(session, extracted.message)
          } else {
            // Wait briefly for the immediately-following `item/started` (`type: 'userMessage'`) so
            // `chat/turnStarted` carries the exact user prompt text into AHP `chatReducer`.
            session.initialUserMessageHandled = false
            session.pendingExternalTurn = {
              hostTurnId: externalHostTurnId,
              codexTurnId,
              startedAtIso,
            }
            this.syncChatStatusToSession(session, STATUS_IN_PROGRESS, 'Thinking...')
          }
        }
        break
      }
      case 'item/started': {
        if (!this.isNotificationForActiveTurn(session, params.turnId)) break
        const item = params.item && typeof params.item === 'object' ? params.item as Record<string, unknown> : undefined
        if (!item || !session.activeHostTurnId) break
        if (item.type === 'userMessage') {
          this.handleUserMessageItemNotification(session, item)
          break
        }
        this.ensureExternalTurnStarted(session)
        this.handleItemStarted(session, session.activeHostTurnId, item)
        break
      }
      case 'item/agentMessage/delta':
      case 'item/plan/delta': {
        if (!this.isNotificationForActiveTurn(session, params.turnId)) break
        const itemId = typeof params.itemId === 'string' ? params.itemId : ''
        const delta = typeof params.delta === 'string' ? params.delta : ''
        if (!itemId || !delta || !session.activeHostTurnId) break
        this.ensureExternalTurnStarted(session)
        let tracked = session.itemParts.get(itemId)
        if (!tracked) {
          const isPlan = method === 'item/plan/delta'
          const initialContent = isPlan ? `### Plan\n\n${delta}` : delta
          tracked = { kind: isPlan ? 'plan' : 'markdown', partId: itemId }
          session.itemParts.set(itemId, tracked)
          this.applyChatAction(session, {
            type: 'chat/responsePart' as ChatAction['type'],
            turnId: session.activeHostTurnId,
            part: { kind: PART_MARKDOWN, id: itemId, content: initialContent },
          } as ChatAction)
        } else {
          this.applyChatAction(session, {
            type: 'chat/delta' as ChatAction['type'],
            turnId: session.activeHostTurnId,
            partId: tracked.partId,
            content: delta,
          } as ChatAction)
        }
        break
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        if (!this.isNotificationForActiveTurn(session, params.turnId)) break
        const itemId = typeof params.itemId === 'string' ? params.itemId : ''
        const delta = typeof params.delta === 'string' ? params.delta : ''
        if (!itemId || !delta || !session.activeHostTurnId) break
        this.ensureExternalTurnStarted(session)
        let tracked = session.itemParts.get(itemId)
        if (!tracked) {
          tracked = { kind: 'reasoning', partId: itemId }
          session.itemParts.set(itemId, tracked)
          this.applyChatAction(session, {
            type: 'chat/responsePart' as ChatAction['type'],
            turnId: session.activeHostTurnId,
            part: { kind: PART_REASONING, id: itemId, content: delta },
          } as ChatAction)
        } else {
          this.applyChatAction(session, {
            type: 'chat/reasoning' as ChatAction['type'],
            turnId: session.activeHostTurnId,
            partId: tracked.partId,
            content: delta,
          } as ChatAction)
        }
        break
      }
      case 'item/commandExecution/outputDelta': {
        if (!this.isNotificationForActiveTurn(session, params.turnId)) break
        const itemId = typeof params.itemId === 'string' ? params.itemId : ''
        const delta = typeof params.delta === 'string' ? params.delta : ''
        const tracked = session.itemParts.get(itemId)
        if (tracked?.terminalResource && delta) {
          this.ensureExternalTurnStarted(session)
          this.applyTerminalAction(session, tracked.terminalResource, {
            type: 'terminal/data' as TerminalAction['type'],
            data: delta,
          } as TerminalAction)
        }
        break
      }
      case 'item/autoApprovalReview/started': {
        if (!this.isNotificationForActiveTurn(session, params.turnId)) break
        const itemId = typeof params.targetItemId === 'string' ? params.targetItemId : typeof params.itemId === 'string' ? params.itemId : ''
        const tracked = itemId ? session.itemParts.get(itemId) : undefined
        if (itemId && session.activeHostTurnId && tracked?.kind === 'toolCall') {
          this.ensureExternalTurnStarted(session)
          this.applyChatAction(session, {
            type: 'chat/toolCallReady' as ChatAction['type'],
            turnId: session.activeHostTurnId,
            toolCallId: itemId,
            invocationMessage: 'Auto-reviewing safety...',
            riskAssessment: { kind: RISK_JUDGE, status: RISK_LOADING },
            confirmed: CONFIRM_NOT_NEEDED,
          } as ChatAction)
          if (tracked.terminalResource) {
            const termState = session.terminals.get(tracked.terminalResource)
            this.applyChatAction(session, {
              type: 'chat/toolCallContentChanged' as ChatAction['type'],
              turnId: session.activeHostTurnId,
              toolCallId: itemId,
              content: [{
                type: CONTENT_TERMINAL,
                resource: tracked.terminalResource,
                title: termState?.title ?? 'shell command',
              }],
            } as ChatAction)
          }
        }
        break
      }
      case 'item/completed': {
        if (!this.isNotificationForActiveTurn(session, params.turnId)) break
        const item = params.item && typeof params.item === 'object' ? params.item as Record<string, unknown> : undefined
        if (!item || !session.activeHostTurnId) break
        if (item.type === 'userMessage') {
          this.handleUserMessageItemNotification(session, item)
          break
        }
        this.ensureExternalTurnStarted(session)
        this.handleItemCompleted(session, session.activeHostTurnId, item)
        break
      }
      case 'thread/tokenUsage/updated': {
        const usageObj = params.tokenUsage && typeof params.tokenUsage === 'object' ? params.tokenUsage as Record<string, unknown> : undefined
        const last = usageObj?.last && typeof usageObj.last === 'object' ? usageObj.last as Record<string, unknown> : usageObj
        if (last && session.activeHostTurnId) {
          this.ensureExternalTurnStarted(session)
          const inputTokens = typeof last.inputTokens === 'number' ? last.inputTokens : undefined
          const outputTokens = typeof last.outputTokens === 'number' ? last.outputTokens : undefined
          const cacheReadTokens = typeof last.cachedInputTokens === 'number' ? last.cachedInputTokens : undefined
          this.applyChatAction(session, {
            type: 'chat/usage' as ChatAction['type'],
            turnId: session.activeHostTurnId,
            usage: {
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            },
          } as ChatAction)
        }
        break
      }
      case 'thread/name/updated': {
        const nextName = typeof params.threadName === 'string' ? params.threadName.trim() : typeof params.name === 'string' ? params.name.trim() : ''
        if (nextName) {
          session.chatState = { ...session.chatState, title: nextName }
          this.applySessionAction(session, { type: 'session/titleChanged', title: nextName } as Parameters<typeof sessionReducer>[1])
          this.applySessionAction(session, {
            type: 'session/chatUpdated',
            chat: session.chatId,
            changes: { title: nextName },
          } as Parameters<typeof sessionReducer>[1])
        }
        break
      }
      case 'thread/compacted': {
        if (session.activeHostTurnId) {
          this.ensureExternalTurnStarted(session)
          this.applyChatAction(session, {
            type: 'chat/responsePart' as ChatAction['type'],
            turnId: session.activeHostTurnId,
            part: { kind: PART_SYSTEM_NOTIFICATION, content: 'Conversation context compacted.' },
          } as ChatAction)
        }
        break
      }
      case 'serverRequest/resolved': {
        const reqId = params.requestId
        if (typeof reqId === 'number' || typeof reqId === 'string') {
          for (const [key, pending] of session.pendingApprovals) {
            if (pending.serverRequestId === reqId) {
              session.pendingApprovals.delete(key)
              this.applyChatAction(session, {
                type: 'chat/toolCallConfirmed' as ChatAction['type'],
                turnId: pending.turnId,
                toolCallId: pending.toolCallId,
                approved: true,
                confirmed: CONFIRM_NOT_NEEDED,
              } as ChatAction)
              if (pending.completeOnApprove) {
                this.applyChatAction(session, {
                  type: 'chat/toolCallComplete' as ChatAction['type'],
                  turnId: pending.turnId,
                  toolCallId: pending.toolCallId,
                  result: {
                    success: true,
                    pastTenseMessage: pending.pastTenseMessage ?? 'Approved',
                  },
                } as ChatAction)
              } else {
                const tracked = session.itemParts.get(pending.toolCallId)
                if (tracked?.terminalResource) {
                  const termState = session.terminals.get(tracked.terminalResource)
                  this.applyChatAction(session, {
                    type: 'chat/toolCallContentChanged' as ChatAction['type'],
                    turnId: pending.turnId,
                    toolCallId: pending.toolCallId,
                    content: [{
                      type: CONTENT_TERMINAL,
                      resource: tracked.terminalResource,
                      title: termState?.title ?? 'shell command',
                    }],
                  } as ChatAction)
                }
              }
              pending.reject(new CodexRequestExternallyResolvedError())
            }
          }
          for (const [key, pending] of session.pendingInputs) {
            if (pending.serverRequestId === reqId) {
              session.pendingInputs.delete(key)
              this.applyChatAction(session, {
                type: 'chat/inputCompleted' as ChatAction['type'],
                requestId: pending.requestId,
                response: INPUT_ACCEPT,
              } as ChatAction)
              pending.reject(new CodexRequestExternallyResolvedError())
            }
          }
          for (const [key, pending] of session.pendingDynamicTools) {
            if (pending.serverRequestId === reqId) {
              session.pendingDynamicTools.delete(key)
              this.applySessionAction(session, {
                type: 'session/inputNeededRemoved',
                id: pending.inputNeededId,
              } as Parameters<typeof sessionReducer>[1])
              pending.reject(new CodexRequestExternallyResolvedError())
            }
          }
          this.refreshSessionInputNeededStatus(session)
        }
        break
      }
      case 'turn/completed': {
        const turnObj = params.turn && typeof params.turn === 'object' ? params.turn as Record<string, unknown> : undefined
        this.handleTurnCompleted(session, turnObj)
        break
      }
      default:
        break
    }
  }

  private handleItemStarted(session: ManagedCodexSession, turnId: string, item: Record<string, unknown>): void {
    const itemType = typeof item.type === 'string' ? item.type : ''
    const itemId = typeof item.id === 'string' ? item.id : randomUUID()
    const existing = session.itemParts.get(itemId)
    if (existing) {
      if (itemType === 'commandExecution' && existing.kind === 'toolCall' && !existing.terminalResource) {
        const command = typeof item.command === 'string' ? item.command : 'shell command'
        const idSuffix = session.sessionId.slice('codex:/'.length)
        const termResource = `ahp-terminal:/codex/${idSuffix}/${sanitizeIdSegment(itemId)}`
        session.terminals.set(termResource, {
          title: command.slice(0, 120),
          content: [],
          lifecycle: { status: 'running' },
          claim: { kind: 'session', session: session.sessionId, chat: session.chatId },
        } as TerminalState)
        existing.terminalResource = termResource
        this.applyChatAction(session, {
          type: 'chat/toolCallContentChanged' as ChatAction['type'],
          turnId,
          toolCallId: itemId,
          content: [{
            type: CONTENT_TERMINAL,
            resource: termResource,
            title: command.slice(0, 120),
          }],
        } as ChatAction)
      }
      return
    }

    if (itemType === 'agentMessage') {
      session.itemParts.set(itemId, { kind: 'markdown', partId: itemId })
      this.applyChatAction(session, {
        type: 'chat/responsePart' as ChatAction['type'],
        turnId,
        part: { kind: PART_MARKDOWN, id: itemId, content: typeof item.text === 'string' ? item.text : '' },
      } as ChatAction)
      return
    }

    if (itemType === 'plan') {
      const initial = typeof item.text === 'string' && item.text ? `### Plan\n\n${item.text}` : '### Plan\n\n'
      session.itemParts.set(itemId, { kind: 'plan', partId: itemId })
      this.applyChatAction(session, {
        type: 'chat/responsePart' as ChatAction['type'],
        turnId,
        part: { kind: PART_MARKDOWN, id: itemId, content: initial },
      } as ChatAction)
      return
    }

    if (itemType === 'reasoning') {
      session.itemParts.set(itemId, { kind: 'reasoning', partId: itemId })
      this.applyChatAction(session, {
        type: 'chat/responsePart' as ChatAction['type'],
        turnId,
        part: { kind: PART_REASONING, id: itemId, content: '' },
      } as ChatAction)
      return
    }

    if (itemType === 'commandExecution') {
      const command = typeof item.command === 'string' ? item.command : 'shell command'
      const idSuffix = session.sessionId.slice('codex:/'.length)
      const termResource = `ahp-terminal:/codex/${idSuffix}/${sanitizeIdSegment(itemId)}`
      session.terminals.set(termResource, {
        title: command.slice(0, 120),
        content: [],
        lifecycle: { status: 'running' },
        claim: { kind: 'session', session: session.sessionId, chat: session.chatId },
      } as TerminalState)
      session.itemParts.set(itemId, { kind: 'toolCall', partId: itemId, terminalResource: termResource })
      this.applyChatAction(session, {
        type: 'chat/toolCallStart' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        toolName: 'commandExecution',
        displayName: 'Run command',
        intention: `\`${command}\``,
      } as ChatAction)
      this.applyChatAction(session, {
        type: 'chat/toolCallReady' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        invocationMessage: `\`${command}\``,
        toolInput: command,
        confirmed: CONFIRM_NOT_NEEDED,
      } as ChatAction)
      this.applyChatAction(session, {
        type: 'chat/toolCallContentChanged' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        content: [{
          type: CONTENT_TERMINAL,
          resource: termResource,
          title: command.slice(0, 120),
        }],
      } as ChatAction)
      this.syncChatStatusToSession(session, STATUS_IN_PROGRESS, `Running: ${command.slice(0, 80)}`)
      return
    }

    if (itemType === 'fileChange') {
      const changes = Array.isArray(item.changes) ? item.changes as Array<Record<string, unknown>> : []
      const pathsLabel = changes.map((c) => typeof c.path === 'string' ? c.path.split(/[\\/]/).pop() : '').filter(Boolean).slice(0, 3).join(', ')
      session.itemParts.set(itemId, { kind: 'toolCall', partId: itemId })
      this.applyChatAction(session, {
        type: 'chat/toolCallStart' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        toolName: 'fileChange',
        displayName: 'Edit files',
        intention: pathsLabel ? `Edit ${pathsLabel}` : 'Apply file changes',
      } as ChatAction)
      this.applyChatAction(session, {
        type: 'chat/toolCallReady' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        invocationMessage: pathsLabel ? `Editing ${pathsLabel}` : 'Applying file changes...',
        confirmed: CONFIRM_NOT_NEEDED,
      } as ChatAction)
      return
    }

    if (itemType === 'mcpToolCall' || itemType === 'webSearch' || itemType === 'collabAgentToolCall' || itemType === 'imageView') {
      const displayName = itemType === 'mcpToolCall'
        ? `${typeof item.server === 'string' ? item.server : 'mcp'}: ${typeof item.tool === 'string' ? item.tool : 'tool'}`
        : itemType === 'webSearch'
          ? 'Web search'
          : itemType === 'collabAgentToolCall'
            ? `Subagent (${typeof item.tool === 'string' ? item.tool : 'agent'})`
            : 'View image'
      session.itemParts.set(itemId, { kind: 'toolCall', partId: itemId })
      this.applyChatAction(session, {
        type: 'chat/toolCallStart' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        toolName: itemType,
        displayName,
      } as ChatAction)
      this.applyChatAction(session, {
        type: 'chat/toolCallReady' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        invocationMessage: displayName,
        confirmed: CONFIRM_NOT_NEEDED,
      } as ChatAction)
    }
  }

  private handleItemCompleted(session: ManagedCodexSession, turnId: string, item: Record<string, unknown>): void {
    const itemType = typeof item.type === 'string' ? item.type : ''
    const itemId = typeof item.id === 'string' ? item.id : ''
    if (!itemId || itemType === 'userMessage') return

    const tracked = session.itemParts.get(itemId)
    if (itemType === 'agentMessage') {
      const fullText = typeof item.text === 'string' ? item.text : ''
      if (!tracked && fullText) {
        session.itemParts.set(itemId, { kind: 'markdown', partId: itemId })
        this.applyChatAction(session, {
          type: 'chat/responsePart' as ChatAction['type'],
          turnId,
          part: { kind: PART_MARKDOWN, id: itemId, content: fullText },
        } as ChatAction)
      }
      return
    }

    if (itemType === 'plan') {
      const fullText = typeof item.text === 'string' ? item.text : ''
      if (!tracked && fullText) {
        session.itemParts.set(itemId, { kind: 'plan', partId: itemId })
        this.applyChatAction(session, {
          type: 'chat/responsePart' as ChatAction['type'],
          turnId,
          part: { kind: PART_MARKDOWN, id: itemId, content: `### Plan\n\n${fullText}` },
        } as ChatAction)
      }
      return
    }

    if (itemType === 'reasoning') {
      if (!tracked) {
        const summary = Array.isArray(item.summary) ? item.summary.filter((s): s is string => typeof s === 'string') : []
        const content = Array.isArray(item.content) ? item.content.filter((s): s is string => typeof s === 'string') : []
        const combined = [...summary, ...content].join('\n').trim()
        if (combined) {
          session.itemParts.set(itemId, { kind: 'reasoning', partId: itemId })
          this.applyChatAction(session, {
            type: 'chat/responsePart' as ChatAction['type'],
            turnId,
            part: { kind: PART_REASONING, id: itemId, content: combined },
          } as ChatAction)
        }
      }
      return
    }

    // Dynamic tool calls owned by an attached TC client are completed via chat/toolCallComplete;
    // however, externally executed or externally resolved dynamic tools must still complete here.
    if (itemType === 'dynamicToolCall') {
      if (session.pendingDynamicTools.has(itemId)) return
      const existingPart = session.chatState.activeTurn?.responseParts.find(
        (part) => part.kind === PART_TOOL_CALL && part.toolCall.toolCallId === itemId,
      )
      if (
        existingPart?.kind === PART_TOOL_CALL
        && (existingPart.toolCall.status === TOOL_COMPLETED || existingPart.toolCall.status === TOOL_CANCELLED)
      ) {
        return
      }
    }

    const idSuffix = session.sessionId.slice('codex:/'.length)
    const completedTool = this.convertCompletedItemToToolCall(session.sessionId, session.chatId, idSuffix, item, session.terminals)
    if (!completedTool) return

    if (!tracked) {
      session.itemParts.set(itemId, { kind: 'toolCall', partId: itemId })
      this.applyChatAction(session, {
        type: 'chat/toolCallStart' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        toolName: completedTool.toolName,
        displayName: completedTool.displayName,
      } as ChatAction)
      this.applyChatAction(session, {
        type: 'chat/toolCallReady' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        invocationMessage: completedTool.invocationMessage ?? completedTool.displayName,
        confirmed: CONFIRM_NOT_NEEDED,
      } as ChatAction)
    } else if (tracked.terminalResource && itemType === 'commandExecution') {
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : 0
      this.applyTerminalAction(session, tracked.terminalResource, {
        type: 'terminal/exited' as TerminalAction['type'],
        exitCode,
      } as TerminalAction)
    }

    if (completedTool.status === TOOL_COMPLETED) {
      this.applyChatAction(session, {
        type: 'chat/toolCallComplete' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        result: {
          success: completedTool.success,
          pastTenseMessage: completedTool.pastTenseMessage,
          ...(completedTool.content ? { content: completedTool.content } : {}),
          ...(completedTool.error ? { error: completedTool.error } : {}),
        },
      } as ChatAction)
      return
    }

    if (completedTool.status === TOOL_CANCELLED) {
      const existingPart = session.chatState.activeTurn?.responseParts.find(
        (part) => part.kind === PART_TOOL_CALL && part.toolCall.toolCallId === itemId,
      )
      if (existingPart?.kind === PART_TOOL_CALL && existingPart.toolCall.status === TOOL_CANCELLED) {
        return
      }
      this.applyChatAction(session, {
        type: 'chat/toolCallComplete' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        result: {
          success: false,
          pastTenseMessage: `Declined ${completedTool.displayName.toLowerCase()}`,
          error: { message: 'Declined in Codex session.' },
        },
      } as ChatAction)
    }
  }

  private handleTurnCompleted(session: ManagedCodexSession, turnObj: Record<string, unknown> | undefined): void {
    const codexTurnId = typeof turnObj?.id === 'string' ? turnObj.id : undefined
    if (!this.isNotificationForActiveTurn(session, codexTurnId)) return
    const turnId = session.activeHostTurnId
    if (!turnId) return
    const extracted = session.pendingExternalTurn ? this.extractUserMessageFromTurn(turnObj) : undefined
    this.ensureExternalTurnStarted(session, extracted?.message)
    const duration = typeof turnObj?.durationMs === 'number'
      ? turnObj.durationMs
      : session.activeTurnStartedMs
        ? Math.max(0, Date.now() - session.activeTurnStartedMs)
        : 0

    session.pendingExternalTurn = undefined
    session.activeHostTurnId = undefined
    session.activeCodexTurnId = undefined
    session.activeTurnStartedMs = undefined
    this.cleanupTurnPendingInteractions(session, turnId, new CodexRequestExternallyResolvedError())
    void this.cleanupSessionTempAttachments(session)

    const status = typeof turnObj?.status === 'string' ? turnObj.status : 'completed'
    if (status === 'failed') {
      const errObj = turnObj?.error && typeof turnObj.error === 'object' ? turnObj.error as Record<string, unknown> : undefined
      const errMsg = typeof errObj?.message === 'string' ? errObj.message : 'Codex turn failed.'
      this.applyChatAction(session, {
        type: 'chat/error' as ChatAction['type'],
        turnId,
        duration,
        part: {
          kind: PART_ERROR,
          error: { errorType: 'CodexTurnError', message: errMsg },
        },
      } as ChatAction)
      this.syncChatStatusToSession(session, STATUS_ERROR)
    } else if (status === 'interrupted') {
      this.applyChatAction(session, {
        type: 'chat/turnCancelled' as ChatAction['type'],
        turnId,
        duration,
      } as ChatAction)
      this.syncChatStatusToSession(session, STATUS_IDLE)
    } else {
      this.applyChatAction(session, {
        type: 'chat/turnComplete' as ChatAction['type'],
        turnId,
        duration,
      } as ChatAction)
      this.syncChatStatusToSession(session, STATUS_IDLE)
    }

    // Drain next queued message if any!
    const nextQueued = session.chatState.queuedMessages?.[0]
    if (nextQueued && status === 'completed') {
      this.applyChatAction(session, {
        type: 'chat/pendingMessageRemoved' as ChatAction['type'],
        kind: PENDING_QUEUED,
        id: nextQueued.id,
      } as ChatAction)
      void this.startCodexTurn(session, {
        type: 'chat/turnStarted',
        turnId: nextQueued.id,
        startedAt: new Date().toISOString(),
        message: nextQueued.message,
        queuedMessageId: nextQueued.id,
      })
    }
  }

  private async handleServerRequest(request: CodexServerRequestMessage): Promise<unknown> {
    const { method, params } = request
    const threadId = typeof params.threadId === 'string' ? params.threadId : typeof params.conversationId === 'string' ? params.conversationId : ''
    if (threadId) {
      const candidateSessionId = this.sessionIdByThreadId.get(threadId)
        ?? this.store.getByThreadId(threadId)?.sessionId
        ?? `codex:/${threadId}`
      const pendingLoad = this.loadingSessions.get(candidateSessionId)
      if (pendingLoad) await pendingLoad.catch(() => undefined)
      const pendingReattach = this.reattachingSessions.get(candidateSessionId)
      if (pendingReattach) await pendingReattach.catch(() => undefined)
    }
    const session = this.resolveSessionForThread(threadId)
    const isSharedTransport = this.appClient?.target.kind !== 'stdio'
    if (!session || !session.activeHostTurnId) {
      if (isSharedTransport) {
        // Never send a JSON-RPC error or auto-decline for an unopened/inactive CLI thread on a shared app-server!
        throw new CodexRequestExternallyResolvedError()
      }
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        return { decision: 'decline' }
      }
      if (method === 'item/permissions/requestApproval') {
        return { permissions: {}, scope: 'turn' }
      }
      throw new Error(`No active Codex session for server request: ${method}`)
    }
    const reqTurnId = typeof params.turnId === 'string' ? params.turnId : undefined
    if (!this.isNotificationForActiveTurn(session, reqTurnId)) {
      if (isSharedTransport) {
        throw new CodexRequestExternallyResolvedError()
      }
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        return { decision: 'decline' }
      }
      if (method === 'item/permissions/requestApproval') {
        return { permissions: {}, scope: 'turn' }
      }
      throw new Error(`Stale Codex server request for inactive turn: ${method}`)
    }
    this.ensureExternalTurnStarted(session)
    const turnId = session.activeHostTurnId

    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      const itemId = typeof params.itemId === 'string' ? params.itemId : typeof params.callId === 'string' ? params.callId : randomUUID()
      const approvalKey = typeof params.approvalId === 'string' && params.approvalId ? `${itemId}:${params.approvalId}` : itemId
      const command = typeof params.command === 'string'
        ? params.command
        : Array.isArray(params.command)
          ? params.command.join(' ')
          : 'shell command'
      const cwd = typeof params.cwd === 'string' ? params.cwd : undefined
      const reason = typeof params.reason === 'string' && params.reason ? params.reason : 'Approve shell command'

      if (!session.itemParts.has(approvalKey)) {
        session.itemParts.set(approvalKey, { kind: 'toolCall', partId: approvalKey })
        this.applyChatAction(session, {
          type: 'chat/toolCallStart' as ChatAction['type'],
          turnId,
          toolCallId: approvalKey,
          toolName: 'commandExecution',
          displayName: 'Run command',
          intention: `\`${command}\``,
        } as ChatAction)
      }

      const options: ConfirmationOption[] = [
        { id: 'accept', label: 'Approve', kind: OPTION_APPROVE, group: 1 },
        { id: 'acceptForSession', label: 'Approve for session', kind: OPTION_APPROVE, group: 1 },
        { id: 'decline', label: 'Deny', kind: OPTION_DENY, group: 2 },
      ]

      this.applyChatAction(session, {
        type: 'chat/toolCallReady' as ChatAction['type'],
        turnId,
        toolCallId: approvalKey,
        confirmationTitle: reason,
        invocationMessage: cwd ? `\`${command}\`\n\nWorking directory: \`${cwd}\`` : `\`${command}\``,
        toolInput: command,
        options,
      } as ChatAction)
      this.syncChatStatusToSession(session, STATUS_INPUT_NEEDED, 'Awaiting command approval')

      const isSubApproval = approvalKey !== itemId
      const decision = await new Promise<{ approved: boolean; selectedOptionId?: string }>((resolve, reject) => {
        session.pendingApprovals.set(approvalKey, {
          kind: 'command',
          serverRequestId: request.id,
          turnId,
          toolCallId: approvalKey,
          resultConfirmation: false,
          completeOnApprove: isSubApproval,
          pastTenseMessage: `Approved \`${command}\``,
          resolve,
          reject,
        })
      })

      if (decision.approved) {
        if (isSubApproval) {
          this.applyChatAction(session, {
            type: 'chat/toolCallComplete' as ChatAction['type'],
            turnId,
            toolCallId: approvalKey,
            result: {
              success: true,
              pastTenseMessage: `Approved \`${command}\``,
            },
          } as ChatAction)
        } else {
          const tracked = session.itemParts.get(itemId)
          if (tracked?.terminalResource) {
            const termState = session.terminals.get(tracked.terminalResource)
            this.applyChatAction(session, {
              type: 'chat/toolCallContentChanged' as ChatAction['type'],
              turnId,
              toolCallId: itemId,
              content: [{
                type: CONTENT_TERMINAL,
                resource: tracked.terminalResource,
                title: termState?.title ?? command.slice(0, 120),
              }],
            } as ChatAction)
          }
        }
      }

      if (decision.approved && decision.selectedOptionId === 'acceptForSession') {
        return { decision: 'acceptForSession' }
      }
      return { decision: decision.approved ? 'accept' : 'decline' }
    }

    if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      const itemId = typeof params.itemId === 'string' ? params.itemId : typeof params.callId === 'string' ? params.callId : randomUUID()
      const reason = typeof params.reason === 'string' && params.reason ? params.reason : 'Approve file changes'
      const grantRoot = typeof params.grantRoot === 'string' && params.grantRoot ? params.grantRoot : undefined

      if (!session.itemParts.has(itemId)) {
        session.itemParts.set(itemId, { kind: 'toolCall', partId: itemId })
        this.applyChatAction(session, {
          type: 'chat/toolCallStart' as ChatAction['type'],
          turnId,
          toolCallId: itemId,
          toolName: 'fileChange',
          displayName: 'Edit files',
        } as ChatAction)
      }

      const options: ConfirmationOption[] = [
        { id: 'accept', label: 'Approve edits', kind: OPTION_APPROVE, group: 1 },
        { id: 'acceptForSession', label: 'Approve for session', kind: OPTION_APPROVE, group: 1 },
        { id: 'decline', label: 'Deny', kind: OPTION_DENY, group: 2 },
      ]

      this.applyChatAction(session, {
        type: 'chat/toolCallReady' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        confirmationTitle: reason,
        invocationMessage: grantRoot ? `Allow writing files under \`${grantRoot}\`` : 'Allow Codex to apply these file edits.',
        options,
      } as ChatAction)
      this.syncChatStatusToSession(session, STATUS_INPUT_NEEDED, 'Awaiting file edit approval')

      const decision = await new Promise<{ approved: boolean; selectedOptionId?: string }>((resolve, reject) => {
        session.pendingApprovals.set(itemId, {
          kind: 'fileChange',
          serverRequestId: request.id,
          turnId,
          toolCallId: itemId,
          resultConfirmation: false,
          resolve,
          reject,
        })
      })

      if (decision.approved && decision.selectedOptionId === 'acceptForSession') {
        return { decision: 'acceptForSession' }
      }
      return { decision: decision.approved ? 'accept' : 'decline' }
    }

    if (method === 'item/permissions/requestApproval') {
      const itemId = typeof params.itemId === 'string' ? params.itemId : randomUUID()
      const reason = typeof params.reason === 'string' && params.reason ? params.reason : 'Grant elevated permissions'
      const requestedPermissions = params.permissions && typeof params.permissions === 'object' && !Array.isArray(params.permissions)
        ? params.permissions as Record<string, unknown>
        : {}

      if (!session.itemParts.has(itemId)) {
        session.itemParts.set(itemId, { kind: 'toolCall', partId: itemId })
        this.applyChatAction(session, {
          type: 'chat/toolCallStart' as ChatAction['type'],
          turnId,
          toolCallId: itemId,
          toolName: 'permissions',
          displayName: 'Permission request',
        } as ChatAction)
      }

      const options: ConfirmationOption[] = [
        { id: 'turn', label: 'Allow for this turn', kind: OPTION_APPROVE, group: 1 },
        { id: 'session', label: 'Allow for session', kind: OPTION_APPROVE, group: 1 },
        { id: 'deny', label: 'Deny', kind: OPTION_DENY, group: 2 },
      ]

      this.applyChatAction(session, {
        type: 'chat/toolCallReady' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        confirmationTitle: reason,
        invocationMessage: `Requested permissions: \`${JSON.stringify(requestedPermissions)}\``,
        options,
      } as ChatAction)
      this.syncChatStatusToSession(session, STATUS_INPUT_NEEDED, 'Awaiting permission approval')

      const decision = await new Promise<{ approved: boolean; selectedOptionId?: string }>((resolve, reject) => {
        session.pendingApprovals.set(itemId, {
          kind: 'permissions',
          serverRequestId: request.id,
          turnId,
          toolCallId: itemId,
          resultConfirmation: false,
          completeOnApprove: true,
          pastTenseMessage: 'Granted requested permissions',
          requestedPermissions,
          resolve,
          reject,
        })
      })

      if (!decision.approved || decision.selectedOptionId === 'deny') {
        return { permissions: {}, scope: 'turn' }
      }
      this.applyChatAction(session, {
        type: 'chat/toolCallComplete' as ChatAction['type'],
        turnId,
        toolCallId: itemId,
        result: {
          success: true,
          pastTenseMessage: 'Granted requested permissions',
        },
      } as ChatAction)
      return {
        permissions: requestedPermissions,
        scope: decision.selectedOptionId === 'session' ? 'session' : 'turn',
      }
    }

    if (method === 'item/tool/requestUserInput') {
      const requestId = typeof params.itemId === 'string' && params.itemId ? params.itemId : randomUUID()
      const rawQuestions = Array.isArray(params.questions) ? params.questions as Array<Record<string, unknown>> : []
      const secretQuestionIds = new Set<string>()
      const questions: ChatInputQuestion[] = rawQuestions.map((q, index) => {
        const id = typeof q.id === 'string' && q.id ? q.id : `q_${index}`
        const title = typeof q.header === 'string' && q.header ? q.header : undefined
        const message = typeof q.question === 'string' && q.question ? q.question : 'Provide input'
        const isSecret = q.isSecret === true
        if (isSecret) secretQuestionIds.add(id)
        const rawOptions = Array.isArray(q.options) ? q.options as Array<Record<string, unknown>> : []
        if (rawOptions.length > 0) {
          return {
            id,
            ...(title ? { title } : {}),
            message,
            required: true,
            kind: QUESTION_SINGLE_SELECT,
            allowFreeformInput: q.isOther === true,
            options: rawOptions.map((opt, optIdx) => ({
              id: typeof opt.label === 'string' && opt.label ? opt.label : `option_${optIdx}`,
              label: typeof opt.label === 'string' && opt.label ? opt.label : `Option ${optIdx + 1}`,
              ...(typeof opt.description === 'string' && opt.description ? { description: opt.description } : {}),
            })),
          }
        }
        return {
          id,
          ...(title ? { title } : {}),
          message,
          required: true,
          kind: QUESTION_TEXT,
          ...(isSecret ? { format: 'password' } : {}),
        }
      })

      const chatRequest: ChatInputRequest = {
        id: requestId,
        message: 'Codex needs your input to continue:',
        questions,
      }

      this.applyChatAction(session, {
        type: 'chat/inputRequested' as ChatAction['type'],
        request: chatRequest,
      } as ChatAction)
      this.syncChatStatusToSession(session, STATUS_INPUT_NEEDED, 'Waiting for user input')

      const completed = await new Promise<{ response: ChatInputResponseKind; answers?: Record<string, ChatInputAnswer> }>((resolve, reject) => {
        session.pendingInputs.set(requestId, {
          kind: 'userInput',
          serverRequestId: request.id,
          turnId,
          requestId,
          questions,
          secretQuestionIds,
          resolve,
          reject,
        })
      })

      const formattedAnswers: Record<string, { answers: string[] }> = {}
      if (completed.response === INPUT_ACCEPT && completed.answers) {
        for (const q of questions) {
          const ans = completed.answers[q.id]
          if (!ans || ans.state === 'skipped') {
            formattedAnswers[q.id] = { answers: [] }
            continue
          }
          const val = ans.value
          if (val.kind === 'text') formattedAnswers[q.id] = { answers: [val.value] }
          else if (val.kind === 'number' || val.kind === 'boolean') formattedAnswers[q.id] = { answers: [String(val.value)] }
          else if (val.kind === 'selected') {
            formattedAnswers[q.id] = { answers: val.freeformValues?.length ? val.freeformValues : [val.value] }
          } else if (val.kind === 'selected-many') {
            formattedAnswers[q.id] = { answers: [...val.value, ...(val.freeformValues ?? [])] }
          }
        }
      }
      return { answers: formattedAnswers }
    }

    if (method === 'mcpServer/elicitation/request') {
      const requestId = `elicit-${randomUUID()}`
      const messageText = typeof params.message === 'string' ? params.message : 'MCP server requested input'
      const url = typeof params.url === 'string' ? params.url : undefined
      const schemaObj = params.requestedSchema && typeof params.requestedSchema === 'object' && !Array.isArray(params.requestedSchema)
        ? params.requestedSchema as Record<string, unknown>
        : undefined
      const propsObj = schemaObj?.properties && typeof schemaObj.properties === 'object' && !Array.isArray(schemaObj.properties)
        ? schemaObj.properties as Record<string, Record<string, unknown>>
        : {}
      const requiredKeys = new Set(Array.isArray(schemaObj?.required) ? schemaObj.required.filter((k): k is string => typeof k === 'string') : [])
      const secretQuestionIds = new Set<string>()
      const questions: ChatInputQuestion[] = Object.entries(propsObj).map(([key, prop]) => {
        const title = typeof prop.title === 'string' ? prop.title : key
        const desc = typeof prop.description === 'string' ? prop.description : title
        const isSecret = prop.format === 'password' || prop.writeOnly === true
        if (isSecret) secretQuestionIds.add(key)
        if (prop.type === 'boolean') {
          return { id: key, title, message: desc, required: requiredKeys.has(key), kind: QUESTION_BOOLEAN }
        }
        if (prop.type === 'number' || prop.type === 'integer') {
          return { id: key, title, message: desc, required: requiredKeys.has(key), kind: QUESTION_NUMBER }
        }
        if (Array.isArray(prop.enum) && prop.enum.length > 0) {
          return {
            id: key,
            title,
            message: desc,
            required: requiredKeys.has(key),
            kind: QUESTION_SINGLE_SELECT,
            options: prop.enum.map((v) => ({ id: String(v), label: String(v) })),
          }
        }
        return {
          id: key,
          title,
          message: desc,
          required: requiredKeys.has(key),
          kind: QUESTION_TEXT,
          ...(isSecret ? { format: 'password' } : {}),
        }
      })

      this.applyChatAction(session, {
        type: 'chat/inputRequested' as ChatAction['type'],
        request: {
          id: requestId,
          message: messageText,
          ...(url ? { url } : {}),
          ...(questions.length > 0 ? { questions } : {}),
        },
      } as ChatAction)
      this.syncChatStatusToSession(session, STATUS_INPUT_NEEDED, 'Waiting for MCP input')

      const completed = await new Promise<{ response: ChatInputResponseKind; answers?: Record<string, ChatInputAnswer> }>((resolve, reject) => {
        session.pendingInputs.set(requestId, {
          kind: 'elicitation',
          serverRequestId: request.id,
          turnId,
          requestId,
          questions,
          secretQuestionIds,
          resolve,
          reject,
        })
      })

      if (completed.response !== INPUT_ACCEPT) {
        return { action: completed.response === INPUT_DECLINE ? 'decline' : 'cancel', content: null }
      }
      const content: Record<string, unknown> = {}
      for (const [key, ans] of Object.entries(completed.answers ?? {})) {
        if (ans.state === 'skipped') continue
        content[key] = ans.value.value
      }
      return { action: 'accept', content }
    }

    if (method === 'item/tool/call') {
      const toolName = typeof params.tool === 'string' ? params.tool : ''
      const callId = typeof params.callId === 'string' && params.callId ? params.callId : randomUUID()
      const ownerClient = session.sessionState.activeClients.find((c) => c.tools?.some((t: ToolDefinition) => t.name === toolName))
      if (!ownerClient) {
        if (isSharedTransport) {
          throw new CodexRequestExternallyResolvedError()
        }
        return {
          contentItems: [{ type: 'inputText', text: `Client tool '${toolName}' is not currently connected.` }],
          success: false,
        }
      }
      const serializedInput = params.arguments === undefined ? undefined : JSON.stringify(params.arguments)
      const contributor = { kind: CONTRIBUTOR_CLIENT, clientId: ownerClient.clientId }
      session.itemParts.set(callId, { kind: 'toolCall', partId: callId })

      this.applyChatAction(session, {
        type: 'chat/toolCallStart' as ChatAction['type'],
        turnId,
        toolCallId: callId,
        toolName,
        displayName: toolName,
        contributor,
      } as ChatAction)
      this.applyChatAction(session, {
        type: 'chat/toolCallReady' as ChatAction['type'],
        turnId,
        toolCallId: callId,
        contributor,
        invocationMessage: toolName,
        ...(serializedInput !== undefined ? { toolInput: serializedInput } : {}),
        confirmed: CONFIRM_NOT_NEEDED,
      } as ChatAction)

      const inputNeededId = `client-tool:${callId}`
      this.applySessionAction(session, {
        type: 'session/inputNeededSet',
        request: {
          kind: 'toolClientExecution',
          id: inputNeededId,
          chat: session.chatId,
          turnId,
          clientId: ownerClient.clientId,
          toolCall: {
            status: 'running',
            toolCallId: callId,
            toolName,
            contributor: { kind: 'client', clientId: ownerClient.clientId },
            toolInput: serializedInput,
          },
        },
      } as unknown as Parameters<typeof sessionReducer>[1])

      const toolResult = await new Promise<{ success: boolean; text: string }>((resolve, reject) => {
        session.pendingDynamicTools.set(callId, {
          serverRequestId: request.id,
          turnId,
          toolCallId: callId,
          inputNeededId,
          resolve,
          reject,
        })
      })

      return {
        contentItems: [{ type: 'inputText', text: toolResult.text }],
        success: toolResult.success,
      }
    }

    if (isSharedTransport) {
      throw new CodexRequestExternallyResolvedError()
    }
    throw new Error(`Unsupported Codex server request: ${method}`)
  }
}
