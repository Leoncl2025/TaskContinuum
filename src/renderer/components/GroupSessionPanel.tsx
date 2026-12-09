import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, MutableRefObject, RefObject } from 'react'
import { createPortal } from 'react-dom'
import { agentHostKey, agentProviderIcon, agentProviderLabel } from '../../shared/agentHost'
import { CHAT_IMAGE_TYPES } from '../../shared/chatAttachments'
import type { ChatImageAttachment } from '../../shared/chatAttachments'
import {
  extractGroupMentions,
  GROUP_SESSION_LIMITS,
  normalizeGroupAgentReply,
} from '../../shared/groupSessions'
import type {
  GroupDeliveryState,
  GroupMessageDelivery,
  GroupSessionId,
  GroupSessionMessage,
  GroupSessionParticipant,
  GroupSessionRecord,
  ResumeGroupDeliveryRequest,
  SendGroupMessageRequest,
} from '../../shared/groupSessions'
import type { TaskRecord } from '../../shared/tasks'
import { ChatLinkActiveContext, ChatLinkTargetContext } from '../chat/chatLinkContext'
import { copyMarkdownSelection } from '../chat/copyMarkdownSelection'
import type { LinkedSessionReference } from '../chat/messageOrigin'
import { sessionBindingKey } from '../chat/sessionBindings'
import type { SessionBinding } from '../chat/sessionBindings'
import { formatChatTimestamp, formatExactTurnDateTime } from '../chat/turnTime'
import { useChatImageInput } from '../chat/useChatImageInput'
import type { SplitDirection } from '../layout'
import { machineLabel, useMachineAliases } from '../machineAliases'
import { useUserProfile } from '../userProfile'
import { ChatImages, ChatImageStatus } from './ChatImages'
import { ChatMarkdown } from './ChatMarkdown'
import { Dialog, Icon, IconButton } from './Primitives'

interface GroupSessionPanelProps {
  readonly task: TaskRecord
  readonly group: GroupSessionRecord
  readonly paneSlot?: 'single' | 'primary' | 'secondary'
  readonly splitOrientation?: 'horizontal' | 'vertical'
  readonly minimalHeader?: boolean
  readonly closeLabel?: string
  readonly hideClose?: boolean
  readonly initialDraft?: string
  readonly restoredDraft?: { readonly nonce: number; readonly text: string }
  readonly headerTarget?: HTMLElement | null
  readonly linkedSessions?: readonly LinkedSessionReference[]
  readonly visible?: boolean
  readonly active?: boolean
  readonly connectionRevision?: number
  readonly canSplitMore?: boolean
  readonly panelKey?: string
  onSyncHistory?(groupId: GroupSessionId): Promise<GroupSessionRecord | null>
  onRename?(title: string): Promise<unknown>
  onManageMembers?(): void
  onDeleteGroup?(): void
  onSendMessage(request: SendGroupMessageRequest): Promise<GroupSessionRecord>
  onResumeDelivery(request: ResumeGroupDeliveryRequest): Promise<GroupSessionRecord>
  onSelectLinkedSession?(taskId: string, binding: SessionBinding): void
  onSplitSession?(direction: SplitDirection, taskId: string, sessionKey: string): void
  onSplitRight?(): void
  onSplitDown?(): void
  onToggleSplitOrientation?(): void
  onSwapSplit?(): void
  onActivatePane?(): void
  onHeaderContextMenu?(
    anchor: { x: number; y: number },
    getDraft: () => string,
    clearDraft: (snapshot: string) => void,
    beginRename?: () => void,
  ): void
  onDraftChange?(draft: string): void
  onSessions?(): void
  onClose(): void
  onBusy?(busy: boolean, panelKey?: string): void
}

function deliveryStatusMeta(state: GroupDeliveryState): { icon: string; label: string; spinning?: boolean; actionable?: boolean } {
  switch (state) {
    case 'dispatching':
      return { icon: 'loading', label: 'Sending…', spinning: true }
    case 'queued':
      return { icon: 'watch', label: 'Queued' }
    case 'delivered':
      return { icon: 'loading', label: 'Responding…', spinning: true }
    case 'replied':
      return { icon: 'check', label: 'Replied' }
    case 'listened':
      return { icon: 'eye', label: 'Listened' }
    case 'paused':
      return { icon: 'debug-pause', label: 'Paused', actionable: true }
    case 'blocked':
      return { icon: 'shield', label: 'Blocked', actionable: true }
    case 'uncertain':
      return { icon: 'question', label: 'Uncertain', actionable: true }
    case 'failed':
      return { icon: 'warning', label: 'Failed', actionable: true }
  }
}

interface ActiveMentionCompletion {
  readonly query: string
  readonly startOffset: number
  readonly endOffset: number
}

const AGENT_AVATAR_TINT_COUNT = 6

function agentAvatarTintIndex(handle: string): number {
  let hash = 0
  for (let i = 0; i < handle.length; i += 1) {
    hash = ((hash << 5) - hash + handle.charCodeAt(i)) | 0
  }
  return Math.abs(hash) % AGENT_AVATAR_TINT_COUNT
}

function detectMentionCompletion(text: string, caretOffset: number): ActiveMentionCompletion | null {
  const before = text.slice(0, caretOffset)
  const match = /(?:^|[\s([{"'，。！？、：；])@([a-zA-Z0-9_-]{0,32})$/.exec(before)
  if (!match) return null
  const query = match[1].toLowerCase()
  const startOffset = caretOffset - query.length - 1
  return { query, startOffset, endOffset: caretOffset }
}

const GroupMessageItem = memo(function GroupMessageItem({
  message,
  groupId,
  active,
  aliases,
  linkedByTargetKey,
  resumingKey,
  onSelectLinkedSession,
  onResumeDelivery,
}: {
  readonly message: GroupSessionMessage
  readonly groupId: GroupSessionId
  readonly active: boolean
  readonly aliases: Readonly<Record<string, string>>
  readonly linkedByTargetKey: ReadonlyMap<string, LinkedSessionReference>
  readonly resumingKey: string | null
  readonly onSelectLinkedSession?: (taskId: string, binding: SessionBinding) => void
  readonly onResumeDelivery: (request: ResumeGroupDeliveryRequest) => void
}) {
  const timestamp = useMemo(() => {
    const ms = Date.parse(message.createdAt)
    if (!Number.isFinite(ms) || ms < 0) return undefined
    return {
      iso: message.createdAt,
      short: formatChatTimestamp(ms),
      tooltip: formatExactTurnDateTime(ms),
    }
  }, [message.createdAt])

  const sender = message.sender
  const cleanedMarkdown = useMemo(
    () => sender.kind === 'session' ? normalizeGroupAgentReply(message.text) : message.text,
    [sender.kind, message.text],
  )
  const retryableDeliveries = useMemo(
    () => message.deliveries.filter((d) => d.state === 'failed' || d.state === 'blocked' || d.state === 'uncertain'),
    [message.deliveries],
  )
  const distinctFailureReasons = useMemo(() => {
    const reasons = new Set<string>()
    for (const d of message.deliveries) {
      if ((d.state === 'failed' || d.state === 'blocked' || d.state === 'uncertain') && d.reason?.trim()) {
        reasons.add(d.reason.trim())
      }
    }
    return [...reasons]
  }, [message.deliveries])

  const deliveryNodes = message.deliveries.length > 0 && (
    <span className="group-turn-deliveries" aria-label="Member delivery status">
      {message.deliveries.map((delivery: GroupMessageDelivery) => {
        const meta = deliveryStatusMeta(delivery.state)
        const targetRef = linkedByTargetKey.get(agentHostKey(delivery.target))
        const itemKey = `${message.id}:${delivery.handle}`
        const isResuming = resumingKey === itemKey || resumingKey === `${message.id}:*`
        return (
          <span
            key={delivery.handle}
            className="group-delivery-pill"
            data-delivery-state={delivery.state}
            title={delivery.reason || `@${delivery.handle}: ${meta.label}`}
          >
            <Icon name={meta.icon} className={meta.spinning ? 'codicon-modifier-spin' : undefined} />
            {targetRef && onSelectLinkedSession ? (
              <button
                type="button"
                className="group-delivery-member-btn"
                title={`Open @${delivery.handle} (${targetRef.label})`}
                onClick={() => onSelectLinkedSession(targetRef.taskId, targetRef.binding)}
              >
                @{delivery.handle}
              </button>
            ) : (
              <span className="group-delivery-member-name">@{delivery.handle}</span>
            )}
            <span className="group-delivery-state-text">{meta.label}</span>
            {meta.actionable && (
              <button
                type="button"
                className="group-delivery-retry-btn"
                disabled={isResuming}
                onClick={() => onResumeDelivery({ groupId, messageId: message.id, handle: delivery.handle })}
              >
                {isResuming ? 'Sending…' : delivery.state === 'paused' ? 'Deliver' : 'Retry'}
              </button>
            )}
          </span>
        )
      })}
      {retryableDeliveries.length > 1 && (
        <button
          type="button"
          className="group-delivery-retry-btn"
          disabled={resumingKey === `${message.id}:*`}
          title={`Retry all ${retryableDeliveries.length} failed or blocked members`}
          onClick={() => {
            for (const d of retryableDeliveries) {
              onResumeDelivery({ groupId, messageId: message.id, handle: d.handle })
            }
          }}
        >
          {`Retry all (${retryableDeliveries.length})`}
        </button>
      )}
      {distinctFailureReasons.length > 0 && (
        <span className="muted" style={{ flexBasis: '100%', fontSize: '11px' }}>
          {distinctFailureReasons[0]}
        </span>
      )}
    </span>
  )

  if (sender.kind === 'user') {
    const initial = Array.from(sender.displayName.trim())[0]?.toUpperCase()
    return (
      <div data-turn-id={message.id} data-group-seq={message.seq}>
        <article className="message message-user">
          <header className="turn-header turn-header-user">
            <div className="turn-header-identity">
              <span className="turn-actor-avatar is-user" aria-hidden="true">
                {initial ?? <Icon name="account" />}
              </span>
              <strong className="turn-actor-name">{sender.displayName}</strong>
              {sender.machineName && (
                <span className="turn-machine-badge" title={sender.machineName}>
                  {machineLabel({ machineName: sender.machineName, clientId: sender.clientId }, aliases)}
                </span>
              )}
            </div>
          </header>
          {message.images && message.images.length > 0 && <ChatImages images={message.images} />}
          {message.text && <div className="message-text">{message.text}</div>}
        </article>
        {(deliveryNodes || timestamp) && (
          <div className="message-turn-meta message-turn-meta-user group-turn-meta-user">
            {deliveryNodes}
            {timestamp && <time dateTime={timestamp.iso} title={timestamp.tooltip}>{timestamp.short}</time>}
          </div>
        )}
      </div>
    )
  }

  const senderSessionRef = linkedByTargetKey.get(agentHostKey(sender.target))
  const displayLabel = senderSessionRef?.label ?? sender.label
  const ownerDisplay = machineLabel(sender.target.owner, aliases)
  const harnessIcon = agentProviderIcon(undefined, sender.target.sessionId)
  const harnessLabel = agentProviderLabel(undefined, sender.target.sessionId)

  return (
    <ChatLinkTargetContext.Provider value={sender.target}>
      <ChatLinkActiveContext.Provider value={active}>
        <div data-turn-id={message.id} data-group-seq={message.seq}>
          <article
            className="message message-assistant group-message-assistant"
            data-agent-tint={agentAvatarTintIndex(sender.handle)}
          >
            <span className="turn-actor-avatar is-assistant group-assistant-avatar" aria-hidden="true">
              <Icon name={harnessIcon} />
            </span>
            <div className="group-assistant-column">
              <header className="turn-header turn-header-assistant group-assistant-header">
                <strong className="turn-actor-name">{displayLabel}</strong>
                <span className="turn-machine-badge is-assistant" title={`${harnessLabel} @ ${sender.target.owner.machineName}`}>
                  {`${harnessLabel} · ${ownerDisplay}`}
                </span>
                <span className="group-assistant-handle-tag">@{sender.handle}</span>
                {timestamp && (
                  <time className="group-assistant-time" dateTime={timestamp.iso} title={timestamp.tooltip}>
                    {timestamp.short}
                  </time>
                )}
                {senderSessionRef && onSelectLinkedSession && (
                  <button
                    type="button"
                    className="group-open-session-link"
                    title={`Open ${displayLabel} 1-on-1 chat`}
                    onClick={() => onSelectLinkedSession(senderSessionRef.taskId, senderSessionRef.binding)}
                  >
                    <Icon name="go-to-file" />
                    <span>Open session</span>
                  </button>
                )}
              </header>
              <div className="group-assistant-bubble">
                <ChatMarkdown source={cleanedMarkdown} />
              </div>
              {deliveryNodes && (
                <div className="message-turn-meta message-turn-meta-assistant group-turn-meta-assistant">
                  {deliveryNodes}
                </div>
              )}
            </div>
          </article>
        </div>
      </ChatLinkActiveContext.Provider>
    </ChatLinkTargetContext.Provider>
  )
})

type GroupComposerCommand =
  | { readonly nonce: number; readonly kind: 'clear-if-matches'; readonly snapshot: string }
  | { readonly nonce: number; readonly kind: 'restore-failed'; readonly snapshot: string; readonly images: readonly ChatImageAttachment[] }

const EMPTY_GROUP_COMMANDS: readonly GroupComposerCommand[] = Object.freeze([])

interface GroupComposerDerivedState {
  readonly hasText: boolean
  readonly routingKey: string
  readonly completionKey: string
  readonly completion: ReturnType<typeof detectMentionCompletion>
  readonly recipients: ReturnType<typeof extractGroupMentions>
}

function computeGroupComposerDerived(
  text: string,
  caret: number,
  dismissedAt: number | null,
  participants: readonly GroupSessionParticipant[],
): GroupComposerDerivedState {
  const hasText = /\S/.test(text)
  const recipients = extractGroupMentions(text, participants, { allowImplicitAll: true })
  const routingKey = `${recipients.explicit ? 1 : 0}:${recipients.mentionedAll ? 1 : 0}:${recipients.handles.join(',')}`
  const detected = detectMentionCompletion(text, caret)
  const completion = detected && dismissedAt !== detected.startOffset ? detected : null
  const completionKey = completion ? `${completion.startOffset}:${completion.endOffset}:${completion.query}` : ''
  return { hasText, routingKey, completionKey, completion, recipients }
}

interface GroupSessionComposerProps {
  readonly liveDraftRef: MutableRefObject<string>
  readonly fileInputRef: RefObject<HTMLInputElement | null>
  readonly commands: readonly GroupComposerCommand[]
  readonly groupId: GroupSessionId
  readonly groupTitle: string
  readonly participants: readonly GroupSessionParticipant[]
  readonly activeMemberHandles: ReadonlySet<string>
  readonly linkedByTargetKey: ReadonlyMap<string, LinkedSessionReference>
  readonly aliases: Readonly<Record<string, string>>
  readonly active: boolean
  readonly sending: boolean
  readonly sendError: string | null
  readonly initialDraft: string
  readonly restoredDraft?: { readonly nonce: number; readonly text: string }
  readonly onDraftChange?: (draft: string) => void
  readonly onSelectLinkedSession?: (taskId: string, binding: SessionBinding) => void
  readonly onSubmit: (rawDraft: string, trimmedDraft: string, images: ChatImageAttachment[]) => boolean
  readonly onScrollToBottom: () => void
}

const GroupSessionComposer = memo(function GroupSessionComposer({
  liveDraftRef,
  fileInputRef,
  commands,
  groupId,
  groupTitle,
  participants,
  activeMemberHandles,
  linkedByTargetKey,
  aliases,
  active,
  sending,
  sendError,
  initialDraft,
  restoredDraft,
  onDraftChange,
  onSelectLinkedSession,
  onSubmit,
  onScrollToBottom,
}: GroupSessionComposerProps) {
  const [initialText] = useState(() => restoredDraft?.text ?? initialDraft)
  const draftRef = useRef(initialText)
  const isComposingRef = useRef(false)
  const caretOffsetRef = useRef(0)
  const dismissedAtRef = useRef<number | null>(null)
  const seenRestoredNonceRef = useRef<number | undefined>(restoredDraft?.nonce)
  const seenCommandNonceRef = useRef(0)
  const onDraftChangeRef = useRef(onDraftChange)
  const pendingIdleSyncRef = useRef<{ timer?: ReturnType<typeof setTimeout>; idle?: number; dirty: boolean }>({ dirty: false })

  const [derived, setDerived] = useState<GroupComposerDerivedState>(() =>
    computeGroupComposerDerived(initialText, 0, null, participants),
  )
  const derivedKeysRef = useRef({
    hasText: derived.hasText,
    routingKey: derived.routingKey,
    completionKey: derived.completionKey,
  })

  const [images, setImages] = useState<ChatImageAttachment[]>([])
  const [imagesGroupId, setImagesGroupId] = useState(groupId)
  if (imagesGroupId !== groupId) {
    setImagesGroupId(groupId)
    setImages([])
  }
  const [seenImageCmdNonce, setSeenImageCmdNonce] = useState(0)
  const newestGroupCmdNonce = commands.at(-1)?.nonce ?? 0
  if (newestGroupCmdNonce > seenImageCmdNonce) {
    setSeenImageCmdNonce(newestGroupCmdNonce)
    let nextImages = images
    let imagesMutated = false
    for (const cmd of commands) {
      if (cmd.nonce <= seenImageCmdNonce) continue
      if (cmd.kind === 'restore-failed' && cmd.images.length > 0) {
        const missing = cmd.images.filter((sent) => !nextImages.some((existing) => existing.id === sent.id))
        if (missing.length > 0) {
          nextImages = [...missing, ...nextImages]
          imagesMutated = true
        }
      }
    }
    if (imagesMutated) setImages(nextImages)
  }
  const imageInput = useChatImageInput(groupId, images, setImages, participants.length === 0)
  const [completionIndex, setCompletionIndex] = useState(0)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const cancelPendingDraftSync = useCallback(() => {
    const state = pendingIdleSyncRef.current
    if (state.timer !== undefined) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
    if (state.idle !== undefined && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(state.idle)
      state.idle = undefined
    }
    state.dirty = false
  }, [])

  const flushDraftSyncNow = useCallback((value: string) => {
    cancelPendingDraftSync()
    onDraftChangeRef.current?.(value)
  }, [cancelPendingDraftSync])

  const scheduleAsyncDraftSync = useCallback(() => {
    if (!onDraftChangeRef.current) return
    const state = pendingIdleSyncRef.current
    state.dirty = true
    if (state.timer !== undefined) clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      state.timer = undefined
      if (!state.dirty || isComposingRef.current) return
      state.dirty = false
      onDraftChangeRef.current?.(draftRef.current)
    }, 300)
  }, [])

  const recomputeDerivedIfChanged = useCallback((text: string, caret: number, dismissedAt: number | null) => {
    const next = computeGroupComposerDerived(text, caret, dismissedAt, participants)
    const prev = derivedKeysRef.current
    if (
      prev.hasText !== next.hasText
      || prev.routingKey !== next.routingKey
      || prev.completionKey !== next.completionKey
    ) {
      derivedKeysRef.current = {
        hasText: next.hasText,
        routingKey: next.routingKey,
        completionKey: next.completionKey,
      }
      setDerived(next)
    }
  }, [participants])

  useLayoutEffect(() => {
    onDraftChangeRef.current = onDraftChange
  }, [onDraftChange])

  useLayoutEffect(() => {
    recomputeDerivedIfChanged(draftRef.current, caretOffsetRef.current, dismissedAtRef.current)
  }, [participants, recomputeDerivedIfChanged])

  useLayoutEffect(() => {
    const applyExternalText = (next: string, nextCaret: number) => {
      draftRef.current = next
      liveDraftRef.current = next
      caretOffsetRef.current = nextCaret
      dismissedAtRef.current = null
      if (textareaRef.current && textareaRef.current.value !== next) {
        textareaRef.current.value = next
      }
      recomputeDerivedIfChanged(next, nextCaret, null)
      if (!isComposingRef.current) flushDraftSyncNow(next)
    }

    liveDraftRef.current = draftRef.current
    if (restoredDraft && restoredDraft.nonce !== seenRestoredNonceRef.current) {
      seenRestoredNonceRef.current = restoredDraft.nonce
      applyExternalText(restoredDraft.text, restoredDraft.text.length)
    }
    for (const cmd of commands) {
      if (cmd.nonce <= seenCommandNonceRef.current) continue
      seenCommandNonceRef.current = cmd.nonce
      if (cmd.kind === 'clear-if-matches') {
        if (draftRef.current === cmd.snapshot) applyExternalText('', 0)
      } else if (cmd.kind === 'restore-failed') {
        const cur = draftRef.current
        const next = cur ? (cmd.snapshot ? `${cmd.snapshot}\n${cur}` : cur) : cmd.snapshot
        applyExternalText(next, next.length)
      }
    }
  }, [restoredDraft, commands, liveDraftRef, recomputeDerivedIfChanged, flushDraftSyncNow])

  useEffect(() => {
    const syncState = pendingIdleSyncRef.current
    return () => {
      if (syncState.dirty) {
        onDraftChangeRef.current?.(draftRef.current)
      }
      cancelPendingDraftSync()
    }
  }, [cancelPendingDraftSync])

  const syncCaret = useCallback((nextCaret: number) => {
    if (caretOffsetRef.current === nextCaret) return
    caretOffsetRef.current = nextCaret
    recomputeDerivedIfChanged(draftRef.current, nextCaret, dismissedAtRef.current)
  }, [recomputeDerivedIfChanged])

  const applyProgrammaticDraft = useCallback((nextValue: string, nextCaret: number) => {
    draftRef.current = nextValue
    liveDraftRef.current = nextValue
    caretOffsetRef.current = nextCaret
    dismissedAtRef.current = null
    if (textareaRef.current) textareaRef.current.value = nextValue
    recomputeDerivedIfChanged(nextValue, nextCaret, null)
    flushDraftSyncNow(nextValue)
  }, [liveDraftRef, recomputeDerivedIfChanged, flushDraftSyncNow])

  const resolvedRecipients = derived.recipients
  const activeCompletion = derived.completion

  const completionCandidates = useMemo(() => {
    if (!activeCompletion) return []
    const q = activeCompletion.query
    const items: { handle: string; description: string }[] = []
    if ('all'.startsWith(q)) {
      items.push({ handle: 'all', description: `Explicitly prompt all ${participants.length} members` })
    }
    for (const member of participants) {
      if (!q || member.handle.includes(q) || member.labelSnapshot.toLowerCase().includes(q)) {
        const ref = linkedByTargetKey.get(agentHostKey(member.target))
        items.push({
          handle: member.handle,
          description: `${ref?.label ?? member.labelSnapshot} (${machineLabel(member.target.owner, aliases)})`,
        })
      }
    }
    return items
  }, [activeCompletion, participants, linkedByTargetKey, aliases])

  const clampedCompletionIndex = completionCandidates.length
    ? Math.min(completionIndex, completionCandidates.length - 1)
    : 0

  const applyMentionCandidate = useCallback((handle: string) => {
    if (!activeCompletion) return
    const current = textareaRef.current?.value ?? draftRef.current
    const prefix = current.slice(0, activeCompletion.startOffset)
    const suffix = current.slice(activeCompletion.endOffset)
    const inserted = `@${handle} `
    const nextText = `${prefix}${inserted}${suffix.replace(/^\s/, '')}`
    const nextPos = prefix.length + inserted.length
    applyProgrammaticDraft(nextText, nextPos)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(nextPos, nextPos)
    })
  }, [activeCompletion, applyProgrammaticDraft])

  const insertMentionChip = useCallback((handle: string) => {
    const token = `@${handle}`
    const current = textareaRef.current?.value ?? draftRef.current
    const el = textareaRef.current
    const next = current.trim().length === 0
      ? `${token} `
      : current.endsWith(' ') || current.endsWith('\n')
        ? `${current}${token} `
        : `${current} ${token} `
    applyProgrammaticDraft(next, next.length)
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(next.length, next.length)
    })
  }, [applyProgrammaticDraft])

  function trySubmit(): void {
    const rawDraft = textareaRef.current?.value ?? draftRef.current
    const trimmed = rawDraft.trim()
    if (!trimmed && images.length === 0) {
      onScrollToBottom()
      return
    }
    if (sending || imageInput.isReading() || participants.length === 0) return
    const imagesSnapshot = images
    if (!onSubmit(rawDraft, trimmed, imagesSnapshot)) return
    isComposingRef.current = false
    applyProgrammaticDraft('', 0)
    if (imagesSnapshot.length > 0) setImages([])
  }

  function handleComposerDragOver(event: ReactDragEvent<HTMLDivElement>): void {
    if (Array.from(event.dataTransfer.types).includes('Files')) {
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    }
  }

  function handleComposerDrop(event: ReactDragEvent<HTMLDivElement>): void {
    const files = Array.from(event.dataTransfer.files ?? []).filter((file) => file.type.startsWith('image/'))
    if (!files.length) return
    event.preventDefault()
    void imageInput.add(files)
  }

  function handleComposerKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>): void {
    if (event.nativeEvent.isComposing || isComposingRef.current) return
    if (completionCandidates.length > 0 && activeCompletion) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setCompletionIndex((idx) => (idx + 1) % completionCandidates.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setCompletionIndex((idx) => (idx - 1 + completionCandidates.length) % completionCandidates.length)
        return
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault()
        applyMentionCandidate(completionCandidates[clampedCompletionIndex].handle)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        dismissedAtRef.current = activeCompletion.startOffset
        recomputeDerivedIfChanged(draftRef.current, caretOffsetRef.current, activeCompletion.startOffset)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      trySubmit()
    }
  }

  return (
    <form className="composer-area" onSubmit={(event) => { event.preventDefault(); trySubmit() }}>
      <ChatImageStatus input={imageInput} />
      {sendError && <p className="copilot-error vscode-chat-notice" role="alert">{sendError}</p>}
      <div
        className="composer group-composer"
        onDragOver={handleComposerDragOver}
        onDrop={handleComposerDrop}
      >
        {completionCandidates.length > 0 && activeCompletion && (
          <div className="group-mention-menu" role="listbox" aria-label="Mention group member">
            {completionCandidates.map((candidate, index) => (
              <button
                key={candidate.handle}
                type="button"
                role="option"
                aria-selected={index === clampedCompletionIndex}
                className={`group-mention-option${index === clampedCompletionIndex ? ' is-active' : ''}`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  applyMentionCandidate(candidate.handle)
                }}
              >
                <strong>@{candidate.handle}</strong>
                <span>{candidate.description}</span>
              </button>
            ))}
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          aria-label="Image files"
          accept={CHAT_IMAGE_TYPES.join(',')}
          multiple
          hidden
          disabled={participants.length === 0}
          onChange={(event) => {
            const files = Array.from(event.target.files ?? [])
            event.target.value = ''
            void imageInput.add(files)
          }}
        />

        <ChatImages images={images} onRemove={imageInput.remove} disabled={participants.length === 0} />

        <textarea
          ref={textareaRef}
          id={active ? 'chat-composer' : undefined}
          aria-label={`Message group ${groupTitle}`}
          placeholder={`Message ${groupTitle}… (@handle to address specific sessions)`}
          rows={3}
          maxLength={GROUP_SESSION_LIMITS.maxInputMessageLength}
          defaultValue={initialText}
          spellCheck={false}
          disabled={participants.length === 0}
          onPaste={imageInput.paste}
          onCompositionStart={() => { isComposingRef.current = true }}
          onCompositionEnd={(event) => {
            isComposingRef.current = false
            const next = event.currentTarget.value
            const nextCaret = event.currentTarget.selectionStart ?? next.length
            draftRef.current = next
            liveDraftRef.current = next
            caretOffsetRef.current = nextCaret
            dismissedAtRef.current = null
            recomputeDerivedIfChanged(next, nextCaret, null)
            flushDraftSyncNow(next)
          }}
          onChange={(event) => {
            const next = event.target.value
            const nextCaret = event.target.selectionStart ?? next.length
            const composing = isComposingRef.current || Boolean((event.nativeEvent as InputEvent).isComposing)
            draftRef.current = next
            liveDraftRef.current = next
            caretOffsetRef.current = nextCaret
            dismissedAtRef.current = null
            recomputeDerivedIfChanged(next, nextCaret, null)
            if (!composing) scheduleAsyncDraftSync()
          }}
          onBlur={() => {
            if (pendingIdleSyncRef.current.dirty && !isComposingRef.current) {
              flushDraftSyncNow(draftRef.current)
            }
          }}
          onClick={(event) => syncCaret(event.currentTarget.selectionStart ?? 0)}
          onKeyUp={(event) => {
            if (!isComposingRef.current) syncCaret(event.currentTarget.selectionStart ?? 0)
          }}
          onKeyDown={handleComposerKeyDown}
        />

        <div className="composer-toolbar group-composer-toolbar">
          <div className="group-composer-routing-bar" aria-label="Insert @mention">
            <button
              type="button"
              className="group-mention-chip is-all"
              data-targeted={resolvedRecipients.explicit && resolvedRecipients.mentionedAll || undefined}
              onClick={() => insertMentionChip('all')}
              title="Insert @all (explicitly ask every member to respond)"
            >
              @all
            </button>
            {participants.map((member) => {
              const ref = linkedByTargetKey.get(agentHostKey(member.target))
              const isBusy = activeMemberHandles.has(member.handle)
              const isExplicitTarget = resolvedRecipients.explicit && resolvedRecipients.handles.includes(member.handle)
              return (
                <button
                  key={member.handle}
                  type="button"
                  className="group-mention-chip"
                  data-targeted={isExplicitTarget || undefined}
                  data-busy={isBusy || undefined}
                  onClick={(event) => {
                    if (event.altKey && ref && onSelectLinkedSession) {
                      onSelectLinkedSession(ref.taskId, ref.binding)
                    } else {
                      insertMentionChip(member.handle)
                    }
                  }}
                  title={`Insert @${member.handle} (${ref?.label ?? member.labelSnapshot}) · Alt+Click to open session`}
                >
                  {isBusy && <span className="group-chip-busy-dot" aria-hidden="true" />}
                  <span>@{member.handle}</span>
                </button>
              )
            })}
          </div>

          <div className="composer-submit-actions">
            <span className="group-routing-preview" aria-live="polite">
              {resolvedRecipients.explicit ? (
                resolvedRecipients.mentionedAll
                  ? `Ask all ${resolvedRecipients.handles.length}`
                  : `To ${resolvedRecipients.handles.map((h) => `@${h}`).join(', ')}`
              ) : resolvedRecipients.handles.length > 0 ? (
                'All listen · optional reply'
              ) : (
                'No recipients'
              )}
            </span>
            <button
              type="submit"
              className="send-button"
              aria-label={`Send to ${groupTitle}`}
              title={`Send to ${groupTitle} (Enter)`}
              disabled={sending || imageInput.reading || (!derived.hasText && images.length === 0) || resolvedRecipients.handles.length === 0}
            >
              <Icon name="arrow-up" />
            </button>
          </div>
        </div>
      </div>
    </form>
  )
})

export function GroupSessionPanel({
  task,
  group,
  paneSlot = 'single',
  splitOrientation = 'horizontal',
  minimalHeader = false,
  closeLabel = 'Hide chat panel',
  hideClose = false,
  initialDraft = '',
  restoredDraft,
  headerTarget,
  linkedSessions = [],
  visible = true,
  active = true,
  connectionRevision = 0,
  canSplitMore = false,
  panelKey,
  onSyncHistory,
  onRename,
  onManageMembers,
  onDeleteGroup,
  onSendMessage,
  onResumeDelivery,
  onSelectLinkedSession,
  onSplitSession,
  onSplitRight,
  onSplitDown,
  onToggleSplitOrientation,
  onSwapSplit,
  onActivatePane,
  onHeaderContextMenu,
  onDraftChange,
  onSessions,
  onClose,
  onBusy,
}: GroupSessionPanelProps) {
  const aliases = useMachineAliases()
  const userProfile = useUserProfile()
  const liveDraftRef = useRef(restoredDraft?.text ?? initialDraft)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const currentGroupIdRef = useRef(group.id)
  useLayoutEffect(() => { currentGroupIdRef.current = group.id }, [group.id])
  const composerNonceRef = useRef(0)
  const [composerCommands, setComposerCommands] = useState<readonly GroupComposerCommand[]>(EMPTY_GROUP_COMMANDS)
  const dispatchComposerCommand = useCallback((
    payload:
      | { readonly kind: 'clear-if-matches'; readonly snapshot: string }
      | { readonly kind: 'restore-failed'; readonly snapshot: string; readonly images: readonly ChatImageAttachment[] },
  ) => {
    const nonce = ++composerNonceRef.current
    setComposerCommands((prior) => [...prior.slice(-7), { ...payload, nonce }])
  }, [])

  const [renaming, setRenaming] = useState(false)
  const [titleInput, setTitleInput] = useState(group.title)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [sending, setSending] = useState(false)
  const [resumingKey, setResumingKey] = useState<string | null>(null)
  const [syncingHistory, setSyncingHistory] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [unseenBelow, setUnseenBelow] = useState(false)

  const logRef = useRef<HTMLDivElement>(null)
  const logSizeRef = useRef({ width: 0, height: 0 })
  const lastScrollTopRef = useRef(0)
  const followingRef = useRef(true)
  const prevMessageCountRef = useRef(group.messages.length)

  const activeDeliveriesCount = useMemo(
    () => group.messages.reduce(
      (sum, msg) => sum + msg.deliveries.filter((d) => d.state === 'queued' || d.state === 'dispatching' || d.state === 'delivered').length,
      0,
    ),
    [group.messages],
  )

  useEffect(() => {
    onBusy?.(sending, panelKey)
    return () => { onBusy?.(false, panelKey) }
  }, [sending, onBusy, panelKey])

  const onSyncHistoryRef = useRef(onSyncHistory)
  useEffect(() => {
    onSyncHistoryRef.current = onSyncHistory
  }, [onSyncHistory])

  const triggerHistorySync = useCallback(async () => {
    const syncFn = onSyncHistoryRef.current ?? window.groupSessions?.syncHistory
    if (!syncFn) return
    setSyncingHistory(true)
    try {
      await syncFn(group.id)
    } catch {
      // Best-effort history sync; keep existing local transcript intact.
    } finally {
      setSyncingHistory(false)
    }
  }, [group.id])

  useEffect(() => {
    if (!visible) return
    void triggerHistorySync()
  }, [visible, group.id, connectionRevision, triggerHistorySync])

  useEffect(() => {
    const onStatusChanged = window.remoteVSCode?.gitSync?.onStatusChanged
    if (!visible || !onStatusChanged) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const unlisten = onStatusChanged(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        void triggerHistorySync()
      }, 1_200)
    })
    return () => {
      if (timer) clearTimeout(timer)
      unlisten()
    }
  }, [visible, triggerHistorySync])

  useEffect(() => {
    if (!visible || !active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'F5' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault()
        void triggerHistorySync()
      } else if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'u') {
        if (group.participants.length > 0) {
          event.preventDefault()
          fileInputRef.current?.click()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [visible, active, sending, group.participants.length, triggerHistorySync])

  useEffect(() => {
    const el = logRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    logSizeRef.current = { width: el.clientWidth, height: el.clientHeight }
    const observer = new ResizeObserver(() => {
      const wasFollowing = followingRef.current
      logSizeRef.current = { width: el.clientWidth, height: el.clientHeight }
      if (wasFollowing) {
        el.scrollTop = el.scrollHeight
        lastScrollTopRef.current = el.scrollTop
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const scrollSettleFrameRef = useRef<number | undefined>(undefined)
  const scrollToBottomAndFollow = useCallback(() => {
    followingRef.current = true
    setUnseenBelow(false)
    const syncBottom = () => {
      const el = logRef.current
      if (!el || !followingRef.current) return
      el.scrollTop = el.scrollHeight
      lastScrollTopRef.current = el.scrollTop
    }
    syncBottom()
    if (scrollSettleFrameRef.current !== undefined) cancelAnimationFrame(scrollSettleFrameRef.current)
    scrollSettleFrameRef.current = requestAnimationFrame(() => {
      syncBottom()
      scrollSettleFrameRef.current = requestAnimationFrame(() => {
        scrollSettleFrameRef.current = undefined
        syncBottom()
      })
    })
  }, [])
  useEffect(() => () => {
    if (scrollSettleFrameRef.current !== undefined) cancelAnimationFrame(scrollSettleFrameRef.current)
  }, [])

  useLayoutEffect(() => {
    const el = logRef.current
    const priorCount = prevMessageCountRef.current
    prevMessageCountRef.current = group.messages.length
    if (!visible || !el) return
    if (followingRef.current) {
      el.scrollTop = el.scrollHeight
      lastScrollTopRef.current = el.scrollTop
    } else if (group.messages.length > priorCount) {
      queueMicrotask(() => setUnseenBelow(true))
    }
  }, [group.messages, visible])

  const linkedByTargetKey = useMemo(() => {
    const map = new Map<string, LinkedSessionReference>()
    for (const ref of linkedSessions) {
      map.set(agentHostKey(ref.binding.agentHost), ref)
    }
    return map
  }, [linkedSessions])

  const activeMemberHandles = useMemo(() => {
    const busy = new Set<string>()
    for (const msg of group.messages) {
      for (const d of msg.deliveries) {
        if (d.state === 'dispatching' || d.state === 'queued' || d.state === 'delivered') {
          busy.add(d.handle)
        }
      }
    }
    return busy
  }, [group.messages])

  const beginInlineRename = useCallback(() => {
    if (!onRename) return
    setTitleInput(group.title)
    setRenaming(true)
  }, [onRename, group.title])

  async function commitRename(save: boolean): Promise<void> {
    setRenaming(false)
    if (!save || !onRename) return
    const trimmed = titleInput.trim()
    if (!trimmed || trimmed === group.title) return
    try {
      await onRename(trimmed)
    } catch (failure) {
      setSendError(failure instanceof Error ? failure.message : 'Could not rename group session.')
    }
  }

  const senderDisplayName = userProfile.effectiveDisplayName
  const hasParticipants = group.participants.length > 0
  const handleSubmitGroupMessage = useCallback((rawDraft: string, trimmedDraft: string, imagesSnapshot: ChatImageAttachment[]): boolean => {
    if ((!trimmedDraft && imagesSnapshot.length === 0) || sending || !hasParticipants) return false
    const requestGroupId = group.id
    setSendError(null)
    setSending(true)
    scrollToBottomAndFollow()
    const messageId = crypto.randomUUID()
    void (async () => {
      try {
        await onSendMessage({
          groupId: requestGroupId,
          messageId,
          text: trimmedDraft,
          ...(imagesSnapshot.length > 0 ? { images: imagesSnapshot } : {}),
          ...(senderDisplayName ? { senderDisplayName } : {}),
        })
      } catch (failure) {
        if (currentGroupIdRef.current === requestGroupId) {
          dispatchComposerCommand({ kind: 'restore-failed', snapshot: rawDraft, images: imagesSnapshot })
          onDraftChange?.(rawDraft)
        }
        setSendError(failure instanceof Error ? failure.message : 'Group message could not be sent.')
      } finally {
        setSending(false)
      }
    })()
    return true
  }, [sending, hasParticipants, group.id, onSendMessage, senderDisplayName, dispatchComposerCommand, onDraftChange, scrollToBottomAndFollow])

  const handleResume = useCallback((request: ResumeGroupDeliveryRequest) => {
    const key = `${request.messageId}:${request.handle}`
    setResumingKey(key)
    setSendError(null)
    void onResumeDelivery(request).catch((failure: unknown) => {
      setSendError(failure instanceof Error ? failure.message : 'Could not retry member delivery.')
    }).finally(() => {
      setResumingKey(null)
    })
  }, [onResumeDelivery])

  function openHeaderMenu(event: ReactMouseEvent<HTMLElement>): void {
    if (!onHeaderContextMenu) return
    event.preventDefault()
    event.stopPropagation()
    onActivatePane?.()
    onHeaderContextMenu(
      { x: event.clientX, y: event.clientY },
      () => liveDraftRef.current,
      (snapshot) => {
        dispatchComposerCommand({ kind: 'clear-if-matches', snapshot })
        if (liveDraftRef.current === snapshot) onDraftChange?.('')
      },
      onRename ? beginInlineRename : undefined,
    )
  }

  const stateCode = activeDeliveriesCount > 0 ? 'Agent responding' : 'Connected'
  const stateLabel = activeDeliveriesCount > 0
    ? `${activeDeliveriesCount} responding`
    : 'Ready'
  const membersSummary = group.participants.map((p) => `@${p.handle}`).join(', ')

  const chatActions = (
    <>
      <IconButton
        icon="refresh"
        label="Sync room history"
        title="Sync room history from connected devices and member sessions (F5)"
        disabled={syncingHistory}
        onClick={() => { setDetailsOpen(false); void triggerHistorySync() }}
      />
      {onManageMembers && (
        <IconButton icon="person-add" label="Manage group members" title="Add or remove member sessions" onClick={() => { setDetailsOpen(false); onManageMembers() }} />
      )}
      {onSessions && (
        <IconButton icon="server-environment" label="Browse task sessions" title="Open sessions sidebar" onClick={() => { setDetailsOpen(false); onSessions() }} />
      )}
      {onSplitRight && (
        <IconButton
          icon="split-horizontal"
          label="Split chat right"
          title="Split chat right (Ctrl+\) · Alt+Click to split down"
          onClick={(event) => {
            setDetailsOpen(false)
            if (event.altKey && onSplitDown) onSplitDown()
            else onSplitRight()
          }}
        />
      )}
      {onDeleteGroup && (
        <IconButton icon="trash" label="Delete group session" title="Delete group session" onClick={() => { setDetailsOpen(false); onDeleteGroup() }} />
      )}
      {!hideClose && <IconButton icon="close" label={closeLabel} onClick={() => { setDetailsOpen(false); onClose() }} />}
    </>
  )

  const HeaderTag = headerTarget ? 'div' : 'header'
  const header = (
    <HeaderTag
      className="ahp-chat-header"
      aria-label="Group session header"
      role={headerTarget ? 'group' : undefined}
      onContextMenu={onHeaderContextMenu ? openHeaderMenu : undefined}
    >
      <div className="ahp-chat-title">
        {!minimalHeader && <Icon name="organization" />}
        {renaming ? (
          <input
            className="ahp-chat-title-input"
            aria-label="Group session title"
            maxLength={GROUP_SESSION_LIMITS.maxTitleLength}
            value={titleInput}
            autoFocus
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => setTitleInput(event.target.value)}
            onBlur={() => { void commitRename(true) }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); void commitRename(true) }
              else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); void commitRename(false) }
            }}
          />
        ) : (
          <strong
            title={group.title}
            onDoubleClick={onRename ? (event) => {
              event.stopPropagation()
              beginInlineRename()
            } : undefined}
          >
            {group.title}
          </strong>
        )}
      </div>

      <div className="ahp-chat-meta">
        <span className="ahp-chat-status" role="status" data-state={stateCode} title={stateLabel}>
          <span aria-hidden="true" />
          <span className="ahp-chat-state-label">{stateLabel}</span>
        </span>
        <span className="ahp-chat-machine" title={membersSummary}>
          {!minimalHeader && <Icon name="organization" />}
          <span>{minimalHeader ? `${group.participants.length}` : `Group · ${group.participants.length} ${group.participants.length === 1 ? 'session' : 'sessions'}`}</span>
        </span>
      </div>

      <div className="ahp-chat-actions">
        <IconButton
          icon={headerTarget || minimalHeader || paneSlot === 'primary' || paneSlot === 'secondary' ? 'ellipsis' : 'info'}
          label="Group chat details"
          title="Group chat details and members"
          aria-haspopup="dialog"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen(true)}
        />
        {minimalHeader
          ? (!hideClose && <IconButton icon="close" label={closeLabel} onClick={onClose} />)
          : headerTarget
            ? (onManageMembers && <IconButton icon="person-add" label="Manage group members" title="Manage group members" onClick={onManageMembers} />)
            : (paneSlot === 'primary' || paneSlot === 'secondary')
              ? <div className="ahp-chat-secondary-actions">
                  {onToggleSplitOrientation && (
                    <IconButton
                      icon={splitOrientation === 'vertical' ? 'split-horizontal' : 'split-vertical'}
                      label={splitOrientation === 'vertical' ? 'Switch to left/right split' : 'Switch to top/bottom split'}
                      onClick={onToggleSplitOrientation}
                    />
                  )}
                  {onSwapSplit && <IconButton icon="arrow-swap" label="Swap split panes" onClick={onSwapSplit} />}
                  {onManageMembers && <IconButton icon="person-add" label="Manage group members" onClick={onManageMembers} />}
                  {!hideClose && <IconButton icon="close" label={closeLabel} onClick={onClose} />}
                </div>
              : <div className="ahp-chat-secondary-actions">{chatActions}</div>}
      </div>
    </HeaderTag>
  )

  return (
    <aside
      className="chat-panel ahp-panel group-chat-panel"
      data-pane-slot={paneSlot}
      data-pane-focused={paneSlot !== 'single' ? active || undefined : undefined}
      data-session-kind="group"
      aria-label={`Group session ${group.title}`}
      onPointerDownCapture={onActivatePane ? () => onActivatePane() : undefined}
      onFocusCapture={onActivatePane ? () => onActivatePane() : undefined}
    >
      {headerTarget ? (visible && active && createPortal(header, headerTarget)) : (visible && header)}

      {detailsOpen && (
        <Dialog title="Group chat details" className="ahp-chat-details" onClose={() => setDetailsOpen(false)}>
          <dl>
            <dt>Group</dt><dd>{group.title}</dd>
            <dt>Task</dt><dd>{`${task.id} · ${task.title}`}</dd>
            <dt>Room ID</dt><dd><code>{group.id}</code></dd>
            <dt>Mode</dt><dd>Single-track room · Listen-all, optional reply</dd>
            <dt>Images</dt>
            <dd>
              Paste (Ctrl+V), drag and drop, or{' '}
              <button
                type="button"
                className="text-button"
                disabled={group.participants.length === 0}
                onClick={() => {
                  setDetailsOpen(false)
                  fileInputRef.current?.click()
                }}
              >
                choose image files…
              </button>{' '}
              <small className="muted">(Ctrl+Shift+U)</small>
            </dd>
            <dt>Members ({group.participants.length})</dt>
            <dd className="group-details-member-list">
              {group.participants.map((member: GroupSessionParticipant) => {
                const ref = linkedByTargetKey.get(agentHostKey(member.target))
                const label = ref?.label ?? member.labelSnapshot
                const memberSessionKey = ref ? sessionBindingKey(ref.binding) : `ahp:${agentHostKey(member.target)}`
                const memberIcon = agentProviderIcon(undefined, member.target.sessionId)
                const memberHarness = agentProviderLabel(undefined, member.target.sessionId)
                return (
                  <div key={member.handle} className="group-details-member-row">
                    <span className="group-details-member-info">
                      <Icon name={memberIcon} />
                      <strong>@{member.handle}</strong> · {label}{' '}
                      <small className="muted">({memberHarness} · {machineLabel(member.target.owner, aliases)})</small>
                    </span>
                    {ref && (
                      <span className="group-details-member-actions">
                        {onSelectLinkedSession && (
                          <button
                            type="button"
                            className="text-button"
                            onClick={() => { setDetailsOpen(false); onSelectLinkedSession(ref.taskId, ref.binding) }}
                          >
                            Open
                          </button>
                        )}
                        {canSplitMore && onSplitSession && (
                          <button
                            type="button"
                            className="text-button"
                            onClick={() => { setDetailsOpen(false); onSplitSession('right', ref.taskId, memberSessionKey) }}
                          >
                            Split
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                )
              })}
            </dd>
          </dl>
          {(headerTarget || minimalHeader || paneSlot === 'primary' || paneSlot === 'secondary') && (
            <div className="dialog-actions" role="group" aria-label="Group actions">{chatActions}</div>
          )}
        </Dialog>
      )}

      <div
        ref={logRef}
        className="chat-log"
        role="log"
        aria-label={`Messages in ${group.title}`}
        aria-live="polite"
        onCopy={(event) => {
          try { copyMarkdownSelection(event) }
          catch { event.preventDefault(); setSendError('The selected chat links could not be copied. Try a smaller selection.') }
        }}
        onScroll={(event) => {
          const element = event.currentTarget
          if (element.clientWidth !== logSizeRef.current.width || element.clientHeight !== logSizeRef.current.height) return
          const upward = element.scrollTop < lastScrollTopRef.current - 2
          lastScrollTopRef.current = element.scrollTop
          const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 60
          if (atBottom) {
            followingRef.current = true
            setUnseenBelow(false)
          } else if (upward) {
            followingRef.current = false
          }
        }}
      >
        {group.messages.length === 0 ? (
          <p className="ahp-chat-placeholder muted">
            {syncingHistory
              ? 'Syncing room history from connected sessions…'
              : `No messages yet. Without @mention, all ${group.participants.length} sessions listen and choose whether to reply; use @handle to address specific sessions.`}
          </p>
        ) : (
          group.messages.map((message) => (
            <GroupMessageItem
              key={message.id}
              message={message}
              groupId={group.id}
              active={active}
              aliases={aliases}
              linkedByTargetKey={linkedByTargetKey}
              resumingKey={resumingKey}
              onSelectLinkedSession={onSelectLinkedSession}
              onResumeDelivery={handleResume}
            />
          ))
        )}
        {unseenBelow && (
          <div className="ahp-new-activity-bar">
            <button
              type="button"
              className="ahp-new-activity-pill"
              onClick={scrollToBottomAndFollow}
            >
              <Icon name="arrow-down" />
              <span>New activity below</span>
            </button>
          </div>
        )}
      </div>

      <GroupSessionComposer
        liveDraftRef={liveDraftRef}
        fileInputRef={fileInputRef}
        commands={composerCommands}
        groupId={group.id}
        groupTitle={group.title}
        participants={group.participants}
        activeMemberHandles={activeMemberHandles}
        linkedByTargetKey={linkedByTargetKey}
        aliases={aliases}
        active={active}
        sending={sending}
        sendError={sendError}
        initialDraft={initialDraft}
        restoredDraft={restoredDraft}
        onDraftChange={onDraftChange}
        onSelectLinkedSession={onSelectLinkedSession}
        onSubmit={handleSubmitGroupMessage}
        onScrollToBottom={scrollToBottomAndFollow}
      />
    </aside>
  )
}
