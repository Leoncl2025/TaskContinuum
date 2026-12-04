import { useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import { agentHostKey, agentProviderIcon, agentProviderLabel } from '../../shared/agentHost'
import {
  deriveParticipantHandle,
  GROUP_SESSION_LIMITS,
  groupParticipantHandleSchema,
  groupParticipantKey,
} from '../../shared/groupSessions'
import type {
  GroupParticipantInput,
  GroupSessionRecord,
} from '../../shared/groupSessions'
import type { TaskRecord } from '../../shared/tasks'
import { sessionBindingTitle } from '../chat/sessionBindings'
import type { SessionBinding, SessionBindings } from '../chat/sessionBindings'
import { machineLabel, useMachineAliases } from '../machineAliases'
import { Dialog, Icon } from './Primitives'

interface CandidateItem {
  readonly key: string
  readonly taskId: string
  readonly taskTitle: string
  readonly binding: SessionBinding
  readonly label: string
  readonly machine: string
}

export interface GroupSessionDialogState {
  readonly mode: 'create' | 'manage'
  readonly taskId: string
  readonly seedBinding?: SessionBinding
  readonly existingGroup?: GroupSessionRecord
}

interface Props {
  readonly state: GroupSessionDialogState
  readonly tasks: readonly TaskRecord[]
  readonly bindings: SessionBindings
  readonly cachedTitles: Readonly<Record<string, string>>
  readonly customTitles?: Readonly<Record<string, string>>
  readonly busy?: boolean
  onCreate(request: { taskId: string; title?: string; participants: GroupParticipantInput[] }): Promise<GroupSessionRecord>
  onUpdateParticipants(groupId: GroupSessionRecord['id'], participants: GroupParticipantInput[], nextTitle?: string): Promise<GroupSessionRecord>
  onOpenSessionsSidebar?(taskId: string): void
  onClose(): void
}

export function GroupSessionDialog({
  state,
  tasks,
  bindings,
  cachedTitles,
  customTitles,
  busy = false,
  onCreate,
  onUpdateParticipants,
  onOpenSessionsSidebar,
  onClose,
}: Props) {
  const aliases = useMachineAliases()
  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks])
  const anchorTask = taskById.get(state.taskId)

  const candidates = useMemo<readonly CandidateItem[]>(() => {
    const items: CandidateItem[] = []
    const seen = new Set<string>()
    const orderedTaskIds = [
      state.taskId,
      ...tasks.map((item) => item.id).filter((id) => id !== state.taskId),
    ]
    for (const taskId of orderedTaskIds) {
      const task = taskById.get(taskId)
      if (!task) continue
      for (const binding of bindings[taskId] ?? []) {
        const key = groupParticipantKey(binding.agentHost)
        if (seen.has(key)) continue
        seen.add(key)
        const hostKey = agentHostKey(binding.agentHost)
        const label = customTitles?.[hostKey] || sessionBindingTitle(binding, cachedTitles)
        items.push({
          key,
          taskId,
          taskTitle: task.title,
          binding,
          label,
          machine: machineLabel(binding.owner, aliases),
        })
      }
    }
    return items
  }, [state.taskId, tasks, taskById, bindings, customTitles, cachedTitles, aliases])

  const initialSelection = useMemo(() => {
    const selected = new Map<string, string>()
    const taken = new Set<string>()
    if (state.mode === 'manage' && state.existingGroup) {
      for (const member of state.existingGroup.participants) {
        const key = groupParticipantKey(member.target)
        selected.set(key, member.handle)
        taken.add(member.handle)
      }
      return selected
    }
    if (state.seedBinding) {
      const seedKey = groupParticipantKey(state.seedBinding.agentHost)
      const hostKey = agentHostKey(state.seedBinding.agentHost)
      const label = customTitles?.[hostKey] || sessionBindingTitle(state.seedBinding, cachedTitles)
      const handle = deriveParticipantHandle(label, taken, 1)
      selected.set(seedKey, handle)
      taken.add(handle)
    } else {
      const sameTask = candidates.filter((item) => item.taskId === state.taskId).slice(0, 3)
      sameTask.forEach((item, idx) => {
        const handle = deriveParticipantHandle(item.label, taken, idx + 1)
        selected.set(item.key, handle)
        taken.add(handle)
      })
    }
    return selected
  }, [state, candidates, customTitles, cachedTitles])

  const [title, setTitle] = useState(() => state.mode === 'manage' && state.existingGroup ? state.existingGroup.title : '')
  const [selectedHandles, setSelectedHandles] = useState<Map<string, string>>(() => new Map(initialSelection))
  const [filter, setFilter] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const filteredCandidates = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return candidates
    return candidates.filter((item) =>
      `${item.label} ${item.taskId} ${item.taskTitle} ${item.machine} ${item.binding.id}`.toLowerCase().includes(q),
    )
  }, [candidates, filter])

  const currentTaskCandidates = filteredCandidates.filter((item) => item.taskId === state.taskId)
  const otherTaskCandidates = filteredCandidates.filter((item) => item.taskId !== state.taskId)

  const autoTitlePlaceholder = useMemo(() => {
    const handles = [...selectedHandles.values()].filter(Boolean)
    if (!handles.length) return 'e.g. Dev + Build + Test Sync'
    if (handles.length <= 3) return handles.map((h) => `@${h}`).join(' + ')
    return `Group session (${handles.length} members)`
  }, [selectedHandles])

  function toggleCandidate(candidate: CandidateItem): void {
    setFormError(null)
    setSelectedHandles((current) => {
      const next = new Map(current)
      if (next.has(candidate.key)) {
        next.delete(candidate.key)
        return next
      }
      if (next.size >= GROUP_SESSION_LIMITS.maxParticipants) {
        setFormError(`A group session can include up to ${GROUP_SESSION_LIMITS.maxParticipants} member sessions.`)
        return current
      }
      const taken = new Set(next.values())
      const handle = deriveParticipantHandle(candidate.label, taken, next.size + 1)
      next.set(candidate.key, handle)
      return next
    })
  }

  function updateHandle(key: string, nextValue: string): void {
    setFormError(null)
    setSelectedHandles((current) => {
      if (!current.has(key)) return current
      const next = new Map(current)
      next.set(key, nextValue.replace(/^@+/, '').toLowerCase())
      return next
    })
  }

  async function handleSubmit(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (submitting || busy) return
    setFormError(null)

    if (selectedHandles.size === 0) {
      setFormError('Select at least one linked session to participate in this group session.')
      return
    }

    const candidateByKey = new Map(candidates.map((item) => [item.key, item]))
    const seenHandles = new Set<string>()
    const participants: GroupParticipantInput[] = []

    // Preserve existing participants even if temporarily filtered out in UI, as long as still in selectedHandles
    for (const [key, rawHandle] of selectedHandles.entries()) {
      const cleaned = rawHandle.trim().toLowerCase()
      const parsedHandle = groupParticipantHandleSchema.safeParse(cleaned)
      if (!parsedHandle.success) {
        setFormError(`Invalid @handle "@${rawHandle}": use lowercase letters, numbers, "-" or "_" (and not "all").`)
        return
      }
      if (seenHandles.has(parsedHandle.data)) {
        setFormError(`Duplicate @handle "@${parsedHandle.data}". Give each member session a unique @handle.`)
        return
      }
      seenHandles.add(parsedHandle.data)

      const candidate = candidateByKey.get(key)
      if (candidate) {
        participants.push({
          handle: parsedHandle.data,
          taskId: candidate.taskId,
          target: candidate.binding.agentHost,
          label: candidate.label,
        })
      } else if (state.existingGroup) {
        const existingMember = state.existingGroup.participants.find((m) => groupParticipantKey(m.target) === key)
        if (existingMember) {
          participants.push({
            handle: parsedHandle.data,
            taskId: existingMember.taskId,
            target: existingMember.target,
            label: existingMember.labelSnapshot,
          })
        }
      }
    }

    if (!participants.length) {
      setFormError('None of the selected sessions are currently linked in this workspace.')
      return
    }

    setSubmitting(true)
    try {
      const cleanTitle = title.trim()
      if (state.mode === 'manage' && state.existingGroup) {
        await onUpdateParticipants(
          state.existingGroup.id,
          participants,
          cleanTitle && cleanTitle !== state.existingGroup.title ? cleanTitle : undefined,
        )
      } else {
        await onCreate({
          taskId: state.taskId,
          ...(cleanTitle ? { title: cleanTitle } : {}),
          participants,
        })
      }
      onClose()
    } catch (failure) {
      setFormError(failure instanceof Error ? failure.message : 'Group session operation failed.')
    } finally {
      setSubmitting(false)
    }
  }

  function renderCandidateRow(candidate: CandidateItem, showTaskBadge: boolean) {
    const checked = selectedHandles.has(candidate.key)
    const handleValue = selectedHandles.get(candidate.key) ?? ''
    const harnessIcon = agentProviderIcon(undefined, candidate.binding.agentHost.sessionId)
    const harnessLabel = agentProviderLabel(undefined, candidate.binding.agentHost.sessionId)
    return (
      <div
        key={candidate.key}
        className={`group-dialog-candidate${checked ? ' is-checked' : ''}`}
      >
        <label className="group-dialog-candidate-toggle">
          <input
            type="checkbox"
            checked={checked}
            disabled={submitting || busy}
            onChange={() => toggleCandidate(candidate)}
          />
          <span className="group-dialog-candidate-info">
            <strong>
              <Icon name={harnessIcon} />
              <span>{candidate.label}</span>
              {showTaskBadge && <span className="group-dialog-task-pill">{candidate.taskId}</span>}
            </strong>
            <small>{harnessLabel} · {candidate.machine} · {candidate.binding.id}</small>
          </span>
        </label>
        {checked && (
          <label className="group-dialog-handle-field" aria-label={`Handle for ${candidate.label}`}>
            <span>@</span>
            <input
              type="text"
              value={handleValue}
              maxLength={GROUP_SESSION_LIMITS.maxHandleLength}
              disabled={submitting || busy}
              aria-label={`Handle for ${candidate.label}`}
              onChange={(event) => updateHandle(candidate.key, event.target.value)}
            />
          </label>
        )}
      </div>
    )
  }

  return (
    <Dialog
      title={state.mode === 'manage' ? 'Manage Group Session' : 'New Group Session'}
      className="group-session-dialog"
      onClose={onClose}
    >
      <form className="group-session-form" onSubmit={(event) => { void handleSubmit(event) }}>
        <div className="group-dialog-mode-callout">
          <span className="group-dialog-mode-badge">
            <Icon name="organization" />
            <span>GROUP SESSION · SINGLE-TRACK ENVELOPE</span>
          </span>
          <p>
            Pull multiple sessions into one shared room while keeping each session&apos;s own 1-on-1 chat intact. Group messages route into member sessions with unread room context; private turns stay private.
          </p>
        </div>

        <label className="form-field">
          <span>Group name {anchorTask ? <small className="muted">({anchorTask.id} · {anchorTask.title})</small> : null}</span>
          <input
            type="text"
            aria-label="Group session name"
            maxLength={GROUP_SESSION_LIMITS.maxTitleLength}
            placeholder={autoTitlePlaceholder}
            value={title}
            disabled={submitting || busy}
            onChange={(event) => setTitle(event.target.value)}
            autoFocus
          />
        </label>

        <div className="group-dialog-members-header">
          <span>Member sessions ({selectedHandles.size} selected)</span>
          {candidates.length > 4 && (
            <input
              type="search"
              className="group-dialog-search"
              aria-label="Filter available sessions"
              placeholder="Filter sessions…"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          )}
        </div>

        {candidates.length === 0 ? (
          <div className="group-dialog-empty">
            <Icon name="comment-discussion" />
            <p>No Agent Host sessions are linked in this workspace yet. Link or create sessions first, then pull them into a Group Session.</p>
            {onOpenSessionsSidebar && (
              <button
                type="button"
                className="secondary-button"
                onClick={() => { onClose(); onOpenSessionsSidebar(state.taskId) }}
              >
                <Icon name="server-environment" />
                <span>Open Agent Host sessions</span>
              </button>
            )}
          </div>
        ) : (
          <div className="group-dialog-candidates" role="group" aria-label="Available member sessions">
            {currentTaskCandidates.length > 0 && (
              <div className="group-dialog-section">
                <div className="group-dialog-section-title">Linked to {state.taskId}</div>
                {currentTaskCandidates.map((item) => renderCandidateRow(item, false))}
              </div>
            )}
            {otherTaskCandidates.length > 0 && (
              <div className="group-dialog-section">
                <div className="group-dialog-section-title">Other tasks in workspace</div>
                {otherTaskCandidates.map((item) => renderCandidateRow(item, true))}
              </div>
            )}
            {filteredCandidates.length === 0 && (
              <p className="muted">No sessions match &ldquo;{filter}&rdquo;.</p>
            )}
          </div>
        )}

        {formError && <p className="copilot-error" role="alert">{formError}</p>}

        <div className="dialog-actions group-dialog-actions">
          <button type="button" className="secondary-button" disabled={submitting} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="primary-button"
            disabled={submitting || busy || candidates.length === 0 || selectedHandles.size === 0}
          >
            <Icon name="organization" />
            <span>{submitting ? 'Saving…' : state.mode === 'manage' ? 'Save members' : 'Create Group Session'}</span>
          </button>
        </div>
      </form>
    </Dialog>
  )
}
