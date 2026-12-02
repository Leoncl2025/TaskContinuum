import { z } from 'zod'
import { compareProtocolVersions } from '@microsoft/agent-host-protocol'
import { remoteMachineSchema } from './vscodeRemoteProtocol'
import { MAX_CHAT_TEXT_LENGTH } from '../shared/chatAttachments'
import { agentHostModelConfigSchema, agentHostModelSelectionSchema } from '../shared/agentHostModelConfig'
import { agentHostProtocolDescription, agentHostProtocolVersions } from '../shared/agentHost'
import type { AgentHostInputCompletion, AgentHostProtocolVersion } from '../shared/agentHost'

export { agentHostModelSelectionSchema } from '../shared/agentHostModelConfig'
export const agentHostModelInfoSchema = z.object({ id: agentHostModelSelectionSchema.shape.id, name: z.string().min(1).max(512), provider: z.string().min(1).max(100), policyState: z.string().optional(), configSchema: agentHostModelConfigSchema.optional() })

export const agentHostIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/)
export const agentHostSessionIdSchema = z.string().max(512).regex(/^(ahp-session|copilotcli):\/[^\s?#]+$/)
export const agentHostChatIdSchema = z.string().max(512).regex(/^ahp-chat:\/[^\s?#]+$/)
export const agentHostTerminalIdSchema = z.string().max(1024).regex(/^(ahp-terminal|agenthost-terminal):\/[^\s?#]+$/)
export const agentHostIdentitySchema = z.object({ sessionId: agentHostSessionIdSchema, chatId: agentHostChatIdSchema }).strict()
export const agentHostTargetSchema = agentHostIdentitySchema.extend({ owner: z.object({ clientId: z.uuid(), machineName: remoteMachineSchema }).strict() }).strict()
export const agentHostSessionSchema = agentHostTargetSchema.extend({ title: z.string().max(2000), provider: z.string().max(100), updatedAt: z.string().max(100), createdAt: z.string().max(100).optional(), canSend: z.boolean() }).strict()
export const agentHostCatalogSchema = z.object({ ownerId: z.uuid(), deviceId: z.uuid(), sessions: z.array(agentHostSessionSchema).max(1000) }).strict()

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

export function negotiateGatewayProtocolVersion(upstreamValue: unknown, offered: readonly string[]): AgentHostProtocolVersion {
  const upstream = negotiatedVersionSchema.parse(upstreamValue)
  if (offered.includes(upstream)) return upstream
  if (upstream.startsWith('1.')) {
    const compatible = agentHostProtocolVersions.find((candidate) =>
      candidate.startsWith('1.')
      && compareProtocolVersions(candidate, upstream) <= 0
      && offered.includes(candidate))
    if (compatible) return compatible
  }
  throw new AgentHostProtocolError(`The Agent Host selected an unsupported or unoffered protocol version. This client supports ${agentHostProtocolDescription}.`)
}

export const agentHostPendingIdSchema = z.string().trim().min(1).max(200).refine((id) => !/[\r\n\0]/.test(id), 'Invalid pending message ID.')
export const agentHostPendingKindSchema = z.enum(['steering', 'queued'])
export const agentHostTurnIdRefSchema = z.string().trim().min(1).max(200).refine((id) => !/[\r\n\0]/.test(id), 'Invalid turn ID.')

export const agentHostPendingUpdateSchema = z.object({
  expectedKind: agentHostPendingKindSchema,
  nextKind: agentHostPendingKindSchema.optional(),
  text: z.string().trim().min(1).max(MAX_CHAT_TEXT_LENGTH).refine((text) => !text.includes('\0'), 'Invalid message.').optional(),
  expectedTurnId: agentHostTurnIdRefSchema.optional(),
}).strict().refine((val) => val.nextKind !== undefined || val.text !== undefined, 'Specify updated text or pending kind.')

export const agentHostToolConfirmationSchema = z.union([
  z.object({
    stage: z.literal('parameter'),
    turnId: z.string().trim().min(1).max(200),
    toolCallId: z.string().trim().min(1).max(512),
    approved: z.literal(true),
    selectedOptionId: z.string().trim().min(1).max(512).optional(),
    editedToolInput: z.string().max(MAX_CHAT_TEXT_LENGTH * 4).optional(),
  }).strict(),
  z.object({
    stage: z.literal('parameter'),
    turnId: z.string().trim().min(1).max(200),
    toolCallId: z.string().trim().min(1).max(512),
    approved: z.literal(false),
    reason: z.enum(['denied', 'skipped']).optional(),
    selectedOptionId: z.string().trim().min(1).max(512).optional(),
    reasonMessage: z.string().trim().min(1).max(2000).optional(),
  }).strict(),
  z.object({
    stage: z.literal('result'),
    turnId: z.string().trim().min(1).max(200),
    toolCallId: z.string().trim().min(1).max(512),
    approved: z.boolean(),
  }).strict(),
])

const chatInputAnswerValueSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), value: z.string().max(MAX_CHAT_TEXT_LENGTH) }).strict(),
  z.object({ kind: z.literal('number'), value: z.number().finite() }).strict(),
  z.object({ kind: z.literal('boolean'), value: z.boolean() }).strict(),
  z.object({
    kind: z.literal('selected'),
    value: z.string().max(1024),
    freeformValues: z.array(z.string().max(2000)).max(16).optional(),
  }).strict(),
  z.object({
    kind: z.literal('selected-many'),
    value: z.array(z.string().max(1024)).max(64),
    freeformValues: z.array(z.string().max(2000)).max(16).optional(),
  }).strict(),
])

export const chatInputAnswerSchema = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['draft', 'submitted']), value: chatInputAnswerValueSchema }).strict(),
  z.object({ state: z.literal('skipped'), freeformValues: z.array(z.string().max(2000)).max(16).optional() }).strict(),
])

export const agentHostInputCompletionSchema = z.object({
  requestId: z.string().trim().min(1).max(512),
  response: z.enum(['accept', 'decline', 'cancel']),
  answers: z.record(z.string().min(1).max(256), chatInputAnswerSchema)
    .refine((answers) => Object.keys(answers).length <= 64, 'Too many input answers.')
    .optional(),
}).strict().transform((value): AgentHostInputCompletion => value as unknown as AgentHostInputCompletion)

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