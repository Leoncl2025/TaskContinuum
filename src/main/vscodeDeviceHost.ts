import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { z } from 'zod'
import { readJsonBounded, writeJsonAtomic } from './shared/storage'
import { abortable } from './shared/abortable'
import { remoteClientSchema } from './vscodeRemoteProtocol'
import { sshPublicKeySchema } from './devTunnel/protocol'
import { DeviceRequestError } from './vscodeDeviceHttp'
import { attachAgentHostGateway } from './agentHostGateway'
import type { TaskContinuumAgentHostTools } from './taskContinuumAgentHostTools'
import type { AgentHostAccess } from './agentHostGateway'
import type { AgentHostSession, AgentHostTarget } from '../shared/agentHost'
import type { AgentHostRegistry } from './agentHostRegistry'
import { agentHostKey, agentHostSessionSchema, agentHostTargetSchema } from './agentHostProtocol'
import { AgentHostCreationRequestError, AgentHostCreationService, agentHostCreationWorkspaceId, describeAgentHostCreationWorkspace } from './agentHostCreationService'
import { agentHostCreateCommandSchema, agentHostCreationBindSchema, agentHostCreationLookupSchema, agentHostWorkerCatalogSchema, creationTaskIdSchema } from './agentHostCreationProtocol'
import { canonicalPolicyRoot, recordLocalLink } from './linkedSessionPolicy'
import { bindRepositoryAgentHostCreation, readRepositorySessionLinks } from './repositorySessionLinks'
import { taskSessionLinks } from '../shared/sessionBindings'
import type { AgentHostCreationWorkspace } from '../shared/agentHostCreation'
import type { FileTransferSource } from './fileTransferSource'
import { chunkRequestSchema, exportRequestSchema, FileTransferError, transferFailure, transferLookupSchema } from '../shared/fileTransfer'
import { FileTransferBudget } from './fileTransferBudget'
import { DEVICE_TRUST_LIMITS, PRIVATE_DEVICE_LIFETIME_MS, PRIVATE_DEVICE_RENEWAL_MS } from '../shared/deviceTrust'
import type { AgentHostAuthorizationLease } from './agentHostAuthorization'
import type { DesktopOperations } from './desktopOperations'
import { DesktopOperationUnavailableError } from './desktopOperations'
import { groupSessionIdSchema } from '../shared/groupSessions'
import type { GroupSessionId, GroupSessionMessage } from '../shared/groupSessions'

const workspacePolicySchema = z.object({ root: z.string().min(1), canSend: z.boolean() }).strict()
const pairingSchema = z.object({ id: z.uuid(), participant: remoteClientSchema, publicKey: sshPublicKeySchema,
  token: z.string().regex(/^[a-zA-Z0-9_-]{43}$/), expiresAt: z.iso.datetime(),
  meshTrusted: z.boolean().optional(),
  // Preserve retired grants as opaque data, never as authorization or session discovery.
  sessions: z.array(z.unknown()).max(32).optional(),
  workspaces: z.array(workspacePolicySchema).max(DEVICE_TRUST_LIMITS.workspaces).default([]),
}).strict()
const stateSchema = z.object({ ownerId: z.uuid(), port: z.number().int().min(1024).max(65535).optional(), pairs: z.array(pairingSchema).max(DEVICE_TRUST_LIMITS.devices) }).strict()
export { stateSchema as deviceHostStateSchema }
type Pairing = z.infer<typeof pairingSchema>
export interface DeviceProtector {
  available(): boolean | Promise<boolean>
  encrypt(value: string): Buffer | Promise<Buffer>
  decrypt(value: Buffer): string | Promise<string>
}

export class VSCodeDeviceHost {
  private state?: z.infer<typeof stateSchema>
  private server?: ReturnType<typeof createServer>
  private starting?: Promise<number>
  private writing: Promise<unknown> = Promise.resolve()
  private loading?: Promise<void>
  private closed = false
  private abort = new AbortController()
  private agentHosts?: {
    registry: AgentHostRegistry
    linked(root: string): Promise<AgentHostTarget[]>
    access?(root: string): Promise<AgentHostAuthorizationLease>
    nativeTools?: TaskContinuumAgentHostTools
  }
  private agentHostGateway?: ReturnType<typeof attachAgentHostGateway>
  private agentHostCreations?: AgentHostCreationService
  private fileSource?: FileTransferSource
  private fileBudget = new FileTransferBudget()
  private groupSessionReader?: (root: string, groupId: GroupSessionId) => Promise<GroupSessionMessage[] | undefined>
  private meshGroupSessionReader?: (groupId: GroupSessionId) => Promise<GroupSessionMessage[] | undefined>
  private meshWorkspaceProvisioner?: (taskId?: string) => Promise<string>

  constructor(private readonly directory: string, private readonly protector: DeviceProtector, private readonly operations?: DesktopOperations) {}

  get hasActiveWork(): boolean { return !!this.agentHostCreations?.hasActiveWork || !!this.agentHostGateway?.hasActiveWork() }

  setGroupSessionReader(
    reader: (root: string, groupId: GroupSessionId) => Promise<GroupSessionMessage[] | undefined>,
    meshReader?: (groupId: GroupSessionId) => Promise<GroupSessionMessage[] | undefined>,
  ): void {
    this.groupSessionReader = reader
    this.meshGroupSessionReader = meshReader
  }

  setMeshWorkspaceProvisioner(provisioner: (taskId?: string) => Promise<string>): void {
    this.meshWorkspaceProvisioner = provisioner
  }

  setFileTransferSource(source: FileTransferSource, budget = new FileTransferBudget()): void {
    if (this.server) throw new Error('File transfers must be configured before device publication.')
    this.fileSource = source
    this.fileBudget = budget
  }

  setAgentHostAccess(registry: AgentHostRegistry, linked: (root: string) => Promise<AgentHostTarget[]>,
    authorizeLocal?: (ownerId: string, workspaceId: string) => Promise<string>, access?: (root: string) => Promise<AgentHostAuthorizationLease>,
    nativeTools?: TaskContinuumAgentHostTools): void {
    if (this.server) throw new Error('Agent Host access must be configured before device publication.')
    this.agentHosts = { registry, linked, access, nativeTools }
    this.agentHostCreations = new AgentHostCreationService(this.directory, registry, (pairId, workspaceId) => this.authorizedCreationWorkspace(pairId, workspaceId), authorizeLocal)
  }

  // Share reservations so local and incoming remote requests cannot race for the same task.
  get taskCreationService(): AgentHostCreationService {
    if (this.closed || !this.agentHostCreations) throw new Error('The task creation service is unavailable.')
    return this.agentHostCreations
  }

  private async authorizedCreationWorkspace(pairId: string, workspaceId: string): Promise<string> {
    await this.load()
    await this.writing
    const pair = this.state!.pairs.find((item) => item.id === pairId)
    if (this.closed || !pair || !this.permitted(pairId) || !this.agentHosts) throw new AgentHostCreationRequestError(403, 'The original device pairing is unavailable, revoked, or expired.')
    for (const policy of pair.workspaces) {
      if (!policy.canSend) continue
      let canonical: string
      try {
        canonical = await canonicalPolicyRoot(policy.root)
        if (await agentHostCreationWorkspaceId(canonical) !== workspaceId) continue
      } catch { continue }
      await this.writing
      const current = this.state!.pairs.find((item) => item.id === pairId)
      if (this.closed || !this.permitted(pairId) || !current?.workspaces.some((item) => item.root === policy.root && item.canSend)) throw new AgentHostCreationRequestError(403, 'Workspace send permission changed.')
      return canonical
    }
    if (pair.meshTrusted && this.meshWorkspaceProvisioner) {
      const meshRoot = await canonicalPolicyRoot(await this.meshWorkspaceProvisioner())
      if (await agentHostCreationWorkspaceId(meshRoot) === workspaceId) {
        await this.writing
        const current = this.state!.pairs.find((item) => item.id === pairId)
        if (this.closed || !this.permitted(pairId) || !current?.meshTrusted) {
          throw new AgentHostCreationRequestError(403, 'Mesh send permission changed.')
        }
        return meshRoot
      }
    }
    throw new AgentHostCreationRequestError(403, 'The paired workspace does not currently grant send permission.')
  }

  private parseCallerProviders(headerValue: string | string[] | undefined): Set<string> {
    if (!headerValue) return new Set(['copilotcli'])
    const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue
    const parsed = raw.split(',').map((item) => item.trim()).filter(Boolean)
    return parsed.length > 0 ? new Set(parsed) : new Set(['copilotcli'])
  }

  private async agentHostWorkers(pair: Pairing, taskId: string, callerProviders: Set<string> = new Set(['copilotcli', 'codex'])) {
    if (!this.agentHosts || !this.agentHostCreations) throw new DeviceRequestError(404, true)
    await this.agentHostCreations.checkReady()
    const policies = JSON.stringify({ workspaces: pair.workspaces, meshTrusted: pair.meshTrusted })
    const workspaces: AgentHostCreationWorkspace[] = []
    for (const policy of pair.workspaces) {
      const workspace = await describeAgentHostCreationWorkspace(policy.root, taskId, policy.canSend)
      if (workspaces.some((existing) => existing.id === workspace.id)) continue
      workspaces.push(workspace)
    }
    if (pair.meshTrusted && this.meshWorkspaceProvisioner && !workspaces.some((w) => w.canSend && (w.taskState === 'available' || w.taskState === 'bound'))) {
      try {
        const meshRoot = await this.meshWorkspaceProvisioner(taskId)
        const meshWs = await describeAgentHostCreationWorkspace(meshRoot, taskId, true)
        if (!workspaces.some((existing) => existing.id === meshWs.id)) {
          workspaces.push(meshWs)
        }
      } catch {
        // Ignore provisioning error and return available workspaces.
      }
    }
    const rawHosts = await this.agentHosts.registry.creationHosts(AbortSignal.any([this.abort.signal, AbortSignal.timeout(8000)]))
    const supportsMultiProvider = callerProviders.has('codex')
    const hosts = supportsMultiProvider
      ? rawHosts.filter((host) => {
          const advertised = host.providers ?? (host.provider ? [host.provider] : ['copilotcli'])
          return advertised.some((provider) => callerProviders.has(provider))
        })
      : rawHosts
          .filter((host) => {
            const advertised = host.providers ?? (host.provider ? [host.provider] : ['copilotcli'])
            return advertised.includes('copilotcli')
          })
          .map((host) => ({
            hostId: host.hostId,
            name: host.name,
            available: host.available,
            ...(host.error !== undefined ? { error: host.error } : {}),
          }))
    const owner = await this.agentHosts.registry.creationOwner()
    await this.writing
    const current = this.state!.pairs.find((item) => item.id === pair.id)
    if (this.closed || !current || !this.permitted(pair.id) || JSON.stringify({ workspaces: current.workspaces, meshTrusted: current.meshTrusted }) !== policies) throw new AgentHostCreationRequestError(403, 'The device pairing or authorized workspace policy changed.')
    return agentHostWorkerCatalogSchema.parse({ ownerId: this.state!.ownerId, deviceId: pair.id, owner, hosts, workspaces })
  }

  private async authorizedAgentHost(token: string, target: AgentHostTarget, send: boolean): Promise<AgentHostAccess> {
    await this.load()
    const pair = this.state!.pairs.find((item) => Buffer.byteLength(token) === Buffer.byteLength(item.token) && timingSafeEqual(Buffer.from(token), Buffer.from(item.token)))
    if (!pair || !this.permitted(pair.id) || !this.agentHosts) throw new Error('Device access is unavailable.')
    const policy = JSON.stringify(pair.workspaces)
    let scopeError: unknown
    for (const workspace of pair.workspaces) {
      if (send && !workspace.canSend) continue
      let linked: AgentHostTarget[]
      let lease: AgentHostAuthorizationLease | undefined
      try {
        lease = await this.agentHosts.access?.(workspace.root)
        linked = lease ? lease.localTargets : await this.agentHosts.linked(workspace.root)
      } catch (error) { scopeError = error; continue }
      if (!linked.some((item) => agentHostKey(item) === agentHostKey(target))) continue
      const current = this.state!.pairs.find((item) => item.id === pair.id)
      if (!current || !this.permitted(pair.id) || JSON.stringify(current.workspaces) !== policy) throw new Error('Device policy changed.')
      const actor = JSON.stringify(pair.participant)
      const authority = this.agentHosts
      const binding = lease
      const taskIds = lease?.localTaskLinks
        ?.filter((entry) => agentHostKey(entry.target) === agentHostKey(target))
        .map((entry) => entry.taskId)
      return { canSend: workspace.canSend, actor: pair.participant, ...(taskIds ? { taskIds } : {}), ...(binding ? {
        canReferenceSource: (source) => {
          const targets = source.owner.clientId === binding.owner.clientId ? binding.localTargets : binding.targets
          return targets.some((item) => agentHostKey(item) === agentHostKey(source))
        },
        current: () => {
          const current = this.state?.pairs.find((item) => item.id === pair.id)
          return !this.closed && this.agentHosts === authority && !!current && current.token === token
            && this.permitted(pair.id) && JSON.stringify(current.workspaces) === policy
            && JSON.stringify(current.participant) === actor && binding.current()
        },
      } : {}) }
    }
    if (pair.meshTrusted) {
      const localOwner = await this.agentHosts.registry.creationOwner()
      if (target.owner.clientId === localOwner.clientId) {
        await this.writing
        const current = this.state!.pairs.find((item) => item.id === pair.id)
        if (!current || !this.permitted(pair.id) || !current.meshTrusted) {
          throw new Error('Device mesh policy changed.')
        }
        const actor = JSON.stringify(pair.participant)
        const authority = this.agentHosts
        return {
          canSend: true,
          actor: pair.participant,
          canReferenceSource: () => true,
          current: () => {
            const latest = this.state?.pairs.find((item) => item.id === pair.id)
            return !this.closed
              && this.agentHosts === authority
              && !!latest
              && latest.token === token
              && this.permitted(pair.id)
              && latest.meshTrusted === true
              && JSON.stringify(latest.participant) === actor
          },
        }
      }
    }
    throw new Error('The exact Agent Host chat has not been locally confirmed for an available workspace.', { cause: scopeError })
  }

  private async agentHostCatalog(pair: Pairing, callerProviders: Set<string> = new Set(['copilotcli', 'codex'])) {
    if (!this.agentHosts) throw new DeviceRequestError(404)
    const uniqueTargets = new Map<string, AgentHostTarget>()
    for (const workspace of pair.workspaces) {
      for (const target of await this.agentHosts.linked(workspace.root).catch(() => [])) {
        const inferredProvider = target.sessionId.startsWith('codex:/')
          ? 'codex'
          : target.sessionId.startsWith('copilotcli:/')
            ? 'copilotcli'
            : undefined
        if (inferredProvider && !callerProviders.has(inferredProvider)) continue
        const key = agentHostKey(target)
        if (!uniqueTargets.has(key)) uniqueTargets.set(key, target)
      }
    }
    const described = await Promise.all([...uniqueTargets.values()].map(async (target) => {
      try {
        await this.authorizedAgentHost(pair.token, target, false)
        const description = await abortable(
          this.agentHosts!.registry.describe(target),
          AbortSignal.any([this.abort.signal, AbortSignal.timeout(2500)]),
        )
        if (!callerProviders.has(description.provider)) return undefined
        const access = await this.authorizedAgentHost(pair.token, target, false)
        return { ...description, canSend: access.canSend && description.canSend }
      } catch {
        return undefined
      }
    }))
    const byKey = new Map<string, AgentHostSession>()
    for (const item of described) {
      if (item) byKey.set(agentHostKey(item), item)
    }
    if (pair.meshTrusted) {
      const localList = await this.agentHosts.registry.list().catch(() => ({ sessions: [] as AgentHostSession[], warnings: [] }))
      await this.writing
      const current = this.state?.pairs.find((item) => item.id === pair.id)
      if (!this.closed && current && this.permitted(pair.id) && current.meshTrusted) {
        for (const session of localList.sessions) {
          if (!callerProviders.has(session.provider)) continue
          const key = agentHostKey(session)
          if (!byKey.has(key)) byKey.set(key, session)
        }
      }
    }
    return { ownerId: this.state!.ownerId, deviceId: pair.id, sessions: [...byKey.values()] }
  }

  private async forkOrPromoteForPair(
    pair: Pairing,
    mode: 'fork' | 'promote',
    target: AgentHostTarget,
    taskId: string,
    title?: string,
  ): Promise<AgentHostSession> {
    if (!this.agentHosts) throw new DeviceRequestError(404)
    const policySnapshot = JSON.stringify({ workspaces: pair.workspaces, meshTrusted: pair.meshTrusted })
    let authorizedRoot: string | undefined
    for (const workspace of pair.workspaces) {
      if (!workspace.canSend) continue
      let linked: AgentHostTarget[]
      try {
        const lease = await this.agentHosts.access?.(workspace.root)
        linked = lease ? lease.localTargets : await this.agentHosts.linked(workspace.root)
      } catch {
        continue
      }
      const matches = mode === 'fork'
        ? linked.some((item) => agentHostKey(item) === agentHostKey(target))
        : linked.some((item) => item.owner.clientId === target.owner.clientId && item.sessionId === target.sessionId)
      if (!matches) continue
      authorizedRoot = await canonicalPolicyRoot(workspace.root)
      break
    }
    let authorizedViaMesh = false
    if (!authorizedRoot && pair.meshTrusted) {
      const localOwner = await this.agentHosts.registry.creationOwner()
      if (target.owner.clientId === localOwner.clientId) {
        authorizedViaMesh = true
      }
    }
    if (!authorizedRoot && !authorizedViaMesh) {
      throw new AgentHostCreationRequestError(403, 'The paired workspace does not grant send permission for this session.')
    }

    const created = mode === 'fork'
      ? await this.agentHosts.registry.forkSession(target, title, AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]))
      : await this.agentHosts.registry.promoteChat(target, AbortSignal.any([this.abort.signal, AbortSignal.timeout(20_000)]))

    await this.load()
    const current = this.state!.pairs.find((item) => item.id === pair.id)
    if (this.closed || !current || !this.permitted(pair.id) || JSON.stringify({ workspaces: current.workspaces, meshTrusted: current.meshTrusted }) !== policySnapshot) {
      throw new AgentHostCreationRequestError(403, 'The device pairing or workspace policy changed.')
    }

    if (authorizedRoot) {
      const createdTarget = agentHostTargetSchema.parse({
        sessionId: created.sessionId,
        chatId: created.chatId,
        owner: created.owner,
      })
      const before = await readRepositorySessionLinks(authorizedRoot)
      await bindRepositoryAgentHostCreation(authorizedRoot, taskId, createdTarget, before.revision)
      const after = await readRepositorySessionLinks(authorizedRoot)
      const boundLink = taskSessionLinks(after.document.bindings, taskId).find((item) => agentHostKey(item) === agentHostKey(createdTarget))
      if (boundLink) {
        await recordLocalLink(this.directory, authorizedRoot, taskId, boundLink, created.owner)
      }
    }
    return agentHostSessionSchema.parse(created)
  }

  private async disposeForPair(pair: Pairing, target: AgentHostTarget): Promise<{ ok: true }> {
    if (!this.agentHosts) throw new DeviceRequestError(404)
    let access: Awaited<ReturnType<typeof this.authorizedAgentHost>>
    try {
      access = await this.authorizedAgentHost(pair.token, target, true)
    } catch {
      throw new AgentHostCreationRequestError(403, 'The paired workspace does not grant send permission for this session.')
    }
    const reverifyBeforeCommit = async () => {
      if (access.current && !access.current()) {
        throw new AgentHostCreationRequestError(403, 'Session disposal authorization was revoked before completion.')
      }
      try {
        const fresh = await this.authorizedAgentHost(pair.token, target, true)
        if (fresh.current && !fresh.current()) {
          throw new Error('Authorization revoked.')
        }
      } catch {
        throw new AgentHostCreationRequestError(403, 'Session disposal authorization was revoked before completion.')
      }
    }
    await this.agentHosts.registry.disposeSession(
      target,
      AbortSignal.any([this.abort.signal, AbortSignal.timeout(15_000)]),
      reverifyBeforeCommit,
    )
    return { ok: true }
  }

  private async load(): Promise<void> {
    this.loading ??= (async () => {
      if (!await this.protector.available()) throw new Error('Secure storage is required for device pairing.')
      try {
        const encrypted = z.object({ encrypted: z.string().max(4 * 1024 * 1024) }).strict().parse(await readJsonBounded(join(this.directory, 'remote-vscode-device-host.json'), 5 * 1024 * 1024))
        this.state = stateSchema.parse(JSON.parse(await this.protector.decrypt(Buffer.from(encrypted.encrypted, 'base64'))))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Device pairing storage is unreadable. It was not replaced.')
        this.state = { ownerId: randomUUID(), pairs: [] }
      }
    })()
    return this.loading
  }

  private async update<Result>(action: (state: z.infer<typeof stateSchema>) => Result): Promise<Result> {
    const operation = this.writing.then(async () => {
      await this.load()
      if (this.closed) throw new Error('Device host is closed.')
      const next = structuredClone(this.state!)
      const result = action(next)
      stateSchema.parse(next)
      await writeJsonAtomic(join(this.directory, 'remote-vscode-device-host.json'), { encrypted: (await this.protector.encrypt(JSON.stringify(next))).toString('base64') })
      this.state = next
      return result
    })
    this.writing = operation.catch(() => undefined)
    return operation
  }

  async pair(participant: Pairing['participant'], publicKey: string, renew = false): Promise<Pairing> {
    remoteClientSchema.parse(participant)
    sshPublicKeySchema.parse(publicKey)
    let renewed = false
    const pair = await this.update((state) => {
      const existing = state.pairs.find((pair) => pair.participant.clientId === participant.clientId)
      if (existing) {
        if (existing.publicKey !== publicKey || JSON.stringify(existing.participant) !== JSON.stringify(participant)) throw new Error('The paired device identity changed. Revoke it before pairing again.')
        if (renew && Date.parse(existing.expiresAt) <= Date.now() + PRIVATE_DEVICE_RENEWAL_MS) {
          existing.token = randomBytes(32).toString('base64url')
          existing.expiresAt = new Date(Date.now() + PRIVATE_DEVICE_LIFETIME_MS).toISOString()
          renewed = true
        }
        if (Date.parse(existing.expiresAt) <= Date.now()) throw new Error('The device pairing expired. Revoke it before pairing again.')
        return structuredClone(existing)
      }
      if (state.pairs.length >= DEVICE_TRUST_LIMITS.devices) throw new Error('Device pairing limit reached.')
      const pair: Pairing = { id: randomUUID(), participant, publicKey, token: randomBytes(32).toString('base64url'), expiresAt: new Date(Date.now() + PRIVATE_DEVICE_LIFETIME_MS).toISOString(), workspaces: [] }
      state.pairs.push(pair)
      return structuredClone(pair)
    })
    if (renewed) this.agentHostGateway?.revalidate()
    return pair
  }

  async list(): Promise<Pairing[]> { await this.load(); return structuredClone(this.state!.pairs) }
  async ownerId(): Promise<string> { await this.load(); return this.state!.ownerId }
  async setMeshTrust(id: string, meshTrusted: boolean): Promise<void> {
    await this.update((state) => {
      const pair = state.pairs.find((item) => item.id === id)
      if (!pair) throw new Error('Device not paired.')
      if (meshTrusted) pair.meshTrusted = true
      else delete pair.meshTrusted
    })
    this.agentHostGateway?.revalidate()
  }

  async setWorkspace(id: string, root: string, permission: boolean | null): Promise<void> {
    const originalRoot = root
    root = permission === null ? await canonicalPolicyRoot(root).catch(() => process.platform === 'win32' ? root.toLowerCase() : root) : await canonicalPolicyRoot(root)
    await this.update((state) => {
      const pair = state.pairs.find((item) => item.id === id)
      if (!pair) throw new Error('Device not paired.')
      pair.workspaces = pair.workspaces.filter((item) => item.root !== root && item.root !== originalRoot)
      if (permission !== null) pair.workspaces.push(workspacePolicySchema.parse({ root, canSend: permission }))
    })
    this.agentHostGateway?.revalidate()
  }
  async revoke(id: string): Promise<void> {
    await this.update((state) => { state.pairs = state.pairs.filter((pair) => pair.id !== id) })
    this.agentHostGateway?.revalidate()
  }
  private permitted(id: string): boolean {
    const pair = this.state?.pairs.find((item) => item.id === id)
    return !this.closed && !!pair && Date.parse(pair.expiresAt) > Date.now()
  }

  private async peerGroupSessionMessages(
    pair: Pairing,
    groupId: GroupSessionId,
    options: { afterMessageId?: string; maxPageBytes?: number } = {},
  ): Promise<{
    ownerId: string
    deviceId: string
    groupId: GroupSessionId
    messages: GroupSessionMessage[]
    nextAfterMessageId?: string
  }> {
    const empty = { ownerId: this.state!.ownerId, deviceId: pair.id, groupId, messages: [] as GroupSessionMessage[] }
    if (!this.groupSessionReader && !this.meshGroupSessionReader) return empty
    if (!pair.workspaces.length && !pair.meshTrusted) return empty
    let foundFromMesh: GroupSessionMessage[] | undefined
    if (pair.meshTrusted && this.meshGroupSessionReader) {
      foundFromMesh = await this.meshGroupSessionReader(groupId).catch(() => undefined)
      if (foundFromMesh?.length) {
        await this.writing
        const current = this.state?.pairs.find((item) => item.id === pair.id)
        if (this.closed || !current || !this.permitted(pair.id) || !current.meshTrusted) {
          throw new DeviceRequestError(403)
        }
      }
    }
    for (const workspace of pair.workspaces.length ? pair.workspaces : (foundFromMesh?.length ? [{ root: '__mesh__', canSend: true }] : [])) {
      let found: GroupSessionMessage[] | undefined
      try {
        found = workspace.root === '__mesh__' ? foundFromMesh : await this.groupSessionReader?.(workspace.root, groupId)
      } catch {
        continue
      }
      if (!found?.length) continue
      await this.writing
      const current = this.state?.pairs.find((item) => item.id === pair.id)
      if (this.closed || !current || !this.permitted(pair.id) || (workspace.root === '__mesh__' ? !current.meshTrusted : !current.workspaces.some((item) => item.root === workspace.root))) {
        throw new DeviceRequestError(403)
      }

      const paginated = options.maxPageBytes !== undefined || options.afterMessageId !== undefined
      if (!paginated) {
        // Rolling-upgrade compatibility for older 4 MiB strict clients sending `{ groupId }` only.
        const legacyMaxBytes = 3_500_000
        const legacyItems = structuredClone(found)
        const buildLegacy = (items: GroupSessionMessage[]) => ({
          ownerId: this.state!.ownerId,
          deviceId: pair.id,
          groupId,
          messages: items,
        })
        if (Buffer.byteLength(JSON.stringify(buildLegacy(legacyItems)), 'utf8') > legacyMaxBytes) {
          for (let i = 0; i < legacyItems.length; i++) {
            const msg = legacyItems[i]
            if (!msg.images?.length) continue
            if (!msg.text.trim()) {
              msg.text = `[Attached ${msg.images.length} image${msg.images.length === 1 ? '' : 's'}: ${msg.images.map((img) => img.name).join(', ')}]`
            }
            delete msg.images
            if (Buffer.byteLength(JSON.stringify(buildLegacy(legacyItems)), 'utf8') <= legacyMaxBytes) break
          }
        }
        while (legacyItems.length > 1 && Buffer.byteLength(JSON.stringify(buildLegacy(legacyItems)), 'utf8') > legacyMaxBytes) {
          legacyItems.shift()
        }
        return buildLegacy(legacyItems)
      }

      const anchorIndex = options.afterMessageId
        ? found.findIndex((msg) => msg.id === options.afterMessageId)
        : -1
      const startIndex = anchorIndex >= 0 ? anchorIndex + 1 : 0
      if (startIndex >= found.length) return empty

      const pageBudget = Math.min(options.maxPageBytes ?? 16 * 1024 * 1024, 16 * 1024 * 1024)
      const page: GroupSessionMessage[] = []
      let usedBytes = 256
      let endIndex = startIndex
      for (let i = startIndex; i < found.length; i++) {
        const item = structuredClone(found[i])
        const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2
        if (page.length > 0 && usedBytes + itemBytes > pageBudget) {
          break
        }
        page.push(item)
        usedBytes += itemBytes
        endIndex = i + 1
      }
      const lastItem = page.at(-1)
      return {
        ownerId: this.state!.ownerId,
        deviceId: pair.id,
        groupId,
        messages: page,
        ...(endIndex < found.length && lastItem ? { nextAfterMessageId: lastItem.id } : {}),
      }
    }
    return empty
  }

  private async fileRequest(request: IncomingMessage, response: ServerResponse, pair: Pairing): Promise<void> {
    if (!this.fileSource) throw new FileTransferError('UNSUPPORTED', 'Update Task Continuum on the source device to enable file transfers.')
    const source = this.fileSource
    let release: (() => void) | undefined
    const abort = new AbortController()
    const disconnected = () => { if (!response.writableFinished) abort.abort() }
    request.once('aborted', disconnected)
    response.once('close', disconnected)
    const signal = AbortSignal.any([this.abort.signal, abort.signal])
    const authorize = async () => {
      signal.throwIfAborted()
      await this.writing
      const current = this.state?.pairs.find((item) => item.id === pair.id)
      if (!current || current.token !== pair.token || !this.permitted(pair.id) || (!current.workspaces.length && !current.meshTrusted)) {
        throw new FileTransferError('ACCESS_DENIED', 'The trusted device pairing is unavailable, revoked or expired.')
      }
    }
    try {
      await authorize()
      const body = await this.body(request, 64 * 1024)
      await authorize()
      if (request.url === '/device/files/prepare' || request.url === '/device/files/chunk') release = this.fileBudget.acquire(pair.participant.clientId)
      let result: unknown
      if (request.url === '/device/files/capabilities') {
        z.object({}).strict().parse(body)
        result = { protocolVersion: 1, ownerId: this.state!.ownerId, pairId: pair.id }
      } else if (request.url === '/device/files/prepare') result = await source.prepare(pair.id, exportRequestSchema.parse(body), authorize, signal)
      else if (request.url === '/device/files/chunk') {
        const value = chunkRequestSchema.parse(body)
        result = await source.chunk(pair.id, value.transferId, value.fileId, value.offset, authorize, signal)
      } else if (request.url === '/device/files/release') {
        await source.release(pair.id, transferLookupSchema.parse(body).transferId, authorize)
        result = {}
      } else throw new FileTransferError('NOT_FOUND', 'File transfer operation not found.')
      await authorize()
      if (Buffer.isBuffer(result)) response.setHeader('Content-Type', 'application/octet-stream')
      else response.setHeader('Content-Type', 'application/json')
      response.setHeader('Cache-Control', 'no-store')
      await new Promise<void>((resolve, reject) => {
        const finished = () => { cleanup(); resolve() }
        const interrupted = () => { cleanup(); reject(new FileTransferError('UNAVAILABLE', 'File transfer connection closed before delivery.')) }
        const cleanup = () => { response.off('finish', finished); response.off('close', interrupted); response.off('error', interrupted) }
        response.once('finish', finished)
        response.once('close', interrupted)
        response.once('error', interrupted)
        response.end(Buffer.isBuffer(result) ? result : JSON.stringify(result))
      })
    } finally {
      release?.()
      request.off('aborted', disconnected)
      response.off('close', disconnected)
    }
  }

  async start(): Promise<number> {
    if (this.closed) throw new Error('Device host is closed.')
    this.starting ??= (async () => {
      await this.load()
      const server = createServer((request, response) => {
        const operation = async () => {
          if (request.method !== 'POST' || request.headers.origin || request.headers.host !== `127.0.0.1:${this.state!.port}`) { response.writeHead(403).end(); return }
          const bearer = request.headers.authorization?.replace(/^Bearer /, '') ?? ''
          let pair = this.state!.pairs.find((item) => Buffer.byteLength(bearer) === Buffer.byteLength(item.token) && timingSafeEqual(Buffer.from(bearer), Buffer.from(item.token)))
          if (!pair || !this.permitted(pair.id)) { response.writeHead(403).end(); return }
          if (request.url?.startsWith('/device/files/')) {
            await this.fileRequest(request, response, pair)
            return
          }
          const body = await this.body(request)
          const creationRoute = ['/device/agent-host/workers', '/device/agent-host/create', '/device/agent-host/creation-status', '/device/agent-host/creation-bind', '/device/agent-host/creation-abandon'].includes(request.url ?? '')
          pair = this.state!.pairs.find((item) => item.id === pair!.id)
          if (!pair) { response.writeHead(403).end(); return }
          if (!this.permitted(pair.id)) { response.writeHead(403).end(); return }
          const callerProviders = this.parseCallerProviders(request.headers['x-taskcontinuum-agent-providers'])
          let result: unknown
          if (creationRoute) {
            if (!this.agentHostCreations) throw new DeviceRequestError(404, true)
            if (request.url === '/device/agent-host/workers') result = await this.agentHostWorkers(pair, z.object({ taskId: creationTaskIdSchema }).strict().parse(body).taskId, callerProviders)
            else if (request.url === '/device/agent-host/create') result = await this.agentHostCreations.begin(pair.id, agentHostCreateCommandSchema.parse(body))
            else if (request.url === '/device/agent-host/creation-status') result = await this.agentHostCreations.status(pair.id, agentHostCreationLookupSchema.parse(body))
            else if (request.url === '/device/agent-host/creation-abandon') result = await this.agentHostCreations.abandon(pair.id, agentHostCreateCommandSchema.parse(body))
            else result = await this.agentHostCreations.bind(pair.id, agentHostCreationBindSchema.parse(body))
          } else if (request.url === '/device/identity') {
            z.object({}).strict().parse(body)
            result = { ownerId: this.state!.ownerId, deviceId: pair.id }
          } else if (request.url === '/device/agent-host/sessions') {
            z.object({}).strict().parse(body)
            result = await this.agentHostCatalog(pair, callerProviders)
          } else if (request.url === '/device/agent-host/fork') {
            const parsed = z.object({
              target: agentHostTargetSchema,
              taskId: creationTaskIdSchema,
              title: z.string().trim().min(1).max(200).optional(),
            }).strict().parse(body)
            result = await this.forkOrPromoteForPair(pair, 'fork', parsed.target, parsed.taskId, parsed.title)
          } else if (request.url === '/device/agent-host/promote-chat') {
            const parsed = z.object({
              target: agentHostTargetSchema,
              taskId: creationTaskIdSchema,
            }).strict().parse(body)
            result = await this.forkOrPromoteForPair(pair, 'promote', parsed.target, parsed.taskId)
          } else if (request.url === '/device/agent-host/dispose') {
            const parsed = z.object({
              target: agentHostTargetSchema,
            }).strict().parse(body)
            result = await this.disposeForPair(pair, parsed.target)
          } else if (request.url === '/device/group-sessions/messages') {
            const { groupId, afterMessageId, maxPageBytes } = z.object({
              groupId: groupSessionIdSchema,
              afterMessageId: z.uuid().optional(),
              maxPageBytes: z.number().int().min(65_536).max(16 * 1024 * 1024).optional(),
            }).strict().parse(body)
            result = await this.peerGroupSessionMessages(pair, groupId, { afterMessageId, maxPageBytes })
          } else {
            response.writeHead(404).end()
            return
          }
          if (!this.permitted(pair.id)) { response.writeHead(403).end(); return }
          response.setHeader('Content-Type', 'application/json')
          response.end(JSON.stringify(result))
        }
        const isReadOnlyDeviceRoute = [
          '/device/identity',
          '/device/agent-host/sessions',
          '/device/agent-host/workers',
          '/device/agent-host/creation-status',
          '/device/group-sessions/messages',
        ].includes(request.url ?? '')
        const executeRoute = () => this.operations
          ? (isReadOnlyDeviceRoute ? this.operations.runReadAsync(operation) : this.operations.runAsync(operation))
          : operation()
        void executeRoute().catch((error: unknown) => {
          if (request.url?.startsWith('/device/files/') && !response.headersSent) {
            const failure = transferFailure(error instanceof DesktopOperationUnavailableError ? new FileTransferError('BUSY', error.message) : error)
            const status = failure.code === 'ACCESS_DENIED' ? 403 : failure.code === 'UNSUPPORTED' ? 404 : failure.code === 'BUSY' ? 429 : 400
            response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            response.end(JSON.stringify({ error: failure }))
            return
          }
          if (!response.headersSent) {
            const status = error instanceof DeviceRequestError || error instanceof AgentHostCreationRequestError ? error.status : error instanceof z.ZodError ? 400 : 503
            if (error instanceof AgentHostCreationRequestError && error.code) {
              response.writeHead(status, { 'Content-Type': 'application/json' })
              response.end(JSON.stringify({ error: { code: error.code } }))
              return
            }
            response.writeHead(status)
          }
          response.end()
        })
      })
      server.requestTimeout = 15000
      server.headersTimeout = 10000
      server.maxConnections = 256
      this.server = server
      if (this.agentHosts) this.agentHostGateway = attachAgentHostGateway(server, { port: () => this.state?.port, operations: this.operations,
        authorize: (token, target, send) => this.authorizedAgentHost(token, target, send), connection: (target) => this.agentHosts!.registry.connection(target),
        nativeTools: this.agentHosts.nativeTools })
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(this.state!.port ?? 0, '127.0.0.1', resolve) })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Device gateway could not listen.')
      await this.update((state) => { state.port = address.port })
      return address.port
    })().catch((error) => { this.starting = undefined; this.server?.close(); throw error })
    return this.starting
  }
  private async body(request: IncomingMessage, maximum = 32768): Promise<unknown> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request) { size += chunk.length; if (size > maximum) throw new Error('Request too large.'); chunks.push(chunk) }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }
  async close(): Promise<void> {
    this.closed = true
    this.abort.abort()
    this.agentHostGateway?.close()
    await this.agentHostCreations?.close()
    await this.starting?.catch(() => undefined)
    this.server?.closeAllConnections()
    if (this.server?.listening) await new Promise<void>((resolve) => this.server!.close(() => resolve()))
  }
}