import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { link, lstat, open, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import type { AgentHostTarget } from '../../shared/agentHost'
import {
  GROUP_SESSION_LIMITS,
  groupParticipantHandleSchema,
  groupParticipantKey,
} from '../../shared/groupSessions'
import type { GroupSessionId } from '../../shared/groupSessions'
import { remoteConfigLimits } from '../../shared/remoteConfig'
import type { RemoteActor } from '../../shared/remoteConfig'
import { collaborationTaskIdSchema } from '../../shared/sessionCollaboration'
import { agentHostTargetSchema } from '../agentHostProtocol'
import { sshFingerprint, sshPublicKeySchema } from '../devTunnel/protocol'
import { matchesGitText } from '../shared/gitText'
import {
  canonicalJson,
  checkedDirectory,
  operationIdSchema,
  readCheckedFile,
  RemoteConfigError,
  remoteRecordHeaderSchema,
  remoteRecordSignatureSchema,
} from './records'
import type { Awaitable, RecordSigner } from './records'

export const groupSessionConfigRecordsPath = '.taskcontinuum/group-sessions/v1'

const lowercaseUuidSchema = z.uuid().regex(/^[a-f0-9-]+$/)
const canonicalGroupSessionIdSchema = z.string()
  .regex(/^room:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/)
  .transform((value) => value as GroupSessionId)
const timestampSchema = z.iso.datetime({ offset: false })

const syncedTargetSchema = z.object({
  sessionId: agentHostTargetSchema.shape.sessionId,
  chatId: agentHostTargetSchema.shape.chatId,
  owner: z.object({
    clientId: lowercaseUuidSchema,
    machineName: agentHostTargetSchema.shape.owner.shape.machineName,
  }).strict(),
}).strict()

export const syncedGroupParticipantSchema = z.object({
  handle: groupParticipantHandleSchema,
  taskId: collaborationTaskIdSchema,
  target: syncedTargetSchema,
  labelSnapshot: z.string().min(1).max(200),
}).strict()
export type SyncedGroupParticipant = z.infer<typeof syncedGroupParticipantSchema>

const groupSessionConfigPayloadSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('set'),
    groupId: canonicalGroupSessionIdSchema,
    taskId: collaborationTaskIdSchema,
    title: z.string().min(1).max(GROUP_SESSION_LIMITS.maxTitleLength),
    groupCreatedAt: timestampSchema,
    groupUpdatedAt: timestampSchema,
    participants: z.array(syncedGroupParticipantSchema)
      .min(1)
      .max(GROUP_SESSION_LIMITS.maxParticipants),
  }).strict().superRefine((payload, ctx) => {
    const handles = new Set<string>()
    const targets = new Set<string>()
    for (const member of payload.participants) {
      if (handles.has(member.handle)) {
        ctx.addIssue({ code: 'custom', message: 'Group session participants must have unique handles.' })
      }
      handles.add(member.handle)
      const key = groupParticipantKey(member.target)
      if (targets.has(key)) {
        ctx.addIssue({ code: 'custom', message: 'Group session participants must have unique targets.' })
      }
      targets.add(key)
    }
  }),
  z.object({
    action: z.literal('delete'),
    groupId: canonicalGroupSessionIdSchema,
  }).strict(),
])

export type GroupSessionConfigPayload = z.infer<typeof groupSessionConfigPayloadSchema>

const groupSessionConfigBodySchema = remoteRecordHeaderSchema.extend({
  kind: z.literal('group-session'),
  actorPublicKey: sshPublicKeySchema,
  payload: groupSessionConfigPayloadSchema,
}).strict().superRefine((body, ctx) => {
  if (sshFingerprint(body.actorPublicKey) !== body.actor.keyId) {
    ctx.addIssue({ code: 'custom', message: 'actorPublicKey fingerprint must match actor.keyId.' })
  }
})

export type GroupSessionConfigBody = z.infer<typeof groupSessionConfigBodySchema>

export const groupSessionConfigRecordSchema = remoteRecordHeaderSchema.extend({
  kind: z.literal('group-session'),
  actorPublicKey: sshPublicKeySchema,
  payload: groupSessionConfigPayloadSchema,
  operationId: operationIdSchema,
  signature: remoteRecordSignatureSchema,
}).strict().superRefine((record, ctx) => {
  if (sshFingerprint(record.actorPublicKey) !== record.actor.keyId) {
    ctx.addIssue({ code: 'custom', message: 'actorPublicKey fingerprint must match actor.keyId.' })
  }
})

export type GroupSessionConfigRecord = z.infer<typeof groupSessionConfigRecordSchema>

export interface GroupSessionConfigTrust {
  workspaceId: string
  trustedKey(actor: RemoteActor): Awaitable<string | undefined>
  authorize?(record: GroupSessionConfigRecord): Awaitable<boolean>
}

export interface SyncedGroupSessionConfig {
  groupId: GroupSessionId
  taskId: string
  title: string
  createdAt: string
  updatedAt: string
  participants: {
    handle: string
    taskId: string
    target: AgentHostTarget
    labelSnapshot: string
  }[]
}

export interface ResolvedGroupSessionConfigs {
  active: Record<string, SyncedGroupSessionConfig>
  deleted: Set<GroupSessionId>
  heads: Record<string, string[]>
  records: GroupSessionConfigRecord[]
}

function hash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function bodyOf(record: GroupSessionConfigRecord): GroupSessionConfigBody {
  return {
    schemaVersion: record.schemaVersion,
    kind: record.kind,
    workspaceId: record.workspaceId,
    nonce: record.nonce,
    actor: record.actor,
    actorPublicKey: record.actorPublicKey,
    parents: record.parents,
    createdAt: record.createdAt,
    payload: record.payload,
  }
}

export function groupSessionSigningBytes(body: GroupSessionConfigBody): Buffer {
  return Buffer.from(`TaskCon.GroupSessionConfig.v1\n${canonicalJson(body)}`, 'utf8')
}

export function groupUuidFromId(groupId: GroupSessionId): string {
  return groupId.slice('room:'.length).toLowerCase()
}

export function groupSessionRecordPath(record: Pick<GroupSessionConfigRecord, 'operationId' | 'payload'>): string {
  return join(groupSessionConfigRecordsPath, groupUuidFromId(record.payload.groupId), `${record.operationId}.json`)
}

export function serializeGroupSessionConfigRecord(record: GroupSessionConfigRecord): string {
  return `${canonicalJson(parseGroupSessionConfigRecord(record))}\n`
}

export async function createGroupSessionConfigRecord(
  input: {
    workspaceId: string
    actor: RemoteActor
    actorPublicKey: string
    payload: GroupSessionConfigPayload
    parents?: readonly string[]
    nonce?: string
    createdAt?: string
  },
  sign: RecordSigner,
): Promise<GroupSessionConfigRecord> {
  const normalizedPayload: GroupSessionConfigPayload = input.payload.action === 'delete'
    ? {
        action: 'delete',
        groupId: input.payload.groupId.toLowerCase() as GroupSessionId,
      }
    : {
        action: 'set',
        groupId: input.payload.groupId.toLowerCase() as GroupSessionId,
        taskId: input.payload.taskId,
        title: input.payload.title.trim(),
        groupCreatedAt: new Date(Date.parse(input.payload.groupCreatedAt)).toISOString(),
        groupUpdatedAt: new Date(Date.parse(input.payload.groupUpdatedAt)).toISOString(),
        participants: input.payload.participants.map((member) => ({
          handle: member.handle.trim().toLowerCase(),
          taskId: member.taskId,
          target: {
            sessionId: member.target.sessionId,
            chatId: member.target.chatId,
            owner: {
              clientId: member.target.owner.clientId.toLowerCase(),
              machineName: member.target.owner.machineName,
            },
          },
          labelSnapshot: member.labelSnapshot.trim() || member.target.sessionId,
        })),
      }
  const body = groupSessionConfigBodySchema.parse({
    schemaVersion: 1,
    kind: 'group-session',
    workspaceId: input.workspaceId.toLowerCase(),
    nonce: (input.nonce ?? randomUUID()).toLowerCase(),
    actor: {
      deviceId: input.actor.deviceId.toLowerCase(),
      keyId: input.actor.keyId,
    },
    actorPublicKey: input.actorPublicKey.trim(),
    parents: [...new Set(input.parents ?? [])].sort(),
    createdAt: input.createdAt ? new Date(Date.parse(input.createdAt)).toISOString() : new Date().toISOString(),
    payload: normalizedPayload,
  })
  const signed = await sign(groupSessionSigningBytes(body))
  const value = typeof signed === 'string' ? signed : signed.toString('base64')
  const unsignedId = { ...body, signature: remoteRecordSignatureSchema.parse({ algorithm: 'ed25519', value }) }
  return parseGroupSessionConfigRecord({ ...unsignedId, operationId: hash(unsignedId) })
}

export function parseGroupSessionConfigRecord(input: unknown): GroupSessionConfigRecord {
  const encoded = canonicalJson(input)
  if (Buffer.byteLength(encoded) > remoteConfigLimits.recordBytes) {
    throw new RemoteConfigError('resource-limit', 'A group session configuration record exceeds the 32 KiB limit.')
  }
  const record = groupSessionConfigRecordSchema.parse(input)
  if (canonicalJson(record) !== encoded) {
    throw new RemoteConfigError('noncanonical-record', 'A signed group session record must be canonical JSON.')
  }
  if (hash({ ...bodyOf(record), signature: record.signature }) !== record.operationId) {
    throw new RemoteConfigError('hash-mismatch', 'Group session record operationId does not match its content.')
  }
  return record
}

export function verifyGroupSessionRecordSignature(record: GroupSessionConfigRecord, publicKey: string): void {
  const key = sshPublicKeySchema.parse(publicKey)
  if (sshFingerprint(key) !== record.actor.keyId) {
    throw new RemoteConfigError('untrusted-key', 'The enrolled signing fingerprint does not match the group session record.')
  }
  const raw = Buffer.from(key.split(' ')[1], 'base64').subarray(19)
  const parsed = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]),
    format: 'der',
    type: 'spki',
  })
  if (!verify(null, groupSessionSigningBytes(bodyOf(record)), parsed, Buffer.from(record.signature.value, 'base64'))) {
    throw new RemoteConfigError('invalid-signature', 'The group session record signature is invalid.')
  }
}

export async function verifyGroupSessionConfigRecord(
  input: unknown,
  trust: GroupSessionConfigTrust,
): Promise<GroupSessionConfigRecord> {
  const record = parseGroupSessionConfigRecord(input)
  if (record.workspaceId !== trust.workspaceId) {
    throw new RemoteConfigError('unauthorized', 'The group session record belongs to a different workspace.')
  }
  const pinnedKey = await trust.trustedKey(record.actor)
  const effectiveKey = pinnedKey ?? record.actorPublicKey
  if (pinnedKey && pinnedKey !== record.actorPublicKey) {
    throw new RemoteConfigError('untrusted-key', 'The group session record public key conflicts with the pinned device identity.')
  }
  verifyGroupSessionRecordSignature(record, effectiveKey)
  if (trust.authorize && !await trust.authorize(record)) {
    throw new RemoteConfigError('unauthorized', 'The enrolled policy does not authorize this group session operation.')
  }
  return record
}

export function unionGroupSessionConfigRecords(
  ...collections: readonly (readonly GroupSessionConfigRecord[])[]
): GroupSessionConfigRecord[] {
  const byId = new Map<string, GroupSessionConfigRecord>()
  for (const collection of collections) {
    for (const raw of collection) {
      const record = parseGroupSessionConfigRecord(raw)
      const prior = byId.get(record.operationId)
      if (prior && canonicalJson(prior) !== canonicalJson(record)) {
        throw new RemoteConfigError('id-collision', 'A group session operation ID has conflicting content.')
      }
      byId.set(record.operationId, record)
      if (byId.size > remoteConfigLimits.records) {
        throw new RemoteConfigError('resource-limit', 'Group session configuration exceeds the record limit.')
      }
    }
  }
  return [...byId.values()].sort((left, right) => left.operationId < right.operationId ? -1 : 1)
}

export async function resolveGroupSessionConfigs(
  inputs: readonly unknown[],
  trust: GroupSessionConfigTrust,
): Promise<ResolvedGroupSessionConfigs> {
  const validByGroup = new Map<GroupSessionId, Map<string, GroupSessionConfigRecord>>()
  const allValid: GroupSessionConfigRecord[] = []

  for (const input of inputs) {
    try {
      const record = await verifyGroupSessionConfigRecord(input, trust)
      let bucket = validByGroup.get(record.payload.groupId)
      if (!bucket) {
        bucket = new Map()
        validByGroup.set(record.payload.groupId, bucket)
      }
      if (!bucket.has(record.operationId)) {
        bucket.set(record.operationId, record)
        allValid.push(record)
      }
    } catch {
      // Unverified or unauthorized group records are ignored rather than blocking workspace sync.
    }
  }

  allValid.sort((a, b) => a.operationId < b.operationId ? -1 : 1)

  const active: Record<string, SyncedGroupSessionConfig> = {}
  const deleted = new Set<GroupSessionId>()
  const heads: Record<string, string[]> = {}

  for (const [groupId, bucket] of validByGroup) {
    const groupRecords = [...bucket.values()]
    const ancestors = new Set<string>()
    for (const rec of groupRecords) {
      for (const parentId of rec.parents) {
        if (bucket.has(parentId)) ancestors.add(parentId)
      }
    }
    const currentHeads = groupRecords.filter((rec) => !ancestors.has(rec.operationId))
    const candidates = currentHeads.length > 0 ? currentHeads : groupRecords
    heads[groupId] = candidates.map((rec) => rec.operationId).sort()

    // Tombstone-wins: once a room:<uuid> has been deleted by any authorized record, concurrent offline renames must never resurrect it.
    if (groupRecords.some((rec) => rec.payload.action === 'delete')) {
      deleted.add(groupId)
      continue
    }

    // Deterministic LWW across concurrent set heads: latest timestamp wins, broken by operationId.
    const sortedCandidates = [...candidates].sort((left, right) => {
      const timeDiff = Date.parse(right.createdAt) - Date.parse(left.createdAt)
      if (timeDiff !== 0) return timeDiff
      return right.operationId.localeCompare(left.operationId)
    })
    const winner = sortedCandidates[0]
    if (winner.payload.action === 'delete') {
      deleted.add(groupId)
    } else {
      active[groupId] = {
        groupId,
        taskId: winner.payload.taskId,
        title: winner.payload.title,
        createdAt: winner.payload.groupCreatedAt,
        updatedAt: winner.payload.groupUpdatedAt,
        participants: winner.payload.participants.map((member) => ({
          handle: member.handle,
          taskId: member.taskId,
          target: {
            sessionId: member.target.sessionId,
            chatId: member.target.chatId,
            owner: {
              clientId: member.target.owner.clientId,
              machineName: member.target.owner.machineName,
            },
          },
          labelSnapshot: member.labelSnapshot,
        })),
      }
    }
  }

  return { active, deleted, heads, records: allValid }
}

function inside(root: string, path: string): boolean {
  const child = relative(root, path)
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
}

export async function readGroupSessionConfigRecords(root: string): Promise<GroupSessionConfigRecord[]> {
  let base: string | undefined
  try {
    base = await checkedDirectory(root, ['.taskcontinuum', 'group-sessions', 'v1'])
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  if (!base) return []

  const canonicalRoot = await realpath(root)
  const result: GroupSessionConfigRecord[] = []
  let totalBytes = 0
  let files = 0

  const groupDirs = (await readdir(base, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
  for (const dirEntry of groupDirs) {
    const groupDir = join(base, dirEntry.name)
    const dirInfo = await lstat(groupDir)
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) continue
    await checkedDirectory(root, ['.taskcontinuum', 'group-sessions', 'v1', dirEntry.name])
    const opEntries = (await readdir(groupDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const opEntry of opEntries) {
      if (!/^[a-f0-9]{64}\.json$/.test(opEntry.name)) continue
      const file = join(groupDir, opEntry.name)
      const fileInfo = await lstat(file)
      if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) continue
      if (++files > remoteConfigLimits.records) {
        throw new RemoteConfigError('resource-limit', 'Group session configuration exceeds the 10,000-record limit.')
      }
      const content = await readCheckedFile(root, file, remoteConfigLimits.recordBytes)
      totalBytes += content.byteLength
      if (totalBytes > remoteConfigLimits.totalBytes) {
        throw new RemoteConfigError('resource-limit', 'Group session configuration exceeds the 64 MiB limit.')
      }
      try {
        const parsed = parseGroupSessionConfigRecord(JSON.parse(content.toString('utf8')))
        if (relative(canonicalRoot, file) !== groupSessionRecordPath(parsed)) continue
        if (!matchesGitText(content, serializeGroupSessionConfigRecord(parsed))) continue
        result.push(parsed)
      } catch {
        // Ignore unrecognized future record versions so forward compatibility is preserved.
      }
    }
  }

  return result.sort((left, right) => left.operationId < right.operationId ? -1 : 1)
}

export async function appendGroupSessionConfigRecord(
  root: string,
  input: GroupSessionConfigRecord,
): Promise<{ created: boolean; path: string }> {
  const record = parseGroupSessionConfigRecord(input)
  const path = groupSessionRecordPath(record)
  const parts = path.split(sep)
  const directory = (await checkedDirectory(root, parts.slice(0, -1), true))!
  const file = join(directory, parts.at(-1)!)
  const content = Buffer.from(serializeGroupSessionConfigRecord(record))

  async function existing() {
    const before = await readCheckedFile(root, file, remoteConfigLimits.recordBytes)
    if (!matchesGitText(before, content.toString('utf8'))) {
      throw new RemoteConfigError('id-collision', 'An immutable group session operation already exists with different bytes.')
    }
    return { created: false, path }
  }

  try {
    return await existing()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const staging = (await checkedDirectory(root, ['.taskcontinuum', 'group-sessions'], true))!
  const temporary = join(staging, `.pending-${randomUUID()}`)
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await checkedDirectory(root, parts.slice(0, -1))
    try {
      await link(temporary, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return await existing()
    }
  } finally {
    await rm(temporary, { force: true })
  }
  if (!inside(await realpath(root), await realpath(dirname(file)))) {
    throw new RemoteConfigError('unsafe-path', 'The group session record store moved outside its root while writing.')
  }
  await existing()
  return { created: true, path }
}
