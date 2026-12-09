import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import type { Turn, TurnState } from '@microsoft/agent-host-protocol'
import { agentHostKey } from '../shared/agentHost'
import type { AgentHostTarget } from '../shared/agentHost'
import type { ChatImageAttachment } from '../shared/chatAttachments'
import {
  createGroupSessionRequestSchema,
  DEFAULT_GROUP_SESSION_TITLE,
  deriveParticipantHandle,
  extractGroupMentions,
  formatGroupSingleTrackEnvelope,
  GROUP_SESSION_LIMITS,
  groupParticipantKey,
  groupSessionIdSchema,
  groupSessionMessageSchema,
  groupSessionRecordSchema,
  groupToolListRequestSchema,
  groupToolPostRequestSchema,
  groupToolReadRequestSchema,
  isSilentGroupAck,
  normalizeGroupAgentReply,
  renameGroupSessionRequestSchema,
  resumeGroupDeliveryRequestSchema,
  sendGroupMessageRequestSchema,
  updateGroupParticipantsRequestSchema,
} from '../shared/groupSessions'
import type {
  CreateGroupSessionRequest,
  GroupDeliveryState,
  GroupMessageDelivery,
  GroupParticipantInput,
  GroupSessionId,
  GroupSessionMessage,
  GroupSessionParticipant,
  GroupSessionRecord,
  GroupSessionToolApi,
  RenameGroupSessionRequest,
  ResumeGroupDeliveryRequest,
  SendGroupMessageRequest,
  UpdateGroupParticipantsRequest,
} from '../shared/groupSessions'
import { taskSessionLinks } from '../shared/sessionBindings'
import type { SessionLinksSnapshot } from '../shared/sessionBindings'
import { CollaborationError, collaborationTaskIdSchema, formatCollaborationTargetRef } from '../shared/sessionCollaboration'
import type { AgentHostConnection } from './agentHostConnection'
import type { AgentHostManager } from './agentHostManager'
import { canonicalPolicyRoot } from './linkedSessionPolicy'
import { syncedGroupParticipantSchema } from './remoteConfig/groupSessionRecords'
import type { ResolvedGroupSessionConfigs, SyncedGroupSessionConfig } from './remoteConfig/groupSessionRecords'
import { readRepositorySessionLinksForAuthorization } from './repositorySessionLinks'
import type { SessionCollaborationService } from './sessionCollaborationService'
import { readJsonBounded, writeTextAtomic } from './shared/storage'
import { readTaskWorkspaceMetadata } from './workspaceReader'
import type { WorkspaceTaskMetadata } from './workspaceReader'
import {
  deterministicGroupUuid,
  extractGroupTurnMarkdownReply,
  reconcileGroupHistorySnapshot,
} from './groupSessionHistorySync'
import type { MemberChatHistorySnapshot } from './groupSessionHistorySync'

const syncedConfigSchema = z.object({
  groupId: groupSessionIdSchema,
  taskId: collaborationTaskIdSchema,
  title: z.string().min(1).max(GROUP_SESSION_LIMITS.maxTitleLength),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  participants: z.array(syncedGroupParticipantSchema).min(1).max(GROUP_SESSION_LIMITS.maxParticipants),
}).strict()

const pendingGroupConfigMutationSchema = z.discriminatedUnion('action', [
  z.object({
    mutationId: z.uuid(),
    queuedAt: z.iso.datetime(),
    action: z.literal('set'),
    config: syncedConfigSchema,
  }).strict(),
  z.object({
    mutationId: z.uuid(),
    queuedAt: z.iso.datetime(),
    action: z.literal('delete'),
    groupId: groupSessionIdSchema,
  }).strict(),
])

export type PendingGroupConfigMutation = z.infer<typeof pendingGroupConfigMutationSchema>

const MAX_PENDING_CONFIG_MUTATIONS = 512

const workspaceGroupDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  groups: z.array(groupSessionRecordSchema).max(GROUP_SESSION_LIMITS.maxGroupsPerWorkspace),
  pendingConfigMutations: z.array(pendingGroupConfigMutationSchema).max(4096).optional(),
}).strict()

function toSyncedGroupConfig(group: GroupSessionRecord): SyncedGroupSessionConfig {
  return {
    groupId: group.id,
    taskId: group.taskId,
    title: group.title,
    createdAt: group.createdAt,
    updatedAt: group.configUpdatedAt ?? group.createdAt,
    participants: group.participants.map((member) => ({
      handle: member.handle,
      taskId: member.taskId,
      target: structuredClone(member.target),
      labelSnapshot: member.labelSnapshot,
    })),
  }
}

function sameGroupConfig(local: GroupSessionRecord, synced: SyncedGroupSessionConfig): boolean {
  if (local.taskId !== synced.taskId || local.title !== synced.title) return false
  if (local.participants.length !== synced.participants.length) return false
  for (let i = 0; i < local.participants.length; i++) {
    const a = local.participants[i]
    const b = synced.participants[i]
    if (a.handle !== b.handle || a.taskId !== b.taskId || a.labelSnapshot !== b.labelSnapshot) return false
    if (agentHostKey(a.target) !== agentHostKey(b.target)) return false
  }
  return true
}

const deterministicUuid = deterministicGroupUuid
const extractMarkdownReply = extractGroupTurnMarkdownReply

function isActiveDeliveryState(state: GroupDeliveryState): boolean {
  return state === 'queued' || state === 'dispatching' || state === 'delivered'
}

interface WorkspaceGroupState {
  canonicalRoot: string
  filePath: string
  groups: GroupSessionRecord[]
  pendingConfigMutations: PendingGroupConfigMutation[]
  writing: Promise<void>
  mutating: Promise<void>
}

interface ActiveTargetWatcher {
  canonicalRoot: string
  target: AgentHostTarget
  connection: AgentHostConnection
  release: () => void
  unlisten: () => void
  reconciling: boolean
  dirty: boolean
}

export interface GroupSessionServiceDependencies {
  directory: string
  collaboration: Pick<SessionCollaborationService, 'forWorkspace'>
  agentHosts: Pick<AgentHostManager, 'authorize' | 'connection'>
  identity: () => Promise<{ clientId: string; machineName: string; username?: string; displayName?: string }>
  peerMessages?: (root: string, groupId: GroupSessionId) => Promise<GroupSessionMessage[][]>
  readLinks?: (root: string) => Promise<SessionLinksSnapshot>
  readWorkspace?: (root: string) => Promise<{ tasks: readonly WorkspaceTaskMetadata[] }>
  onChange?: (canonicalRoot: string) => void
  now?: () => number
}

export class GroupSessionService {
  private readonly storageDir: string
  private readonly readLinks: (root: string) => Promise<SessionLinksSnapshot>
  private readonly readWorkspace: (root: string) => Promise<{ tasks: readonly WorkspaceTaskMetadata[] }>
  private readonly now: () => number
  private readonly workspaces = new Map<string, Promise<WorkspaceGroupState>>()
  private readonly targetWatchers = new Map<string, ActiveTargetWatcher>()
  private readonly historySyncs = new Map<string, Promise<GroupSessionRecord | null>>()
  private readonly closeAbort = new AbortController()
  private readonly pollTimer: ReturnType<typeof setInterval>
  private configSyncNotifier?: (canonicalRoot: string) => void
  private activeCount = 0
  private closed = false

  constructor(private readonly deps: GroupSessionServiceDependencies) {
    this.storageDir = join(deps.directory, 'group-sessions')
    this.readLinks = deps.readLinks ?? readRepositorySessionLinksForAuthorization
    this.readWorkspace = deps.readWorkspace ?? readTaskWorkspaceMetadata
    this.now = deps.now ?? Date.now
    this.pollTimer = setInterval(() => {
      void this.reconcileAllWatchers().catch(() => {})
    }, 3_000)
    this.pollTimer.unref()
  }

  setConfigSyncNotifier(notifier: (canonicalRoot: string) => void): void {
    this.configSyncNotifier = notifier
  }

  private triggerAsyncConfigSync(canonicalRoot: string): void {
    if (this.closed || !this.configSyncNotifier) return
    queueMicrotask(() => {
      if (this.closed) return
      try {
        this.configSyncNotifier?.(canonicalRoot)
      } catch {
        // Background git sync notification must never block or fail local UI operations.
      }
    })
  }

  private enqueueConfigMutation(state: WorkspaceGroupState, mutation: PendingGroupConfigMutation): void {
    const targetId = mutation.action === 'delete' ? mutation.groupId : mutation.config.groupId
    state.pendingConfigMutations = state.pendingConfigMutations.filter((item) => {
      const id = item.action === 'delete' ? item.groupId : item.config.groupId
      return id !== targetId
    })
    state.pendingConfigMutations.push(mutation)
    if (state.pendingConfigMutations.length > 512) {
      state.pendingConfigMutations.splice(0, state.pendingConfigMutations.length - 512)
    }
  }

  get hasActiveWork(): boolean {
    return this.activeCount > 0
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString()
  }

  private async canonicalRoot(root: string): Promise<string> {
    if (this.closed) throw new CollaborationError('UNAVAILABLE', 'Group session service is closed.')
    try {
      return await canonicalPolicyRoot(root)
    } catch {
      throw new CollaborationError('ACCESS_DENIED', 'The task workspace is unavailable.')
    }
  }

  private workspaceFile(canonicalRoot: string): string {
    const hash = createHash('sha256').update(canonicalRoot).digest('hex')
    return join(this.storageDir, `${hash}.json`)
  }

  private async loadState(canonicalRoot: string): Promise<WorkspaceGroupState> {
    let pending = this.workspaces.get(canonicalRoot)
    if (!pending) {
      pending = (async () => {
        const filePath = this.workspaceFile(canonicalRoot)
        let groups: GroupSessionRecord[] = []
        let pendingConfigMutations: PendingGroupConfigMutation[] = []
        let recovered = false
        try {
          const raw = await readJsonBounded(filePath, GROUP_SESSION_LIMITS.maxStorageBytes)
          const parsed = workspaceGroupDocumentSchema.parse(raw)
          const rawMutations = parsed.pendingConfigMutations ? structuredClone(parsed.pendingConfigMutations) : []
          if (rawMutations.length > MAX_PENDING_CONFIG_MUTATIONS) {
            const byGroup = new Map<string, PendingGroupConfigMutation>()
            for (const item of rawMutations) {
              const id = item.action === 'delete' ? item.groupId : item.config.groupId
              byGroup.delete(id)
              byGroup.set(id, item)
            }
            const deduped = [...byGroup.values()]
            if (deduped.length <= MAX_PENDING_CONFIG_MUTATIONS) {
              pendingConfigMutations = deduped
            } else {
              const deletes = deduped.filter((item) => item.action === 'delete')
              const sets = deduped.filter((item) => item.action === 'set')
              const keptDeletes = deletes.slice(-MAX_PENDING_CONFIG_MUTATIONS)
              const remainingSlots = Math.max(0, MAX_PENDING_CONFIG_MUTATIONS - keptDeletes.length)
              pendingConfigMutations = [...keptDeletes, ...sets.slice(-remainingSlots)]
            }
            recovered = true
          } else {
            pendingConfigMutations = rawMutations
          }
          const timestamp = this.isoNow()
          groups = parsed.groups.map((group) => {
            const hydratedGroup: GroupSessionRecord = {
              ...group,
              messages: group.messages.map((msg) => ({
                ...msg,
                deliveries: msg.deliveries.map((delivery) => {
                  if (delivery.state === 'queued') {
                    recovered = true
                    return {
                      ...delivery,
                      state: 'blocked' as const,
                      updatedAt: timestamp,
                      reason: 'Paused on application restart; click Retry to deliver.',
                    }
                  }
                  if (delivery.state === 'dispatching') {
                    recovered = true
                    return {
                      ...delivery,
                      state: 'uncertain' as const,
                      updatedAt: timestamp,
                      reason: 'Application stopped before delivery confirmation; inspect the member session before retrying.',
                    }
                  }
                  return delivery
                }),
              })),
            }
            if (hydratedGroup.messages.length > 1) {
              const healed = reconcileGroupHistorySnapshot(hydratedGroup, [], [], timestamp)
              if (healed.changed) {
                recovered = true
              }
            }
            return hydratedGroup
          })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw new CollaborationError('UNAVAILABLE', 'Group session records could not be read.')
          }
        }
        const state: WorkspaceGroupState = {
          canonicalRoot,
          filePath,
          groups,
          pendingConfigMutations,
          writing: Promise.resolve(),
          mutating: Promise.resolve(),
        }
        if (recovered) {
          await this.persistState(state)
        }
        for (const group of groups) {
          for (const msg of group.messages) {
            for (const delivery of msg.deliveries) {
              if (delivery.state === 'delivered') {
                void this.ensureWatcher(canonicalRoot, delivery.target).catch(() => {})
              }
            }
          }
        }
        return state
      })().catch((error: unknown) => {
        this.workspaces.delete(canonicalRoot)
        throw error
      })
      this.workspaces.set(canonicalRoot, pending)
    }
    return pending
  }

  private async persistState(state: WorkspaceGroupState): Promise<void> {
    const snapshot = structuredClone(state.groups)
    const pendingSnapshot = state.pendingConfigMutations.length
      ? structuredClone(state.pendingConfigMutations)
      : undefined
    const buildDocument = (groupsPayload: GroupSessionRecord[]) => ({
      schemaVersion: 1 as const,
      groups: groupsPayload,
      ...(pendingSnapshot ? { pendingConfigMutations: pendingSnapshot } : {}),
    })
    const encoded = `${JSON.stringify(buildDocument(snapshot), null, 2)}\n`
    if (Buffer.byteLength(encoded, 'utf8') > GROUP_SESSION_LIMITS.maxStorageBytes) {
      // Strip embedded image payloads from older messages first before pruning recent text messages.
      for (const group of snapshot) {
        for (let i = 0; i < Math.max(0, group.messages.length - 6); i++) {
          const msg = group.messages[i]
          if (msg.images?.length) {
            if (!msg.text.trim()) {
              msg.text = `[Attached ${msg.images.length} image${msg.images.length === 1 ? '' : 's'}: ${msg.images.map((img) => img.name).join(', ')}]`
            }
            delete msg.images
          }
        }
      }
      let trimmed = `${JSON.stringify(buildDocument(snapshot), null, 2)}\n`
      if (Buffer.byteLength(trimmed, 'utf8') > GROUP_SESSION_LIMITS.maxStorageBytes) {
        // Prune oldest messages from largest groups if needed to stay within bounded storage.
        for (const group of snapshot) {
          if (group.messages.length > 50) {
            group.messages = group.messages.slice(-Math.max(50, Math.floor(group.messages.length * 0.7)))
          }
        }
        trimmed = `${JSON.stringify(buildDocument(snapshot), null, 2)}\n`
      }
      if (Buffer.byteLength(trimmed, 'utf8') > GROUP_SESSION_LIMITS.maxStorageBytes) {
        throw new CollaborationError('BUSY', 'Group session storage limit reached for this workspace.')
      }
      state.groups = snapshot
      const writeOp = state.writing.then(() => writeTextAtomic(state.filePath, trimmed))
      state.writing = writeOp.catch(() => {})
      await writeOp
      return
    }
    const writeOp = state.writing.then(() => writeTextAtomic(state.filePath, encoded))
    state.writing = writeOp.catch(() => {})
    await writeOp
  }

  private async runWorkspaceMutation<T>(canonicalRoot: string, fn: (state: WorkspaceGroupState) => Promise<T>): Promise<T> {
    const state = await this.loadState(canonicalRoot)
    const previous = state.mutating
    let release!: () => void
    state.mutating = new Promise<void>((resolve) => { release = resolve })
    this.activeCount++
    try {
      await previous
      const backupGroups = structuredClone(state.groups)
      const backupPending = structuredClone(state.pendingConfigMutations)
      try {
        return await fn(state)
      } catch (error) {
        state.groups = backupGroups
        state.pendingConfigMutations = backupPending
        throw error
      }
    } finally {
      this.activeCount--
      release()
    }
  }

  private notifyChanged(canonicalRoot: string): void {
    this.deps.onChange?.(canonicalRoot)
  }

  private async verifyTaskAndParticipants(
    canonicalRoot: string,
    taskId: string,
    inputs: readonly GroupParticipantInput[],
    existingParticipants: readonly GroupSessionParticipant[] = [],
    initialLastSeq = 0,
  ): Promise<GroupSessionParticipant[]> {
    const [workspace, linksSnapshot] = await Promise.all([
      this.readWorkspace(canonicalRoot),
      this.readLinks(canonicalRoot),
    ])
    const validTasks = new Set(workspace.tasks.map((item) => item.id))
    if (!validTasks.has(taskId)) {
      throw new CollaborationError('NOT_FOUND', `Task ${taskId} does not exist in this workspace.`)
    }

    const existingByKey = new Map(existingParticipants.map((item) => [groupParticipantKey(item.target), item]))
    const seenTargets = new Set<string>()
    const takenHandles = new Set<string>()
    const normalized: GroupSessionParticipant[] = []

    for (let index = 0; index < inputs.length; index++) {
      const item = inputs[index]
      if (!validTasks.has(item.taskId)) {
        throw new CollaborationError('NOT_FOUND', `Participant task ${item.taskId} does not exist in this workspace.`)
      }
      const targetKey = groupParticipantKey(item.target)
      if (seenTargets.has(targetKey)) continue
      const taskLinks = taskSessionLinks(linksSnapshot.document.bindings, item.taskId)
      const matchedLink = taskLinks.find((link) => agentHostKey(link) === agentHostKey(item.target))
      if (!matchedLink) {
        throw new CollaborationError('NOT_FOUND', `Selected session is not linked to ${item.taskId}.`)
      }
      seenTargets.add(targetKey)

      const prior = existingByKey.get(targetKey)
      const labelSnapshot = item.label?.trim() || prior?.labelSnapshot || matchedLink.sessionId
      let handle: string
      if (item.handle) {
        const clean = item.handle.trim().toLowerCase()
        if (takenHandles.has(clean)) {
          throw new CollaborationError('CONFLICT', `Duplicate participant @handle "@${clean}".`)
        }
        handle = clean
      } else if (prior && !takenHandles.has(prior.handle)) {
        handle = prior.handle
      } else {
        handle = deriveParticipantHandle(labelSnapshot, takenHandles, index + 1)
      }
      takenHandles.add(handle)

      normalized.push({
        handle,
        taskId: item.taskId,
        target: {
          sessionId: matchedLink.sessionId,
          chatId: matchedLink.chatId,
          owner: matchedLink.owner,
        },
        labelSnapshot,
        lastDeliveredSeq: prior ? prior.lastDeliveredSeq : initialLastSeq,
      })
    }

    if (normalized.length === 0) {
      throw new CollaborationError('INVALID_REQUEST', 'Select at least one linked session to create a group session.')
    }
    return normalized
  }

  async list(root: string, taskId?: string): Promise<GroupSessionRecord[]> {
    const canonical = await this.canonicalRoot(root)
    const state = await this.loadState(canonical)
    const filtered = taskId ? state.groups.filter((item) => item.taskId === taskId) : state.groups
    return structuredClone(filtered).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  }

  async get(root: string, groupId: GroupSessionId): Promise<GroupSessionRecord | null> {
    const validId = groupSessionIdSchema.parse(groupId)
    const canonical = await this.canonicalRoot(root)
    const state = await this.loadState(canonical)
    const found = state.groups.find((item) => item.id === validId)
    return found ? structuredClone(found) : null
  }

  async readMessagesForPeer(root: string, groupId: GroupSessionId): Promise<GroupSessionMessage[] | undefined> {
    const validId = groupSessionIdSchema.parse(groupId)
    const canonical = await this.canonicalRoot(root)
    const state = await this.loadState(canonical)
    const found = state.groups.find((item) => item.id === validId)
    return found ? structuredClone(found.messages) : undefined
  }

  async syncHistory(root: string, groupId: GroupSessionId): Promise<GroupSessionRecord | null> {
    const validId = groupSessionIdSchema.parse(groupId)
    const canonical = await this.canonicalRoot(root)
    const syncKey = `${canonical}::${validId}`
    const existingSync = this.historySyncs.get(syncKey)
    if (existingSync) return existingSync

    const operation = (async (): Promise<GroupSessionRecord | null> => {
      const initial = await this.get(canonical, validId)
      if (!initial || this.closed) return initial

      const [peerBatches, memberSnapshots] = await Promise.all([
        this.deps.peerMessages
          ? this.deps.peerMessages(canonical, validId).catch(() => [] as GroupSessionMessage[][])
          : Promise.resolve([] as GroupSessionMessage[][]),
        Promise.all(initial.participants.map(async (participant): Promise<MemberChatHistorySnapshot | null> => {
          let release: (() => void) | undefined
          let timer: ReturnType<typeof setTimeout> | undefined
          let onCloseAbort: (() => void) | undefined
          try {
            const connection = await this.deps.agentHosts.connection(canonical, participant.target)
            if (this.closed) return null
            release = connection.retain()
            await Promise.race([
              connection.open(),
              new Promise<never>((_, reject) => {
                onCloseAbort = () => reject(new Error('Group session service closed.'))
                if (this.closeAbort.signal.aborted) {
                  onCloseAbort()
                  return
                }
                this.closeAbort.signal.addEventListener('abort', onCloseAbort, { once: true })
                timer = setTimeout(() => reject(new Error('Member history open timed out.')), 6_000)
                timer.unref?.()
              }),
            ])
            const chat = connection.view.chat
            if (!chat) return null
            return {
              participant: structuredClone(participant),
              turns: structuredClone(chat.turns),
              ...(chat.activeTurn ? { activeTurn: structuredClone(chat.activeTurn) } : {}),
            }
          } catch {
            return null
          } finally {
            if (timer) clearTimeout(timer)
            if (onCloseAbort) this.closeAbort.signal.removeEventListener('abort', onCloseAbort)
            release?.()
          }
        })),
      ])

      if (this.closed) return null
      const validSnapshots = memberSnapshots.filter((item): item is MemberChatHistorySnapshot => item !== null)
      if (peerBatches.length === 0 && validSnapshots.length === 0) {
        return this.get(canonical, validId)
      }

      const outcome = await this.runWorkspaceMutation(canonical, async (state) => {
        const group = state.groups.find((item) => item.id === validId)
        if (!group) return null
        const reconciled = reconcileGroupHistorySnapshot(group, peerBatches, validSnapshots, this.isoNow())
        if (reconciled.changed) {
          await this.persistState(state)
          this.notifyChanged(canonical)
        }
        return {
          snapshot: structuredClone(group),
          activeTargets: reconciled.activeTargets,
        }
      })

      if (!outcome) return null
      for (const target of outcome.activeTargets) {
        void this.ensureWatcher(canonical, target).catch(() => {})
      }
      return outcome.snapshot
    })().finally(() => {
      this.historySyncs.delete(syncKey)
    })

    this.historySyncs.set(syncKey, operation)
    return operation
  }

  async create(root: string, rawRequest: CreateGroupSessionRequest): Promise<GroupSessionRecord> {
    const request = createGroupSessionRequestSchema.parse(rawRequest)
    const canonical = await this.canonicalRoot(root)
    return this.runWorkspaceMutation(canonical, async (state) => {
      if (state.groups.length >= GROUP_SESSION_LIMITS.maxGroupsPerWorkspace) {
        throw new CollaborationError('BUSY', 'Maximum number of group sessions reached for this workspace.')
      }
      const participants = await this.verifyTaskAndParticipants(canonical, request.taskId, request.participants)
      const now = this.isoNow()
      const defaultTitle = request.title?.trim()
        || (participants.length <= 3
          ? participants.map((p) => `@${p.handle}`).join(' + ')
          : DEFAULT_GROUP_SESSION_TITLE)
      const created: GroupSessionRecord = groupSessionRecordSchema.parse({
        id: `room:${randomUUID()}`,
        taskId: request.taskId,
        title: defaultTitle.slice(0, GROUP_SESSION_LIMITS.maxTitleLength),
        createdAt: now,
        updatedAt: now,
        configUpdatedAt: now,
        nextSeq: 1,
        participants,
        messages: [],
      })
      state.groups.push(created)
      this.enqueueConfigMutation(state, {
        mutationId: randomUUID(),
        queuedAt: now,
        action: 'set',
        config: toSyncedGroupConfig(created),
      })
      await this.persistState(state)
      this.notifyChanged(canonical)
      this.triggerAsyncConfigSync(canonical)
      return structuredClone(created)
    })
  }

  async rename(root: string, rawRequest: RenameGroupSessionRequest): Promise<GroupSessionRecord> {
    const request = renameGroupSessionRequestSchema.parse(rawRequest)
    const canonical = await this.canonicalRoot(root)
    return this.runWorkspaceMutation(canonical, async (state) => {
      const group = state.groups.find((item) => item.id === request.groupId)
      if (!group) throw new CollaborationError('NOT_FOUND', 'Group session was not found.')
      const now = this.isoNow()
      group.title = request.title.trim()
      group.updatedAt = now
      group.configUpdatedAt = now
      this.enqueueConfigMutation(state, {
        mutationId: randomUUID(),
        queuedAt: now,
        action: 'set',
        config: toSyncedGroupConfig(group),
      })
      await this.persistState(state)
      this.notifyChanged(canonical)
      this.triggerAsyncConfigSync(canonical)
      return structuredClone(group)
    })
  }

  async updateParticipants(root: string, rawRequest: UpdateGroupParticipantsRequest): Promise<GroupSessionRecord> {
    const request = updateGroupParticipantsRequestSchema.parse(rawRequest)
    const canonical = await this.canonicalRoot(root)
    return this.runWorkspaceMutation(canonical, async (state) => {
      const group = state.groups.find((item) => item.id === request.groupId)
      if (!group) throw new CollaborationError('NOT_FOUND', 'Group session was not found.')
      const onboardingBaselineSeq = Math.max(0, group.nextSeq - 1 - 5)
      const participants = await this.verifyTaskAndParticipants(
        canonical,
        group.taskId,
        request.participants,
        group.participants,
        onboardingBaselineSeq,
      )
      const now = this.isoNow()
      group.participants = participants
      group.updatedAt = now
      group.configUpdatedAt = now
      this.enqueueConfigMutation(state, {
        mutationId: randomUUID(),
        queuedAt: now,
        action: 'set',
        config: toSyncedGroupConfig(group),
      })
      await this.persistState(state)
      this.notifyChanged(canonical)
      this.cleanupUnusedWatchers(canonical)
      this.triggerAsyncConfigSync(canonical)
      return structuredClone(group)
    })
  }

  async delete(root: string, groupId: GroupSessionId): Promise<void> {
    const validId = groupSessionIdSchema.parse(groupId)
    const canonical = await this.canonicalRoot(root)
    await this.runWorkspaceMutation(canonical, async (state) => {
      const index = state.groups.findIndex((item) => item.id === validId)
      if (index < 0) return
      state.groups.splice(index, 1)
      this.enqueueConfigMutation(state, {
        mutationId: randomUUID(),
        queuedAt: this.isoNow(),
        action: 'delete',
        groupId: validId,
      })
      await this.persistState(state)
      this.notifyChanged(canonical)
      this.cleanupUnusedWatchers(canonical)
      this.triggerAsyncConfigSync(canonical)
    })
  }

  async collectConfigMutationsForSync(
    root: string,
    knownGroupIds: ReadonlySet<GroupSessionId>,
  ): Promise<PendingGroupConfigMutation[]> {
    const canonical = await this.canonicalRoot(root)
    return this.runWorkspaceMutation(canonical, async (state) => {
      const queuedIds = new Set(
        state.pendingConfigMutations.map((item) => item.action === 'delete' ? item.groupId : item.config.groupId),
      )
      let seeded = false
      const now = this.isoNow()
      for (const group of state.groups) {
        if (state.pendingConfigMutations.length >= MAX_PENDING_CONFIG_MUTATIONS) break
        if (!knownGroupIds.has(group.id) && !queuedIds.has(group.id)) {
          state.pendingConfigMutations.push({
            mutationId: randomUUID(),
            queuedAt: now,
            action: 'set',
            config: toSyncedGroupConfig(group),
          })
          queuedIds.add(group.id)
          seeded = true
        }
      }
      if (seeded) {
        await this.persistState(state)
      }
      return structuredClone(state.pendingConfigMutations)
    })
  }

  async acknowledgeConfigMutations(root: string, mutationIds: readonly string[]): Promise<void> {
    if (mutationIds.length === 0) return
    const acknowledged = new Set(mutationIds)
    const canonical = await this.canonicalRoot(root)
    await this.runWorkspaceMutation(canonical, async (state) => {
      const before = state.pendingConfigMutations.length
      state.pendingConfigMutations = state.pendingConfigMutations.filter((item) => !acknowledged.has(item.mutationId))
      if (state.pendingConfigMutations.length !== before) {
        await this.persistState(state)
      }
    })
  }

  async applySyncedConfigs(root: string, resolved: ResolvedGroupSessionConfigs): Promise<boolean> {
    const canonical = await this.canonicalRoot(root)
    return this.runWorkspaceMutation(canonical, async (state) => {
      let changed = false
      let needsWatcherCleanup = false

      for (const deletedId of resolved.deleted) {
        const beforePendingLen = state.pendingConfigMutations.length
        state.pendingConfigMutations = state.pendingConfigMutations.filter((item) => {
          const id = item.action === 'delete' ? item.groupId : item.config.groupId
          return id !== deletedId
        })
        if (state.pendingConfigMutations.length !== beforePendingLen) {
          changed = true
        }
        const idx = state.groups.findIndex((item) => item.id === deletedId)
        if (idx >= 0) {
          state.groups.splice(idx, 1)
          changed = true
          needsWatcherCleanup = true
        }
      }

      const pendingGroupIds = new Set(
        state.pendingConfigMutations.map((item) => item.action === 'delete' ? item.groupId : item.config.groupId),
      )

      const activeConfigs = Object.values(resolved.active).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      for (const synced of activeConfigs) {
        if (pendingGroupIds.has(synced.groupId)) continue
        const incomingHeads = [...(resolved.heads[synced.groupId] ?? [])].sort()
        const groupRecordIds = new Set(
          resolved.records
            .filter((rec) => rec.payload.groupId === synced.groupId)
            .map((rec) => rec.operationId),
        )
        const existing = state.groups.find((item) => item.id === synced.groupId)
        if (!existing) {
          if (state.groups.length >= GROUP_SESSION_LIMITS.maxGroupsPerWorkspace) continue
          state.groups.push(groupSessionRecordSchema.parse({
            id: synced.groupId,
            taskId: synced.taskId,
            title: synced.title,
            createdAt: synced.createdAt,
            updatedAt: synced.updatedAt,
            configUpdatedAt: synced.updatedAt,
            ...(incomingHeads.length > 0 ? { syncedConfigHeadIds: incomingHeads } : {}),
            nextSeq: 1,
            participants: synced.participants.map((member) => ({
              handle: member.handle,
              taskId: member.taskId,
              target: structuredClone(member.target),
              labelSnapshot: member.labelSnapshot,
              lastDeliveredSeq: 0,
            })),
            messages: [],
          }))
          changed = true
          continue
        }

        if (groupRecordIds.size > 0) {
          if (existing.syncedConfigHeadIds?.length) {
            const missingAppliedHead = existing.syncedConfigHeadIds.some((headId) => !groupRecordIds.has(headId))
            if (missingAppliedHead) {
              continue
            }
          }
        } else {
          const syncedUpdatedMs = Date.parse(synced.updatedAt)
          const existingConfigMs = Date.parse(existing.configUpdatedAt ?? existing.createdAt)
          if (Number.isFinite(syncedUpdatedMs) && Number.isFinite(existingConfigMs) && syncedUpdatedMs < existingConfigMs) {
            continue
          }
        }

        const prevHeads = existing.syncedConfigHeadIds ?? []
        const headsChanged = incomingHeads.length > 0
          && (prevHeads.length !== incomingHeads.length || prevHeads.some((id, idx) => id !== incomingHeads[idx]))

        if (!sameGroupConfig(existing, synced)) {
          const priorByTarget = new Map(existing.participants.map((p) => [groupParticipantKey(p.target), p]))
          const onboardingBaselineSeq = Math.max(0, existing.nextSeq - 1 - 5)
          existing.taskId = synced.taskId
          existing.title = synced.title
          existing.configUpdatedAt = synced.updatedAt
          if (incomingHeads.length > 0) {
            existing.syncedConfigHeadIds = incomingHeads
          }
          if (Date.parse(synced.updatedAt) > Date.parse(existing.updatedAt)) {
            existing.updatedAt = synced.updatedAt
          }
          existing.participants = synced.participants.map((member) => {
            const prior = priorByTarget.get(groupParticipantKey(member.target))
            return {
              handle: member.handle,
              taskId: member.taskId,
              target: structuredClone(member.target),
              labelSnapshot: member.labelSnapshot,
              lastDeliveredSeq: prior ? prior.lastDeliveredSeq : onboardingBaselineSeq,
            }
          })
          changed = true
          needsWatcherCleanup = true
        } else if (headsChanged) {
          existing.syncedConfigHeadIds = incomingHeads
          existing.configUpdatedAt = synced.updatedAt
          changed = true
        }
      }

      if (changed) {
        await this.persistState(state)
        this.notifyChanged(canonical)
        if (needsWatcherCleanup) {
          this.cleanupUnusedWatchers(canonical)
        }
      }
      return changed
    })
  }

  async sendMessage(root: string, rawRequest: SendGroupMessageRequest): Promise<GroupSessionRecord> {
    const request = sendGroupMessageRequestSchema.parse(rawRequest)
    const canonical = await this.canonicalRoot(root)
    const identity = await this.deps.identity()

    const { snapshot, dispatchPlan } = await this.runWorkspaceMutation(canonical, async (state) => {
      const group = state.groups.find((item) => item.id === request.groupId)
      if (!group) throw new CollaborationError('NOT_FOUND', 'Group session was not found.')
      const existing = group.messages.find((msg) => msg.id === request.messageId)
      if (existing) {
        return {
          snapshot: structuredClone(group),
          dispatchPlan: [] as { participant: GroupSessionParticipant; deliveryId: string; envelopeText: string; images?: ChatImageAttachment[] }[],
        }
      }

      const validParticipantHandles = new Set(group.participants.map((p) => p.handle))
      const mentionResolution = extractGroupMentions(request.text, group.participants, { allowImplicitAll: true })
      const hasExplicitTargets = Boolean(request.explicitRecipients?.length) || mentionResolution.explicit
      const targetHandles = request.explicitRecipients?.length
        ? request.explicitRecipients.filter((handle) => validParticipantHandles.has(handle))
        : mentionResolution.handles

      const now = this.isoNow()
      const seq = group.nextSeq++
      const displayName = request.senderDisplayName?.trim() || identity.displayName || identity.username || 'User'

      const deliveries: GroupMessageDelivery[] = targetHandles.map((handle) => {
        const member = group.participants.find((p) => p.handle === handle)!
        return {
          handle: member.handle,
          taskId: member.taskId,
          target: structuredClone(member.target),
          messageId: deterministicUuid(`${group.id}:${request.messageId}:to:${member.handle}`),
          state: 'dispatching',
          updatedAt: now,
        }
      })

      const message: GroupSessionMessage = groupSessionMessageSchema.parse({
        id: request.messageId,
        seq,
        createdAt: now,
        sender: {
          kind: 'user',
          displayName,
          machineName: identity.machineName,
          clientId: identity.clientId,
        },
        text: request.text,
        ...(request.images?.length ? { images: request.images } : {}),
        mentions: targetHandles,
        hop: 0,
        deliveries,
      })

      const plan = deliveries.map((delivery) => {
        const participant = group.participants.find((p) => p.handle === delivery.handle)!
        const unreadContext = group.messages.filter((m) => m.seq > participant.lastDeliveredSeq && m.seq < message.seq)
        const envelopeText = formatGroupSingleTrackEnvelope({
          group,
          recipient: participant,
          unreadContext,
          currentMessage: message,
          replyOptional: !hasExplicitTargets,
        })
        return {
          participant: structuredClone(participant),
          deliveryId: delivery.messageId,
          envelopeText,
          ...(message.images?.length ? { images: structuredClone(message.images) } : {}),
        }
      })

      group.messages.push(message)
      if (group.messages.length > GROUP_SESSION_LIMITS.maxMessagesPerGroup) {
        group.messages.splice(0, group.messages.length - GROUP_SESSION_LIMITS.maxMessagesPerGroup)
      }
      group.updatedAt = now
      await this.persistState(state)
      this.notifyChanged(canonical)
      return { snapshot: structuredClone(group), dispatchPlan: plan }
    })

    if (dispatchPlan.length === 0) return snapshot

    await Promise.all(dispatchPlan.map((entry) =>
      this.executeSingleTrackDelivery(
        canonical,
        request.groupId,
        request.messageId,
        entry.participant,
        entry.deliveryId,
        entry.envelopeText,
        undefined,
        entry.images,
      ),
    ))

    return (await this.get(canonical, request.groupId)) ?? snapshot
  }

  async resumeDelivery(root: string, rawRequest: ResumeGroupDeliveryRequest): Promise<GroupSessionRecord> {
    const request = resumeGroupDeliveryRequestSchema.parse(rawRequest)
    const canonical = await this.canonicalRoot(root)

    // 1. Inspect current group/delivery and verify participant identity matches the original delivery target.
    const initial = await this.get(canonical, request.groupId)
    if (!initial) throw new CollaborationError('NOT_FOUND', 'Group session was not found.')
    const initialMessage = initial.messages.find((item) => item.id === request.messageId)
    if (!initialMessage) throw new CollaborationError('NOT_FOUND', 'Group message was not found.')
    const initialDelivery = initialMessage.deliveries.find((item) => item.handle === request.handle)
    if (!initialDelivery) throw new CollaborationError('NOT_FOUND', 'Delivery entry was not found.')
    const initialParticipant = initial.participants.find((item) => item.handle === request.handle)
    if (!initialParticipant) throw new CollaborationError('NOT_FOUND', `Participant @${request.handle} is no longer in this group.`)
    if (
      agentHostKey(initialParticipant.target) !== agentHostKey(initialDelivery.target)
      || initialParticipant.taskId !== initialDelivery.taskId
    ) {
      throw new CollaborationError(
        'CONFLICT',
        `Participant @${request.handle} now points to a different session; send a new message instead of retrying the previous session.`,
      )
    }
    if (isActiveDeliveryState(initialDelivery.state) || initialDelivery.state === 'replied' || initialDelivery.state === 'listened') {
      return initial
    }

    // 2. Verify against the collaboration ledger and native Agent Host chat before minting a new UUID,
    //    preventing duplicate execution when an interrupted/uncertain delivery already succeeded.
    const priorMessageId = initialDelivery.messageId
    const priorTurnId = initialDelivery.turnId ?? initialDelivery.messageId
    const collabApi = this.deps.collaboration.forWorkspace(canonical)
    let priorCollabStatus: Awaited<ReturnType<typeof collabApi.messageStatus>> | undefined
    try {
      priorCollabStatus = await collabApi.messageStatus(priorMessageId)
    } catch {
      // Not recorded in local collaboration ledger; inspect native session next.
    }

    const wasUncertain = initialDelivery.state === 'uncertain' || priorCollabStatus?.state === 'uncertain'
    let nativeCompletedTurn: Turn | undefined
    let nativeUnloadedOlderTurn = false
    let nativeTurnActive = false
    let provenAbsentOnNative = false
    {
      let release: (() => void) | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const connection = await this.deps.agentHosts.connection(canonical, initialDelivery.target)
        release = connection.retain()
        await Promise.race([
          connection.open(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Native check timed out.')), 6_000)
            timer.unref?.()
          }),
        ])
        let chat = connection.view.chat
        if (chat?.activeTurn?.id === priorTurnId) {
          nativeTurnActive = true
        } else {
          nativeCompletedTurn = chat?.turns.find((turn) => turn.id === priorTurnId)
          if (!nativeCompletedTurn && typeof (connection as Partial<AgentHostConnection>).containsTurn === 'function') {
            const existsInHistory = await Promise.race([
              connection.containsTurn(priorTurnId),
              new Promise<never>((_, reject) => {
                const histTimer = setTimeout(() => reject(new Error('History check timed out.')), 8_000)
                histTimer.unref?.()
              }),
            ])
            chat = connection.view.chat
            nativeCompletedTurn = chat?.turns.find((turn) => turn.id === priorTurnId)
            if (existsInHistory && !nativeCompletedTurn) {
              for (let pageStep = 0; pageStep < 64 && !nativeCompletedTurn && connection.view.history?.hasMore; pageStep++) {
                await Promise.race([
                  connection.loadHistory(),
                  new Promise<never>((_, reject) => {
                    const pageTimer = setTimeout(() => reject(new Error('Earlier history page load timed out.')), 8_000)
                    pageTimer.unref?.()
                  }),
                ])
                chat = connection.view.chat
                nativeCompletedTurn = chat?.turns.find((turn) => turn.id === priorTurnId)
              }
              if (!nativeCompletedTurn) {
                nativeUnloadedOlderTurn = true
              }
            } else if (!existsInHistory) {
              provenAbsentOnNative = true
            }
          } else if (!nativeCompletedTurn && !connection.view.history?.hasMore) {
            provenAbsentOnNative = Boolean(chat)
          }
        }
      } catch {
        // Unable to verify full native history right now.
      } finally {
        if (timer) clearTimeout(timer)
        release?.()
      }
    }

    let pendingMirror: {
      sourceTurnId: string
      replyMessageId: string
      replyText: string
      parentHop: number
    } | undefined
    let watchTargetAfterAdopt: AgentHostTarget | undefined

    const plan = await this.runWorkspaceMutation(canonical, async (state) => {
      const group = state.groups.find((item) => item.id === request.groupId)
      if (!group) throw new CollaborationError('NOT_FOUND', 'Group session was not found.')
      const message = group.messages.find((item) => item.id === request.messageId)
      if (!message) throw new CollaborationError('NOT_FOUND', 'Group message was not found.')
      const participant = group.participants.find((item) => item.handle === request.handle)
      if (!participant) throw new CollaborationError('NOT_FOUND', `Participant @${request.handle} is no longer in this group.`)
      const delivery = message.deliveries.find((item) => item.handle === request.handle)
      if (!delivery) throw new CollaborationError('NOT_FOUND', 'Delivery entry was not found.')
      if (agentHostKey(participant.target) !== agentHostKey(delivery.target) || participant.taskId !== delivery.taskId) {
        throw new CollaborationError(
          'CONFLICT',
          `Participant @${request.handle} now points to a different session; send a new message instead of retrying the previous session.`,
        )
      }
      if (
        delivery.messageId !== priorMessageId
        || isActiveDeliveryState(delivery.state)
        || delivery.state === 'replied'
        || delivery.state === 'listened'
      ) {
        return { groupSnapshot: structuredClone(group), dispatch: undefined }
      }

      const now = this.isoNow()

      if (nativeUnloadedOlderTurn) {
        throw new CollaborationError(
          'CONFLICT',
          'The previous delivery exists in earlier session history, but its final status could not be loaded yet. Inspect the member session before retrying.',
        )
      }

      if (nativeCompletedTurn) {
        if (nativeCompletedTurn.state === ('cancelled' as TurnState) || nativeCompletedTurn.state === ('error' as TurnState)) {
          if (initialDelivery.state === 'uncertain') {
            delivery.state = 'failed'
            delivery.turnId = priorTurnId
            delivery.reason = nativeCompletedTurn.state === ('cancelled' as TurnState)
              ? 'Turn was cancelled on the member session.'
              : 'Member session turn ended with an error.'
            delivery.updatedAt = now
            group.updatedAt = now
            await this.persistState(state)
            this.notifyChanged(canonical)
            return { groupSnapshot: structuredClone(group), dispatch: undefined }
          }
        } else {
          const replyText = delivery.explicitPost
            ? ''
            : extractMarkdownReply(nativeCompletedTurn.responseParts)
          const silent = !delivery.explicitPost && (!replyText || isSilentGroupAck(replyText))
          delivery.state = silent ? 'listened' : 'replied'
          delivery.turnId = priorTurnId
          delivery.reason = undefined
          delivery.updatedAt = now
          participant.lastDeliveredSeq = Math.max(participant.lastDeliveredSeq, message.seq)
          group.updatedAt = now
          if (!delivery.explicitPost && !silent && replyText) {
            pendingMirror = {
              sourceTurnId: priorTurnId,
              replyMessageId: deterministicUuid(`${group.id}:${priorMessageId}:auto-reply`),
              replyText,
              parentHop: message.hop,
            }
          }
          await this.persistState(state)
          this.notifyChanged(canonical)
          return { groupSnapshot: structuredClone(group), dispatch: undefined }
        }
      }

      if (nativeTurnActive || priorCollabStatus?.state === 'delivered') {
        delivery.state = 'delivered'
        delivery.turnId = priorCollabStatus?.turnId ?? priorTurnId
        delivery.reason = undefined
        delivery.updatedAt = now
        participant.lastDeliveredSeq = Math.max(participant.lastDeliveredSeq, message.seq)
        group.updatedAt = now
        watchTargetAfterAdopt = structuredClone(delivery.target)
        await this.persistState(state)
        this.notifyChanged(canonical)
        return { groupSnapshot: structuredClone(group), dispatch: undefined }
      }

      if (priorCollabStatus?.state === 'queued' || priorCollabStatus?.state === 'dispatching') {
        delivery.state = 'queued'
        delivery.reason = priorCollabStatus.reason
        delivery.updatedAt = now
        participant.lastDeliveredSeq = Math.max(participant.lastDeliveredSeq, message.seq)
        group.updatedAt = now
        watchTargetAfterAdopt = structuredClone(delivery.target)
        await this.persistState(state)
        this.notifyChanged(canonical)
        return { groupSnapshot: structuredClone(group), dispatch: undefined }
      }

      // If the original delivery was uncertain and we could not positively confirm absence across full Native history,
      // preserve the original delivery ID and refuse to mint a new UUID that could cause duplicate execution.
      if (wasUncertain && !provenAbsentOnNative) {
        throw new CollaborationError(
          'CONFLICT',
          'Cannot verify whether the previous uncertain delivery already ran because the member session or its earlier history is unavailable. Inspect the member session before sending a new message.',
        )
      }

      const freshDeliveryId = randomUUID()
      delivery.messageId = freshDeliveryId
      delivery.state = 'dispatching'
      delivery.reason = undefined
      delivery.turnId = undefined
      delivery.updatedAt = now
      // Manual operator resume resets the hop counter on this message so follow-ups have a fresh budget.
      message.hop = 0
      group.updatedAt = now

      const mentionCheck = extractGroupMentions(message.text, group.participants, { allowImplicitAll: message.sender.kind === 'user' })
      const unreadContext = group.messages.filter((m) => m.seq > participant.lastDeliveredSeq && m.seq < message.seq)
      const envelopeText = formatGroupSingleTrackEnvelope({
        group,
        recipient: participant,
        unreadContext,
        currentMessage: message,
        replyOptional: message.sender.kind === 'user' && !mentionCheck.explicit,
      })

      await this.persistState(state)
      this.notifyChanged(canonical)
      return {
        groupSnapshot: structuredClone(group),
        dispatch: {
          participant: structuredClone(participant),
          deliveryId: freshDeliveryId,
          envelopeText,
          ...(message.images?.length ? { images: structuredClone(message.images) } : {}),
        },
      }
    })

    if (pendingMirror) {
      await this.postFromParticipant(
        canonical,
        request.groupId,
        initialDelivery.target,
        pendingMirror.replyMessageId,
        pendingMirror.replyText,
        {
          sourceTurnId: pendingMirror.sourceTurnId,
          parentHop: pendingMirror.parentHop,
        },
      )
      return (await this.get(canonical, request.groupId)) ?? plan.groupSnapshot
    }

    if (watchTargetAfterAdopt) {
      await this.ensureWatcher(canonical, watchTargetAfterAdopt).catch(() => {})
      return plan.groupSnapshot
    }

    if (!plan.dispatch) return plan.groupSnapshot
    await this.executeSingleTrackDelivery(
      canonical,
      request.groupId,
      request.messageId,
      plan.dispatch.participant,
      plan.dispatch.deliveryId,
      plan.dispatch.envelopeText,
      undefined,
      plan.dispatch.images,
    )
    return (await this.get(canonical, request.groupId)) ?? plan.groupSnapshot
  }

  private async postFromParticipant(
    canonicalRoot: string,
    groupId: GroupSessionId,
    sourceTarget: AgentHostTarget,
    messageId: string,
    text: string,
    options: { sourceTurnId?: string; parentHop?: number; markDeliveryTurnExplicit?: boolean } = {},
  ): Promise<{ group: GroupSessionRecord; message: GroupSessionMessage; notifiedHandles: string[] }> {
    let dispatchPlan: {
      participant: GroupSessionParticipant
      deliveryId: string
      envelopeText: string
      source: AgentHostTarget
    }[] = []

    const outcome = await this.runWorkspaceMutation(canonicalRoot, async (state) => {
      const group = state.groups.find((item) => item.id === groupId)
      if (!group) throw new CollaborationError('NOT_FOUND', 'Group session was not found.')
      const senderMember = group.participants.find((p) => agentHostKey(p.target) === agentHostKey(sourceTarget))
      if (!senderMember) {
        throw new CollaborationError('ACCESS_DENIED', 'Calling session is not a participant of this group session.')
      }

      const cleanedText = normalizeGroupAgentReply(text)
      const silentAck = isSilentGroupAck(cleanedText)

      if (options.markDeliveryTurnExplicit && options.sourceTurnId) {
        for (const msg of group.messages) {
          for (const d of msg.deliveries) {
            if (agentHostKey(d.target) === agentHostKey(sourceTarget) && (d.turnId === options.sourceTurnId || d.messageId === options.sourceTurnId)) {
              d.explicitPost = true
              d.state = silentAck ? 'listened' : 'replied'
              d.updatedAt = this.isoNow()
            }
          }
        }
      }

      if (silentAck) {
        await this.persistState(state)
        this.notifyChanged(canonicalRoot)
        return {
          group: structuredClone(group),
          message: {
            id: messageId,
            seq: Math.max(1, group.nextSeq - 1),
            createdAt: this.isoNow(),
            sender: {
              kind: 'session' as const,
              handle: senderMember.handle,
              label: senderMember.labelSnapshot,
              taskId: senderMember.taskId,
              target: structuredClone(senderMember.target),
            },
            text: '[NO_REPLY]',
            mentions: [],
            hop: 1,
            deliveries: [],
          },
          notifiedHandles: [],
        }
      }

      const existing = group.messages.find((msg) => msg.id === messageId)
      if (existing) {
        await this.persistState(state)
        return {
          group: structuredClone(group),
          message: structuredClone(existing),
          notifiedHandles: existing.mentions,
        }
      }

      // Compute hop count: if triggered by a tracked room turn, inherit parentHop + 1; otherwise hop = 1.
      let resolvedParentHop = options.parentHop
      if (resolvedParentHop === undefined && options.sourceTurnId) {
        const triggeringMsg = group.messages.find((m) =>
          m.deliveries.some((d) =>
            agentHostKey(d.target) === agentHostKey(sourceTarget)
            && (d.turnId === options.sourceTurnId || d.messageId === options.sourceTurnId),
          ),
        )
        resolvedParentHop = triggeringMsg?.hop ?? 0
      }
      const hop = (resolvedParentHop ?? 0) + 1

      const targetHandles = extractGroupMentions(text, group.participants, {
        allowImplicitAll: false,
        excludeHandle: senderMember.handle,
      }).handles

      const now = this.isoNow()
      const seq = group.nextSeq++
      // Sender session clearly saw up through its own message.
      senderMember.lastDeliveredSeq = Math.max(senderMember.lastDeliveredSeq, seq)

      const overHopBudget = hop >= GROUP_SESSION_LIMITS.maxAgentHops
      const deliveries: GroupMessageDelivery[] = targetHandles.map((handle) => {
        const member = group.participants.find((p) => p.handle === handle)!
        return {
          handle: member.handle,
          taskId: member.taskId,
          target: structuredClone(member.target),
          messageId: deterministicUuid(`${group.id}:${messageId}:to:${member.handle}`),
          state: overHopBudget ? 'paused' : 'dispatching',
          ...(overHopBudget ? {
            reason: `Auto-relay paused after ${GROUP_SESSION_LIMITS.maxAgentHops} agent hops to prevent echo loops. Click Deliver to continue.`,
          } : {}),
          updatedAt: now,
        }
      })

      const message: GroupSessionMessage = groupSessionMessageSchema.parse({
        id: messageId,
        seq,
        createdAt: now,
        sender: {
          kind: 'session',
          handle: senderMember.handle,
          label: senderMember.labelSnapshot,
          taskId: senderMember.taskId,
          target: structuredClone(senderMember.target),
          ...(options.sourceTurnId ? { sourceTurnId: options.sourceTurnId } : {}),
        },
        text: cleanedText,
        mentions: targetHandles,
        hop,
        deliveries,
      })

      if (!overHopBudget) {
        dispatchPlan = deliveries.map((delivery) => {
          const participant = group.participants.find((p) => p.handle === delivery.handle)!
          const unreadContext = group.messages.filter((m) => m.seq > participant.lastDeliveredSeq && m.seq < message.seq)
          const envelopeText = formatGroupSingleTrackEnvelope({
            group,
            recipient: participant,
            unreadContext,
            currentMessage: message,
          })
          return {
            participant: structuredClone(participant),
            deliveryId: delivery.messageId,
            envelopeText,
            source: structuredClone(senderMember.target),
          }
        })
      }

      group.messages.push(message)
      if (group.messages.length > GROUP_SESSION_LIMITS.maxMessagesPerGroup) {
        group.messages.splice(0, group.messages.length - GROUP_SESSION_LIMITS.maxMessagesPerGroup)
      }
      group.updatedAt = now
      await this.persistState(state)
      this.notifyChanged(canonicalRoot)
      return {
        group: structuredClone(group),
        message: structuredClone(message),
        notifiedHandles: overHopBudget ? [] : targetHandles,
      }
    })

    if (dispatchPlan.length > 0) {
      void Promise.all(dispatchPlan.map((entry) =>
        this.executeSingleTrackDelivery(
          canonicalRoot,
          groupId,
          messageId,
          entry.participant,
          entry.deliveryId,
          entry.envelopeText,
          entry.source,
        ),
      )).catch(() => {})
    }

    return outcome
  }

  private async executeSingleTrackDelivery(
    canonicalRoot: string,
    groupId: GroupSessionId,
    roomMessageId: string,
    participant: GroupSessionParticipant,
    deliveryMessageId: string,
    envelopeText: string,
    sourceSession?: AgentHostTarget,
    images?: ChatImageAttachment[],
  ): Promise<void> {
    const targetRef = formatCollaborationTargetRef(participant.taskId, participant.target)
    const api = this.deps.collaboration.forWorkspace(
      canonicalRoot,
      sourceSession
        ? {
            target: sourceSession,
            beforeAccept: async () => { await this.deps.agentHosts.authorize(canonicalRoot, sourceSession) },
          }
        : undefined,
    )

    let mappedState: GroupDeliveryState
    let turnId: string | undefined
    let reason: string | undefined

    try {
      const receipt = await api.sendMessage({
        targetRef,
        taskId: participant.taskId,
        messageId: deliveryMessageId,
        text: envelopeText,
        ...(images?.length ? { images } : {}),
      })
      if (receipt.state === 'delivered') {
        mappedState = 'delivered'
        turnId = receipt.turnId ?? deliveryMessageId
      } else if (receipt.state === 'queued' || receipt.state === 'dispatching') {
        mappedState = 'queued'
        reason = receipt.reason
      } else if (receipt.state === 'blocked') {
        mappedState = 'blocked'
        reason = receipt.reason
      } else if (receipt.state === 'uncertain') {
        mappedState = 'uncertain'
        turnId = receipt.turnId
        reason = receipt.reason
      } else {
        mappedState = 'failed'
        reason = receipt.reason
      }
    } catch (error) {
      mappedState = 'failed'
      reason = error instanceof Error ? error.message.slice(0, 512) : 'Could not deliver group message to member session.'
    }

    await this.runWorkspaceMutation(canonicalRoot, async (state) => {
      const group = state.groups.find((item) => item.id === groupId)
      if (!group) return
      const message = group.messages.find((item) => item.id === roomMessageId)
      const delivery = message?.deliveries.find((item) => item.messageId === deliveryMessageId)
      if (!message || !delivery) return
      // Do not overwrite if a live watcher already observed turn completion (`replied` / `listened`)!
      if (delivery.state === 'replied' || delivery.state === 'listened') return
      delivery.state = mappedState
      delivery.turnId = turnId
      delivery.reason = reason
      delivery.updatedAt = this.isoNow()

      if (mappedState === 'delivered' || mappedState === 'queued') {
        const member = group.participants.find((item) => agentHostKey(item.target) === agentHostKey(participant.target))
        if (member) {
          member.lastDeliveredSeq = Math.max(member.lastDeliveredSeq, message.seq)
        }
      }

      group.updatedAt = this.isoNow()
      await this.persistState(state)
      this.notifyChanged(canonicalRoot)
    })

    if (mappedState === 'delivered' || mappedState === 'queued') {
      await this.ensureWatcher(canonicalRoot, participant.target).catch(() => {})
    }
  }

  private watcherKey(canonicalRoot: string, target: AgentHostTarget): string {
    return `${canonicalRoot}::${agentHostKey(target)}`
  }

  private async ensureWatcher(canonicalRoot: string, target: AgentHostTarget): Promise<void> {
    if (this.closed) return
    const key = this.watcherKey(canonicalRoot, target)
    const existing = this.targetWatchers.get(key)
    if (existing) {
      void this.reconcileTarget(existing)
      return
    }
    const connection = await this.deps.agentHosts.connection(canonicalRoot, target)
    if (this.closed) return
    if (this.targetWatchers.has(key)) return
    const release = connection.retain()
    const watcher: ActiveTargetWatcher = {
      canonicalRoot,
      target,
      connection,
      release,
      unlisten: () => {},
      reconciling: false,
      dirty: false,
    }
    watcher.unlisten = connection.listen(() => {
      void this.reconcileTarget(watcher)
    })
    this.targetWatchers.set(key, watcher)
    try {
      await connection.open()
    } catch {
      // Offline/unreachable connections remain watched until pending deliveries settle or expire.
    }
    void this.reconcileTarget(watcher)
  }

  private async reconcileAllWatchers(): Promise<void> {
    for (const watcher of [...this.targetWatchers.values()]) {
      await this.reconcileTarget(watcher)
    }
  }

  private async reconcileTarget(watcher: ActiveTargetWatcher): Promise<void> {
    if (this.closed) return
    watcher.dirty = true
    if (watcher.reconciling) return
    watcher.reconciling = true
    try {
      while (watcher.dirty && !this.closed) {
        watcher.dirty = false
        await this.reconcileTargetOnce(watcher)
      }
    } catch {
      // Best-effort live reconciliation; errors do not crash background loop.
    } finally {
      watcher.reconciling = false
    }
  }

  private async reconcileTargetOnce(watcher: ActiveTargetWatcher): Promise<void> {
    const state = await this.loadState(watcher.canonicalRoot)
    const targetKey = agentHostKey(watcher.target)
    const collabApi = this.deps.collaboration.forWorkspace(watcher.canonicalRoot)
    const chat = watcher.connection.peekChat ? watcher.connection.peekChat() : watcher.connection.view.chat

    const pendingMirrors: {
      groupId: GroupSessionId
      sourceTurnId: string
      replyMessageId: string
      replyText: string
      parentHop: number
    }[] = []
    let hasRemainingActive = false
    let mutated = false

    // Collect queued deliveries first so we can query collaboration messageStatus outside the workspace lock.
    const queuedIds: string[] = []
    for (const group of state.groups) {
      for (const msg of group.messages) {
        for (const delivery of msg.deliveries) {
          if (agentHostKey(delivery.target) === targetKey && delivery.state === 'queued') {
            queuedIds.push(delivery.messageId)
          }
        }
      }
    }

    const collabStatuses = new Map<string, Awaited<ReturnType<typeof collabApi.messageStatus>>>()
    for (const messageId of queuedIds) {
      try {
        collabStatuses.set(messageId, await collabApi.messageStatus(messageId))
      } catch {
        // Ignore transient lookup errors.
      }
    }

    await this.runWorkspaceMutation(watcher.canonicalRoot, async (wsState) => {
      for (const group of wsState.groups) {
        for (const msg of group.messages) {
          for (const delivery of msg.deliveries) {
            if (agentHostKey(delivery.target) !== targetKey) continue

            if (delivery.state === 'queued') {
              const latest = collabStatuses.get(delivery.messageId)
              if (latest) {
                if (latest.state === 'delivered') {
                  delivery.state = 'delivered'
                  delivery.turnId = latest.turnId ?? delivery.messageId
                  delivery.reason = undefined
                  delivery.updatedAt = this.isoNow()
                  const member = group.participants.find((p) => agentHostKey(p.target) === targetKey)
                  if (member) member.lastDeliveredSeq = Math.max(member.lastDeliveredSeq, msg.seq)
                  mutated = true
                } else if (latest.state === 'blocked' || latest.state === 'uncertain') {
                  delivery.state = latest.state
                  delivery.reason = latest.reason
                  delivery.updatedAt = this.isoNow()
                  mutated = true
                } else if (latest.state === 'failed' || latest.state === 'expired') {
                  delivery.state = 'failed'
                  delivery.reason = latest.reason
                  delivery.updatedAt = this.isoNow()
                  mutated = true
                }
              }
            }

            if (delivery.state === 'delivered') {
              const turnId = delivery.turnId ?? delivery.messageId
              const completedTurn: Turn | undefined = chat?.turns.find((turn) => turn.id === turnId)
              if (completedTurn) {
                if (completedTurn.state === ('cancelled' as TurnState)) {
                  delivery.state = 'failed'
                  delivery.reason = 'Turn was cancelled on the member session.'
                  delivery.updatedAt = this.isoNow()
                  mutated = true
                } else if (completedTurn.state === ('error' as TurnState)) {
                  delivery.state = 'failed'
                  delivery.reason = 'Member session turn ended with an error.'
                  delivery.updatedAt = this.isoNow()
                  mutated = true
                } else {
                  const replyText = delivery.explicitPost
                    ? ''
                    : extractMarkdownReply(completedTurn.responseParts)
                  const silent = !delivery.explicitPost && (!replyText || isSilentGroupAck(replyText))
                  delivery.state = silent ? 'listened' : 'replied'
                  delivery.updatedAt = this.isoNow()
                  mutated = true
                  if (!delivery.explicitPost && !silent && replyText) {
                    pendingMirrors.push({
                      groupId: group.id,
                      sourceTurnId: turnId,
                      replyMessageId: deterministicUuid(`${group.id}:${delivery.messageId}:auto-reply`),
                      replyText,
                      parentHop: msg.hop,
                    })
                  }
                }
              }
            }

            if (isActiveDeliveryState(delivery.state)) {
              hasRemainingActive = true
            }
          }
        }
      }

      if (mutated) {
        await this.persistState(wsState)
        this.notifyChanged(watcher.canonicalRoot)
      }
    })

    for (const mirror of pendingMirrors) {
      await this.postFromParticipant(
        watcher.canonicalRoot,
        mirror.groupId,
        watcher.target,
        mirror.replyMessageId,
        mirror.replyText,
        {
          sourceTurnId: mirror.sourceTurnId,
          parentHop: mirror.parentHop,
        },
      )
    }

    if (!hasRemainingActive && pendingMirrors.length === 0) {
      this.disposeWatcher(this.watcherKey(watcher.canonicalRoot, watcher.target))
    }
  }

  private cleanupUnusedWatchers(canonicalRoot: string): void {
    const pendingState = this.workspaces.get(canonicalRoot)
    if (!pendingState) return
    void pendingState.then((state) => {
      const activeKeys = new Set<string>()
      for (const group of state.groups) {
        for (const msg of group.messages) {
          for (const delivery of msg.deliveries) {
            if (isActiveDeliveryState(delivery.state)) {
              activeKeys.add(this.watcherKey(canonicalRoot, delivery.target))
            }
          }
        }
      }
      for (const key of [...this.targetWatchers.keys()]) {
        if (key.startsWith(`${canonicalRoot}::`) && !activeKeys.has(key)) {
          this.disposeWatcher(key)
        }
      }
    }).catch(() => {})
  }

  private disposeWatcher(key: string): void {
    const watcher = this.targetWatchers.get(key)
    if (!watcher) return
    this.targetWatchers.delete(key)
    watcher.unlisten()
    watcher.release()
  }

  forWorkspaceTools(
    root: string,
    caller?: { target: AgentHostTarget; turnId?: string; beforeAccept: () => Promise<void> },
  ): GroupSessionToolApi {
    return {
      listGroups: async (raw) => {
        const request = groupToolListRequestSchema.parse(raw)
        await caller?.beforeAccept()
        const groups = await this.list(root, request.taskId)
        return {
          groups: groups.map((group) => ({
            groupId: group.id,
            taskId: group.taskId,
            title: group.title,
            updatedAt: group.updatedAt,
            messageCount: group.messages.length,
            participants: group.participants.map((p) => ({
              handle: p.handle,
              label: p.labelSnapshot,
              taskId: p.taskId,
              owner: p.target.owner,
            })),
          })),
        }
      },
      readGroup: async (raw) => {
        const request = groupToolReadRequestSchema.parse(raw)
        await caller?.beforeAccept()
        let group = await this.get(root, request.groupId)
        if (!group) throw new CollaborationError('NOT_FOUND', 'Group session was not found.')
        if (group.messages.length === 0) {
          group = (await this.syncHistory(root, request.groupId)) ?? group
        }
        const limit = request.limit ?? 15
        const recent = group.messages.slice(-limit)
        return {
          groupId: group.id,
          taskId: group.taskId,
          title: group.title,
          participants: group.participants.map((p) => ({
            handle: p.handle,
            label: p.labelSnapshot,
            taskId: p.taskId,
          })),
          messages: recent.map((m) => ({
            seq: m.seq,
            createdAt: m.createdAt,
            sender: m.sender.kind === 'user' ? `${m.sender.displayName} (User)` : `@${m.sender.handle} (${m.sender.label})`,
            text: m.text,
            mentions: m.mentions,
          })),
        }
      },
      postToGroup: async (raw) => {
        const request = groupToolPostRequestSchema.parse(raw)
        if (!caller) {
          throw new CollaborationError('ACCESS_DENIED', 'Posting as a group participant requires an active Agent Host session context.')
        }
        const canonical = await this.canonicalRoot(root)
        await this.deps.agentHosts.authorize(canonical, caller.target)
        await caller.beforeAccept()
        const outcome = await this.postFromParticipant(
          canonical,
          request.groupId,
          caller.target,
          request.messageId,
          request.text,
          {
            sourceTurnId: caller.turnId,
            markDeliveryTurnExplicit: true,
          },
        )
        return {
          groupId: outcome.group.id,
          messageId: outcome.message.id,
          seq: outcome.message.seq,
          notifiedHandles: outcome.notifiedHandles,
        }
      },
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.closeAbort.abort()
    clearInterval(this.pollTimer)
    for (const key of [...this.targetWatchers.keys()]) {
      this.disposeWatcher(key)
    }
    const loaded = await Promise.allSettled([...this.workspaces.values()])
    await Promise.allSettled(
      loaded.flatMap((item) => item.status === 'fulfilled' ? [item.value.mutating, item.value.writing] : []),
    )
  }
}
