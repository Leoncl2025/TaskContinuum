import { z } from 'zod'
import type {
  ChatConfigState,
  ChatState,
  PendingMessage,
  SessionConfigPropertySchema,
  SessionConfigSchema,
  SessionConfigState,
} from '@microsoft/agent-host-protocol'

export const chatConfigScalarSchema = z.union([
  z.string().max(2000),
  z.number().finite(),
  z.boolean(),
  z.null(),
])
export type ChatConfigScalar = z.infer<typeof chatConfigScalarSchema>

export const chatConfigPatchSchema = z
  .record(z.string().min(1).max(200), chatConfigScalarSchema)
  .refine((patch) => {
    const count = Object.keys(patch).length
    return count >= 1 && count <= 32
  }, 'Chat configuration updates must contain between 1 and 32 entries.')

const READONLY_AVAILABILITY_KEYS = new Set([
  'availableApprovalModes',
  'effectiveApprovalMode',
])

const HIDDEN_CONFIG_KEYS = new Set([
  'worktreeFolders',
  'remoteSession',
  'enableManagedSettings',
  'enableSessionStore',
  'imageGeneration',
  'allowTranscriptRecovery',
  'shellInitScripts',
  'sensitiveEditLocations',
])

const sessionConfigPropertySchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'array', 'object']),
  title: z.string().max(512).optional(),
  description: z.string().max(4000).optional(),
  default: z.json().optional(),
  enum: z.array(z.json()).max(100).optional(),
  enumLabels: z.array(z.string().max(512)).max(100).optional(),
  enumDescriptions: z.array(z.string().max(4000)).max(100).optional(),
  readOnly: z.boolean().optional(),
  enumDynamic: z.boolean().optional(),
  sessionMutable: z.boolean().optional(),
  chatMutable: z.boolean().optional(),
})

export function projectChatSessionConfig(config: SessionConfigState | undefined): SessionConfigState | undefined {
  if (!config?.schema?.properties || typeof config.schema.properties !== 'object') return undefined
  const properties: Record<string, SessionConfigPropertySchema> = {}
  const values: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(config.schema.properties)) {
    if (!key || key.length > 200) continue
    const parsed = sessionConfigPropertySchema.safeParse(raw)
    if (!parsed.success) continue
    const prop = parsed.data as SessionConfigPropertySchema
    const keep = prop.chatMutable === true || (READONLY_AVAILABILITY_KEYS.has(key) && prop.readOnly === true)
    if (!keep) continue
    properties[key] = structuredClone(raw)
    if (config.values && Object.hasOwn(config.values, key)) {
      values[key] = structuredClone(config.values[key])
    }
    if (Object.keys(properties).length >= 32) break
  }
  if (!Object.keys(properties).length) return undefined
  return {
    schema: { type: 'object', properties },
    values,
  }
}

export function projectChatSessionConfigPatch(
  schema: SessionConfigSchema | undefined,
  patch: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!schema?.properties) return undefined
  const allowed: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch)) {
    const prop = schema.properties[key]
    if (!prop) continue
    if (prop.chatMutable === true || (READONLY_AVAILABILITY_KEYS.has(key) && prop.readOnly === true)) {
      allowed[key] = structuredClone(value)
    }
  }
  return Object.keys(allowed).length ? allowed : undefined
}

export interface ResolvedChatConfigProperty {
  key: string
  schema: SessionConfigPropertySchema
  value: unknown
  choices?: readonly (string | boolean | number)[]
  isAutopilotToggle?: boolean
  isPrimary?: boolean
}

export interface ResolvedChatConfig {
  schema: SessionConfigSchema
  values: Record<string, unknown>
  properties: ResolvedChatConfigProperty[]
  primary?: ResolvedChatConfigProperty
  extras: ResolvedChatConfigProperty[]
}

function allowedApprovalChoices(
  key: string,
  prop: SessionConfigPropertySchema,
  schema: SessionConfigSchema,
  rawValues: Readonly<Record<string, unknown>>,
): readonly string[] | undefined {
  if (!Array.isArray(prop.enum)) return undefined
  const strings = prop.enum.filter((item): item is string => typeof item === 'string')
  if ((key === 'autoApprove' || key === 'approvalMode')
    && schema.properties.availableApprovalModes?.type === 'array'
    && schema.properties.availableApprovalModes.readOnly === true
    && Array.isArray(rawValues.availableApprovalModes)) {
    const allowed = new Set(rawValues.availableApprovalModes.filter((v): v is string => typeof v === 'string'))
    return strings.filter((item) => allowed.has(item))
  }
  return strings
}

export function chatConfigOptionLabel(key: string, prop: SessionConfigPropertySchema, choice: unknown): string {
  const idx = prop.enum?.findIndex((item) => item === choice) ?? -1
  if (idx >= 0 && prop.enumLabels?.[idx]) return prop.enumLabels[idx]
  if (key === 'mode' && typeof choice === 'string') {
    if (choice === 'interactive') return 'Interactive'
    if (choice === 'plan') return 'Plan'
    if (choice === 'autopilot') return 'Autopilot'
  }
  if ((key === 'autoApprove' || key === 'approvalMode') && typeof choice === 'string') {
    if (choice === 'default' || choice === 'manual') return 'Manual approval'
    if (choice === 'assisted') return 'Assisted'
    if (choice === 'autoApprove' || choice === 'allow-all') return 'Auto-approve'
    if (choice === 'autopilot') return 'Autopilot'
  }
  return String(choice)
}

export function resolveEffectiveChatConfig(
  sessionConfig: SessionConfigState | undefined,
  chatConfig: ChatConfigState | undefined,
): ResolvedChatConfig | undefined {
  const schema = chatConfig?.schema ?? sessionConfig?.schema
  if (!schema?.properties) return undefined
  const mergedValues: Record<string, unknown> = {
    ...(!chatConfig?.schema ? sessionConfig?.values : undefined),
    ...chatConfig?.values,
  }
  const properties: ResolvedChatConfigProperty[] = []
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (!prop || prop.chatMutable !== true || prop.readOnly === true || HIDDEN_CONFIG_KEYS.has(key)) continue
    if (key === 'approvalMode' && Object.hasOwn(schema.properties, 'autoApprove')) continue
    const effectiveValue = Object.hasOwn(mergedValues, key) && mergedValues[key] !== undefined
      ? mergedValues[key]
      : prop.default
    let choices: readonly (string | boolean | number)[] | undefined
    if (prop.type === 'boolean') {
      choices = [true, false]
    } else if (Array.isArray(prop.enum) && !prop.enumDynamic) {
      const approvalChoices = allowedApprovalChoices(key, prop, schema, mergedValues)
      choices = approvalChoices ?? prop.enum.filter((item): item is string | number | boolean =>
        typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
    } else if (prop.type !== 'string' && prop.type !== 'number') {
      continue
    }
    const isAutopilotToggle = (key === 'autoApprove' || key === 'autopilot') && prop.type === 'boolean'
    properties.push({ key, schema: prop, value: effectiveValue, choices, isAutopilotToggle })
  }
  if (!properties.length) return undefined

  const primary = properties.find((item) => item.key === 'mode' && item.choices?.includes('autopilot'))
    ?? properties.find((item) => item.isAutopilotToggle)
    ?? properties.find((item) => item.key === 'autoApprove' || item.key === 'approvalMode')
    ?? properties.find((item) => item.key === 'mode')
  if (primary) primary.isPrimary = true
  const extras = properties.filter((item) => item !== primary)
  return { schema, values: mergedValues, properties, primary, extras }
}

export function validateChatConfigPatch(
  sessionConfig: SessionConfigState | undefined,
  chatConfig: ChatConfigState | undefined,
  rawPatch: unknown,
): Record<string, ChatConfigScalar> {
  const patch = chatConfigPatchSchema.parse(rawPatch)
  const schema = chatConfig?.schema ?? sessionConfig?.schema
  if (!schema?.properties) throw new Error('This chat does not advertise mutable configuration properties.')
  const mergedValues: Record<string, unknown> = {
    ...(!chatConfig?.schema ? sessionConfig?.values : undefined),
    ...chatConfig?.values,
  }
  for (const [key, value] of Object.entries(patch)) {
    const prop = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined
    if (!prop || prop.chatMutable !== true || prop.readOnly === true || HIDDEN_CONFIG_KEYS.has(key)) {
      throw new Error(`Chat configuration '${key}' is not mutable on this chat.`)
    }
    if (prop.type === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`Chat configuration '${key}' requires a boolean value.`)
      continue
    }
    if (prop.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`Chat configuration '${key}' requires a valid number.`)
      }
      continue
    }
    if (prop.type === 'string') {
      if (typeof value !== 'string') throw new Error(`Chat configuration '${key}' requires a string value.`)
      const approvalChoices = allowedApprovalChoices(key, prop, schema, mergedValues)
      if (approvalChoices && !approvalChoices.includes(value)) {
        throw new Error(`Chat configuration '${key}' does not allow '${value}'.`)
      }
      if (Array.isArray(prop.enum) && prop.enum.length > 0 && !prop.enumDynamic && !prop.enum.includes(value)) {
        throw new Error(`Chat configuration '${key}' does not offer '${value}'.`)
      }
      continue
    }
    throw new Error(`Chat configuration '${key}' has an unsupported type.`)
  }
  return patch
}

export function partitionPendingMessages(chat: Pick<ChatState, 'steeringMessage' | 'queuedMessages'> | undefined): {
  steering: PendingMessage[]
  queued: PendingMessage[]
} {
  if (!chat) return { steering: [], queued: [] }
  const steering: PendingMessage[] = []
  const queued: PendingMessage[] = []
  for (const item of chat.queuedMessages ?? []) {
    if (item.kind === 'steering') steering.push(item)
    else queued.push(item)
  }
  if (chat.steeringMessage && !steering.some((item) => item.id === chat.steeringMessage!.id)) {
    steering.unshift(chat.steeringMessage)
  }
  return { steering, queued }
}
