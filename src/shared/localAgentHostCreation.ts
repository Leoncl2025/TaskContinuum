import type { AgentHostSession, SupportedAgentHostProvider } from './agentHost'

export interface LocalAgentHostCreateRequest {
  operationId: string
  hostId: string
  provider?: SupportedAgentHostProvider
}

export interface LocalAgentHostCreation extends LocalAgentHostCreateRequest {
  state: 'creating' | 'uncertain' | 'failed' | 'ready'
  nativeLifecycle?: 'creating' | 'ready' | 'failed'
  session?: AgentHostSession
  error?: string
}
