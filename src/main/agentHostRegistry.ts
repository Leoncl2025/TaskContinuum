import { randomUUID } from 'node:crypto'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AhpClient, RpcError } from '@microsoft/agent-host-protocol/client'
import { AhpErrorCodes } from '@microsoft/agent-host-protocol'
import type { CreateSessionParams, SessionState } from '@microsoft/agent-host-protocol'
import { z } from 'zod'
import type { AgentHostInputSubmission, AgentHostSession, AgentHostTarget, AgentHostToolConfirmation, SupportedAgentHostProvider } from '../shared/agentHost'
import { agentHostProtocolDescription, agentHostProtocolVersions, isSupportedAgentHostProvider } from '../shared/agentHost'
import type { AgentHostCreationHost } from '../shared/agentHostCreation'
import type { SessionOwner } from '../shared/sessionBindings'
import { AgentHostConnection } from './agentHostConnection'
import type { CodexAhpHost } from './codex/codexAhpHost'
import { agentHostAdvertisedVersionSchema, agentHostChatIdSchema, agentHostIdSchema, agentHostKey, agentHostSessionIdSchema, agentHostSessionSchema, agentHostTargetSchema, requireAgentHostProtocolVersion, supportedAgentHostProviderSchema } from './agentHostProtocol'
import type { AgentHostEndpoint } from './agentHostProtocol'
import { connectLocalAgentHost, discoverAgentHosts } from './agentHostTransport'
import { canonicalPolicyRoot } from './linkedSessionPolicy'
import { sessionOwnerSchema } from './repositorySessionLinks'
import { readJsonBounded } from './shared/storage'
import { abortable } from './shared/abortable'
import { logAgentHostDiagnostic } from './agentHostDiagnostics'
import type { AgentHostDiagnosticDetails } from './agentHostDiagnostics'
import { agentHostSizeLimit } from './agentHostLimits'

export class AgentHostCreationError extends Error {}
export function isExplicitlyDeletedAgentHostSession(error: unknown, sessionId: string): boolean {
  return error instanceof RpcError && error.code === AhpErrorCodes.SessionNotFound
    && error.message === `RPC error ${AhpErrorCodes.SessionNotFound}: Session was explicitly deleted: ${sessionId}`
}
export type AgentHostCreationInspection = { state: 'creating'; error: string } | { state: 'failed'; error: string } | { state: 'ready'; nativeLifecycle: 'creating' | 'ready'; session: AgentHostSession }
export interface PreparedAgentHostCreation {
  readonly dispatched: boolean
  create(authorize: () => Promise<void>): Promise<void>
  inspect(chatId?: string, nativeAcknowledged?: boolean): Promise<AgentHostCreationInspection>
  close(): Promise<void>
}

void (undefined as unknown as AgentHostToolConfirmation | AgentHostInputSubmission)

const creationChatSchema = z.object({
  resource: agentHostChatIdSchema, title: z.string(), status: z.number().int(), modifiedAt: z.iso.datetime(),
  interactivity: z.enum(['full', 'read-only', 'hidden']).optional(), workingDirectories: z.array(z.string()).max(1).optional(),
})
const creationSessionSchema = z.object({
  provider: supportedAgentHostProviderSchema, title: z.string(), lifecycle: z.enum(['creating', 'failed', 'ready']),
  workingDirectories: z.array(z.string()).max(1).optional(), chats: z.array(creationChatSchema).max(1000),
  defaultChat: agentHostChatIdSchema.optional(), creationError: z.unknown().optional(),
})
const configPropertyTypeSchema = z.enum(['string', 'number', 'boolean', 'array', 'object'])
type ConfigPropertyType = z.infer<typeof configPropertyTypeSchema>
interface ConfigProperty {
  type: ConfigPropertyType
  enum?: unknown[]
  enumDynamic?: boolean
  readOnly?: boolean
  items?: ConfigProperty
}
const configPropertySchema: z.ZodType<ConfigProperty> = z.lazy(() => z.object({
  type: configPropertyTypeSchema,
  enum: z.array(z.unknown()).optional(),
  enumDynamic: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  items: configPropertySchema.optional(),
}))
const resolvedConfigSchema = z.object({
  schema: z.object({
    type: z.literal('object'),
    properties: z.record(z.string().max(100), configPropertySchema),
    required: z.array(z.string().max(100)).max(32).optional(),
  }),
  values: z.record(z.string().max(100), z.unknown()),
})

function matchesConfigType(value: unknown, property: ConfigProperty, depth = 0): boolean {
  if (depth > 8) return false
  if (property.type === 'string') return typeof value === 'string'
  if (property.type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (property.type === 'boolean') return typeof value === 'boolean'
  if (property.type === 'array') {
    return Array.isArray(value) && (!property.items || value.every((item) => matchesConfigType(item, property.items!, depth + 1)))
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const emptyPermissionsSchema = z.object({
  allow: z.array(z.string()).max(0),
  deny: z.array(z.string()).max(0),
}).strict()

const sensitiveLocationSchema = z.object({
  path: z.string().min(1).max(1024),
  isDirectory: z.boolean(),
}).strict()

function creationConfig(value: unknown, provider: SupportedAgentHostProvider = 'copilotcli'): Record<string, unknown> {
  const result = resolvedConfigSchema.safeParse(value)
  if (!result.success) throw new AgentHostCreationError('The Host did not provide a supported native session configuration.')
  const { schema, values } = result.data
  if (Object.keys(values).length > 32 || Buffer.byteLength(JSON.stringify(values)) > 32768) throw new AgentHostCreationError('The Host session configuration exceeds the supported limit.')
  if (provider === 'codex') {
    if (Object.hasOwn(values, 'isolation') && values.isolation !== 'folder') {
      throw new AgentHostCreationError('The Host configuration did not honor explicit folder isolation. No native session was created outside the authorized folder.')
    }
    const codexSupported = new Set(['isolation', 'target', 'mode', 'codex.permissionsPreset', 'codex.approvalPolicy', 'codex.sandboxMode', 'permissions'])
    const codexReadOnly = new Set(['availableApprovalModes', 'effectiveApprovalMode', 'sensitiveEditLocations'])
    const label = (name: string) => /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(name) ? ` (${name})` : ''
    for (const name of schema.required ?? []) {
      if (!codexSupported.has(name) || !Object.hasOwn(values, name)) {
        throw new AgentHostCreationError(`The Host requires session configuration${label(name)} that this creation flow cannot supply. Configure the Host explicitly before retrying.`)
      }
    }
    const forwarded: Record<string, unknown> = {}
    for (const [name, entry] of Object.entries(values)) {
      const property = schema.properties[name]
      const isMetadata = codexReadOnly.has(name)
      if (!property || !matchesConfigType(entry, property)
        || !codexSupported.has(name) && !(isMetadata && property.readOnly === true)
        || property.enum && !property.enumDynamic && !property.enum.some((option) => JSON.stringify(option) === JSON.stringify(entry))) {
        throw new AgentHostCreationError(`The Host resolved unsupported native session configuration${label(name)}. No configuration override was applied.`)
      }
      if (isMetadata) continue
      if (name === 'target' && entry !== 'workspace'
        || name === 'mode' && entry !== 'interactive' && entry !== 'plan' && entry !== 'default'
        || name === 'codex.permissionsPreset' && entry !== 'default' && entry !== 'auto-review' && entry !== 'read-only'
        || name === 'codex.approvalPolicy' && entry !== 'on-request' && entry !== 'untrusted'
        || name === 'codex.sandboxMode' && entry !== 'read-only' && entry !== 'workspace-write'
        || name === 'permissions' && !emptyPermissionsSchema.safeParse(entry).success) {
        throw new AgentHostCreationError('The Host resolved configuration with elevated approval settings or a different execution target. No permission override was applied.')
      }
      forwarded[name] = entry
    }
    return forwarded
  }
  if (values.isolation !== 'folder') throw new AgentHostCreationError('The Host configuration did not honor explicit folder isolation. No native session was created outside the authorized folder.')
  const supported = new Set(['isolation', 'target', 'branch', 'baseBranch', 'autoApprove', 'mode', 'sandboxEnabled', 'permissions'])
  const readOnlyMetadata = new Set(['availableApprovalModes', 'effectiveApprovalMode', 'sensitiveEditLocations'])
  const label = (name: string) => /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) ? ` (${name})` : ''
  for (const name of schema.required ?? []) {
    if (!supported.has(name) || !Object.hasOwn(values, name)) throw new AgentHostCreationError(`The Host requires session configuration${label(name)} that this creation flow cannot supply. Configure the Host explicitly before retrying.`)
  }
  for (const name of ['isolation', 'target', 'autoApprove', 'mode']) {
    if (Object.hasOwn(schema.properties, name) && !Object.hasOwn(values, name)) throw new AgentHostCreationError(`The Host did not resolve its native ${name} configuration. No implicit isolation or approval default was selected.`)
  }
  const forwarded: Record<string, unknown> = {}
  for (const [name, entry] of Object.entries(values)) {
    const property = schema.properties[name]
    const isMetadata = readOnlyMetadata.has(name)
    if (!property || !matchesConfigType(entry, property)
      || !supported.has(name) && !(isMetadata && property.readOnly === true)
      || property.enum && !property.enumDynamic && !property.enum.some((option) => JSON.stringify(option) === JSON.stringify(entry))) {
      throw new AgentHostCreationError(`The Host resolved unsupported native session configuration${label(name)}. No configuration override was applied.`)
    }
    if (isMetadata) {
      if (name === 'availableApprovalModes' && (!Array.isArray(entry) || entry.length > 16 || !entry.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 64))
        || name === 'effectiveApprovalMode' && (typeof entry !== 'string' || !['default', 'assisted', 'autoApprove', 'none'].includes(entry))
        || name === 'sensitiveEditLocations' && (!Array.isArray(entry) || entry.length > 128 || !entry.every((item) => sensitiveLocationSchema.safeParse(item).success))) {
        throw new AgentHostCreationError(`The Host resolved unsupported native session configuration${label(name)}. No configuration override was applied.`)
      }
      continue
    }
    if (name === 'target' && entry !== 'workspace'
      || name === 'autoApprove' && entry !== false && entry !== 'default' && entry !== 'none'
      || name === 'mode' && entry !== 'interactive' && entry !== 'default'
      || name === 'sandboxEnabled' && entry !== 'default'
      || name === 'permissions' && !emptyPermissionsSchema.safeParse(entry).success) {
      throw new AgentHostCreationError('The Host resolved configuration with elevated approval settings or a different execution target. No permission override was applied.')
    }
    forwarded[name] = entry
  }
  return forwarded
}

export const LOCAL_AGENT_HOST_LIMITS = {
  maxConnections: 256,
} as const

export class AgentHostRegistry {
  private readonly connections = new Map<string, AgentHostConnection>()
  private readonly closing = new Map<string, Promise<void>>()
  private readonly targetEndpoints = new Map<string, string>()
  private closed = false
  private readonly knownCreationHosts = new Map<string, AgentHostCreationHost>()

  private rememberTargetEndpoint(targetKey: string, instanceId: string): void {
    if (this.targetEndpoints.has(targetKey)) {
      this.targetEndpoints.delete(targetKey)
    } else if (this.targetEndpoints.size >= 1024) {
      const oldest = this.targetEndpoints.keys().next().value
      if (oldest) this.targetEndpoints.delete(oldest)
    }
    this.targetEndpoints.set(targetKey, instanceId)
  }

  constructor(
    private readonly directory: string,
    private readonly discovery: string[],
    private readonly owner: () => Promise<SessionOwner>,
    private readonly codexHost?: CodexAhpHost,
    private readonly codexListTimeoutMs = 6000,
  ) {}

  get hasActiveWork(): boolean {
    return Boolean(this.codexHost?.hasActiveWork) || [...this.connections.values()].some((connection) => connection.hasActiveWork)
  }

  async creationOwner(): Promise<SessionOwner> { return sessionOwnerSchema.parse(await this.owner()) }

  async creationHosts(signal: AbortSignal): Promise<AgentHostCreationHost[]> {
    const endpoints = (await discoverAgentHosts(this.discovery)).slice(0, 128)
    const current = new Map<string, AgentHostCreationHost>()
    await Promise.all([
      ...endpoints.map(async (endpoint) => {
        const name = `Agent Host ${endpoint.instanceId.slice(0, 12)}`
        try {
          const connection = await this.creationClient(endpoint.instanceId, signal, endpoint)
          try {
            const providers = await this.probeCreationProviders(connection.client)
            const hasExtraProvider = providers.some((item) => item !== 'copilotcli')
            current.set(endpoint.instanceId, {
              hostId: endpoint.instanceId,
              name,
              available: true,
              ...(hasExtraProvider ? { provider: providers[0], providers } : {}),
            })
          } finally { await connection.close() }
        } catch (error) {
          current.set(endpoint.instanceId, { hostId: endpoint.instanceId, name, available: false,
            error: error instanceof AgentHostCreationError ? error.message : `This exact local Host is offline or does not support ${agentHostProtocolDescription}.` })
        }
      }),
      (async () => {
        if (!this.codexHost) return
        const check = await abortable(
          this.codexHost.checkAvailability(),
          AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        ).catch(() => ({ available: false, error: 'Local Codex harness availability check timed out.' }))
        current.set(this.codexHost.hostId, {
          hostId: this.codexHost.hostId,
          name: 'Codex Harness (app-server)',
          available: check.available,
          provider: 'codex',
          providers: ['codex'],
          ...(check.error ? { error: check.error } : {}),
        })
      })(),
    ])
    for (const host of await this.unavailableCreationHosts()) if (!current.has(host.hostId) && current.size < 128) current.set(host.hostId, host)
    for (const [id, host] of this.knownCreationHosts) if (!current.has(id) && current.size < 128) current.set(id, { ...host, available: false, error: 'This exact original Agent Host is no longer running.' })
    this.knownCreationHosts.clear()
    for (const [id, host] of current) this.knownCreationHosts.set(id, host)
    return [...current.values()].sort((left, right) => left.hostId.localeCompare(right.hostId))
  }

  private async unavailableCreationHosts(): Promise<AgentHostCreationHost[]> {
    const hosts: AgentHostCreationHost[] = []
    const metadata = z.object({ instanceId: agentHostIdSchema, pid: z.number().int().positive(), protocolVersion: z.string().max(40).optional(), schemaVersion: z.number().optional() })
    for (const directory of this.discovery) {
      const info = await lstat(directory).catch(() => undefined)
      if (!info?.isDirectory() || info.isSymbolicLink()) continue
      for (const entry of (await readdir(directory, { withFileTypes: true })).slice(0, 128)) {
        if (!entry.isFile() || !entry.name.endsWith('.json') || hosts.length >= 128) continue
        try {
          const file = join(directory, entry.name)
          const info = await lstat(file)
          if (info.isSymbolicLink() || info.nlink !== 1) continue
          const value = metadata.parse(await readJsonBounded(file, 16384))
          let error: string | undefined
          if (!agentHostAdvertisedVersionSchema.safeParse(value.protocolVersion).success || value.schemaVersion !== 2) error = `This Host discovery format is unsupported. Creation requires a version 2 descriptor and negotiated ${agentHostProtocolDescription}.`
          else try { process.kill(value.pid, 0) } catch { error = 'This advertised Agent Host process is offline.' }
          if (error) hosts.push({ hostId: value.instanceId, name: `Agent Host ${value.instanceId.slice(0, 12)}`, available: false, error })
        } catch { continue }
      }
    }
    return hosts
  }

  private async creationClient(hostId: string, signal: AbortSignal, advertised?: AgentHostEndpoint) {
    agentHostIdSchema.parse(hostId)
    const abort = new AbortController()
    // The WebSocket handshake and individual RPCs have deadlines, not the prepared connection's lifetime.
    const cancellation = AbortSignal.any([signal, abort.signal])
    if (this.codexHost && hostId === this.codexHost.hostId) {
      const check = await this.codexHost.checkAvailability()
      if (!check.available) throw new AgentHostCreationError(check.error ?? 'The local Codex harness is not available.')
      let client: AhpClient | undefined
      const close = async () => { abort.abort(); await client?.shutdown() }
      try {
        client = new AhpClient(this.codexHost.connectClient(), { requestTimeoutMs: 5000 })
        client.connect()
        const initialized = await client.initialize({ clientId: randomUUID(), protocolVersions: [...agentHostProtocolVersions] })
        requireAgentHostProtocolVersion(initialized.protocolVersion)
        return { client, signal: cancellation, close }
      } catch (error) { await close(); throw error }
    }
    const endpoint = advertised ?? (await discoverAgentHosts(this.discovery)).find((item) => item.instanceId === hostId)
    if (!endpoint) throw new AgentHostCreationError('The exact selected Agent Host is not running. No replacement Host was selected.')
    let client: AhpClient | undefined
    const close = async () => { abort.abort(); await client?.shutdown() }
    try {
      client = new AhpClient(await connectLocalAgentHost(endpoint, cancellation), { requestTimeoutMs: 5000 })
      client.connect()
      const initialized = await client.initialize({ clientId: randomUUID(), protocolVersions: [...agentHostProtocolVersions] })
      requireAgentHostProtocolVersion(initialized.protocolVersion)
      return { client, signal: cancellation, close }
    } catch (error) { await close(); throw error }
  }

  private async probeCreationProviders(client: AhpClient): Promise<SupportedAgentHostProvider[]> {
    const result = await client.request('subscribe', { channel: 'ahp-root://' })
    const root = z.object({ agents: z.array(z.object({ provider: z.string() })).max(128) }).safeParse(result.snapshot?.state)
    const providers = result.snapshot?.resource === 'ahp-root://' && root.success
      ? root.data.agents.map((agent) => agent.provider).filter(isSupportedAgentHostProvider)
      : []
    if (!providers.length) {
      throw new AgentHostCreationError('The selected Host does not advertise the supported copilotcli provider.')
    }
    await client.unsubscribe('ahp-root://')
    return providers
  }

  private async requireCreationProvider(client: AhpClient, expected: SupportedAgentHostProvider = 'copilotcli'): Promise<void> {
    const result = await client.request('subscribe', { channel: 'ahp-root://' })
    const root = z.object({ agents: z.array(z.object({ provider: z.string() })).max(128) }).safeParse(result.snapshot?.state)
    if (result.snapshot?.resource !== 'ahp-root://' || !root.success || !root.data.agents.some((agent) => agent.provider === expected)) {
      throw new AgentHostCreationError(`The selected Host does not advertise the supported ${expected} provider.`)
    }
    await client.unsubscribe('ahp-root://')
  }

  async prepareCreation(hostId: string, sessionId: string, root: string, signal: AbortSignal, traceId: string = randomUUID()): Promise<PreparedAgentHostCreation> {
    agentHostSessionIdSchema.parse(sessionId)
    const provider: SupportedAgentHostProvider = sessionId.startsWith('codex:/')
      ? 'codex'
      : sessionId.startsWith('copilotcli:/')
        ? 'copilotcli'
        : (() => { throw new AgentHostCreationError('Creation requires a native copilotcli or codex session identity.') })()
    const canonical = await canonicalPolicyRoot(root)
    const owner = await this.creationOwner()
    let connection: Awaited<ReturnType<AgentHostRegistry['creationClient']>> | undefined
    let step: NonNullable<AgentHostDiagnosticDetails['step']> = 'transport'
    let started = performance.now()
    const advance = (next: NonNullable<AgentHostDiagnosticDetails['step']>) => {
      logAgentHostDiagnostic('creation.prepare', { traceId, status: 'ok', step, elapsedMs: performance.now() - started })
      step = next
      started = performance.now()
    }
    try {
      connection = await this.creationClient(hostId, signal)
      const preparedConnection = connection
      advance('root')
      await this.requireCreationProvider(preparedConnection.client, provider)
      advance('configuration')
      const workingDirectory = pathToFileURL(canonical).href
      const resolved = await preparedConnection.client.request('resolveSessionConfig', { channel: 'ahp-root://', provider, workingDirectory, config: { isolation: 'folder' } })
      const config = creationConfig(resolved, provider)
      advance('validation')
      const command: CreateSessionParams = { channel: sessionId, provider, workingDirectories: [workingDirectory], config }
      let dispatched = false
      return {
        get dispatched() { return dispatched },
        create: async (authorize) => {
          if (dispatched) throw new AgentHostCreationError('Native creation cannot be replayed.')
          await authorize()
          preparedConnection.signal.throwIfAborted()
          if (preparedConnection.client.connectionState.status === 'closed') throw new AgentHostCreationError('The prepared Host connection closed before dispatch. No native create request was dispatched.')
          dispatched = true
          if (await preparedConnection.client.request('createSession', command) !== null) throw new AgentHostCreationError('The native creation acknowledgement was not recognized. Query the original operation; do not create a replacement.')
        },
        inspect: (chatId, nativeAcknowledged) => this.inspectCreatedSession(preparedConnection.client, sessionId, canonical, owner, chatId, nativeAcknowledged),
        close: preparedConnection.close,
      }
    } catch (error) {
      logAgentHostDiagnostic('creation.prepare', { traceId, status: 'error', step, elapsedMs: performance.now() - started, error, dispatched: false })
      await connection?.close()
      if (error instanceof AgentHostCreationError) throw error
      const stages: Partial<Record<NonNullable<AgentHostDiagnosticDetails['step']>, string>> = {
        configuration: 'resolving the native session configuration', root: 'checking the native provider',
      }
      const stage = stages[step] ?? 'connecting to the selected Host'
      throw new AgentHostCreationError(`Creation preparation failed while ${stage}. No native create request was dispatched.`, { cause: error })
    }
  }

  async inspectCreation(hostId: string, sessionId: string, root: string, signal: AbortSignal, chatId?: string, nativeAcknowledged = false): Promise<AgentHostCreationInspection> {
    agentHostSessionIdSchema.parse(sessionId)
    const owner = await this.creationOwner()
    if (this.codexHost && hostId === this.codexHost.hostId) {
      const connection = await this.creationClient(hostId, signal)
      try { return await this.inspectCreatedSession(connection.client, sessionId, root, owner, chatId, nativeAcknowledged) }
      finally { await connection.close() }
    }
    const endpoints = await discoverAgentHosts(this.discovery)
    const endpoint = endpoints.find((item) => item.instanceId === hostId)
      ?? (chatId ? await this.resolveEndpoint({ sessionId, chatId, owner }, endpoints, signal) : undefined)
    const connection = await this.creationClient(endpoint?.instanceId ?? hostId, signal, endpoint)
    try { return await this.inspectCreatedSession(connection.client, sessionId, root, owner, chatId, nativeAcknowledged) }
    finally { await connection.close() }
  }

  private async inspectCreatedSession(client: AhpClient, sessionId: string, root: string, owner: SessionOwner, expectedChatId?: string, nativeAcknowledged = false): Promise<AgentHostCreationInspection> {
    const result = await client.request('subscribe', { channel: sessionId })
    const parsed = creationSessionSchema.safeParse(result.snapshot?.state)
    if (result.snapshot?.resource !== sessionId || !parsed.success) throw new AgentHostCreationError('The exact native session could not be verified. No creation was replayed.')
    const state = parsed.data
    if (state.lifecycle === 'failed') return { state: 'failed', error: 'The native Host reported that session creation failed. No prompt was submitted.' }
    if (state.creationError !== undefined && state.creationError !== null) throw new AgentHostCreationError('The native session reports a creation error. It was not accepted or bound.')
    // Copilot's _reserveChatBacking defers materialization until first send; a durable create ACK permits that provisional state.
    if (state.lifecycle === 'creating' && !nativeAcknowledged) return { state: 'creating', error: 'Native lifecycle is creating, but the native create acknowledgement was not durably confirmed. The outcome remains uncertain; creation will not be replayed.' }
    await this.verifyCreationDirectory(state.workingDirectories, root)
    const chatId = expectedChatId ?? state.defaultChat
    const summary = state.chats.find((chat) => chat.resource === chatId)
    if (!chatId || !summary || summary.interactivity === 'read-only' || summary.interactivity === 'hidden') throw new AgentHostCreationError('The created session has no verified usable default chat.')
    if (summary.workingDirectories) await this.verifyCreationDirectory(summary.workingDirectories, root)
    const chatResult = await client.request('subscribe', { channel: chatId })
    const chat = creationChatSchema.extend({ turns: z.array(z.unknown()) }).safeParse(chatResult.snapshot?.state)
    if (chatResult.snapshot?.resource !== chatId || !chat.success || chat.data.resource !== chatId || chat.data.interactivity === 'read-only' || chat.data.interactivity === 'hidden') {
      throw new AgentHostCreationError('The created chat snapshot does not match the verified session chat.')
    }
    if (chat.data.workingDirectories) await this.verifyCreationDirectory(chat.data.workingDirectories, root)
    const defaultTitle = state.provider === 'codex' ? 'New Codex chat' : 'New Copilot chat'
    const session = agentHostSessionSchema.parse({ sessionId, chatId, owner, title: defaultTitle, provider: state.provider, updatedAt: chat.data.modifiedAt, canSend: true })
    // Native empty drafts are GC'd after their last subscriber leaves. Hand off before closing this probe.
    const localConnection = await this.connection({ sessionId, chatId, owner })
    const release = localConnection.retain()
    try { await localConnection.open() } finally { release() }
    return { state: 'ready', nativeLifecycle: state.lifecycle, session }
  }

  private async verifyCreationDirectory(directories: string[] | undefined, root: string): Promise<void> {
    try {
      if (directories?.length !== 1 || new URL(directories[0]).protocol !== 'file:' || await canonicalPolicyRoot(fileURLToPath(directories[0])) !== await canonicalPolicyRoot(root)) throw new Error('Mismatch.')
    } catch { throw new AgentHostCreationError('The native session working directory does not match the authorized workspace. It was not bound or recreated.') }
  }

  async list(): Promise<{ sessions: AgentHostSession[]; warnings: string[] }> {
    const owner = await this.owner()
    const skipMessage = 'Some local Agent Host sessions could not be read and were skipped.'
    const cleanupMessage = 'Some local Agent Host session subscriptions could not be released.'
    const hostMessage = `A local Agent Host could not be read. Check that it is running and supports ${agentHostProtocolDescription}.`
    const vsCodeHostsPromise = (async () => {
      const endpoints = await discoverAgentHosts(this.discovery)
      return Promise.all(endpoints.map(async (endpoint) => {
        const hostSessions: AgentHostSession[] = []
        const hostWarnings = new Set<string>()
        const abort = new AbortController()
        let client: AhpClient | undefined
        try {
          client = new AhpClient(await connectLocalAgentHost(endpoint, abort.signal), { requestTimeoutMs: 2500 })
          client.connect()
          const activeClient = client
          const initialized = await activeClient.initialize({ clientId: randomUUID(), protocolVersions: [...agentHostProtocolVersions] })
          requireAgentHostProtocolVersion(initialized.protocolVersion)
          let cursor: string | undefined
          do {
            const catalog = await activeClient.request('listSessions', { channel: 'ahp-root://', limit: 100, ...(cursor ? { cursor } : {}) })
            const supportedItems = catalog.items.filter((item) => isSupportedAgentHostProvider(item.provider))
            const batchSize = 16
            for (let offset = 0; offset < supportedItems.length && hostSessions.length < 1000; offset += batchSize) {
              const remainingBudget = 1000 - hostSessions.length
              const batch = supportedItems.slice(offset, offset + Math.min(batchSize, remainingBudget))
              const inspected = await Promise.all(batch.map(async (item) => {
                const summaryChats = (item as { chats?: unknown; modifiedAt?: unknown; createdAt?: unknown }).chats
                const summaryModifiedAt = (item as { modifiedAt?: unknown }).modifiedAt
                const summaryCreatedAt = (item as { createdAt?: unknown }).createdAt
                if (Array.isArray(summaryChats) && typeof summaryModifiedAt === 'string' && summaryModifiedAt) {
                  try {
                    const converted: AgentHostSession[] = []
                    const visibleChats: { resource?: unknown; title?: unknown; interactivity?: unknown; modifiedAt?: unknown; movable?: unknown }[] = []
                    for (const rawChat of summaryChats) {
                      if (!rawChat || typeof rawChat !== 'object') throw new Error('Invalid summary chat entry.')
                      const chat = rawChat as { resource?: unknown; title?: unknown; interactivity?: unknown; modifiedAt?: unknown; movable?: unknown }
                      if (chat.interactivity === 'hidden') continue
                      visibleChats.push(chat)
                    }
                    for (let visibleIndex = 0; visibleIndex < visibleChats.length; visibleIndex++) {
                      const chat = visibleChats[visibleIndex]
                      const updatedAt = typeof chat.modifiedAt === 'string' && chat.modifiedAt ? chat.modifiedAt : summaryModifiedAt
                      const inferredMovable = typeof chat.movable === 'boolean'
                        ? chat.movable
                        : (visibleChats.length > 1 && visibleIndex > 0 && typeof chat.resource === 'string' && !chat.resource.startsWith('ahp-chat://default/'))
                      converted.push(agentHostSessionSchema.parse({
                        sessionId: item.resource,
                        chatId: chat.resource,
                        owner,
                        title: ((typeof chat.title === 'string' && chat.title) || item.title || 'Untitled chat').slice(0, 2000),
                        provider: item.provider,
                        updatedAt,
                        ...(typeof summaryCreatedAt === 'string' && summaryCreatedAt ? { createdAt: summaryCreatedAt.slice(0, 100) } : {}),
                        canSend: chat.interactivity !== 'read-only',
                        ...(inferredMovable ? { movable: true } : {}),
                      }))
                    }
                    return { converted, skipped: false, cleanupFailed: false }
                  } catch {
                    return { converted: [] as AgentHostSession[], skipped: true, cleanupFailed: false }
                  }
                }
                let subscribed = false
                let skipped = false
                let cleanupFailed = false
                const converted: AgentHostSession[] = []
                try {
                  const result = await activeClient.request('subscribe', { channel: item.resource })
                  subscribed = true
                  const state = result.snapshot?.state as SessionState | undefined
                  if (result.snapshot?.resource !== item.resource || !isSupportedAgentHostProvider(state?.provider) || !Array.isArray(state.chats)) {
                    throw new Error('The catalog session snapshot could not be verified.')
                  }
                  for (const chat of state.chats) {
                    if (chat.interactivity === 'hidden') continue
                    converted.push(agentHostSessionSchema.parse({
                      sessionId: item.resource,
                      chatId: chat.resource,
                      owner,
                      title: (chat.title || item.title || 'Untitled chat').slice(0, 2000),
                      provider: item.provider,
                      updatedAt: chat.modifiedAt,
                      ...(typeof summaryCreatedAt === 'string' && summaryCreatedAt ? { createdAt: summaryCreatedAt.slice(0, 100) } : {}),
                      canSend: chat.interactivity !== 'read-only',
                      ...(chat.movable ? { movable: true } : {}),
                    }))
                  }
                } catch {
                  skipped = true
                  converted.length = 0
                } finally {
                  if (subscribed) {
                    try { await activeClient.unsubscribe(item.resource) }
                    catch { cleanupFailed = true }
                  }
                }
                return { converted, skipped, cleanupFailed }
              }))
              for (const entry of inspected) {
                if (entry.skipped) hostWarnings.add(skipMessage)
                if (entry.cleanupFailed) hostWarnings.add(cleanupMessage)
                for (const session of entry.converted) {
                  if (hostSessions.length < 1000) hostSessions.push(session)
                }
              }
            }
            if (catalog.nextCursor === cursor) break
            cursor = catalog.nextCursor
          } while (cursor && hostSessions.length < 1000)
        } catch {
          hostWarnings.add(hostMessage)
        } finally {
          abort.abort()
          await client?.shutdown()
        }
        return { instanceId: endpoint.instanceId, hostSessions, hostWarnings }
      }))
    })()

    const [hostResults, codexResult] = await Promise.all([
      vsCodeHostsPromise,
      this.listCodexSessions(owner),
    ])

    const nativeCodexKeys = new Set(codexResult.sessions.map((session) => agentHostKey(session)))
    if (this.codexHost) {
      for (const session of codexResult.sessions) {
        this.rememberTargetEndpoint(agentHostKey(session), this.codexHost.hostId)
      }
    }
    const sessions: AgentHostSession[] = [...codexResult.sessions]
    const sessionInstanceIds = new Map<string, string>()
    const warnings = new Set<string>(codexResult.warnings)
    for (const { instanceId, hostSessions, hostWarnings } of hostResults) {
      for (const warning of hostWarnings) warnings.add(warning)
      for (const session of hostSessions) {
        // Native CodexAhpHost owns codex:/ sessions when available; ignore duplicate VS Code scans of ~/.codex.
        const key = agentHostKey(session)
        if (nativeCodexKeys.has(key)) continue
        sessionInstanceIds.set(key, instanceId)
        if (sessions.length < 1000) sessions.push(session)
      }
    }
    const counts = new Map<string, number>()
    for (const session of sessions) counts.set(agentHostKey(session), (counts.get(agentHostKey(session)) ?? 0) + 1)
    for (const [key, count] of counts) {
      if (count > 1) {
        this.targetEndpoints.delete(key)
      } else {
        const mappedId = sessionInstanceIds.get(key)
        if (mappedId) this.rememberTargetEndpoint(key, mappedId)
      }
    }
    if ([...counts.values()].some((count) => count > 1)) warnings.add('Some chats are available on multiple local Agent Hosts. Close duplicate Hosts on the owner device before selecting those chats.')
    return { sessions: sessions.filter((session) => counts.get(agentHostKey(session)) === 1), warnings: [...warnings] }
  }

  private async listCodexSessions(owner: SessionOwner): Promise<{ sessions: AgentHostSession[]; warnings: string[] }> {
    if (!this.codexHost) return { sessions: [], warnings: [] }
    const deadline = AbortSignal.timeout(this.codexListTimeoutMs)
    const check = await abortable(this.codexHost.checkAvailability(), deadline).catch(() => undefined)
    if (!check) {
      return { sessions: [], warnings: ['Local Codex app-server sessions timed out while checking availability.'] }
    }
    if (!check.available) {
      const hasLocalSessions = await this.codexHost.hasLocalSessionFiles().catch(() => false)
      return {
        sessions: [],
        warnings: hasLocalSessions
          ? ['Found local Codex sessions in ~/.codex, but could not locate the codex executable. Install @openai/codex or set TASKCONTINUUM_CODEX_PATH.']
          : [],
      }
    }
    const sessions: AgentHostSession[] = []
    const warnings: string[] = []
    let client: AhpClient | undefined
    try {
      client = new AhpClient(this.codexHost.connectClient(), { requestTimeoutMs: this.codexListTimeoutMs })
      client.connect()
      const activeClient = client
      await abortable((async () => {
        await activeClient.initialize({ clientId: randomUUID(), protocolVersions: [...agentHostProtocolVersions] })
        let cursor: string | undefined
        do {
          const catalog = await activeClient.request('listSessions', { channel: 'ahp-root://', limit: 100, ...(cursor ? { cursor } : {}) })
          for (const item of catalog.items) {
            if (item.provider !== 'codex') continue
            const summaryChats = (item as { chats?: unknown; modifiedAt?: unknown; createdAt?: unknown }).chats
            const summaryModifiedAt = (item as { modifiedAt?: unknown }).modifiedAt
            const summaryCreatedAt = (item as { createdAt?: unknown }).createdAt
            if (!Array.isArray(summaryChats) || typeof summaryModifiedAt !== 'string') continue
            for (const rawChat of summaryChats) {
              if (!rawChat || typeof rawChat !== 'object') continue
              const chat = rawChat as { resource?: unknown; title?: unknown; interactivity?: unknown; modifiedAt?: unknown }
              if (chat.interactivity === 'hidden' || typeof chat.resource !== 'string') continue
              const updatedAt = typeof chat.modifiedAt === 'string' && chat.modifiedAt ? chat.modifiedAt : summaryModifiedAt
              sessions.push(agentHostSessionSchema.parse({
                sessionId: item.resource,
                chatId: chat.resource,
                owner,
                title: ((typeof chat.title === 'string' && chat.title) || item.title || 'Codex chat').slice(0, 2000),
                provider: 'codex',
                updatedAt,
                ...(typeof summaryCreatedAt === 'string' && summaryCreatedAt ? { createdAt: summaryCreatedAt.slice(0, 100) } : {}),
                canSend: chat.interactivity !== 'read-only',
              }))
              if (sessions.length >= 500) break
            }
            if (sessions.length >= 500) break
          }
          if (catalog.nextCursor === cursor) break
          cursor = catalog.nextCursor
        } while (cursor && sessions.length < 500)
      })(), deadline)
    } catch {
      warnings.push('Local Codex app-server sessions could not be read. Check your Codex installation or sign-in status.')
    } finally {
      await client?.shutdown()
    }
    return { sessions, warnings }
  }

  private async probeEndpoint(target: AgentHostTarget, endpoint: AgentHostEndpoint, signal: AbortSignal): Promise<boolean> {
    const probe = await this.creationClient(endpoint.instanceId, signal, endpoint)
    try {
      const { snapshot } = await probe.client.request('subscribe', { channel: target.sessionId })
      const session = snapshot?.state as SessionState | undefined
      if (snapshot?.resource !== target.sessionId || !isSupportedAgentHostProvider(session?.provider)
        || !session.chats?.some((chat) => chat.resource === target.chatId && chat.interactivity !== 'hidden')) {
        return false
      }
      const chat = await probe.client.request('subscribe', { channel: target.chatId })
      return chat.snapshot?.resource === target.chatId
    } finally {
      await probe.close()
    }
  }

  private async resolveEndpoint(target: AgentHostTarget, endpoints: AgentHostEndpoint[], signal: AbortSignal): Promise<AgentHostEndpoint> {
    const failures: unknown[] = []
    const candidates = await Promise.all(endpoints.map(async (endpoint) => {
      try {
        return (await this.probeEndpoint(target, endpoint, signal)) ? endpoint : undefined
      } catch (error) { failures.push(error); return undefined }
    }))
    signal.throwIfAborted()
    const matches = candidates.filter((endpoint) => endpoint !== undefined)
    const limit = failures.map(agentHostSizeLimit).find((error) => error !== undefined)
    if (limit) throw limit
    if (matches.length !== 1) {
      this.targetEndpoints.delete(agentHostKey(target))
      throw new Error(matches.length ? 'The original chat is available on multiple local Agent Hosts. Close duplicate Hosts on the owner device before reconnecting.'
        : 'The original chat is unavailable on the current local Agent Hosts. No replacement session was selected.')
    }
    this.rememberTargetEndpoint(agentHostKey(target), matches[0].instanceId)
    return matches[0]
  }

  private async canConnectViaCodexHost(target: AgentHostTarget, signal: AbortSignal): Promise<boolean> {
    if (!this.codexHost || !target.sessionId.startsWith('codex:/')) return false
    const check = await this.codexHost.checkAvailability()
    if (!check.available) return false
    const probe = await this.creationClient(this.codexHost.hostId, signal)
    try {
      const { snapshot } = await probe.client.request('subscribe', { channel: target.sessionId })
      const session = snapshot?.state as SessionState | undefined
      if (snapshot?.resource !== target.sessionId || session?.provider !== 'codex'
        || !session.chats?.some((chat) => chat.resource === target.chatId && chat.interactivity !== 'hidden')) {
        return false
      }
      const chat = await probe.client.request('subscribe', { channel: target.chatId })
      return chat.snapshot?.resource === target.chatId
    } catch {
      return false
    } finally {
      await probe.close()
    }
  }

  async connection(value: AgentHostTarget): Promise<AgentHostConnection> {
    const target = agentHostTargetSchema.parse(value)
    if (target.owner.clientId !== (await this.owner()).clientId) throw new Error('The Agent Host belongs to a different execution device.')
    if (this.closed) throw new Error('Agent Host registry is closed.')
    const key = agentHostKey(target)
    const pendingClose = this.closing.get(key)
    if (pendingClose) await pendingClose
    if (this.closed) throw new Error('Agent Host registry is closed.')
    let connection = this.connections.get(key)
    if (connection && !connection.isClosed) {
      this.connections.delete(key)
      this.connections.set(key, connection)
      return connection
    }
    if (connection) this.connections.delete(key)
    if (this.connections.size >= LOCAL_AGENT_HOST_LIMITS.maxConnections && !this.evictConnection()) {
      throw new Error('Agent Host connection limit reached.')
    }
    connection = new AgentHostConnection(target, this.directory, async (signal) => {
      if (this.codexHost && target.sessionId.startsWith('codex:/')) {
        const check = await this.codexHost.checkAvailability()
        if (check.available) {
          const vsEndpoints = await discoverAgentHosts(this.discovery)
          if (vsEndpoints.length === 0 || this.targetEndpoints.get(key) === this.codexHost.hostId) {
            this.rememberTargetEndpoint(key, this.codexHost.hostId)
            return this.codexHost.connectClient()
          }
          if (await this.canConnectViaCodexHost(target, signal)) {
            this.rememberTargetEndpoint(key, this.codexHost.hostId)
            return this.codexHost.connectClient()
          }
        }
      }
      const endpoints = await discoverAgentHosts(this.discovery)
      if (endpoints.length === 1) {
        this.rememberTargetEndpoint(key, endpoints[0].instanceId)
        return connectLocalAgentHost(endpoints[0], signal)
      }
      if (endpoints.length > 1) {
        const cachedId = this.targetEndpoints.get(key)
        const cachedEndpoint = cachedId ? endpoints.find((item) => item.instanceId === cachedId) : undefined
        if (cachedEndpoint) {
          try {
            if (await this.probeEndpoint(target, cachedEndpoint, signal)) {
              return connectLocalAgentHost(cachedEndpoint, signal)
            }
          } catch (error) {
            const limit = agentHostSizeLimit(error)
            if (limit) throw limit
          }
          this.targetEndpoints.delete(key)
          const remaining = endpoints.filter((item) => item.instanceId !== cachedEndpoint.instanceId)
          const endpoint = await this.resolveEndpoint(target, remaining, signal)
          return connectLocalAgentHost(endpoint, signal)
        }
      }
      const endpoint = await this.resolveEndpoint(target, endpoints, signal)
      return connectLocalAgentHost(endpoint, signal)
    }, true)
    this.connections.set(key, connection)
    return connection
  }

  private evictConnection(): boolean {
    for (const [key, existing] of this.connections) {
      if (!existing.canEvict({ protectNativeEmptySession: true })) continue
      this.connections.delete(key)
      const operation = existing.close().catch(() => undefined).finally(() => {
        if (this.closing.get(key) === operation) this.closing.delete(key)
      })
      this.closing.set(key, operation)
      return true
    }
    return false
  }

  async describe(target: AgentHostTarget): Promise<AgentHostSession> {
    const connection = await this.connection(target)
    const release = connection.retain()
    try {
      await connection.open()
      const state = connection.snapshot(target.sessionId).state as SessionState
      if (!isSupportedAgentHostProvider(state.provider)) throw new Error('This build supports Copilot and Codex Agent Host sessions only.')
      const chat = connection.view.chat!
      const summary = state.chats?.find((entry) => entry.resource === target.chatId)
      const movable = Boolean(chat.movable || summary?.movable)
      return agentHostSessionSchema.parse({
        ...target,
        title: (chat.title || state.title || 'Untitled chat').slice(0, 2000),
        provider: state.provider,
        updatedAt: chat.modifiedAt,
        canSend: chat.interactivity !== 'read-only' && chat.interactivity !== 'hidden',
        ...(movable ? { movable: true } : {}),
      })
    } finally { release() }
  }

  async promoteChat(rawTarget: AgentHostTarget, signal = AbortSignal.timeout(20_000)): Promise<AgentHostSession> {
    const target = agentHostTargetSchema.parse(rawTarget)
    const owner = await this.owner()
    if (target.owner.clientId !== owner.clientId) {
      throw new Error('The Agent Host belongs to a different execution device.')
    }
    if (target.sessionId.startsWith('codex:/')) {
      return this.describe(target)
    }
    const endpoints = await discoverAgentHosts(this.discovery)
    const endpoint = await this.resolveEndpoint(target, endpoints, signal)
    const probe = await this.creationClient(endpoint.instanceId, signal, endpoint)
    try {
      const sessionSub = await probe.client.request('subscribe', { channel: target.sessionId })
      const state = sessionSub.snapshot?.state as SessionState | undefined
      if (sessionSub.snapshot?.resource !== target.sessionId || !isSupportedAgentHostProvider(state?.provider) || !Array.isArray(state.chats)) {
        throw new Error('The source Agent Host session could not be verified.')
      }
      const chatEntry = state.chats.find((item) => item.resource === target.chatId && item.interactivity !== 'hidden')
      if (!chatEntry || chatEntry.interactivity === 'read-only') {
        throw new Error('The selected chat is unavailable or read-only.')
      }
      if (state.chats.length === 1 && !chatEntry.movable) {
        return this.describe(target)
      }
      if (chatEntry.movable === false) {
        throw new Error('This chat is the primary chat of its session and cannot be detached as an independent session. Use Fork Session instead.')
      }
      const moveRes = await probe.client.request('moveChat', {
        channel: target.chatId,
        destination: { kind: 'newSession' as never },
      }) as { session?: unknown } | undefined
      const newSessionId = agentHostSessionIdSchema.parse(moveRes?.session)
      const movedSub = await probe.client.request('subscribe', { channel: newSessionId })
      const movedState = movedSub.snapshot?.state as SessionState | undefined
      const movedChat = movedState?.chats?.find((item) => item.resource === target.chatId && item.interactivity !== 'hidden')
      if (movedSub.snapshot?.resource !== newSessionId || !movedChat) {
        throw new Error('The promoted session could not be verified on the Agent Host.')
      }
      const localConnection = await this.connection({ sessionId: newSessionId, chatId: target.chatId, owner })
      const release = localConnection.retain()
      try { await localConnection.open() } finally { release() }
      return agentHostSessionSchema.parse({
        sessionId: newSessionId,
        chatId: target.chatId,
        owner,
        title: (movedChat.title || chatEntry.title || state.title || 'Untitled chat').slice(0, 2000),
        provider: state.provider,
        updatedAt: movedChat.modifiedAt,
        canSend: movedChat.interactivity !== 'read-only',
      })
    } finally {
      await probe.close()
    }
  }

  async forkSession(
    rawSourceTarget: AgentHostTarget,
    requestedTitle?: string,
    signal = AbortSignal.timeout(30_000),
  ): Promise<AgentHostSession> {
    const sourceTarget = agentHostTargetSchema.parse(rawSourceTarget)
    const owner = await this.owner()
    if (sourceTarget.owner.clientId !== owner.clientId) {
      throw new Error('The Agent Host belongs to a different execution device.')
    }

    if (this.codexHost && await this.canConnectViaCodexHost(sourceTarget, signal)) {
      const forked = await this.codexHost.forkSession(sourceTarget.sessionId, requestedTitle, signal)
      const localConnection = await this.connection({ sessionId: forked.sessionId, chatId: forked.chatId, owner })
      const release = localConnection.retain()
      try { await localConnection.open() } finally { release() }
      return agentHostSessionSchema.parse({
        sessionId: forked.sessionId,
        chatId: forked.chatId,
        owner,
        title: forked.title,
        provider: 'codex',
        updatedAt: forked.updatedAt,
        createdAt: forked.createdAt,
        canSend: true,
      })
    }

    const endpoints = await discoverAgentHosts(this.discovery)
    const endpoint = await this.resolveEndpoint(sourceTarget, endpoints, signal)
    const probe = await this.creationClient(endpoint.instanceId, signal, endpoint)
    try {
      const [sessionSub, chatSub] = await Promise.all([
        probe.client.request('subscribe', { channel: sourceTarget.sessionId }),
        probe.client.request('subscribe', { channel: sourceTarget.chatId }),
      ])
      const sessionState = sessionSub.snapshot?.state as SessionState | undefined
      const chatState = chatSub.snapshot?.state as {
        resource?: string
        title?: string
        interactivity?: string
        modifiedAt?: string
        turns?: Array<{ id: string; state?: string }>
        turnsNextCursor?: string
        workingDirectories?: string[]
      } | undefined
      if (
        sessionSub.snapshot?.resource !== sourceTarget.sessionId
        || !isSupportedAgentHostProvider(sessionState?.provider)
        || chatSub.snapshot?.resource !== sourceTarget.chatId
        || !chatState
      ) {
        throw new Error('The source Agent Host chat could not be verified.')
      }

      const baseTitle = chatState.title || sessionState.title || 'Chat'
      const forkTitle = (requestedTitle?.trim() || `${baseTitle} (Fork)`).slice(0, 200)

      // Locate latest completed turn in the source chat (paging older history if needed).
      let turns = Array.isArray(chatState.turns) ? chatState.turns : []
      let latestCompletedTurn = [...turns].reverse().find((t) => t.state !== 'cancelled' && t.state !== 'error')
      let cursor = chatState.turnsNextCursor
      for (let page = 0; !latestCompletedTurn && cursor && page < 4; page++) {
        await probe.client.request('fetchTurns', { channel: sourceTarget.chatId, cursor })
        const refreshed = await probe.client.request('subscribe', { channel: sourceTarget.chatId })
        const refreshedChat = refreshed.snapshot?.state as typeof chatState
        turns = Array.isArray(refreshedChat?.turns) ? refreshedChat.turns : []
        latestCompletedTurn = [...turns].reverse().find((t) => t.state !== 'cancelled' && t.state !== 'error')
        if (!refreshedChat?.turnsNextCursor || refreshedChat.turnsNextCursor === cursor) break
        cursor = refreshedChat.turnsNextCursor
      }

      if (!latestCompletedTurn) {
        // Source session has 0 completed turns yet — create a fresh independent session on the same Host & working directory.
        const freshSessionId = `ahp-session:/${randomUUID()}`
        const workingDirs = chatState.workingDirectories?.length
          ? [chatState.workingDirectories[0]]
          : sessionState.workingDirectories?.length
            ? [sessionState.workingDirectories[0]]
            : undefined
        await probe.client.request('createSession', {
          channel: freshSessionId,
          provider: sessionState.provider,
          ...(workingDirs ? { workingDirectories: workingDirs } : {}),
        })
        const createdSub = await probe.client.request('subscribe', { channel: freshSessionId })
        const createdState = createdSub.snapshot?.state as SessionState | undefined
        const freshChatId = createdState?.defaultChat ?? createdState?.chats?.[0]?.resource
        if (!freshChatId) {
          throw new Error('The forked session has no default chat.')
        }
        try {
          probe.client.dispatch(freshSessionId, {
            type: 'session/titleChanged',
            title: forkTitle,
          } as never)
        } catch {
          // Best-effort title update on 0-turn session.
        }
        const now = new Date().toISOString()
        const localConnection = await this.connection({ sessionId: freshSessionId, chatId: freshChatId, owner })
        const release = localConnection.retain()
        try { await localConnection.open() } finally { release() }
        return agentHostSessionSchema.parse({
          sessionId: freshSessionId,
          chatId: freshChatId,
          owner,
          title: forkTitle,
          provider: sessionState.provider,
          updatedAt: now,
          createdAt: now,
          canSend: true,
        })
      }

      const isShapedChatUri = sourceTarget.chatId.startsWith('ahp-chat://')
      const newChatUri = isShapedChatUri
        ? `ahp-chat://${randomUUID()}/${Buffer.from(sourceTarget.sessionId, 'utf8').toString('base64url')}`
        : `ahp-chat:/${randomUUID()}`

      await probe.client.request('createChat', {
        channel: sourceTarget.sessionId,
        chat: newChatUri,
        title: forkTitle,
        source: {
          kind: 'fork' as never,
          chat: sourceTarget.chatId,
          turnId: latestCompletedTurn.id,
        },
      })

      let newSessionId: string
      try {
        const moveRes = await probe.client.request('moveChat', {
          channel: newChatUri,
          destination: { kind: 'newSession' as never },
        }) as { session?: unknown } | undefined
        newSessionId = agentHostSessionIdSchema.parse(moveRes?.session)
      } catch (error) {
        await probe.client.request('disposeChat', { channel: newChatUri }).catch(() => undefined)
        throw error
      }

      const movedSub = await probe.client.request('subscribe', { channel: newSessionId })
      const movedState = movedSub.snapshot?.state as SessionState | undefined
      const movedChat = movedState?.chats?.find((item) => item.resource === newChatUri && item.interactivity !== 'hidden')
      if (movedSub.snapshot?.resource !== newSessionId || !movedChat) {
        throw new Error('The forked independent session could not be verified on the Agent Host.')
      }

      const now = new Date().toISOString()
      const localConnection = await this.connection({ sessionId: newSessionId, chatId: newChatUri, owner })
      const release = localConnection.retain()
      try { await localConnection.open() } finally { release() }

      return agentHostSessionSchema.parse({
        sessionId: newSessionId,
        chatId: newChatUri,
        owner,
        title: (movedChat.title || forkTitle).slice(0, 2000),
        provider: sessionState.provider,
        updatedAt: movedChat.modifiedAt || now,
        createdAt: now,
        canSend: movedChat.interactivity !== 'read-only',
      })
    } finally {
      await probe.close()
    }
  }

  async disposeSession(
    rawTarget: AgentHostTarget,
    signal = AbortSignal.timeout(15_000),
    beforeCommit?: () => Promise<void>,
  ): Promise<void> {
    if (this.closed) throw new Error('Agent Host registry is closed.')
    const target = agentHostTargetSchema.parse(rawTarget)
    const owner = await this.owner()
    if (target.owner.clientId !== owner.clientId) {
      throw new Error('The Agent Host belongs to a different execution device.')
    }
    await beforeCommit?.()
    const key = agentHostKey(target)
    const closeCached = async () => {
      const existing = this.connections.get(key)
      if (!existing) return
      this.connections.delete(key)
      const closingOp = existing.close().catch(() => undefined).finally(() => {
        if (this.closing.get(key) === closingOp) this.closing.delete(key)
      })
      this.closing.set(key, closingOp)
      await closingOp
    }
    if (target.sessionId.startsWith('codex:/')) {
      if (!this.codexHost) throw new Error('Codex Agent Host is unavailable.')
      await beforeCommit?.()
      await closeCached()
      await this.codexHost.disposeSession(target.sessionId, signal)
      return
    }
    const endpoints = await discoverAgentHosts(this.discovery)
    const endpoint = await this.resolveEndpoint(target, endpoints, signal)
    const probe = await this.creationClient(endpoint.instanceId, signal, endpoint)
    try {
      const sessionSub = await probe.client.request('subscribe', { channel: target.sessionId })
      const state = sessionSub.snapshot?.state as SessionState | undefined
      if (
        sessionSub.snapshot?.resource !== target.sessionId
        || !isSupportedAgentHostProvider(state?.provider)
        || !Array.isArray(state?.chats)
        || !state.chats.some((item) => item.resource === target.chatId)
      ) {
        throw new Error('The Agent Host session snapshot is incomplete; refusing to dispose session.')
      }
      // Only dispose the entire session when a fresh snapshot proves target.chatId is the sole chat (including hidden chats).
      const isSoleChatInSession = state.chats.length === 1 && state.chats[0].resource === target.chatId
      await beforeCommit?.()
      await closeCached()
      if (isSoleChatInSession) {
        await probe.client.request('disposeSession', { channel: target.sessionId })
      } else {
        await probe.client.request('disposeChat', { channel: target.chatId })
      }
    } finally {
      await probe.close()
    }
  }

  wakeAll(): void {
    if (this.closed) return
    for (const connection of this.connections.values()) {
      connection.wake()
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const active = [...this.connections.values()]
    this.connections.clear()
    await Promise.allSettled([...active.map((connection) => connection.close()), ...this.closing.values(), this.codexHost?.close()])
  }
}