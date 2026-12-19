import { createHash, randomUUID } from 'node:crypto'
import { watch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import ssh2 from 'ssh2'
import { z } from 'zod'
import type { WorkspaceGitSyncStatus } from '../../shared/gitSync'
import { PRIVATE_DEVICE_RENEWAL_MS } from '../../shared/deviceTrust'
import type { AgentHostTarget } from '../../shared/agentHost'
import type { GroupSessionId } from '../../shared/groupSessions'
import type { DeviceRecord, RemoteConfigSnapshot, RemoteRecord } from '../../shared/remoteConfig'
import { readClientIdentity } from '../clientIdentity'
import type { PendingGroupConfigMutation } from '../groupSessionService'
import type { DeviceSshKeys } from '../devTunnel/identity'
import type { ManagedDevTunnels } from '../devTunnel/manager'
import { sshFingerprint } from '../devTunnel/protocol'
import { canonicalPolicyRoot } from '../linkedSessionPolicy'
import { registerRepositorySessionLinksBackend } from '../repositorySessionLinks'
import { getSharedRustKernel } from '../sidecar/rustKernelClient'
import { readJsonBounded, writeJsonAtomic } from '../shared/storage'
import { deviceInvitationSchema } from '../vscodeDeviceProtocol'
import { agentHostTargetSchema } from '../agentHostProtocol'
import { logAgentHostDiagnostic, measureAgentHostDiagnostic } from '../agentHostDiagnostics'
import { DeviceRequestError } from '../vscodeDeviceHttp'
import type { VSCodeDeviceClient } from '../vscodeDeviceClient'
import type { VSCodeDeviceHost } from '../vscodeDeviceHost'
import { LocalEnrollments, initialWorkspaceId } from './enrollment'
import type { WorkspaceEnrollment } from './enrollment'
import type { WorkspaceGitReplica as GitReplica, WorkspaceGitOptions as GitReplicaOptions } from './workspaceGit'
import { GitSyncError } from './git'
import { BindingOverlay } from './overlay'
import { PeerLinks } from './peers'
import type { PeerConnection, PublicPeer, PublicPeerGrant } from './peers'
import { PeerControlError, PeerControlServer, callPeer } from './peerControl'
import { RemoteSyncScheduler } from './scheduler'
import { LocalSettingsFile } from './settingsFile'
import type { RemoteSettingChanges, RemoteSettings } from './settingsFile'
import { RemoteConfigStore } from './store'
import {
  appendGroupSessionConfigRecord,
  createGroupSessionConfigRecord,
  groupSessionRecordPath,
  parseGroupSessionConfigRecord,
  readGroupSessionConfigRecords,
  resolveGroupSessionConfigs,
  serializeGroupSessionConfigRecord,
  unionGroupSessionConfigRecords,
  verifyGroupSessionConfigRecord,
} from './groupSessionRecords'
import type {
  GroupSessionConfigRecord,
  GroupSessionConfigTrust,
  ResolvedGroupSessionConfigs,
} from './groupSessionRecords'
import { DevTunnelMeshNode, type PinnedMeshPeer } from './meshNode'
import {
  appendRecord, bindingTargets, canonicalJson, parseRecord, readRecords, recordClosure, recordDependencies, recordPath, RemoteConfigError, resolveRecords, serializeRecord, unionRecords, verifyRecordSignature,
} from './records'
import type { RecordTrust } from './records'
import {
  assertMigrationReady, baselineAllowsRecord, baselineDescriptor, baselineFile, baselineGrant, migrationGateFile,
  planHash, readWorkspaceDescriptor, type BaselinePin,
} from './trustBaseline'

const runtimeSchema = z.object({
  schemaVersion: z.union([z.literal(2), z.literal(3)]), workspaceId: z.uuid(), recordsRoot: z.string().min(1),
  controlPort: z.number().int().min(1024).max(65535).optional(),
  managedPairs: z.record(z.uuid(), z.uuid()).default({}),
}).strict()
type RuntimeMetadata = z.infer<typeof runtimeSchema>
interface Runtime {
  root: string
  directory: string
  metadata: RuntimeMetadata
  enrollment: WorkspaceEnrollment
  local: Awaited<ReturnType<typeof readClientIdentity>>
  localClientKey: Awaited<ReturnType<DeviceSshKeys['get']>>
  store: RemoteConfigStore
  groupRecordsRoot: string
  groupOutboxRoot: string
  groupTrust: GroupSessionConfigTrust
  sign(bytes: Buffer): Buffer
  pendingGroupCount: number
  groupDrainWork?: Promise<boolean>
  groupDrainAgain: boolean
  scheduler: RemoteSyncScheduler
  control: PeerControlServer
  peers: PeerLinks
  settings: LocalSettingsFile
  replica?: Replica
  disposeBackend(): void
  snapshot?: RemoteConfigSnapshot
  lastSyncedHead?: string
  refreshWork?: Promise<RemoteConfigSnapshot>
  refreshGeneration: number
  statusKey?: string
  bindingKey?: string
  recordWatchers: FSWatcher[]
  refreshTimer?: ReturnType<typeof setTimeout>
  status: WorkspaceGitSyncStatus
  ownRevision: string
  grants: Map<string, string>
  grantedPairs: Map<string, string>
  revokingPairs: Map<string, Promise<void>>
  network: Set<Promise<void>>
  peerWork?: Promise<void>
  peerAgain: boolean
  peerConnections: Map<string, Promise<PeerConnection>>
  recoveredOwners: Set<string>
  closed: boolean
  generation: number
  grantWork: Set<Promise<unknown>>
  disconnecting?: Promise<void>
  connectionAbort: AbortController
  baseline?: BaselinePin
  baselineInvalid: boolean
}
type Replica = Pick<GitReplica, 'root' | 'workspaceRelativePath' | 'remote' | 'branch' | 'upstreamUrl' | 'sync' | 'close' | 'assertUpstream'> & Partial<Pick<GitReplica, 'hasChangesSince'>>
export interface GroupSessionSyncBridge {
  collectConfigMutationsForSync(root: string, knownGroupIds: ReadonlySet<GroupSessionId>): Promise<PendingGroupConfigMutation[]>
  acknowledgeConfigMutations(root: string, mutationIds: readonly string[]): Promise<void>
  applySyncedConfigs(root: string, resolved: ResolvedGroupSessionConfigs): Promise<boolean>
}

export interface WorkspaceSyncOptions {
  directory: string
  keys: Pick<DeviceSshKeys, 'get'>
  tunnels: Pick<ManagedDevTunnels, 'publish' | 'publicEndpoint' | 'authorize' | 'authorizeTrust' | 'revoke' | 'connect'>
    & Partial<Pick<ManagedDevTunnels, 'status' | 'setMeshCallbacks' | 'syncBeacon' | 'discoverPeers' | 'connectMesh' | 'isExplicitlyStopped'>>
  host: Pick<VSCodeDeviceHost, 'pair' | 'setWorkspace' | 'start' | 'ownerId' | 'list' | 'revoke'>
    & Partial<Pick<VSCodeDeviceHost, 'setMeshTrust'>>
  devices: Pick<VSCodeDeviceClient, 'import' | 'connectOwner' | 'reconnectOwner' | 'disconnectOwner' | 'ownerConnected' | 'publicIdentities'>
  groupSessions?: GroupSessionSyncBridge
  identity?(): Promise<Awaited<ReturnType<typeof readClientIdentity>>>
  createReplica?(options: GitReplicaOptions): Promise<Replica>
  onChange(root: string): void
  onBindingsChanged?(root: string): void
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancelled = () => { signal.removeEventListener('abort', cancelled); reject(signal.reason) }
    if (signal.aborted) cancelled()
    else signal.addEventListener('abort', cancelled, { once: true })
    void work.then((value) => { signal.removeEventListener('abort', cancelled); resolve(value) },
      (error: unknown) => { signal.removeEventListener('abort', cancelled); reject(error) })
  })
}

export class WorkspaceSyncService {
  private readonly enrollments: LocalEnrollments
  private readonly mesh?: DevTunnelMeshNode
  private readonly runtimes = new Map<string, Runtime>()
  private readonly starting = new Map<string, Promise<Runtime | undefined>>()
  private readonly blockedBackends = new Map<string, () => void>()
  private readonly connectionChanges = new Map<string, Set<() => void>>()
  private readonly ownerRecoveries = new Map<string, { abort: AbortController; work: Promise<void>; users: number }>()
  private readonly lifetime = new AbortController()
  private activeWorkspaceRoot?: string | null
  private restoring = false
  private closed = false

  constructor(private readonly options: WorkspaceSyncOptions) {
    this.enrollments = new LocalEnrollments(options.directory)
    if (!options.createReplica && options.tunnels.status) {
      this.mesh = new DevTunnelMeshNode({
        directory: options.directory,
        keys: options.keys,
        tunnels: options.tunnels as DevTunnelMeshNode['options']['tunnels'],
        host: options.host,
        devices: options.devices,
        identity: options.identity,
        hooks: {
          getOutgoingPayload: (activeRoot, peerKnownOperationIds, peerKnownGroupIds, hookOpts) =>
            this.getMeshOutgoingPayload(activeRoot, peerKnownOperationIds, peerKnownGroupIds, hookOpts),
          applyIncomingPayload: (senderId, senderIdentity, payload) =>
            this.applyMeshIncomingPayload(senderId, senderIdentity, payload),
          onMeshStateChanged: () => this.onMeshStateChanged(),
        },
      })
    }
  }

  private get isDistributedMode(): boolean {
    return !this.options.createReplica
  }

  private async planCausalRecordBatch(
    allRecords: readonly RemoteRecord[],
    peerKnownOperationIds: readonly string[],
    maxBatch = 128,
  ): Promise<{ batch: RemoteRecord[]; hasMore: boolean }> {
    const byId = new Map(allRecords.map((r) => [r.operationId, r]))
    if (!byId.size) return { batch: [], hasMore: false }
    try {
      const planned = await getSharedRustKernel().planCausalDelta(
        allRecords.map((r) => ({
          operation_id: r.operationId,
          parents: recordDependencies(r),
          created_at: r.createdAt,
        })),
        peerKnownOperationIds,
        maxBatch,
      )
      const batch: RemoteRecord[] = []
      for (const id of planned.delta_ids) {
        const rec = byId.get(id)
        if (rec) batch.push(rec)
      }
      return { batch, hasMore: planned.has_more }
    } catch {
      // Deterministic in-process Kahn topological causal-closure fallback:
      const known = new Set(peerKnownOperationIds)
      const missingIds = [...byId.keys()].filter((id) => !known.has(id)).sort()
      const missingSet = new Set(missingIds)
      const inDegree = new Map<string, number>()
      const children = new Map<string, string[]>()
      for (const id of missingIds) {
        const rec = byId.get(id)!
        let unresolved = 0
        let blocked = false
        for (const p of recordDependencies(rec)) {
          if (known.has(p)) continue
          if (!byId.has(p)) { blocked = true; break }
          if (missingSet.has(p)) {
            unresolved++
            const list = children.get(p) ?? []
            list.push(id)
            children.set(p, list)
          }
        }
        if (!blocked) inDegree.set(id, unresolved)
      }
      const ready = [...inDegree.entries()].filter(([, d]) => d === 0).map(([id]) => id).sort()
      const batch: RemoteRecord[] = []
      while (ready.length && batch.length < maxBatch) {
        const id = ready.shift()!
        const rec = byId.get(id)
        if (rec) batch.push(rec)
        for (const ch of children.get(id) ?? []) {
          const next = (inDegree.get(ch) ?? 0) - 1
          inDegree.set(ch, next)
          if (next === 0) {
            ready.push(ch)
            ready.sort()
          }
        }
      }
      return { batch, hasMore: ready.length > 0 }
    }
  }

  private computeMeshSyncRevision(
    allRecords: readonly RemoteRecord[],
    allGroups: readonly GroupSessionConfigRecord[],
  ): string {
    const ops = allRecords.map((r) => r.operationId).sort()
    const groups = allGroups.map((g) => g.operationId).sort()
    return createHash('sha256').update(canonicalJson({ ops, groups })).digest('hex')
  }

  private async getMeshOutgoingPayload(
    activeRoot?: string,
    peerKnownOperationIds?: readonly string[],
    peerKnownGroupIds?: readonly string[],
    options?: { omitDeltaRecords?: boolean },
  ) {
    const enabledFallback = [...this.runtimes.values()].find((r) => !r.closed && r.enrollment.enabled)?.root
    const targetRoot = activeRoot ?? this.activeWorkspaceRoot ?? enabledFallback
    const runtime = targetRoot ? this.runtimes.get(targetRoot) : undefined
    if (!runtime || runtime.closed || !runtime.enrollment.enabled) {
      return {
        knownOperationIds: [] as string[],
        knownGroupOperationIds: [] as string[],
        allLocalOperationIds: [] as string[],
        allLocalGroupOperationIds: [] as string[],
        hasMoreRecords: false,
        records: [] as RemoteRecord[],
        groupRecords: [] as GroupSessionConfigRecord[],
        aliases: { ...(this.mesh?.getAliases() ?? {}) },
      }
    }
    // Use in-memory verified `runtime.snapshot.records` when available to avoid O(pages * N) disk scans during paginated sync:
    const [allRecords, canonicalGroups, pendingGroups] = await Promise.all([
      runtime.snapshot
        ? Promise.resolve(runtime.snapshot.records)
        : Promise.all([readRecords(runtime.metadata.recordsRoot), runtime.store.getPendingRecords()])
            .then(([canonical, pending]) => unionRecords(canonical, pending)),
      readGroupSessionConfigRecords(runtime.groupRecordsRoot),
      readGroupSessionConfigRecords(runtime.groupOutboxRoot),
    ])
    const allGroups = unionGroupSessionConfigRecords(canonicalGroups, pendingGroups)
    const syncRevision = this.computeMeshSyncRevision(allRecords, allGroups)

    const orderedLocalRecords = [...allRecords].sort((a, b) =>
      a.createdAt !== b.createdAt
        ? (a.createdAt < b.createdAt ? -1 : 1)
        : (a.operationId < b.operationId ? -1 : 1),
    )
    const allLocalOperationIds = orderedLocalRecords.map((r) => r.operationId)
    const allLocalGroupOperationIds = allGroups.map((g) => g.operationId)
    const peerKnownSet = new Set(peerKnownOperationIds ?? [])
    const wireKnownOps: string[] = []
    for (const id of allLocalOperationIds) {
      if (!peerKnownSet.has(id) && wireKnownOps.length < 800) wireKnownOps.push(id)
    }
    if (wireKnownOps.length < 800) {
      for (const id of allLocalOperationIds) {
        if (peerKnownSet.has(id)) {
          wireKnownOps.push(id)
          if (wireKnownOps.length >= 800) break
        }
      }
    }

    if (options?.omitDeltaRecords) {
      const hasAnyMissing = allLocalOperationIds.some((id) => !peerKnownSet.has(id))
        || allLocalGroupOperationIds.some((id) => !(peerKnownGroupIds ?? []).includes(id))
      return {
        workspaceId: runtime.enrollment.workspaceId,
        syncRevision,
        knownOperationIds: wireKnownOps,
        knownGroupOperationIds: allLocalGroupOperationIds.slice(0, 256),
        allLocalOperationIds,
        allLocalGroupOperationIds,
        hasMoreRecords: hasAnyMissing,
        records: [] as RemoteRecord[],
        groupRecords: [] as GroupSessionConfigRecord[],
        aliases: { ...(runtime.status.machineAliases ?? {}) },
      }
    }

    const delta = await this.planCausalRecordBatch(allRecords, peerKnownOperationIds ?? [], 128)
    // Strict 112 KiB delta budget + capped knownOperationIds (800 = ~54 KiB) + knownGroupOperationIds (256 = ~17 KiB)
    // guarantees the entire signed PeerControl frame (including invitation & aliasEntries) never exceeds 256 KiB!
    const MAX_DELTA_BYTES = 112 * 1024
    const budgetedRecords: RemoteRecord[] = []
    let usedBytes = 0
    for (const rec of delta.batch) {
      const recBytes = Buffer.byteLength(canonicalJson(rec), 'utf8') + 2
      if (budgetedRecords.length > 0 && usedBytes + recBytes > MAX_DELTA_BYTES) {
        break
      }
      budgetedRecords.push(rec)
      usedBytes += recBytes
    }
    const truncatedByBytes = budgetedRecords.length < delta.batch.length

    const knownGroupSet = new Set(peerKnownGroupIds ?? [])
    const missingGroups = allGroups.filter((g) => !knownGroupSet.has(g.operationId))
    const budgetedGroups: GroupSessionConfigRecord[] = []
    for (const grp of missingGroups) {
      const grpBytes = Buffer.byteLength(canonicalJson(grp), 'utf8') + 2
      if (usedBytes + grpBytes > MAX_DELTA_BYTES && (budgetedRecords.length > 0 || budgetedGroups.length > 0)) {
        break
      }
      budgetedGroups.push(grp)
      usedBytes += grpBytes
    }
    const hasMoreGroups = budgetedGroups.length < missingGroups.length

    return {
      workspaceId: runtime.enrollment.workspaceId,
      syncRevision,
      knownOperationIds: wireKnownOps,
      knownGroupOperationIds: allLocalGroupOperationIds.slice(0, 256),
      allLocalOperationIds,
      allLocalGroupOperationIds,
      hasMoreRecords: delta.hasMore || truncatedByBytes || hasMoreGroups,
      records: budgetedRecords,
      groupRecords: budgetedGroups,
      aliases: { ...(runtime.status.machineAliases ?? {}) },
    }
  }

  private async applyMeshIncomingPayload(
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
  ) {
    let matchedRuntime: Runtime | undefined
    let fastMatchedSyncRevision: string | undefined
    const acceptedOperationIds: string[] = []
    const acceptedGroupOperationIds: string[] = []
    let novelAcceptedCount = 0
    let novelGroupAcceptedCount = 0

    for (const runtime of this.runtimes.values()) {
      if (runtime.closed || !runtime.enrollment.enabled) continue
      const existingPin = runtime.enrollment.pins[senderId]
      if (!existingPin) {
        await this.enrollments.admit(
          runtime.root,
          senderId,
          senderIdentity.clientPublicKey,
          senderIdentity.hostPublicKey,
          true,
        ).catch(() => undefined)
        const updatedEnrollment = await this.enrollments.get(runtime.root)
        if (updatedEnrollment) runtime.enrollment = updatedEnrollment
      }
      if (this.mesh) {
        for (const mp of this.mesh.getPinnedPeers()) {
          if (mp.blocked || runtime.enrollment.pins[mp.deviceId]) continue
          await this.enrollments.admit(runtime.root, mp.deviceId, mp.clientPublicKey, mp.hostPublicKey, true).catch(() => undefined)
        }
        const refreshed = await this.enrollments.get(runtime.root)
        if (refreshed) runtime.enrollment = refreshed
      }

      if (payload.workspaceId && runtime.enrollment.workspaceId === payload.workspaceId) {
        matchedRuntime = runtime

        // 1-RTT fast short-circuit when incoming payload has 0 records and already matches our syncRevision:
        if (payload.syncRevision && payload.records.length === 0 && payload.groupRecords.length === 0) {
          const [curRecords, curCanonicalGroups, curPendingGroups] = await Promise.all([
            runtime.snapshot
              ? Promise.resolve(runtime.snapshot.records)
              : Promise.all([readRecords(runtime.metadata.recordsRoot), runtime.store.getPendingRecords()])
                  .then(([canonical, pending]) => unionRecords(canonical, pending)),
            readGroupSessionConfigRecords(runtime.groupRecordsRoot),
            readGroupSessionConfigRecords(runtime.groupOutboxRoot),
          ])
          const curGroups = unionGroupSessionConfigRecords(curCanonicalGroups, curPendingGroups)
          const localSyncRev = this.computeMeshSyncRevision(curRecords, curGroups)
          if (localSyncRev === payload.syncRevision) {
            fastMatchedSyncRevision = localSyncRev
            continue
          }
        }

        let parsedIncoming: RemoteRecord[] = []
        for (const raw of payload.records) {
          try {
            const rec = parseRecord(raw)
            if (rec.workspaceId === runtime.enrollment.workspaceId) parsedIncoming.push(rec)
          } catch {
            // Skip malformed untrusted records.
          }
        }
        if (parsedIncoming.length > 0) {
          const [existingRecords, existingClients, existingHosts] = await Promise.all([
            runtime.snapshot
              ? Promise.resolve(runtime.snapshot.records)
              : Promise.all([readRecords(runtime.metadata.recordsRoot), runtime.store.getPendingRecords()])
                  .then(([canonical, pending]) => unionRecords(canonical, pending)),
            this.options.host.list(),
            this.options.devices.publicIdentities(runtime.root),
          ])
          const existingSet = new Set(existingRecords.map((r) => r.operationId))

          const trustedKeys: Record<string, string> = {}
          for (const [devId, pin] of Object.entries(runtime.enrollment.pins)) {
            trustedKeys[devId] = pin.clientPublicKey
          }
          for (const rec of parsedIncoming) {
            if (
              rec.kind === 'device'
              && rec.payload.action === 'publish'
              && rec.actor.deviceId === rec.payload.deviceId
              && !trustedKeys[rec.payload.deviceId]
              && baselineAllowsRecord(runtime.baseline, rec)
            ) {
              const pub = rec.payload
              const priorClient = existingClients.find((pair) => pair.participant.clientId === pub.deviceId)
              const priorHost = existingHosts.find((peer) => peer.deviceId === pub.deviceId)
              if (
                (priorClient && priorClient.publicKey !== pub.identity.clientPublicKey)
                || (priorHost && priorHost.hostPublicKey !== pub.identity.hostPublicKey)
              ) {
                continue
              }
              try {
                verifyRecordSignature(rec, pub.identity.clientPublicKey)
                trustedKeys[pub.deviceId] = pub.identity.clientPublicKey
              } catch {
                // Invalid self-signed device record; leave untrusted.
              }
            }
          }

          let validSigIds: Set<string> | undefined
          try {
            const verifications = await getSharedRustKernel().verifyRecordsBatch(
              runtime.enrollment.workspaceId,
              parsedIncoming,
              trustedKeys,
              true,
            )
            validSigIds = new Set(verifications.valid_operation_ids)
          } catch {
            // Sidecar unavailable: verify signatures in-process against trustedKeys:
            validSigIds = new Set<string>()
            for (const rec of parsedIncoming) {
              const pub = trustedKeys[rec.actor.deviceId]
              if (!pub) continue
              try {
                verifyRecordSignature(rec, pub)
                validSigIds.add(rec.operationId)
              } catch {
                continue
              }
            }
          }

          // Filter against local baseline, revoked-peer `acceptedOperations`, and SSH key-pinning conflicts
          // BEFORE `admitRecords` and `ingestPeerRecords` so one revoked/rogue record cannot poison honest records!
          let pruned = parsedIncoming.filter((r) => {
            if (!validSigIds.has(r.operationId)) return false
            if (runtime.baselineInvalid || !baselineAllowsRecord(runtime.baseline, r)) return false
            const actorPin = runtime.enrollment.pins[r.actor.deviceId]
            if (actorPin?.blocked && !actorPin.acceptedOperations?.includes(r.operationId)) {
              return false
            }
            if (r.kind === 'device' && r.payload.action === 'publish') {
              const pub = r.payload
              if (r.actor.deviceId !== pub.deviceId) return false
              const devPin = runtime.enrollment.pins[pub.deviceId]
              if (
                devPin
                && (devPin.clientPublicKey !== pub.identity.clientPublicKey || devPin.hostPublicKey !== pub.identity.hostPublicKey)
              ) {
                return false
              }
              const priorClient = existingClients.find((pair) => pair.participant.clientId === pub.deviceId)
              const priorHost = existingHosts.find((peer) => peer.deviceId === pub.deviceId)
              if (
                (priorClient && priorClient.publicKey !== pub.identity.clientPublicKey)
                || (priorHost && priorHost.hostPublicKey !== pub.identity.hostPublicKey)
              ) {
                return false
              }
            }
            return true
          })

          // Unconditionally converge dependency + unpinned-actor closure:
          for (;;) {
            const survivingSet = new Set(pruned.map((r) => r.operationId))
            const survivingDevices = new Set(
              pruned
                .filter((r) => r.kind === 'device' && r.payload.action === 'publish')
                .map((r) => r.actor.deviceId),
            )
            const next = pruned.filter(
              (r) =>
                (Boolean(runtime.enrollment.pins[r.actor.deviceId]) || survivingDevices.has(r.actor.deviceId))
                && recordDependencies(r).every((dep) => survivingSet.has(dep) || existingSet.has(dep)),
            )
            if (next.length === pruned.length) break
            pruned = next
          }
          parsedIncoming = pruned
        }

        const existingGroupRecords = await readGroupSessionConfigRecords(runtime.groupRecordsRoot)
        const existingGroupIds = new Set(existingGroupRecords.map((g) => g.operationId))
        const parsedGroups: GroupSessionConfigRecord[] = []
        for (const raw of payload.groupRecords) {
          try {
            const grp = parseGroupSessionConfigRecord(raw)
            if (grp.workspaceId === runtime.enrollment.workspaceId) {
              const verified = await verifyGroupSessionConfigRecord(grp, runtime.groupTrust).catch(() => undefined)
              if (verified) parsedGroups.push(verified)
            }
          } catch {
            // Skip malformed group records.
          }
        }
        let appliedIngestSnapshot = false
        if (parsedIncoming.length > 0) {
          await this.admitRecords(runtime, parsedIncoming).catch(() => undefined)
          try {
            const ingested = await runtime.store.ingestPeerRecords(parsedIncoming)
            novelAcceptedCount += ingested.accepted.length
            this.applySnapshot(runtime, ingested.snapshot)
            appliedIngestSnapshot = true
            const canonicalNow = new Set(ingested.snapshot.records.map((r) => r.operationId))
            for (const rec of parsedIncoming) {
              if (canonicalNow.has(rec.operationId)) acceptedOperationIds.push(rec.operationId)
            }
          } catch (error) {
            this.error(runtime, error)
          }
        }
        if (parsedGroups.length > 0) {
          await this.cacheGroupRecords(parsedGroups, runtime.groupRecordsRoot)
          for (const grp of parsedGroups) {
            acceptedGroupOperationIds.push(grp.operationId)
            if (!existingGroupIds.has(grp.operationId)) novelGroupAcceptedCount++
          }
        }
        if (!appliedIngestSnapshot) {
          runtime.refreshGeneration++
          await this.refresh(runtime)
        }
        if (this.options.groupSessions && parsedGroups.length > 0) {
          await this.reconcileGroupState(runtime).catch(() => undefined)
        }
      } else if (runtime.snapshot) {
        this.applySnapshot(runtime, runtime.snapshot)
      }
    }

    if (matchedRuntime && fastMatchedSyncRevision) {
      return {
        workspaceId: matchedRuntime.enrollment.workspaceId,
        syncRevision: fastMatchedSyncRevision,
        knownOperationIds: [] as string[],
        knownGroupOperationIds: [] as string[],
        acceptedOperationIds: [] as string[],
        acceptedGroupOperationIds: [] as string[],
        novelAcceptedCount: 0,
        novelGroupAcceptedCount: 0,
        hasMoreRecords: false,
        records: [] as RemoteRecord[],
        groupRecords: [] as GroupSessionConfigRecord[],
        aliases: { ...(matchedRuntime.status.machineAliases ?? {}) },
      }
    }

    if (matchedRuntime) {
      const reply = await this.getMeshOutgoingPayload(
        matchedRuntime.root,
        payload.knownOperationIds,
        payload.knownGroupOperationIds,
      )
      return {
        ...reply,
        acceptedOperationIds,
        acceptedGroupOperationIds,
        novelAcceptedCount,
        novelGroupAcceptedCount,
      }
    }
    return {
      knownOperationIds: [] as string[],
      knownGroupOperationIds: [] as string[],
      acceptedOperationIds: [] as string[],
      acceptedGroupOperationIds: [] as string[],
      novelAcceptedCount: 0,
      novelGroupAcceptedCount: 0,
      hasMoreRecords: false,
      records: [] as RemoteRecord[],
      groupRecords: [] as GroupSessionConfigRecord[],
      aliases: { ...(this.mesh?.getAliases() ?? {}), ...payload.aliases },
    }
  }

  private onMeshStateChanged(): void {
    if (this.closed) return
    for (const runtime of this.runtimes.values()) {
      if (runtime.closed) continue
      if (runtime.snapshot) {
        this.applySnapshot(runtime, runtime.snapshot)
      }
      this.connectionsChanged(runtime.root)
    }
  }

  wake(): void {
    if (this.closed) return
    for (const runtime of this.runtimes.values()) {
      if (!runtime.closed && runtime.enrollment.enabled && runtime.root === this.activeWorkspaceRoot) {
        runtime.scheduler.request('wake')
      }
    }
    if (this.mesh) {
      void this.mesh.syncMesh(this.activeWorkspaceRoot ?? undefined).catch(() => undefined)
    }
  }

  private applyActiveWorkspaceScope(): void {
    if (this.activeWorkspaceRoot === undefined) return
    for (const runtime of this.runtimes.values()) {
      runtime.scheduler.setIntervalActive(this.activeWorkspaceRoot !== null && runtime.root === this.activeWorkspaceRoot)
    }
  }

  setActiveWorkspace(root: string | undefined): void {
    if (!root) {
      this.activeWorkspaceRoot = null
      this.applyActiveWorkspaceScope()
      return
    }
    void canonicalPolicyRoot(root).then((canonical) => {
      if (this.closed) return
      this.activeWorkspaceRoot = canonical
      this.applyActiveWorkspaceScope()
    }).catch(() => {})
  }

  private connectionsChanged(root: string): void {
    for (const notify of this.connectionChanges.get(root) ?? []) notify()
  }

  private networkAllowed(runtime: Runtime, generation = runtime.generation): boolean {
    const localIdentity = runtime.snapshot?.resolution.entities[`device:${runtime.local.clientId}`]
    return !this.closed && !runtime.closed && !runtime.baselineInvalid && runtime.enrollment.enabled && runtime.generation === generation
      && (!runtime.baseline || runtime.baseline.plan.devices.some((d) => d.deviceId === runtime.local.clientId && d.disposition === 'participating'))
      && runtime.status.settings?.autoLink === true && runtime.status.settings?.tunnelEnabled === true
      && runtime.snapshot?.resolution.blocked !== true
      && (!localIdentity || localIdentity.state === 'active')
  }

  private directory(root: string): string {
    return join(this.options.directory, 'workspace-sync', createHash('sha256').update(root).digest('hex'))
  }
  private async descriptor(root: string) {
    return readWorkspaceDescriptor(root)
  }
  private async saved(directory: string): Promise<RuntimeMetadata | undefined> {
    try {
      const parsed = runtimeSchema.safeParse(await readJsonBounded(join(directory, 'runtime.json'), 8192))
      if (!parsed.success) throw new Error('Unsupported workspace sync state. This version requires single-checkout configuration; old replicas are not migrated. Use a fresh Task Continuum data directory and enable automatic links again. Existing files were not changed.')
      const value = parsed.data
      const child = relative(directory, value.recordsRoot)
      if (!child || isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) throw new Error('The saved configuration path escapes its app-owned state directory.')
      if (value.recordsRoot !== join(directory, 'records-cache')) throw new Error('The saved configuration cache path is invalid.')
      return value
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  }
  private async cacheRecords(records: readonly RemoteRecord[], destination: string): Promise<void> {
    await mkdir(destination, { recursive: true })
    for (let i = 0; i < records.length; i += 16) {
      await Promise.all(records.slice(i, i + 16).map((record) => appendRecord(destination, record)))
    }
  }
  private async cacheGroupRecords(records: readonly GroupSessionConfigRecord[], destination: string): Promise<void> {
    await mkdir(destination, { recursive: true })
    for (let i = 0; i < records.length; i += 16) {
      await Promise.all(records.slice(i, i + 16).map((record) => appendGroupSessionConfigRecord(destination, record)))
    }
  }
  private async pruneGroupOutbox(outboxRoot: string, publishedIds: ReadonlySet<string>): Promise<GroupSessionConfigRecord[]> {
    const outbox = await readGroupSessionConfigRecords(outboxRoot)
    const remaining: GroupSessionConfigRecord[] = []
    for (const record of outbox) {
      if (publishedIds.has(record.operationId)) {
        await rm(join(outboxRoot, groupSessionRecordPath(record)), { force: true }).catch(() => {})
      } else {
        remaining.push(record)
      }
    }
    return remaining
  }
  private drainGroupMutations(runtime: Runtime): Promise<boolean> {
    if (!this.options.groupSessions || runtime.closed || this.closed) return Promise.resolve(false)
    if (runtime.groupDrainWork) {
      runtime.groupDrainAgain = true
      return runtime.groupDrainWork
    }
    const work = Promise.resolve().then(async (): Promise<boolean> => {
      let hasPendingOutbox = false
      do {
        runtime.groupDrainAgain = false
        if (!this.options.groupSessions || runtime.closed || this.closed || !runtime.enrollment.enabled) break
        const [cached, outbox, checkout] = await Promise.all([
          readGroupSessionConfigRecords(runtime.groupRecordsRoot),
          readGroupSessionConfigRecords(runtime.groupOutboxRoot),
          readGroupSessionConfigRecords(runtime.root).catch(() => [] as GroupSessionConfigRecord[]),
        ])
        const allKnown = unionGroupSessionConfigRecords(cached, outbox, checkout)
        const resolved = await resolveGroupSessionConfigs(allKnown, runtime.groupTrust)
        const knownIds = new Set<GroupSessionId>([
          ...(Object.keys(resolved.active) as GroupSessionId[]),
          ...resolved.deleted,
        ])
        const mutations = await this.options.groupSessions.collectConfigMutationsForSync(runtime.root, knownIds)
        const nextHeads = new Map<GroupSessionId, string[]>()
        for (const mutation of mutations) {
          const groupId = mutation.action === 'delete' ? mutation.groupId : mutation.config.groupId
          if (resolved.deleted.has(groupId)) {
            continue
          }
          const parents = nextHeads.get(groupId) ?? resolved.heads[groupId] ?? []
          if (mutation.action === 'set' && !nextHeads.has(groupId)) {
            const currentActive = resolved.active[groupId]
            if (currentActive
              && currentActive.taskId === mutation.config.taskId
              && currentActive.title === mutation.config.title
              && canonicalJson(currentActive.participants) === canonicalJson(mutation.config.participants)) {
              continue
            }
          }
          const created = await createGroupSessionConfigRecord({
            workspaceId: runtime.enrollment.workspaceId,
            actor: runtime.store.options.actor,
            actorPublicKey: runtime.localClientKey.publicKey,
            parents,
            payload: mutation.action === 'delete'
              ? { action: 'delete', groupId }
              : {
                  action: 'set',
                  groupId,
                  taskId: mutation.config.taskId,
                  title: mutation.config.title,
                  groupCreatedAt: mutation.config.createdAt,
                  groupUpdatedAt: mutation.config.updatedAt,
                  participants: mutation.config.participants,
                },
          }, runtime.sign)
          await appendGroupSessionConfigRecord(runtime.groupOutboxRoot, created)
          nextHeads.set(groupId, [created.operationId])
        }
        if (mutations.length > 0) {
          await this.options.groupSessions.acknowledgeConfigMutations(runtime.root, mutations.map((m) => m.mutationId))
        }
        const latestOutbox = await readGroupSessionConfigRecords(runtime.groupOutboxRoot)
        runtime.pendingGroupCount = latestOutbox.length
        if (runtime.snapshot) {
          runtime.status.pending = runtime.snapshot.pendingOperationIds.length + runtime.pendingGroupCount
          this.publishStatus(runtime)
        }
        hasPendingOutbox = latestOutbox.length > 0
      } while (runtime.groupDrainAgain && !runtime.closed && !this.closed)
      return hasPendingOutbox
    }).finally(() => {
      if (runtime.groupDrainWork === work) runtime.groupDrainWork = undefined
    })
    runtime.groupDrainWork = work
    return work
  }
  private async reconcileGroupState(runtime: Runtime): Promise<boolean> {
    if (!this.options.groupSessions || runtime.closed || this.closed) return false
    const checkoutInitial = await readGroupSessionConfigRecords(runtime.root).catch(() => [] as GroupSessionConfigRecord[])
    if (checkoutInitial.length > 0) {
      await this.cacheGroupRecords(checkoutInitial, runtime.groupRecordsRoot)
    }
    const hasPending = await this.drainGroupMutations(runtime)
    const [cached, outbox, checkout] = await Promise.all([
      readGroupSessionConfigRecords(runtime.groupRecordsRoot),
      readGroupSessionConfigRecords(runtime.groupOutboxRoot),
      readGroupSessionConfigRecords(runtime.root).catch(() => [] as GroupSessionConfigRecord[]),
    ])
    const merged = unionGroupSessionConfigRecords(cached, checkout, outbox)
    const resolved = await resolveGroupSessionConfigs(merged, runtime.groupTrust)
    await this.options.groupSessions.applySyncedConfigs(runtime.root, resolved)
    return hasPending
  }
  notifyGroupSessionChanged(root: string): void {
    if (this.closed || !this.options.groupSessions) return
    void (async () => {
      const runtime = await this.ensure(root, false)
      if (!runtime || runtime.closed || !runtime.enrollment.enabled) return
      const work = this.drainGroupMutations(runtime).then((hasPending) => {
        if (hasPending && runtime.enrollment.enabled && !runtime.closed) {
          runtime.scheduler.request('group-session-change')
        }
      })
      this.track(runtime, work)
      await work
    })().catch(() => {})
  }
  private error(runtime: Runtime, error: unknown): void {
    const message = error instanceof Error ? error.message : 'Workspace synchronization failed.'
    runtime.status.error = message
    runtime.status.state = 'error'
    this.publishStatus(runtime)
  }
  private async checkUpstream(runtime: Runtime, opening = false): Promise<void> {
    if (this.isDistributedMode || !runtime.replica) return
    try {
      await measureAgentHostDiagnostic('configuration.transaction', { scope: runtime.root, step: 'upstream' }, async () => {
        await runtime.replica?.assertUpstream()
      })
    } catch (error) {
      if (!(error instanceof GitSyncError) || error.code !== 'upstream' && !(opening && error.code === 'upstream-changed')) throw error
      // Missing upstream pauses Git, not cached configuration access or durable local edits.
      this.error(runtime, error)
    }
  }
  private track(runtime: Runtime, work: Promise<void>): void {
    const observed = work.catch((error: unknown) => {
      if (runtime.closed || !this.networkAllowed(runtime) && error instanceof PeerControlError && error.code === 'aborted') return
      this.error(runtime, error)
    }).finally(() => { runtime.network.delete(observed) })
    runtime.network.add(observed)
  }
  private settings(snapshot: RemoteConfigSnapshot, deviceId: string): RemoteSettings {
    const values = { autoLink: true, tunnelEnabled: true, connectTimeoutMs: 45000, ...snapshot.resolution.settings.workspace, ...snapshot.resolution.settings.devices[deviceId] }
    for (const entity of Object.values(snapshot.resolution.entities)) {
      if (entity.kind === 'setting' && ['blocked', 'needs-resolution'].includes(entity.state)) {
        if (entity.key.startsWith('setting:workspace:') || entity.key.startsWith(`setting:${deviceId}:`)) return { ...values, autoLink: false, tunnelEnabled: false }
      }
    }
    return values
  }
  private publishStatus(runtime: Runtime): void {
    if (runtime.closed || this.closed) return
    const key = JSON.stringify(runtime.status)
    if (runtime.statusKey === key) return
    runtime.statusKey = key
    this.options.onChange(runtime.root)
  }

  private revokePairScope(runtime: Runtime, peerId: string, pairId: string): Promise<void> {
    const pending = runtime.revokingPairs.get(peerId)
    if (pending) return pending
    this.options.tunnels.revoke(pairId)
    const work = Promise.resolve().then(async () => {
      const pairs = await this.options.host.list()
      if (pairs.some((pair) => pair.id === pairId)) await this.options.host.setWorkspace(pairId, runtime.root, null)
      if (runtime.grantedPairs.get(peerId) !== pairId) return
      runtime.grantedPairs.delete(peerId)
      delete runtime.metadata.managedPairs[peerId]
      await writeJsonAtomic(join(runtime.directory, 'runtime.json'), runtime.metadata)
    }).finally(() => {
      if (runtime.revokingPairs.get(peerId) === work) runtime.revokingPairs.delete(peerId)
    })
    runtime.revokingPairs.set(peerId, work)
    this.track(runtime, work)
    return work
  }

  private applySnapshot(runtime: Runtime, snapshot: RemoteConfigSnapshot): void {
    const changed = runtime.snapshot?.revision !== snapshot.revision
    runtime.snapshot = snapshot
    runtime.status.pending = snapshot.pendingOperationIds.length + runtime.pendingGroupCount
    runtime.status.revision = snapshot.revision
    runtime.status.provisionalTasks = snapshot.provisional
    runtime.status.awaitingSync = snapshot.awaitingSync
    runtime.status.conflicts = [...new Set(snapshot.resolution.diagnostics.filter((issue) => issue.code !== 'awaiting-sync').map((issue) => issue.entityKey ?? issue.code))]
    runtime.status.settings = this.settings(snapshot, runtime.local.clientId)
    runtime.status.machineAliases = this.mesh
      ? this.mesh.resolveEffectiveAliases(snapshot.resolution.machineAliases, snapshot.resolution.entities)
      : snapshot.resolution.machineAliases
    for (const [grantId, peerId] of runtime.grants) {
      const current = Object.values(snapshot.resolution.invitations).some((record) => record.payload.action === 'grant'
        && record.payload.grantId === grantId && record.payload.issuerId === runtime.local.clientId && record.payload.recipientId === peerId)
      if (current && !runtime.enrollment.pins[peerId]?.blocked) continue
      runtime.control.revoke(grantId)
      this.options.tunnels.revoke(grantId)
      runtime.grants.delete(grantId)
    }
    for (const [peerId, pairId] of runtime.grantedPairs) {
      const current = Object.values(snapshot.resolution.invitations).some((record) => record.payload.action === 'grant'
        && record.payload.issuerId === runtime.local.clientId && record.payload.recipientId === peerId)
      if (current && !runtime.enrollment.pins[peerId]?.blocked) continue
      void this.revokePairScope(runtime, peerId, pairId)
    }
    const peers = new Map(runtime.peers.status().map((peer) => [peer.deviceId, peer]))
    if (this.mesh) {
      for (const meshPeer of this.mesh.peerStatuses(runtime.local.clientId)) {
        peers.set(meshPeer.deviceId, meshPeer)
      }
    }
    for (const [id, pin] of Object.entries(runtime.enrollment.pins)) {
      if (id === runtime.local.clientId) continue
      const identity = snapshot.resolution.devices[id]
      const name = identity?.payload.action === 'publish' ? identity.payload.identity.machineName : (peers.get(id)?.machineName ?? id)
      if (pin.blocked) peers.set(id, { deviceId: id, machineName: name, state: 'blocked', error: 'This device is locally revoked.' })
      else if (!peers.has(id)) {
        const operational = identity?.payload.action === 'publish' && !!identity.payload.identity.username && !!identity.payload.routes[0]?.controlPort
        peers.set(id, { deviceId: id, machineName: name, state: operational ? 'discovered' : 'blocked', ...(operational ? {} : { error: 'The device identity is inactive, conflicted, or missing its control endpoint.' }) })
      }
    }
    runtime.status.peers = [...peers.values()].sort((left, right) => left.deviceId.localeCompare(right.deviceId))
    if (changed) this.connectionsChanged(runtime.root)
    this.publishStatus(runtime)
    const bindingKey = canonicalJson({ document: snapshot.document, blocked: snapshot.resolution.blocked,
      provisional: snapshot.provisional, awaitingSync: snapshot.awaitingSync })
    if (runtime.bindingKey !== bindingKey) {
      runtime.bindingKey = bindingKey
      this.options.onBindingsChanged?.(runtime.root)
    }
  }

  private refresh(runtime: Runtime): Promise<RemoteConfigSnapshot> {
    if (runtime.refreshWork) return runtime.refreshWork
    const work = Promise.resolve().then(async () => {
      for (;;) {
        const generation = runtime.refreshGeneration
        const snapshot = await runtime.store.read()
        if (runtime.closed || this.closed) throw new Error('Workspace synchronization is closed.')
        // A real edit that arrived during this read must not be replaced by its older projection.
        if (generation !== runtime.refreshGeneration) continue
        this.applySnapshot(runtime, snapshot)
        return snapshot
      }
    }).finally(() => { if (runtime.refreshWork === work) runtime.refreshWork = undefined })
    runtime.refreshWork = work
    return work
  }

  private requestRefresh(runtime: Runtime): void {
    if (runtime.closed || this.closed) return
    runtime.refreshGeneration++
    if (!runtime.refreshWork) void this.refresh(runtime).catch((error: unknown) => this.error(runtime, error))
  }

  private watchRecords(runtime: Runtime): void {
    for (const root of [runtime.metadata.recordsRoot, runtime.store.options.outboxRoot]) {
      const watcher = watch(root, { recursive: true, persistent: false }, (_event, name) => {
        if (runtime.closed || this.closed) return
        if (name !== null && !String(name).replaceAll('\\', '/').startsWith('.taskcontinuum')) return
        clearTimeout(runtime.refreshTimer)
        runtime.refreshTimer = setTimeout(() => {
          runtime.refreshTimer = undefined
          this.requestRefresh(runtime)
        }, 50)
        runtime.refreshTimer.unref()
      })
      watcher.on('error', (error) => this.error(runtime, error))
      runtime.recordWatchers.push(watcher)
    }
    if (runtime.baseline) {
      for (const [directory, relevant] of [
        [join(runtime.root, '.taskcontinuum'), ['workspace.json']],
        [runtime.directory, [baselineFile, migrationGateFile]],
      ] as const) {
        const watcher = watch(directory, { persistent: false }, (_event, name) => {
          if (name !== null && !relevant.some((file) => file === String(name))) return
          runtime.baselineInvalid = true
          this.connectionsChanged(runtime.root)
          this.error(runtime, new RemoteConfigError('migration-baseline', 'The approved migration checkpoint changed. Access is stopped; preserve the files and review the baseline.'))
          this.track(runtime, this.disconnect(runtime))
        })
        watcher.on('error', (error) => { runtime.baselineInvalid = true; this.error(runtime, error); this.track(runtime, this.disconnect(runtime)) })
        runtime.recordWatchers.push(watcher)
      }
    }
  }

  private async admitRecords(runtime: Runtime, records: RemoteRecord[]): Promise<void> {
    const existingClients = await this.options.host.list()
    const existingHosts = await this.options.devices.publicIdentities(runtime.root)
    for (const record of records) {
      if (record.kind !== 'device' || record.payload.action !== 'publish' || record.workspaceId !== runtime.enrollment.workspaceId) continue
      const payload = record.payload
      if (!baselineAllowsRecord(runtime.baseline, record)) throw new RemoteConfigError('migration-policy', 'This device publication is outside the approved migration participants.')
      verifyRecordSignature(record, payload.identity.clientPublicKey)
      if (record.actor.deviceId !== payload.deviceId) throw new Error('A public device record is not signed by its owner.')
      const pin = runtime.enrollment.pins[payload.deviceId]
      if (pin) {
        if (pin.clientPublicKey !== payload.identity.clientPublicKey || pin.hostPublicKey !== payload.identity.hostPublicKey) throw new Error(`Device ${payload.identity.machineName} changed SSH keys. Local trust review is required.`)
        continue
      }
      const priorClient = existingClients.find((pair) => pair.participant.clientId === payload.deviceId)
      const priorHost = existingHosts.find((peer) => peer.deviceId === payload.deviceId)
      if (priorClient && priorClient.publicKey !== payload.identity.clientPublicKey || priorHost && priorHost.hostPublicKey !== payload.identity.hostPublicKey) {
        throw new Error(`The published identity for ${payload.identity.machineName} differs from an existing SSH pairing.`)
      }
      const blocked = Object.entries(runtime.enrollment.pins).filter(([, saved]) => saved.blocked)
      await this.enrollments.admit(runtime.root, payload.deviceId, payload.identity.clientPublicKey, payload.identity.hostPublicKey)
      runtime.enrollment = (await this.enrollments.get(runtime.root))!
      for (const [id, saved] of blocked) runtime.enrollment.pins[id] = saved
    }
  }

  async open(root: string): Promise<void> {
    const runtime = await this.ensure(root, false)
    if (runtime) await this.checkUpstream(runtime, true)
  }

  private async registerBlockedWorkspaceBackend(root: string, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : 'The enrolled workspace configuration is unavailable. Legacy authorization is disabled.'
    const fail = async (): Promise<never> => { throw new Error(message, { cause: error }) }
    try {
      const canonical = await canonicalPolicyRoot(root)
      this.blockedBackends.get(canonical)?.()
      this.blockedBackends.set(canonical, await registerRepositorySessionLinksBackend(canonical, { read: fail, update: fail }))
    } catch (registrationError) {
      if ((registrationError as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`Cannot register the unavailable workspace (${root}):`, registrationError instanceof Error ? registrationError.message : 'Invalid workspace')
      }
    }
  }

  async openSafely(root: string): Promise<void> {
    let hadEnrollment = false
    try {
      hadEnrollment = Boolean(await this.enrollments.get(root).catch(() => undefined))
      const runtime = await this.ensure(root, true)
      if (runtime) await this.checkUpstream(runtime, true)
    } catch (error) {
      if (!hadEnrollment && error instanceof GitSyncError && (error.code === 'upstream' || error.code === 'git')) {
        return
      }
      await this.registerBlockedWorkspaceBackend(root, error)
      console.error(`Workspace synchronization could not open (${root}):`, error instanceof Error ? error.message : 'Invalid remote configuration')
    }
  }

  async activeStatus(root: string): Promise<WorkspaceGitSyncStatus> {
    const canonical = await canonicalPolicyRoot(root).catch(() => undefined)
    if (canonical) {
      const existing = this.runtimes.get(canonical)
      if (existing && existing.enrollment.enabled && !existing.closed) {
        return structuredClone(existing.status)
      }
    }
    await this.openSafely(canonical ?? root)
    const runtime = await this.ensure(canonical ?? root, false)
    if (!runtime) {
      return { enabled: true, intervalMs: 15000, state: 'idle', pending: 0, provisionalTasks: [], conflicts: [], peers: [], revision: null }
    }
    return structuredClone(runtime.status)
  }

  async restore(): Promise<void> {
    this.restoring = true
    try {
      await this.mesh?.start().catch(() => undefined)
      for (const enrollment of await this.enrollments.list()) {
        try { await this.ensure(enrollment.root, false) } catch (error) {
          const fail = async (): Promise<never> => { throw new Error('The enrolled workspace configuration is unavailable. Legacy authorization is disabled.', { cause: error }) }
          try {
            this.blockedBackends.get(enrollment.root)?.()
            this.blockedBackends.set(enrollment.root, await registerRepositorySessionLinksBackend(enrollment.root, { read: fail, update: fail }))
          } catch (registrationError) {
            if ((registrationError as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`Cannot register the unavailable workspace (${enrollment.root}):`, registrationError instanceof Error ? registrationError.message : 'Invalid workspace')
          }
          console.error(`Workspace synchronization restoration failed (${enrollment.root}):`, error instanceof Error ? error.message : 'Invalid enrollment')
        }
      }
    } finally { this.restoring = false }
  }

  startRestored(): void {
    this.applyActiveWorkspaceScope()
    for (const runtime of this.runtimes.values()) if (runtime.enrollment.enabled) {
      this.reconcilePeers(runtime)
      runtime.scheduler.start()
    }
    if (this.mesh) {
      void this.mesh.syncMesh(this.activeWorkspaceRoot ?? undefined).catch(() => undefined)
    }
  }

  async whenConnectionsSettled(root: string): Promise<void> {
    const runtime = await this.ensure(root, false)
    if (!runtime) return
    await runtime.peerWork
    await runtime.scheduler.whenIdle()
    await runtime.peerWork
  }

  /** A reconnect follows only this owner's authenticated link, never the scheduler or other peers. */
  async whenOwnerConnected(root: string, value: AgentHostTarget['owner'], signal: AbortSignal): Promise<void> {
    const owner = agentHostTargetSchema.shape.owner.parse(value)
    signal.throwIfAborted()
    const canonical = await abortable(canonicalPolicyRoot(root), AbortSignal.any([signal, this.lifetime.signal]))
    const key = JSON.stringify([canonical, owner.clientId, owner.machineName.toLowerCase()])
    let recovery = this.ownerRecoveries.get(key)
    if (!recovery) {
      const abort = new AbortController()
      const current = AbortSignal.any([abort.signal, this.lifetime.signal])
      const timeout = setTimeout(() => abort.abort(new DOMException('The selected Agent Host owner did not reconnect in time.', 'TimeoutError')), 45000)
      timeout.unref?.()
      const started = performance.now()
      logAgentHostDiagnostic('device.transport', { ownerId: owner.clientId, status: 'begin', step: 'workspace-recovery' })
      const work = this.recoverOwner(canonical, owner, current).then(() => {
        logAgentHostDiagnostic('device.transport', { ownerId: owner.clientId, status: 'ok', step: 'workspace-recovery', elapsedMs: performance.now() - started })
      }, (error: unknown) => {
        logAgentHostDiagnostic('device.transport', { ownerId: owner.clientId, status: 'error', step: 'workspace-recovery', elapsedMs: performance.now() - started, error })
        throw error
      }).finally(() => {
        clearTimeout(timeout)
        if (this.ownerRecoveries.get(key)?.abort === abort) this.ownerRecoveries.delete(key)
      })
      recovery = { abort, work, users: 0 }
      this.ownerRecoveries.set(key, recovery)
    } else {
      logAgentHostDiagnostic('device.transport', { ownerId: owner.clientId, status: 'begin', step: 'workspace-recovery', reason: 'coalesced', count: recovery.users + 1 })
    }
    recovery.users++
    try { await abortable(recovery.work, signal) } finally {
      if (--recovery.users === 0) {
        recovery.abort.abort(new DOMException('Agent Host owner recovery was cancelled.', 'AbortError'))
        if (this.ownerRecoveries.get(key) === recovery) this.ownerRecoveries.delete(key)
      }
    }
  }

  private async recoverOwner(root: string, owner: AgentHostTarget['owner'], signal: AbortSignal): Promise<void> {
    const runtime = await abortable(this.ensure(root, false), signal)
    if (!runtime) return
    await abortable(this.refresh(runtime), signal)
    const generation = runtime.generation
    if (this.isDistributedMode && this.mesh) {
      const current = AbortSignal.any([signal, runtime.connectionAbort.signal])
      if (!this.networkAllowed(runtime, generation)) {
        throw new Error('Automatic workspace connections are disabled or changed.')
      }
      if (runtime.enrollment.pins[owner.clientId]?.blocked) {
        throw new Error('The selected owner is revoked.')
      }
      runtime.recoveredOwners.add(owner.clientId)
      const reconnected = await abortable(this.options.devices.reconnectOwner(root, owner, current), current).catch(() => false)
      if (reconnected) return
      const meshConnected = await abortable(this.mesh.ensureOwnerConnected(root, owner.clientId, current), current)
      if (meshConnected) return
      throw new Error('The selected owner did not establish an authenticated Dev Tunnel connection.')
    }
    let identityRevision: string | undefined
    let grantRevision: string | undefined
    const invalid = new AbortController()
    const current = AbortSignal.any([signal, runtime.connectionAbort.signal, invalid.signal])
    const selected = () => {
      current.throwIfAborted()
      if (!this.networkAllowed(runtime, generation)) throw new Error('Automatic workspace connections are disabled or changed.')
      const snapshot = runtime.snapshot!
      const pin = runtime.enrollment.pins[owner.clientId]
      const entity = snapshot.resolution.entities[`device:${owner.clientId}`]
      const record = snapshot.resolution.devices[owner.clientId]
      if (pin?.blocked || entity && entity.state !== 'active') throw new Error('The selected owner is revoked, conflicted, or inactive.')
      const peer = record && this.publicPeer(runtime, record)
      if (identityRevision && peer?.identityRevision !== identityRevision) throw new Error('The selected owner identity changed while reconnecting.')
      if (!peer) return undefined
      if (!pin || pin.clientPublicKey !== peer.clientPublicKey || pin.hostPublicKey !== peer.hostPublicKey
        || peer.machineName.toLowerCase() !== owner.machineName.toLowerCase()) throw new Error('The selected owner does not match the pinned device identity.')
      identityRevision ??= peer.identityRevision
      const own = snapshot.resolution.devices[runtime.local.clientId]
      const invitation = Object.values(snapshot.resolution.invitations).find((record) => record.payload.action === 'grant'
        && record.payload.issuerId === owner.clientId && record.payload.recipientId === runtime.local.clientId)
      const grant = invitation?.payload.action === 'grant'
        && invitation.payload.issuerIdentityRef === peer.identityRevision && invitation.payload.recipientIdentityRef === own?.operationId
        ? { operationId: invitation.operationId, ...invitation.payload } : undefined
      if (grantRevision && grant?.operationId !== grantRevision) throw new Error('The selected owner grant changed while reconnecting.')
      if (grant) grantRevision ??= grant.operationId
      return { peer, grant }
    }
    let version = 0
    let wake: (() => void) | undefined
    const changed = () => {
      version++
      try { selected() } catch (error) { invalid.abort(error) }
      wake?.()
    }
    const listeners = this.connectionChanges.get(root) ?? new Set<() => void>()
    listeners.add(changed)
    this.connectionChanges.set(root, listeners)
    let requested = false
    try {
      for (;;) {
        const before = version
        const target = selected()
        if (target?.grant) {
          const identities = await abortable(this.options.devices.publicIdentities(root), current)
          const known = identities.filter((identity) => identity.deviceId === owner.clientId)
          if (known.length > 1 || known.some((identity) => identity.hostPublicKey !== target.peer.hostPublicKey
            || identity.machineName.toLowerCase() !== owner.machineName.toLowerCase())) throw new Error('The imported owner does not match the pinned device identity.')
          selected()
          // A targeted startup may authenticate before PeerLinks has registered this owner.
          runtime.recoveredOwners.add(owner.clientId)
          let reconnected = false
          try { reconnected = await abortable(this.options.devices.reconnectOwner(root, owner, current), current) }
          catch (error) {
            if (!(error instanceof DeviceRequestError) || (error.status !== 401 && error.status !== 403) || current.aborted) throw error
          }
          if (!reconnected) {
            await abortable(this.connectPeer(runtime, target.peer, target.grant), current)
          }
          selected()
          if (!await abortable(this.options.devices.ownerConnected(root, owner.clientId), current)) throw new Error('The selected owner did not establish an authenticated device connection.')
          selected()
          return
        }
        if (!requested) {
          requested = true
          this.reconcilePeers(runtime)
          runtime.scheduler.start()
          runtime.scheduler.request('owner-recovery')
        }
        if (before !== version) continue
        await abortable(new Promise<void>((resolve) => { wake = resolve; if (before !== version) resolve() }), current)
        wake = undefined
        await abortable(this.refresh(runtime), current)
      }
    } catch (error) {
      if (invalid.signal.aborted || !this.networkAllowed(runtime, generation)) await this.options.devices.disconnectOwner(root, owner.clientId)
      throw error
    } finally {
      listeners.delete(changed)
      if (!listeners.size) this.connectionChanges.delete(root)
      wake = undefined
    }
  }

  async restoreControlGrants(): Promise<void> {
    await this.mesh?.restorePairedHostRoutes().catch(() => undefined)
    for (const runtime of this.runtimes.values()) {
      const generation = runtime.generation
      if (!this.networkAllowed(runtime, generation) || !runtime.metadata.controlPort) continue
      const refreshGeneration = runtime.refreshGeneration
      // Interactive revocation must not join a delayed restoration read.
      const snapshot = await runtime.store.read()
      if (!this.networkAllowed(runtime, generation) || refreshGeneration !== runtime.refreshGeneration) continue
      this.applySnapshot(runtime, snapshot)
      if (snapshot.resolution.blocked) { this.error(runtime, new Error('Cannot restore invalid metadata grants.')); continue }
      for (const grant of Object.values(snapshot.resolution.invitations)) {
        if (grant.payload.action !== 'grant' || grant.payload.issuerId !== runtime.local.clientId) continue
        const pin = runtime.enrollment.pins[grant.payload.recipientId]
        if (!pin || pin.blocked) continue
        const grantId = grant.payload.grantId
        const current = () => this.currentGrant(runtime, grant.operationId, grant.payload.recipientId)
        runtime.control.allow({ id: grantId }, grant.payload.recipientId, pin.clientPublicKey, current)
        this.options.tunnels.authorizeTrust(grantId, pin.clientPublicKey, runtime.metadata.controlPort, current)
        runtime.grants.set(grantId, grant.payload.recipientId)
      }
    }
  }

  async requireReadyRoot(root: string): Promise<void> {
    const canonical = process.platform === 'win32' ? root.toLowerCase() : root
    const enrolled = (await this.enrollments.list()).find((row) => row.root === canonical)
    if (!enrolled) return
    const runtime = this.runtimes.get(canonical)
    if (!runtime || !this.networkAllowed(runtime)) {
      throw new Error('The enrolled workspace must restore its authoritative configuration before granting session access.')
    }
  }

  sessionAccessReady(root: string): boolean {
    const canonical = process.platform === 'win32' ? root.toLowerCase() : root
    const runtime = this.runtimes.get(canonical)
    return !!runtime && this.networkAllowed(runtime)
  }

  private async ensure(root: string, enable: boolean): Promise<Runtime | undefined> {
    if (this.closed) throw new Error('Workspace synchronization is closed.')
    root = await canonicalPolicyRoot(root)
    const prior = this.runtimes.get(root)
    if (prior) {
      if (enable && !prior.enrollment.enabled) {
        prior.enrollment = await this.enrollments.enable(root, prior.enrollment.workspaceId, true)
        prior.status.enabled = true
        this.reconcilePeers(prior)
        prior.scheduler.start()
      }
      return prior
    }
    const current = this.starting.get(root)
    if (current) {
      await current
      return this.ensure(root, enable)
    }
    const work = this.create(root, enable).finally(() => { this.starting.delete(root) })
    this.starting.set(root, work)
    return work
  }

  private async create(root: string, enable: boolean): Promise<Runtime | undefined> {
    let enrollment = await this.enrollments.get(root)
    if (!enrollment && !enable) return undefined
    const directory = this.directory(root)
    const baseline = await assertMigrationReady(root, directory)
    const baselineRevision = baseline ? planHash(baseline.plan) : null
    await mkdir(directory, { recursive: true })
    const saved = await this.saved(directory)
    if (baseline ? saved?.schemaVersion !== 3 : saved?.schemaVersion === 3) throw new RemoteConfigError('migration-baseline', 'The runtime format does not match its approved migration checkpoint.')
    let metadata: RuntimeMetadata
    let replica: Replica | undefined
    if (this.isDistributedMode) {
      if (!saved) {
        if (!enable && !enrollment?.enabled) throw new Error('The paused workspace has no local configuration. Reenable to recover it.')
        const published = await this.descriptor(root).catch(() => undefined)
        const workspaceId = published?.workspaceId ?? enrollment?.workspaceId ?? initialWorkspaceId('local-distributed-workspace', root)
        if (enrollment && enrollment.workspaceId !== workspaceId) throw new Error('The workspace identity differs from its local enrollment.')
        if (!published) {
          const tcDir = join(root, '.taskcontinuum')
          const tcStat = await stat(tcDir).catch(() => undefined)
          if (tcStat?.isDirectory()) {
            await writeJsonAtomic(join(tcDir, 'workspace.json'), {
              schemaVersion: 1,
              kind: 'taskcontinuum-workspace',
              workspaceId,
              remoteConfigFormat: 'immutable-operations-v1',
            }).catch(() => undefined)
          }
        }
        enrollment = await this.enrollments.enable(root, workspaceId, true)
        metadata = { schemaVersion: 2, workspaceId, recordsRoot: join(directory, 'records-cache'), managedPairs: {} }
        await this.cacheRecords(await readRecords(root).catch(() => []), metadata.recordsRoot)
        await this.cacheGroupRecords(await readGroupSessionConfigRecords(root).catch(() => []), join(directory, 'group-sessions-cache'))
        await writeJsonAtomic(join(directory, 'runtime.json'), metadata)
      } else {
        metadata = saved
      }
      await this.mesh?.start()
      if (this.mesh && enrollment?.enabled) {
        for (const pinned of this.mesh.getPinnedPeers()) {
          if (pinned.blocked || enrollment.pins[pinned.deviceId]) continue
          await this.enrollments.admit(root, pinned.deviceId, pinned.clientPublicKey, pinned.hostPublicKey, true).catch(() => undefined)
        }
        enrollment = await this.enrollments.get(root)
      }
    } else {
      const openReplica = this.options.createReplica!
      if (!saved) {
        if (!enable && !enrollment?.enabled) throw new Error('The paused workspace has no local synced configuration. Reenable to recover it.')
        replica = await openReplica({ workspaceRoot: root, stateDirectory: directory })
        const published = await this.descriptor(replica.root)
        const workspaceId = published?.workspaceId ?? enrollment?.workspaceId ?? initialWorkspaceId(replica.upstreamUrl, replica.workspaceRelativePath)
        if (enrollment && enrollment.workspaceId !== workspaceId) throw new Error('The upstream workspace identity differs from its local enrollment.')
        enrollment = await this.enrollments.enable(root, workspaceId, true)
        metadata = { schemaVersion: 2, workspaceId, recordsRoot: join(directory, 'records-cache'), managedPairs: {} }
        await this.cacheRecords(await readRecords(replica.root), metadata.recordsRoot)
        await this.cacheGroupRecords(await readGroupSessionConfigRecords(replica.root), join(directory, 'group-sessions-cache'))
        await writeJsonAtomic(join(directory, 'runtime.json'), metadata)
      } else {
        replica = await openReplica({ workspaceRoot: root, stateDirectory: directory, prepare: false })
        metadata = saved
      }
      if (await canonicalPolicyRoot(replica.root) !== root) throw new Error('Git synchronization must use the selected workspace, not a separate checkout.')
    }
    if (!enrollment || enrollment.workspaceId !== metadata.workspaceId) throw new Error('The saved configuration does not match this local enrollment.')
    if (enable && !enrollment.enabled) enrollment = await this.enrollments.enable(root, metadata.workspaceId, true)
    const local = await (this.options.identity?.() ?? readClientIdentity(this.options.directory))
    const [client, hostKey] = await Promise.all([this.options.keys.get('client'), this.options.keys.get('host')])
    if (enrollment.enabled) await this.enrollments.admit(root, local.clientId, client.publicKey, hostKey.publicKey, true)
    enrollment = (await this.enrollments.get(root))!
    const parsedKey = ssh2.utils.parseKey(client.privateKey)
    if (parsedKey instanceof Error || Array.isArray(parsedKey)) throw new Error('The local signing key cannot be loaded.')
    const sign = (bytes: Buffer) => {
      const value = parsedKey.sign(bytes)
      if (value instanceof Error) throw value
      return value
    }
    const trust: RecordTrust = {
      workspaceId: enrollment.workspaceId,
      authorizationVersion: () => JSON.stringify([runtime.enrollment, baselineRevision, runtime.baselineInvalid]),
      trustedKey: (actor) => {
        const pin = runtime.enrollment.pins[actor.deviceId]
        return pin && sshFingerprint(pin.clientPublicKey) === actor.keyId ? pin.clientPublicKey : undefined
      },
      authorize: (record) => {
        const pin = runtime.enrollment.pins[record.actor.deviceId]
        return !runtime.baselineInvalid && baselineAllowsRecord(runtime.baseline, record)
          && !!pin && (!pin.blocked || !!pin.acceptedOperations?.includes(record.operationId))
      },
    }
    const groupTrust: GroupSessionConfigTrust = {
      workspaceId: enrollment.workspaceId,
      trustedKey: (actor) => {
        const pin = runtime.enrollment.pins[actor.deviceId]
        return pin && sshFingerprint(pin.clientPublicKey) === actor.keyId ? pin.clientPublicKey : undefined
      },
      authorize: (record) => {
        if (runtime.baselineInvalid) return false
        if (runtime.baseline) {
          const device = runtime.baseline.plan.devices.find((d) => d.deviceId === record.actor.deviceId)
          if (!device || sshFingerprint(device.clientPublicKey) !== record.actor.keyId || device.disposition !== 'participating') {
            return false
          }
        }
        const pin = runtime.enrollment.pins[record.actor.deviceId]
        if (pin) return !pin.blocked && pin.clientPublicKey === record.actorPublicKey
        return true
      },
    }
    const scheduler = new RemoteSyncScheduler({
      cycle: ({ signal, reasons }) => this.cycle(runtime, signal, reasons),
      onStatus: (status) => {
        if (status.state === 'running' && status.reasons.length === 1 && status.reasons[0] === 'interval' && !runtime.status.error) {
          return
        }
        runtime.status.state = status.state === 'running' ? 'syncing' : status.state === 'stopped' ? 'disabled' : status.state === 'error' ? 'error' : runtime.status.error ? 'error' : 'idle'
        if (status.error) runtime.status.error = status.error
        this.publishStatus(runtime)
      },
    })
    const changed = () => { this.connectionsChanged(root); this.publishStatus(runtime) }
    const overlay = new BindingOverlay({
      workspaceId: enrollment.workspaceId, recipientId: local.clientId, trust,
      markerFile: join(directory, 'store', 'binding-overlays.json'),
      requestSync: () => scheduler.request('ssh-binding'),
      onChange: () => { this.connectionsChanged(root); this.requestRefresh(runtime) }, onError: (error) => this.error(runtime, error),
    })
    const config = new RemoteConfigStore({
      workspaceRoot: root, recordsRoot: metadata.recordsRoot, outboxRoot: join(directory, 'outbox'), stateDirectory: join(directory, 'store'),
      workspaceId: enrollment.workspaceId, actor: { deviceId: local.clientId, keyId: sshFingerprint(client.publicKey) }, sign, trust,
      autoPromoteCanonical: this.isDistributedMode,
      overlay,
      onLocalChange: (records, snapshot) => {
        runtime.refreshGeneration++
        this.applySnapshot(runtime, snapshot)
        scheduler.request('configuration-change')
        this.track(runtime, Promise.resolve().then(() => this.notify(runtime, records)))
        if (records.some((record) => record.kind === 'setting')) {
          if (!runtime.status.settings?.autoLink || !runtime.status.settings?.tunnelEnabled) this.track(runtime, this.disconnect(runtime))
          else this.reconcilePeers(runtime)
        }
      },
      onError: (error) => this.error(runtime, error),
    })
    const control = new PeerControlServer({
      workspaceId: enrollment.workspaceId, localId: local.clientId, keyPair: client, port: metadata.controlPort,
      authorize: async (senderId, publicKey) => {
        const generation = runtime.generation
        if (!this.networkAllowed(runtime, generation) || !runtime.enrollment.pins[senderId]
          || runtime.enrollment.pins[senderId].blocked || runtime.enrollment.pins[senderId].clientPublicKey !== publicKey) return false
        await this.checkUpstream(runtime)
        return this.networkAllowed(runtime, generation) && !runtime.enrollment.pins[senderId].blocked
      },
      onLink: (senderId, signal) => this.linkInvitation(runtime, senderId, signal),
      onBinding: async (senderId, payload) => {
        const acknowledgement = await config.acceptNotification({ ...payload, schemaVersion: 1, kind: 'binding.changed', workspaceId: runtime.enrollment.workspaceId, recipientId: local.clientId }, senderId)
        await this.refresh(runtime)
        scheduler.request('ssh-binding')
        return acknowledgement
      },
    })
    const peers = new PeerLinks({
      localId: local.clientId, localIdentityRevision: () => runtime.ownRevision,
      authorize: async (peer) => {
        if (!this.networkAllowed(runtime)) throw new Error('Automatic workspace connections are disabled.')
        const pin = runtime.enrollment.pins[peer.deviceId]
        if (!pin || pin.blocked || pin.clientPublicKey !== peer.clientPublicKey || pin.hostPublicKey !== peer.hostPublicKey) throw new Error('The peer does not match the local pinned identity.')
      },
      issue: (peer) => this.issue(runtime, peer),
      connect: (peer, grant) => this.connectPeer(runtime, peer, grant),
      disconnected: (id) => {
        logAgentHostDiagnostic('device.disconnect', { ownerId: id, status: 'closed', step: 'reconcile', reason: 'access-changed' })
        return this.options.devices.disconnectOwner(root, id)
      },
      onChanged: () => { runtime.status.peers = peers.status(); changed() },
      onError: (error) => this.error(runtime, error),
    })
    const settings = new LocalSettingsFile(join(directory, 'settings.json'), {
      read: async () => {
        const snapshot = await config.read()
        const prefix = `setting:${local.clientId}:`
        return {
          revision: snapshot.revision, values: this.settings(snapshot, local.clientId),
          frontier: { autoLink: snapshot.resolution.heads[`${prefix}autoLink`] ?? [], tunnelEnabled: snapshot.resolution.heads[`${prefix}tunnelEnabled`] ?? [], connectTimeoutMs: snapshot.resolution.heads[`${prefix}connectTimeoutMs`] ?? [] },
        }
      },
      apply: async (revision, changes, frontier) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          await this.checkUpstream(runtime)
          const before = await config.read()
          if (frontier) {
            for (const key of ['autoLink', 'tunnelEnabled', 'connectTimeoutMs'] as const) {
              if (changes[key] !== undefined && canonicalJson(frontier[key]) !== canonicalJson(before.resolution.heads[`setting:${local.clientId}:${key}`] ?? [])
                && before.resolution.settings.devices[local.clientId]?.[key] !== changes[key]) {
                throw new Error(`Setting ${key} changed concurrently. The edited proposal is retained for resolution.`)
              }
            }
          }
          try {
            await config.updateSettings(frontier ? before.revision : revision, changes, { scope: 'device', deviceId: local.clientId })
            return
          } catch (error) {
            if (!(error instanceof RemoteConfigError) || error.code !== 'stale-revision' || !frontier || attempt === 2) throw error
          }
        }
      },
      onError: (error) => this.error(runtime, error),
    })
    const groupRecordsRoot = join(directory, 'group-sessions-cache')
    const groupOutboxRoot = join(directory, 'group-sessions-outbox')
    const runtime: Runtime = {
      root, directory, metadata, enrollment, local, localClientKey: client, store: config,
      groupRecordsRoot, groupOutboxRoot, groupTrust, sign, pendingGroupCount: 0, groupDrainAgain: false,
      scheduler, control, peers, settings, replica,
      disposeBackend: () => {}, status: { enabled: enrollment.enabled, workspaceId: enrollment.workspaceId, intervalMs: 15000, state: 'starting', pending: 0, provisionalTasks: [], conflicts: [], peers: [], revision: null, settingsFile: settings.file,
        localDevice: { deviceId: local.clientId, machineName: local.machineName }, machineAliases: {} },
      refreshGeneration: 0, recordWatchers: [],
      ownRevision: '', grants: new Map(), grantedPairs: new Map(Object.entries(metadata.managedPairs)), revokingPairs: new Map(), network: new Set(), peerAgain: false, peerConnections: new Map(), recoveredOwners: new Set(), closed: false, generation: 0, grantWork: new Set(), connectionAbort: new AbortController(),
      baseline, baselineInvalid: false,
    }
    try {
      await mkdir(config.options.outboxRoot, { recursive: true })
      await mkdir(config.options.stateDirectory, { recursive: true })
      await mkdir(groupRecordsRoot, { recursive: true })
      await mkdir(groupOutboxRoot, { recursive: true })
      await this.admitRecords(runtime, unionRecords(await readRecords(metadata.recordsRoot), await readRecords(config.options.outboxRoot)))
      const endpoint = await control.start()
      metadata.controlPort = endpoint.port
      await writeJsonAtomic(join(directory, 'runtime.json'), metadata)
      await config.initialize()
      this.blockedBackends.get(root)?.()
      this.blockedBackends.delete(root)
      runtime.disposeBackend = await registerRepositorySessionLinksBackend(root, {
        read: async () => {
          if (runtime.refreshWork) return this.refresh(runtime)
          const lease = await config.acquireAuthorization()
          if (runtime.snapshot?.revision === lease.snapshot.revision) {
            return structuredClone(lease.snapshot)
          }
          return this.refresh(runtime)
        },
        readForAuthorization: () => config.readForAuthorization(),
        acquireAuthorization: () => config.acquireAuthorization(),
        writeBinding: async (taskId, target, revision, beforeWrite) => {
          await this.checkUpstream(runtime)
          return config.writeBinding(taskId, target, revision, async () => {
            await this.checkUpstream(runtime)
            await beforeWrite?.()
          })
        },
        update: async (revision, transform, beforeWrite) => {
          await this.checkUpstream(runtime)
          return config.update(revision, transform, async () => {
            await this.checkUpstream(runtime)
            await beforeWrite?.()
          })
        },
      })
      this.watchRecords(runtime)
      this.runtimes.set(root, runtime)
      this.applyActiveWorkspaceScope()
      await this.refresh(runtime)
      if (this.options.groupSessions) {
        this.track(runtime, this.reconcileGroupState(runtime).then((hasPending) => {
          if (hasPending && runtime.enrollment.enabled && !runtime.closed && !this.restoring) {
            runtime.scheduler.request('group-session-seed')
          }
        }))
      }
      try { await settings.start() } catch (error) { this.error(runtime, error) }
      if (enrollment.enabled && !this.restoring) { this.reconcilePeers(runtime); scheduler.start() }
      else runtime.status.state = 'disabled'
      return runtime
    } catch (error) {
      clearTimeout(runtime.refreshTimer)
      for (const watcher of runtime.recordWatchers) watcher.close()
      runtime.disposeBackend()
      await control.close()
      await config.close()
      await replica?.close()
      throw error
    }
  }

  async enable(root: string): Promise<void> {
    const runtime = await this.ensure(root, true)
    if (!runtime) throw new Error('Workspace enrollment did not complete.')
    this.reconcilePeers(runtime)
    runtime.scheduler.start()
    runtime.scheduler.request('enrollment')
    await runtime.scheduler.whenIdle()
    if (runtime.status.error) throw new Error(runtime.status.error)
  }
  async status(root: string): Promise<WorkspaceGitSyncStatus> {
    const runtime = await this.ensure(root, false)
    if (!runtime) return { enabled: false, intervalMs: 15000, state: 'disabled', pending: 0, provisionalTasks: [], conflicts: [], peers: [], revision: null }
    if (runtime.refreshWork) await runtime.refreshWork.catch(() => undefined)
    return structuredClone(runtime.status)
  }

  async syncNow(root: string): Promise<void> {
    const runtime = await this.ensure(root, true)
    if (!runtime) throw new Error('Workspace synchronization is unavailable.')
    this.reconcilePeers(runtime)
    runtime.scheduler.start()
    runtime.scheduler.request('manual')
    await runtime.scheduler.whenIdle()
    if (runtime.status.error) throw new Error(runtime.status.error)
  }
  async cancelPendingBinding(root: string, taskId: string, operationIds: string[], expectedRevision: string | null): Promise<void> {
    const runtime = await this.ensure(root, true)
    if (!runtime) throw new Error('Workspace synchronization is unavailable.')
    await this.checkUpstream(runtime)
    await runtime.store.cancelPendingBinding(taskId, operationIds, expectedRevision)
    runtime.refreshGeneration++
    await this.refresh(runtime)
  }
  async setSettings(root: string, expectedRevision: string | null, changes: RemoteSettingChanges): Promise<void> {
    const runtime = await this.ensure(root, true)
    if (!runtime) throw new Error('Workspace synchronization is unavailable.')
    await this.checkUpstream(runtime)
    await runtime.store.updateSettings(expectedRevision, changes, { scope: 'device', deviceId: runtime.local.clientId })
    await this.refresh(runtime)
    await runtime.settings.refresh()
    this.reconcilePeers(runtime)
  }
  async setMachineAlias(root: string, deviceId: string, alias: string | null, expectedRevision: string | null): Promise<void> {
    const runtime = await this.ensure(root, true)
    if (!runtime) throw new Error('Workspace synchronization is unavailable.')
    if (!runtime.enrollment.pins[deviceId] && this.mesh) {
      const meshPeer = this.mesh.getPinnedPeers().find((p) => p.deviceId === deviceId && !p.blocked)
      if (meshPeer) {
        await this.enrollments.admit(root, deviceId, meshPeer.clientPublicKey, meshPeer.hostPublicKey, true)
        runtime.enrollment = (await this.enrollments.get(root))!
      }
    }
    if (!runtime.enrollment.pins[deviceId]) throw new Error('This machine is not enrolled in the active workspace.')
    await this.checkUpstream(runtime)
    await runtime.store.setMachineAlias(deviceId, alias, expectedRevision)
    await this.mesh?.setLocalAlias(deviceId, alias)
    await this.refresh(runtime)
  }
  async disable(root: string): Promise<void> {
    const runtime = await this.ensure(root, false)
    if (!runtime) throw new Error('This workspace is not enrolled.')
    runtime.enrollment.enabled = false
    runtime.status.enabled = false
    logAgentHostDiagnostic('device.disconnect', { status: 'closed', step: 'workspace-recovery', reason: 'owner-disabled' })
    this.connectionsChanged(runtime.root)
    await runtime.scheduler.stop()
    await this.disconnect(runtime)
    await this.enrollments.disable(root)
    runtime.status.state = 'disabled'
    this.publishStatus(runtime)
  }

  private async cycle(runtime: Runtime, signal: AbortSignal, reasons: readonly string[] = []): Promise<void> {
    if (!runtime.enrollment.enabled || runtime.closed) return
    for (const [id, pin] of Object.entries(runtime.enrollment.pins)) if (pin.blocked) await this.enrollments.revoke(runtime.root, id, pin.acceptedOperations ?? [])

    if (this.isDistributedMode) {
      if (this.options.groupSessions) {
        await this.drainGroupMutations(runtime)
      }
      const [{ promoted, snapshot }, canonicalGroups, pendingGroups] = await Promise.all([
        runtime.store.promotePendingToCanonical(),
        readGroupSessionConfigRecords(runtime.groupRecordsRoot),
        readGroupSessionConfigRecords(runtime.groupOutboxRoot),
      ])
      const publishableGroups = !snapshot.resolution.blocked ? pendingGroups : []
      const mergedGroups = unionGroupSessionConfigRecords(canonicalGroups, publishableGroups)
      if (publishableGroups.length > 0) {
        await this.cacheGroupRecords(mergedGroups, runtime.groupRecordsRoot)
      }
      const remainingGroupOutbox = await this.pruneGroupOutbox(
        runtime.groupOutboxRoot,
        new Set(mergedGroups.map((record) => record.operationId)),
      )
      runtime.pendingGroupCount = remainingGroupOutbox.length
      runtime.refreshGeneration++
      runtime.status.lastSyncedAt = new Date().toISOString()
      runtime.status.error = undefined
      await this.refresh(runtime)
      if (this.options.groupSessions) {
        const resolvedGroups = await resolveGroupSessionConfigs(
          unionGroupSessionConfigRecords(mergedGroups, remainingGroupOutbox),
          runtime.groupTrust,
        )
        await this.options.groupSessions.applySyncedConfigs(runtime.root, resolvedGroups)
      }
      await runtime.settings.refresh()
      if (this.mesh && this.networkAllowed(runtime)) {
        await this.mesh.syncMesh(runtime.root, signal)
        await this.refresh(runtime)
      }
      await this.notify(runtime, promoted.filter((record) => record.actor.deviceId === runtime.local.clientId))
      return
    }

    runtime.replica ??= await this.options.createReplica!({ workspaceRoot: runtime.root, stateDirectory: runtime.directory })
    if (await canonicalPolicyRoot(runtime.replica.root) !== runtime.root) throw new Error('Git synchronization must use the selected workspace, not a separate checkout.')
    if (this.options.groupSessions) {
      await this.drainGroupMutations(runtime)
    }

    const isPureIntervalTick = reasons.length === 1 && reasons[0] === 'interval' && !runtime.status.error && Boolean(runtime.lastSyncedHead)
    if (isPureIntervalTick && runtime.replica.hasChangesSince) {
      const [pendingFast, pendingGroupsFast] = await Promise.all([
        runtime.store.getPendingRecords(),
        readGroupSessionConfigRecords(runtime.groupOutboxRoot),
      ])
      if (pendingFast.length === 0 && pendingGroupsFast.length === 0) {
        const changed = await runtime.replica.hasChangesSince(runtime.lastSyncedHead!, signal).catch(() => true)
        if (!changed) {
          return
        }
      }
      runtime.status.state = 'syncing'
      this.publishStatus(runtime)
    }

    const [canonical, pending, canonicalGroups, pendingGroups] = await Promise.all([
      readRecords(runtime.metadata.recordsRoot),
      runtime.store.getPendingRecords(),
      readGroupSessionConfigRecords(runtime.groupRecordsRoot),
      readGroupSessionConfigRecords(runtime.groupOutboxRoot),
    ])
    const known = new Set(canonical.map((record) => record.operationId))
    const snapshot = await runtime.store.read()
    const ownIdentity = snapshot.resolution.records.find((record) => record.kind === 'device' && record.payload.action === 'publish'
      && record.payload.deviceId === runtime.local.clientId && record.payload.identity.clientKeyId === runtime.store.options.actor.keyId)
    // Other peers must receive the signing identity in the same batch as its first operations.
    const publishable = ownIdentity && !snapshot.resolution.blocked ? pending : []
    const publication = unionRecords(canonical, publishable).map((record) => ({ path: recordPath(record).split(sep).join('/'), content: serializeRecord(record) }))
    const publishableGroups = !snapshot.resolution.blocked ? pendingGroups : []
    for (const groupRecord of unionGroupSessionConfigRecords(canonicalGroups, publishableGroups)) {
      publication.push({
        path: groupSessionRecordPath(groupRecord).split(sep).join('/'),
        content: serializeGroupSessionConfigRecord(groupRecord),
      })
    }
    const descriptor = runtime.baseline ? baselineDescriptor(runtime.baseline.plan)
      : { schemaVersion: 1, kind: 'taskcontinuum-workspace', workspaceId: runtime.enrollment.workspaceId, remoteConfigFormat: 'immutable-operations-v1' }
    publication.unshift({ path: '.taskcontinuum/workspace.json', content: `${JSON.stringify(descriptor, null, 2)}\n` })
    let publishedRecords: RemoteRecord[] | undefined
    let publishedGroupRecords: GroupSessionConfigRecord[] | undefined
    const syncOutcome = await runtime.replica.sync(publication, {
      signal,
      validateReplica: async (root) => {
        const descriptor = await this.descriptor(root)
        if (descriptor && descriptor.workspaceId !== runtime.enrollment.workspaceId) throw new Error('The remote workspace identity changed. No records were accepted.')
        publishedRecords = await readRecords(root)
        publishedGroupRecords = await readGroupSessionConfigRecords(root)
        const records = unionRecords(publishedRecords, canonical, await runtime.store.getPendingRecords())
        await this.admitRecords(runtime, records)
        const resolved = await resolveRecords(records, runtime.store.options.trust)
        if (resolved.blocked) throw new Error(resolved.diagnostics.map((issue) => issue.message).join('; ').slice(0, 2000))
      },
    })
    signal.throwIfAborted()
    if (!publishedRecords) throw new Error('Git synchronization completed without validating its records. No configuration was accepted.')
    runtime.lastSyncedHead = pending.length === publishable.length && pendingGroups.length === publishableGroups.length
      ? syncOutcome.head
      : undefined
    await this.cacheRecords(publishedRecords, runtime.metadata.recordsRoot)
    const syncedGroupRecords = publishedGroupRecords ?? []
    await this.cacheGroupRecords(syncedGroupRecords, runtime.groupRecordsRoot)
    const remainingGroupOutbox = await this.pruneGroupOutbox(
      runtime.groupOutboxRoot,
      new Set(syncedGroupRecords.map((record) => record.operationId)),
    )
    runtime.pendingGroupCount = remainingGroupOutbox.length
    runtime.refreshGeneration++
    runtime.status.lastSyncedAt = new Date().toISOString()
    runtime.status.error = undefined
    await this.refresh(runtime)
    if (this.options.groupSessions) {
      const mergedGroups = unionGroupSessionConfigRecords(syncedGroupRecords, remainingGroupOutbox)
      const resolvedGroups = await resolveGroupSessionConfigs(mergedGroups, runtime.groupTrust)
      await this.options.groupSessions.applySyncedConfigs(runtime.root, resolvedGroups)
    }
    await runtime.settings.refresh()
    this.reconcilePeers(runtime)
    await this.notify(runtime, publishable.filter((record) => record.actor.deviceId === runtime.local.clientId && !known.has(record.operationId)))
  }

  private reconcilePeers(runtime: Runtime): void {
    if (this.isDistributedMode) {
      if (!runtime.enrollment.enabled || runtime.closed) return
      if (!this.networkAllowed(runtime)) {
        this.track(runtime, this.disconnect(runtime))
        return
      }
      if (this.mesh) {
        void this.mesh.syncMesh(runtime.root).catch(() => undefined)
      }
      return
    }
    if (runtime.peerWork) { runtime.peerAgain = true; return }
    const work = Promise.resolve().then(async () => {
      do {
        runtime.peerAgain = false
        await runtime.disconnecting
        if (!runtime.enrollment.enabled || runtime.closed) return
        const generation = runtime.generation
        const snapshot = await this.refresh(runtime)
        if (runtime.generation !== generation || this.closed || runtime.closed || !runtime.enrollment.enabled) return
        if (!this.networkAllowed(runtime, generation)) { await this.disconnect(runtime); return }
        if (runtime.connectionAbort.signal.aborted) runtime.connectionAbort = new AbortController()
        await this.options.tunnels.publish()
        if (!this.networkAllowed(runtime, generation)) return
        const endpoint = this.options.tunnels.publicEndpoint()
        if (!endpoint || !runtime.metadata.controlPort) throw new Error('The scoped SSH publication is not ready.')
        const [client, hostKey] = await Promise.all([this.options.keys.get('client'), this.options.keys.get('host')])
        if (!this.networkAllowed(runtime, generation)) return
        const payload = {
          action: 'publish' as const, deviceId: runtime.local.clientId,
          identity: { username: runtime.local.username, machineName: runtime.local.machineName, clientPublicKey: client.publicKey, hostPublicKey: hostKey.publicKey, clientKeyId: sshFingerprint(client.publicKey), hostKeyId: sshFingerprint(hostKey.publicKey) },
          routes: [{ kind: 'dev-tunnel' as const, tunnelId: endpoint.tunnelId, sshPort: endpoint.sshPort, controlPort: runtime.metadata.controlPort }],
        }
        const previous = snapshot.resolution.devices[runtime.local.clientId]
        const own = previous && canonicalJson(previous.payload) === canonicalJson(payload) ? previous : await runtime.store.append('device', payload)
        if (!this.networkAllowed(runtime, generation)) return
        runtime.ownRevision = own.operationId
        const current = await this.refresh(runtime)
        if (!this.networkAllowed(runtime, generation)) return
        const peers = Object.values(current.resolution.devices).flatMap((record) => this.publicPeer(runtime, record) ?? [])
        const incoming = Object.values(current.resolution.invitations).filter((record) => record.payload.action === 'grant').map((record): PublicPeerGrant => {
          if (record.payload.action !== 'grant') throw new Error('Invalid active grant.')
          return { operationId: record.operationId, ...record.payload }
        })
        const validGrantIds = new Set(Object.values(current.resolution.invitations).filter((record) => record.payload.action === 'grant' && record.payload.issuerId === runtime.local.clientId).map((record) => record.payload.grantId))
        for (const [id, peerId] of runtime.grants) if (!validGrantIds.has(id) || runtime.enrollment.pins[peerId]?.blocked) {
          runtime.control.revoke(id); this.options.tunnels.revoke(id); runtime.grants.delete(id)
        }
        for (const [peerId, pairId] of runtime.grantedPairs) {
          const liveGrant = Object.values(current.resolution.invitations).some((record) => record.payload.action === 'grant'
            && record.payload.issuerId === runtime.local.clientId && record.payload.recipientId === peerId)
          if (current.resolution.devices[peerId] && liveGrant && !runtime.enrollment.pins[peerId]?.blocked) continue
          await this.revokePairScope(runtime, peerId, pairId)
          if (!this.networkAllowed(runtime, generation)) return
        }
        if (!this.networkAllowed(runtime, generation)) return
        const pairs = await this.options.host.list()
        if (!this.networkAllowed(runtime, generation)) return
        for (const peer of peers) {
          const pair = pairs.find((entry) => entry.participant.clientId === peer.deviceId
            && entry.publicKey === peer.clientPublicKey && Date.parse(entry.expiresAt) > Date.now())
          const liveGrant = Object.values(current.resolution.invitations).some((record) => record.payload.action === 'grant'
            && record.payload.issuerId === runtime.local.clientId && record.payload.recipientId === peer.deviceId)
          if (!pair || !liveGrant) continue
          const canSend = runtime.baseline ? baselineGrant(runtime.baseline, runtime.local.clientId, peer.deviceId)?.canSend : true
          if (pair.workspaces.some((policy) => policy.root === runtime.root && policy.canSend === canSend)
            && runtime.grantedPairs.get(peer.deviceId) === pair.id) continue
          // Upgrade saved read-only grants through the same revocation-safe path as new links.
          await this.linkInvitation(runtime, peer.deviceId, runtime.connectionAbort.signal)
          if (!this.networkAllowed(runtime, generation)) return
        }
        await runtime.peers.reconcile(peers, incoming)
      } while (runtime.peerAgain)
    }).finally(() => {
      runtime.peerWork = undefined
      if (runtime.peerAgain && this.networkAllowed(runtime)) this.reconcilePeers(runtime)
    })
    runtime.peerWork = work
    this.track(runtime, work)
  }

  private connectPeer(runtime: Runtime, peer: PublicPeer, grant: PublicPeerGrant): Promise<PeerConnection> {
    const generation = runtime.generation
    const key = JSON.stringify([peer.deviceId, peer.identityRevision, grant.operationId, generation])
    const prior = runtime.peerConnections.get(key)
    if (prior) return prior
    const check = () => {
      if (!this.networkAllowed(runtime, generation) || runtime.connectionAbort.signal.aborted) throw new Error('Automatic workspace connections changed while linking.')
      const pin = runtime.enrollment.pins[peer.deviceId]
      const snapshot = runtime.snapshot!
      const identity = snapshot.resolution.devices[peer.deviceId]
      const local = snapshot.resolution.devices[runtime.local.clientId]
      if (!pin || pin.blocked || pin.clientPublicKey !== peer.clientPublicKey || pin.hostPublicKey !== peer.hostPublicKey
        || identity?.operationId !== peer.identityRevision || local?.operationId !== grant.recipientIdentityRef) throw new Error('The selected owner identity changed while linking.')
      if (!Object.values(snapshot.resolution.invitations).some((item) => item.operationId === grant.operationId && item.payload.action === 'grant')) throw new Error('The selected owner trust changed while linking.')
    }
    const work = Promise.resolve().then(async (): Promise<PeerConnection> => {
      check()
      const client = runtime.localClientKey
      const options = {
        workspaceId: runtime.enrollment.workspaceId, local: { deviceId: runtime.local.clientId, keyPair: client },
        recipient: { deviceId: peer.deviceId, clientPublicKey: peer.clientPublicKey, hostPublicKey: peer.hostPublicKey },
        grantId: grant.grantId,
        route: { kind: 'dev-tunnel' as const, tunnelId: peer.route.tunnelId, sshPort: peer.route.sshPort, hostPublicKey: peer.hostPublicKey, clientPublicKey: client.publicKey },
        targetPort: peer.route.controlPort, transport: this.options.tunnels,
        timeoutMs: runtime.status.settings?.connectTimeoutMs ?? 45000,
      }
      const signal = runtime.connectionAbort.signal
      const invitation = deviceInvitationSchema.parse(await callPeer(options, 'link', {}, signal))
      check()
      if (invitation.ownerClientId !== peer.deviceId || invitation.machineName.toLowerCase() !== peer.machineName.toLowerCase()
        || invitation.devTunnel.hostPublicKey !== peer.hostPublicKey || invitation.devTunnel.clientPublicKey !== client.publicKey
        || JSON.stringify(invitation.participant) !== JSON.stringify(runtime.local)) throw new Error('The metadata endpoint returned a different device owner or recipient.')
      let imported = false
      try {
        logAgentHostDiagnostic('device.identity', { ownerId: peer.deviceId, status: 'begin', step: 'configuration', reason: 'reimport' })
        await this.options.devices.import(runtime.root, invitation, true, true)
        imported = true
        check()
        await this.options.devices.connectOwner(runtime.root, peer.deviceId)
        check()
      } catch (error) {
        if (imported || !this.networkAllowed(runtime, generation) || runtime.enrollment.pins[peer.deviceId]?.blocked) await this.options.devices.disconnectOwner(runtime.root, peer.deviceId)
        throw error
      }
      return {
        connected: async () => (Date.parse(invitation.expiresAt) > Date.now() + PRIVATE_DEVICE_RENEWAL_MS)
          && await this.options.devices.ownerConnected(runtime.root, peer.deviceId),
        notify: async (payload: unknown) => {
          const operationId = parseRecord(z.object({ operation: z.unknown() }).passthrough().parse(payload).operation).operationId
          const response = z.object({
            workspaceId: z.uuid(), operationId: z.string().regex(/^[a-f0-9]{64}$/),
            result: z.enum(['provisional', 'already-synced', 'awaiting-sync', 'conflict', 'rejected']), reason: z.string().optional(),
          }).strict().parse(await callPeer({ ...options, timeoutMs: runtime.status.settings?.connectTimeoutMs ?? options.timeoutMs }, 'binding.changed', payload, signal))
          if (response.workspaceId !== runtime.enrollment.workspaceId || response.operationId !== operationId) throw new Error('Binding acknowledgement belongs to another workspace or operation.')
          if (response.result === 'rejected') throw new Error(response.reason ?? 'The peer rejected the binding notification.')
          return response
        },
        close: () => {},
      }
    }).finally(() => { if (runtime.peerConnections.get(key) === work) runtime.peerConnections.delete(key) })
    runtime.peerConnections.set(key, work)
    this.track(runtime, work.then(() => undefined))
    return work
  }

  private publicPeer(runtime: Runtime, record: DeviceRecord): PublicPeer | undefined {
    if (record.payload.action !== 'publish' || record.payload.deviceId === runtime.local.clientId || runtime.enrollment.pins[record.payload.deviceId]?.blocked) return undefined
    if (runtime.baseline && !baselineGrant(runtime.baseline, runtime.local.clientId, record.payload.deviceId)
      && !baselineGrant(runtime.baseline, record.payload.deviceId, runtime.local.clientId)) return undefined
    const { identity } = record.payload
    const route = record.payload.routes[0]
    if (!identity.username || !route?.controlPort) return undefined
    return { deviceId: record.payload.deviceId, username: identity.username, machineName: identity.machineName, clientPublicKey: identity.clientPublicKey, hostPublicKey: identity.hostPublicKey, identityRevision: record.operationId, route: { tunnelId: route.tunnelId, sshPort: route.sshPort, controlPort: route.controlPort } }
  }
  private async issue(runtime: Runtime, peer: PublicPeer): Promise<void> {
    if (runtime.baseline && !baselineGrant(runtime.baseline, runtime.local.clientId, peer.deviceId)) return
    const generation = runtime.generation
    const enabled = () => this.networkAllowed(runtime, generation) && !runtime.enrollment.pins[peer.deviceId]?.blocked
    if (!enabled()) throw new Error('Peer admission is disabled.')
    const snapshot = await this.refresh(runtime)
    const entity = snapshot.resolution.entities[`invitation:${runtime.local.clientId}:${peer.deviceId}`]
    // A tombstone is an explicit decision, never a request for automatic reenrollment.
    if (entity && ['deleted', 'needs-resolution'].includes(entity.state)) return
    if (entity?.state === 'blocked' && snapshot.resolution.diagnostics.some((issue) =>
      issue.entityKey === entity.key && issue.code !== 'stale-identity')) return
    const prior = entity?.value
    const valid = prior?.kind === 'invitation' && prior.payload.action === 'grant'
      && prior.payload.issuerIdentityRef === runtime.ownRevision && prior.payload.recipientIdentityRef === peer.identityRevision
    const issuedAt = Date.now()
    const grant = valid ? prior : await runtime.store.append('invitation', {
      action: 'grant', issuerId: runtime.local.clientId, recipientId: peer.deviceId, grantId: randomUUID(),
      issuerIdentityRef: runtime.ownRevision, recipientIdentityRef: peer.identityRevision,
      capability: 'ah-link', issuedAt: new Date(issuedAt).toISOString(), lifetime: 'until-revoked',
      routeRef: { identityRef: runtime.ownRevision, routeIndex: 0 },
    })
    if (!valid) await this.refresh(runtime)
    if (runtime.generation !== generation || !enabled()) return
    if (grant.kind !== 'invitation' || grant.payload.action !== 'grant' || !runtime.metadata.controlPort) throw new Error('The reciprocal metadata grant is not ready.')
    const current = () => this.currentGrant(runtime, grant.operationId, peer.deviceId)
    runtime.control.allow({ id: grant.payload.grantId }, peer.deviceId, peer.clientPublicKey, current)
    this.options.tunnels.authorizeTrust(grant.payload.grantId, peer.clientPublicKey, runtime.metadata.controlPort, current)
    runtime.grants.set(grant.payload.grantId, peer.deviceId)
  }

  private currentGrant(runtime: Runtime, operationId: string, peerId: string): boolean {
    return this.networkAllowed(runtime) && !runtime.enrollment.pins[peerId]?.blocked
      && Object.values(runtime.snapshot?.resolution.invitations ?? {}).some((record) => record.operationId === operationId
        && record.payload.action === 'grant')
  }

  private linkInvitation(runtime: Runtime, senderId: string, signal: AbortSignal): Promise<unknown> {
    const generation = runtime.generation
    const work = Promise.resolve().then(() => this.createLinkInvitation(runtime, senderId, signal, generation))
    runtime.grantWork.add(work)
    void work.then(() => { runtime.grantWork.delete(work) }, () => { runtime.grantWork.delete(work) })
    return work
  }

  private async createLinkInvitation(runtime: Runtime, senderId: string, signal: AbortSignal, generation: number) {
    const permitted = () => this.networkAllowed(runtime, generation) && !runtime.enrollment.pins[senderId]?.blocked
    const check = () => {
      if (signal.aborted || !permitted()) throw new PeerControlError('aborted')
    }
    check()
    await runtime.revokingPairs.get(senderId)
    check()
    if (!runtime.enrollment.enabled || runtime.enrollment.pins[senderId]?.blocked) throw new Error('The peer is no longer enrolled.')
    const snapshot = await this.refresh(runtime)
    const grantPolicy = runtime.baseline ? baselineGrant(runtime.baseline, runtime.local.clientId, senderId) : undefined
    if (runtime.baseline && !grantPolicy) throw new RemoteConfigError('migration-policy', 'The peer has no approved workspace grant.')
    const canSend = grantPolicy?.canSend ?? true
    check()
    const identity = snapshot.resolution.devices[senderId]
    const peer = identity ? this.publicPeer(runtime, identity) : undefined
    if (!peer) throw new Error('The sender identity is not ready for linking.')
    if (!Object.values(snapshot.resolution.invitations).some((record) => record.payload.action === 'grant'
      && record.payload.issuerId === runtime.local.clientId && record.payload.recipientId === senderId)) throw new Error('The sender no longer has device trust.')
    const pair = await this.options.host.pair({ clientId: senderId, username: peer.username, machineName: peer.machineName }, peer.clientPublicKey, true)
    check()
    const existing = pair.workspaces.find((policy) => policy.root === runtime.root)
    let managed = runtime.grantedPairs.has(senderId)
    try {
      if (!existing || existing.canSend !== canSend || runtime.grantedPairs.get(senderId) !== pair.id) {
        managed = true
        runtime.grantedPairs.set(senderId, pair.id)
        runtime.metadata.managedPairs[senderId] = pair.id
        await this.options.host.setWorkspace(pair.id, runtime.root, canSend)
        check()
        await writeJsonAtomic(join(runtime.directory, 'runtime.json'), runtime.metadata)
      }
      check()
      const port = await this.options.host.start()
      check()
      const route = this.options.tunnels.authorize(pair, peer.clientPublicKey, port)
      const ownerId = await this.options.host.ownerId()
      check()
      return deviceInvitationSchema.parse({
        schemaVersion: 2, provider: 'vscode-copilot-device', id: pair.id, ownerId,
        ownerClientId: runtime.local.clientId, machineName: runtime.local.machineName,
        participant: pair.participant, expiresAt: pair.expiresAt, token: pair.token, port, devTunnel: route,
      })
    } finally {
      if (!permitted() && managed) {
        await this.options.host.setWorkspace(pair.id, runtime.root, null)
      }
    }
  }

  private async notify(runtime: Runtime, records: RemoteRecord[]): Promise<void> {
    if (!records.some((record) => record.kind === 'binding') || !this.networkAllowed(runtime)) return
    const snapshot = await this.refresh(runtime)
    for (const record of records) {
      if (record.kind !== 'binding') continue
      const dependencies = recordClosure(record, snapshot.records)
      const recipients = new Set<string>(runtime.peers.status().map((peer) => peer.deviceId))
      if (record.payload.action === 'set') for (const target of bindingTargets(record.payload)) recipients.add(target.owner.clientId)
      for (const prior of dependencies) if (prior.kind === 'binding' && prior.payload.action === 'set') {
        for (const target of bindingTargets(prior.payload)) recipients.add(target.owner.clientId)
      }
      await runtime.peers.notify(record.operationId, { operation: record, dependencies }, [...recipients])
    }
  }

  async revokeDevice(root: string, deviceId: string): Promise<void> {
    const runtime = await this.ensure(root, false)
    const validId = z.uuid().parse(deviceId)
    if (!runtime?.enrollment.enabled || validId === runtime.local.clientId) throw new Error('Select another enrolled device to revoke.')
    let pin = runtime.enrollment.pins[validId]
    if (!pin && this.mesh) {
      const meshPeer = this.mesh.getPinnedPeers().find((p) => p.deviceId === validId)
      if (meshPeer) {
        await this.enrollments.admit(root, validId, meshPeer.clientPublicKey, meshPeer.hostPublicKey, true).catch(() => undefined)
        runtime.enrollment = (await this.enrollments.get(root))!
        pin = runtime.enrollment.pins[validId]
      }
    }
    if (!pin) throw new Error('This device is not enrolled.')
    await this.mesh?.revokePeer(validId, [...this.runtimes.keys()])
    const snapshot = runtime.snapshot
    pin.blocked = true
    logAgentHostDiagnostic('device.disconnect', { ownerId: deviceId, status: 'closed', step: 'authorization', reason: 'access-changed' })
    this.connectionsChanged(runtime.root)
    pin.acceptedOperations = snapshot?.records.filter((record) => record.actor.deviceId === deviceId).map((record) => record.operationId) ?? []
    for (const [grantId, peerId] of runtime.grants) if (peerId === deviceId) {
      runtime.control.revoke(grantId); this.options.tunnels.revoke(grantId); runtime.grants.delete(grantId)
    }
    const pairId = runtime.grantedPairs.get(deviceId)
    if (pairId) this.options.tunnels.revoke(pairId)
    const denial = await Promise.allSettled([
      this.enrollments.revoke(root, deviceId, pin.acceptedOperations),
      runtime.peers.drop(deviceId),
      Promise.allSettled([...runtime.grantWork]),
    ])
    if (pairId) {
      await this.options.host.setWorkspace(pairId, runtime.root, null)
      runtime.grantedPairs.delete(deviceId)
      delete runtime.metadata.managedPairs[deviceId]
      await writeJsonAtomic(join(runtime.directory, 'runtime.json'), runtime.metadata)
    }
    const failed = denial.find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
    if (!snapshot) return
    for (const grant of Object.values(snapshot.resolution.invitations)) {
      if (grant.payload.action !== 'grant' || grant.payload.issuerId !== runtime.local.clientId || grant.payload.recipientId !== deviceId) continue
      const { issuerId, recipientId, grantId, issuerIdentityRef, recipientIdentityRef } = grant.payload
      await runtime.store.append('invitation', { action: 'revoke', issuerId, recipientId, grantId, issuerIdentityRef, recipientIdentityRef, revokes: grant.operationId })
      runtime.control.revoke(grantId); this.options.tunnels.revoke(grantId); runtime.grants.delete(grantId)
    }
    await this.refresh(runtime)
  }

  async revokeEverywhere(deviceId: string): Promise<void> {
    z.uuid().parse(deviceId)
    await this.mesh?.revokePeer(deviceId, [...this.runtimes.keys()])
    for (const row of await this.enrollments.list()) {
      if (!row.pins[deviceId]) continue
      const runtime = this.runtimes.get(row.root)
      if (runtime) { runtime.enrollment.pins[deviceId].blocked = true; this.connectionsChanged(runtime.root) }
      await this.enrollments.revoke(row.root, deviceId, runtime?.snapshot?.records.filter((record) => record.actor.deviceId === deviceId).map((record) => record.operationId) ?? [])
      if (runtime?.enrollment.enabled) {
        try { await this.revokeDevice(row.root, deviceId) } catch (error) { this.error(runtime, error) }
      }
    }
  }

  private disconnect(runtime: Runtime): Promise<void> {
    if (runtime.disconnecting) return runtime.disconnecting
    runtime.generation++
    runtime.connectionAbort.abort()
    this.connectionsChanged(runtime.root)
    for (const id of runtime.grants.keys()) { runtime.control.revoke(id); this.options.tunnels.revoke(id) }
    runtime.grants.clear()
    for (const pair of runtime.grantedPairs.values()) this.options.tunnels.revoke(pair)
    const work = (async () => {
      await Promise.all([runtime.peers.pause(), ...[...runtime.recoveredOwners].map((id) => this.options.devices.disconnectOwner(runtime.root, id))])
      runtime.recoveredOwners.clear()
      await Promise.allSettled([...runtime.grantWork])
      for (const pair of runtime.grantedPairs.values()) {
        if ((await this.options.host.list()).some((entry) => entry.id === pair)) await this.options.host.setWorkspace(pair, runtime.root, null)
      }
    })().finally(() => { runtime.disconnecting = undefined })
    runtime.disconnecting = work
    return work
  }
  async close(): Promise<void> {
    this.closed = true
    this.lifetime.abort(new Error('Workspace synchronization is closed.'))
    await Promise.allSettled([...this.starting.values()])
    await Promise.allSettled([...this.runtimes.values()].map(async (runtime) => {
      runtime.closed = true
      clearTimeout(runtime.refreshTimer)
      for (const watcher of runtime.recordWatchers) watcher.close()
      runtime.connectionAbort.abort()
      try {
        await Promise.allSettled([...runtime.recoveredOwners].map((id) => this.options.devices.disconnectOwner(runtime.root, id)))
        runtime.recoveredOwners.clear()
        await runtime.scheduler.stop().catch(() => undefined)
        await runtime.peers.close().catch(() => undefined)
        await runtime.control.close().catch(() => undefined)
        await Promise.allSettled([...runtime.network])
        await runtime.settings.close().catch(() => undefined)
        await runtime.refreshWork?.catch(() => undefined)
        await runtime.store.close().catch(() => undefined)
        await runtime.replica?.close().catch(() => undefined)
      } finally {
        runtime.disposeBackend()
      }
    }))
    this.runtimes.clear()
    await this.mesh?.close().catch(() => undefined)
    for (const dispose of this.blockedBackends.values()) dispose()
    this.blockedBackends.clear()
  }
}
