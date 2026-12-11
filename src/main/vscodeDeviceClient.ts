import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { readJsonBounded, writeJsonAtomic } from './shared/storage'
import { deviceInvitationSchema, deviceIdentitySchema } from './vscodeDeviceProtocol'
import type { DeviceInvitation } from './vscodeDeviceProtocol'
import { deviceRequest, DeviceRequestError } from './vscodeDeviceHttp'
import type { DeviceProtector } from './vscodeDeviceHost'
import type { AgentHostSession, AgentHostTarget } from '../shared/agentHost'
import { agentHostCatalogSchema, agentHostSessionSchema, agentHostTargetSchema } from './agentHostProtocol'
import { AgentHostSizeLimitError } from './agentHostLimits'
import { AgentHostUpgradeError, connectAgentHostWebSocket } from './agentHostTransport'
import { AGENT_HOST_TRACE_HEADER, logAgentHostDiagnostic } from './agentHostDiagnostics'
import type { AgentHostDiagnosticDetails } from './agentHostDiagnostics'
import type { AgentHostCreateRequest, AgentHostCreation, AgentHostWorker } from '../shared/agentHostCreation'
import { agentHostCreateCommandSchema, agentHostCreateRequestSchema, agentHostCreationResultSchema, agentHostWorkerCatalogSchema, creationTaskIdSchema, creationRevisionSchema } from './agentHostCreationProtocol'
import { fileDeviceRequest } from './fileTransferHttp'
import type { FileRoute } from './fileTransferHttp'
import { FileTransferError, transferFailure } from '../shared/fileTransfer'
import { abortable } from './shared/abortable'
import type { TransferDevice } from '../shared/fileTransfer'
import { GROUP_SESSION_LIMITS, groupSessionIdSchema, groupSessionMessageSchema } from '../shared/groupSessions'
import type { GroupSessionId, GroupSessionMessage } from '../shared/groupSessions'

const peerGroupSessionMessagesResponseSchema = z.object({
  ownerId: z.uuid(),
  deviceId: z.uuid(),
  groupId: groupSessionIdSchema,
  messages: z.array(groupSessionMessageSchema).max(GROUP_SESSION_LIMITS.maxMessagesPerGroup),
  nextAfterMessageId: z.uuid().optional(),
}).strict()

const peerSchema = z.object({ id: z.uuid(), root: z.string().min(1), invitation: deviceInvitationSchema,
  enabled: z.boolean(),
  // Preserve old catalog metadata without loading its sessions or cached transcripts.
  known: z.array(z.unknown()).max(128).optional(),
}).strict()
type Peer = z.infer<typeof peerSchema>
export { peerSchema as devicePeerSchema }
type Connection = { port: number; close(): void }
type Active = { tunnel: Connection; abort: AbortController; refreshed: number }

export const REMOTE_SESSION_DISCOVERY_TIMEOUT_MS = 3500

export class VSCodeDeviceClient {
  private peers: Peer[] = []
  private loading?: Promise<void>
  private writing: Promise<unknown> = Promise.resolve()
  private readonly active = new Map<string, Active>()
  private readonly connecting = new Map<string, Promise<void>>()
  private readonly connectingPeers = new Map<string, Peer>()
  private readonly attempts = new Map<string, AbortController>()
  private readonly peerChanges = new Map<string, AbortController>()
  private readonly errors = new Map<string, string>()
  private readonly retry = new Map<string, { at: number; count: number }>()
  private readonly lifetime = new AbortController()
  private closed = false

  constructor(private readonly directory: string, private readonly protector: DeviceProtector,
    private readonly transport: (invitation: DeviceInvitation, signal: AbortSignal) => Promise<Connection>,
    private readonly validateRecipient: (invitation: DeviceInvitation) => Promise<void>,
    private readonly recoverOwner?: (root: string, owner: AgentHostTarget['owner'], signal: AbortSignal) => Promise<void>) {}

  private async load(): Promise<void> {
    this.loading ??= (async () => {
      if (!await this.protector.available()) throw new Error('Secure storage is required for device connections.')
      try {
        const value = z.object({ encrypted: z.string().max(8 * 1024 * 1024) }).strict().parse(await readJsonBounded(join(this.directory, 'remote-vscode-devices.json'), 9 * 1024 * 1024))
        this.peers = z.array(peerSchema).max(32).parse(JSON.parse(await this.protector.decrypt(Buffer.from(value.encrypted, 'base64'))))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Device enrollments are unreadable. They were not replaced.')
      }
    })()
    return this.loading
  }
  private async update(action: () => void | Promise<void>): Promise<void> {
    const pending = this.writing.then(async () => {
      await this.load()
      if (this.closed) throw new Error('Device client is closed.')
      const previous = structuredClone(this.peers)
      try {
        await action()
        z.array(peerSchema).max(32).parse(this.peers)
        await writeJsonAtomic(join(this.directory, 'remote-vscode-devices.json'), { encrypted: (await this.protector.encrypt(JSON.stringify(this.peers))).toString('base64') })
      } catch (error) {
        for (const peer of this.peers) this.drop(peer.id, 'access-changed', 'configuration')
        this.peers = previous
        throw error
      }
    })
    this.writing = pending.catch(() => undefined)
    await pending
  }
  private async root(value: string): Promise<string> { const root = await realpath(value); return process.platform === 'win32' ? root.toLowerCase() : root }
  private async peer(root: string, id: string): Promise<Peer> {
    await this.load()
    const canonical = await this.root(root)
    const peer = this.peers.find((item) => item.id === id && item.root === canonical)
    if (!peer) throw new Error('Device does not belong to this task workspace.')
    return peer
  }
  async import(root: string, value: unknown, autoConnect = false, preserveReadiness = false): Promise<void> {
    const parsed = deviceInvitationSchema.safeParse(value)
    if (!parsed.success) throw new Error('Only private device invitations are supported. Legacy per-session invitations cannot be imported; existing data was not changed.')
    const invitation = parsed.data
    if (Date.parse(invitation.expiresAt) <= Date.now()) throw new Error('Device pairing expired.')
    await this.validateRecipient(invitation)
    const canonical = await this.root(root)
    await this.update(() => {
      const prior = this.peers.find((peer) => peer.root === canonical && peer.invitation.ownerId === invitation.ownerId)
      if (this.peers.some((peer) => peer.root === canonical && peer !== prior && peer.invitation.machineName.toLowerCase() === invitation.machineName.toLowerCase())) throw new Error('Another paired identity uses this machine name. Resolve it before pairing.')
      if (prior && prior.invitation.devTunnel.hostPublicKey !== invitation.devTunnel.hostPublicKey) throw new Error('Device host key changed. Forget the previous device before pairing.')
      if (prior?.invitation.ownerClientId && prior.invitation.ownerClientId !== invitation.ownerClientId) throw new Error('Device owner identity changed. Forget the previous device before pairing.')
      if (prior) {
        const sameIdentity = preserveReadiness && prior.invitation.id === invitation.id
          && prior.invitation.devTunnel.clientPublicKey === invitation.devTunnel.clientPublicKey
          && JSON.stringify(prior.invitation.participant) === JSON.stringify(invitation.participant)
        const unchanged = sameIdentity && prior.enabled && autoConnect
          && JSON.stringify(prior.invitation) === JSON.stringify(invitation)
          && !this.active.get(prior.id)?.abort.signal.aborted
        if (unchanged) {
          this.retry.delete(prior.id)
          return
        }
        logAgentHostDiagnostic('device.identity', { ownerId: invitation.ownerClientId, status: 'begin', step: 'configuration', reason: 'reimport' })
        this.drop(prior.id, 'reimport', 'configuration', !sameIdentity)
        this.retry.delete(prior.id)
      }
      if (!prior && this.peers.length >= 32) throw new Error('Device limit reached.')
      this.peers = this.peers.filter((peer) => peer !== prior).concat({ ...prior, id: prior?.id ?? randomUUID(), root: canonical, invitation, enabled: autoConnect })
    })
  }
  async list(root: string, refresh = true) {
    await this.load()
    const canonical = await this.root(root)
    return this.peers.filter((peer) => peer.root === canonical).map((peer) => {
      if (refresh && peer.enabled && !this.closed && (!this.active.has(peer.id) || Date.now() - this.active.get(peer.id)!.refreshed > 10000)) void this.ensure(peer).catch(() => undefined)
      return { id: peer.id, ownerClientId: peer.invitation.ownerClientId, machineName: peer.invitation.machineName, state: this.active.get(peer.id)?.refreshed ? 'connected' as const : this.connecting.has(peer.id) ? 'connecting' as const : 'offline' as const,
        enabled: peer.enabled, expiresAt: peer.invitation.expiresAt, error: this.errors.get(peer.id) }
    })
  }

  async connectOwner(root: string, ownerClientId: string): Promise<void> {
    await this.load()
    const canonical = await this.root(root)
    const peer = this.peers.find((item) => item.root === canonical && item.invitation.ownerClientId === z.uuid().parse(ownerClientId))
    if (!peer) throw new Error('The authenticated owner has no imported device invitation.')
    await this.connect(root, peer.id)
  }

  async disconnectOwner(root: string, ownerClientId: string): Promise<void> {
    await this.load()
    if (!isAbsolute(root)) throw new Error('Disconnect requires an absolute enrolled workspace root.')
    const canonical = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
    z.uuid().parse(ownerClientId)
    const peers = this.peers.filter((item) => item.root === canonical && item.invitation.ownerClientId === ownerClientId)
    for (const peer of peers) { peer.enabled = false; this.drop(peer.id, 'owner-disabled', 'reconcile') }
    if (peers.length) await this.update(() => {})
  }

  async publicIdentities(root: string) {
    await this.load()
    const canonical = await this.root(root)
    return this.peers.filter((item) => item.root === canonical && item.invitation.ownerClientId).map((item) => ({
      deviceId: item.invitation.ownerClientId!,
      machineName: item.invitation.machineName,
      hostPublicKey: item.invitation.devTunnel.hostPublicKey,
    }))
  }

  async ownerConnected(root: string, ownerClientId: string): Promise<boolean> {
    await this.load()
    const canonical = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
    const peer = this.peers.find((item) => item.root === canonical && item.invitation.ownerClientId === ownerClientId)
    return !this.closed && !!peer && peer.enabled && Date.parse(peer.invitation.expiresAt) > Date.now()
      && !!this.active.get(peer.id)?.refreshed && !this.active.get(peer.id)!.abort.signal.aborted
  }
  private drop(id: string, reason: AgentHostDiagnosticDetails['reason'], step: AgentHostDiagnosticDetails['step'] = 'tunnel', notifyPeerChange = true): void {
    const peer = this.peers.find((item) => item.id === id)
    logAgentHostDiagnostic('device.disconnect', { ownerId: peer?.invitation.ownerClientId, status: 'closed', step, reason })
    const changed = new Error('The selected device connection or identity changed.')
    if (notifyPeerChange) {
      this.peerChanges.get(id)?.abort(changed)
      this.peerChanges.delete(id)
    }
    this.attempts.get(id)?.abort(changed)
    const active = this.active.get(id)
    this.active.delete(id)
    active?.abort.abort(changed)
    active?.tunnel.close()
  }
  private async ensure(peer: Peer): Promise<void> {
    this.checkPeer(peer)
    const pending = this.connecting.get(peer.id)
    if (pending) {
      if (this.connectingPeers.get(peer.id) === peer) return pending
      await pending.catch(() => undefined)
      return this.ensure(peer)
    }
    if ((this.retry.get(peer.id)?.at ?? 0) > Date.now()) throw new Error(this.errors.get(peer.id) ?? 'Waiting to reconnect to the owner.')
    const abort = new AbortController()
    this.attempts.set(peer.id, abort)
    const timeout = setTimeout(() => abort.abort(new DOMException('The selected device did not reconnect in time.', 'TimeoutError')), 45000)
    timeout.unref?.()
    const operation = (async () => {
      let active = this.active.get(peer.id)
      const started = performance.now()
      let step: 'authorization' | 'tunnel' | 'identity' = 'authorization'
      logAgentHostDiagnostic('device.identity', { ownerId: peer.invitation.ownerClientId, status: 'begin', step })
      try {
        if (Date.parse(peer.invitation.expiresAt) <= Date.now()) throw new Error('Device pairing expired. Pair again with the owner.')
        await abortable(this.validateRecipient(peer.invitation), abort.signal)
        this.checkPeer(peer)
        abort.signal.throwIfAborted()
        if (!active) {
          step = 'tunnel'
          const tunnelStarted = performance.now()
          const opening = this.transport(peer.invitation, abort.signal)
          void opening.then((tunnel) => { if (abort.signal.aborted) tunnel.close() }, () => undefined)
          const tunnel = await abortable(opening, abort.signal)
          logAgentHostDiagnostic('device.transport', { ownerId: peer.invitation.ownerClientId, status: 'ok', step, elapsedMs: performance.now() - tunnelStarted })
          active = { tunnel, abort, refreshed: 0 }
          if (this.closed || !this.peers.includes(peer) || !peer.enabled || abort.signal.aborted) { tunnel.close(); throw new Error('The selected device connection or identity changed.') }
          this.active.set(peer.id, active)
        }
        step = 'identity'
        const signal = AbortSignal.any([abort.signal, active.abort.signal])
        const identity = await this.readDeviceIdentity(peer, active, signal)
        if (identity.ownerId !== peer.invitation.ownerId || identity.deviceId !== peer.invitation.id) throw new Error('Device identity changed.')
        active.refreshed = Date.now()
        this.currentPeer(peer, active)
        this.errors.delete(peer.id)
        this.retry.delete(peer.id)
        logAgentHostDiagnostic('device.identity', { ownerId: peer.invitation.ownerClientId, status: 'ok', step, elapsedMs: performance.now() - started })
      } catch (error) {
        logAgentHostDiagnostic('device.identity', { ownerId: peer.invitation.ownerClientId, status: 'error', step, elapsedMs: performance.now() - started, error })
        if (this.peers.includes(peer) && this.attempts.get(peer.id) === abort) {
          const reason = this.closed ? 'shutdown' : !peer.enabled ? 'owner-disabled'
            : step === 'tunnel' || abort.signal.reason?.name === 'TimeoutError' ? 'owner-offline'
              : abort.signal.aborted ? 'access-changed' : 'identity-failed'
          this.drop(peer.id, reason, step, this.closed || !peer.enabled)
          if (!this.closed && peer.enabled) {
            this.errors.set(peer.id, error instanceof Error ? error.message : 'Device connection failed.')
            const count = (this.retry.get(peer.id)?.count ?? 0) + 1
            this.retry.set(peer.id, { count, at: Date.now() + Math.min(30000, 1000 * 2 ** Math.min(count, 5)) })
          }
        }
        throw error
      }
    })()
    this.connecting.set(peer.id, operation)
    this.connectingPeers.set(peer.id, peer)
    try { await operation } finally {
      clearTimeout(timeout)
      if (this.connecting.get(peer.id) === operation) {
        this.connecting.delete(peer.id); this.connectingPeers.delete(peer.id); this.attempts.delete(peer.id)
      }
    }
  }
  async connect(root: string, id: string): Promise<void> {
    const peer = await this.peer(root, id)
    await this.update(() => { peer.enabled = true })
    this.retry.delete(id)
    await this.ensure(peer)
  }
  async disconnect(root: string, id: string): Promise<void> {
    const peer = await this.peer(root, id)
    peer.enabled = false
    this.drop(id, 'owner-disabled', 'configuration')
    await this.update(() => { peer.enabled = false })
  }
  async forget(root: string, id: string): Promise<void> {
    const peer = await this.peer(root, id)
    await this.disconnect(root, id)
    await this.update(() => { this.peers = this.peers.filter((item) => item !== peer) })
  }
  async agentHostSessions(root: string): Promise<{ sessions: AgentHostSession[]; warnings: string[] }> {
    await this.load()
    const canonical = await this.root(root)
    const enabledPeers = this.peers.filter((item) => item.root === canonical && item.enabled)
    if (!enabledPeers.length) return { sessions: [], warnings: [] }
    const results = await Promise.all(enabledPeers.map(async (peer) => {
      const deadline = AbortSignal.timeout(REMOTE_SESSION_DISCOVERY_TIMEOUT_MS)
      try {
        if (!peer.invitation.ownerClientId) throw new Error('This device invitation does not identify an Agent Host owner.')
        const pending = this.connecting.get(peer.id)
        if (pending) await abortable(pending, deadline)
        if (!this.active.has(peer.id)) {
          const warming = this.ensure(peer)
          void warming.catch(() => undefined)
          await abortable(warming, deadline)
        }
        const active = this.active.get(peer.id)!
        this.currentPeer(peer, active)
        const signal = AbortSignal.any([active.abort.signal, deadline])
        const catalog = agentHostCatalogSchema.parse(await deviceRequest(active.tunnel.port, peer.invitation.port, peer.invitation.token, '/device/agent-host/sessions', {}, signal))
        this.currentPeer(peer, active)
        if (catalog.ownerId !== peer.invitation.ownerId || catalog.deviceId !== peer.invitation.id || catalog.sessions.some((item) => item.owner.clientId !== peer.invitation.ownerClientId || item.owner.machineName.toLowerCase() !== peer.invitation.machineName.toLowerCase())) throw new Error('Device identity changed.')
        return { sessions: catalog.sessions, warning: undefined }
      } catch {
        return { sessions: [] as AgentHostSession[], warning: `Agent Host sessions on ${peer.invitation.machineName} are unavailable or not shared.` }
      }
    }))
    const sessions: AgentHostSession[] = []
    const warnings: string[] = []
    for (const result of results) {
      sessions.push(...result.sessions)
      if (result.warning) warnings.push(result.warning)
    }
    return { sessions, warnings }
  }

  async forkAgentHostSession(
    root: string,
    rawTarget: AgentHostTarget,
    taskId: string,
    title?: string,
  ): Promise<AgentHostSession> {
    return this.invokeRemoteSessionMutation(root, rawTarget, '/device/agent-host/fork', {
      target: agentHostTargetSchema.parse(rawTarget),
      taskId: creationTaskIdSchema.parse(taskId),
      ...(title?.trim() ? { title: title.trim().slice(0, 200) } : {}),
    })
  }

  async promoteAgentHostChat(
    root: string,
    rawTarget: AgentHostTarget,
    taskId: string,
  ): Promise<AgentHostSession> {
    return this.invokeRemoteSessionMutation(root, rawTarget, '/device/agent-host/promote-chat', {
      target: agentHostTargetSchema.parse(rawTarget),
      taskId: creationTaskIdSchema.parse(taskId),
    })
  }

  async disposeAgentHostSession(
    root: string,
    rawTarget: AgentHostTarget,
  ): Promise<void> {
    const target = agentHostTargetSchema.parse(rawTarget)
    await this.load()
    const canonical = await this.root(root)
    const peer = this.peers.find(
      (item) => item.root === canonical && item.enabled && item.invitation.ownerClientId === target.owner.clientId,
    )
    if (!peer) {
      throw new Error(`Device ${target.owner.machineName} is not connected for this workspace.`)
    }
    const connectDeadline = AbortSignal.timeout(REMOTE_SESSION_DISCOVERY_TIMEOUT_MS)
    const pending = this.connecting.get(peer.id)
    if (pending) await abortable(pending, connectDeadline)
    if (!this.active.has(peer.id)) {
      const warming = this.ensure(peer)
      void warming.catch(() => undefined)
      await abortable(warming, connectDeadline)
    }
    const active = this.active.get(peer.id)!
    this.currentPeer(peer, active)
    const signal = AbortSignal.any([active.abort.signal, AbortSignal.timeout(15_000)])
    await deviceRequest(
      active.tunnel.port,
      peer.invitation.port,
      peer.invitation.token,
      '/device/agent-host/dispose',
      { target },
      signal,
    )
  }

  private async invokeRemoteSessionMutation(
    root: string,
    target: AgentHostTarget,
    route: '/device/agent-host/fork' | '/device/agent-host/promote-chat',
    payload: Record<string, unknown>,
  ): Promise<AgentHostSession> {
    await this.load()
    const canonical = await this.root(root)
    const peer = this.peers.find(
      (item) => item.root === canonical && item.enabled && item.invitation.ownerClientId === target.owner.clientId,
    )
    if (!peer) {
      throw new Error(`Device ${target.owner.machineName} is not connected for this workspace.`)
    }
    const connectDeadline = AbortSignal.timeout(REMOTE_SESSION_DISCOVERY_TIMEOUT_MS)
    const pending = this.connecting.get(peer.id)
    if (pending) await abortable(pending, connectDeadline)
    if (!this.active.has(peer.id)) {
      const warming = this.ensure(peer)
      void warming.catch(() => undefined)
      await abortable(warming, connectDeadline)
    }
    const active = this.active.get(peer.id)!
    this.currentPeer(peer, active)
    const signal = AbortSignal.any([active.abort.signal, AbortSignal.timeout(35_000)])
    try {
      const response = await deviceRequest(
        active.tunnel.port,
        peer.invitation.port,
        peer.invitation.token,
        route,
        payload,
        signal,
      )
      this.currentPeer(peer, active)
      const parsed = agentHostSessionSchema.parse(response)
      if (
        parsed.owner.clientId !== peer.invitation.ownerClientId
        || parsed.owner.machineName.toLowerCase() !== peer.invitation.machineName.toLowerCase()
      ) {
        throw new Error('Device identity changed.')
      }
      return parsed
    } catch (error) {
      if (error instanceof DeviceRequestError && error.status === 404) {
        throw new Error(`Update Task Continuum on ${peer.invitation.machineName} to fork or promote remote sessions.`)
      }
      if (error instanceof DeviceRequestError && error.status === 403) {
        throw new Error(`${peer.invitation.machineName} does not grant send permission for this session.`)
      }
      throw error
    }
  }

  async fetchGroupSessionMessages(
    root: string,
    groupId: GroupSessionId,
    maxPageBytes = 16 * 1024 * 1024,
  ): Promise<GroupSessionMessage[][]> {
    const validGroupId = groupSessionIdSchema.parse(groupId)
    await this.load()
    const canonical = await this.root(root)
    const enabledPeers = this.peers.filter((item) => item.root === canonical && item.enabled)
    if (!enabledPeers.length) return []
    const batches = await Promise.all(enabledPeers.map(async (peer) => {
      try {
        const connectDeadline = AbortSignal.timeout(REMOTE_SESSION_DISCOVERY_TIMEOUT_MS)
        const pending = this.connecting.get(peer.id)
        if (pending) await abortable(pending, connectDeadline)
        if (!this.active.has(peer.id)) {
          const warming = this.ensure(peer)
          void warming.catch(() => undefined)
          await abortable(warming, connectDeadline)
        }
        const collected: GroupSessionMessage[] = []
        const seenIds = new Set<string>()
        let afterMessageId: string | undefined
        for (let pageIndex = 0; pageIndex < GROUP_SESSION_LIMITS.maxMessagesPerGroup + 4; pageIndex++) {
          const active = this.active.get(peer.id)!
          this.currentPeer(peer, active)
          const pageSignal = AbortSignal.any([active.abort.signal, AbortSignal.timeout(10_000)])
          let rawResponse: unknown
          try {
            rawResponse = await deviceRequest(
              active.tunnel.port,
              peer.invitation.port,
              peer.invitation.token,
              '/device/group-sessions/messages',
              {
                groupId: validGroupId,
                maxPageBytes,
                ...(afterMessageId ? { afterMessageId } : {}),
              },
              pageSignal,
            )
          } catch (error) {
            if (pageIndex === 0 && error instanceof DeviceRequestError && error.status === 400) {
              // Rolling-upgrade fallback for older hosts that accept `{ groupId }` only.
              rawResponse = await deviceRequest(
                active.tunnel.port,
                peer.invitation.port,
                peer.invitation.token,
                '/device/group-sessions/messages',
                { groupId: validGroupId },
                pageSignal,
              )
            } else {
              throw error
            }
          }
          const response = peerGroupSessionMessagesResponseSchema.parse(rawResponse)
          this.currentPeer(peer, active)
          if (response.ownerId !== peer.invitation.ownerId || response.deviceId !== peer.invitation.id || response.groupId !== validGroupId) {
            throw new Error('Device identity changed.')
          }
          let addedThisPage = 0
          for (const msg of response.messages) {
            if (seenIds.has(msg.id)) continue
            seenIds.add(msg.id)
            collected.push(msg)
            addedThisPage++
          }
          if (!response.nextAfterMessageId || addedThisPage === 0) {
            break
          }
          afterMessageId = response.nextAfterMessageId
        }
        return collected.slice(-GROUP_SESSION_LIMITS.maxMessagesPerGroup)
      } catch {
        return []
      }
    }))
    return batches.filter((messages) => messages.length > 0)
  }

  async fileDevices(root: string): Promise<TransferDevice[]> {
    const peers = await this.list(root)
    return Promise.all(peers.map(async (peer) => {
      let fileTransfer: TransferDevice['fileTransfer'] = 'unknown'
      let error: string | undefined
      if (peer.enabled) {
        try { await this.fileRequest(root, peer.id, 'capabilities', {}, new AbortController().signal); fileTransfer = 'available' }
        catch (failure) {
          if (failure instanceof FileTransferError && failure.code === 'UNSUPPORTED') fileTransfer = 'unsupported'
          error = transferFailure(failure).message
        }
      }
      return { deviceId: peer.id, machineName: peer.machineName, state: fileTransfer === 'available' ? 'connected' : peer.state, enabled: peer.enabled, fileTransfer, ...(error ? { error } : {}) }
    }))
  }

  async fileRequest(root: string, peerId: string, route: FileRoute, body: unknown, signal: AbortSignal): Promise<unknown | Buffer> {
    signal.throwIfAborted()
    const peer = await this.peer(root, z.uuid().parse(peerId))
    if (this.closed || !peer.enabled || !peer.invitation.ownerClientId || Date.parse(peer.invitation.expiresAt) <= Date.now()) {
      throw new FileTransferError('ACCESS_DENIED', 'The selected trusted device is disabled, expired or unavailable.')
    }
    await this.validateRecipient(peer.invitation)
    await this.connecting.get(peer.id)
    if (!this.active.has(peer.id)) await this.ensure(peer)
    const active = this.active.get(peer.id)
    this.currentPeer(peer, active)
    const result = await fileDeviceRequest(active.tunnel.port, peer.invitation.port, peer.invitation.token, route, body, AbortSignal.any([signal, active.abort.signal]))
    this.currentPeer(peer, active)
    if (route === 'capabilities') {
      const identity = z.object({ protocolVersion: z.literal(1), ownerId: z.uuid(), pairId: z.uuid() }).strict().parse(result)
      if (identity.ownerId !== peer.invitation.ownerId || identity.pairId !== peer.invitation.id) throw new FileTransferError('ACCESS_DENIED', 'The file source returned a different authenticated device identity.')
    }
    return result
  }

  async fileDeviceKey(root: string, peerId: string): Promise<string> {
    const peer = await this.peer(root, z.uuid().parse(peerId))
    if (this.closed || !peer.enabled || !peer.invitation.ownerClientId || Date.parse(peer.invitation.expiresAt) <= Date.now()) throw new FileTransferError('ACCESS_DENIED', 'The trusted file device is not available.')
    return peer.invitation.ownerClientId
  }

  async fileDeviceForOwner(root: string, value: AgentHostTarget['owner']): Promise<string> {
    const owner = agentHostTargetSchema.shape.owner.parse(value)
    await this.load()
    if (this.closed) throw new FileTransferError('UNAVAILABLE', 'The device connection service is closed.')
    const canonical = await this.root(root)
    let peer: Peer | undefined
    try { peer = this.ownerPeer(canonical, owner) }
    catch { throw new FileTransferError('ACCESS_DENIED', 'The original file owner has an ambiguous, disabled or expired connection.') }
    if (!peer) throw new FileTransferError('UNAVAILABLE', 'The file owner is not paired in this workspace. Connect the original device first.')
    await this.validateRecipient(peer.invitation)
    if (this.ownerPeer(peer.root, owner) !== peer) throw new FileTransferError('ACCESS_DENIED', 'The original file device changed.')
    return peer.id
  }

  private ownerPeer(root: string, owner: AgentHostTarget['owner']): Peer | undefined {
    if (this.closed) throw new Error('Device client is closed.')
    const peers = this.peers.filter((item) => item.root === root && item.invitation.ownerClientId === owner.clientId)
    if (peers.length > 1) throw new Error('The Agent Host owner has ambiguous device invitations.')
    const peer = peers[0]
    if (!peer) return undefined
    if (!peer.enabled) throw new Error('The owner connection is disabled.')
    if (peer.invitation.machineName.toLowerCase() !== owner.machineName.toLowerCase()) throw new Error('The Agent Host owner identity does not match the paired device.')
    return peer
  }

  private peerChangeSignal(peer: Peer): AbortSignal {
    let changes = this.peerChanges.get(peer.id)
    if (!changes) { changes = new AbortController(); this.peerChanges.set(peer.id, changes) }
    return changes.signal
  }

  private resetActive(id: string, active: Active): void {
    if (this.active.get(id) !== active) return
    this.active.delete(id)
    this.retry.delete(id)
    active.abort.abort(new Error('Stale device tunnel reset.'))
    active.tunnel.close()
  }

  private async readDeviceIdentity(peer: Peer, active: Active, signal: AbortSignal) {
    return deviceIdentitySchema.parse(await abortable(deviceRequest(
      active.tunnel.port, peer.invitation.port, peer.invitation.token, '/device/identity', {}, signal,
    ), signal))
  }

  private async deviceTunnelFailed(peer: Peer, active: Active, readiness: AbortSignal): Promise<boolean> {
    // A chat upgrade can fail even with a healthy tunnel and pairing. Check the same device without opening another chat.
    const signal = AbortSignal.any([readiness, active.abort.signal, AbortSignal.timeout(REMOTE_SESSION_DISCOVERY_TIMEOUT_MS)])
    try {
      const identity = await this.readDeviceIdentity(peer, active, signal)
      return identity.ownerId !== peer.invitation.ownerId || identity.deviceId !== peer.invitation.id
    } catch (error) {
      if (signal.aborted) return false
      if (error instanceof DeviceRequestError) return error.status === 401 || error.status === 403
      return error instanceof Error && 'code' in error && (error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET')
    }
  }

  /** Reuse an enabled private invitation without enabling, replacing, or discovering any other device. */
  async reconnectOwner(
    root: string,
    value: AgentHostTarget['owner'],
    signal: AbortSignal,
    expectedRoute?: { tunnelId: string; sshPort: number },
  ): Promise<boolean> {
    const owner = agentHostTargetSchema.shape.owner.parse(value)
    signal.throwIfAborted()
    await abortable(this.load(), signal)
    const canonical = await abortable(this.root(root), signal)
    const peer = this.ownerPeer(canonical, owner)
    if (!peer) return false
    if (Date.parse(peer.invitation.expiresAt) <= Date.now()) return false
    if (expectedRoute && (peer.invitation.devTunnel.tunnelId !== expectedRoute.tunnelId
      || peer.invitation.devTunnel.sshPort !== expectedRoute.sshPort)) return false
    const current = AbortSignal.any([signal, this.lifetime.signal, this.peerChangeSignal(peer)])
    try {
      await abortable(this.validateRecipient(peer.invitation), current)
      this.checkPeer(peer)
      this.retry.delete(peer.id)
      await abortable(this.ensure(peer), current)
      current.throwIfAborted()
      this.currentPeer(peer, this.active.get(peer.id))
      return true
    } catch (error) {
      if (!current.aborted && !this.peers.includes(peer)) return false
      throw error
    }
  }

  async agentHostTransport(root: string, value: AgentHostTarget, signal: AbortSignal, traceId?: string) {
    const target = agentHostTargetSchema.parse(value)
    const started = performance.now()
    let step: 'load' | 'workspace-recovery' | 'tunnel' | 'websocket' = 'load'
    const deadline = new AbortController()
    const timeout = setTimeout(() => deadline.abort(new DOMException('The selected Agent Host owner did not reconnect in time. Retry when that device is available.', 'TimeoutError')), 45000)
    timeout.unref?.()
    const baseReadiness = AbortSignal.any([signal, this.lifetime.signal, deadline.signal])
    logAgentHostDiagnostic('device.transport', { target, traceId, status: 'begin', step })
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        step = 'load'
        let readiness = baseReadiness
        readiness.throwIfAborted()
        await abortable(this.load(), readiness)
        const canonical = await abortable(this.root(root), readiness)
        const selected = this.ownerPeer(canonical, target.owner)
        const reusedActive = selected ? this.active.get(selected.id) : undefined
        const hadActive = Boolean(reusedActive?.refreshed)
        const renewing = selected && Date.parse(selected.invitation.expiresAt) <= Date.now()
        if (selected && !renewing) readiness = AbortSignal.any([readiness, this.peerChangeSignal(selected)])
        if (this.recoverOwner && !await abortable(this.ownerConnected(canonical, target.owner.clientId), readiness)) {
          step = 'workspace-recovery'
          const recoveryStarted = performance.now()
          await abortable(this.recoverOwner(canonical, target.owner, readiness), readiness)
          readiness.throwIfAborted()
          logAgentHostDiagnostic('device.transport', { target, traceId, status: 'ok', step, elapsedMs: performance.now() - recoveryStarted })
        }
        const peer = this.ownerPeer(canonical, target.owner)
        if (!peer) throw new Error('Enable automatic workspace links on both devices and wait for the exact Agent Host owner to connect. Git alone does not grant access.')
        if (Date.parse(peer.invitation.expiresAt) <= Date.now()) throw new Error('The owner connection credential is expired.')
        if (selected && selected !== peer && (selected.id !== peer.id
          || selected.invitation.ownerId !== peer.invitation.ownerId
          || selected.invitation.devTunnel.hostPublicKey !== peer.invitation.devTunnel.hostPublicKey
          || selected.invitation.devTunnel.clientPublicKey !== peer.invitation.devTunnel.clientPublicKey
          || JSON.stringify(selected.invitation.participant) !== JSON.stringify(peer.invitation.participant))) throw new Error('The selected device connection or identity changed.')
        readiness = AbortSignal.any([readiness, this.peerChangeSignal(peer)])
        try {
          step = 'tunnel'
          await abortable(this.validateRecipient(peer.invitation), readiness)
          try {
            if (this.connecting.has(peer.id)) await abortable(this.connecting.get(peer.id)!, readiness)
            if (!this.active.get(peer.id)?.refreshed || Date.now() - this.active.get(peer.id)!.refreshed > 10000) {
              this.retry.delete(peer.id)
              await abortable(this.ensure(peer), readiness)
            }
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code
            const recoverable = (error instanceof DeviceRequestError && (error.status === 401 || error.status === 403))
              || code === 'ECONNREFUSED' || code === 'ECONNRESET'
            if (attempt === 0 && hadActive && this.recoverOwner && recoverable && !readiness.aborted
              && this.peers.includes(peer) && peer.enabled) {
              continue
            }
            throw error
          }
          readiness.throwIfAborted()
          const active = this.active.get(peer.id)
          this.currentPeer(peer, active)
          if (await abortable(this.root(root), readiness) !== canonical) throw new Error('The task workspace changed while reconnecting.')
          readiness.throwIfAborted()
          this.currentPeer(peer, active)
          const combined = AbortSignal.any([signal, active.abort.signal])
          const encoded = Buffer.from(JSON.stringify(target)).toString('base64url')
          step = 'websocket'
          const websocketStarted = performance.now()
          let transport: Awaited<ReturnType<typeof connectAgentHostWebSocket>>
          try {
            transport = await connectAgentHostWebSocket(`ws://127.0.0.1:${active.tunnel.port}/device/agent-host?target=${encoded}`, { headers: {
              Host: `127.0.0.1:${peer.invitation.port}`, Authorization: `Bearer ${peer.invitation.token}`,
              ...(traceId ? { [AGENT_HOST_TRACE_HEADER]: traceId } : {}),
            } }, combined)
          } catch (error) {
            if (attempt === 0 && hadActive && reusedActive === active && !readiness.aborted
              && this.peers.includes(peer) && peer.enabled && this.active.get(peer.id) === active
              && !(error instanceof AgentHostSizeLimitError)
              && (!(error instanceof AgentHostUpgradeError) || error.status === 401 || error.status === 403)
              && await this.deviceTunnelFailed(peer, active, readiness)
              && !readiness.aborted && this.peers.includes(peer) && peer.enabled && this.active.get(peer.id) === active) {
              this.resetActive(peer.id, active)
              continue
            }
            throw error
          }
          try {
            combined.throwIfAborted()
            this.currentPeer(peer, active)
            if (await this.root(root) !== canonical) throw new Error('The task workspace changed while reconnecting.')
            combined.throwIfAborted()
            this.currentPeer(peer, active)
          } catch (error) { await transport.close(); throw error }
          clearTimeout(timeout)
          logAgentHostDiagnostic('device.transport', { target, traceId, status: 'ok', step, elapsedMs: performance.now() - websocketStarted })
          return transport
        } catch (error) {
          if (attempt === 0 && !readiness.aborted && !this.peers.includes(peer)) {
            continue
          }
          throw error
        }
      }
      throw new Error('Agent Host connection failed.')
    } catch (error) {
      logAgentHostDiagnostic('device.transport', { target, traceId, status: 'error', step, elapsedMs: performance.now() - started, error })
      throw error
    } finally { clearTimeout(timeout) }
  }

  private async creationPeer(root: string, workerId: string): Promise<Peer> {
    const peer = await this.peer(root, z.uuid().parse(workerId))
    if (!peer.invitation.ownerClientId) throw new Error('This worker invitation does not identify an Agent Host owner. Update the worker and reconnect through automatic workspace links.')
    if (this.closed || !peer.enabled || Date.parse(peer.invitation.expiresAt) <= Date.now()) throw new Error('The worker connection is disabled or expired. Connect it in Devices.')
    await this.validateRecipient(peer.invitation)
    await this.connecting.get(peer.id)
    if (!this.active.has(peer.id)) await this.ensure(peer)
    this.currentPeer(peer, this.active.get(peer.id))
    return peer
  }

  private checkPeer(peer: Peer): void {
    if (this.closed || !this.peers.includes(peer) || !peer.enabled || Date.parse(peer.invitation.expiresAt) <= Date.now()) throw new Error('The selected device connection or identity changed.')
  }

  private currentPeer(peer: Peer, active: Active | undefined): asserts active is Active {
    this.checkPeer(peer)
    if (!active?.refreshed || active.abort.signal.aborted || this.active.get(peer.id) !== active) throw new Error('The selected device connection or identity changed.')
  }

  async agentHostWorker(root: string, workerId: string, taskId: string): Promise<AgentHostWorker> {
    creationTaskIdSchema.parse(taskId)
    const peer = await this.peer(root, z.uuid().parse(workerId))
    const clientId = peer.invitation.ownerClientId
    if (!clientId) throw new Error('This device does not advertise an Agent Host owner identity.')
    const worker: AgentHostWorker = { id: peer.id, owner: { clientId, machineName: peer.invitation.machineName }, state: 'offline', hosts: [], workspaces: [] }
    try {
      await this.creationPeer(root, workerId)
      const active = this.active.get(peer.id)
      this.currentPeer(peer, active)
      const catalog = agentHostWorkerCatalogSchema.parse(await deviceRequest(active.tunnel.port, peer.invitation.port, peer.invitation.token, '/device/agent-host/workers', { taskId }, active.abort.signal))
      this.currentPeer(peer, active)
      if (catalog.ownerId !== peer.invitation.ownerId || catalog.deviceId !== peer.invitation.id
        || catalog.owner.clientId !== clientId || catalog.owner.machineName.toLowerCase() !== peer.invitation.machineName.toLowerCase()) throw new Error('The worker catalog returned a different authenticated owner.')
      return { ...worker, state: 'connected', hosts: catalog.hosts, workspaces: catalog.workspaces }
    } catch (error) {
      const state = error instanceof DeviceRequestError && error.creationCode ? 'blocked' : error instanceof DeviceRequestError && error.status === 404 ? 'unsupported' : 'offline'
      return { ...worker, state,
        error: (error instanceof Error ? error.message : 'The selected worker could not be queried.').slice(0, 2000) }
    }
  }

  async agentHostWorkers(root: string, taskId: string): Promise<AgentHostWorker[]> {
    creationTaskIdSchema.parse(taskId)
    await this.load()
    const canonical = await this.root(root)
    const ids = this.peers.filter((peer) => peer.root === canonical && peer.invitation.ownerClientId).map((peer) => peer.id)
    const workers: AgentHostWorker[] = []
    for (const id of ids) workers.push(await this.agentHostWorker(root, id, taskId))
    return workers
  }

  private async creationRequest(root: string, value: AgentHostCreateRequest, path: '/device/agent-host/create' | '/device/agent-host/creation-status' | '/device/agent-host/creation-bind' | '/device/agent-host/creation-abandon', body: unknown, authorize: () => Promise<void>): Promise<AgentHostCreation> {
    const request = agentHostCreateRequestSchema.parse(value)
    const peer = await this.creationPeer(root, request.workerId)
    const active = this.active.get(peer.id)
    this.currentPeer(peer, active)
    await authorize()
    this.currentPeer(peer, active)
    try {
      const result = agentHostCreationResultSchema.parse(await deviceRequest(active.tunnel.port, peer.invitation.port, peer.invitation.token, path, body, active.abort.signal))
      this.currentPeer(peer, active)
      const expectedProvider = request.provider ?? (request.hostId === 'codex-app-server' ? 'codex' : undefined)
      if (result.operationId !== request.operationId || result.workspaceId !== request.workspaceId || result.taskId !== request.taskId || result.hostId !== request.hostId
        || result.session && ((expectedProvider ? result.session.provider !== expectedProvider : result.session.provider !== 'copilotcli' && result.session.provider !== 'codex')
          || result.session.owner.clientId !== peer.invitation.ownerClientId
          || result.session.owner.machineName.toLowerCase() !== peer.invitation.machineName.toLowerCase())) throw new Error('The worker returned a different creation operation or session identity. No replacement was selected.')
      return { ...result, workerId: peer.id }
    } catch (error) {
      if (this.active.get(peer.id) === active && !(error instanceof DeviceRequestError)) {
        this.drop(peer.id, 'owner-offline', 'response')
        this.retry.set(peer.id, { count: 1, at: Date.now() + 2000 })
      }
      throw error
    }
  }

  agentHostCreate(root: string, value: AgentHostCreateRequest, authorize: () => Promise<void>): Promise<AgentHostCreation> {
    const request = agentHostCreateRequestSchema.parse(value)
    const { operationId, taskId, workspaceId, hostId, provider, expectedRevision } = request
    return this.creationRequest(root, request, '/device/agent-host/create', agentHostCreateCommandSchema.parse({ operationId, taskId, workspaceId, hostId, ...(provider ? { provider } : {}), expectedRevision }), authorize)
  }

  agentHostCreationStatus(root: string, request: AgentHostCreateRequest, authorize: () => Promise<void>): Promise<AgentHostCreation> {
    return this.creationRequest(root, request, '/device/agent-host/creation-status', { operationId: request.operationId, workspaceId: request.workspaceId }, authorize)
  }

  agentHostBindCreation(root: string, request: AgentHostCreateRequest, revision: string | null, authorize: () => Promise<void>): Promise<AgentHostCreation> {
    return this.creationRequest(root, request, '/device/agent-host/creation-bind', { operationId: request.operationId, workspaceId: request.workspaceId, expectedRevision: creationRevisionSchema.parse(revision) }, authorize)
  }

  agentHostAbandonCreation(root: string, value: AgentHostCreateRequest, authorize: () => Promise<void>): Promise<AgentHostCreation> {
    const { workerId, ...command } = agentHostCreateRequestSchema.parse(value)
    return this.creationRequest(root, { ...command, workerId }, '/device/agent-host/creation-abandon', agentHostCreateCommandSchema.parse(command), authorize)
  }

  close(): void { this.closed = true; this.lifetime.abort(new Error('Device client is closed.')); for (const peer of this.peers) this.drop(peer.id, 'shutdown') }
}