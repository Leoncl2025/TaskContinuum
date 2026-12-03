import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { agentHostKey } from '../../shared/agentHost'
import {
  extractGroupMentions,
  GROUP_SESSION_LIMITS,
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
import type { LinkedSessionReference } from '../chat/messageOrigin'
import { sessionBindingKey } from '../chat/sessionBindings'
import type { SessionBinding } from '../chat/sessionBindings'
import { formatChatTimestamp, formatExactTurnDateTime } from '../chat/turnTime'
import type { SplitDirection } from '../layout'
import { machineLabel, useMachineAliases } from '../machineAliases'
import { useUserProfile } from '../userProfile'
import { ChatMarkdown } from './ChatMarkdown'
import { Icon, IconButton } from './Primitives'

interface GroupSessionPanelProps {
  readonly task: TaskRecord
  readonly group: GroupSessionRecord
  readonly paneSlot?: 'single' | 'primary' | 'secondary'
  readonly minimalHeader?: boolean
  readonly closeLabel?: string
  readonly hideClose?: boolean
  readonly initialDraft?: string
  readonly restoredDraft?: { readonly nonce: number; readonly text: string }
  readonly headerTarget?: HTMLElement | null
  readonly linkedSessions?: readonly LinkedSessionReference[]
  readonly visible?: boolean
  readonly active?: boolean
  readonly canSplitMore?: boolean
  readonly panelKey?: string
  onRename?(title: string): Promise<unknown>
  onManageMembers?(): void
  onDeleteGroup?(): void
  onSendMessage(request: SendGroupMessageRequest): Promise<GroupSessionRecord>
  onResumeDelivery(request: ResumeGroupDeliveryRequest): Promise<GroupSessionRecord>
  onSelectLinkedSession?(taskId: string, binding: SessionBinding): void
  onSplitSession?(direction: SplitDirection, taskId: string, sessionKey: string): void
  onSplitRight?(): void
  onSplitDown?(): void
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

const PARTICIPANT_TONES = ['teal', 'violet', 'amber', 'blue', 'emerald', 'rose'] as const

function toneForHandle(handle: string): typeof PARTICIPANT_TONES[number] {
  let hash = 0
  for (let index = 0; index < handle.length; index++) {
    hash = ((hash << 5) - hash + handle.charCodeAt(index)) | 0
  }
  return PARTICIPANT_TONES[Math.abs(hash) % PARTICIPANT_TONES.length]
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
    case 'paused':
      return { icon: 'debug-pause', label: 'Paused (hop limit)', actionable: true }
    case 'blocked':
      return { icon: 'shield', label: 'Blocked (draft)', actionable: true }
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
  aliases,
  linkedByTargetKey,
  resumingKey,
  onSelectLinkedSession,
  onResumeDelivery,
}: {
  readonly message: GroupSessionMessage
  readonly groupId: GroupSessionId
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
  const senderSessionRef = sender.kind === 'session'
    ? linkedByTargetKey.get(agentHostKey(sender.target))
    : undefined
  const senderTone = sender.kind === 'session' ? toneForHandle(sender.handle) : undefined

  return (
    <article
      className={`message group-room-message ${sender.kind === 'session' ? 'is-member-reply' : 'is-operator-post'}`}
      data-member-tone={senderTone}
      data-group-seq={message.seq}
    >
      <header className="turn-header group-message-header">
        <div className="turn-header-identity">
          {sender.kind === 'session' ? (
            <>
              <span className="turn-actor-avatar is-group-member" data-member-tone={senderTone} aria-hidden="true">
                <Icon name="copilot" />
              </span>
              <span className="group-handle-badge" data-member-tone={senderTone}>@{sender.handle}</span>
              <strong className="turn-actor-name">{senderSessionRef?.label ?? sender.label}</strong>
              <span className="turn-machine-badge" title={sender.target.owner.machineName}>
                {machineLabel(sender.target.owner, aliases)}
              </span>
              <span className="group-member-task-chip">{sender.taskId}</span>
            </>
          ) : (
            <>
              <span className="turn-actor-avatar is-user" aria-hidden="true">
                {Array.from(sender.displayName.trim())[0]?.toUpperCase() ?? <Icon name="account" />}
              </span>
              <strong className="turn-actor-name">{sender.displayName}</strong>
              {sender.machineName && (
                <span className="turn-machine-badge" title={sender.machineName}>
                  {machineLabel({ machineName: sender.machineName, clientId: sender.clientId }, aliases)}
                </span>
              )}
            </>
          )}
        </div>

        <div className="group-message-header-right">
          <span className="group-seq-pill" title={`Room message #${message.seq}`}>#{message.seq}</span>
          {sender.kind === 'session' && senderSessionRef && onSelectLinkedSession && (
            <button
              type="button"
              className="group-open-session-link"
              title={`Open ${senderSessionRef.label} private 1-on-1 chat`}
              onClick={() => onSelectLinkedSession(senderSessionRef.taskId, senderSessionRef.binding)}
            >
              <Icon name="go-to-file" />
              <span>Open session</span>
            </button>
          )}
          {timestamp && (
            <time className="group-message-time" dateTime={timestamp.iso} title={timestamp.tooltip}>
              {timestamp.short}
            </time>
          )}
        </div>
      </header>

      <div className="group-message-body">
        <ChatMarkdown source={message.text} />
      </div>

      {message.deliveries.length > 0 && (
        <footer className="group-delivery-strip" aria-label="Member delivery status">
          {message.deliveries.map((delivery: GroupMessageDelivery) => {
            const meta = deliveryStatusMeta(delivery.state)
            const targetRef = linkedByTargetKey.get(agentHostKey(delivery.target))
            const itemKey = `${message.id}:${delivery.handle}`
            const isResuming = resumingKey === itemKey
            const tone = toneForHandle(delivery.handle)
            return (
              <div
                key={delivery.handle}
                className="group-delivery-pill"
                data-delivery-state={delivery.state}
                data-member-tone={tone}
                title={delivery.reason || `${delivery.handle}: ${meta.label}`}
              >
                <Icon name={meta.icon} className={meta.spinning ? 'codicon-modifier-spin' : undefined} />
                {targetRef && onSelectLinkedSession ? (
                  <button
                    type="button"
                    className="group-delivery-member-btn"
                    title={`Jump to @${delivery.handle} (${targetRef.label})`}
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
              </div>
            )
          })}
        </footer>
      )}
    </article>
  )
})

export function GroupSessionPanel({
  task,
  group,
  paneSlot = 'single',
  minimalHeader = false,
  closeLabel = 'Hide chat panel',
  hideClose = false,
  initialDraft = '',
  restoredDraft,
  headerTarget,
  linkedSessions = [],
  visible = true,
  canSplitMore = false,
  panelKey,
  onRename,
  onManageMembers,
  onSendMessage,
  onResumeDelivery,
  onSelectLinkedSession,
  onSplitSession,
  onSplitRight,
  onSplitDown,
  onActivatePane,
  onHeaderContextMenu,
  onDraftChange,
  onSessions,
  onClose,
  onBusy,
}: GroupSessionPanelProps) {
  const aliases = useMachineAliases()
  const userProfile = useUserProfile()
  const composerId = useId()
  const [draft, setDraft] = useState(initialDraft)
  const [seenDraftNonce, setSeenDraftNonce] = useState<number | undefined>(restoredDraft?.nonce)
  if (restoredDraft && restoredDraft.nonce !== seenDraftNonce) {
    setSeenDraftNonce(restoredDraft.nonce)
    setDraft(restoredDraft.text)
  }

  const [renaming, setRenaming] = useState(false)
  const [titleInput, setTitleInput] = useState(group.title)
  const [sending, setSending] = useState(false)
  const [resumingKey, setResumingKey] = useState<string | null>(null)
  const [sendError, setSendError] = useState<string | null>(null)
  const [caretOffset, setCaretOffset] = useState(0)
  const [dismissedCompletionAt, setDismissedCompletionAt] = useState<number | null>(null)
  const [completionIndex, setCompletionIndex] = useState(0)

  const streamRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const draftRef = useRef(draft)
  useEffect(() => {
    draftRef.current = draft
  }, [draft])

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

  useEffect(() => {
    if (!visible) return
    const stream = streamRef.current
    if (!stream) return
    stream.scrollTop = stream.scrollHeight
  }, [group.messages.length, visible])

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

  const resolvedRecipients = useMemo(
    () => extractGroupMentions(draft, group.participants, { allowImplicitAll: true }),
    [draft, group.participants],
  )

  const activeCompletion = useMemo(() => {
    const detected = detectMentionCompletion(draft, caretOffset)
    if (!detected || dismissedCompletionAt === detected.startOffset) return null
    return detected
  }, [draft, caretOffset, dismissedCompletionAt])

  const completionCandidates = useMemo(() => {
    if (!activeCompletion) return []
    const q = activeCompletion.query
    const items: { handle: string; description: string }[] = []
    if ('all'.startsWith(q)) {
      items.push({ handle: 'all', description: `Notify all ${group.participants.length} members` })
    }
    for (const member of group.participants) {
      if (!q || member.handle.includes(q) || member.labelSnapshot.toLowerCase().includes(q)) {
        const ref = linkedByTargetKey.get(agentHostKey(member.target))
        items.push({
          handle: member.handle,
          description: `${ref?.label ?? member.labelSnapshot} (${machineLabel(member.target.owner, aliases)})`,
        })
      }
    }
    return items
  }, [activeCompletion, group.participants, linkedByTargetKey, aliases])

  const clampedCompletionIndex = completionCandidates.length
    ? Math.min(completionIndex, completionCandidates.length - 1)
    : 0

  const updateDraft = useCallback((nextValue: string, nextCaret?: number) => {
    draftRef.current = nextValue
    setDraft(nextValue)
    setDismissedCompletionAt(null)
    if (nextCaret !== undefined) setCaretOffset(nextCaret)
    onDraftChange?.(nextValue)
  }, [onDraftChange])

  const applyMentionCandidate = useCallback((handle: string) => {
    if (!activeCompletion) return
    const prefix = draft.slice(0, activeCompletion.startOffset)
    const suffix = draft.slice(activeCompletion.endOffset)
    const inserted = `@${handle} `
    const nextText = `${prefix}${inserted}${suffix.replace(/^\s/, '')}`
    const nextPos = prefix.length + inserted.length
    updateDraft(nextText, nextPos)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(nextPos, nextPos)
    })
  }, [activeCompletion, draft, updateDraft])

  const insertMentionChip = useCallback((handle: string) => {
    const token = `@${handle}`
    const current = draftRef.current
    const el = textareaRef.current
    const next = current.trim().length === 0
      ? `${token} `
      : current.endsWith(' ') || current.endsWith('\n')
        ? `${current}${token} `
        : `${current} ${token} `
    updateDraft(next, next.length)
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(next.length, next.length)
    })
  }, [updateDraft])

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

  async function submitMessage(): Promise<void> {
    const trimmed = draft.trim()
    if (!trimmed || sending || group.participants.length === 0) return
    setSendError(null)
    setSending(true)
    const messageId = crypto.randomUUID()
    const snapshot = draft
    updateDraft('', 0)
    try {
      await onSendMessage({
        groupId: group.id,
        messageId,
        text: trimmed,
        ...(userProfile.effectiveDisplayName ? { senderDisplayName: userProfile.effectiveDisplayName } : {}),
      })
    } catch (failure) {
      updateDraft(snapshot, snapshot.length)
      setSendError(failure instanceof Error ? failure.message : 'Group message could not be sent.')
    } finally {
      setSending(false)
      requestAnimationFrame(() => textareaRef.current?.focus())
    }
  }

  async function handleResume(request: ResumeGroupDeliveryRequest): Promise<void> {
    const key = `${request.messageId}:${request.handle}`
    setResumingKey(key)
    setSendError(null)
    try {
      await onResumeDelivery(request)
    } catch (failure) {
      setSendError(failure instanceof Error ? failure.message : 'Could not retry member delivery.')
    } finally {
      setResumingKey(null)
    }
  }

  function handleComposerKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>): void {
    if (event.nativeEvent.isComposing) return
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
        setDismissedCompletionAt(activeCompletion.startOffset)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void submitMessage()
    }
  }

  function openHeaderMenu(event: ReactMouseEvent<HTMLElement>): void {
    if (!onHeaderContextMenu) return
    event.preventDefault()
    event.stopPropagation()
    onActivatePane?.()
    onHeaderContextMenu(
      { x: event.clientX, y: event.clientY },
      () => draftRef.current,
      (snapshot) => {
        if (draftRef.current === snapshot) updateDraft('', 0)
      },
      onRename ? beginInlineRename : undefined,
    )
  }

  const stateSummary = activeDeliveriesCount > 0
    ? `${activeDeliveriesCount} ${activeDeliveriesCount === 1 ? 'member active' : 'members active'}`
    : `${group.participants.length} ${group.participants.length === 1 ? 'member' : 'members'}`

  const headerContent = (
    <header
      className="ahp-chat-header group-chat-header"
      aria-label="Group session header"
      onContextMenu={openHeaderMenu}
    >
      <div className="ahp-chat-title group-chat-title">
        <span className="group-header-icon-badge" aria-hidden="true">
          <Icon name="organization" />
        </span>
        <span className="group-kind-badge">GROUP</span>
        {renaming ? (
          <input
            className="ahp-chat-title-input"
            aria-label="Group session title"
            maxLength={GROUP_SESSION_LIMITS.maxTitleLength}
            value={titleInput}
            autoFocus
            onChange={(event) => setTitleInput(event.target.value)}
            onBlur={() => { void commitRename(true) }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') { event.preventDefault(); void commitRename(true) }
              else if (event.key === 'Escape') { event.preventDefault(); void commitRename(false) }
            }}
          />
        ) : (
          <strong
            title={`${group.title} — Double-click to rename`}
            onDoubleClick={onRename ? beginInlineRename : undefined}
          >
            {group.title}
          </strong>
        )}
      </div>

      <div className="ahp-chat-meta group-chat-meta">
        <span className="ahp-chat-status" data-state={activeDeliveriesCount > 0 ? 'Agent responding' : 'Connected'}>
          <span aria-hidden="true" />
          <span className="ahp-chat-state-label">{stateSummary}</span>
        </span>
        {!minimalHeader && (
          <span className="ahp-chat-machine group-envelope-mode-label" title="Single-track envelope mode: routes into member sessions' primary chats with unread room context">
            <Icon name="mail" />
            <span>Single-track room</span>
          </span>
        )}
      </div>

      <div className="ahp-chat-actions">
        <div className="ahp-chat-secondary-actions">
          {onManageMembers && (
            <IconButton icon="person-add" label="Manage group members" title="Add or remove member sessions" onClick={onManageMembers} />
          )}
          {onSessions && (
            <IconButton icon="server-environment" label="Browse task sessions" title="Open sessions sidebar" onClick={onSessions} />
          )}
          {onSplitRight && (
            <IconButton
              icon="split-horizontal"
              label="Split chat right"
              title="Split chat right (Ctrl+\) · Alt+Click to split down"
              onClick={(event) => (event.altKey && onSplitDown ? onSplitDown() : onSplitRight())}
            />
          )}
        </div>
        {!hideClose && <IconButton icon="close" label={closeLabel} onClick={onClose} />}
      </div>
    </header>
  )

  return (
    <aside
      className="chat-panel ahp-panel group-chat-panel"
      data-pane-slot={paneSlot !== 'single' ? paneSlot : undefined}
      data-session-kind="group"
      aria-label={`Group session ${group.title}`}
      onPointerDownCapture={onActivatePane}
    >
      {headerTarget ? createPortal(headerContent, headerTarget) : headerContent}

      <div className="group-roster-bar" role="region" aria-label="Group session members">
        <div className="group-roster-members">
          {group.participants.map((member: GroupSessionParticipant) => {
            const ref = linkedByTargetKey.get(agentHostKey(member.target))
            const label = ref?.label ?? member.labelSnapshot
            const tone = toneForHandle(member.handle)
            const isMemberBusy = activeMemberHandles.has(member.handle)
            const memberSessionKey = ref ? sessionBindingKey(ref.binding) : `ahp:${agentHostKey(member.target)}`
            return (
              <div key={member.handle} className="group-roster-chip" data-member-tone={tone} data-busy={isMemberBusy || undefined}>
                <button
                  type="button"
                  className="group-roster-chip-main"
                  title={ref
                    ? `Open @${member.handle} (${label} · ${machineLabel(member.target.owner, aliases)}) — Alt+Click to split beside group`
                    : `@${member.handle} (${label}) is currently unlinked`}
                  disabled={!ref}
                  onClick={(event) => {
                    if (!ref) return
                    if (event.altKey && onSplitSession) {
                      onSplitSession('right', ref.taskId, memberSessionKey)
                    } else {
                      onSelectLinkedSession?.(ref.taskId, ref.binding)
                    }
                  }}
                >
                  <span className="group-roster-dot" aria-hidden="true" />
                  <strong className="group-roster-handle">@{member.handle}</strong>
                  <span className="group-roster-name">{label}</span>
                  <small className="group-roster-machine">{machineLabel(member.target.owner, aliases)}</small>
                </button>
                {ref && canSplitMore && onSplitSession && (
                  <button
                    type="button"
                    className="group-roster-split-btn"
                    aria-label={`Split @${member.handle} to the right`}
                    title={`Open @${member.handle} side-by-side`}
                    onClick={() => onSplitSession('right', ref.taskId, memberSessionKey)}
                  >
                    <Icon name="split-horizontal" />
                  </button>
                )}
              </div>
            )
          })}
        </div>
        {onManageMembers && (
          <button type="button" className="group-roster-manage-btn" onClick={onManageMembers}>
            <Icon name="edit" />
            <span>Members</span>
          </button>
        )}
      </div>

      {sendError && (
        <div className="copilot-banner copilot-error" role="alert">
          <Icon name="error" />
          <span>{sendError}</span>
          <IconButton icon="close" label="Dismiss group error" onClick={() => setSendError(null)} />
        </div>
      )}

      <div ref={streamRef} className="chat-stream group-chat-stream" role="log" aria-label={`Messages in ${group.title}`}>
        {group.messages.length === 0 ? (
          <div className="group-empty-state">
            <span className="group-empty-badge" aria-hidden="true">
              <Icon name="organization" />
            </span>
            <h2>{group.title}</h2>
            <p>
              Coordinate multiple sessions for <strong>{task.id}</strong> in one shared room. Mention specific members like{' '}
              {group.participants.slice(0, 3).map((p, idx) => (
                <span key={p.handle}>
                  {idx > 0 ? ', ' : ''}
                  <button type="button" className="group-inline-mention-btn" onClick={() => insertMentionChip(p.handle)}>
                    @{p.handle}
                  </button>
                </span>
              ))}{' '}
              for targeted turns, or send directly to broadcast to the whole room.
            </p>
            <div className="group-empty-hints">
              <span><Icon name="mail" /> Single-track envelope keeps room context synced</span>
              <span><Icon name="lock" /> Direct 1-on-1 turns in each session stay private</span>
            </div>
          </div>
        ) : (
          group.messages.map((message) => (
            <GroupMessageItem
              key={message.id}
              message={message}
              groupId={group.id}
              aliases={aliases}
              linkedByTargetKey={linkedByTargetKey}
              resumingKey={resumingKey}
              onSelectLinkedSession={onSelectLinkedSession}
              onResumeDelivery={(req) => { void handleResume(req) }}
            />
          ))
        )}
      </div>

      <div className="composer-area group-composer-area">
        <div className="composer group-composer">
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

          <div className="group-composer-routing-bar" aria-label="Insert @mention">
            <span className="group-routing-label">Mention:</span>
            <button
              type="button"
              className="group-mention-chip is-all"
              onClick={() => insertMentionChip('all')}
              title="Mention @all members"
            >
              @all
            </button>
            {group.participants.map((member) => (
              <button
                key={member.handle}
                type="button"
                className="group-mention-chip"
                data-member-tone={toneForHandle(member.handle)}
                data-targeted={resolvedRecipients.handles.includes(member.handle) || undefined}
                onClick={() => insertMentionChip(member.handle)}
                title={`Insert @${member.handle} (${member.labelSnapshot})`}
              >
                @{member.handle}
              </button>
            ))}
          </div>

          <textarea
            ref={textareaRef}
            id={composerId === ':r0:' ? 'chat-composer' : `group-composer-${group.id}`}
            aria-label={`Message group ${group.title}`}
            placeholder={`Message ${group.title}… (@handle to target specific sessions, Enter to send)`}
            maxLength={GROUP_SESSION_LIMITS.maxInputMessageLength}
            value={draft}
            disabled={sending || group.participants.length === 0}
            onChange={(event) => updateDraft(event.target.value, event.target.selectionStart ?? event.target.value.length)}
            onClick={(event) => setCaretOffset(event.currentTarget.selectionStart ?? 0)}
            onKeyUp={(event) => setCaretOffset(event.currentTarget.selectionStart ?? 0)}
            onKeyDown={handleComposerKeyDown}
          />

          <div className="composer-toolbar group-composer-toolbar">
            <span className="group-routing-preview" aria-live="polite">
              <Icon name="organization" />
              {resolvedRecipients.mentionedAll ? (
                <span>Routing to all {resolvedRecipients.handles.length} members</span>
              ) : resolvedRecipients.handles.length > 0 ? (
                <span>Routing to {resolvedRecipients.handles.map((h) => `@${h}`).join(', ')}</span>
              ) : (
                <span>No recipients</span>
              )}
            </span>
            <button
              type="button"
              className="primary-button group-send-button"
              aria-label={`Send to ${group.title}`}
              disabled={sending || !draft.trim() || resolvedRecipients.handles.length === 0}
              onClick={() => { void submitMessage() }}
            >
              <Icon name={sending ? 'loading' : 'send'} className={sending ? 'codicon-modifier-spin' : undefined} />
              <span>Send</span>
            </button>
          </div>
        </div>
      </div>
    </aside>
  )
}
