import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import ssh2 from 'ssh2'
import { z } from 'zod'
import type { GitSyncPeer } from '../../shared/gitSync'
import type { RemoteRecord } from '../../shared/remoteConfig'
import { readClientIdentity } from '../clientIdentity'
import type { DeviceSshKeys } from '../devTunnel/identity'
import type { DevTunnelMeshCallbacks, ManagedDevTunnels } from '../devTunnel/manager'
import { devTunnelIdSchema, sshPublicKeySchema, type TunnelPeerBeacon } from '../devTunnel/protocol'
import {
  getSharedRustKernel,
  MAX_ALIAS_LAMPORT_VERSION,
  signedMeshAliasSchema,
  type SignedMeshAlias,
} from '../sidecar/rustKernelClient'
import { abortable } from '../shared/abortable'
import { readJsonBounded, writeJsonAtomic } from '../shared/storage'
import type { VSCodeDeviceClient } from '../vscodeDeviceClient'
import type { VSCodeDeviceHost } from '../vscodeDeviceHost'
import { deviceInvitationSchema } from '../vscodeDeviceProtocol'
import type { GroupSessionConfigRecord } from './groupSessionRecords'
import { machineAliasChangeSchema, machineAliasSchema } from './machineAlias'
import {
  callPeer,
  MESH_CONTROL_WORKSPACE_ID,
  meshPeerGrantId,
  PeerControlServer,
  type PeerMeshSyncPayload,
} from './peerControl'
import { canonicalJson } from './records'

const pinnedMeshPeerSchema = z.object({
  deviceId: z.uuid(),
  username: z.string().min(1).max(128),
  machineName: z.string().min(1).max(200),
  clientPublicKey: sshPublicKeySchema,
  hostPublicKey: sshPublicKeySchema,
  tunnelId: devTunnelIdSchema.optional(),
  sshPort: z.number().int().min(1024).max(65535).optional(),
  controlPort: z.number().int().min(1024).max(65535).optional(),
  blocked: z.boolean(),
  pairId: z.uuid().optional(),
}).strict()

const meshStateSchema = z.object({
  schemaVersion: z.literal(1),
  controlPort: z.number().int().min(1024).max(65535).optional(),
  peers: z.record(z.uuid(), pinnedMeshPeerSchema).default({}),
  aliases: z.record(z.uuid(), z.string().min(1).max(128)).default({}),
  aliasEntries: z.record(z.uuid(), signedMeshAliasSchema).default({}),
}).strict()

export type PinnedMeshPeer = z.infer<typeof pinnedMeshPeerSchema>
type MeshState = z.infer<typeof meshStateSchema>

const meshSyncResponseSchema = z.object({
  invitation: deviceInvitationSchema,
  workspaceId: z.uuid().optional(),
  syncRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  knownOperationIds: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(10000).default([]),
  knownGroupOperationIds: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(4096).default([]),
  acceptedOperationIds: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(512).default([]),
  acceptedGroupOperationIds: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(256).default([]),
  hasMoreRecords: z.boolean().default(false),
  records: z.array(z.record(z.string(), z.unknown())).max(512).default([]),
  groupRecords: z.array(z.record(z.string(), z.unknown())).max(256).default([]),
  aliases: z.record(z.uuid(), z.string().max(128)).default({}),
  aliasEntries: z.record(z.uuid(), signedMeshAliasSchema).default({}),
}).strict()

export interface MeshWorkspaceExchangePayload {
  workspaceId?: string
  syncRevision?: string
  knownOperationIds: string[]
  knownGroupOperationIds: string[]
  allLocalOperationIds?: readonly string[]
  allLocalGroupOperationIds?: readonly string[]
  acceptedOperationIds?: string[]
  acceptedGroupOperationIds?: string[]
  novelAcceptedCount?: number
  novelGroupAcceptedCount?: number
  hasMoreRecords: boolean
  records: RemoteRecord[]
  groupRecords: GroupSessionConfigRecord[]
  aliases: Record<string, string>
}

export interface MeshNodeExchangeHooks {
  getOutgoingPayload(
    activeRoot?: string,
    peerKnownOperationIds?: readonly string[],
    peerKnownGroupIds?: readonly string[],
    options?: { omitDeltaRecords?: boolean },
  ): Promise<MeshWorkspaceExchangePayload>
  applyIncomingPayload(
    senderId: string,
    senderIdentity: PinnedMeshPeer,
    payload: {
      workspaceId?: string
      syncRevision?: string
      knownOperationIds: readonly string[]
      knownGroupOperationIds: readonly string[]
      records: Record<string, unknown>[]
      groupRecords: Record<string, unknown>[]
      aliases: Record<string, string>
    },
  ): Promise<MeshWorkspaceExchangePayload>
  onMeshStateChanged(): void
}

export interface DevTunnelMeshNodeOptions {
  readonly directory: string
  readonly keys: Pick<DeviceSshKeys, 'get'>
  readonly tunnels: Pick<
    ManagedDevTunnels,
    | 'publish'
    | 'publicEndpoint'
    | 'authorize'
    | 'revoke'
    | 'status'
  > & Partial<Pick<ManagedDevTunnels, 'setMeshCallbacks' | 'syncBeacon' | 'discoverPeers' | 'connectMesh' | 'isExplicitlyStopped'>>
  readonly host: Pick<VSCodeDeviceHost, 'pair' | 'start' | 'ownerId' | 'list' | 'revoke'>
    & Partial<Pick<VSCodeDeviceHost, 'setMeshTrust'>>
  readonly devices: Pick<VSCodeDeviceClient, 'import' | 'connectOwner' | 'disconnectOwner' | 'ownerConnected'>
  readonly identity?: () => Promise<Awaited<ReturnType<typeof readClientIdentity>>>
  readonly hooks: MeshNodeExchangeHooks
}

export class DevTunnelMeshNode {
  private readonly stateFile: string
  private state: MeshState = { schemaVersion: 1, peers: {}, aliases: {}, aliasEntries: {} }
  private loaded = false
  private writing: Promise<void> = Promise.resolve()
  private aliasChain: Promise<void> = Promise.resolve()
  private server?: PeerControlServer
  private starting?: Promise<void>
  private syncing?: Promise<void>
  private readonly pendingSyncRoots = new Set<string>()
  private pendingGlobalSync = false
  private localIdentity?: Awaited<ReturnType<typeof readClientIdentity>>
  private readonly liveStates = new Map<string, { state: GitSyncPeer['state']; error?: string }>()
  private readonly responderSessions = new Map<string, {
    sessionId: string
    ops: Set<string>
    groups: Set<string>
    updatedAt: number
  }>()
  private readonly lastConvergedRevision = new Map<string, string>()
  private closed = false

  constructor(private readonly options: DevTunnelMeshNodeOptions) {
    this.stateFile = join(options.directory, 'dev-tunnel-mesh-peers.json')
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    try {
      this.state = meshStateSchema.parse(await readJsonBounded(this.stateFile, 2 * 1024 * 1024))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Saved Dev Tunnel mesh peer state is invalid and was not overwritten.', { cause: error })
      }
    }
    this.loaded = true
  }

  private saveState(): Promise<void> {
    const op = this.writing.then(async () => {
      if (this.closed) return
      await writeJsonAtomic(this.stateFile, meshStateSchema.parse(this.state))
    })
    this.writing = op.catch(() => undefined)
    return op
  }

  async start(): Promise<void> {
    if (this.closed) return
    this.starting ??= (async () => {
      await this.ensureLoaded()
      const local = await (this.options.identity?.() ?? readClientIdentity(this.options.directory))
      this.localIdentity = local
      const clientKey = await this.options.keys.get('client')
      const server = new PeerControlServer({
        localId: local.clientId,
        workspaceId: MESH_CONTROL_WORKSPACE_ID,
        keyPair: clientKey,
        port: this.state.controlPort,
        authorize: (senderId, publicKey) => {
          const pin = this.state.peers[senderId]
          return !this.closed && Boolean(pin && !pin.blocked && pin.clientPublicKey === publicKey)
        },
        onLink: async (senderId) => {
          const pin = this.state.peers[senderId]
          if (!pin || pin.blocked) throw new Error('Peer is not trusted.')
          return this.issueDeviceInvitation(pin)
        },
        onBinding: async () => ({ workspaceId: MESH_CONTROL_WORKSPACE_ID, operationId: '0'.repeat(64), result: 'already-synced' }),
        onMeshSync: (senderId, payload, signal) => this.handleIncomingMeshSync(senderId, payload, signal),
      })
      let bound: { port: number }
      try {
        bound = await server.start()
      } catch {
        // Fallback to ephemeral port if saved controlPort is busy.
        const fallback = new PeerControlServer({
          localId: local.clientId,
          workspaceId: MESH_CONTROL_WORKSPACE_ID,
          keyPair: clientKey,
          authorize: (senderId, publicKey) => {
            const pin = this.state.peers[senderId]
            return !this.closed && Boolean(pin && !pin.blocked && pin.clientPublicKey === publicKey)
          },
          onLink: async (senderId) => {
            const pin = this.state.peers[senderId]
            if (!pin || pin.blocked) throw new Error('Peer is not trusted.')
            return this.issueDeviceInvitation(pin)
          },
          onBinding: async () => ({ workspaceId: MESH_CONTROL_WORKSPACE_ID, operationId: '0'.repeat(64), result: 'already-synced' }),
          onMeshSync: (senderId, payload, signal) => this.handleIncomingMeshSync(senderId, payload, signal),
        })
        bound = await fallback.start()
        this.server = fallback
      }
      this.server ??= server
      if (this.state.controlPort !== bound.port) {
        this.state.controlPort = bound.port
        await this.saveState()
      }

      // Re-register grants for existing unblocked mesh peers.
      for (const peer of Object.values(this.state.peers)) {
        if (peer.blocked) continue
        const grantId = meshPeerGrantId(local.clientId, peer.deviceId)
        this.server.allow(
          { id: grantId },
          peer.deviceId,
          peer.clientPublicKey,
          () => !this.closed && Boolean(this.state.peers[peer.deviceId] && !this.state.peers[peer.deviceId].blocked),
        )
      }

      const callbacks: DevTunnelMeshCallbacks = {
        getLocalBeacon: async () => {
          const id = await (this.options.identity?.() ?? readClientIdentity(this.options.directory))
          return {
            deviceId: id.clientId,
            username: id.username,
            machineName: id.machineName,
            controlPort: bound.port,
          }
        },
        acceptMeshPeer: (beacon) => this.acceptIncomingBeacon(beacon),
        onSignedIn: () => {
          this.options.hooks.onMeshStateChanged()
        },
      }
      this.options.tunnels.setMeshCallbacks?.(callbacks)
    })()
    return this.starting
  }

  private async acceptIncomingBeacon(
    beacon: TunnelPeerBeacon,
  ): Promise<{ id: string; port: number; current: () => boolean } | undefined> {
    if (this.closed || !this.server || !this.localIdentity || !this.state.controlPort) return undefined
    if (beacon.deviceId === this.localIdentity.clientId) return undefined

    const existing = this.state.peers[beacon.deviceId]
    if (existing?.blocked) {
      return undefined
    }
    if (existing && (existing.clientPublicKey !== beacon.clientPublicKey || existing.hostPublicKey !== beacon.hostPublicKey)) {
      this.liveStates.set(beacon.deviceId, {
        state: 'blocked',
        error: `SSH identity changed for ${beacon.machineName}. Revoke or reset before reconnecting.`,
      })
      this.options.hooks.onMeshStateChanged()
      return undefined
    }

    const updated: PinnedMeshPeer = {
      deviceId: beacon.deviceId,
      username: beacon.username,
      machineName: beacon.machineName,
      clientPublicKey: beacon.clientPublicKey,
      hostPublicKey: beacon.hostPublicKey,
      tunnelId: beacon.tunnelId,
      sshPort: beacon.sshPort,
      ...(beacon.controlPort !== undefined ? { controlPort: beacon.controlPort } : existing?.controlPort !== undefined ? { controlPort: existing.controlPort } : {}),
      blocked: false,
      ...(existing?.pairId ? { pairId: existing.pairId } : {}),
    }
    this.state.peers[beacon.deviceId] = updated
    await this.saveState()

    const grantId = meshPeerGrantId(this.localIdentity.clientId, beacon.deviceId)
    const current = () => !this.closed && Boolean(this.state.peers[beacon.deviceId] && !this.state.peers[beacon.deviceId].blocked)
    this.server.allow({ id: grantId }, beacon.deviceId, beacon.clientPublicKey, current)
    return {
      id: grantId,
      port: this.state.controlPort,
      current,
    }
  }

  private async issueDeviceInvitation(peer: PinnedMeshPeer) {
    const local = this.localIdentity ?? await (this.options.identity?.() ?? readClientIdentity(this.options.directory))
    const pair = await this.options.host.pair(
      { clientId: peer.deviceId, username: peer.username, machineName: peer.machineName },
      peer.clientPublicKey,
      true,
    )
    await this.options.host.setMeshTrust?.(pair.id, true)
    if (peer.pairId !== pair.id) {
      peer.pairId = pair.id
      await this.saveState()
    }
    const port = await this.options.host.start()
    const route = this.options.tunnels.authorize(pair, peer.clientPublicKey, port)
    const ownerId = await this.options.host.ownerId()
    return deviceInvitationSchema.parse({
      schemaVersion: 2,
      provider: 'vscode-copilot-device',
      id: pair.id,
      ownerId,
      ownerClientId: local.clientId,
      machineName: local.machineName,
      participant: pair.participant,
      expiresAt: pair.expiresAt,
      token: pair.token,
      port,
      devTunnel: route,
    })
  }

  private queueAliasWork<T>(fn: () => Promise<T>): Promise<T> {
    const work = this.aliasChain.then(fn)
    this.aliasChain = work.then(() => undefined, () => undefined)
    return work
  }

  private async signAliasEntry(deviceId: string, alias: string | null, nextVersion: number): Promise<SignedMeshAlias> {
    const normalized = machineAliasChangeSchema.parse(alias)
    if (nextVersion <= 0 || nextVersion > MAX_ALIAS_LAMPORT_VERSION) {
      throw new Error('Alias Lamport version limit reached.')
    }
    const local = this.localIdentity ?? await (this.options.identity?.() ?? readClientIdentity(this.options.directory))
    const clientKey = await this.options.keys.get('client')
    const parsed = ssh2.utils.parseKey(clientKey.privateKey)
    if (parsed instanceof Error || Array.isArray(parsed)) {
      throw new Error('Cannot load local Ed25519 signing key for alias.')
    }
    const updatedAt = new Date().toISOString()
    const signingBytes = Buffer.from(
      `TaskCon.MeshAlias.v1\n${canonicalJson({
        actorId: local.clientId,
        alias: normalized,
        deviceId,
        updatedAt,
        version: nextVersion,
      })}`,
      'utf8',
    )
    const sig = parsed.sign(signingBytes)
    if (sig instanceof Error) throw sig
    return signedMeshAliasSchema.parse({
      deviceId,
      alias: normalized,
      version: nextVersion,
      updatedAt,
      actorId: local.clientId,
      actorPublicKey: clientKey.publicKey,
      signature: sig.toString('base64'),
    })
  }

  private verifyAliasFallback(
    entry: SignedMeshAlias,
    blockedActors: ReadonlySet<string>,
    pinnedKeys: Readonly<Record<string, string>>,
  ): boolean {
    if (entry.version <= 0 || entry.version > MAX_ALIAS_LAMPORT_VERSION) return false
    if (blockedActors.has(entry.actorId)) return false
    const pinned = pinnedKeys[entry.actorId]
    if (!pinned || pinned !== entry.actorPublicKey) return false
    if (entry.alias !== null && !machineAliasSchema.safeParse(entry.alias).success) return false
    const key = ssh2.utils.parseKey(entry.actorPublicKey)
    if (key instanceof Error || Array.isArray(key)) return false
    const sigBytes = Buffer.from(entry.signature, 'base64')
    if (sigBytes.length !== 64 || sigBytes.toString('base64') !== entry.signature) return false
    const signingBytes = Buffer.from(
      `TaskCon.MeshAlias.v1\n${canonicalJson({
        actorId: entry.actorId,
        alias: entry.alias,
        deviceId: entry.deviceId,
        updatedAt: entry.updatedAt,
        version: entry.version,
      })}`,
      'utf8',
    )
    return key.verify(signingBytes, sigBytes) === true
  }

  private mergeIncomingAliasEntries(
    incoming: Readonly<Record<string, SignedMeshAlias>>,
    legacyAliases: Readonly<Record<string, string>> = {},
  ): Promise<boolean> {
    return this.queueAliasWork(async () => {
      await this.ensureLoaded()
      const blockedActors = Object.values(this.state.peers)
        .filter((p) => p.blocked)
        .map((p) => p.deviceId)
      const pinnedKeys: Record<string, string> = {}
      for (const p of Object.values(this.state.peers)) {
        pinnedKeys[p.deviceId] = p.clientPublicKey
      }
      const local = this.localIdentity ?? await (this.options.identity?.() ?? readClientIdentity(this.options.directory))
      this.localIdentity = local
      const ownKey = await this.options.keys.get('client').catch(() => undefined)
      if (ownKey) pinnedKeys[local.clientId] = ownKey.publicKey

      const preservedLegacy: Record<string, string> = {}
      for (const [id, val] of Object.entries(this.state.aliases)) {
        if (!this.state.aliasEntries[id] && machineAliasSchema.safeParse(val).success) {
          preservedLegacy[id] = val
        }
      }
      for (const [id, raw] of Object.entries(legacyAliases)) {
        const trimmed = raw.trim()
        if (
          !this.state.aliasEntries[id]
          && !Object.hasOwn(incoming, id)
          && machineAliasSchema.safeParse(trimmed).success
        ) {
          preservedLegacy[id] = trimmed
        }
      }

      let changed = false
      if (Object.keys(incoming).length || Object.keys(this.state.aliasEntries).length) {
        try {
          const reconciled = await getSharedRustKernel().reconcileSignedAliases({
            local: this.state.aliasEntries,
            incoming,
            blockedActors,
            pinnedKeys,
          })
          this.state.aliasEntries = reconciled.entries
          const nextActive: Record<string, string> = { ...reconciled.activeAliases }
          for (const [id, val] of Object.entries(preservedLegacy)) {
            if (!this.state.aliasEntries[id]) nextActive[id] = val
          }
          changed = reconciled.changed || canonicalJson(nextActive) !== canonicalJson(this.state.aliases)
          this.state.aliases = nextActive
        } catch {
          const blockedSet = new Set(blockedActors)
          const merged: Record<string, SignedMeshAlias> = {}
          const orderCmp = (a: SignedMeshAlias, b: SignedMeshAlias): number => {
            if (a.version !== b.version) return a.version - b.version
            if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1
            if (a.actorId !== b.actorId) return a.actorId < b.actorId ? -1 : 1
            return a.signature === b.signature ? 0 : (a.signature < b.signature ? -1 : 1)
          }
          for (const [k, v] of Object.entries(this.state.aliasEntries)) {
            if (k === v.deviceId && this.verifyAliasFallback(v, blockedSet, pinnedKeys)) {
              merged[k] = v
            }
          }
          for (const [k, cand] of Object.entries(incoming)) {
            if (k !== cand.deviceId || !this.verifyAliasFallback(cand, blockedSet, pinnedKeys)) continue
            const cur = merged[k]
            if (!cur || orderCmp(cur, cand) < 0) {
              merged[k] = cand
            }
          }
          const active: Record<string, string> = {}
          for (const [k, entry] of Object.entries(merged)) {
            if (entry.alias !== null) active[k] = entry.alias
          }
          for (const [id, val] of Object.entries(preservedLegacy)) {
            if (!merged[id]) active[id] = val
          }
          changed = canonicalJson(merged) !== canonicalJson(this.state.aliasEntries)
            || canonicalJson(active) !== canonicalJson(this.state.aliases)
          this.state.aliasEntries = merged
          this.state.aliases = active
        }
      } else if (Object.keys(preservedLegacy).length) {
        changed = canonicalJson(preservedLegacy) !== canonicalJson(this.state.aliases)
        this.state.aliases = preservedLegacy
      }
      if (changed) await this.saveState()
      return changed
    })
  }

  private async handleIncomingMeshSync(
    senderId: string,
    payload: PeerMeshSyncPayload,
    signal: AbortSignal,
  ): Promise<unknown> {
    signal.throwIfAborted()
    const pin = this.state.peers[senderId]
    if (!pin || pin.blocked || payload.caller.deviceId !== senderId) {
      throw new Error('Sender is not authorized in Dev Tunnel mesh.')
    }
    if (pin.clientPublicKey !== payload.caller.clientPublicKey || pin.hostPublicKey !== payload.caller.hostPublicKey) {
      throw new Error('Sender SSH key does not match pinned mesh identity.')
    }
    if (payload.caller.tunnelId) {
      const parsedTunnel = devTunnelIdSchema.safeParse(payload.caller.tunnelId)
      if (parsedTunnel.success) pin.tunnelId = parsedTunnel.data
    }
    if (payload.caller.sshPort) pin.sshPort = payload.caller.sshPort
    if (payload.caller.controlPort) pin.controlPort = payload.caller.controlPort
    pin.username = payload.caller.username
    pin.machineName = payload.caller.machineName
    await this.saveState()

    await this.mergeIncomingAliasEntries(payload.aliasEntries, payload.aliases)

    // Accumulate caller's known operation IDs across paginated requests within a bounded syncSessionId:
    const now = Date.now()
    for (const [k, s] of this.responderSessions) {
      if (now - s.updatedAt > 120_000) this.responderSessions.delete(k)
    }
    let effectiveKnownOps: readonly string[] = payload.knownOperationIds
    let effectiveKnownGroups: readonly string[] = payload.knownGroupOperationIds
    if (payload.workspaceId && payload.syncSessionId) {
      const sessionKey = `${senderId}:${payload.workspaceId}`
      let session = this.responderSessions.get(sessionKey)
      if (!session || session.sessionId !== payload.syncSessionId || payload.page === 0) {
        if (!session && this.responderSessions.size >= 32) {
          const oldestKey = this.responderSessions.keys().next().value
          if (oldestKey) this.responderSessions.delete(oldestKey)
        }
        session = {
          sessionId: payload.syncSessionId,
          ops: new Set<string>(),
          groups: new Set<string>(),
          updatedAt: now,
        }
        this.responderSessions.set(sessionKey, session)
      }
      session.updatedAt = now
      for (const id of payload.knownOperationIds) {
        if (session.ops.size < 10000) session.ops.add(id)
      }
      for (const id of payload.knownGroupOperationIds) {
        if (session.groups.size < 4096) session.groups.add(id)
      }
      for (const raw of payload.records) {
        if (typeof raw.operationId === 'string' && /^[a-f0-9]{64}$/.test(raw.operationId) && session.ops.size < 10000) {
          session.ops.add(raw.operationId)
        }
      }
      for (const raw of payload.groupRecords) {
        if (typeof raw.operationId === 'string' && /^[a-f0-9]{64}$/.test(raw.operationId) && session.groups.size < 4096) {
          session.groups.add(raw.operationId)
        }
      }
      effectiveKnownOps = [...session.ops]
      effectiveKnownGroups = [...session.groups]
    }

    const invitation = await this.issueDeviceInvitation(pin)
    const activeSession = payload.workspaceId && payload.syncSessionId
      ? this.responderSessions.get(`${senderId}:${payload.workspaceId}`)
      : undefined
    const replyState = await this.options.hooks.applyIncomingPayload(senderId, pin, {
      workspaceId: payload.workspaceId,
      syncRevision: payload.syncRevision,
      knownOperationIds: effectiveKnownOps,
      knownGroupOperationIds: effectiveKnownGroups,
      records: payload.records,
      groupRecords: payload.groupRecords,
      aliases: { ...this.state.aliases },
    })
    if (activeSession) {
      for (const rec of replyState.records) {
        if (activeSession.ops.size < 10000) activeSession.ops.add(rec.operationId)
      }
      for (const grp of replyState.groupRecords) {
        if (activeSession.groups.size < 4096) activeSession.groups.add(grp.operationId)
      }
    }
    this.liveStates.set(senderId, { state: 'linked' })
    this.options.hooks.onMeshStateChanged()

    return {
      invitation,
      ...(replyState.workspaceId ? { workspaceId: replyState.workspaceId } : {}),
      ...(replyState.syncRevision ? { syncRevision: replyState.syncRevision } : {}),
      knownOperationIds: replyState.knownOperationIds,
      knownGroupOperationIds: replyState.knownGroupOperationIds,
      acceptedOperationIds: replyState.acceptedOperationIds ?? [],
      acceptedGroupOperationIds: replyState.acceptedGroupOperationIds ?? [],
      hasMoreRecords: replyState.hasMoreRecords,
      records: replyState.records as unknown as Record<string, unknown>[],
      groupRecords: replyState.groupRecords as unknown as Record<string, unknown>[],
      aliases: { ...this.state.aliases },
      aliasEntries: { ...this.state.aliasEntries },
    }
  }

  async restorePairedHostRoutes(): Promise<void> {
    await this.ensureLoaded()
    if (!this.options.tunnels.publicEndpoint()) return
    const pairs = await this.options.host.list()
    for (const peer of Object.values(this.state.peers)) {
      if (peer.blocked || !peer.pairId) continue
      const pair = pairs.find((item) => item.id === peer.pairId && Date.parse(item.expiresAt) > Date.now())
      if (!pair) continue
      await this.options.host.setMeshTrust?.(pair.id, true)
      const port = await this.options.host.start()
      this.options.tunnels.authorize(pair, peer.clientPublicKey, port)
    }
  }

  getAliases(): Readonly<Record<string, string>> {
    return { ...this.state.aliases }
  }

  /**
   * Reconciles signed global mesh aliases (including `alias: null` deletion tombstones)
   * with workspace `RemoteRecord` alias entities by timestamp so tombstones never resurrect.
   */
  resolveEffectiveAliases(
    storeAliases: Readonly<Record<string, string>>,
    storeEntities?: Readonly<Record<string, { state: string; value?: { createdAt: string } }>>,
  ): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [deviceId, alias] of Object.entries(this.state.aliases)) {
      const entry = this.state.aliasEntries[deviceId]
      if (entry && this.state.peers[entry.actorId]?.blocked) continue
      out[deviceId] = alias
    }
    for (const [deviceId, storeAlias] of Object.entries(storeAliases)) {
      const rawEntry = this.state.aliasEntries[deviceId]
      const meshEntry = rawEntry && !this.state.peers[rawEntry.actorId]?.blocked ? rawEntry : undefined
      const storeCreatedAt = storeEntities?.[`alias:${deviceId}`]?.value?.createdAt
      if (!meshEntry || (storeCreatedAt && storeCreatedAt > meshEntry.updatedAt)) {
        out[deviceId] = storeAlias
      } else if (meshEntry.alias === null) {
        delete out[deviceId]
      } else {
        out[deviceId] = meshEntry.alias
      }
    }
    if (storeEntities) {
      for (const [key, entity] of Object.entries(storeEntities)) {
        if (!key.startsWith('alias:') || entity.state !== 'deleted') continue
        const deviceId = key.slice('alias:'.length)
        const rawEntry = this.state.aliasEntries[deviceId]
        const meshEntry = rawEntry && !this.state.peers[rawEntry.actorId]?.blocked ? rawEntry : undefined
        const deletedAt = entity.value?.createdAt
        if (!meshEntry || (deletedAt && deletedAt >= meshEntry.updatedAt)) {
          delete out[deviceId]
        }
      }
    }
    return out
  }

  setLocalAlias(deviceId: string, alias: string | null): Promise<void> {
    return this.queueAliasWork(async () => {
      await this.ensureLoaded()
      const currentVersion = this.state.aliasEntries[deviceId]?.version ?? 0
      const nextVersion = Math.min(currentVersion + 1, MAX_ALIAS_LAMPORT_VERSION)
      const signed = await this.signAliasEntry(deviceId, alias, nextVersion)
      this.state.aliasEntries[deviceId] = signed
      if (signed.alias !== null) {
        this.state.aliases[deviceId] = signed.alias
      } else {
        delete this.state.aliases[deviceId]
      }
      await this.saveState()
    })
  }

  getPinnedPeers(): PinnedMeshPeer[] {
    return Object.values(this.state.peers).map((p) => structuredClone(p))
  }

  peerStatuses(localDeviceId?: string): GitSyncPeer[] {
    const items: GitSyncPeer[] = []
    for (const peer of Object.values(this.state.peers)) {
      if (peer.deviceId === localDeviceId) continue
      if (peer.blocked) {
        items.push({
          deviceId: peer.deviceId,
          machineName: peer.machineName,
          state: 'blocked',
          error: 'This device is locally revoked.',
        })
        continue
      }
      const live = this.liveStates.get(peer.deviceId)
      items.push({
        deviceId: peer.deviceId,
        machineName: peer.machineName,
        state: live?.state ?? 'discovered',
        ...(live?.error ? { error: live.error } : {}),
      })
    }
    return items.sort((a, b) => a.deviceId.localeCompare(b.deviceId))
  }

  async syncMesh(activeRoot?: string, callerSignal: AbortSignal = AbortSignal.timeout(45000)): Promise<void> {
    if (this.closed) return
    callerSignal.throwIfAborted()
    await this.start()
    const discoverPeers = this.options.tunnels.discoverPeers?.bind(this.options.tunnels)
    const connectMesh = this.options.tunnels.connectMesh?.bind(this.options.tunnels)
    if (!discoverPeers || !connectMesh) {
      return
    }
    if (activeRoot) this.pendingSyncRoots.add(activeRoot)
    else this.pendingGlobalSync = true

    if (!this.syncing) {
      const run = (async () => {
        while (!this.closed && (this.pendingSyncRoots.size > 0 || this.pendingGlobalSync)) {
          const rootsToSync: Array<string | undefined> = []
          if (this.pendingSyncRoots.size > 0) {
            rootsToSync.push(...this.pendingSyncRoots)
            this.pendingSyncRoots.clear()
            this.pendingGlobalSync = false
          } else {
            this.pendingGlobalSync = false
            rootsToSync.push(undefined)
          }

          const cycleSignal = AbortSignal.timeout(45000)
          const cachedStatus = await this.options.tunnels.status(false)
          const freshStatus = cachedStatus.account
            ? cachedStatus
            : await this.options.tunnels.status(true).catch(() => cachedStatus)
          if (!freshStatus.account) {
            return
          }

          if (!this.options.tunnels.publicEndpoint() && !this.options.tunnels.isExplicitlyStopped?.()) {
            await this.options.tunnels.publish()
          }
          if (this.options.tunnels.publicEndpoint()) {
            await this.options.tunnels.syncBeacon?.(cycleSignal).catch(() => undefined)
          }
          if (!this.options.tunnels.publicEndpoint()) {
            return
          }

          const discovered = await discoverPeers(cycleSignal).catch(() => [] as TunnelPeerBeacon[])
          const local = this.localIdentity ?? await (this.options.identity?.() ?? readClientIdentity(this.options.directory))
          this.localIdentity = local
          const candidates = new Map<string, TunnelPeerBeacon>()

          for (const beacon of discovered) {
            if (beacon.deviceId === local.clientId) continue
            const prior = this.state.peers[beacon.deviceId]
            if (prior?.blocked) continue
            if (prior && (prior.clientPublicKey !== beacon.clientPublicKey || prior.hostPublicKey !== beacon.hostPublicKey)) {
              this.liveStates.set(beacon.deviceId, {
                state: 'blocked',
                error: `Device ${beacon.machineName} changed SSH keys. Revoke or reset before reconnecting.`,
              })
              continue
            }
            this.state.peers[beacon.deviceId] = {
              deviceId: beacon.deviceId,
              username: beacon.username,
              machineName: beacon.machineName,
              clientPublicKey: beacon.clientPublicKey,
              hostPublicKey: beacon.hostPublicKey,
              tunnelId: beacon.tunnelId,
              sshPort: beacon.sshPort,
              ...(beacon.controlPort !== undefined ? { controlPort: beacon.controlPort } : {}),
              blocked: false,
              ...(prior?.pairId ? { pairId: prior.pairId } : {}),
            }
            candidates.set(beacon.deviceId, beacon)
          }

          for (const saved of Object.values(this.state.peers)) {
            if (saved.blocked || saved.deviceId === local.clientId || candidates.has(saved.deviceId)) continue
            if (saved.tunnelId && saved.sshPort && saved.controlPort) {
              candidates.set(saved.deviceId, {
                tunnelId: saved.tunnelId,
                deviceId: saved.deviceId,
                username: saved.username,
                machineName: saved.machineName,
                hostPublicKey: saved.hostPublicKey,
                clientPublicKey: saved.clientPublicKey,
                sshPort: saved.sshPort,
                controlPort: saved.controlPort,
              })
            }
          }
          await this.saveState()

          if (!candidates.size) {
            this.options.hooks.onMeshStateChanged()
            continue
          }

          const [clientKey, hostKey] = await Promise.all([
            this.options.keys.get('client'),
            this.options.keys.get('host'),
          ])
          const ownEndpoint = this.options.tunnels.publicEndpoint()

          for (const currentRoot of rootsToSync) {
            if (this.closed || cycleSignal.aborted) break
            await Promise.allSettled([...candidates.values()].map(async (peer) => {
              if (!peer.controlPort || this.state.peers[peer.deviceId]?.blocked) return
              if (currentRoot && await this.options.devices.ownerConnected(currentRoot, peer.deviceId).catch(() => false)) {
                this.liveStates.set(peer.deviceId, { state: 'linked' })
              } else {
                this.liveStates.set(peer.deviceId, { state: 'connecting' })
                this.options.hooks.onMeshStateChanged()
              }

              try {
                const grantId = meshPeerGrantId(peer.deviceId, local.clientId)
                const syncSessionId = randomUUID()
                const accumulatedPeerKnownOps = new Set<string>()
                const accumulatedPeerKnownGroups = new Set<string>()
                const attemptedOutgoingOps = new Set<string>()
                const attemptedOutgoingGroups = new Set<string>()
                const sentKnownOpsToPeer = new Set<string>()
                const sentKnownGroupsToPeer = new Set<string>()
                let initializedPeerKnown = false
                let lastInvitation: z.infer<typeof deviceInvitationSchema> | undefined

                // Bounded multi-page anti-entropy loop guarantees full causal DAG convergence up to 10,000 records!
                for (let page = 0; page < 128; page++) {
                  cycleSignal.throwIfAborted()
                  const probeOnlyPage0 = page === 0
                  const outgoing = await this.options.hooks.getOutgoingPayload(
                    currentRoot,
                    initializedPeerKnown ? [...new Set([...accumulatedPeerKnownOps, ...attemptedOutgoingOps])] : undefined,
                    initializedPeerKnown ? [...new Set([...accumulatedPeerKnownGroups, ...attemptedOutgoingGroups])] : undefined,
                    { omitDeltaRecords: probeOnlyPage0 },
                  )
                  for (const r of outgoing.records) attemptedOutgoingOps.add(r.operationId)
                  for (const g of outgoing.groupRecords) attemptedOutgoingGroups.add(g.operationId)

                  const allLocalOps = outgoing.allLocalOperationIds ?? outgoing.knownOperationIds
                  const allLocalGroups = outgoing.allLocalGroupOperationIds ?? outgoing.knownGroupOperationIds
                  const wireOpsSlice: string[] = []
                  for (const id of allLocalOps) {
                    if (!sentKnownOpsToPeer.has(id)) {
                      wireOpsSlice.push(id)
                      sentKnownOpsToPeer.add(id)
                      if (wireOpsSlice.length >= 800) break
                    }
                  }
                  const wireGroupsSlice: string[] = []
                  for (const id of allLocalGroups) {
                    if (!sentKnownGroupsToPeer.has(id)) {
                      wireGroupsSlice.push(id)
                      sentKnownGroupsToPeer.add(id)
                      if (wireGroupsSlice.length >= 256) break
                    }
                  }
                  const knownIdsComplete =
                    allLocalOps.every((id) => sentKnownOpsToPeer.has(id))
                    && allLocalGroups.every((id) => sentKnownGroupsToPeer.has(id))

                  const rawResponse = await callPeer({
                    workspaceId: MESH_CONTROL_WORKSPACE_ID,
                    local: { deviceId: local.clientId, keyPair: clientKey },
                    recipient: {
                      deviceId: peer.deviceId,
                      clientPublicKey: peer.clientPublicKey,
                      hostPublicKey: peer.hostPublicKey,
                    },
                    grantId,
                    route: {
                      kind: 'dev-tunnel',
                      tunnelId: peer.tunnelId,
                      sshPort: peer.sshPort,
                      hostPublicKey: peer.hostPublicKey,
                      clientPublicKey: clientKey.publicKey,
                    },
                    targetPort: peer.controlPort,
                    transport: {
                      connect: (_route, _grantId, targetPort, connectSignal) =>
                        connectMesh(peer, targetPort, connectSignal),
                    },
                    timeoutMs: 30000,
                  }, 'mesh.sync', {
                    caller: {
                      deviceId: local.clientId,
                      username: local.username,
                      machineName: local.machineName,
                      clientPublicKey: clientKey.publicKey,
                      hostPublicKey: hostKey.publicKey,
                      ...(ownEndpoint ? { tunnelId: ownEndpoint.tunnelId, sshPort: ownEndpoint.sshPort } : {}),
                      ...(this.state.controlPort ? { controlPort: this.state.controlPort } : {}),
                    },
                    ...(outgoing.workspaceId ? { workspaceId: outgoing.workspaceId } : {}),
                    syncSessionId,
                    page,
                    ...(outgoing.syncRevision ? { syncRevision: outgoing.syncRevision } : {}),
                    knownIdsComplete,
                    knownOperationIds: wireOpsSlice,
                    knownGroupOperationIds: wireGroupsSlice,
                    records: outgoing.records as unknown as Record<string, unknown>[],
                    groupRecords: outgoing.groupRecords as unknown as Record<string, unknown>[],
                    aliases: { ...this.state.aliases },
                    aliasEntries: { ...this.state.aliasEntries },
                  }, cycleSignal)

                  const response = meshSyncResponseSchema.parse(rawResponse)
                  lastInvitation = response.invitation
                  await this.mergeIncomingAliasEntries(response.aliasEntries, response.aliases)

                  const incomingApplied = await this.options.hooks.applyIncomingPayload(
                    peer.deviceId,
                    this.state.peers[peer.deviceId],
                    {
                      workspaceId: response.workspaceId,
                      syncRevision: response.syncRevision,
                      knownOperationIds: response.knownOperationIds,
                      knownGroupOperationIds: response.knownGroupOperationIds,
                      records: response.records,
                      groupRecords: response.groupRecords,
                      aliases: { ...this.state.aliases },
                    },
                  )

                  // 1-RTT steady-state short-circuit when workspace syncRevisions already match!
                  if (
                    outgoing.workspaceId
                    && response.workspaceId === outgoing.workspaceId
                    && response.syncRevision
                    && (
                      (response.syncRevision === outgoing.syncRevision
                        && response.records.length === 0
                        && response.groupRecords.length === 0)
                      || incomingApplied.syncRevision === response.syncRevision
                    )
                  ) {
                    this.lastConvergedRevision.set(`${peer.deviceId}:${outgoing.workspaceId}`, response.syncRevision)
                    break
                  }

                  const prevOpsSize = accumulatedPeerKnownOps.size
                  const prevGroupsSize = accumulatedPeerKnownGroups.size
                  for (const id of response.knownOperationIds) accumulatedPeerKnownOps.add(id)
                  for (const id of response.acceptedOperationIds) accumulatedPeerKnownOps.add(id)
                  for (const id of response.knownGroupOperationIds) accumulatedPeerKnownGroups.add(id)
                  for (const id of response.acceptedGroupOperationIds) accumulatedPeerKnownGroups.add(id)

                  const gainedOps = accumulatedPeerKnownOps.size - prevOpsSize
                  const gainedGroups = accumulatedPeerKnownGroups.size - prevGroupsSize
                  const weIngestedNovelOps = (incomingApplied.novelAcceptedCount ?? 0) > 0
                  const weIngestedNovelGroups = (incomingApplied.novelGroupAcceptedCount ?? 0) > 0
                  const moreToAttempt = outgoing.hasMoreRecords || response.hasMoreRecords

                  if (
                    initializedPeerKnown
                    && knownIdsComplete
                    && !moreToAttempt
                    && gainedOps === 0
                    && gainedGroups === 0
                    && !weIngestedNovelOps
                    && !weIngestedNovelGroups
                  ) {
                    break
                  }
                  initializedPeerKnown = true

                  if (!response.hasMoreRecords && !outgoing.hasMoreRecords && !probeOnlyPage0 && knownIdsComplete) {
                    if (response.workspaceId && response.workspaceId === outgoing.workspaceId) {
                      const latestOps = incomingApplied.allLocalOperationIds ?? allLocalOps
                      const latestGroups = incomingApplied.allLocalGroupOperationIds ?? allLocalGroups
                      const missingAnyOps = latestOps.some(
                        (id) => !accumulatedPeerKnownOps.has(id) && !attemptedOutgoingOps.has(id),
                      )
                      const missingAnyGroups = latestGroups.some(
                        (id) => !accumulatedPeerKnownGroups.has(id) && !attemptedOutgoingGroups.has(id),
                      )
                      if (missingAnyOps || missingAnyGroups) continue
                    }
                    break
                  }
                }

                this.liveStates.set(peer.deviceId, { state: 'linked' })
                this.options.hooks.onMeshStateChanged()

                if (lastInvitation && currentRoot && !this.state.peers[peer.deviceId]?.blocked) {
                  await this.options.devices.import(currentRoot, lastInvitation, true, true)
                  void this.options.devices.connectOwner(currentRoot, peer.deviceId).catch(() => undefined)
                }
              } catch (error) {
                this.liveStates.set(peer.deviceId, {
                  state: 'offline',
                  error: error instanceof Error ? error.message : 'Peer is currently offline.',
                })
                this.options.hooks.onMeshStateChanged()
              }
            }))
          }
        }
      })().finally(() => {
        if (this.syncing === run) this.syncing = undefined
      })
      this.syncing = run
    }

    return abortable(this.syncing, callerSignal)
  }

  async ensureOwnerConnected(root: string, ownerClientId: string, signal: AbortSignal): Promise<boolean> {
    await this.start()
    const saved = this.state.peers[ownerClientId]
    if (saved?.blocked) throw new Error('The selected owner is locally revoked.')
    await this.syncMesh(root, signal)
    return this.options.devices.ownerConnected(root, ownerClientId)
  }

  async revokePeer(deviceId: string, activeRoots: readonly string[]): Promise<void> {
    await this.ensureLoaded()
    const peer = this.state.peers[deviceId]
    if (!peer) return
    peer.blocked = true
    this.liveStates.set(deviceId, { state: 'blocked', error: 'This device is locally revoked.' })
    for (const key of this.responderSessions.keys()) {
      if (key.startsWith(`${deviceId}:`)) this.responderSessions.delete(key)
    }
    if (this.localIdentity) {
      const grantId = meshPeerGrantId(this.localIdentity.clientId, deviceId)
      this.server?.revoke(grantId)
      this.options.tunnels.revoke(grantId)
    }
    if (peer.pairId) {
      this.options.tunnels.revoke(peer.pairId)
      await this.options.host.setMeshTrust?.(peer.pairId, false).catch(() => undefined)
      await this.options.host.revoke(peer.pairId).catch(() => undefined)
      delete peer.pairId
    }
    await this.queueAliasWork(async () => {
      for (const [targetId, entry] of Object.entries(this.state.aliasEntries)) {
        if (entry.actorId === deviceId) {
          delete this.state.aliasEntries[targetId]
          delete this.state.aliases[targetId]
        }
      }
      await this.saveState()
    })
    await Promise.allSettled(activeRoots.map((root) => this.options.devices.disconnectOwner(root, deviceId)))
    this.options.hooks.onMeshStateChanged()
  }

  async close(): Promise<void> {
    this.closed = true
    this.options.tunnels.setMeshCallbacks?.(undefined)
    await this.starting?.catch(() => undefined)
    await this.syncing?.catch(() => undefined)
    await this.server?.close().catch(() => undefined)
    await this.writing.catch(() => undefined)
  }
}
