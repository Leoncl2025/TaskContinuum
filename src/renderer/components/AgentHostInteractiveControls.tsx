import { useEffect, useId, useRef, useState } from 'react'
import { compareProtocolVersions } from '@microsoft/agent-host-protocol'
import type {
  ChatConfigState,
  ChatInputAnswer,
  ChatInputQuestion,
  ChatInputRequest,
  ChatInputResponseKind,
  ChatState,
  PendingMessage,
  SessionConfigState,
  StringOrMarkdown,
  ToolCallState,
} from '@microsoft/agent-host-protocol'
import type {
  AgentHostInputCompletion,
  AgentHostPendingMessageKind,
  AgentHostPendingMessageUpdate,
  AgentHostTarget,
  AgentHostToolConfirmation,
} from '../../shared/agentHost'
import {
  chatConfigOptionLabel,
  partitionPendingMessages,
  resolveEffectiveChatConfig,
} from '../../shared/agentHostChatConfig'
import type { ChatConfigScalar, ResolvedChatConfigProperty } from '../../shared/agentHostChatConfig'
import { MAX_CHAT_TEXT_LENGTH } from '../../shared/chatAttachments'
import { describeMessageOrigin } from '../chat/messageOrigin'
import type { LinkedSessionReference } from '../chat/messageOrigin'
import { ChatMarkdown } from './ChatMarkdown'
import { Icon, IconButton } from './Primitives'

function plainOrMarkdownText(value: StringOrMarkdown | undefined): string | undefined {
  if (!value) return undefined
  return typeof value === 'string' ? value : value.markdown
}

export function AgentHostChatConfigControls({
  protocolVersion,
  sessionConfig,
  chatConfig,
  disabled,
  onChange,
}: {
  protocolVersion?: string
  sessionConfig?: SessionConfigState
  chatConfig?: ChatConfigState
  disabled: boolean
  onChange(patch: Record<string, ChatConfigScalar>): Promise<void> | void
}) {
  const [open, setOpen] = useState(false)
  const popupId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])

  if (!protocolVersion || compareProtocolVersions(protocolVersion, '1.1.0') < 0) return null
  const resolved = resolveEffectiveChatConfig(sessionConfig, chatConfig)
  if (!resolved) return null

  const { primary, extras } = resolved
  const autopilotChoice = primary?.choices?.includes('autopilot')
    ? 'autopilot'
    : primary?.choices?.includes('autoApprove')
      ? 'autoApprove'
      : primary?.choices?.includes('allow-all')
        ? 'allow-all'
        : undefined
  const baselineChoice = primary?.choices?.find((choice) =>
    choice === 'interactive' || choice === 'default' || choice === 'manual' || choice === false) ?? primary?.choices?.[0]
  const isAutopilotOn = primary
    ? (primary.isAutopilotToggle ? Boolean(primary.value) : autopilotChoice !== undefined && primary.value === autopilotChoice)
    : false
  const canToggleAutopilot = Boolean(primary && (primary.isAutopilotToggle || (autopilotChoice !== undefined && baselineChoice !== undefined && autopilotChoice !== baselineChoice)))

  function renderPropertyControl(item: ResolvedChatConfigProperty) {
    const title = item.schema.title || item.key
    if (item.choices) {
      const selectedIdx = item.choices.findIndex((choice) => choice === item.value)
      return (
        <div className="ahp-model-option" key={item.key}>
          <label title={item.schema.description}>
            {title}
            <select
              aria-label={title}
              value={selectedIdx >= 0 ? String(selectedIdx) : ''}
              disabled={disabled}
              onChange={(event) => {
                const idx = Number(event.target.value)
                if (Number.isInteger(idx) && idx >= 0 && idx < item.choices!.length) {
                  void onChange({ [item.key]: item.choices![idx] })
                }
              }}
            >
              {selectedIdx < 0 && <option value="" disabled>{item.value === undefined ? 'Unset' : String(item.value)}</option>}
              {item.choices.map((choice, idx) => (
                <option key={String(choice)} value={String(idx)} title={item.schema.enumDescriptions?.[idx]}>
                  {chatConfigOptionLabel(item.key, item.schema, choice)}
                </option>
              ))}
            </select>
          </label>
        </div>
      )
    }
    return (
      <div className="ahp-model-option" key={item.key}>
        <label title={item.schema.description}>
          {title}
          <input
            aria-label={title}
            type={item.schema.type === 'number' ? 'number' : 'text'}
            step={item.schema.type === 'number' ? 'any' : undefined}
            disabled={disabled}
            defaultValue={item.value === undefined || item.value === null ? '' : String(item.value)}
            onBlur={(event) => {
              const raw = event.currentTarget.value
              const parsed = item.schema.type === 'number'
                ? (raw === '' ? undefined : Number(raw))
                : raw
              if (parsed !== undefined && parsed !== item.value && (typeof parsed !== 'number' || Number.isFinite(parsed))) {
                void onChange({ [item.key]: parsed })
              }
            }}
          />
        </label>
      </div>
    )
  }

  return (
    <div
      className="ahp-chat-config-controls"
      ref={rootRef}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          event.stopPropagation()
          setOpen(false)
          triggerRef.current?.focus()
        }
      }}
    >
      {primary && canToggleAutopilot && (
        <button
          type="button"
          role="switch"
          aria-checked={isAutopilotOn}
          aria-label="Autopilot"
          title={primary.schema.description || (isAutopilotOn ? 'Autopilot enabled for this chat' : 'Enable Autopilot for this chat')}
          className={`ahp-autopilot-toggle${isAutopilotOn ? ' is-active' : ''}`}
          disabled={disabled}
          onClick={() => {
            if (primary.isAutopilotToggle) {
              void onChange({ [primary.key]: !isAutopilotOn })
            } else if (autopilotChoice !== undefined && baselineChoice !== undefined) {
              void onChange({ [primary.key]: isAutopilotOn ? baselineChoice : autopilotChoice })
            }
          }}
        >
          <Icon name={isAutopilotOn ? 'rocket' : 'shield'} />
          <span>Autopilot</span>
        </button>
      )}
      {primary && primary.choices && (!canToggleAutopilot || primary.choices.length > 2) && (
        <label className="ahp-chat-mode-select" title={primary.schema.description || primary.schema.title || primary.key}>
          <select
            aria-label={primary.schema.title || (primary.key === 'mode' ? 'Chat mode' : 'Chat approval mode')}
            disabled={disabled}
            value={String(Math.max(0, primary.choices.findIndex((choice) => choice === primary.value)))}
            onChange={(event) => {
              const idx = Number(event.target.value)
              if (Number.isInteger(idx) && idx >= 0 && idx < primary.choices!.length) {
                void onChange({ [primary.key]: primary.choices![idx] })
              }
            }}
          >
            {primary.choices.map((choice, idx) => (
              <option key={String(choice)} value={String(idx)} title={primary.schema.enumDescriptions?.[idx]}>
                {chatConfigOptionLabel(primary.key, primary.schema, choice)}
              </option>
            ))}
          </select>
        </label>
      )}
      {extras.length > 0 && (
        <div className="ahp-model-options">
          <button
            ref={triggerRef}
            type="button"
            className="ahp-options-trigger"
            aria-label="Chat configuration"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? popupId : undefined}
            disabled={disabled}
            onClick={() => setOpen((current) => !current)}
          >
            <Icon name="settings-gear" />
            <span>Chat config</span>
          </button>
          {open && (
            <div id={popupId} className="ahp-options-popup" role="dialog" aria-label="Chat configuration" tabIndex={-1}>
              <header>
                <strong>Chat configuration</strong>
                <IconButton icon="close" label="Close chat configuration" onClick={() => setOpen(false)} />
              </header>
              <fieldset className="ahp-model-config" disabled={disabled}>
                <legend>Chat configuration</legend>
                {extras.map((item) => renderPropertyControl(item))}
              </fieldset>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

type ConfirmableTool = Extract<ToolCallState, { status: 'pending-confirmation' | 'pending-result-confirmation' }>

export function ToolConfirmationCard({
  turnId,
  tool,
  disabled,
  onConfirm,
}: {
  turnId: string
  tool: ConfirmableTool
  disabled: boolean
  onConfirm(request: AgentHostToolConfirmation): Promise<void>
}) {
  const inlineInput = typeof tool.toolInput === 'string' ? tool.toolInput : undefined
  const isEditable = tool.status === 'pending-confirmation' && tool.editable === true
  const [editedInput, setEditedInput] = useState(inlineInput ?? '')
  const [addingReason, setAddingReason] = useState(false)
  const [denyReason, setDenyReason] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [actionError, setActionError] = useState<string>()

  async function submit(request: AgentHostToolConfirmation): Promise<void> {
    if (submitting || disabled) return
    setSubmitting(true)
    setActionError(undefined)
    try {
      await onConfirm(request)
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : 'Could not submit tool confirmation.')
    } finally {
      setSubmitting(false)
    }
  }

  const title = tool.status === 'pending-confirmation'
    ? plainOrMarkdownText(tool.confirmationTitle) || `Confirm ${tool.displayName || tool.toolName}`
    : `Confirm result of ${tool.displayName || tool.toolName}`
  const message = plainOrMarkdownText(tool.invocationMessage)
  const options = tool.status === 'pending-confirmation' ? tool.options : undefined
  const busy = disabled || submitting

  return (
    <div className="ahp-confirmation-card" role="group" aria-label={title}>
      <div className="ahp-confirmation-header">
        <Icon name="shield" />
        <strong>{title}</strong>
      </div>
      {message && <div className="ahp-confirmation-message"><ChatMarkdown source={message} /></div>}
      {tool.status === 'pending-confirmation' && tool.riskAssessment?.status === 'complete' && (
        <p className="ahp-confirmation-risk">
          {plainOrMarkdownText(tool.riskAssessment.reason)}
        </p>
      )}
      {isEditable ? (
        <label className="ahp-confirmation-editor">
          <span>Tool parameters</span>
          <textarea
            aria-label={`Parameters for ${tool.displayName || tool.toolName}`}
            rows={3}
            value={editedInput}
            disabled={busy}
            onChange={(event) => setEditedInput(event.target.value)}
          />
        </label>
      ) : inlineInput?.trim() ? (
        <pre className="ahp-confirmation-input">{inlineInput}</pre>
      ) : null}
      {addingReason && (
        <label className="ahp-confirmation-editor">
          <span>Denial note (optional)</span>
          <input
            type="text"
            aria-label="Denial note"
            maxLength={2000}
            value={denyReason}
            disabled={busy}
            placeholder="Explain why or suggest an alternative..."
            onChange={(event) => setDenyReason(event.target.value)}
          />
        </label>
      )}
      <div className="ahp-confirmation-actions">
        {tool.status === 'pending-result-confirmation' ? (
          <>
            <button
              type="button"
              className="primary-button ahp-confirm-btn"
              disabled={busy}
              onClick={() => { void submit({ stage: 'result', turnId, toolCallId: tool.toolCallId, approved: true }) }}
            >
              Approve result
            </button>
            <button
              type="button"
              className="secondary-button ahp-confirm-btn"
              disabled={busy}
              onClick={() => { void submit({ stage: 'result', turnId, toolCallId: tool.toolCallId, approved: false }) }}
            >
              Deny result
            </button>
          </>
        ) : options?.length ? (
          options.map((option, idx) => {
            const isPrimaryApprove = option.kind === 'approve' && options.findIndex((item) => item.kind === 'approve') === idx
            return (
              <button
                key={option.id}
                type="button"
                className={`${isPrimaryApprove ? 'primary-button' : 'secondary-button'} ahp-confirm-btn`}
                disabled={busy}
                onClick={() => {
                  if (option.kind === 'approve') {
                    void submit({
                      stage: 'parameter',
                      turnId,
                      toolCallId: tool.toolCallId,
                      approved: true,
                      selectedOptionId: option.id,
                      ...(isEditable && editedInput !== (inlineInput ?? '') ? { editedToolInput: editedInput } : {}),
                    })
                  } else {
                    void submit({
                      stage: 'parameter',
                      turnId,
                      toolCallId: tool.toolCallId,
                      approved: false,
                      reason: option.id === 'skip' ? 'skipped' : 'denied',
                      selectedOptionId: option.id,
                      ...(denyReason.trim() ? { reasonMessage: denyReason.trim() } : {}),
                    })
                  }
                }}
              >
                {option.label}
              </button>
            )
          })
        ) : (
          <>
            <button
              type="button"
              className="primary-button ahp-confirm-btn"
              disabled={busy}
              onClick={() => {
                void submit({
                  stage: 'parameter',
                  turnId,
                  toolCallId: tool.toolCallId,
                  approved: true,
                  ...(isEditable && editedInput !== (inlineInput ?? '') ? { editedToolInput: editedInput } : {}),
                })
              }}
            >
              Allow
            </button>
            <button
              type="button"
              className="secondary-button ahp-confirm-btn"
              disabled={busy}
              onClick={() => {
                void submit({
                  stage: 'parameter',
                  turnId,
                  toolCallId: tool.toolCallId,
                  approved: false,
                  reason: 'denied',
                  ...(denyReason.trim() ? { reasonMessage: denyReason.trim() } : {}),
                })
              }}
            >
              Deny
            </button>
          </>
        )}
        {tool.status === 'pending-confirmation' && !addingReason && (
          <button
            type="button"
            className="text-button ahp-confirm-note-btn"
            disabled={busy}
            onClick={() => setAddingReason(true)}
          >
            Add note
          </button>
        )}
      </div>
      {actionError && <p className="message-notice error" role="alert">{actionError}</p>}
    </div>
  )
}

function initialQuestionDraft(question: ChatInputQuestion, existing: ChatInputAnswer | undefined): {
  text: string
  checked: boolean
  selected: string
  selectedMany: string[]
  freeform: string
} {
  if (existing && existing.state !== 'skipped') {
    const val = existing.value
    if (val.kind === 'text') return { text: val.value, checked: false, selected: '', selectedMany: [], freeform: '' }
    if (val.kind === 'number') return { text: String(val.value), checked: false, selected: '', selectedMany: [], freeform: '' }
    if (val.kind === 'boolean') return { text: '', checked: val.value, selected: '', selectedMany: [], freeform: '' }
    if (val.kind === 'selected') {
      return { text: '', checked: false, selected: val.value, selectedMany: [], freeform: val.freeformValues?.[0] ?? '' }
    }
    if (val.kind === 'selected-many') {
      return { text: '', checked: false, selected: '', selectedMany: [...val.value], freeform: val.freeformValues?.[0] ?? '' }
    }
  }
  if (question.kind === 'text') {
    return { text: question.defaultValue ?? '', checked: false, selected: '', selectedMany: [], freeform: '' }
  }
  if (question.kind === 'number' || question.kind === 'integer') {
    return { text: question.defaultValue !== undefined ? String(question.defaultValue) : '', checked: false, selected: '', selectedMany: [], freeform: '' }
  }
  if (question.kind === 'boolean') {
    return { text: '', checked: question.defaultValue ?? false, selected: '', selectedMany: [], freeform: '' }
  }
  if (question.kind === 'single-select') {
    const recommended = question.options.find((opt) => opt.recommended)?.id ?? (question.required ? question.options[0]?.id ?? '' : '')
    return { text: '', checked: false, selected: recommended, selectedMany: [], freeform: '' }
  }
  if (question.kind === 'multi-select') {
    const recommended = question.options.filter((opt) => opt.recommended).map((opt) => opt.id)
    return { text: '', checked: false, selected: '', selectedMany: recommended, freeform: '' }
  }
  return { text: '', checked: false, selected: '', selectedMany: [], freeform: '' }
}

export function InputRequestCard({
  request,
  response,
  owner,
  interactive,
  disabled,
  onComplete,
}: {
  request: ChatInputRequest
  response?: ChatInputResponseKind
  owner: string
  interactive: boolean
  disabled: boolean
  onComplete?(completion: AgentHostInputCompletion): Promise<void>
}) {
  const questions = request.questions ?? []
  const [drafts, setDrafts] = useState<Record<string, ReturnType<typeof initialQuestionDraft>>>(() =>
    Object.fromEntries(questions.map((q) => [q.id, initialQuestionDraft(q, request.answers?.[q.id])])),
  )
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string>()

  if (!interactive || response !== undefined || !onComplete) {
    return (
      <div className={`ahp-input-request${response ? '' : ' ahp-tool-attention'}`}>
        <strong>{response ? `Input ${response === 'accept' ? 'completed' : response}` : `Input required on ${owner}`}</strong>
        {typeof request.message === 'string' && <p>{request.message}</p>}
      </div>
    )
  }

  const busy = disabled || submitting

  function updateDraft(questionId: string, patch: Partial<ReturnType<typeof initialQuestionDraft>>) {
    setDrafts((current) => ({
      ...current,
      [questionId]: { ...(current[questionId] ?? { text: '', checked: false, selected: '', selectedMany: [], freeform: '' }), ...patch },
    }))
  }

  async function finish(kind: 'accept' | 'decline' | 'cancel'): Promise<void> {
    if (busy || !onComplete) return
    setFormError(undefined)
    let answers: Record<string, ChatInputAnswer> | undefined
    if (kind === 'accept' && questions.length > 0) {
      answers = {}
      for (const q of questions) {
        const current = drafts[q.id] ?? initialQuestionDraft(q, request.answers?.[q.id])
        const label = q.title || q.message
        if (q.kind === 'text') {
          const val = current.text
          if (!val.trim() && !q.required) {
            answers[q.id] = { state: 'skipped' as ChatInputAnswer['state'] } as ChatInputAnswer
            continue
          }
          if (q.required && !val.trim()) {
            setFormError(`Please enter a response for "${label}".`)
            return
          }
          if (q.min !== undefined && val.length < q.min) {
            setFormError(`"${label}" must be at least ${q.min} characters.`)
            return
          }
          answers[q.id] = { state: 'submitted', value: { kind: 'text', value: val } } as ChatInputAnswer
        } else if (q.kind === 'number' || q.kind === 'integer') {
          const trimmed = current.text.trim()
          if (!trimmed) {
            if (q.required) {
              setFormError(`Please enter a number for "${label}".`)
              return
            }
            answers[q.id] = { state: 'skipped' as ChatInputAnswer['state'] } as ChatInputAnswer
            continue
          }
          const num = Number(trimmed)
          if (!Number.isFinite(num) || (q.kind === 'integer' && !Number.isInteger(num))) {
            setFormError(`"${label}" requires a valid ${q.kind}.`)
            return
          }
          if (q.min !== undefined && num < q.min) {
            setFormError(`"${label}" must be at least ${q.min}.`)
            return
          }
          if (q.max !== undefined && num > q.max) {
            setFormError(`"${label}" must be at most ${q.max}.`)
            return
          }
          answers[q.id] = { state: 'submitted', value: { kind: 'number', value: num } } as ChatInputAnswer
        } else if (q.kind === 'boolean') {
          answers[q.id] = { state: 'submitted', value: { kind: 'boolean', value: current.checked } } as ChatInputAnswer
        } else if (q.kind === 'single-select') {
          const free = q.allowFreeformInput ? current.freeform.trim() : ''
          const selected = current.selected || (free ? free : '')
          if (!selected) {
            if (q.required) {
              setFormError(`Please choose an option for "${label}".`)
              return
            }
            answers[q.id] = { state: 'skipped' as ChatInputAnswer['state'] } as ChatInputAnswer
            continue
          }
          answers[q.id] = {
            state: 'submitted',
            value: {
              kind: 'selected',
              value: current.selected || free,
              ...(free ? { freeformValues: [free] } : {}),
            },
          } as ChatInputAnswer
        } else if (q.kind === 'multi-select') {
          const free = q.allowFreeformInput ? current.freeform.trim() : ''
          const count = current.selectedMany.length + (free ? 1 : 0)
          if (count === 0) {
            if (q.required) {
              setFormError(`Please select at least one option for "${label}".`)
              return
            }
            answers[q.id] = { state: 'skipped' as ChatInputAnswer['state'] } as ChatInputAnswer
            continue
          }
          if (q.min !== undefined && count < q.min) {
            setFormError(`Select at least ${q.min} option(s) for "${label}".`)
            return
          }
          if (q.max !== undefined && count > q.max) {
            setFormError(`Select at most ${q.max} option(s) for "${label}".`)
            return
          }
          answers[q.id] = {
            state: 'submitted',
            value: {
              kind: 'selected-many',
              value: current.selectedMany,
              ...(free ? { freeformValues: [free] } : {}),
            },
          } as ChatInputAnswer
        }
      }
    }
    setSubmitting(true)
    try {
      await onComplete({ requestId: request.id, response: kind, ...(answers ? { answers } : {}) })
    } catch (failure) {
      setFormError(failure instanceof Error ? failure.message : 'Could not submit response.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="ahp-input-request ahp-input-card ahp-tool-attention" role="group" aria-label={`Input required on ${owner}`}>
      <strong>Input required on {owner}</strong>
      {typeof request.message === 'string' && <p>{request.message}</p>}
      {request.url && <p className="ahp-input-url">Review URL: <code>{request.url}</code></p>}
      {questions.length > 0 && (
        <div className="ahp-input-questions">
          {questions.map((question) => {
            const draft = drafts[question.id] ?? initialQuestionDraft(question, request.answers?.[question.id])
            const label = question.title || question.message
            return (
              <div className="ahp-input-question" key={question.id}>
                <div className="ahp-input-question-header">
                  {question.title && <strong>{question.title}</strong>}
                  <span>{question.message}{question.required ? ' *' : ''}</span>
                </div>
                {question.kind === 'text' && (
                  <input
                    type="text"
                    aria-label={label}
                    maxLength={question.max ?? MAX_CHAT_TEXT_LENGTH}
                    disabled={busy}
                    value={draft.text}
                    onChange={(event) => updateDraft(question.id, { text: event.target.value })}
                  />
                )}
                {(question.kind === 'number' || question.kind === 'integer') && (
                  <input
                    type="number"
                    aria-label={label}
                    step={question.kind === 'integer' ? 1 : 'any'}
                    min={question.min}
                    max={question.max}
                    disabled={busy}
                    value={draft.text}
                    onChange={(event) => updateDraft(question.id, { text: event.target.value })}
                  />
                )}
                {question.kind === 'boolean' && (
                  <label className="ahp-input-choice">
                    <input
                      type="checkbox"
                      aria-label={label}
                      disabled={busy}
                      checked={draft.checked}
                      onChange={(event) => updateDraft(question.id, { checked: event.target.checked })}
                    />
                    <span>Yes</span>
                  </label>
                )}
                {question.kind === 'single-select' && (
                  <div className="ahp-input-options">
                    <select
                      aria-label={label}
                      disabled={busy}
                      value={draft.selected}
                      onChange={(event) => updateDraft(question.id, { selected: event.target.value })}
                    >
                      <option value="">{question.allowFreeformInput ? 'Custom answer below...' : 'Select an option...'}</option>
                      {question.options.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}{opt.description ? ` — ${opt.description}` : ''}
                        </option>
                      ))}
                    </select>
                    {question.allowFreeformInput && (
                      <input
                        type="text"
                        aria-label={`${label} (custom)`}
                        placeholder="Or enter a custom answer..."
                        disabled={busy}
                        value={draft.freeform}
                        onChange={(event) => updateDraft(question.id, { freeform: event.target.value, ...(event.target.value ? { selected: '' } : {}) })}
                      />
                    )}
                  </div>
                )}
                {question.kind === 'multi-select' && (
                  <div className="ahp-input-options">
                    {question.options.map((opt) => {
                      const checked = draft.selectedMany.includes(opt.id)
                      return (
                        <label className="ahp-input-choice" key={opt.id} title={opt.description}>
                          <input
                            type="checkbox"
                            disabled={busy}
                            checked={checked}
                            onChange={(event) => {
                              const next = event.target.checked
                                ? [...draft.selectedMany, opt.id]
                                : draft.selectedMany.filter((id) => id !== opt.id)
                              updateDraft(question.id, { selectedMany: next })
                            }}
                          />
                          <span>{opt.label}</span>
                        </label>
                      )
                    })}
                    {question.allowFreeformInput && (
                      <input
                        type="text"
                        aria-label={`${label} (additional)`}
                        placeholder="Additional custom entry..."
                        disabled={busy}
                        value={draft.freeform}
                        onChange={(event) => updateDraft(question.id, { freeform: event.target.value })}
                      />
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      <div className="ahp-confirmation-actions">
        <button type="button" className="primary-button ahp-confirm-btn" disabled={busy} onClick={() => { void finish('accept') }}>
          Submit
        </button>
        <button type="button" className="secondary-button ahp-confirm-btn" disabled={busy} onClick={() => { void finish('decline') }}>
          Decline
        </button>
        <button type="button" className="text-button ahp-confirm-btn" disabled={busy} onClick={() => { void finish('cancel') }}>
          Cancel
        </button>
      </div>
      {formError && <p className="message-notice error" role="alert">{formError}</p>}
    </div>
  )
}

function PendingMessageItemCard({
  item,
  kind,
  activeTurnId,
  currentTarget,
  aliases,
  linkedSessions,
  canManage,
  canSteer,
  busy,
  onUpdate,
  onRemove,
}: {
  item: PendingMessage
  kind: AgentHostPendingMessageKind
  activeTurnId?: string
  currentTarget: AgentHostTarget
  aliases: Readonly<Record<string, string>>
  linkedSessions?: readonly LinkedSessionReference[]
  canManage: boolean
  canSteer: boolean
  busy: boolean
  onUpdate?(id: string, update: AgentHostPendingMessageUpdate): Promise<void>
  onRemove?(id: string, kind: AgentHostPendingMessageKind): Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [editText, setEditText] = useState(item.message.text)
  const [operating, setOperating] = useState(false)
  const origin = describeMessageOrigin(item.message, currentTarget, aliases, linkedSessions)
  const disabled = busy || operating

  async function saveEdit(): Promise<void> {
    const trimmed = editText.trim()
    if (!trimmed || !onUpdate || disabled) return
    setOperating(true)
    try {
      await onUpdate(item.id, {
        expectedKind: kind,
        text: trimmed,
        ...(kind === 'steering' && activeTurnId ? { expectedTurnId: activeTurnId } : {}),
      })
      setEditing(false)
    } finally {
      setOperating(false)
    }
  }

  async function toggleKind(): Promise<void> {
    if (!onUpdate || disabled) return
    const nextKind: AgentHostPendingMessageKind = kind === 'steering' ? 'queued' : 'steering'
    if (nextKind === 'steering' && (!canSteer || !activeTurnId)) return
    setOperating(true)
    try {
      await onUpdate(item.id, {
        expectedKind: kind,
        nextKind,
        ...(nextKind === 'steering' && activeTurnId ? { expectedTurnId: activeTurnId } : {}),
      })
    } finally {
      setOperating(false)
    }
  }

  async function remove(): Promise<void> {
    if (!onRemove || disabled) return
    setOperating(true)
    try {
      await onRemove(item.id, kind)
    } finally {
      setOperating(false)
    }
  }

  return (
    <div className="ahp-pending-item" data-pending-kind={kind}>
      <header>
        <Icon name={kind === 'steering' ? 'arrow-right' : 'clock'} />
        <strong>{kind === 'steering' ? 'Steering current turn' : 'Queued for next turn'}</strong>
        {canManage && (onUpdate || onRemove) && (
          <div className="ahp-pending-actions">
            {onUpdate && (kind === 'steering' || canSteer) && (
              <button
                type="button"
                className="text-button"
                disabled={disabled}
                onClick={() => { void toggleKind() }}
              >
                {kind === 'steering' ? 'Move to queue' : 'Steer now'}
              </button>
            )}
            {onUpdate && !editing && (
              <button
                type="button"
                className="text-button"
                disabled={disabled}
                onClick={() => { setEditText(item.message.text); setEditing(true) }}
              >
                Edit
              </button>
            )}
            {onRemove && (
              <IconButton
                icon="close"
                label={`Remove ${kind === 'steering' ? 'steering' : 'queued'} message`}
                disabled={disabled}
                onClick={() => { void remove() }}
              />
            )}
          </div>
        )}
        <span>{origin.provenance?.label ?? origin.senderLabel}</span>
      </header>
      {editing ? (
        <div className="ahp-pending-edit">
          <textarea
            aria-label="Edit pending message"
            rows={2}
            maxLength={MAX_CHAT_TEXT_LENGTH}
            disabled={disabled}
            value={editText}
            onChange={(event) => setEditText(event.target.value)}
          />
          <div className="ahp-confirmation-actions">
            <button type="button" className="primary-button ahp-confirm-btn" disabled={disabled || !editText.trim()} onClick={() => { void saveEdit() }}>
              Save
            </button>
            <button type="button" className="text-button ahp-confirm-btn" disabled={disabled} onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <p>{item.message.text}</p>
      )}
    </div>
  )
}

export function PendingMessagesSection({
  chat,
  currentTarget,
  aliases,
  linkedSessions,
  canManage,
  canSteer,
  busy,
  onUpdate,
  onRemove,
}: {
  chat: ChatState | undefined
  currentTarget: AgentHostTarget
  aliases: Readonly<Record<string, string>>
  linkedSessions?: readonly LinkedSessionReference[]
  canManage: boolean
  canSteer: boolean
  busy: boolean
  onUpdate?(id: string, update: AgentHostPendingMessageUpdate): Promise<void>
  onRemove?(id: string, kind: AgentHostPendingMessageKind): Promise<void>
}) {
  const { steering, queued } = partitionPendingMessages(chat)
  if (!steering.length && !queued.length) return null
  const activeTurnId = chat?.activeTurn?.id
  return (
    <section className="ahp-pending-messages" aria-label="Pending session messages">
      {steering.map((item) => (
        <PendingMessageItemCard
          key={`steer:${item.id}`}
          item={item}
          kind="steering"
          activeTurnId={activeTurnId}
          currentTarget={currentTarget}
          aliases={aliases}
          linkedSessions={linkedSessions}
          canManage={canManage}
          canSteer={canSteer}
          busy={busy}
          onUpdate={onUpdate}
          onRemove={onRemove}
        />
      ))}
      {queued.map((item) => (
        <PendingMessageItemCard
          key={`queue:${item.id}`}
          item={item}
          kind="queued"
          activeTurnId={activeTurnId}
          currentTarget={currentTarget}
          aliases={aliases}
          linkedSessions={linkedSessions}
          canManage={canManage}
          canSteer={canSteer}
          busy={busy}
          onUpdate={onUpdate}
          onRemove={onRemove}
        />
      ))}
    </section>
  )
}
