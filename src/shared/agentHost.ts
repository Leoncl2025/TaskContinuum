import type {
  ChatInputAnswer,
  ChatState,
  ModelSelection,
  SessionConfigState,
  SessionInputRequest,
  SessionModelInfo,
  TerminalState,
} from '@microsoft/agent-host-protocol'
import type { ChatImageAttachment } from './chatAttachments'
import type { ChatConfigScalar } from './agentHostChatConfig'
import type { SessionOwner } from './sessionBindings'
import type { AgentHostCreateRequest, AgentHostCreation, AgentHostCreationHost, AgentHostCreationLocation, AgentHostWorker } from './agentHostCreation'
import type { LocalAgentHostCreateRequest, LocalAgentHostCreation } from './localAgentHostCreation'

// VS Code shipped the pre-1.0 wire version 0.10.0 without a matching npm release.
export const agentHostProtocolVersions = ['1.1.0', '1.0.0', '0.10.0', '0.9.0'] as const
export type AgentHostProtocolVersion = typeof agentHostProtocolVersions[number]
export const agentHostProtocolDescription = `AHP ${agentHostProtocolVersions.join(' / ')}`

export type AgentHostPendingMessageKind = 'steering' | 'queued'

export interface AgentHostPendingMessageUpdate {
  expectedKind: AgentHostPendingMessageKind
  nextKind?: AgentHostPendingMessageKind
  text?: string
  expectedTurnId?: string
}

export type AgentHostToolConfirmation =
  | {
    stage: 'parameter'
    turnId: string
    toolCallId: string
    approved: true
    selectedOptionId?: string
    editedToolInput?: string
  }
  | {
    stage: 'parameter'
    turnId: string
    toolCallId: string
    approved: false
    reason?: 'denied' | 'skipped'
    selectedOptionId?: string
    reasonMessage?: string
  }
  | {
    stage: 'result'
    turnId: string
    toolCallId: string
    approved: boolean
  }

export interface AgentHostInputCompletion {
  requestId: string
  response: 'accept' | 'decline' | 'cancel'
  answers?: Record<string, ChatInputAnswer>
}

export interface AgentHostTarget {
  sessionId: string
  chatId: string
  owner: SessionOwner
}

export interface AgentHostSession extends AgentHostTarget {
  title: string
  provider: string
  updatedAt: string
  createdAt?: string
  canSend: boolean
}

export interface AgentHostHistoryTransfer {
  receivedBytes: number
  totalBytes: number
  resumed?: boolean
  kind?: 'recent' | 'earlier'
}

export interface AgentHostHistory {
  hasMore: boolean
  loadedTurns: number
  totalTurns?: number
  loading: boolean
  error?: string
}

export interface AgentHostHistoryTransferEvent {
  root: string
  target: AgentHostTarget
  progress?: AgentHostHistoryTransfer
}

export const MAX_SESSION_TITLE_LENGTH = 200

export interface AgentHostView {
  target: AgentHostTarget
  state: 'connecting' | 'connected' | 'offline'
  protocolVersion?: AgentHostProtocolVersion
  sessionTitle?: string
  sessionConfig?: SessionConfigState
  inputNeeded?: SessionInputRequest[]
  chat?: ChatState
  historyTransfer?: AgentHostHistoryTransfer
  history?: AgentHostHistory
  terminals: Record<string, TerminalState>
  terminalStatus?: Record<string, { state: 'loading' | 'error'; error?: string }>
  canSend: boolean
  canSteer?: boolean
  canQueue?: boolean
  supportsInteractiveActions?: boolean
  readOnly: boolean
  error?: string
  pendingTurn?: { id: string; state: 'pending' | 'uncertain' }
}

export type AgentHostSessionScope = 'local' | 'all'

export interface AgentHostBridge {
  list(scope?: AgentHostSessionScope): Promise<{ sessions: AgentHostSession[]; warnings: string[] }>
  localCreationHosts(): Promise<AgentHostCreationHost[]>
  localCreations(): Promise<LocalAgentHostCreation[]>
  createLocal(request: LocalAgentHostCreateRequest): Promise<LocalAgentHostCreation>
  localCreationStatus(operationId: string): Promise<LocalAgentHostCreation>
  creationWorkers(taskId: string, location?: AgentHostCreationLocation): Promise<AgentHostWorker[]>
  creations(taskId: string): Promise<AgentHostCreation[]>
  create(request: AgentHostCreateRequest): Promise<AgentHostCreation>
  creationStatus(operationId: string): Promise<AgentHostCreation>
  bindCreation(operationId: string): Promise<AgentHostCreation>
  abandonCreation(operationId: string): Promise<AgentHostCreation>
  models(target: AgentHostTarget): Promise<Pick<SessionModelInfo, 'id' | 'name' | 'provider' | 'configSchema'>[]>
  watch(target: AgentHostTarget): Promise<string>
  unwatch(id: string): Promise<void>
  loadHistory(watchId: string): Promise<void>
  terminal(watchId: string, resource: string, leaseId: string, retry?: boolean): Promise<void>
  releaseTerminal(watchId: string, resource: string, leaseId: string): Promise<void>
  send(target: AgentHostTarget, id: string, text: string, images?: ChatImageAttachment[], model?: ModelSelection): Promise<void>
  setPendingMessage?(target: AgentHostTarget, id: string, kind: AgentHostPendingMessageKind, text: string, images?: ChatImageAttachment[], model?: ModelSelection, expectedTurnId?: string): Promise<void>
  updatePendingMessage?(target: AgentHostTarget, id: string, update: AgentHostPendingMessageUpdate): Promise<void>
  removePendingMessage?(target: AgentHostTarget, id: string, kind: AgentHostPendingMessageKind): Promise<void>
  confirmToolCall?(target: AgentHostTarget, request: AgentHostToolConfirmation): Promise<void>
  completeInput?(target: AgentHostTarget, request: AgentHostInputCompletion): Promise<void>
  setChatConfig?(target: AgentHostTarget, config: Record<string, ChatConfigScalar>): Promise<void>
  resolveDelivery(target: AgentHostTarget, turnId: string, action: 'check' | 'abandon', acknowledged?: boolean): Promise<'confirmed' | 'not-found' | 'abandoned'>
  cancel(target: AgentHostTarget, turnId: string): Promise<void>
  rename?(target: AgentHostTarget, title: string): Promise<void>
  onView(listener: (event: { id: string; view: AgentHostView }) => void): () => void
  onHistoryTransfer(listener: (event: AgentHostHistoryTransferEvent) => void): () => void
}

export function agentHostKey(target: { sessionId: string; chatId: string; owner?: { clientId: string } }): string {
  return JSON.stringify([target.owner?.clientId, target.sessionId, target.chatId])
}