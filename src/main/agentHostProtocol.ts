import { z } from 'zod'
import { remoteMachineSchema } from './vscodeRemoteProtocol'
import { agentHostModelConfigSchema, agentHostModelSelectionSchema } from '../shared/agentHostModelConfig'
import { agentHostProtocolDescription, agentHostProtocolVersions, SUPPORTED_AGENT_HOST_PROVIDERS } from '../shared/agentHost'

export { agentHostModelSelectionSchema } from '../shared/agentHostModelConfig'
export const supportedAgentHostProviderSchema = z.enum(SUPPORTED_AGENT_HOST_PROVIDERS)
export const agentHostModelInfoSchema = z.object({ id: agentHostModelSelectionSchema.shape.id, name: z.string().min(1).max(512), provider: z.string().min(1).max(100), policyState: z.string().optional(), configSchema: agentHostModelConfigSchema.optional() })

export const agentHostIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/)
export const agentHostSessionIdSchema = z.string().max(512).regex(/^(ahp-session|copilotcli|codex):\/[^\s?#]+$/)
export const agentHostChatIdSchema = z.string().max(512).regex(/^ahp-chat:\/[^\s?#]+$/)
export const agentHostTerminalIdSchema = z.string().max(1024).regex(/^(ahp-terminal|agenthost-terminal):\/[^\s?#]+$/)
export const agentHostIdentitySchema = z.object({ sessionId: agentHostSessionIdSchema, chatId: agentHostChatIdSchema }).strict()
export const agentHostTargetSchema = agentHostIdentitySchema.extend({ owner: z.object({ clientId: z.uuid(), machineName: remoteMachineSchema }).strict() }).strict()
export const agentHostSessionSchema = agentHostTargetSchema.extend({ title: z.string().max(2000), provider: z.string().max(100), updatedAt: z.string().max(100), createdAt: z.string().max(100).optional(), canSend: z.boolean(), movable: z.boolean().optional() }).strict()
export const agentHostCatalogSchema = z.object({ ownerId: z.uuid(), deviceId: z.uuid(), sessions: z.array(agentHostSessionSchema).max(1000) }).strict()

export const agentHostToolConfirmationSchema = z.object({
  turnId: z.string().min(1).max(512),
  toolCallId: z.string().min(1).max(512),
  approved: z.boolean(),
  resultConfirmation: z.boolean().optional(),
  selectedOptionId: z.string().min(1).max(256).optional(),
  reasonMessage: z.string().max(4000).optional(),
}).strict()

const chatInputAnswerValueSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), value: z.string().max(32768) }).strict(),
  z.object({ kind: z.literal('number'), value: z.number().finite() }).strict(),
  z.object({ kind: z.literal('boolean'), value: z.boolean() }).strict(),
  z.object({ kind: z.literal('selected'), value: z.string().max(4096), freeformValues: z.array(z.string().max(4096)).max(32).optional() }).strict(),
  z.object({ kind: z.literal('selected-many'), value: z.array(z.string().max(4096)).max(64), freeformValues: z.array(z.string().max(4096)).max(32).optional() }).strict(),
])

export const chatInputAnswerSchema = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['draft', 'submitted']), value: chatInputAnswerValueSchema }).strict(),
  z.object({ state: z.literal('skipped'), freeformValues: z.array(z.string().max(4096)).max(32).optional() }).strict(),
])

export const agentHostInputSubmissionSchema = z.object({
  requestId: z.string().min(1).max(512),
  response: z.enum(['accept', 'decline', 'cancel']),
  answers: z.record(z.string().min(1).max(256), chatInputAnswerSchema).refine((answers) => Object.keys(answers).length <= 64, 'Too many input answers.').optional(),
}).strict()

export const agentHostSessionConfigPatchSchema = z.object({
  mode: z.enum(['interactive', 'plan', 'autopilot', 'default']).optional(),
  autoApprove: z.union([z.enum(['default', 'assisted', 'autoApprove', 'none']), z.boolean()]).optional(),
}).strict().refine(
  (patch) => patch.mode !== undefined || patch.autoApprove !== undefined,
  'At least one session configuration property is required.',
)

export const agentHostAdvertisedVersionSchema = z.string().max(32).regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
const negotiatedVersionSchema = z.enum(agentHostProtocolVersions)

export class AgentHostProtocolError extends Error {}

export function requireAgentHostProtocolVersion(value: unknown, offered: readonly string[] = agentHostProtocolVersions) {
  const result = negotiatedVersionSchema.safeParse(value)
  if (!result.success || !offered.includes(result.data)) {
    throw new AgentHostProtocolError(`The Agent Host selected an unsupported or unoffered protocol version. This client supports ${agentHostProtocolDescription}.`)
  }
  return result.data
}

export const agentHostEndpointSchema = z.object({
  schemaVersion: z.literal(2), type: z.enum(['editor', 'standalone']), pid: z.number().int().positive(),
  instanceId: agentHostIdSchema, connectionToken: z.string().min(16).max(1024), protocolVersion: agentHostAdvertisedVersionSchema,
  endpoint: z.discriminatedUnion('type', [
    z.object({ type: z.literal('tcp'), host: z.enum(['127.0.0.1', '::1']), port: z.number().int().min(1).max(65535) }).strict(),
    z.object({ type: z.literal('socket'), path: z.string().min(1).max(1024) }).strict(),
  ]), quality: z.string().optional(), tunnelName: z.string().optional(),
}).strict()
export type AgentHostEndpoint = z.infer<typeof agentHostEndpointSchema>

export { agentHostKey } from '../shared/agentHost'