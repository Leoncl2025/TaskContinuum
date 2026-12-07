import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ChatState, Message, ResponsePart, Turn, TurnState } from '@microsoft/agent-host-protocol'
import { agentHostKey } from '../shared/agentHost'
import type { AgentHostTarget } from '../shared/agentHost'
import { chatImageContentSchema, MAX_CHAT_TEXT_LENGTH } from '../shared/chatAttachments'
import type { ChatImageAttachment } from '../shared/chatAttachments'
import { groupSessionToolMatches } from '../shared/taskContinuumTools'
import {
  extractGroupMentions,
  GROUP_SESSION_LIMITS,
  groupSessionMessageSchema,
  isSilentGroupAck,
  normalizeGroupAgentReply,
  parseGroupSingleTrackEnvelope,
} from '../shared/groupSessions'
import type {
  GroupDeliveryState,
  GroupMessageDelivery,
  GroupMessageSender,
  GroupSessionId,
  GroupSessionMessage,
  GroupSessionParticipant,
  GroupSessionRecord,
} from '../shared/groupSessions'

export function deterministicGroupUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-')
}

export function extractGroupTurnMarkdownReply(parts: readonly ResponsePart[]): string {
  const chunks: string[] = []
  for (const part of parts) {
    if (part.kind !== 'markdown') continue
    const cleaned = normalizeGroupAgentReply(part.content)
    if (!cleaned) continue
    if (chunks.length > 0 && isSilentGroupAck(cleaned)) continue
    if (chunks.at(-1) === cleaned) continue
    chunks.push(cleaned)
  }
  if (chunks.length > 1) {
    const nonSilent = chunks.filter((chunk) => !isSilentGroupAck(chunk))
    if (nonSilent.length > 0) return nonSilent.join('\n\n').trim()
  }
  return chunks.join('\n\n').trim()
}

export interface MemberChatHistorySnapshot {
  readonly participant: GroupSessionParticipant
  readonly turns: readonly Turn[]
  readonly activeTurn?: NonNullable<ChatState['activeTurn']>
}

export interface GroupHistoryReconcileResult {
  readonly changed: boolean
  readonly activeTargets: AgentHostTarget[]
}

const IMAGE_PLACEHOLDER_ONLY_REGEX = /^\[Attached(?:\s+\d+)?\s+images?(?::\s*[^\]]*)?\]$/i
const SESSION_SENDER_LABEL_REGEX = /^@([a-z0-9][a-z0-9_-]{0,31})\s+\((.+)\)$/i
const USER_SENDER_LABEL_REGEX = /^(.+?)\s+\(User\)$/i
const UNREAD_CONTEXT_ENTRY_HEADER_REGEX = /^-\s*\[#(\d+)\s+([^\]]+)\]:[ \t]*/gm

interface ParsedUnreadContextItem {
  seq: number
  senderLabel: string
  explicitId?: string
  explicitCreatedAt?: string
  text: string
}

function parseUnreadContextEntries(block: string): ParsedUnreadContextItem[] {
  const headers: Array<{ index: number; bodyStart: number; seq: number; bracketRest: string }> = []
  for (const match of block.matchAll(UNREAD_CONTEXT_ENTRY_HEADER_REGEX)) {
    if (match.index === undefined) continue
    const seq = Number.parseInt(match[1], 10)
    if (!Number.isSafeInteger(seq) || seq <= 0) continue
    headers.push({
      index: match.index,
      bodyStart: match.index + match[0].length,
      seq,
      bracketRest: match[2].trim(),
    })
  }
  const items: ParsedUnreadContextItem[] = []
  for (let index = 0; index < headers.length; index++) {
    const current = headers[index]
    const bodyEnd = index + 1 < headers.length ? headers[index + 1].index : block.length
    const text = block.slice(current.bodyStart, bodyEnd).trim()
    if (!text) continue

    const segments = current.bracketRest.split('|').map((seg) => seg.trim()).filter(Boolean)
    const senderLabel = segments[0] ?? ''
    if (!senderLabel) continue
    let explicitId: string | undefined
    let explicitCreatedAt: string | undefined
    for (let s = 1; s < segments.length; s++) {
      const seg = segments[s]
      if (seg.startsWith('id:')) {
        const rawId = seg.slice(3).trim().toLowerCase()
        if (z.uuid().safeParse(rawId).success) explicitId = rawId
      } else if (seg.startsWith('at:')) {
        const rawAt = seg.slice(3).trim()
        if (z.iso.datetime().safeParse(rawAt).success) explicitCreatedAt = rawAt
      }
    }
    items.push({
      seq: current.seq,
      senderLabel,
      ...(explicitId ? { explicitId } : {}),
      ...(explicitCreatedAt ? { explicitCreatedAt } : {}),
      text,
    })
  }
  return items
}

function extractTurnExplicitGroupPostInfo(
  groupId: GroupSessionId,
  parts: readonly ResponsePart[],
): { hasExplicitPost: boolean; postedMessageIds: string[] } {
  let hasExplicitPost = false
  const postedMessageIds: string[] = []
  for (const part of parts) {
    if (part.kind !== 'toolCall') continue
    if (!groupSessionToolMatches(part.toolCall.toolName, 'postToGroup')) continue
    if (part.toolCall.status !== 'completed') continue
    if (('success' in part.toolCall && part.toolCall.success === false) || ('error' in part.toolCall && Boolean(part.toolCall.error))) {
      continue
    }
    if (!('content' in part.toolCall) || !part.toolCall.content?.length) continue
    const firstText = part.toolCall.content.find((item): item is Extract<typeof item, { type: 'text' }> => item.type === 'text')?.text
    if (!firstText || firstText.length > 65_536) continue
    try {
      const parsed = JSON.parse(firstText) as Record<string, unknown>
      const result = parsed?.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
        ? parsed.result as Record<string, unknown>
        : undefined
      if (!result || result.groupId !== groupId) continue
      hasExplicitPost = true
      if (typeof result.messageId === 'string' && z.uuid().safeParse(result.messageId).success) {
        postedMessageIds.push(result.messageId)
      }
    } catch {
      // Ignore non-JSON tool output
    }
  }
  return { hasExplicitPost, postedMessageIds }
}

function deliveryRank(state: GroupDeliveryState): number {
  switch (state) {
    case 'replied':
    case 'listened':
      return 5
    case 'failed':
    case 'paused':
    case 'blocked':
    case 'uncertain':
      return 4
    case 'delivered':
      return 3
    case 'queued':
      return 2
    case 'dispatching':
      return 1
  }
}

function toValidIso(candidate: string | undefined, fallback: string): string {
  if (candidate && z.iso.datetime().safeParse(candidate).success) return candidate
  if (candidate) {
    const ms = Date.parse(candidate)
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  return fallback
}

function addDurationToIso(baseIso: string, durationMs: number | undefined): string {
  const baseMs = Date.parse(baseIso)
  if (!Number.isFinite(baseMs)) return baseIso
  const delta = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
    ? Math.round(durationMs)
    : 1_000
  return new Date(baseMs + delta).toISOString()
}

function senderIdentityKey(sender: GroupMessageSender): string {
  return sender.kind === 'session'
    ? `session:${sender.handle}`
    : `user:${sender.displayName.trim().toLowerCase()}`
}

function sameActor(a: GroupMessageSender, b: GroupMessageSender): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'session' && b.kind === 'session') return a.handle === b.handle
  if (a.kind === 'user' && b.kind === 'user') {
    return a.displayName.trim().toLowerCase() === b.displayName.trim().toLowerCase()
  }
  return false
}

function normalizeComparableText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim()
}

function collapseSingleLine(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, ' ').trim()
}

function textsMatchOrTruncated(existingText: string, candidateText: string): boolean {
  const a = normalizeComparableText(existingText)
  const b = normalizeComparableText(candidateText)
  if (!a || !b) return a === b
  if (a === b) return true
  if (a.endsWith('…') && a.length >= 32 && b.startsWith(a.slice(0, -1))) return true
  if (b.endsWith('…') && b.length >= 32 && a.startsWith(b.slice(0, -1))) return true
  const flatA = collapseSingleLine(a)
  const flatB = collapseSingleLine(b)
  if (flatA === flatB) return true
  if (flatA.endsWith('…') && flatA.length >= 32 && flatB.startsWith(flatA.slice(0, -1))) return true
  if (flatB.endsWith('…') && flatB.length >= 32 && flatA.startsWith(flatB.slice(0, -1))) return true
  return false
}

function textsMatchOrContextExcerpt(realText: string, excerptText: string): boolean {
  if (textsMatchOrTruncated(realText, excerptText)) return true
  const normReal = normalizeComparableText(realText)
  const normExcerpt = normalizeComparableText(excerptText)
  if (!normReal || !normExcerpt) return false
  const firstLineReal = normReal.split('\n')[0]?.trim() ?? ''
  if (firstLineReal && firstLineReal === normExcerpt) return true
  if (normReal.startsWith(normExcerpt)) return true
  return false
}

function resolveSenderFromLabel(
  senderLabel: string,
  participants: readonly GroupSessionParticipant[],
  fallbackParticipant: GroupSessionParticipant,
  fallbackTaskId: string,
): GroupMessageSender {
  const sessionMatch = SESSION_SENDER_LABEL_REGEX.exec(senderLabel.trim())
  if (sessionMatch) {
    const handle = sessionMatch[1].toLowerCase()
    const rawLabel = sessionMatch[2].replace(/\s*—\s*You$/i, '').trim()
    const matched = participants.find((item) => item.handle === handle)
    if (matched) {
      return {
        kind: 'session',
        handle: matched.handle,
        label: (rawLabel || matched.labelSnapshot).slice(0, 200),
        taskId: matched.taskId,
        target: structuredClone(matched.target),
      }
    }
    return {
      kind: 'session',
      handle,
      label: (rawLabel || handle).slice(0, 200),
      taskId: fallbackTaskId,
      target: structuredClone(fallbackParticipant.target),
    }
  }

  const userMatch = USER_SENDER_LABEL_REGEX.exec(senderLabel.trim())
  if (userMatch) {
    return {
      kind: 'user',
      displayName: (userMatch[1].trim() || 'User').slice(0, 120),
    }
  }

  return {
    kind: 'user',
    displayName: (senderLabel.trim() || 'User').slice(0, 120),
  }
}

function extractTurnEmbeddedImages(
  groupId: GroupSessionId,
  seq: number,
  turn: { message: Pick<Message, 'attachments'> },
): ChatImageAttachment[] {
  const attachments = turn.message.attachments ?? []
  const extracted: ChatImageAttachment[] = []
  for (let index = 0; index < attachments.length && extracted.length < 4; index++) {
    const attachment = attachments[index]
    if (attachment.type !== 'embeddedResource') continue
    const contentType = typeof attachment.contentType === 'string'
      ? attachment.contentType.split(';')[0].trim().toLowerCase()
      : undefined
    const valid = chatImageContentSchema.safeParse({
      mimeType: contentType,
      data: attachment.data,
    })
    if (!valid.success) continue
    const meta = '_meta' in attachment && attachment._meta && typeof attachment._meta === 'object'
      ? attachment._meta as Record<string, unknown>
      : undefined
    const rawMetaId = typeof meta?.taskcontinuumImageId === 'string' && z.uuid().safeParse(meta.taskcontinuumImageId).success
      ? meta.taskcontinuumImageId
      : deterministicGroupUuid(`${groupId}:seq:${seq}:img:${index}`)
    const name = typeof attachment.label === 'string' && attachment.label.trim()
      ? attachment.label.trim().slice(0, 200)
      : `Image ${index + 1}`
    extracted.push({
      id: rawMetaId,
      name,
      mimeType: valid.data.mimeType,
      data: valid.data.data,
    })
  }
  return extracted
}

function mergeDeliveryPair(left: GroupMessageDelivery, right: GroupMessageDelivery): GroupMessageDelivery {
  const leftRank = deliveryRank(left.state)
  const rightRank = deliveryRank(right.state)
  if (rightRank > leftRank) {
    return {
      ...structuredClone(right),
      explicitPost: Boolean(left.explicitPost || right.explicitPost) || undefined,
    }
  }
  if (leftRank > rightRank) {
    return {
      ...structuredClone(left),
      explicitPost: Boolean(left.explicitPost || right.explicitPost) || undefined,
    }
  }
  const preferRight = Date.parse(right.updatedAt) > Date.parse(left.updatedAt)
  const chosen = preferRight ? right : left
  const fallback = preferRight ? left : right
  return {
    ...structuredClone(chosen),
    turnId: chosen.turnId ?? fallback.turnId,
    reason: chosen.reason ?? fallback.reason,
    explicitPost: Boolean(left.explicitPost || right.explicitPost) || undefined,
  }
}

function mergeDeliveries(
  existing: readonly GroupMessageDelivery[],
  incoming: readonly GroupMessageDelivery[],
): GroupMessageDelivery[] {
  const byHandle = new Map<string, GroupMessageDelivery>()
  for (const item of existing) {
    byHandle.set(item.handle, structuredClone(item))
  }
  for (const item of incoming) {
    const prior = byHandle.get(item.handle)
    byHandle.set(item.handle, prior ? mergeDeliveryPair(prior, item) : structuredClone(item))
  }
  return [...byHandle.values()].slice(0, GROUP_SESSION_LIMITS.maxParticipants)
}

function deliveriesOverlap(
  left: readonly GroupMessageDelivery[],
  right: readonly GroupMessageDelivery[],
): boolean {
  if (!left.length || !right.length) return false
  const leftIds = new Set<string>()
  for (const d of left) {
    leftIds.add(d.messageId)
    if (d.turnId) leftIds.add(d.turnId)
  }
  for (const d of right) {
    if (leftIds.has(d.messageId) || (d.turnId && leftIds.has(d.turnId))) {
      return true
    }
  }
  return false
}

function isLegacySyntheticContextMessage(groupId: GroupSessionId, msg: GroupSessionMessage): boolean {
  if (msg.deliveries.length > 0 || msg.images?.length) return false
  if (msg.sender.kind === 'session' && msg.sender.sourceTurnId) return false
  if (msg.sender.kind === 'user' && (msg.sender.clientId || msg.sender.machineName)) return false
  const actorKey = senderIdentityKey(msg.sender)
  const normText = normalizeComparableText(msg.text)
  if (msg.id === deterministicGroupUuid(`${groupId}:context:${actorKey}:${normText}`)) {
    return true
  }
  for (let s = 1; s <= GROUP_SESSION_LIMITS.maxMessagesPerGroup; s++) {
    if (
      msg.id === deterministicGroupUuid(`${groupId}:context:seq:${s}:${actorKey}:${normText}`)
      || msg.id === deterministicGroupUuid(`${groupId}:context-seq:${s}:${actorKey}`)
    ) {
      return true
    }
  }
  return false
}

function isSyntheticRehydratedId(groupId: GroupSessionId, msg: GroupSessionMessage): boolean {
  const actorKey = senderIdentityKey(msg.sender)
  const legacyKey = `${actorKey}:${normalizeComparableText(msg.text)}:${(msg.images ?? []).map((i) => i.id).join(',')}`
  const seqLegacyKey = `seq:${msg.seq}:${legacyKey}`
  return msg.id === deterministicGroupUuid(`${groupId}:rehydrated-seq:${msg.seq}:${actorKey}`)
    || msg.id === deterministicGroupUuid(`${groupId}:legacy-env:${legacyKey}`)
    || msg.id === deterministicGroupUuid(`${groupId}:legacy-env:${seqLegacyKey}`)
    || isLegacySyntheticContextMessage(groupId, msg)
}

function compareChronologicalTieBreak(a: GroupSessionMessage, b: GroupSessionMessage): number {
  const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt)
  if (timeDiff !== 0) return timeDiff
  if (a.seq !== b.seq) return a.seq - b.seq
  if (a.sender.kind !== b.sender.kind) return a.sender.kind === 'user' ? -1 : 1
  return a.id.localeCompare(b.id)
}

function orderGroupMessagesCausallyAndChronologically(
  messages: readonly GroupSessionMessage[],
  extraEdges: ReadonlyArray<readonly [string, string]>,
): GroupSessionMessage[] {
  const n = messages.length
  if (n <= 1) return [...messages]

  const indexById = new Map<string, number>()
  for (let i = 0; i < n; i++) {
    indexById.set(messages[i].id, i)
  }

  const adj = Array.from({ length: n }, () => new Set<number>())
  const inDegree = new Array<number>(n).fill(0)

  const canReach = (start: number, goal: number): boolean => {
    if (start === goal) return true
    const stack = [start]
    const visited = new Set<number>([start])
    while (stack.length > 0) {
      const cur = stack.pop()!
      for (const nxt of adj[cur]) {
        if (nxt === goal) return true
        if (!visited.has(nxt)) {
          visited.add(nxt)
          stack.push(nxt)
        }
      }
    }
    return false
  }

  const addCausalEdge = (fromIdx: number, toIdx: number): void => {
    if (fromIdx === toIdx || adj[fromIdx].has(toIdx)) return
    if (canReach(toIdx, fromIdx)) return
    adj[fromIdx].add(toIdx)
    inDegree[toIdx]++
  }

  // Every agent reply with sourceTurnId must appear after the prompt message that dispatched that turn.
  for (let replyIdx = 0; replyIdx < n; replyIdx++) {
    const msg = messages[replyIdx]
    const sourceTurnId = msg.sender.kind === 'session' ? msg.sender.sourceTurnId : undefined
    if (!sourceTurnId) continue
    for (let promptIdx = 0; promptIdx < n; promptIdx++) {
      if (promptIdx === replyIdx) continue
      const candidatePrompt = messages[promptIdx]
      if (candidatePrompt.deliveries.some((d) => d.turnId === sourceTurnId || d.messageId === sourceTurnId)) {
        addCausalEdge(promptIdx, replyIdx)
      }
    }
  }

  for (const [beforeId, afterId] of extraEdges) {
    const fromIdx = indexById.get(beforeId)
    const toIdx = indexById.get(afterId)
    if (fromIdx !== undefined && toIdx !== undefined) {
      addCausalEdge(fromIdx, toIdx)
    }
  }

  const ready: number[] = []
  for (let i = 0; i < n; i++) {
    if (inDegree[i] === 0) ready.push(i)
  }

  const ordered: GroupSessionMessage[] = []
  const emitted = new Set<number>()
  while (ready.length > 0) {
    let bestPos = 0
    for (let i = 1; i < ready.length; i++) {
      if (compareChronologicalTieBreak(messages[ready[i]], messages[ready[bestPos]]) < 0) {
        bestPos = i
      }
    }
    const chosen = ready[bestPos]
    ready.splice(bestPos, 1)
    if (emitted.has(chosen)) continue
    emitted.add(chosen)
    ordered.push(messages[chosen])
    for (const nxt of adj[chosen]) {
      inDegree[nxt]--
      if (inDegree[nxt] === 0) {
        ready.push(nxt)
      }
    }
  }

  if (ordered.length < n) {
    const remaining = messages
      .map((_, idx) => idx)
      .filter((idx) => !emitted.has(idx))
      .sort((a, b) => compareChronologicalTieBreak(messages[a], messages[b]))
    for (const idx of remaining) {
      ordered.push(messages[idx])
    }
  }

  return ordered
}

interface RehydratedEnvelopeEntry {
  id: string
  hasExplicitId: boolean
  seq: number
  createdAt: string
  sender: GroupMessageSender
  text: string
  images: ChatImageAttachment[]
  deliveries: GroupMessageDelivery[]
}

interface VerifiedContextEntry {
  explicitId: string
  seq: number
  explicitCreatedAt: string
  sender: GroupMessageSender
  text: string
}

interface AgentReplyCandidate {
  parentMessageId: string
  parentSeq: number
  participant: GroupSessionParticipant
  turnId: string
  turnStartedAt: string
  replyMessageId: string
  text: string
  createdAt: string
  hasExplicitPost: boolean
  explicitPostMessageIds: string[]
}

export function reconcileGroupHistorySnapshot(
  group: GroupSessionRecord,
  peerMessageBatches: readonly (readonly GroupSessionMessage[])[],
  memberSnapshots: readonly MemberChatHistorySnapshot[],
  nowIso: string,
): GroupHistoryReconcileResult {
  const beforeMessageCount = group.messages.length
  const beforeSerialized = JSON.stringify({
    nextSeq: group.nextSeq,
    participants: group.participants.map((p) => ({ handle: p.handle, lastDeliveredSeq: p.lastDeliveredSeq })),
    messages: group.messages,
  })

  const envelopeById = new Map<string, RehydratedEnvelopeEntry>()
  const verifiedContextById = new Map<string, VerifiedContextEntry>()
  const replyCandidates: AgentReplyCandidate[] = []
  const seenReplyKeys = new Set<string>()
  const activeTargetsByKey = new Map<string, AgentHostTarget>()

  // ── 1. Extract envelopes, verified context entries, and agent replies from member AHP turns ──
  for (const snapshot of memberSnapshots) {
    const { participant } = snapshot
    const allTurns: Array<
      | { readonly active: false; readonly turn: Turn }
      | { readonly active: true; readonly turn: NonNullable<ChatState['activeTurn']> }
    > = [
      ...snapshot.turns.map((turn) => ({ active: false as const, turn })),
      ...(snapshot.activeTurn && !snapshot.turns.some((t) => t.id === snapshot.activeTurn!.id)
        ? [{ active: true as const, turn: snapshot.activeTurn }]
        : []),
    ]

    for (const entry of allTurns) {
      const { turn } = entry
      const parsed = parseGroupSingleTrackEnvelope(turn.message.text)
      if (!parsed || parsed.groupId !== group.id) continue

      const turnStartedAt = toValidIso(turn.startedAt, group.createdAt)

      if (parsed.unreadContextBlock) {
        for (const ctxItem of parseUnreadContextEntries(parsed.unreadContextBlock)) {
          if (ctxItem.seq >= parsed.seq) continue
          // Only rehydrate context references that carry BOTH a stable message UUID and original timestamp.
          // Legacy unverified context excerpts without identity/timestamp must never synthesize standalone messages.
          if (!ctxItem.explicitId || !ctxItem.explicitCreatedAt) continue
          const ctxSender = resolveSenderFromLabel(ctxItem.senderLabel, group.participants, participant, group.taskId)
          const existingCtx = verifiedContextById.get(ctxItem.explicitId)
          if (!existingCtx || ctxItem.text.length > existingCtx.text.length) {
            verifiedContextById.set(ctxItem.explicitId, {
              explicitId: ctxItem.explicitId,
              seq: ctxItem.seq,
              explicitCreatedAt: ctxItem.explicitCreatedAt,
              sender: ctxSender,
              text: ctxItem.text,
            })
          }
        }
      }

      const images = extractTurnEmbeddedImages(group.id, parsed.seq, turn)
      const cleanedBody = images.length > 0 && IMAGE_PLACEHOLDER_ONLY_REGEX.test(parsed.currentMessageText.trim())
        ? ''
        : parsed.currentMessageText
      const sender = resolveSenderFromLabel(parsed.senderLabel, group.participants, participant, group.taskId)
      const validTurnUuid = z.uuid().safeParse(turn.id).success ? turn.id : undefined
      const baseLegacyKey = `seq:${parsed.seq}:${senderIdentityKey(sender)}:${normalizeComparableText(cleanedBody)}:${images.map((i) => i.id).join(',')}`
      let envelopeId = parsed.messageId ?? deterministicGroupUuid(`${group.id}:legacy-env:${baseLegacyKey}`)
      if (!parsed.messageId) {
        const collision = envelopeById.get(envelopeId)
        if (collision?.deliveries.some((d) =>
          d.handle === participant.handle
          && (validTurnUuid ? d.turnId !== validTurnUuid : d.messageId !== turn.id),
        )) {
          envelopeId = deterministicGroupUuid(`${group.id}:legacy-env:${baseLegacyKey}:turn:${turn.id}`)
        }
      }

      let deliveryState: GroupDeliveryState
      let reason: string | undefined
      let updatedAt = turnStartedAt
      let hasExplicitPost = false

      if (entry.active) {
        deliveryState = 'delivered'
        activeTargetsByKey.set(agentHostKey(participant.target), structuredClone(participant.target))
      } else if (entry.turn.state === ('cancelled' as TurnState)) {
        deliveryState = 'failed'
        reason = 'Turn was cancelled on the member session.'
      } else if (entry.turn.state === ('error' as TurnState)) {
        deliveryState = 'failed'
        reason = 'Member session turn ended with an error.'
      } else {
        const explicitPostInfo = extractTurnExplicitGroupPostInfo(group.id, entry.turn.responseParts)
        hasExplicitPost = explicitPostInfo.hasExplicitPost
        const replyText = extractGroupTurnMarkdownReply(entry.turn.responseParts)
        const silent = !hasExplicitPost && (!replyText || isSilentGroupAck(replyText))
        deliveryState = silent ? 'listened' : 'replied'
        updatedAt = addDurationToIso(turnStartedAt, entry.turn.duration)
        if (!silent && replyText) {
          const replyKey = `${participant.handle}:${entry.turn.id}`
          if (!seenReplyKeys.has(replyKey)) {
            seenReplyKeys.add(replyKey)
            replyCandidates.push({
              parentMessageId: envelopeId,
              parentSeq: parsed.seq,
              participant: structuredClone(participant),
              turnId: turn.id,
              turnStartedAt,
              replyMessageId: deterministicGroupUuid(`${group.id}:${turn.id}:auto-reply`),
              text: replyText,
              createdAt: updatedAt,
              hasExplicitPost,
              explicitPostMessageIds: explicitPostInfo.postedMessageIds,
            })
          }
        }
      }

      const delivery: GroupMessageDelivery = {
        handle: participant.handle,
        taskId: participant.taskId,
        target: structuredClone(participant.target),
        messageId: validTurnUuid ?? deterministicGroupUuid(`${group.id}:msg:${envelopeId}:delivery:${participant.handle}`),
        state: deliveryState,
        ...(validTurnUuid ? { turnId: validTurnUuid } : {}),
        ...(reason ? { reason } : {}),
        ...(hasExplicitPost ? { explicitPost: true } : {}),
        updatedAt,
      }

      const existingEnv = envelopeById.get(envelopeId)
      if (!existingEnv) {
        envelopeById.set(envelopeId, {
          id: envelopeId,
          hasExplicitId: Boolean(parsed.messageId),
          seq: parsed.seq,
          createdAt: turnStartedAt,
          sender,
          text: cleanedBody,
          images,
          deliveries: [delivery],
        })
      } else {
        if (Date.parse(turnStartedAt) < Date.parse(existingEnv.createdAt)) {
          existingEnv.createdAt = turnStartedAt
        }
        if (!existingEnv.images.length && images.length > 0) {
          existingEnv.images = images
          if (IMAGE_PLACEHOLDER_ONLY_REGEX.test(existingEnv.text.trim())) {
            existingEnv.text = ''
          }
        }
        if (cleanedBody.length > existingEnv.text.length && !IMAGE_PLACEHOLDER_ONLY_REGEX.test(cleanedBody.trim())) {
          existingEnv.text = cleanedBody
        }
        existingEnv.deliveries = mergeDeliveries(existingEnv.deliveries, [delivery])
      }
    }
  }

  // ── 2. Merge peer batches (Layer 2) with local messages ──
  const merged: GroupSessionMessage[] = []
  for (const localMsg of group.messages) {
    const duplicate = merged.find((item) =>
      item.id === localMsg.id
      || deliveriesOverlap(item.deliveries, localMsg.deliveries),
    )
    if (duplicate) {
      if (isSyntheticRehydratedId(group.id, duplicate) && !isSyntheticRehydratedId(group.id, localMsg)) {
        duplicate.id = localMsg.id
        duplicate.sender = structuredClone(localMsg.sender)
      }
      duplicate.deliveries = mergeDeliveries(duplicate.deliveries, localMsg.deliveries)
      if (!duplicate.images?.length && localMsg.images?.length) {
        duplicate.images = structuredClone(localMsg.images)
      }
    } else {
      merged.push(structuredClone(localMsg))
    }
  }

  for (const batch of peerMessageBatches) {
    for (const incoming of batch) {
      const byId = merged.find((item) => item.id === incoming.id)
      if (byId) {
        if (byId.sender.kind === 'user' && incoming.sender.kind === 'user') {
          byId.sender = {
            ...byId.sender,
            ...(byId.sender.machineName ? {} : incoming.sender.machineName ? { machineName: incoming.sender.machineName } : {}),
            ...(byId.sender.clientId ? {} : incoming.sender.clientId ? { clientId: incoming.sender.clientId } : {}),
          }
        }
        byId.deliveries = mergeDeliveries(byId.deliveries, incoming.deliveries)
        if (!byId.images?.length && incoming.images?.length) {
          byId.images = structuredClone(incoming.images)
          if (IMAGE_PLACEHOLDER_ONLY_REGEX.test(byId.text.trim()) && !incoming.text.trim()) {
            byId.text = ''
          }
        }
        if (incoming.text.length > byId.text.length && textsMatchOrTruncated(byId.text, incoming.text)) {
          byId.text = incoming.text
        }
        continue
      }

      const incomingSourceTurnId = incoming.sender.kind === 'session' ? incoming.sender.sourceTurnId : undefined
      if (incomingSourceTurnId) {
        const byTurn = merged.find(
          (item) => item.sender.kind === 'session' && item.sender.sourceTurnId === incomingSourceTurnId,
        )
        if (byTurn) {
          byTurn.id = incoming.id
          byTurn.seq = incoming.seq
          byTurn.createdAt = incoming.createdAt
          byTurn.sender = structuredClone(incoming.sender)
          byTurn.text = incoming.text
          if (incoming.images?.length) byTurn.images = structuredClone(incoming.images)
          byTurn.mentions = [...incoming.mentions]
          byTurn.hop = incoming.hop
          byTurn.deliveries = mergeDeliveries(byTurn.deliveries, incoming.deliveries)
          continue
        }
      }

      const syntheticMatch = merged.find((item) =>
        deliveriesOverlap(item.deliveries, incoming.deliveries)
        || (
          isSyntheticRehydratedId(group.id, item)
          && item.seq === incoming.seq
          && sameActor(item.sender, incoming.sender)
          && (
            textsMatchOrTruncated(item.text, incoming.text)
            || (!incoming.text.trim() && IMAGE_PLACEHOLDER_ONLY_REGEX.test(item.text.trim()))
            || (Boolean(item.images?.length) && Boolean(incoming.images?.length))
          )
        ),
      )
      if (syntheticMatch) {
        syntheticMatch.id = incoming.id
        syntheticMatch.createdAt = incoming.createdAt
        syntheticMatch.sender = structuredClone(incoming.sender)
        syntheticMatch.text = incoming.text
        if (incoming.images?.length) {
          syntheticMatch.images = structuredClone(incoming.images)
        }
        syntheticMatch.mentions = [...incoming.mentions]
        syntheticMatch.hop = incoming.hop
        syntheticMatch.deliveries = mergeDeliveries(incoming.deliveries, syntheticMatch.deliveries)
        continue
      }

      const parsed = groupSessionMessageSchema.safeParse(incoming)
      if (parsed.success) {
        merged.push(parsed.data)
      }
    }
  }

  // ── 3. Merge Layer 1 reconstructed envelopes into merged list (keyed by stable ID, never seq!) ──
  const sortedEnvelopes = [...envelopeById.values()].sort((a, b) =>
    (a.seq - b.seq) || (Date.parse(a.createdAt) - Date.parse(b.createdAt)) || a.id.localeCompare(b.id),
  )
  for (const env of sortedEnvelopes) {
    const existing = merged.find((item) =>
      item.id === env.id
      || deliveriesOverlap(item.deliveries, env.deliveries)
      || (
        !env.hasExplicitId
        && env.sender.kind === 'session'
        && item.sender.kind === 'session'
        && !item.sender.sourceTurnId
        && item.sender.handle === env.sender.handle
        && item.seq === env.seq
        && textsMatchOrTruncated(item.text, env.text)
      ),
    )

    if (existing) {
      if (env.hasExplicitId && isSyntheticRehydratedId(group.id, existing)) {
        existing.id = env.id
      }
      existing.deliveries = mergeDeliveries(existing.deliveries, env.deliveries)
      if (!existing.images?.length && env.images.length > 0) {
        existing.images = structuredClone(env.images)
        if (!env.text.trim() && IMAGE_PLACEHOLDER_ONLY_REGEX.test(existing.text.trim())) {
          existing.text = ''
        }
      }
      if (env.text.length > existing.text.length && textsMatchOrTruncated(existing.text, env.text)) {
        existing.text = env.text
      }
      continue
    }

    const mentionResolution = extractGroupMentions(env.text, group.participants, {
      allowImplicitAll: env.sender.kind === 'user',
      excludeHandle: env.sender.kind === 'session' ? env.sender.handle : undefined,
    })
    const deliveredHandles = env.deliveries.map((d) => d.handle)
    const mentions = deliveredHandles.length > 0
      ? group.participants.map((p) => p.handle).filter((h) => deliveredHandles.includes(h))
      : mentionResolution.handles

    const candidateMessage = groupSessionMessageSchema.safeParse({
      id: env.id,
      seq: env.seq,
      createdAt: env.createdAt,
      sender: env.sender,
      text: env.text.slice(0, MAX_CHAT_TEXT_LENGTH),
      ...(env.images.length > 0 ? { images: env.images } : {}),
      mentions,
      hop: env.sender.kind === 'user' ? 0 : 1,
      deliveries: env.deliveries,
    })
    if (candidateMessage.success) {
      merged.push(candidateMessage.data)
    }
  }

  // ── 3b. Self-heal any legacy synthetic context:* phantom duplicates already persisted in local/peer storage ──
  let prunedLegacyContextCount = 0
  if (merged.length > 1) {
    const legacyFlags = merged.map((msg) => isLegacySyntheticContextMessage(group.id, msg))
    if (legacyFlags.some(Boolean)) {
      const cleaned: GroupSessionMessage[] = []
      for (let i = 0; i < merged.length; i++) {
        const candidate = merged[i]
        if (legacyFlags[i]) {
          const shadowedByReal = merged.some((other, j) =>
            j !== i
            && !legacyFlags[j]
            && sameActor(other.sender, candidate.sender)
            && textsMatchOrContextExcerpt(other.text, candidate.text),
          )
          if (shadowedByReal) {
            prunedLegacyContextCount++
            continue
          }
        }
        cleaned.push(candidate)
      }
      merged.splice(0, merged.length, ...cleaned)
    }
  }

  // ── 4. Fill genuinely missing messages ONLY from verified Unread group context entries carrying stable ID + original timestamp ──
  const claimedReplyTurnIds = new Set<string>()
  const sortedContext = [...verifiedContextById.values()].sort((a, b) =>
    (Date.parse(a.explicitCreatedAt) - Date.parse(b.explicitCreatedAt)) || (a.seq - b.seq) || a.explicitId.localeCompare(b.explicitId),
  )
  for (const ctx of sortedContext) {
    const existingById = merged.find((item) => item.id === ctx.explicitId)
    if (existingById) {
      if (ctx.text.length > existingById.text.length && textsMatchOrTruncated(existingById.text, ctx.text)) {
        existingById.text = ctx.text.slice(0, MAX_CHAT_TEXT_LENGTH)
      }
      continue
    }

    const matchingReply = ctx.sender.kind === 'session'
      ? replyCandidates.find((cand) =>
          !claimedReplyTurnIds.has(cand.turnId)
          && (
            cand.explicitPostMessageIds.includes(ctx.explicitId)
            || (
              cand.participant.handle === (ctx.sender as Extract<GroupMessageSender, { kind: 'session' }>).handle
              && cand.parentSeq < ctx.seq
              && textsMatchOrContextExcerpt(cand.text, ctx.text)
            )
          ),
        )
      : undefined
    if (matchingReply) {
      claimedReplyTurnIds.add(matchingReply.turnId)
    }

    const effectiveText = matchingReply ? matchingReply.text : ctx.text
    const effectiveSender: GroupMessageSender = matchingReply
      ? {
          kind: 'session',
          handle: matchingReply.participant.handle,
          label: matchingReply.participant.labelSnapshot,
          taskId: matchingReply.participant.taskId,
          target: structuredClone(matchingReply.participant.target),
          sourceTurnId: matchingReply.turnId,
        }
      : ctx.sender
    const mentions = extractGroupMentions(effectiveText, group.participants, {
      allowImplicitAll: effectiveSender.kind === 'user',
      excludeHandle: effectiveSender.kind === 'session' ? effectiveSender.handle : undefined,
    }).handles

    const candidateMessage = groupSessionMessageSchema.safeParse({
      id: ctx.explicitId,
      seq: ctx.seq,
      createdAt: ctx.explicitCreatedAt,
      sender: effectiveSender,
      text: effectiveText.slice(0, MAX_CHAT_TEXT_LENGTH),
      mentions,
      hop: effectiveSender.kind === 'user' ? 0 : 1,
      deliveries: [],
    })
    if (candidateMessage.success) {
      merged.push(candidateMessage.data)
    }
  }

  // ── 5. Merge remaining non-silent agent replies from member AHP turns ──
  const extraCausalEdges: Array<readonly [string, string]> = []
  const envelopeSeqSet = new Set(sortedEnvelopes.map((e) => e.seq))
  const sortedReplies = [...replyCandidates].sort((a, b) =>
    (a.parentSeq - b.parentSeq) || (Date.parse(a.createdAt) - Date.parse(b.createdAt)),
  )
  for (const reply of sortedReplies) {
    if (claimedReplyTurnIds.has(reply.turnId)) continue

    // Link sourceTurnId onto any explicit post message produced by taskcontinuum_group_post during this turn.
    let foundExplicitPostInMerged = false
    for (const explicitMsgId of reply.explicitPostMessageIds) {
      const explicitMsg = merged.find((item) => item.id === explicitMsgId)
      if (explicitMsg) {
        foundExplicitPostInMerged = true
        if (explicitMsg.sender.kind === 'session' && !explicitMsg.sender.sourceTurnId) {
          explicitMsg.sender = {
            ...explicitMsg.sender,
            sourceTurnId: reply.turnId,
          }
        }
      }
    }
    if (foundExplicitPostInMerged) continue

    const parentMsg = merged.find((m) => m.id === reply.parentMessageId)
      ?? merged.find((m) => m.deliveries.some((d) => d.turnId === reply.turnId || d.messageId === reply.turnId))
      ?? merged.find((m) => m.seq === reply.parentSeq)

    const parentDelivery = parentMsg?.deliveries.find(
      (d) => d.handle === reply.participant.handle && (d.turnId === reply.turnId || d.messageId === reply.turnId),
    )
    if ((reply.hasExplicitPost || parentDelivery?.explicitPost) && merged.some((item) =>
      item.sender.kind === 'session'
      && item.sender.handle === reply.participant.handle
      && (item.sender.sourceTurnId === reply.turnId || (!item.sender.sourceTurnId && Date.parse(item.createdAt) >= Date.parse(reply.turnStartedAt))),
    )) {
      continue
    }

    const existingReply = merged.find((item) =>
      item.id === reply.replyMessageId
      || (item.sender.kind === 'session' && item.sender.sourceTurnId === reply.turnId)
      || (
        item.sender.kind === 'session'
        && !item.sender.sourceTurnId
        && item.sender.handle === reply.participant.handle
        && item.seq > reply.parentSeq
        && textsMatchOrTruncated(item.text, reply.text)
      ),
    )
    if (existingReply) {
      if (reply.text.length > existingReply.text.length && textsMatchOrTruncated(existingReply.text, reply.text)) {
        existingReply.text = reply.text.slice(0, MAX_CHAT_TEXT_LENGTH)
      }
      if (existingReply.sender.kind === 'session' && !existingReply.sender.sourceTurnId) {
        existingReply.sender = {
          ...existingReply.sender,
          sourceTurnId: reply.turnId,
        }
      }
      continue
    }

    const baseSeq = parentMsg?.seq ?? reply.parentSeq

    const occupiedSeqs = new Set(merged.map((m) => m.seq))
    let assignedSeq = baseSeq + 1
    while (occupiedSeqs.has(assignedSeq)) {
      const blocker = merged.find((m) => m.seq === assignedSeq)
      if (blocker && Date.parse(blocker.createdAt) > Date.parse(reply.createdAt)) {
        break
      }
      assignedSeq++
    }

    // If a subsequent envelope at seq > assignedSeq was minted in the same sequence gap (no envelope at assignedSeq),
    // that subsequent envelope was dispatched after this reply was already assigned `assignedSeq`; clamp synthetic duration accordingly.
    let effectiveCreatedAt = reply.createdAt
    if (!envelopeSeqSet.has(assignedSeq)) {
      const successorEnvelope = sortedEnvelopes.find(
        (env) => env.seq > assignedSeq && Date.parse(env.createdAt) >= Date.parse(reply.turnStartedAt),
      )
      if (successorEnvelope) {
        if (Date.parse(effectiveCreatedAt) > Date.parse(successorEnvelope.createdAt)) {
          effectiveCreatedAt = successorEnvelope.createdAt
        }
        extraCausalEdges.push([reply.replyMessageId, successorEnvelope.id])
      }
    }

    const mentions = extractGroupMentions(reply.text, group.participants, {
      allowImplicitAll: false,
      excludeHandle: reply.participant.handle,
    }).handles

    const candidateMessage = groupSessionMessageSchema.safeParse({
      id: reply.replyMessageId,
      seq: assignedSeq,
      createdAt: effectiveCreatedAt,
      sender: {
        kind: 'session',
        handle: reply.participant.handle,
        label: reply.participant.labelSnapshot,
        taskId: reply.participant.taskId,
        target: structuredClone(reply.participant.target),
        sourceTurnId: reply.turnId,
      },
      text: reply.text.slice(0, MAX_CHAT_TEXT_LENGTH),
      mentions,
      hop: Math.min(32, (parentMsg?.hop ?? 0) + 1),
      deliveries: [],
    })
    if (candidateMessage.success) {
      merged.push(candidateMessage.data)
    }
  }

  // ── 6. Causal + chronological ordering & monotonic seq assignment ──
  const ordered = orderGroupMessagesCausallyAndChronologically(merged, extraCausalEdges)
  const oldSeqById = new Map<string, number>(ordered.map((m) => [m.id, m.seq]))

  if (prunedLegacyContextCount > 0) {
    for (let i = 0; i < ordered.length; i++) {
      ordered[i].seq = i + 1
    }
  } else {
    let prevSeq = 0
    for (const item of ordered) {
      if (item.seq <= prevSeq) {
        item.seq = prevSeq + 1
      }
      prevSeq = item.seq
    }
  }

  if (ordered.length > GROUP_SESSION_LIMITS.maxMessagesPerGroup) {
    ordered.splice(0, ordered.length - GROUP_SESSION_LIMITS.maxMessagesPerGroup)
  }

  group.messages = ordered
  const highestSeq = ordered.at(-1)?.seq ?? 0
  group.nextSeq = prunedLegacyContextCount > 0
    ? highestSeq + 1
    : Math.max(group.nextSeq, highestSeq + 1)

  for (const member of group.participants) {
    let maxMemberSeq = prunedLegacyContextCount > 0
      ? 0
      : member.lastDeliveredSeq
    if (prunedLegacyContextCount > 0 && member.lastDeliveredSeq > 0) {
      for (const msg of ordered) {
        const priorSeq = oldSeqById.get(msg.id) ?? msg.seq
        if (priorSeq <= member.lastDeliveredSeq) {
          maxMemberSeq = Math.max(maxMemberSeq, msg.seq)
        }
      }
    }
    for (const msg of ordered) {
      if (msg.sender.kind === 'session' && msg.sender.handle === member.handle) {
        maxMemberSeq = Math.max(maxMemberSeq, msg.seq)
      }
      for (const delivery of msg.deliveries) {
        if (delivery.handle === member.handle && (
          delivery.state === 'delivered'
          || delivery.state === 'queued'
          || delivery.state === 'replied'
          || delivery.state === 'listened'
        )) {
          maxMemberSeq = Math.max(maxMemberSeq, msg.seq)
        }
      }
    }
    member.lastDeliveredSeq = maxMemberSeq
  }

  const latestMessageTime = ordered.at(-1)?.createdAt
  if (latestMessageTime && Date.parse(latestMessageTime) > Date.parse(group.updatedAt)) {
    group.updatedAt = latestMessageTime
  } else if (ordered.length !== beforeMessageCount) {
    group.updatedAt = nowIso
  }

  const afterSerialized = JSON.stringify({
    nextSeq: group.nextSeq,
    participants: group.participants.map((p) => ({ handle: p.handle, lastDeliveredSeq: p.lastDeliveredSeq })),
    messages: group.messages,
  })

  return {
    changed: beforeSerialized !== afterSerialized,
    activeTargets: [...activeTargetsByKey.values()],
  }
}
