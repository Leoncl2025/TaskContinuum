import type { ChatState, ModelSelection, SessionModelInfo, TerminalState } from '@microsoft/agent-host-protocol'
import type { ChatImageAttachment } from './chatAttachments'
import type { SessionOwner } from './sessionBindings'
import type { AgentHostCreateRequest, AgentHostCreation, AgentHostCreationHost, AgentHostCreationLocation, AgentHostWorker } from './agentHostCreation'
import type { LocalAgentHostCreateRequest, LocalAgentHostCreation } from './localAgentHostCreation'

// VS Code shipped the pre-1.0 wire version 0.10.0 without a matching npm release.
export const agentHostProtocolVersions = ['1.0.0', '0.10.0', '0.9.0'] as const
export type AgentHostProtocolVersion = typeof agentHostProtocolVersions[number]
export const agentHostProtocolDescription = `AHP ${agentHostProtocolVersions.join(' / ')}`

export const SUPPORTED_AGENT_HOST_PROVIDERS = ['copilotcli', 'codex'] as const
export type SupportedAgentHostProvider = typeof SUPPORTED_AGENT_HOST_PROVIDERS[number]
export const CODEX_LOCAL_HOST_ID = 'codex-app-server'

export function isSupportedAgentHostProvider(value: unknown): value is SupportedAgentHostProvider {
  return value === 'copilotcli' || value === 'codex'
}

export function inferAgentHostProvider(sessionId?: string, explicit?: string): SupportedAgentHostProvider {
  if (explicit === 'codex') return 'codex'
  if (explicit === 'copilotcli') return 'copilotcli'
  if (sessionId?.startsWith('codex:/')) return 'codex'
  return 'copilotcli'
}

export function agentProviderLabel(provider?: string, sessionId?: string): string {
  return inferAgentHostProvider(sessionId, provider) === 'codex' ? 'Codex' : 'Copilot'
}

export function agentProviderIcon(provider?: string, sessionId?: string): 'codex' | 'copilot' {
  return inferAgentHostProvider(sessionId, provider) === 'codex' ? 'codex' : 'copilot'
}

export function formatAgentHostProviders(host: { provider?: string; providers?: readonly string[] }): string {
  const rawList = host.providers?.length ? host.providers : [host.provider ?? 'copilotcli']
  const labels = [...new Set(rawList.map((prov) => agentProviderLabel(prov)))]
  return labels.join(' / ')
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
  movable?: boolean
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
export const MAX_QUEUED_CHAT_MESSAGES = 20

export interface AgentHostToolConfirmation {
  turnId: string
  toolCallId: string
  approved: boolean
  resultConfirmation?: boolean
  selectedOptionId?: string
  reasonMessage?: string
}

export type AgentHostInputAnswerValue =
  | { kind: 'text'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'selected'; value: string; freeformValues?: string[] }
  | { kind: 'selected-many'; value: string[]; freeformValues?: string[] }

export type AgentHostInputAnswer =
  | { state: 'draft' | 'submitted'; value: AgentHostInputAnswerValue }
  | { state: 'skipped'; freeformValues?: string[] }

export interface AgentHostInputSubmission {
  requestId: string
  response: 'accept' | 'decline' | 'cancel'
  answers?: Record<string, AgentHostInputAnswer>
}

export interface AgentHostSessionConfigOption {
  value: string | boolean
  label: string
  description?: string
  icon?: string
}

export interface AgentHostSessionConfigProperty {
  key: 'mode' | 'autoApprove'
  title: string
  description?: string
  options: AgentHostSessionConfigOption[]
  currentValue: string | boolean
  defaultValue?: string | boolean
  channel: 'session' | 'chat'
}

export interface AgentHostSessionConfigView {
  mode?: AgentHostSessionConfigProperty
  autoApprove?: AgentHostSessionConfigProperty
  effectiveApprovalMode?: string
}

export interface AgentHostSessionConfigPatch {
  mode?: string
  autoApprove?: string | boolean
}

export type AgentHostChatView = ChatState & {
  turnsRevision?: string
  turnsOmitted?: boolean
}

export interface AgentHostView {
  target: AgentHostTarget
  state: 'connecting' | 'connected' | 'offline'
  provider?: string
  protocolVersion?: AgentHostProtocolVersion
  sessionTitle?: string
  sessionConfig?: AgentHostSessionConfigView
  chat?: AgentHostChatView
  historyTransfer?: AgentHostHistoryTransfer
  history?: AgentHostHistory
  terminals: Record<string, TerminalState>
  terminalStatus?: Record<string, { state: 'loading' | 'error'; error?: string }>
  canSend: boolean
  queueSupported?: boolean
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
  queue?(target: AgentHostTarget, id: string, text: string, images?: ChatImageAttachment[], model?: ModelSelection): Promise<void>
  removeQueued?(target: AgentHostTarget, id: string): Promise<void>
  steer?(target: AgentHostTarget, id: string, text: string, images?: ChatImageAttachment[], expectedTurnId?: string): Promise<void>
  confirmToolCall?(target: AgentHostTarget, confirmation: AgentHostToolConfirmation): Promise<void>
  respondToInput?(target: AgentHostTarget, submission: AgentHostInputSubmission): Promise<void>
  resolveDelivery(target: AgentHostTarget, turnId: string, action: 'check' | 'abandon', acknowledged?: boolean): Promise<'confirmed' | 'not-found' | 'abandoned'>
  cancel(target: AgentHostTarget, turnId: string): Promise<void>
  rename?(target: AgentHostTarget, title: string): Promise<void>
  setSessionConfig?(target: AgentHostTarget, patch: AgentHostSessionConfigPatch): Promise<void>
  forkSession?(target: AgentHostTarget, taskId: string, title?: string): Promise<AgentHostSession>
  promoteChat?(target: AgentHostTarget, taskId: string): Promise<AgentHostSession>
  disposeSession?(target: AgentHostTarget): Promise<void>
  onView(listener: (event: { id: string; view: AgentHostView }) => void): () => void
  onHistoryTransfer(listener: (event: AgentHostHistoryTransferEvent) => void): () => void
}

export function agentHostKey(target: { sessionId: string; chatId: string; owner?: { clientId: string } }): string {
  return JSON.stringify([target.owner?.clientId, target.sessionId, target.chatId])
}