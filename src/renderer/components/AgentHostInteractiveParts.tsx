import { useState } from 'react'
import type {
  ChatInputQuestion,
  ConfirmationOption,
  InputRequestResponsePart,
  ResponsePart,
  ToolResultContent,
} from '@microsoft/agent-host-protocol'
import type {
  AgentHostBridge,
  AgentHostInputAnswer,
  AgentHostTarget,
} from '../../shared/agentHost'
import { ChatMarkdown } from './ChatMarkdown'
import { Icon } from './Primitives'

type ToolPart = Extract<ResponsePart, { kind: 'toolCall' }>

function formatMarkdownField(value: string | { markdown: string } | undefined): string {
  if (!value) return ''
  return typeof value === 'string' ? value : value.markdown
}

function fileDisplayPath(uriOrPath: string): string {
  try {
    if (uriOrPath.startsWith('file:')) {
      const parsed = new URL(uriOrPath)
      const decoded = decodeURIComponent(parsed.pathname)
      const normalized = /^\/[a-zA-Z]:\//.test(decoded) ? decoded.slice(1) : decoded
      const segments = normalized.split(/[\\/]/).filter(Boolean)
      return segments.slice(-2).join('/') || normalized
    }
  } catch {
    // Fall back to raw string.
  }
  const parts = uriOrPath.split(/[\\/]/).filter(Boolean)
  return parts.slice(-2).join('/') || uriOrPath
}

export function ToolResultItemView({ item }: { item: ToolResultContent }) {
  const [showPatch, setShowPatch] = useState(false)

  if (item.type === 'fileEdit') {
    const raw = item as ToolResultContent & {
      before?: { uri?: string }
      after?: { uri?: string }
      diff?: { added?: number; removed?: number }
      _meta?: { path?: string; kind?: string; patch?: string }
    }
    const targetUri = raw.after?.uri ?? raw.before?.uri
    const label = raw._meta?.path || (targetUri ? fileDisplayPath(targetUri) : 'Modified file')
    const kind = raw._meta?.kind ?? (!raw.before && raw.after ? 'add' : raw.before && !raw.after ? 'delete' : 'update')
    const added = raw.diff?.added ?? 0
    const removed = raw.diff?.removed ?? 0
    const patch = typeof raw._meta?.patch === 'string' ? raw._meta.patch.trim() : ''

    return (
      <div className="ahp-file-edit-card">
        <div className="ahp-file-edit-header">
          <Icon name={kind === 'add' ? 'diff-added' : kind === 'delete' ? 'diff-removed' : 'diff-modified'} />
          <div className="ahp-file-edit-path">
            {targetUri ? <ChatMarkdown source={`[${label}](<${targetUri}>)`} /> : <code>{label}</code>}
          </div>
          <span className="ahp-file-edit-kind" data-kind={kind}>
            {kind === 'add' ? 'Added' : kind === 'delete' ? 'Deleted' : 'Modified'}
          </span>
          {(added > 0 || removed > 0) && (
            <span className="ahp-file-edit-stats" aria-label={`${added} additions, ${removed} deletions`}>
              <span className="is-added">+{added}</span>
              <span className="is-removed">-{removed}</span>
            </span>
          )}
          {patch && (
            <button
              type="button"
              className="text-button ahp-file-edit-toggle"
              onClick={() => setShowPatch((current) => !current)}
            >
              {showPatch ? 'Hide diff' : 'View diff'}
            </button>
          )}
        </div>
        {patch && showPatch && (
          <pre className="ahp-file-edit-patch" aria-label={`Diff for ${label}`}>
            {patch.split(/\r?\n/).map((line, index) => {
              const lineClass = line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')
                ? 'is-hunk'
                : line.startsWith('+')
                  ? 'is-add'
                  : line.startsWith('-')
                    ? 'is-del'
                    : undefined
              return (
                <div key={index} className={lineClass}>
                  {line || ' '}
                </div>
              )
            })}
          </pre>
        )}
      </div>
    )
  }

  if (item.type === 'embeddedResource') {
    if (item.contentType.startsWith('image/')) {
      return (
        <div className="ahp-embedded-image">
          <img src={`data:${item.contentType};base64,${item.data}`} alt="Tool output" />
        </div>
      )
    }
    return <p className="message-notice">Embedded resource ({item.contentType})</p>
  }

  if (item.type === 'resource') {
    const raw = item as ToolResultContent & { uri: string }
    const label = fileDisplayPath(raw.uri)
    return (
      <div className="ahp-resource-item">
        <Icon name="file" />
        <ChatMarkdown source={`[${label}](<${raw.uri}>)`} />
      </div>
    )
  }

  if (item.type === 'subagent') {
    const raw = item as ToolResultContent & { title?: string; agentName?: string; description?: string }
    return (
      <div className="ahp-subagent-card">
        <header>
          <Icon name="hubot" />
          <strong>{raw.title || raw.agentName || 'Subagent'}</strong>
          {raw.agentName && raw.title && raw.agentName !== raw.title && (
            <span className="muted">{raw.agentName}</span>
          )}
        </header>
        {raw.description && <p className="muted">{raw.description}</p>}
      </div>
    )
  }

  return <p className="message-notice">{item.type}</p>
}

export function ToolConfirmationControls({
  turnId,
  tool,
  target,
  bridge,
  readOnly,
  owner,
}: {
  turnId: string
  tool: ToolPart['toolCall']
  target: AgentHostTarget
  bridge: AgentHostBridge | undefined
  readOnly: boolean
  owner: string
}) {
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string>()

  const isParamConfirmation = tool.status === 'pending-confirmation'
  const isResultConfirmation = tool.status === 'pending-result-confirmation'
  if (!isParamConfirmation && !isResultConfirmation) return null

  const title = isParamConfirmation && 'confirmationTitle' in tool
    ? formatMarkdownField(tool.confirmationTitle)
    : isResultConfirmation
      ? 'Approve tool output'
      : 'Approve tool execution'
  const message = 'invocationMessage' in tool ? formatMarkdownField(tool.invocationMessage) : ''
  const serverOptions = isParamConfirmation && 'options' in tool && Array.isArray(tool.options) && tool.options.length > 0
    ? tool.options
    : undefined
  const hasServerOptions = serverOptions !== undefined
  const options: readonly ConfirmationOption[] = serverOptions ?? [
    { id: 'approve', label: 'Approve', kind: 'approve' as ConfirmationOption['kind'] },
    { id: 'deny', label: 'Deny', kind: 'deny' as ConfirmationOption['kind'] },
  ]
  const risk = isParamConfirmation && 'riskAssessment' in tool ? tool.riskAssessment : undefined

  async function decide(option: ConfirmationOption): Promise<void> {
    if (!bridge?.confirmToolCall || submitting || readOnly) return
    setSubmitting(true)
    setError(undefined)
    try {
      await bridge.confirmToolCall(target, {
        turnId,
        toolCallId: tool.toolCallId,
        approved: (option.kind as string) === 'approve',
        resultConfirmation: isResultConfirmation || undefined,
        ...(hasServerOptions ? { selectedOptionId: option.id } : {}),
      })
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not send tool confirmation.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="ahp-approval-bar" role="group" aria-label={title || 'Tool confirmation'}>
      <div className="ahp-approval-body">
        <div className="ahp-approval-header">
          <Icon name="shield" />
          <strong>{title || `Approval required on ${owner}`}</strong>
        </div>
        {message && <div className="ahp-approval-message"><ChatMarkdown source={message} /></div>}
        {risk?.status === 'loading' && (
          <p className="muted ahp-approval-risk"><Icon name="loading" className="codicon-modifier-spin" /><span>Auto-reviewing command safety...</span></p>
        )}
        {risk?.status === 'complete' && (
          <p className="muted ahp-approval-risk">
            <span>Safety review ({Math.round(risk.safety * 100)}%): {formatMarkdownField(risk.reason)}</span>
          </p>
        )}
      </div>
      {!readOnly && bridge?.confirmToolCall && (
        <div className="ahp-approval-actions">
          {options.map((option) => (
            <button
              key={option.id}
              type="button"
              className={(option.kind as string) === 'approve' ? 'primary-button' : 'secondary-button'}
              disabled={submitting}
              onClick={() => { void decide(option) }}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
      {error && <p className="copilot-error message-notice" role="alert">{error}</p>}
    </div>
  )
}

function summarizeSubmittedAnswer(answer: InputRequestResponsePart['request']['answers'] extends Record<string, infer V> | undefined ? V | undefined : unknown): string {
  const item = answer as AgentHostInputAnswer | undefined
  if (!item || item.state === 'skipped') return 'Skipped'
  const val = item.value
  if (val.kind === 'selected') {
    return val.freeformValues?.length ? val.freeformValues.join(', ') : val.value
  }
  if (val.kind === 'selected-many') {
    return [...val.value, ...(val.freeformValues ?? [])].join(', ')
  }
  return String(val.value)
}

export function ChatInputRequestCard({
  part,
  target,
  bridge,
  readOnly,
  owner,
}: {
  part: InputRequestResponsePart
  target: AgentHostTarget
  bridge: AgentHostBridge | undefined
  readOnly: boolean
  owner: string
}) {
  const { request, response } = part
  const questions = request.questions ?? []
  const [textValues, setTextValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {}
    for (const q of questions) {
      if ((q.kind as string) === 'text' && 'defaultValue' in q && q.defaultValue !== undefined) init[q.id] = String(q.defaultValue)
      if (((q.kind as string) === 'number' || (q.kind as string) === 'integer') && 'defaultValue' in q && q.defaultValue !== undefined) {
        init[q.id] = String(q.defaultValue)
      }
    }
    return init
  })
  const [boolValues, setBoolValues] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {}
    for (const q of questions) {
      if ((q.kind as string) === 'boolean' && 'defaultValue' in q) init[q.id] = Boolean(q.defaultValue)
    }
    return init
  })
  const [singleValues, setSingleValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {}
    for (const q of questions) {
      if ((q.kind as string) === 'single-select' && 'options' in q) {
        const rec = q.options.find((o) => o.recommended) ?? q.options[0]
        if (rec) init[q.id] = rec.id
      }
    }
    return init
  })
  const [multiValues, setMultiValues] = useState<Record<string, string[]>>({})
  const [freeformValues, setFreeformValues] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string>()

  async function submit(kind: 'accept' | 'decline' | 'cancel'): Promise<void> {
    if (!bridge?.respondToInput || submitting || readOnly) return
    setSubmitting(true)
    setError(undefined)
    try {
      const answers: Record<string, AgentHostInputAnswer> = {}
      if (kind === 'accept') {
        for (const q of questions) {
          const qKind = q.kind as string
          if (qKind === 'text') {
            const val = (textValues[q.id] ?? '').trim()
            if (q.required && !val) throw new Error(`Please answer: ${q.title || q.message}`)
            answers[q.id] = val
              ? { state: 'submitted', value: { kind: 'text', value: val } }
              : { state: 'skipped' }
          } else if (qKind === 'number' || qKind === 'integer') {
            const raw = (textValues[q.id] ?? '').trim()
            if (!raw) {
              if (q.required) throw new Error(`Enter a valid number for: ${q.title || q.message}`)
              answers[q.id] = { state: 'skipped' }
            } else {
              const num = Number(raw)
              if (!Number.isFinite(num)) throw new Error(`Enter a valid number for: ${q.title || q.message}`)
              answers[q.id] = { state: 'submitted', value: { kind: 'number', value: num } }
            }
          } else if (qKind === 'boolean') {
            answers[q.id] = {
              state: 'submitted',
              value: { kind: 'boolean', value: Boolean(boolValues[q.id]) },
            }
          } else if (qKind === 'single-select') {
            const selected = singleValues[q.id] ?? ''
            const custom = (freeformValues[q.id] ?? '').trim()
            if (selected === '__other__') {
              if (!custom) throw new Error(`Enter your custom response for: ${q.title || q.message}`)
              answers[q.id] = {
                state: 'submitted',
                value: { kind: 'selected', value: custom, freeformValues: [custom] },
              }
            } else if (selected) {
              answers[q.id] = {
                state: 'submitted',
                value: { kind: 'selected', value: selected },
              }
            } else if (q.required) {
              throw new Error(`Select an option for: ${q.title || q.message}`)
            } else {
              answers[q.id] = { state: 'skipped' }
            }
          } else if (qKind === 'multi-select') {
            const chosen = multiValues[q.id] ?? []
            const custom = (freeformValues[q.id] ?? '').trim()
            if (q.required && chosen.length === 0 && !custom) {
              throw new Error(`Select at least one option for: ${q.title || q.message}`)
            }
            answers[q.id] = {
              state: 'submitted',
              value: {
                kind: 'selected-many',
                value: chosen,
                ...(custom ? { freeformValues: [custom] } : {}),
              },
            }
          }
        }
      }
      await bridge.respondToInput(target, {
        requestId: request.id,
        response: kind,
        ...(kind === 'accept' && Object.keys(answers).length > 0 ? { answers } : {}),
      })
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not submit input response.')
    } finally {
      setSubmitting(false)
    }
  }

  const interactive = !response && !readOnly && Boolean(bridge?.respondToInput)

  return (
    <div className={`ahp-input-request ahp-input-request-card${response ? '' : ' ahp-tool-attention'}`}>
      <header className="ahp-input-request-header">
        <Icon name={response ? 'check' : 'question'} />
        <strong>{response ? 'Input completed' : `Input required on ${owner}`}</strong>
        {response && <span className="ahp-input-status-badge">{response}</span>}
      </header>
      {typeof request.message === 'string' && request.message && <p className="ahp-input-request-message">{request.message}</p>}
      {request.url && (
        <p className="ahp-input-request-url">
          <ChatMarkdown source={`[Open requested link](<${request.url}>)`} />
        </p>
      )}
      {response && questions.length > 0 && request.answers && (
        <dl className="ahp-input-summary">
          {questions.map((q) => (
            <div key={q.id}>
              <dt>{q.title || q.message}</dt>
              <dd>{(q.kind as string) === 'text' && 'format' in q && q.format === 'password' ? '••••••••' : summarizeSubmittedAnswer(request.answers?.[q.id])}</dd>
            </div>
          ))}
        </dl>
      )}
      {interactive && questions.length > 0 && (
        <div className="ahp-input-questions">
          {questions.map((q: ChatInputQuestion) => {
            const qKind = q.kind as string
            return (
              <div key={q.id} className="ahp-input-question">
                {q.title && <strong className="ahp-input-question-title">{q.title}</strong>}
                <p className="ahp-input-question-prompt">{q.message}</p>
                {qKind === 'text' && (
                  <input
                    type={'format' in q && q.format === 'password' ? 'password' : 'text'}
                    aria-label={q.title || q.message}
                    value={textValues[q.id] ?? ''}
                    disabled={submitting}
                    placeholder="Enter response..."
                    onChange={(e) => setTextValues((cur) => ({ ...cur, [q.id]: e.target.value }))}
                  />
                )}
                {(qKind === 'number' || qKind === 'integer') && (
                  <input
                    type="number"
                    aria-label={q.title || q.message}
                    value={textValues[q.id] ?? ''}
                    disabled={submitting}
                    step={qKind === 'integer' ? 1 : 'any'}
                    onChange={(e) => setTextValues((cur) => ({ ...cur, [q.id]: e.target.value }))}
                  />
                )}
                {qKind === 'boolean' && (
                  <label className="ahp-input-checkbox">
                    <input
                      type="checkbox"
                      checked={Boolean(boolValues[q.id])}
                      disabled={submitting}
                      onChange={(e) => setBoolValues((cur) => ({ ...cur, [q.id]: e.target.checked }))}
                    />
                    <span>Yes</span>
                  </label>
                )}
                {qKind === 'single-select' && 'options' in q && (
                  <div className="ahp-input-options" role="radiogroup" aria-label={q.title || q.message}>
                    {q.options.map((opt) => (
                      <label key={opt.id} className={`ahp-input-option${singleValues[q.id] === opt.id ? ' is-selected' : ''}`}>
                        <input
                          type="radio"
                          name={`q-${request.id}-${q.id}`}
                          checked={singleValues[q.id] === opt.id}
                          disabled={submitting}
                          onChange={() => setSingleValues((cur) => ({ ...cur, [q.id]: opt.id }))}
                        />
                        <div>
                          <span>{opt.label}{opt.recommended ? ' (Recommended)' : ''}</span>
                          {opt.description && <small>{opt.description}</small>}
                        </div>
                      </label>
                    ))}
                    {q.allowFreeformInput && (
                      <label className={`ahp-input-option${singleValues[q.id] === '__other__' ? ' is-selected' : ''}`}>
                        <input
                          type="radio"
                          name={`q-${request.id}-${q.id}`}
                          checked={singleValues[q.id] === '__other__'}
                          disabled={submitting}
                          onChange={() => setSingleValues((cur) => ({ ...cur, [q.id]: '__other__' }))}
                        />
                        <div className="ahp-input-freeform">
                          <span>Other</span>
                          {singleValues[q.id] === '__other__' && (
                            <input
                              type="text"
                              aria-label={`Custom answer for ${q.title || q.message}`}
                              value={freeformValues[q.id] ?? ''}
                              disabled={submitting}
                              placeholder="Type your answer..."
                              onChange={(e) => setFreeformValues((cur) => ({ ...cur, [q.id]: e.target.value }))}
                            />
                          )}
                        </div>
                      </label>
                    )}
                  </div>
                )}
                {qKind === 'multi-select' && 'options' in q && (
                  <div className="ahp-input-options" role="group" aria-label={q.title || q.message}>
                    {q.options.map((opt) => {
                      const checked = (multiValues[q.id] ?? []).includes(opt.id)
                      return (
                        <label key={opt.id} className={`ahp-input-option${checked ? ' is-selected' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={submitting}
                            onChange={(e) => {
                              setMultiValues((cur) => {
                                const prev = cur[q.id] ?? []
                                return {
                                  ...cur,
                                  [q.id]: e.target.checked ? [...prev, opt.id] : prev.filter((id) => id !== opt.id),
                                }
                              })
                            }}
                          />
                          <div>
                            <span>{opt.label}</span>
                            {opt.description && <small>{opt.description}</small>}
                          </div>
                        </label>
                      )
                    })}
                    {q.allowFreeformInput && (
                      <input
                        type="text"
                        aria-label={`Additional input for ${q.title || q.message}`}
                        value={freeformValues[q.id] ?? ''}
                        disabled={submitting}
                        placeholder="Additional answer (optional)..."
                        onChange={(e) => setFreeformValues((cur) => ({ ...cur, [q.id]: e.target.value }))}
                      />
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      {interactive && (
        <div className="ahp-input-actions">
          <button type="button" className="primary-button" disabled={submitting} onClick={() => { void submit('accept') }}>
            Submit
          </button>
          <button type="button" className="secondary-button" disabled={submitting} onClick={() => { void submit('decline') }}>
            Decline
          </button>
          <button type="button" className="secondary-button" disabled={submitting} onClick={() => { void submit('cancel') }}>
            Cancel
          </button>
        </div>
      )}
      {error && <p className="copilot-error message-notice" role="alert">{error}</p>}
    </div>
  )
}
