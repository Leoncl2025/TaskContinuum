import { memo, startTransition, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FocusEvent, MutableRefObject, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import stripAnsi from 'strip-ansi'
import type { PendingMessage, ResponsePart, TerminalState, ToolResultContent, Turn } from '@microsoft/agent-host-protocol'
import { agentHostKey, agentProviderIcon, agentProviderLabel, inferAgentHostProvider, MAX_QUEUED_CHAT_MESSAGES, MAX_SESSION_TITLE_LENGTH } from '../../shared/agentHost'
import type { AgentHostBridge, AgentHostHistoryTransfer, AgentHostSessionConfigPatch, AgentHostTarget, AgentHostView } from '../../shared/agentHost'
import type { GroupSessionId } from '../../shared/groupSessions'
import type { TaskRecord } from '../../shared/tasks'
import type { WorkspaceSnapshot } from '../../shared/workspace'
import { MAX_CHAT_TEXT_LENGTH } from '../../shared/chatAttachments'
import type { ChatImageAttachment } from '../../shared/chatAttachments'
import { ChatInputRequestCard, ToolConfirmationControls, ToolResultItemView } from './AgentHostInteractiveParts'
import { ChatMarkdown } from './ChatMarkdown'
import { ChatLinkActiveContext, ChatLinkTargetContext } from '../chat/chatLinkContext'
import { copyMarkdownSelection } from '../chat/copyMarkdownSelection'
import { ChatImages, ChatImageStatus } from './ChatImages'
import { messageImages as imagesFor } from '../chat/messageImages'
import { formatRequestedModelSummary } from '../chat/turnModelSummary'
import { formatTurnTimestamps } from '../chat/turnTime'
import { useChatImageInput } from '../chat/useChatImageInput'
import { readModelPreference, saveModelPreference } from '../chat/modelPreferences'
import { Dialog, Icon, IconButton } from './Primitives'
import { AgentHostModelOptions, AgentHostSessionConfigOptions } from './AgentHostModelConfig'
import { modelConfigErrors } from '../../shared/agentHostModelConfig'
import type { ModelConfig } from '../../shared/agentHostModelConfig'
import { sessionTitle } from '../chat/useSessionTitles'
import type { SessionTitleUpdate } from '../chat/useSessionTitles'
import { machineDisplayName } from '../../shared/machineAliases'
import { machineLabel, useLocalMachineDevice, useMachineAliases } from '../machineAliases'
import { resolveTurnActorName, useUserProfile } from '../userProfile'
import type { TurnActorMetadata, UserProfileValue } from '../userProfile'
import { describeMessageOrigin, summarizeCollaborationTool } from '../chat/messageOrigin'
import type { LinkedSessionReference } from '../chat/messageOrigin'
import type { SessionBinding } from '../chat/sessionBindings'

function terminalText(state: TerminalState | undefined): string {
  return state ? stripAnsi(state.content.map((part) => part.type === 'command' ? part.output : part.value).join('')) : ''
}

const EMPTY_TERMINALS: Record<string, TerminalState> = Object.freeze({})
const EMPTY_TERMINAL_STATUS: NonNullable<AgentHostView['terminalStatus']> = Object.freeze({})
const EMPTY_MODELS: readonly Awaited<ReturnType<AgentHostBridge['models']>>[number][] = Object.freeze([])
const EMPTY_MODEL_CONFIG: ModelConfig = Object.freeze({})
const EMPTY_CONFIG_ERRORS: readonly string[] = Object.freeze([])
const EMPTY_COMPOSER_COMMANDS: readonly AgentHostComposerCommand[] = Object.freeze([])

function toolResultContentItemEquivalent(left: ToolResultContent, right: ToolResultContent): boolean {
  if (left === right) return true
  if (left.type !== right.type) return false
  if (left.type === 'text' && right.type === 'text') return left.text === right.text
  if (left.type === 'terminal' && right.type === 'terminal') {
    return left.resource === right.resource
      && left.title === right.title
      && left.result?.exitCode === right.result?.exitCode
      && left.result?.preview === right.result?.preview
      && left.result?.truncated === right.result?.truncated
  }
  if (left.type === 'fileEdit' && right.type === 'fileEdit') {
    const lm = (left as unknown as { _meta?: Record<string, unknown> })._meta
    const rm = (right as unknown as { _meta?: Record<string, unknown> })._meta
    return left.before?.uri === right.before?.uri
      && left.after?.uri === right.after?.uri
      && left.diff?.added === right.diff?.added
      && left.diff?.removed === right.diff?.removed
      && lm?.patch === rm?.patch
      && lm?.kind === rm?.kind
  }
  return JSON.stringify(left) === JSON.stringify(right)
}

function turnPartsEquivalent(left: Turn, right: Turn): boolean {
  if (left === right) return true
  if (left.id !== right.id || left.state !== 'complete' || right.state !== 'complete') return false
  if (left.startedAt !== right.startedAt || left.duration !== right.duration || left.message.text !== right.message.text) return false
  if (left.responseParts.length !== right.responseParts.length) return false
  for (let index = 0; index < left.responseParts.length; index++) {
    const lp = left.responseParts[index]
    const rp = right.responseParts[index]
    if (lp.kind !== rp.kind) return false
    if ((lp.kind === 'markdown' || lp.kind === 'reasoning') && rp.kind === lp.kind) {
      if (lp.content !== rp.content) return false
    } else if (lp.kind === 'inputRequest' && rp.kind === 'inputRequest') {
      if (
        lp.response !== rp.response
        || lp.request.id !== rp.request.id
        || JSON.stringify(lp.request.answers) !== JSON.stringify(rp.request.answers)
      ) {
        return false
      }
    } else if (lp.kind === 'toolCall' && rp.kind === 'toolCall') {
      if (lp.toolCall.toolCallId !== rp.toolCall.toolCallId
        || lp.toolCall.status !== rp.toolCall.status
        || lp.toolCall.invocationMessage !== rp.toolCall.invocationMessage
        || ('success' in lp.toolCall ? lp.toolCall.success : undefined) !== ('success' in rp.toolCall ? rp.toolCall.success : undefined)
        || ('error' in lp.toolCall ? lp.toolCall.error?.message : undefined) !== ('error' in rp.toolCall ? rp.toolCall.error?.message : undefined)) {
        return false
      }
      const lc = 'content' in lp.toolCall ? lp.toolCall.content ?? [] : []
      const rc = 'content' in rp.toolCall ? rp.toolCall.content ?? [] : []
      if (lc.length !== rc.length) return false
      for (let ci = 0; ci < lc.length; ci++) {
        if (!toolResultContentItemEquivalent(lc[ci], rc[ci])) return false
      }
    }
  }
  return true
}

type DisplayedTurn = Turn | NonNullable<NonNullable<AgentHostView['chat']>['activeTurn']>

function turnReferencesTerminal(turn: DisplayedTurn): boolean {
  for (const part of turn.responseParts) {
    if (part.kind === 'toolCall' && 'content' in part.toolCall && part.toolCall.content?.some((item) => item.type === 'terminal')) {
      return true
    }
  }
  return false
}

const SUBMISSION_META_KEY = 'taskcontinuumSubmissionId'

function deepEqualValue(left: unknown, right: unknown, skipKey?: string): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let idx = 0; idx < left.length; idx += 1) {
      if (!deepEqualValue(left[idx], right[idx])) return false
    }
    return true
  }
  const leftObj = left as Record<string, unknown>
  const rightObj = right as Record<string, unknown>
  const keys = new Set([...Object.keys(leftObj), ...Object.keys(rightObj)])
  if (skipKey) keys.delete(skipKey)
  for (const key of keys) {
    if (!deepEqualValue(leftObj[key], rightObj[key])) return false
  }
  return true
}

function pendingMessageEquivalent(left: PendingMessage | undefined, right: PendingMessage | undefined): boolean {
  if (left === right) return true
  if (!left || !right || left.id !== right.id) return false
  const leftAtt = left.message.attachments ?? []
  const rightAtt = right.message.attachments ?? []
  if (leftAtt.length !== rightAtt.length) return false
  for (let idx = 0; idx < leftAtt.length; idx += 1) {
    const a = leftAtt[idx]
    const b = rightAtt[idx]
    if (a.type !== b.type) return false
    if (a.type === 'embeddedResource' && b.type === 'embeddedResource') {
      if (a.data.length !== b.data.length || a.data !== b.data || !deepEqualValue(a, b, 'data')) return false
    } else if (!deepEqualValue(a, b)) {
      return false
    }
  }
  return deepEqualValue(left.message, right.message, 'attachments')
}

function retainChatHistory(previous: AgentHostView | undefined, value: AgentHostView): AgentHostView {
  const nextSessionConfig = previous?.sessionConfig && value.sessionConfig && deepEqualValue(previous.sessionConfig, value.sessionConfig)
    ? previous.sessionConfig
    : value.sessionConfig
  const sessionConfigPatch = nextSessionConfig !== value.sessionConfig ? { sessionConfig: nextSessionConfig } : undefined
  if (value.chat === undefined && previous?.chat) return { ...value, ...sessionConfigPatch, chat: previous.chat }
  if (!value.chat || !previous?.chat) return sessionConfigPatch ? { ...value, ...sessionConfigPatch } : value

  let chatChanged = false
  let nextSteering = value.chat.steeringMessage
  let steeringIdentical = nextSteering === previous.chat.steeringMessage
  if (nextSteering && previous.chat.steeringMessage && pendingMessageEquivalent(previous.chat.steeringMessage, nextSteering)) {
    nextSteering = previous.chat.steeringMessage
    steeringIdentical = true
    if (nextSteering !== value.chat.steeringMessage) chatChanged = true
  }

  let nextQueued = value.chat.queuedMessages
  const prevQueued = previous.chat.queuedMessages
  let queuedIdentical = (nextQueued?.length ?? 0) === 0 && (prevQueued?.length ?? 0) === 0
  if (nextQueued?.length && prevQueued?.length) {
    const prevQueuedById = new Map<string, PendingMessage>()
    for (const item of prevQueued) prevQueuedById.set(item.id, item)
    let reusedQueued = false
    let sameOrderAndRefs = nextQueued.length === prevQueued.length
    const mergedQueued = nextQueued.map((item, idx) => {
      const prior = prevQueuedById.get(item.id)
      if (prior && pendingMessageEquivalent(prior, item)) {
        reusedQueued = true
        if (prevQueued[idx] !== prior) sameOrderAndRefs = false
        return prior
      }
      sameOrderAndRefs = false
      return item
    })
    queuedIdentical = sameOrderAndRefs
    if (reusedQueued) {
      nextQueued = mergedQueued
      chatChanged = true
    }
  }

  let nextTurns = value.chat.turns
  let turnsIdentical = false
  if (value.chat.turnsOmitted) {
    nextTurns = previous.chat.turns
    turnsIdentical = true
    chatChanged = true
  } else {
    turnsIdentical = nextTurns.length === 0 && previous.chat.turns.length === 0
    if (nextTurns.length > 0 && previous.chat.turns.length > 0) {
      const prevById = new Map<string, Turn>()
      for (const turn of previous.chat.turns) prevById.set(turn.id, turn)
      let reusedAny = false
      let allIdentical = nextTurns.length === previous.chat.turns.length
      const mergedTurns = nextTurns.map((turn, idx) => {
        const prior = prevById.get(turn.id)
        if (prior && turnPartsEquivalent(prior, turn)) {
          reusedAny = true
          if (previous.chat!.turns[idx] !== prior) allIdentical = false
          return prior
        }
        allIdentical = false
        return turn
      })
      turnsIdentical = allIdentical
      if (reusedAny) {
        nextTurns = mergedTurns
        chatChanged = true
      }
    }
  }

  if (turnsIdentical
    && steeringIdentical
    && queuedIdentical
    && !value.chat.activeTurn && !previous.chat.activeTurn
    && value.chat.title === previous.chat.title
    && value.chat.modifiedAt === previous.chat.modifiedAt
    && value.chat.turnsNextCursor === previous.chat.turnsNextCursor
    && value.chat.turnsRevision === previous.chat.turnsRevision
    && value.chat.draft?.text === previous.chat.draft?.text) {
    return { ...value, ...sessionConfigPatch, chat: previous.chat }
  }
  if (chatChanged) {
    return {
      ...value,
      ...sessionConfigPatch,
      chat: {
        ...value.chat,
        turns: nextTurns,
        turnsOmitted: false,
        ...(nextSteering !== undefined ? { steeringMessage: nextSteering } : {}),
        ...(nextQueued !== undefined ? { queuedMessages: nextQueued } : {}),
      },
    }
  }
  return sessionConfigPatch ? { ...value, ...sessionConfigPatch } : value
}

function historyTransferLabel(progress: AgentHostHistoryTransfer): string {
  return progress.kind === 'recent' ? 'Loading recent history...' : progress.kind === 'earlier' ? 'Loading earlier history...'
    : progress.resumed ? 'Resuming history...' : 'Syncing history...'
}

function hostViewTitle(view: AgentHostView): string | undefined {
  return sessionTitle(view.target, view.chat?.title) ?? sessionTitle(view.target, view.sessionTitle)
}

function chatActivityTimestamps(chat: NonNullable<AgentHostView['chat']>, hasMoreHistory?: boolean): { updatedAt: string; createdAt?: string } {
  let latest = Date.parse(chat.modifiedAt)
  if (!Number.isFinite(latest)) latest = -1
  const activeStart = chat.activeTurn?.startedAt ? Date.parse(chat.activeTurn.startedAt) : -1
  if (Number.isFinite(activeStart) && activeStart > latest) latest = activeStart
  const lastTurn = chat.turns.at(-1)
  if (lastTurn?.startedAt) {
    const ended = Date.parse(lastTurn.startedAt) + (lastTurn.duration ?? 0)
    if (Number.isFinite(ended) && ended > latest) latest = ended
  }
  const firstStart = !hasMoreHistory ? chat.turns[0]?.startedAt : undefined
  return {
    updatedAt: latest >= 0 && chat.modifiedAt !== '' || latest > 0 ? new Date(latest).toISOString() : chat.modifiedAt,
    ...(firstStart && Number.isFinite(Date.parse(firstStart)) ? { createdAt: firstStart } : {}),
  }
}

type TerminalStatus = NonNullable<AgentHostView['terminalStatus']>
type ToolPart = Extract<ResponsePart, { kind: 'toolCall' }>
type ReasoningPart = Extract<ResponsePart, { kind: 'reasoning' }>
type ThinkingStepPart = ReasoningPart | ToolPart
type ResponseContext = {
  turnId: string
  target: AgentHostTarget
  readOnly: boolean
  terminals: Record<string, TerminalState>
  terminalStatus: TerminalStatus
  owner: string
  bridge: AgentHostBridge | undefined
  watchId: string | undefined
}

function latestReasoningPreview(content: string): string {
  const lines = content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('```'))
  const candidate = lines.at(-1)
  if (!candidate) return 'Thinking...'
  const cleaned = candidate
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*>]\s+/, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return (cleaned || 'Thinking...').slice(0, 140)
}

function toolFailed(tool: ToolPart['toolCall']): boolean {
  return 'success' in tool && tool.success === false || 'error' in tool && Boolean(tool.error)
}

function toolDescription(tool: ToolPart['toolCall']): string {
  const message = 'pastTenseMessage' in tool ? tool.pastTenseMessage : 'invocationMessage' in tool ? tool.invocationMessage : undefined
  const base = (typeof message === 'string' ? message : message?.markdown) || tool.intention || ''
  const collabSummary = summarizeCollaborationTool(tool)
  if (!collabSummary) return base
  return base ? `${base} — ${collabSummary}` : collabSummary
}

function routineTool(tool: ToolPart['toolCall']): boolean {
  return !toolFailed(tool) && (tool.status === 'completed' || tool.status === 'running' || tool.status === 'streaming')
}

function ToolActivity({ parts, ...context }: ResponseContext & { parts: ToolPart[] }) {
  const [expanded, setExpanded] = useState(false)
  const running = parts.filter((part) => part.toolCall.status !== 'completed')
  const current = running.at(-1)?.toolCall
  const counts = new Map<string, number>()
  for (const { toolCall } of parts) {
    const name = toolCall.displayName || toolCall.toolName
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const description = current ? `Running: ${toolDescription(current) || current.displayName || current.toolName}`
    : [...counts].map(([name, count]) => count > 1 ? `${name} (${count})` : name).join(', ')
  return <details className="ahp-activity" open={expanded} data-running={Boolean(current)}>
    <summary aria-label={`${parts.length} tool calls, ${current ? `${running.length} running` : 'completed'}`} onClick={(event) => { event.preventDefault(); setExpanded(!expanded) }}>
      <Icon name={current ? 'loading' : 'check'} className={current ? 'codicon-modifier-spin' : ''} />
      <span className="ahp-activity-label">{parts.length} tool calls</span>
      <span className="ahp-activity-description" title={description}>{description}</span>
      <Icon name="chevron-right" className="ahp-disclosure" />
    </summary>
    {expanded && <div className="ahp-activity-details">{parts.map((part) => <ToolResponse key={part.toolCall.toolCallId} part={part} {...context} />)}</div>}
  </details>
}

function ToolResponse({ part, turnId, target, readOnly, terminals, terminalStatus, owner, bridge, watchId }: ResponseContext & { part: ToolPart }) {
  const tool = part.toolCall
  const content = 'content' in tool ? tool.content ?? [] : []
  const pending = tool.status === 'pending-confirmation' || tool.status === 'pending-result-confirmation' || tool.status === 'auth-required'
  const failed = toolFailed(tool)
  const name = tool.displayName || tool.toolName
  const description = toolDescription(tool)
  const status = failed ? 'failed' : tool.status.replaceAll('-', ' ')
  const [openChoice, setOpenChoice] = useState<boolean>()
  const expanded = openChoice ?? (tool.status === 'running' || pending || failed)
  const [requests, setRequests] = useState<Record<string, { state: 'loading' | 'ready' | 'error'; error?: string }>>({})
  const [leaseId] = useState(() => crypto.randomUUID())
  const resources = [...new Set(content.flatMap((item) => item.type === 'terminal' ? [item.resource] : []))]
  const resourcesKey = JSON.stringify(resources)

  useEffect(() => {
    if (!expanded || !bridge || !watchId) return
    const resources = JSON.parse(resourcesKey) as string[]
    let cancelled = false
    for (const resource of resources) {
      void bridge.terminal(watchId, resource, leaseId).then(() => {
        if (!cancelled) setRequests((current) => ({ ...current, [resource]: { state: 'ready' } }))
      }).catch((failure: unknown) => {
        if (!cancelled) setRequests((current) => ({ ...current, [resource]: { state: 'error', error: failure instanceof Error ? failure.message : 'Terminal output is unavailable.' } }))
      })
    }
    return () => {
      cancelled = true
      for (const resource of resources) void bridge.releaseTerminal(watchId, resource, leaseId).catch(() => { console.error('Could not release Agent Host terminal output.') })
    }
  }, [bridge, watchId, expanded, resourcesKey, leaseId])

  const retry = (resource: string) => {
    if (!bridge || !watchId) return
    setRequests((current) => ({ ...current, [resource]: { state: 'loading' } }))
    void bridge.terminal(watchId, resource, leaseId, true).then(() => {
      setRequests((current) => ({ ...current, [resource]: { state: 'ready' } }))
    }).catch((failure: unknown) => {
      setRequests((current) => ({ ...current, [resource]: { state: 'error', error: failure instanceof Error ? failure.message : 'Terminal output is unavailable.' } }))
    })
  }

  return <div className={`ahp-tool-entry${pending || failed ? ' ahp-tool-attention' : ''}`}>
    <details className="ahp-tool" open={expanded}>
      <summary aria-label={`${name}, ${status}`} onClick={(event) => {
        event.preventDefault()
        if (!expanded) setRequests((current) => Object.fromEntries(resources.map((resource) => [resource, current[resource]?.state === 'error' ? current[resource] : { state: 'loading' as const }])))
        setOpenChoice(!expanded)
      }}>
        <Icon name={failed ? 'error' : pending ? 'shield' : tool.status === 'completed' ? 'check' : tool.status === 'cancelled' ? 'circle-slash' : 'tools'} />
        <strong title={name}>{name}</strong>
        {description && description !== name && <span className="ahp-tool-description" title={description}>{description}</span>}
        {tool.status !== 'completed' || failed ? <span className="ahp-tool-status">{status}</span> : null}
        <Icon name="chevron-right" className="ahp-disclosure" />
      </summary>
      {expanded && content.length > 0 && <div className="ahp-tool-content">{content.map((item, index) => {
        if (item.type === 'text') return <ChatMarkdown key={index} source={item.text} />
        if (item.type !== 'terminal') return <ToolResultItemView key={index} item={item} />
        const state = terminals[item.resource]
        const status = terminalStatus[item.resource]
        const request = requests[item.resource]
        const preview = stripAnsi(item.result?.preview ?? '')
        const failure = status?.state === 'error' ? status.error : request?.state === 'error' ? request.error : undefined
        const loading = status?.state === 'loading' || request?.state === 'loading' && !state || !state && !failure && !request && expanded && Boolean(watchId)
        const needsRetry = !state && request?.state === 'ready' && !loading
        return <div key={`${item.resource}:${index}`} className="ahp-terminal-output">
          <pre className="ahp-terminal" aria-label={`${item.title || 'Terminal output'} on ${owner}`} title={`Terminal on ${owner}`}>{terminalText(state) || preview || (state ? 'No terminal output yet.' : 'No terminal output loaded.')}</pre>
          {!state && preview && <p className="message-notice">Preview only - full terminal output has not loaded.</p>}
          {loading && <p className="message-notice" role="status">Loading terminal output...</p>}
          {failure && <p className="message-notice error" role="alert">{failure}</p>}
          {needsRetry && !failure && <p className="message-notice" role="status">Terminal output was not restored after reconnect.</p>}
          {(failure || needsRetry) && <button type="button" className="text-button" disabled={!watchId || loading} onClick={() => retry(item.resource)}>Retry terminal output</button>}
        </div>
      })}</div>}
    </details>
    {pending && <p className="message-notice" role="status">{tool.status === 'auth-required' ? 'Authentication required' : 'Awaiting confirmation'} on {owner}</p>}
    {(tool.status === 'pending-confirmation' || tool.status === 'pending-result-confirmation') && (
      <ToolConfirmationControls turnId={turnId} tool={tool} target={target} bridge={bridge} readOnly={readOnly} owner={owner} />
    )}
    {failed && <p className="message-notice error" role="alert">{'error' in tool && tool.error ? tool.error.message : 'The tool reported a failure. Review its output for details.'}</p>}
    {tool.status === 'cancelled' && tool.reasonMessage && <p className="message-notice">{typeof tool.reasonMessage === 'string' ? tool.reasonMessage : tool.reasonMessage.markdown}</p>}
  </div>
}

function ThinkingThoughtItem({ stepKey, part, compact }: { stepKey: string; part: ReasoningPart; compact: boolean }) {
  const [manualOpen, setManualOpen] = useState(false)
  const trimmed = part.content.trim()
  if (!trimmed) {
    return (
      <div className="ahp-thinking-thought" data-thinking-step-key={stepKey}>
        <Icon name="lightbulb" />
        <p className="ahp-thinking-placeholder muted">Thinking...</p>
      </div>
    )
  }
  if (compact && !manualOpen) {
    const preview = latestReasoningPreview(trimmed)
    return (
      <button
        type="button"
        className="ahp-thinking-thought is-compact"
        data-thinking-step-key={stepKey}
        title="Click to expand this reasoning step"
        onClick={() => setManualOpen(true)}
      >
        <Icon name="lightbulb" />
        <span>{preview}</span>
        <Icon name="chevron-right" className="ahp-disclosure" />
      </button>
    )
  }
  return (
    <div className="ahp-thinking-thought" data-thinking-step-key={stepKey}>
      <Icon name="lightbulb" />
      <div className="ahp-thinking-thought-body">
        <ChatMarkdown source={part.content} />
      </div>
      {compact && manualOpen && (
        <button
          type="button"
          className="ahp-thinking-thought-fold"
          aria-label="Collapse reasoning step"
          title="Collapse reasoning step"
          onClick={() => setManualOpen(false)}
        >
          <Icon name="fold" />
        </button>
      )}
    </div>
  )
}

type ThinkingModeChoice = 'auto' | 'rolling' | 'expanded' | 'collapsed'
type ThinkingFocusTarget =
  | { kind: 'header'; buttonClass: 'ahp-thinking-expand-btn' | 'ahp-thinking-summary'; reasoningKey: string }
  | { kind: 'step'; stepKey: string; buttonIndex: number }

function reasoningPartKey(part: ReasoningPart, fallbackIndex: number): string {
  return 'id' in part && typeof part.id === 'string' && part.id ? part.id : `idx-${fallbackIndex}`
}

function ThinkingActivity({
  steps,
  isLive,
  responsesScopeId,
  reasoningKeys,
  modeChoice: controlledModeChoice,
  onModeChoiceChange,
  onFocusCaptureTarget,
  onBlurCaptureTarget,
  ...context
}: ResponseContext & {
  steps: ThinkingStepPart[]
  isLive: boolean
  responsesScopeId?: string
  reasoningKeys?: readonly string[]
  modeChoice?: ThinkingModeChoice
  onModeChoiceChange?: (next: ThinkingModeChoice) => void
  onFocusCaptureTarget?: (event: FocusEvent<HTMLElement>, primaryReasoningKey: string) => void
  onBlurCaptureTarget?: (event: FocusEvent<HTMLElement>) => void
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const [internalModeChoice, setInternalModeChoice] = useState<ThinkingModeChoice>('auto')
  const [pausedFollow, setPausedFollow] = useState(false)
  const modeChoice = controlledModeChoice ?? internalModeChoice
  const setModeChoice = (next: ThinkingModeChoice): void => {
    if (onModeChoiceChange) onModeChoiceChange(next)
    else setInternalModeChoice(next)
  }

  const effectiveMode: 'rolling' | 'expanded' | 'collapsed' =
    modeChoice === 'auto' ? (isLive ? 'rolling' : 'collapsed') : modeChoice

  const reasoningParts = steps.filter((step): step is ReasoningPart => step.kind === 'reasoning')
  const toolParts = steps.filter((step): step is ToolPart => step.kind === 'toolCall')
  const runningTools = toolParts.filter((part) => part.toolCall.status !== 'completed')
  const currentRunning = runningTools.at(-1)?.toolCall

  const counts = new Map<string, number>()
  for (const { toolCall } of toolParts) {
    const name = toolCall.displayName || toolCall.toolName
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const toolBreakdown = [...counts]
    .map(([name, count]) => (count > 1 ? `${name} (${count})` : name))
    .join(', ')

  const lastStep = steps.at(-1)
  const statusText = currentRunning
    ? `Running: ${toolDescription(currentRunning) || currentRunning.displayName || currentRunning.toolName}`
    : isLive && lastStep?.kind === 'reasoning'
      ? latestReasoningPreview(lastStep.content)
      : toolBreakdown || latestReasoningPreview(reasoningParts.at(-1)?.content ?? '')

  const primaryLabel = isLive
    ? toolParts.length > 0
      ? `Thinking · ${toolParts.length} ${toolParts.length === 1 ? 'tool call' : 'tool calls'}`
      : 'Thinking'
    : toolParts.length > 0
      ? `Thought · ${toolParts.length} ${toolParts.length === 1 ? 'tool call' : 'tool calls'}`
      : `Thought · ${reasoningParts.length} ${reasoningParts.length === 1 ? 'step' : 'steps'}`

  const summaryAriaLabel = `${primaryLabel}, ${isLive ? 'in progress' : 'completed'}`

  const entries: (
    | { key: string; kind: 'reasoning'; part: ReasoningPart; isLatestReasoning: boolean }
    | { key: string; kind: 'tools'; parts: ToolPart[] }
  )[] = []
  let seenReasoning = 0
  for (const [index, step] of steps.entries()) {
    if (step.kind === 'reasoning') {
      seenReasoning += 1
      const id = 'id' in step && typeof step.id === 'string' && step.id ? step.id : String(index)
      entries.push({
        key: `reasoning:${id}`,
        kind: 'reasoning',
        part: step,
        isLatestReasoning: seenReasoning === reasoningParts.length,
      })
    } else {
      const previous = entries.at(-1)
      if (previous?.kind === 'tools') previous.parts.push(step)
      else entries.push({ key: `tools:${step.toolCall.toolCallId}`, kind: 'tools', parts: [step] })
    }
  }

  const scrollSignal = steps
    .map((item) =>
      item.kind === 'reasoning'
        ? `r:${item.content.length}`
        : `t:${item.toolCall.toolCallId}:${item.toolCall.status}:${'content' in item.toolCall ? item.toolCall.content?.length ?? 0 : 0}`,
    )
    .join('|')

  useLayoutEffect(() => {
    if (effectiveMode !== 'rolling' || !stickToBottomRef.current) return
    const viewport = viewportRef.current
    if (!viewport) return
    viewport.scrollTop = viewport.scrollHeight
    lastScrollTopRef.current = viewport.scrollTop
  }, [effectiveMode, scrollSignal])

  function resumeFollow(): void {
    stickToBottomRef.current = true
    setPausedFollow(false)
    const viewport = viewportRef.current
    if (viewport) {
      viewport.scrollTop = viewport.scrollHeight
      lastScrollTopRef.current = viewport.scrollTop
    }
  }

  function toggleHeader(): void {
    if (effectiveMode === 'collapsed') {
      stickToBottomRef.current = true
      setPausedFollow(false)
      setModeChoice(isLive ? 'auto' : 'expanded')
    } else {
      setModeChoice('collapsed')
    }
  }

  function toggleExpandAll(): void {
    if (effectiveMode === 'expanded') {
      if (isLive) {
        stickToBottomRef.current = true
        setPausedFollow(false)
        setModeChoice('auto')
      } else {
        setModeChoice('collapsed')
      }
    } else {
      setModeChoice('expanded')
    }
  }

  const primaryReasoningKey = reasoningKeys?.[0] ?? (reasoningParts[0] ? reasoningPartKey(reasoningParts[0], 0) : 'idx-0')

  return (
    <section
      className={`ahp-thinking-card mode-${effectiveMode}`}
      data-live={isLive || undefined}
      data-mode={effectiveMode}
      data-responses-scope={responsesScopeId}
      data-thinking-reasoning-keys={reasoningKeys?.join(' ')}
      aria-label="Agent thinking process"
      onFocusCapture={onFocusCaptureTarget ? (event) => onFocusCaptureTarget(event, primaryReasoningKey) : undefined}
      onBlurCapture={onBlurCaptureTarget}
    >
      <div className="ahp-thinking-header">
        <button
          type="button"
          className="ahp-thinking-summary"
          aria-label={summaryAriaLabel}
          aria-expanded={effectiveMode !== 'collapsed'}
          onClick={toggleHeader}
        >
          <Icon
            name={isLive ? 'loading' : 'lightbulb'}
            className={isLive ? 'codicon-modifier-spin ahp-thinking-live-icon' : 'ahp-thinking-done-icon'}
          />
          <span className="ahp-activity-label">{primaryLabel}</span>
          <span className="ahp-activity-description" title={statusText}>{statusText}</span>
          <Icon name="chevron-right" className={`ahp-disclosure${effectiveMode !== 'collapsed' ? ' is-open' : ''}`} />
        </button>
        <button
          type="button"
          className="markdown-expand-button ahp-thinking-expand-btn"
          data-active={effectiveMode === 'expanded' || undefined}
          aria-label={
            effectiveMode === 'expanded'
              ? isLive
                ? 'Restore rolling thinking window'
                : 'Collapse thinking process'
              : 'Expand full thinking process'
          }
          aria-pressed={effectiveMode === 'expanded'}
          onClick={toggleExpandAll}
        >
          <Icon name={effectiveMode === 'expanded' ? 'fold' : 'unfold'} />
          <span>{effectiveMode === 'expanded' ? (isLive ? 'Rolling view' : 'Collapse') : 'Expand all'}</span>
        </button>
      </div>
      {effectiveMode !== 'collapsed' && (
        <div className="ahp-thinking-body">
          <div
            ref={viewportRef}
            className="ahp-thinking-viewport"
            data-rolling={effectiveMode === 'rolling' || undefined}
            onScroll={(event) => {
              if (effectiveMode !== 'rolling') return
              const element = event.currentTarget
              const distance = element.scrollHeight - element.scrollTop - element.clientHeight
              const scrolledUp = element.scrollTop < lastScrollTopRef.current - 2
              lastScrollTopRef.current = element.scrollTop
              if (scrolledUp && distance > 24) {
                stickToBottomRef.current = false
                setPausedFollow(true)
              } else if (distance <= 20) {
                stickToBottomRef.current = true
                if (pausedFollow) setPausedFollow(false)
              }
            }}
          >
            {entries.map((entry) =>
              entry.kind === 'reasoning' ? (
                <ThinkingThoughtItem
                  key={entry.key}
                  stepKey={entry.key}
                  part={entry.part}
                  compact={effectiveMode === 'rolling' && !entry.isLatestReasoning}
                />
              ) : entry.parts.length > 1 ? (
                <ToolActivity key={entry.key} parts={entry.parts} {...context} />
              ) : (
                <ToolResponse key={entry.key} part={entry.parts[0]} {...context} />
              ),
            )}
          </div>
          {effectiveMode === 'rolling' && isLive && pausedFollow && (
            <button
              type="button"
              className="ahp-thinking-follow-btn"
              aria-label="Scroll to latest thinking status"
              onClick={resumeFollow}
            >
              <Icon name="arrow-down" />
              <span>Latest</span>
            </button>
          )}
        </div>
      )}
    </section>
  )
}

function Response({ part, ...context }: ResponseContext & { part: ResponsePart }) {
  if (part.kind === 'markdown') return <ChatMarkdown source={part.content} />
  if (part.kind === 'reasoning') return <details className="ahp-tool ahp-reasoning"><summary><Icon name="lightbulb" /><span>Reasoning</span><Icon name="chevron-right" className="ahp-disclosure" /></summary><ChatMarkdown source={part.content} /></details>
  if (part.kind === 'error') return <p className="message-notice error" role="alert">{part.error.message}</p>
  if (part.kind === 'inputRequest') return <ChatInputRequestCard part={part} target={context.target} bridge={context.bridge} readOnly={context.readOnly} owner={context.owner} />
  if (part.kind === 'systemNotification') return <p className="message-notice">{typeof part.content === 'string' ? part.content : part.content.markdown}</p>
  if (part.kind !== 'toolCall') return <p className="message-notice">Referenced output</p>
  return <ToolResponse part={part} {...context} />
}

function Responses({ parts, isActiveTurn = false, ...context }: ResponseContext & { parts: ResponsePart[]; isActiveTurn?: boolean }) {
  const responsesScopeId = useId()
  const [wasActive, setWasActive] = useState(isActiveTurn)
  const [modeChoices, setModeChoices] = useState<Readonly<Record<string, ThinkingModeChoice>>>({})
  const focusedTargetRef = useRef<ThinkingFocusTarget | undefined>(undefined)
  const focusedElementRef = useRef<HTMLElement | null>(null)
  if (isActiveTurn && !wasActive) setWasActive(true)

  const handleFocusCapture = useCallback((event: FocusEvent<HTMLElement>, primaryReasoningKey: string) => {
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    if (target.classList.contains('ahp-thinking-expand-btn')) {
      focusedElementRef.current = target
      focusedTargetRef.current = { kind: 'header', buttonClass: 'ahp-thinking-expand-btn', reasoningKey: primaryReasoningKey }
      return
    }
    if (target.classList.contains('ahp-thinking-summary')) {
      focusedElementRef.current = target
      focusedTargetRef.current = { kind: 'header', buttonClass: 'ahp-thinking-summary', reasoningKey: primaryReasoningKey }
      return
    }
    const stepEl = target.closest<HTMLElement>('[data-thinking-step-key]')
    const stepKey = stepEl?.dataset.thinkingStepKey
    if (stepEl && stepKey) {
      const buttons = stepEl.matches('button') ? [stepEl] : [...stepEl.querySelectorAll<HTMLElement>('button, a[href], summary')]
      const buttonIndex = buttons.indexOf(target)
      if (buttonIndex >= 0) {
        focusedElementRef.current = target
        focusedTargetRef.current = { kind: 'step', stepKey, buttonIndex }
      }
    }
  }, [])

  const handleBlurCapture = useCallback((event: FocusEvent<HTMLElement>) => {
    const blurred = event.target
    if (event.relatedTarget instanceof HTMLElement && event.relatedTarget !== document.body) {
      focusedElementRef.current = null
      focusedTargetRef.current = undefined
      return
    }
    // Distinguish intentional blur (e.g. clicking non-focusable paragraph text while the button stays connected)
    // from unmount-induced blur caused by React replacing a split/merged group!
    queueMicrotask(() => {
      if (blurred instanceof HTMLElement && blurred.isConnected && document.activeElement !== blurred) {
        if (focusedElementRef.current === blurred) {
          focusedElementRef.current = null
          focusedTargetRef.current = undefined
        }
      }
    })
  }, [])

  useLayoutEffect(() => {
    const saved = focusedTargetRef.current
    const prevEl = focusedElementRef.current
    // Only restore focus when a group split/merge actually unmounted the previously focused element!
    if (!saved || !prevEl || prevEl.isConnected) return
    if (document.activeElement && document.activeElement !== document.body) return
    const cards = [...document.querySelectorAll<HTMLElement>('.ahp-thinking-card')].filter(
      (card) => card.dataset.responsesScope === responsesScopeId,
    )
    let replacement: HTMLElement | undefined
    if (saved.kind === 'header') {
      const matchingCard = cards.find((card) => (card.dataset.thinkingReasoningKeys ?? '').split(' ').includes(saved.reasoningKey))
      replacement = matchingCard?.querySelector<HTMLElement>(`.${saved.buttonClass}`) ?? undefined
    } else {
      for (const card of cards) {
        const stepEl = [...card.querySelectorAll<HTMLElement>('[data-thinking-step-key]')].find(
          (node) => node.dataset.thinkingStepKey === saved.stepKey,
        )
        if (stepEl) {
          const focusables = stepEl.matches('button') ? [stepEl] : [...stepEl.querySelectorAll<HTMLElement>('button, a[href], summary')]
          replacement = focusables[saved.buttonIndex]
          break
        }
      }
    }
    if (replacement) {
      focusedElementRef.current = replacement
      replacement.focus({ preventScroll: true })
    } else {
      focusedElementRef.current = null
      focusedTargetRef.current = undefined
    }
  }, [parts, responsesScopeId])

  const blocks: ({ key: string; steps: { part: ThinkingStepPart; originalIndex: number }[] } | { key: string; part: ResponsePart })[] = []
  for (const [index, part] of parts.entries()) {
    if (part.kind === 'reasoning' || part.kind === 'toolCall' && routineTool(part.toolCall)) {
      const stepKey = part.kind === 'toolCall'
        ? `tool:${part.toolCall.toolCallId}`
        : `reasoning:${reasoningPartKey(part, index)}`
      const previous = blocks.at(-1)
      if (previous && 'steps' in previous) previous.steps.push({ part, originalIndex: index })
      else blocks.push({ key: stepKey, steps: [{ part, originalIndex: index }] })
    } else {
      blocks.push({ key: part.kind === 'toolCall' ? `tool:${part.toolCall.toolCallId}` : `part:${index}`, part })
    }
  }
  return blocks.map((block, index) => {
    if (!('steps' in block)) return <Response key={block.key} part={block.part} {...context} />
    const steps = block.steps.map((item) => item.part)
    const reasoningEntries = block.steps.filter((item): item is { part: ReasoningPart; originalIndex: number } => item.part.kind === 'reasoning')
    const reasoningCount = reasoningEntries.length
    const toolSteps = steps.filter((step): step is ToolPart => step.kind === 'toolCall')
    const hasRunningTool = toolSteps.some((step) => step.toolCall.status !== 'completed')
    const isLive = isActiveTurn && index === blocks.length - 1 || hasRunningTool
    if (reasoningCount === 0) {
      return toolSteps.length > 1
        ? <ToolActivity key={block.key} parts={toolSteps} {...context} />
        : <Response key={block.key} part={toolSteps[0]} {...context} />
    }
    if (!isLive && !wasActive && reasoningCount === 1 && toolSteps.length === 0) {
      return <Response key={block.key} part={steps[0]} {...context} />
    }
    const reasoningKeys = reasoningEntries.map((entry) => reasoningPartKey(entry.part, entry.originalIndex))
    const thinkingKey = `thinking:${reasoningKeys[0]}`
    const explicitChoices = reasoningKeys.map((rKey) => modeChoices[rKey]).filter((choice): choice is ThinkingModeChoice => choice !== undefined)
    const resolvedChoice: ThinkingModeChoice = explicitChoices.includes('expanded')
      ? 'expanded'
      : explicitChoices.at(-1) ?? 'auto'
    return (
      <ThinkingActivity
        key={thinkingKey}
        steps={steps}
        isLive={isLive}
        responsesScopeId={responsesScopeId}
        reasoningKeys={reasoningKeys}
        modeChoice={resolvedChoice}
        onFocusCaptureTarget={handleFocusCapture}
        onBlurCaptureTarget={handleBlurCapture}
        onModeChoiceChange={(next) => {
          setModeChoices((prior) => {
            const updated = { ...prior }
            for (const rKey of reasoningKeys) updated[rKey] = next
            return updated
          })
        }}
        {...context}
      />
    )
  })
}

const EMPTY_REMOVING_QUEUED: Readonly<Record<string, boolean>> = {}

const ChatTurnItem = memo(function ChatTurnItem({
  turn,
  isResponding,
  readOnly,
  providerName,
  providerIcon,
  currentTarget,
  machineName,
  ownerDisplay,
  aliases,
  models,
  userProfile,
  linkedSessions,
  onSelectLinkedSession,
  onSelectGroupSession,
  terminals,
  terminalStatus,
  owner,
  bridge,
  watchId,
}: Omit<ResponseContext, 'turnId' | 'target'> & {
  turn: DisplayedTurn
  isResponding: boolean
  providerName: string
  providerIcon: string
  currentTarget: AgentHostTarget
  machineName: string
  ownerDisplay: string
  aliases: Readonly<Record<string, string>>
  models: readonly Awaited<ReturnType<AgentHostBridge['models']>>[number][]
  userProfile: UserProfileValue
  linkedSessions?: readonly LinkedSessionReference[]
  onSelectLinkedSession?(taskId: string, binding: SessionBinding): void
  onSelectGroupSession?(taskId: string, groupId: GroupSessionId): void
}) {
  const origin = useMemo(
    () => describeMessageOrigin(turn.message, currentTarget, aliases, linkedSessions),
    [turn.message, currentTarget, aliases, linkedSessions],
  )
  const actor = turn.message._meta?.taskcontinuumActor as TurnActorMetadata | undefined
  const resolvedActor = useMemo(() => resolveTurnActorName(actor, userProfile), [actor, userProfile])
  const actorMachineDisplay = typeof actor?.machineName === 'string' && actor.machineName
    ? machineDisplayName({ machineName: actor.machineName, clientId: typeof actor.clientId === 'string' ? actor.clientId : undefined }, aliases)
    : undefined
  const modelSummary = useMemo(() => formatRequestedModelSummary(turn.message.model, models), [turn.message.model, models])
  const images = useMemo(() => imagesFor(turn), [turn])
  const times = useMemo(() => formatTurnTimestamps(turn, isResponding), [turn, isResponding])
  return <div data-turn-id={turn.id}>
    <article className={`message message-user${origin.isNonUserOrigin ? ' message-agent-origin' : ''}${origin.groupEnvelope ? ' message-group-envelope' : ''}`} data-message-origin={origin.kind}>
      {origin.provenance && (
        <div className="message-origin-row">
          {origin.provenance.jumpGroup && onSelectGroupSession ? (
            <button
              type="button"
              className="message-origin-link is-group-link"
              onClick={() => onSelectGroupSession(origin.provenance!.jumpGroup!.taskId, origin.provenance!.jumpGroup!.groupId)}
              title={`Open group session "${origin.provenance.jumpGroup.title}"`}
            >
              <Icon name="organization" />
              <span>{origin.provenance.label}</span>
            </button>
          ) : origin.provenance.jumpTarget && onSelectLinkedSession ? (
            <button
              type="button"
              className="message-origin-link"
              onClick={() => onSelectLinkedSession(origin.provenance!.jumpTarget!.taskId, origin.provenance!.jumpTarget!.binding)}
              title="Open source session"
            >
              <Icon name="reply" />
              <span>{origin.provenance.label}</span>
            </button>
          ) : (
            <span className="message-origin-label">
              <Icon name={origin.groupEnvelope ? 'organization' : 'reply'} />
              <span>{origin.provenance.label}</span>
            </span>
          )}
        </div>
      )}
      <header className="turn-header turn-header-user">
        {origin.isNonUserOrigin ? (
          <div className="turn-header-identity">
            <span className="turn-actor-avatar" aria-hidden="true">
              <Icon name={origin.icon} />
            </span>
            <strong className="turn-actor-name">{origin.senderLabel}</strong>
            {origin.machineBadge && (
              <span className="turn-machine-badge" title={origin.machineBadge.title}>{origin.machineBadge.label}</span>
            )}
          </div>
        ) : (
          <div className="turn-header-identity">
            <span className="turn-actor-avatar is-user" aria-hidden="true">
              {resolvedActor.initial ?? <Icon name="account" />}
            </span>
            <strong className="turn-actor-name" title={resolvedActor.rawUsername}>{resolvedActor.name}</strong>
            {actorMachineDisplay && (
              <span className="turn-machine-badge" title={actor?.machineName}>{actorMachineDisplay}</span>
            )}
          </div>
        )}
        {modelSummary && (
          <span className="turn-model-pill" title={modelSummary.tooltip}>
            <span className="turn-model-name">{modelSummary.modelLabel}</span>
            {modelSummary.optionsLabel && (
              <>
                <span className="turn-model-sep" aria-hidden="true">·</span>
                <span className="turn-model-opts">{modelSummary.optionsLabel}</span>
              </>
            )}
          </span>
        )}
      </header>
      {origin.groupEnvelope ? (
        <div className="group-envelope-body">
          <div className="group-envelope-meta-bar">
            <span className="group-envelope-tag">#{origin.groupEnvelope.seq}</span>
            <span>From <strong>{origin.groupEnvelope.senderLabel}</strong></span>
            <span aria-hidden="true">→</span>
            <span className="group-mention-pill">@{origin.groupEnvelope.recipientHandle}</span>
          </div>
          <div className="message-text">{origin.groupEnvelope.currentMessageText}</div>
          {(origin.groupEnvelope.unreadContextBlock || origin.groupEnvelope.participantsLine) && (
            <details className="group-envelope-disclosure">
              <summary>Single-track room context</summary>
              <div className="group-envelope-disclosure-body">
                {origin.groupEnvelope.participantsLine && (
                  <p className="group-envelope-roster">Participants: {origin.groupEnvelope.participantsLine}</p>
                )}
                {origin.groupEnvelope.unreadContextBlock && (
                  <pre className="group-envelope-context-pre">{origin.groupEnvelope.unreadContextBlock}</pre>
                )}
              </div>
            </details>
          )}
        </div>
      ) : (
        <div className="message-text">{turn.message.text}</div>
      )}
      <ChatImages images={images} />
    </article>
    {times.user && (
      <div className="message-turn-meta message-turn-meta-user">
        <time dateTime={times.user.iso} title={times.user.tooltip}>{times.user.short}</time>
      </div>
    )}
    <article className="message message-assistant">
      <header className="turn-header turn-header-assistant">
        <span className="turn-actor-avatar is-assistant" aria-hidden="true">
          <Icon name={providerIcon} />
        </span>
        <strong className="turn-actor-name">{providerName}</strong>
        <span className="turn-machine-badge is-assistant" title={machineName}>{ownerDisplay}</span>
      </header>
      <Responses parts={turn.responseParts} isActiveTurn={isResponding} turnId={turn.id} target={currentTarget} readOnly={readOnly} terminals={terminals} terminalStatus={terminalStatus} owner={owner} bridge={bridge} watchId={watchId} />
      {isResponding && <p className="message-notice" role="status">Responding...</p>}
      {!isResponding && turn.responseParts.length === 0 && 'state' in turn && (
        turn.state === 'cancelled'
          ? <p className="message-notice">Turn cancelled.</p>
          : turn.state === 'error'
            ? <p className="message-notice error">Turn ended with an error.</p>
            : <p className="message-notice">No response returned.</p>
      )}
    </article>
    {times.assistant && (
      <div className="message-turn-meta message-turn-meta-assistant">
        <time dateTime={times.assistant.iso} title={times.assistant.tooltip}>{times.assistant.short}</time>
        {times.assistant.duration && <span className="message-turn-duration" title={times.assistant.tooltip}>· {times.assistant.duration}</span>}
      </div>
    )}
  </div>
}, (prev, next) => {
  if (prev.turn !== next.turn
    || prev.isResponding !== next.isResponding
    || prev.readOnly !== next.readOnly
    || prev.providerName !== next.providerName
    || prev.providerIcon !== next.providerIcon
    || prev.currentTarget !== next.currentTarget
    || prev.owner !== next.owner
    || prev.ownerDisplay !== next.ownerDisplay
    || prev.machineName !== next.machineName
    || prev.aliases !== next.aliases
    || prev.models !== next.models
    || prev.userProfile !== next.userProfile
    || prev.linkedSessions !== next.linkedSessions
    || prev.onSelectLinkedSession !== next.onSelectLinkedSession
    || prev.onSelectGroupSession !== next.onSelectGroupSession
    || prev.bridge !== next.bridge) {
    return false
  }
  if (!turnReferencesTerminal(next.turn)) return true
  return prev.watchId === next.watchId
    && prev.terminals === next.terminals
    && prev.terminalStatus === next.terminalStatus
})

const PendingSteeringCard = memo(function PendingSteeringCard({
  item,
  currentTarget,
  aliases,
  linkedSessions,
  optimisticImages,
}: {
  item: PendingMessage
  currentTarget: AgentHostTarget
  aliases: Readonly<Record<string, string>>
  linkedSessions?: readonly LinkedSessionReference[]
  optimisticImages?: ChatImageAttachment[]
}) {
  const origin = useMemo(
    () => describeMessageOrigin(item.message, currentTarget, aliases, linkedSessions),
    [item, currentTarget, aliases, linkedSessions],
  )
  const steeringImages = useMemo(
    () => optimisticImages?.length ? optimisticImages : imagesFor(item),
    [item, optimisticImages],
  )
  return (
    <div className="ahp-pending-item" data-pending-kind="steering">
      <header>
        <Icon name="arrow-right" />
        <strong>Steering current turn</strong>
        <span className="ahp-pending-origin">{origin.provenance?.label ?? origin.senderLabel}</span>
      </header>
      {item.message.text && <p>{item.message.text}</p>}
      <ChatImages images={steeringImages} />
    </div>
  )
})

const PendingQueuedCard = memo(function PendingQueuedCard({
  item,
  currentTarget,
  aliases,
  linkedSessions,
  canRemove,
  isRemoving,
  onRemove,
  optimisticImages,
}: {
  item: PendingMessage
  currentTarget: AgentHostTarget
  aliases: Readonly<Record<string, string>>
  linkedSessions?: readonly LinkedSessionReference[]
  canRemove: boolean
  isRemoving: boolean
  onRemove?(id: string): void
  optimisticImages?: ChatImageAttachment[]
}) {
  const origin = useMemo(
    () => describeMessageOrigin(item.message, currentTarget, aliases, linkedSessions),
    [item, currentTarget, aliases, linkedSessions],
  )
  const queuedImages = useMemo(
    () => optimisticImages?.length ? optimisticImages : imagesFor(item),
    [item, optimisticImages],
  )
  const snippet = item.message.text.trim().replace(/\s+/g, ' ').slice(0, 40)
  const removeLabel = snippet ? `Cancel queued message: ${snippet}` : 'Cancel queued message'
  return (
    <div className="ahp-pending-item" data-pending-kind="queued">
      <header>
        <Icon name="clock" />
        <strong>Queued for next turn</strong>
        <span className="ahp-pending-origin">{origin.provenance?.label ?? origin.senderLabel}</span>
        {onRemove && (
          <button
            type="button"
            className="ahp-pending-cancel"
            aria-label={removeLabel}
            title={removeLabel}
            disabled={!canRemove || isRemoving}
            onClick={() => onRemove(item.id)}
          >
            <Icon name="close" />
            <span>{isRemoving ? 'Cancelling...' : 'Cancel'}</span>
          </button>
        )}
      </header>
      {item.message.text && <p>{item.message.text}</p>}
      <ChatImages images={queuedImages} />
    </div>
  )
})

type CachedModelList = Awaited<ReturnType<AgentHostBridge['models']>>
const warmSessionProviders = new Map<string, string>()
const warmOwnerProviderModels = new Map<string, CachedModelList>()

function rememberWarmModelCatalog(ownerClientId: string, sessionId: string, models: CachedModelList): void {
  const provider = models[0]?.provider
  if (!provider || !models.length) return
  const sessionKey = `${ownerClientId}:${sessionId}`
  if (!warmSessionProviders.has(sessionKey) && warmSessionProviders.size >= 128) {
    const oldest = warmSessionProviders.keys().next().value
    if (oldest) warmSessionProviders.delete(oldest)
  }
  warmSessionProviders.set(sessionKey, provider)
  const catalogKey = `${ownerClientId}:${provider}`
  if (!warmOwnerProviderModels.has(catalogKey) && warmOwnerProviderModels.size >= 64) {
    const oldest = warmOwnerProviderModels.keys().next().value
    if (oldest) warmOwnerProviderModels.delete(oldest)
  }
  warmOwnerProviderModels.set(catalogKey, models)
}

interface OptimisticSubmission {
  readonly viewKey: string
  readonly mode: 'send' | 'queue' | 'steer' | 'presend'
  readonly id: string
  readonly text: string
  readonly images: ChatImageAttachment[]
  readonly model?: { id: string; config?: ModelConfig }
}

const OptimisticUserTurn = memo(function OptimisticUserTurn({
  text,
  images,
  model,
  models,
  userProfile,
  aliases,
  localDevice,
  statusLabel = 'Sending…',
}: {
  readonly text: string
  readonly images: ChatImageAttachment[]
  readonly model?: { id: string; config?: ModelConfig }
  readonly models: readonly Awaited<ReturnType<AgentHostBridge['models']>>[number][]
  readonly userProfile: UserProfileValue
  readonly aliases: Readonly<Record<string, string>>
  readonly localDevice?: { deviceId: string; machineName: string }
  readonly statusLabel?: string
}) {
  const resolvedActor = useMemo(
    () => resolveTurnActorName(
      userProfile.effectiveDisplayName || userProfile.loginUsername || userProfile.clientId
        ? {
            clientId: userProfile.clientId,
            username: userProfile.loginUsername,
            displayName: userProfile.effectiveDisplayName,
          }
        : undefined,
      userProfile,
    ),
    [userProfile],
  )
  const localMachineDisplay = localDevice?.machineName
    ? machineDisplayName({ clientId: localDevice.deviceId, machineName: localDevice.machineName }, aliases)
    : undefined
  const modelSummary = useMemo(() => formatRequestedModelSummary(model, models), [model, models])
  return (
    <div data-optimistic-turn="true">
      <article className="message message-user" data-message-origin="user">
        <header className="turn-header turn-header-user">
          <div className="turn-header-identity">
            <span className="turn-actor-avatar is-user" aria-hidden="true">
              {resolvedActor.initial ?? <Icon name="account" />}
            </span>
            <strong className="turn-actor-name" title={resolvedActor.rawUsername}>{resolvedActor.name}</strong>
            {localMachineDisplay && (
              <span className="turn-machine-badge" title={localDevice?.machineName}>{localMachineDisplay}</span>
            )}
          </div>
          {modelSummary && (
            <span className="turn-model-pill" title={modelSummary.tooltip}>
              <span className="turn-model-name">{modelSummary.modelLabel}</span>
              {modelSummary.optionsLabel && (
                <>
                  <span className="turn-model-sep" aria-hidden="true">·</span>
                  <span className="turn-model-opts">{modelSummary.optionsLabel}</span>
                </>
              )}
            </span>
          )}
        </header>
        {text && <div className="message-text">{text}</div>}
        <ChatImages images={images} />
      </article>
      <div className="message-turn-meta message-turn-meta-user">
        <span>{statusLabel}</span>
      </div>
    </div>
  )
})

const ChatTranscript = memo(function ChatTranscript({
  view,
  optimistic,
  providerName,
  providerIcon,
  currentTarget,
  machineName,
  ownerDisplay,
  aliases,
  localDevice,
  models,
  userProfile,
  linkedSessions,
  onSelectLinkedSession,
  onSelectGroupSession,
  canRemoveQueued = false,
  removingQueued,
  onRemoveQueued,
  ...context
}: Pick<ResponseContext, 'owner' | 'bridge' | 'watchId'> & {
  view: AgentHostView | undefined
  optimistic?: OptimisticSubmission
  providerName: string
  providerIcon: string
  currentTarget: AgentHostTarget
  machineName: string
  ownerDisplay: string
  aliases: Readonly<Record<string, string>>
  localDevice?: { deviceId: string; machineName: string }
  models: readonly Awaited<ReturnType<AgentHostBridge['models']>>[number][]
  userProfile: UserProfileValue
  linkedSessions?: readonly LinkedSessionReference[]
  onSelectLinkedSession?(taskId: string, binding: SessionBinding): void
  onSelectGroupSession?(taskId: string, groupId: GroupSessionId): void
  canRemoveQueued?: boolean
  removingQueued?: Readonly<Record<string, boolean>>
  onRemoveQueued?(id: string): void
}) {
  const activeTurn = view?.chat?.activeTurn
  const turns = [...view?.chat?.turns ?? [], ...activeTurn ? [activeTurn] : []]
  const steering = view?.chat?.steeringMessage
  const queued = view?.chat?.queuedMessages ?? []
  const optimisticSettled = Boolean(optimistic && (
    activeTurn?.id === optimistic.id
    || activeTurn?.message._meta?.[SUBMISSION_META_KEY] === optimistic.id
    || queued.some((item) => item.id === optimistic.id || item.message._meta?.[SUBMISSION_META_KEY] === optimistic.id)
    || steering?.id === optimistic.id
    || view?.chat?.turns.some((turn) => turn.id === optimistic.id || turn.message._meta?.[SUBMISSION_META_KEY] === optimistic.id)
  ))
  const liveOptimistic = optimistic && !optimisticSettled ? optimistic : undefined
  const optimisticSend = liveOptimistic?.mode === 'send' || liveOptimistic?.mode === 'presend' ? liveOptimistic : undefined
  const optimisticSteerItem = useMemo<PendingMessage | undefined>(
    () => !steering && liveOptimistic?.mode === 'steer'
      ? {
          id: liveOptimistic.id,
          message: {
            text: liveOptimistic.text,
            origin: { kind: 'user' as PendingMessage['message']['origin']['kind'] },
          },
        }
      : undefined,
    [steering, liveOptimistic],
  )
  const optimisticQueueItem = useMemo<PendingMessage | undefined>(
    () => liveOptimistic?.mode === 'queue'
      ? {
          id: liveOptimistic.id,
          message: {
            text: liveOptimistic.text,
            origin: { kind: 'user' as PendingMessage['message']['origin']['kind'] },
            ...(liveOptimistic.model ? { model: liveOptimistic.model } : {}),
          },
        }
      : undefined,
    [liveOptimistic],
  )
  const hasPendingMessages = Boolean(steering || optimisticSteerItem || queued.length || optimisticQueueItem)
  const terminals = view?.terminals && Object.keys(view.terminals).length > 0 ? view.terminals : EMPTY_TERMINALS
  const terminalStatus = view?.terminalStatus && Object.keys(view.terminalStatus).length > 0 ? view.terminalStatus : EMPTY_TERMINAL_STATUS
  const readOnly = Boolean(view?.readOnly)
  return <>
    {!turns.length && !hasPendingMessages && !optimisticSend && <p className="ahp-chat-placeholder muted">{view?.state === 'connected' ? 'No messages.' : view?.historyTransfer ? historyTransferLabel(view.historyTransfer) : 'Waiting for original history...'}</p>}
    {turns.map((turn) => (
      <ChatTurnItem
        key={turn.id}
        turn={turn}
        isResponding={activeTurn?.id === turn.id}
        readOnly={readOnly}
        providerName={providerName}
        providerIcon={providerIcon}
        currentTarget={currentTarget}
        machineName={machineName}
        ownerDisplay={ownerDisplay}
        aliases={aliases}
        models={models}
        userProfile={userProfile}
        linkedSessions={linkedSessions}
        onSelectLinkedSession={onSelectLinkedSession}
        onSelectGroupSession={onSelectGroupSession}
        terminals={terminals}
        terminalStatus={terminalStatus}
        {...context}
      />
    ))}
    {optimisticSend && (
      <OptimisticUserTurn
        text={optimisticSend.text}
        images={optimisticSend.images}
        model={optimisticSend.model}
        models={models}
        userProfile={userProfile}
        aliases={aliases}
        localDevice={localDevice}
        statusLabel={optimisticSend.mode === 'presend' ? 'Connecting & sending…' : 'Sending…'}
      />
    )}
    {hasPendingMessages && <section className="ahp-pending-messages" aria-label="Pending session messages">
      {steering && (
        <PendingSteeringCard
          key={`steer:${steering.id}`}
          item={steering}
          currentTarget={currentTarget}
          aliases={aliases}
          linkedSessions={linkedSessions}
        />
      )}
      {optimisticSteerItem && liveOptimistic && (
        <PendingSteeringCard
          key={`steer:${optimisticSteerItem.id}`}
          item={optimisticSteerItem}
          currentTarget={currentTarget}
          aliases={aliases}
          linkedSessions={linkedSessions}
          optimisticImages={liveOptimistic.images}
        />
      )}
      {queued.map((item) => (
        <PendingQueuedCard
          key={`queue:${item.id}`}
          item={item}
          currentTarget={currentTarget}
          aliases={aliases}
          linkedSessions={linkedSessions}
          canRemove={canRemoveQueued}
          isRemoving={Boolean(removingQueued?.[item.id])}
          onRemove={onRemoveQueued}
        />
      ))}
      {optimisticQueueItem && liveOptimistic && (
        <PendingQueuedCard
          key={`queue:${optimisticQueueItem.id}`}
          item={optimisticQueueItem}
          currentTarget={currentTarget}
          aliases={aliases}
          linkedSessions={linkedSessions}
          canRemove={false}
          isRemoving={false}
          optimisticImages={liveOptimistic.images}
        />
      )}
    </section>}
  </>
})

type AgentHostPanelProps = {
  target: AgentHostTarget
  connectionRevision?: number
  active?: boolean
  visible?: boolean
  paneSlot?: 'single' | 'primary' | 'secondary'
  splitOrientation?: 'horizontal' | 'vertical'
  showTaskBadge?: boolean
  minimalHeader?: boolean
  closeLabel?: string
  hideClose?: boolean
  initialDraft?: string
  restoredDraft?: { readonly nonce: number; readonly text: string }
  headerTarget?: HTMLElement | null
  sessionSwitcher?: ReactNode
  cachedTitle?: string
  customTitle?: string
  linkedSessions?: readonly LinkedSessionReference[]
  onSelectLinkedSession?(taskId: string, binding: SessionBinding): void
  onSelectGroupSession?(taskId: string, groupId: GroupSessionId): void
  onTitles?(sessions: readonly SessionTitleUpdate[]): void
  onRenameTitle?(nextName: string | null): void
  onDraftChange?(draft: string): void
  onActivatePane?(): void
  onSplitRight?(): void
  onSplitDown?(): void
  onToggleSplitOrientation?(): void
  onSwapSplit?(): void
  onPopOut?(draft: string): Promise<boolean> | boolean | void
  onHeaderContextMenu?(anchor: { x: number; y: number }, getDraft: () => string, clearDraft: (snapshot: string) => void, beginRename?: () => void): void
  onClose(): void
  onDevices?(): void
  onSessions?(): void
  onBusy?(busy: boolean, panelKey?: string): void
  panelKey?: string
  beforeReconnect?(): Promise<void>
  prepareFirstMessage?(text: string): Promise<string>
} & ({ task: TaskRecord; workspace?: never; onDetach(): void } | { task?: never; workspace: Pick<WorkspaceSnapshot, 'id' | 'name'>; onDetach?: never })

function HeaderTitleInput({ value, onFinish }: { value: string; onFinish(next: string | undefined): void }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const finishedRef = useRef(false)
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])
  function finish(next: string | undefined): void {
    if (finishedRef.current) return
    finishedRef.current = true
    onFinish(next)
  }
  return <input
    ref={inputRef}
    type="text"
    className="ahp-chat-title-input"
    aria-label="Session name"
    maxLength={MAX_SESSION_TITLE_LENGTH}
    defaultValue={value}
    onPointerDown={(event) => event.stopPropagation()}
    onClick={(event) => event.stopPropagation()}
    onBlur={(event) => finish(event.currentTarget.value)}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing) return
      if (event.key === 'Enter') {
        event.preventDefault()
        event.stopPropagation()
        finish(event.currentTarget.value)
      } else if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        finish(undefined)
      }
    }}
  />
}

type AgentHostComposerCommand =
  | { readonly nonce: number; readonly kind: 'clear-if-matches'; readonly snapshot: string }
  | { readonly nonce: number; readonly kind: 'restore-failed'; readonly rawDraft: string; readonly images: readonly ChatImageAttachment[] }
  | { readonly nonce: number; readonly kind: 'confirm-late'; readonly trimmedDraft: string; readonly images: readonly ChatImageAttachment[] }

interface AgentHostComposerProps {
  readonly liveDraftRef: MutableRefObject<string>
  readonly commands: readonly AgentHostComposerCommand[]
  readonly focusScopeKey: string
  readonly modelScopeKey: string
  readonly active: boolean
  readonly initialDraft?: string
  readonly restoredDraft?: { readonly nonce: number; readonly text: string }
  readonly hasBridge: boolean
  readonly hasQueueBridge: boolean
  readonly hasSessionConfigBridge: boolean
  readonly providerName: string
  readonly providerIcon: string
  readonly machineName: string
  readonly hasActiveTurn: boolean
  readonly shouldQueue: boolean
  readonly queueSupported: boolean
  readonly canSubmit: boolean
  readonly canStageOnConnect: boolean
  readonly canQueue: boolean
  readonly canSteer: boolean
  readonly controlBusy: boolean
  readonly actionBusy: boolean
  readonly pending: boolean
  readonly readOnly: boolean
  readonly connected: boolean
  readonly hasCatalog: boolean
  readonly models: readonly Awaited<ReturnType<AgentHostBridge['models']>>[number][]
  readonly modelId: string
  readonly selectedModel?: Awaited<ReturnType<AgentHostBridge['models']>>[number]
  readonly modelReady: boolean
  readonly config: ModelConfig
  readonly configErrors: readonly string[]
  readonly sessionConfig?: AgentHostView['sessionConfig']
  readonly connectionError?: string
  readonly catalogError?: string
  readonly modelStatus?: string
  readonly preferenceError?: string
  readonly ownerHasDraft: boolean
  readonly showReviewSessionLink: boolean
  readonly uncertainTurnId?: string
  readonly deliveryReview?: { id: string; status: 'checking' | 'not-found' | 'abandoning' | 'failed'; acknowledged: boolean; error?: string }
  readonly onDraftChange?: (draft: string) => void
  readonly onSubmitMessage: (rawDraft: string, trimmedDraft: string, images: ChatImageAttachment[]) => boolean
  readonly onStageSendOnConnect: (rawDraft: string, trimmedDraft: string, images: ChatImageAttachment[]) => boolean
  readonly onSteerMessage: (rawDraft: string, trimmedDraft: string, images: ChatImageAttachment[]) => boolean
  readonly onScrollToBottom: () => void
  readonly onCancel: () => void
  readonly onChooseModel: (id: string, config?: ModelConfig) => void
  readonly onUpdateSessionConfig: (patch: AgentHostSessionConfigPatch) => void
  readonly onReconnect: () => void
  readonly onReviewDelivery: (action: 'check' | 'abandon') => void
  readonly onAcknowledgeDelivery: (checked: boolean) => void
  readonly onSessions?: () => void
}

const AgentHostComposer = memo(function AgentHostComposer({
  liveDraftRef,
  commands,
  focusScopeKey,
  modelScopeKey,
  active,
  initialDraft,
  restoredDraft,
  hasBridge,
  hasQueueBridge,
  hasSessionConfigBridge,
  providerName,
  providerIcon,
  machineName,
  hasActiveTurn,
  shouldQueue,
  queueSupported,
  canSubmit,
  canStageOnConnect,
  canQueue,
  canSteer,
  controlBusy,
  actionBusy,
  pending,
  readOnly,
  connected,
  hasCatalog,
  models,
  modelId,
  selectedModel,
  modelReady,
  config,
  configErrors,
  sessionConfig,
  connectionError,
  catalogError,
  modelStatus,
  preferenceError,
  ownerHasDraft,
  showReviewSessionLink,
  uncertainTurnId,
  deliveryReview,
  onDraftChange,
  onSubmitMessage,
  onStageSendOnConnect,
  onSteerMessage,
  onScrollToBottom,
  onCancel,
  onChooseModel,
  onUpdateSessionConfig,
  onReconnect,
  onReviewDelivery,
  onAcknowledgeDelivery,
  onSessions,
}: AgentHostComposerProps) {
  const [initialText] = useState(() => restoredDraft?.text ?? initialDraft ?? '')
  const [hasText, setHasText] = useState(() => initialText.trim().length > 0)
  const draftRef = useRef(initialText)
  const hasTextRef = useRef(initialText.trim().length > 0)
  const isComposingRef = useRef(false)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const seenRestoredNonceRef = useRef(restoredDraft?.nonce)
  const seenCommandNonceRef = useRef(0)
  const onDraftChangeRef = useRef(onDraftChange)
  const pendingIdleSyncRef = useRef<{ timer?: ReturnType<typeof setTimeout>; idle?: number; dirty: boolean }>({ dirty: false })
  const [images, setImages] = useState<ChatImageAttachment[]>([])
  const [seenImageCmdNonce, setSeenImageCmdNonce] = useState(0)
  const newestImageCmdNonce = commands.at(-1)?.nonce ?? 0
  if (newestImageCmdNonce > seenImageCmdNonce) {
    setSeenImageCmdNonce(newestImageCmdNonce)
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
      } else if (cmd.kind === 'confirm-late' && cmd.images.length > 0) {
        const filtered = nextImages.filter((image) => !cmd.images.some((sent) => sent.id === image.id))
        if (filtered.length !== nextImages.length) {
          nextImages = filtered
          imagesMutated = true
        }
      }
    }
    if (imagesMutated) setImages(nextImages)
  }
  const imageInput = useChatImageInput(focusScopeKey, images, setImages, controlBusy)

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

  useLayoutEffect(() => {
    onDraftChangeRef.current = onDraftChange
  }, [onDraftChange])

  useLayoutEffect(() => {
    const applyExternalText = (next: string) => {
      draftRef.current = next
      liveDraftRef.current = next
      if (composerRef.current && composerRef.current.value !== next) {
        composerRef.current.value = next
      }
      const nextHasText = next.trim().length > 0
      if (nextHasText !== hasTextRef.current) {
        hasTextRef.current = nextHasText
        setHasText(nextHasText)
      }
      if (!isComposingRef.current) flushDraftSyncNow(next)
    }

    liveDraftRef.current = draftRef.current
    if (restoredDraft && restoredDraft.nonce !== seenRestoredNonceRef.current) {
      seenRestoredNonceRef.current = restoredDraft.nonce
      applyExternalText(restoredDraft.text)
    }
    for (const cmd of commands) {
      if (cmd.nonce <= seenCommandNonceRef.current) continue
      seenCommandNonceRef.current = cmd.nonce
      if (cmd.kind === 'clear-if-matches') {
        if (draftRef.current === cmd.snapshot) applyExternalText('')
      } else if (cmd.kind === 'restore-failed') {
        const current = draftRef.current
        const next = current ? (cmd.rawDraft ? `${cmd.rawDraft}\n${current}` : current) : cmd.rawDraft
        applyExternalText(next)
      } else if (cmd.kind === 'confirm-late') {
        if (draftRef.current.trim() === cmd.trimmedDraft) applyExternalText('')
      }
    }
  }, [restoredDraft, commands, liveDraftRef, flushDraftSyncNow])

  useEffect(() => {
    const syncState = pendingIdleSyncRef.current
    onDraftChangeRef.current?.(draftRef.current)
    return () => {
      if (syncState.dirty) {
        onDraftChangeRef.current?.(draftRef.current)
      }
      cancelPendingDraftSync()
    }
  }, [cancelPendingDraftSync])

  useEffect(() => {
    if (active && !document.querySelector('dialog[open]')) composerRef.current?.focus({ preventScroll: true })
  }, [active, focusScopeKey])

  const handleModelConfigChange = useCallback(
    (nextConfig: ModelConfig) => onChooseModel(modelId, nextConfig),
    [onChooseModel, modelId],
  )

  function syncInputValue(next: string, composing: boolean): void {
    draftRef.current = next
    liveDraftRef.current = next
    const nextHasText = /\S/.test(next)
    if (nextHasText !== hasTextRef.current) {
      hasTextRef.current = nextHasText
      setHasText(nextHasText)
    }
    if (!composing) scheduleAsyncDraftSync()
  }

  function clearInputImmediately(): void {
    isComposingRef.current = false
    if (composerRef.current) composerRef.current.value = ''
    draftRef.current = ''
    liveDraftRef.current = ''
    if (hasTextRef.current) {
      hasTextRef.current = false
      setHasText(false)
    }
    flushDraftSyncNow('')
  }

  function trySubmitSendOrQueue(allowStageOnConnect = false): void {
    const rawDraft = composerRef.current?.value ?? draftRef.current
    const trimmed = rawDraft.trim()
    if (!trimmed && !images.length) {
      onScrollToBottom()
      return
    }
    if (imageInput.isReading()) return
    const imagesSnapshot = images
    if (canSubmit) {
      if (!onSubmitMessage(rawDraft, trimmed, imagesSnapshot)) return
      clearInputImmediately()
      if (imagesSnapshot.length > 0) setImages([])
      return
    }
    if (allowStageOnConnect && canStageOnConnect) {
      if (!onStageSendOnConnect(rawDraft, trimmed, imagesSnapshot)) return
      clearInputImmediately()
      if (imagesSnapshot.length > 0) setImages([])
    }
  }

  function trySubmitSteer(): void {
    const rawDraft = composerRef.current?.value ?? draftRef.current
    const trimmed = rawDraft.trim()
    if (!trimmed && !images.length) {
      onScrollToBottom()
      return
    }
    if (!canSteer || imageInput.isReading()) return
    const imagesSnapshot = images
    if (!onSteerMessage(rawDraft, trimmed, imagesSnapshot)) return
    clearInputImmediately()
    if (imagesSnapshot.length > 0) setImages([])
  }

  const hasContent = hasText || images.length > 0

  return (
    <form className="composer-area" onSubmit={(event) => { event.preventDefault(); trySubmitSendOrQueue() }}>
      <ChatImageStatus input={imageInput} />
      {connectionError && <p className="copilot-error vscode-chat-notice" role="alert">{connectionError}</p>}
      {uncertainTurnId && <div className="vscode-chat-notice" role="group" aria-label="Resolve uncertain delivery">
        <p role="status">Delivery outcome unknown. The previous message was not replayed. Check the original chat on {machineName} before another send.</p>
        <button type="button" className="text-button" disabled={actionBusy || !connected} onClick={() => onReviewDelivery('check')}>Check original chat for this turn</button>
        {!connected && <p>Reconnect Agent Host before checking delivery.</p>}
        {deliveryReview?.id === uncertainTurnId && deliveryReview.status === 'not-found' && <>
          <p>This turn is not in the current Host snapshot. It may still arrive later. Only continue after checking the original chat yourself.</p>
          <label><input type="checkbox" checked={deliveryReview.acknowledged} onChange={(event) => onAcknowledgeDelivery(event.target.checked)} /> I checked the original chat and accept the risk of a later duplicate.</label>
          <button type="button" className="text-button" disabled={actionBusy || !deliveryReview.acknowledged} onClick={() => onReviewDelivery('abandon')}>Abandon this attempt and unlock sending</button>
        </>}
        {deliveryReview?.id === uncertainTurnId && deliveryReview.error && <p className="copilot-error" role="alert">{deliveryReview.error}</p>}
      </div>}
      {ownerHasDraft && <p className="vscode-chat-notice muted">The owner has an unsent draft.</p>}
      {catalogError && <p className="copilot-error vscode-chat-notice" role="alert">{catalogError}</p>}
      {showReviewSessionLink && onSessions && <button type="button" className="text-button" disabled={actionBusy} onClick={onSessions}><Icon name="link" />Review session link</button>}
      {modelStatus && <p className="message-notice" role="status">{modelStatus}</p>}
      {preferenceError && <p className="copilot-error message-notice" role="alert">{preferenceError}</p>}
      {configErrors.map((message) => <p key={message} className="copilot-error message-notice" role="alert">{message}</p>)}
      <div className="composer">
        <ChatImages images={images} onRemove={imageInput.remove} disabled={controlBusy} />
        <textarea
          ref={composerRef}
          id={active ? 'chat-composer' : undefined}
          aria-label="Message Agent Host"
          placeholder={shouldQueue && hasQueueBridge && queueSupported ? 'Queue message for next turn…' : `Message ${providerName}`}
          rows={3}
          maxLength={MAX_CHAT_TEXT_LENGTH}
          defaultValue={initialText}
          spellCheck={false}
          onCompositionStart={() => { isComposingRef.current = true }}
          onCompositionEnd={(event) => {
            isComposingRef.current = false
            const next = event.currentTarget.value
            syncInputValue(next, true)
            flushDraftSyncNow(next)
          }}
          onChange={(event) => {
            const composing = isComposingRef.current || Boolean((event.nativeEvent as InputEvent).isComposing)
            syncInputValue(event.target.value, composing)
          }}
          onBlur={() => {
            if (pendingIdleSyncRef.current.dirty && !isComposingRef.current) {
              flushDraftSyncNow(draftRef.current)
            }
          }}
          onPaste={imageInput.paste}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !isComposingRef.current) {
              event.preventDefault()
              if (hasActiveTurn && !canQueue && canSteer) trySubmitSteer()
              else trySubmitSendOrQueue(true)
            }
          }}
        />
        <div className="composer-toolbar">
          <div className="ahp-model-controls">
            <label title={selectedModel?.name ?? 'Your model and options are remembered on this device for this Agent Host provider.'}><Icon name={providerIcon} /><select aria-label="Agent Host model" value={modelId} disabled={controlBusy || pending || readOnly || !models.length} onChange={(event) => onChooseModel(event.target.value)}><option value="">{!hasCatalog ? 'Loading models...' : !models.length ? 'Models unavailable' : 'Choose a model'}</option>{modelId && !modelReady && <option value={modelId} disabled>{modelId} (unavailable)</option>}{models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}</select></label>
          </div>
          {selectedModel && <AgentHostModelOptions key={`${modelScopeKey}:${selectedModel.provider}:${modelId}`} schema={selectedModel.configSchema} config={config} disabled={controlBusy || pending || readOnly} onChange={handleModelConfigChange} />}
          {sessionConfig && hasSessionConfigBridge && (
            <AgentHostSessionConfigOptions
              sessionConfig={sessionConfig}
              disabled={controlBusy || readOnly || !connected}
              onChange={onUpdateSessionConfig}
            />
          )}
          <IconButton icon="refresh" label="Retry loading models" title="Retry loading models (F5)" aria-keyshortcuts="F5" disabled={!hasBridge || actionBusy || !hasCatalog} onClick={onReconnect} />
          <div className="composer-submit-actions">
            {hasActiveTurn && canSteer && hasContent && (
              <button
                type="button"
                className="secondary-button ahp-steer-button"
                aria-label="Steer active response"
                title="Inject guidance into the active turn"
                disabled={actionBusy || imageInput.reading}
                onClick={trySubmitSteer}
              >
                <Icon name="arrow-right" /><span>Steer</span>
              </button>
            )}
            {hasActiveTurn && <IconButton icon="debug-stop" label="Stop Agent Host response" disabled={actionBusy || readOnly || !connected} onClick={onCancel} />}
            <button
              className="send-button"
              type="submit"
              data-queued={shouldQueue || undefined}
              aria-label={shouldQueue ? 'Queue for next turn' : 'Send to Agent Host'}
              title={shouldQueue ? 'Queue for next turn (Enter)' : 'Send to Agent Host'}
              disabled={!canSubmit || imageInput.reading || !hasContent}
            >
              <Icon name="arrow-up" />
            </button>
          </div>
        </div>
      </div>
    </form>
  )
})

export const AgentHostPanel = memo(function AgentHostPanel({ task, workspace, target, connectionRevision = 0, active = true, visible = true, paneSlot, splitOrientation = 'horizontal', showTaskBadge = false, minimalHeader = false, closeLabel = 'Hide chat panel', hideClose = false, initialDraft, restoredDraft, headerTarget, sessionSwitcher, cachedTitle, customTitle, linkedSessions, onSelectLinkedSession, onSelectGroupSession, onTitles, onRenameTitle, onDraftChange, onActivatePane, onSplitRight, onSplitDown, onToggleSplitOrientation, onSwapSplit, onPopOut, onHeaderContextMenu, onDetach, onClose, onDevices, onSessions, onBusy, panelKey, beforeReconnect, prepareFirstMessage }: AgentHostPanelProps) {
  const bridge = window.agentHost
  const { sessionId, chatId } = target
  const { clientId, machineName } = target.owner
  const aliases = useMachineAliases()
  const localDevice = useLocalMachineDevice()
  const userProfile = useUserProfile()
  const ownerLabel = machineLabel(target.owner, aliases)
  const ownerDisplay = machineDisplayName(target.owner, aliases)
  const key = agentHostKey(target)
  const stableTarget = useMemo(
    () => ({ sessionId, chatId, owner: { clientId, machineName } }),
    [sessionId, chatId, clientId, machineName],
  )
  const contextId = task ? task.id : workspace.id
  const contextLabel = task ? task.id : workspace.name
  const viewKey = `${contextId}:${key}`
  const currentViewKeyRef = useRef(viewKey)
  useLayoutEffect(() => { currentViewKeyRef.current = viewKey }, [viewKey])
  const liveDraftRef = useRef(restoredDraft?.text ?? initialDraft ?? '')
  const composerNonceRef = useRef(0)
  const [composerCommands, setComposerCommands] = useState<readonly AgentHostComposerCommand[]>(EMPTY_COMPOSER_COMMANDS)
  const dispatchComposerCommand = useCallback((
    payload:
      | { readonly kind: 'clear-if-matches'; readonly snapshot: string }
      | { readonly kind: 'restore-failed'; readonly rawDraft: string; readonly images: readonly ChatImageAttachment[] }
      | { readonly kind: 'confirm-late'; readonly trimmedDraft: string; readonly images: readonly ChatImageAttachment[] },
  ) => {
    const nonce = ++composerNonceRef.current
    setComposerCommands((prior) => [...prior.slice(-7), { ...payload, nonce }])
  }, [])
  const [savedView, setView] = useState<{ key: string; value: AgentHostView }>()
  const view = savedView?.key === viewKey ? savedView.value : undefined
  const [watch, setWatch] = useState<{ key: string; id: string }>()
  const [error, setError] = useState<string>()
  const [historyLoadError, setHistoryLoadError] = useState<{ key: string; message: string }>()
  const [deliveryReview, setDeliveryReview] = useState<{ id: string; status: 'checking' | 'not-found' | 'abandoning' | 'failed'; acknowledged: boolean; error?: string }>()
  const [sending, setSending] = useState(false)
  const [controlBusy, setControlBusy] = useState(false)
  const [optimistic, setOptimistic] = useState<OptimisticSubmission>()
  const activeOptimistic = optimistic?.viewKey === viewKey ? optimistic : undefined
  const busy = sending || controlBusy
  const [detailsKey, setDetailsKey] = useState<string>()
  const [editingTitleKey, setEditingTitleKey] = useState<string>()
  const [revision, setRevision] = useState(0)
  const catalogKey = `${key}:${revision}:${connectionRevision}`
  const watchKey = `${contextId}:${catalogKey}`
  const [catalog, setCatalog] = useState<{ key: string; models: Awaited<ReturnType<AgentHostBridge['models']>>; error?: string }>()
  const [selection, setSelection] = useState<{ key: string; provider: string; id: string; config?: ModelConfig; preferenceError?: string }>()
  const currentCatalog = catalog?.key === catalogKey ? catalog : undefined
  const loadedCatalogKeyRef = useRef<string | undefined>(undefined)
  const watchId = watch?.key === watchKey ? watch.id : undefined
  const warmProviderHint = warmSessionProviders.get(`${clientId}:${sessionId}`) ?? inferAgentHostProvider(sessionId, view?.provider)
  const warmModels = !currentCatalog && revision === 0 && !error && view?.state !== 'offline'
    ? warmOwnerProviderModels.get(`${clientId}:${warmProviderHint}`)
    : undefined
  const models = currentCatalog?.models ?? warmModels ?? EMPTY_MODELS
  const seededSelection = useMemo(() => {
    if (selection?.key === key) return selection
    const warmProv = warmModels?.[0]?.provider
    if (!warmProv) return undefined
    const saved = readModelPreference(clientId, warmProv)
    return {
      key,
      provider: warmProv,
      id: saved.model?.id ?? '',
      config: saved.model?.config,
      preferenceError: saved.error,
    }
  }, [selection, key, warmModels, clientId])
  const modelId = seededSelection?.key === key ? seededSelection.id : ''
  const selectedModel = models.find((model) => model.id === modelId && model.provider === seededSelection?.provider)
  const modelReady = Boolean(selectedModel)
  const config = seededSelection?.key === key ? seededSelection.config ?? EMPTY_MODEL_CONFIG : EMPTY_MODEL_CONFIG
  const configErrors = useMemo(() => {
    if (!selectedModel) return EMPTY_CONFIG_ERRORS
    const errs = modelConfigErrors(selectedModel.configSchema, config)
    return errs.length ? errs : EMPTY_CONFIG_ERRORS
  }, [selectedModel, config])
  const preferenceError = seededSelection?.key === key ? seededSelection.preferenceError : undefined
  const operating = useRef(false)
  const mounted = useRef(false)
  const following = useRef(true)
  const panel = useRef<HTMLElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const logSize = useRef({ width: 0, height: 0 })
  const lastScrollTop = useRef(0)
  const historyRequest = useRef<string | undefined>(undefined)
  const historyAnchor = useRef<{ key: string; turnId?: string; offset: number; top: number; height: number; count: number } | undefined>(undefined)
  const attempted = useRef<{ id: string; text: string; draft: string; rawDraft: string; images: ChatImageAttachment[] } | undefined>(undefined)
  const stagedOnConnectRef = useRef<{
    viewKey: string
    id: string
    rawDraft: string
    trimmedDraft: string
    images: ChatImageAttachment[]
  } | undefined>(undefined)
  const firstMessageSent = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    let active = true
    let watchId: string | undefined
    let connected = false
    let connectionGeneration = 0
    let loadingModels = false
    let loadedModels = loadedCatalogKeyRef.current === catalogKey
    const pendingViews = new Map<string, AgentHostView>()
    const selected = { sessionId, chatId, owner: { clientId, machineName } }
    if (!bridge) return
    const loadModels = () => {
      if (!active || loadingModels) return
      loadingModels = true
      setCatalog((current) => current?.key === catalogKey && current.error ? undefined : current)
      const generation = connectionGeneration
      let failed = false
      void bridge.models(selected).then((models) => {
        loadedModels = true
        if (models.length > 0) {
          rememberWarmModelCatalog(clientId, sessionId, models)
        }
        if (active) {
          if (models.length > 0) loadedCatalogKeyRef.current = catalogKey
          else if (loadedCatalogKeyRef.current === catalogKey) loadedCatalogKeyRef.current = undefined
          setCatalog({ key: catalogKey, models, ...(!models.length ? { error: 'No available models. Check model access on the owner device, then reconnect.' } : {}) })
          const provider = models[0]?.provider
          if (provider) {
            const saved = readModelPreference(clientId, provider)
            setSelection((current) => current?.key === key && current.provider === provider ? current : {
              key, provider, id: saved.model?.id ?? '', config: saved.model?.config, preferenceError: saved.error,
            })
          }
        }
      }).catch((failure: unknown) => {
        failed = true
        loadedModels = false
        warmOwnerProviderModels.delete(`${clientId}:${warmSessionProviders.get(`${clientId}:${sessionId}`) ?? inferAgentHostProvider(sessionId)}`)
        if (loadedCatalogKeyRef.current === catalogKey) loadedCatalogKeyRef.current = undefined
        if (active) setCatalog({ key: catalogKey, models: [], error: failure instanceof Error ? failure.message : 'The owner model catalog is unavailable. Reconnect to retry.' })
      }).finally(() => {
        loadingModels = false
        if (connected && connectionGeneration !== generation && (failed || generation > 0)) loadModels()
      })
    }
    const applyView = (value: AgentHostView) => {
      const recovered = value.state === 'connected' && !connected
      connected = value.state === 'connected'
      const isStreamingDelta = Boolean(value.chat?.turnsOmitted && !recovered && !value.pendingTurn)
      const commitView = () => {
        setView((previous) => ({
          key: viewKey,
          value: retainChatHistory(previous?.key === viewKey ? previous.value : undefined, value),
        }))
      }
      if (isStreamingDelta) startTransition(commitView)
      else commitView()
      if (connected && value.chat?.resource === chatId) {
        onTitles?.([{ ...selected, title: hostViewTitle(value) ?? '', ...chatActivityTimestamps(value.chat, value.history?.hasMore) }])
      }
      if (recovered) {
        setHistoryLoadError(undefined)
        connectionGeneration++
        if (!loadedModels || connectionGeneration > 1) loadModels()
      }
    }
    const unlisten = bridge.onView((event) => {
      if (!active || agentHostKey(event.view.target) !== agentHostKey(selected)) return
      if (!watchId) { pendingViews.set(event.id, retainChatHistory(pendingViews.get(event.id), event.view)); return }
      if (event.id === watchId) applyView(event.view)
    })
    if (!loadedModels) loadModels()
    void bridge.watch(selected).then((id) => {
      if (!active) { void bridge.unwatch(id).catch(() => undefined); return }
      watchId = id
      setWatch({ key: watchKey, id })
      setError(undefined)
      const value = pendingViews.get(id)
      pendingViews.clear()
      if (value) applyView(value)
    }).catch((failure: unknown) => {
      pendingViews.clear()
      if (active) {
        setWatch(undefined)
        setView((previous) => previous?.key === viewKey ? { key: viewKey, value: { ...previous.value, state: 'offline', canSend: false } } : previous)
        setError(failure instanceof Error ? failure.message : 'Agent Host access is unavailable.')
      }
    })
    return () => { active = false; pendingViews.clear(); unlisten(); if (watchId) void bridge.unwatch(watchId).catch(() => undefined) }
  }, [bridge, sessionId, chatId, clientId, machineName, catalogKey, watchKey, viewKey, key, onTitles])
  const activeTurn = view?.chat?.activeTurn
  const queuedCount = view?.chat?.queuedMessages?.length ?? 0
  const responding = Boolean(activeTurn)
  const pending = Boolean(view?.pendingTurn)
  const historyBusy = Boolean(view?.historyTransfer || view?.history?.loading)
  const [removingState, setRemovingState] = useState<{ key: string; ids: Readonly<Record<string, boolean>> }>({
    key: viewKey,
    ids: EMPTY_REMOVING_QUEUED,
  })
  const [removeError, setRemoveError] = useState<{ key: string; message: string }>()
  const removingQueued = removingState.key === viewKey ? removingState.ids : EMPTY_REMOVING_QUEUED
  const hasRemovingQueued = removingQueued !== EMPTY_REMOVING_QUEUED
  const panelBusy = busy || pending || responding || hasRemovingQueued
  const [unseenBelow, setUnseenBelow] = useState(false)
  const scrollSettleFrame = useRef<number | undefined>(undefined)
  const scrollToBottomAndFollow = useCallback(() => {
    following.current = true
    setUnseenBelow(false)
    const syncBottom = () => {
      const element = log.current
      if (!element || !following.current) return
      element.scrollTop = element.scrollHeight
      lastScrollTop.current = element.scrollTop
    }
    syncBottom()
    if (scrollSettleFrame.current !== undefined) cancelAnimationFrame(scrollSettleFrame.current)
    scrollSettleFrame.current = requestAnimationFrame(() => {
      syncBottom()
      scrollSettleFrame.current = requestAnimationFrame(() => {
        scrollSettleFrame.current = undefined
        syncBottom()
      })
    })
  }, [])
  useEffect(() => () => {
    if (scrollSettleFrame.current !== undefined) cancelAnimationFrame(scrollSettleFrame.current)
  }, [])
  const lastTail = useRef<{ watchKey: string; signature: string } | undefined>(undefined)
  const tailSignature = `${watchKey}:${activeTurn?.id ?? view?.chat?.turns.at(-1)?.id ?? ''}:${view?.chat?.steeringMessage?.id ?? ''}:${(view?.chat?.queuedMessages ?? []).map((item) => item.id).join(',')}`
  const notifyBusy = useEffectEvent((value: boolean) => { onBusy?.(value, panelKey) })
  useEffect(() => { notifyBusy(panelBusy) }, [panelBusy])
  useEffect(() => () => { notifyBusy(false) }, [])
  useEffect(() => {
    if (!view?.chat) return
    if (!lastTail.current || lastTail.current.watchKey !== watchKey) {
      lastTail.current = { watchKey, signature: tailSignature }
      setUnseenBelow(false)
      return
    }
    if (lastTail.current.signature !== tailSignature) {
      lastTail.current = { watchKey, signature: tailSignature }
      if (!following.current) setUnseenBelow(true)
    }
  }, [view?.chat, watchKey, tailSignature])
  useLayoutEffect(() => {
    if (following.current && log.current) {
      log.current.scrollTop = log.current.scrollHeight
      lastScrollTop.current = log.current.scrollTop
    }
  }, [view, activeOptimistic])
  useLayoutEffect(() => {
    const anchor = historyAnchor.current
    const element = log.current
    if (!anchor || !element) return
    if (anchor.key !== watchKey) { historyAnchor.current = undefined; return }
    if (view?.history?.loading) return
    if ((view?.chat?.turns.length ?? 0) > anchor.count) {
      const turn = [...element.querySelectorAll<HTMLElement>('[data-turn-id]')].find((item) => item.dataset.turnId === anchor.turnId)
      if (turn && turn.getBoundingClientRect().height > 0) element.scrollTop += turn.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset
      else element.scrollTop = anchor.top + element.scrollHeight - anchor.height
      lastScrollTop.current = element.scrollTop
    }
    historyAnchor.current = undefined
  }, [view, watchKey])
  useEffect(() => {
    const element = log.current
    if (!element) return
    let frame: number | undefined
    const resize = () => {
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        logSize.current = { width: element.clientWidth, height: element.clientHeight }
        if (following.current) element.scrollTop = element.scrollHeight
        lastScrollTop.current = element.scrollTop
      })
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : undefined
    observer?.observe(element)
    window.addEventListener('resize', resize)
    resize()
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', resize)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [])
  async function loadEarlierHistory(): Promise<void> {
    if (!bridge || !watchId || view?.state !== 'connected' || !view.history?.hasMore || view.history.loading || historyRequest.current === watchId) return
    const element = log.current
    const top = element?.getBoundingClientRect().top ?? 0
    const anchor = element && [...element.querySelectorAll<HTMLElement>('[data-turn-id]')].find((item) => item.getBoundingClientRect().bottom > top)
    if (element) historyAnchor.current = {
      key: watchKey, turnId: anchor?.dataset.turnId, offset: (anchor?.getBoundingClientRect().top ?? top) - top,
      top: element.scrollTop, height: element.scrollHeight, count: view.chat?.turns.length ?? 0,
    }
    following.current = false
    historyRequest.current = watchId
    setHistoryLoadError(undefined)
    try { await bridge.loadHistory(watchId) }
    catch (failure) {
      if (mounted.current) setHistoryLoadError({ key: watchKey, message: failure instanceof Error ? failure.message : 'Earlier history could not be loaded. Retry when the owner is available.' })
    } finally {
      if (historyRequest.current === watchId) historyRequest.current = undefined
    }
  }
  const confirmSubmission = useCallback((command: { id: string; text: string; draft: string; rawDraft: string; images: ChatImageAttachment[] }): void => {
    if (attempted.current?.id !== command.id) return
    firstMessageSent.current = true
    dispatchComposerCommand({ kind: 'confirm-late', trimmedDraft: command.draft, images: command.images })
    setOptimistic((current) => current?.id === command.id ? undefined : current)
    attempted.current = undefined
    setError(undefined)
  }, [dispatchComposerCommand])
  const confirmed = useEffectEvent(() => { if (attempted.current) confirmSubmission(attempted.current) })
  useEffect(() => {
    const command = attempted.current
    if (command && (
      view?.chat?.activeTurn?.id === command.id
      || view?.chat?.activeTurn?.message._meta?.[SUBMISSION_META_KEY] === command.id
      || view?.chat?.queuedMessages?.some((item) => item.id === command.id)
      || view?.chat?.turns.some((turn) => turn.id === command.id || turn.message._meta?.[SUBMISSION_META_KEY] === command.id)
    )) confirmed()
  }, [view])
  const activeTurnId = activeTurn?.id
  const pendingTurnId = view?.pendingTurn?.id
  const isEmptyChat = !view?.chat?.turns.length && !activeTurn && queuedCount === 0
  const viewReadOnly = Boolean(view?.readOnly)
  const viewConnected = view?.state === 'connected'
  const activeProvider = inferAgentHostProvider(sessionId, view?.provider ?? models[0]?.provider)
  const providerName = agentProviderLabel(activeProvider, sessionId)
  const providerIcon = agentProviderIcon(activeProvider, sessionId)
  const shouldQueue = Boolean(activeTurn || queuedCount > 0)
  const queueSupported = view?.queueSupported !== false
  const canSendImmediate = Boolean(bridge && watchId && modelReady && !configErrors.length && !busy && !pending && !activeTurn && queuedCount === 0 && !viewReadOnly && (view?.canSend || view?.state === 'offline'))
  const canQueue = Boolean(bridge?.queue && queueSupported && watchId && modelReady && !configErrors.length && !busy && !pending && shouldQueue && !viewReadOnly && viewConnected && queuedCount < MAX_QUEUED_CHAT_MESSAGES)
  const canSubmit = shouldQueue ? canQueue : canSendImmediate
  const canStageOnConnect = Boolean(
    bridge
    && !busy
    && !pending
    && !viewReadOnly
    && !error
    && !currentCatalog?.error
    && !configErrors.length
    && (!view || view.state === 'connecting' || (view.state === 'connected' && !currentCatalog)),
  )
  const canRemoveQueued = Boolean(bridge?.removeQueued && queueSupported && watchId && !busy && !pending && !viewReadOnly && viewConnected)
  const canSteer = Boolean(bridge?.steer && watchId && activeTurnId && !busy && !viewReadOnly && viewConnected)
  const firstModelProvider = models[0]?.provider
  const handleChooseModel = useCallback((id: string, nextConfig?: ModelConfig) => {
    if (!firstModelProvider) {
      setError('Reload the model catalog before changing the model selection.')
      return
    }
    const preferenceError = saveModelPreference(clientId, firstModelProvider, id ? { id, ...(nextConfig ? { config: nextConfig } : {}) } : undefined)
    setSelection({ key, provider: firstModelProvider, id, config: nextConfig, preferenceError })
  }, [firstModelProvider, clientId, key])

  const dispatchAuthoritativeSubmission = useCallback((
    command: { id: string; text: string; draft: string; rawDraft: string; images: ChatImageAttachment[] },
    queueMode: boolean,
    requestViewKey: string,
    requestTarget: AgentHostTarget,
    modelSelection: { id: string; config?: ModelConfig },
    emptyBeforeSend: boolean,
  ) => {
    if (!bridge) return
    setOptimistic({
      viewKey: requestViewKey,
      mode: queueMode ? 'queue' : 'send',
      id: command.id,
      text: command.text,
      images: command.images,
      model: modelSelection,
    })
    attempted.current = command
    void (async () => {
      try {
        if (!queueMode && prepareFirstMessage && !firstMessageSent.current && emptyBeforeSend) {
          command.text = await prepareFirstMessage(command.draft)
          if (!mounted.current) {
            if (currentViewKeyRef.current === requestViewKey) {
              dispatchComposerCommand({ kind: 'restore-failed', rawDraft: command.rawDraft, images: command.images })
            }
            attempted.current = undefined
            return
          }
        }
        if (queueMode) {
          await bridge.queue!(requestTarget, command.id, command.text, command.images.length ? command.images : undefined, modelSelection)
        } else {
          await bridge.send(requestTarget, command.id, command.text, command.images.length ? command.images : undefined, modelSelection)
        }
        confirmSubmission(command)
      } catch (failure) {
        setOptimistic((current) => current?.id === command.id ? undefined : current)
        if (attempted.current?.id === command.id) {
          if (currentViewKeyRef.current === requestViewKey) {
            dispatchComposerCommand({ kind: 'restore-failed', rawDraft: command.rawDraft, images: command.images })
          }
          setError(failure instanceof Error ? failure.message : queueMode ? 'Queued message was not confirmed. Inspect the original chat before retrying.' : 'Delivery was not confirmed. Inspect the original before retrying.')
        }
      } finally {
        // Hidden Activities retain state even while their effects are paused.
        setOptimistic((current) => current?.id === command.id ? undefined : current)
        operating.current = false
        setSending(false)
      }
    })()
  }, [bridge, prepareFirstMessage, dispatchComposerCommand, confirmSubmission])

  const handleSubmitMessage = useCallback((rawDraft: string, trimmedDraft: string, sentImages: ChatImageAttachment[]): boolean => {
    const queueMode = shouldQueue
    if (!(queueMode ? canQueue : canSendImmediate) || !bridge || operating.current || (!trimmedDraft && !sentImages.length)) return false
    const requestViewKey = viewKey
    const requestTarget = stableTarget
    const modelSelection = { id: modelId, ...(Object.keys(config).length ? { config } : {}) }
    const command = { id: crypto.randomUUID(), text: trimmedDraft, draft: trimmedDraft, rawDraft, images: sentImages }
    operating.current = true
    scrollToBottomAndFollow()
    setSending(true)
    setError(undefined)
    setRemoveError(undefined)
    dispatchAuthoritativeSubmission(command, queueMode, requestViewKey, requestTarget, modelSelection, isEmptyChat)
    return true
  }, [shouldQueue, canQueue, canSendImmediate, bridge, viewKey, stableTarget, modelId, config, isEmptyChat, scrollToBottomAndFollow, dispatchAuthoritativeSubmission])

  const handleStageSendOnConnect = useCallback((rawDraft: string, trimmedDraft: string, sentImages: ChatImageAttachment[]): boolean => {
    if (!canStageOnConnect || !bridge || operating.current || (!trimmedDraft && !sentImages.length)) return false
    const id = crypto.randomUUID()
    const provisionalModel = modelId ? { id: modelId, ...(Object.keys(config).length ? { config } : {}) } : undefined
    stagedOnConnectRef.current = {
      viewKey,
      id,
      rawDraft,
      trimmedDraft,
      images: sentImages,
    }
    operating.current = true
    scrollToBottomAndFollow()
    setSending(true)
    setError(undefined)
    setRemoveError(undefined)
    setOptimistic({
      viewKey,
      mode: 'presend',
      id,
      text: trimmedDraft,
      images: sentImages,
      ...(provisionalModel ? { model: provisionalModel } : {}),
    })
    return true
  }, [canStageOnConnect, bridge, viewKey, modelId, config, scrollToBottomAndFollow])

  useEffect(() => {
    const staged = stagedOnConnectRef.current
    if (!staged) return
    const abortAndRestore = (notice?: string) => {
      stagedOnConnectRef.current = undefined
      operating.current = false
      setSending(false)
      setOptimistic((current) => current?.id === staged.id ? undefined : current)
      if (currentViewKeyRef.current === staged.viewKey) {
        dispatchComposerCommand({ kind: 'restore-failed', rawDraft: staged.rawDraft, images: staged.images })
      }
      if (notice) setError(notice)
    }
    if (staged.viewKey !== viewKey) {
      abortAndRestore()
      return
    }
    if (error || currentCatalog?.error) {
      abortAndRestore()
      return
    }
    if (view?.state === 'offline' || view?.readOnly || view?.pendingTurn) {
      abortAndRestore(view.readOnly
        ? 'This chat is read-only; your message was not sent.'
        : view.pendingTurn
          ? 'Resolve the previous uncertain delivery before sending.'
          : 'Agent Host disconnected before sending; your message was restored.')
      return
    }
    if (!watchId || view?.state !== 'connected' || !currentCatalog) {
      return
    }
    if (!modelId || !modelReady || configErrors.length > 0) {
      abortAndRestore(!modelId
        ? 'Choose a model below before sending; your draft was restored.'
        : 'The selected model or options are unavailable; your draft was restored.')
      return
    }
    const queueMode = Boolean(view.chat?.activeTurn || (view.chat?.queuedMessages?.length ?? 0) > 0)
    if (!queueMode && !view.canSend) {
      abortAndRestore('The owner chat has an unsent draft or cannot accept a message right now; your draft was restored.')
      return
    }
    if (queueMode && !(bridge?.queue && queueSupported && (view.chat?.queuedMessages?.length ?? 0) < MAX_QUEUED_CHAT_MESSAGES)) {
      abortAndRestore('Queueing is unavailable or full for this session; your draft was restored.')
      return
    }
    stagedOnConnectRef.current = undefined
    const modelSelection = { id: modelId, ...(Object.keys(config).length ? { config } : {}) }
    const command = {
      id: staged.id,
      text: staged.trimmedDraft,
      draft: staged.trimmedDraft,
      rawDraft: staged.rawDraft,
      images: staged.images,
    }
    const emptyBeforeSend = !view.chat?.turns.length && !view.chat?.activeTurn && !(view.chat?.queuedMessages?.length)
    dispatchAuthoritativeSubmission(command, queueMode, staged.viewKey, stableTarget, modelSelection, emptyBeforeSend)
  }, [
    view,
    currentCatalog,
    error,
    watchId,
    modelId,
    modelReady,
    config,
    configErrors,
    queueSupported,
    viewKey,
    bridge,
    stableTarget,
    dispatchAuthoritativeSubmission,
    dispatchComposerCommand,
  ])
  const hasRemoveQueued = Boolean(bridge?.removeQueued && queueSupported)
  const handleRemoveQueued = useCallback((queuedId: string) => {
    if (!bridge?.removeQueued || !queueSupported || !watchId || viewReadOnly || !viewConnected || operating.current) return
    const requestViewKey = viewKey
    setRemovingState((current) => {
      const base = current.key === requestViewKey ? current.ids : EMPTY_REMOVING_QUEUED
      if (base[queuedId]) return current
      return { key: requestViewKey, ids: { ...base, [queuedId]: true } }
    })
    setError(undefined)
    setRemoveError(undefined)
    // Hidden React <Activity> tabs pause effects (setting mounted=false) while keeping state alive.
    // Always settle in-flight state regardless of visibility, scoped strictly to requestViewKey.
    void bridge.removeQueued(stableTarget, queuedId).catch((failure: unknown) => {
      setRemoveError({
        key: requestViewKey,
        message: failure instanceof Error ? failure.message : 'The queued message could not be cancelled.',
      })
    }).finally(() => {
      setRemovingState((current) => {
        if (current.key !== requestViewKey || !current.ids[queuedId]) return current
        const next = { ...current.ids }
        delete next[queuedId]
        return { key: requestViewKey, ids: Object.keys(next).length ? next : EMPTY_REMOVING_QUEUED }
      })
    })
  }, [bridge, queueSupported, watchId, viewReadOnly, viewConnected, viewKey, stableTarget])
  const handleSteerMessage = useCallback((rawDraft: string, trimmedDraft: string, sentImages: ChatImageAttachment[]): boolean => {
    if (!canSteer || !activeTurnId || !bridge?.steer || operating.current || (!trimmedDraft && !sentImages.length)) return false
    const requestViewKey = viewKey
    const requestTarget = stableTarget
    const steerId = crypto.randomUUID()
    operating.current = true
    scrollToBottomAndFollow()
    setSending(true)
    setError(undefined)
    setOptimistic({
      viewKey: requestViewKey,
      mode: 'steer',
      id: steerId,
      text: trimmedDraft,
      images: sentImages,
    })
    void (async () => {
      try {
        await bridge.steer!(requestTarget, steerId, trimmedDraft, sentImages.length ? sentImages : undefined, activeTurnId)
      } catch (failure) {
        if (currentViewKeyRef.current === requestViewKey) {
          dispatchComposerCommand({ kind: 'restore-failed', rawDraft, images: sentImages })
        }
        setError(failure instanceof Error ? failure.message : 'Could not steer the active turn.')
      } finally {
        setOptimistic((current) => current?.id === steerId ? undefined : current)
        operating.current = false
        setSending(false)
      }
    })()
    return true
  }, [canSteer, activeTurnId, bridge, viewKey, stableTarget, dispatchComposerCommand, scrollToBottomAndFollow])
  const handleCancel = useCallback(() => {
    if (!bridge || !activeTurnId || viewReadOnly || operating.current) return
    operating.current = true
    setControlBusy(true)
    void bridge.cancel(stableTarget, activeTurnId).catch((failure: unknown) => {
      setError(failure instanceof Error ? failure.message : 'The original turn could not be cancelled.')
    }).finally(() => {
      operating.current = false
      setControlBusy(false)
    })
  }, [bridge, activeTurnId, viewReadOnly, stableTarget])
  const handleUpdateSessionConfig = useCallback((patch: AgentHostSessionConfigPatch) => {
    if (!bridge?.setSessionConfig || viewReadOnly || !viewConnected || operating.current) return
    operating.current = true
    setControlBusy(true)
    setError(undefined)
    void bridge.setSessionConfig(stableTarget, patch).catch((failure: unknown) => {
      if (mounted.current) {
        setError(failure instanceof Error ? failure.message : 'Session mode or permissions could not be updated.')
      }
    }).finally(() => {
      operating.current = false
      setControlBusy(false)
    })
  }, [bridge, viewReadOnly, viewConnected, stableTarget])
  const acknowledgedReview = Boolean(deliveryReview && deliveryReview.id === pendingTurnId && deliveryReview.status === 'not-found' && deliveryReview.acknowledged)
  const handleReviewDelivery = useCallback((action: 'check' | 'abandon') => {
    if (!bridge || !pendingTurnId || !viewConnected || operating.current
      || action === 'abandon' && !acknowledgedReview) return
    operating.current = true
    setControlBusy(true)
    setDeliveryReview({ id: pendingTurnId, status: action === 'check' ? 'checking' : 'abandoning', acknowledged: action === 'abandon' })
    void bridge.resolveDelivery(stableTarget, pendingTurnId, action, action === 'abandon' ? true : undefined).then((result) => {
      if (!mounted.current) return
      if (result === 'not-found') setDeliveryReview({ id: pendingTurnId, status: 'not-found', acknowledged: false })
      else {
        if (result === 'abandoned' && attempted.current?.id === pendingTurnId) attempted.current = undefined
        setDeliveryReview(undefined)
        setError(undefined)
      }
    }).catch((failure: unknown) => {
      if (mounted.current) setDeliveryReview({ id: pendingTurnId, status: 'failed', acknowledged: false,
        error: failure instanceof Error ? failure.message : 'The delivery check failed. The original attempt remains blocked.' })
    }).finally(() => {
      operating.current = false
      setControlBusy(false)
    })
  }, [bridge, pendingTurnId, viewConnected, acknowledgedReview, stableTarget])
  const reconnect = useCallback(async (): Promise<void> => {
    if (operating.current) return
    operating.current = true
    setControlBusy(true)
    setError(undefined)
    setRemoveError(undefined)
    try {
      await beforeReconnect?.()
      setRevision((value) => value + 1)
    } catch (failure) {
      setCatalog({ key: catalogKey, models: [], error: failure instanceof Error ? failure.message : 'The original session could not be verified. Reconnect to retry.' })
    } finally { operating.current = false; setControlBusy(false) }
  }, [beforeReconnect, catalogKey])
  const handleReconnect = useCallback(() => { void reconnect() }, [reconnect])
  const handleAcknowledgeDelivery = useCallback((checked: boolean) => {
    setDeliveryReview((current) => current && current.id === pendingTurnId ? { ...current, acknowledged: checked } : current)
  }, [pendingTurnId])
  const reconnectFromShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.repeat
      || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
      || event.key !== 'F5' || !active || document.querySelector('dialog[open]')
      || panel.current?.closest('[inert]')) return
    event.preventDefault()
    if (!bridge || busy) return
    void reconnect()
  })
  useEffect(() => {
    if (!active) return
    const handle = (event: KeyboardEvent) => reconnectFromShortcut(event)
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [active])
  const activeRemoveError = removeError?.key === viewKey ? removeError.message : undefined
  const connectionError = error ?? activeRemoveError ?? view?.error
  const catalogError = currentCatalog?.error !== connectionError ? currentCatalog?.error : undefined
  const historyFailure = view?.history?.error ?? (historyLoadError?.key === watchKey ? historyLoadError.message : undefined)
  const stateLabel = !bridge ? 'Desktop update required' : !view && (error || currentCatalog?.error) ? 'Connection failed' : !view || view.state === 'connecting' ? view?.historyTransfer ? historyTransferLabel(view.historyTransfer) : 'Connecting...' : view.state === 'offline' ? 'Offline history' : pending ? 'Delivery pending' : activeTurn ? 'Agent responding' : historyBusy ? 'Loading earlier history...' : view.readOnly ? 'Read only' : 'Connected'
  const modelStatus = !bridge ? 'Desktop update required.' : view?.state !== 'connected' ? undefined : !currentCatalog && !warmModels ? 'Loading models from the owner Host...' : currentCatalog?.error ? undefined : !modelId ? 'Choose a model below to enable sending.' : !modelReady ? 'The selected model is unavailable. Choose another model or retry loading models.' : undefined
  const liveHostTitle = view && agentHostKey(view.target) === key ? hostViewTitle(view) : undefined
  const displayTitle = customTitle || liveHostTitle || cachedTitle || 'Original Host chat'
  const editingTitle = editingTitleKey === key
  const detailsOpen = active && detailsKey === key
  const chatActions = <>
    {onSplitRight && <IconButton icon="split-horizontal" label="Split chat right" title="Split chat right (Ctrl+\) · Alt+Click to split down" aria-keyshortcuts="Control+Backslash" onClick={(event) => { setDetailsKey(undefined); if (event.altKey && onSplitDown) onSplitDown(); else onSplitRight() }} />}
    {onToggleSplitOrientation && <IconButton icon={splitOrientation === 'vertical' ? 'split-horizontal' : 'split-vertical'} label={splitOrientation === 'vertical' ? 'Switch to left/right split' : 'Switch to top/bottom split'} title={splitOrientation === 'vertical' ? 'Switch to left/right split' : 'Switch to top/bottom split'} onClick={() => { setDetailsKey(undefined); onToggleSplitOrientation() }} />}
    {onSwapSplit && <IconButton icon="arrow-swap" label="Swap split panes" title="Swap split panes" onClick={() => { setDetailsKey(undefined); onSwapSplit() }} />}
    {onPopOut && <IconButton icon="empty-window" label="Open session in new window" title="Open session in new window (right-click header for Move / Copy)" onClick={() => {
      setDetailsKey(undefined)
      const snapshot = liveDraftRef.current
      void Promise.resolve(onPopOut(snapshot)).then((transferred) => {
        if (transferred) dispatchComposerCommand({ kind: 'clear-if-matches', snapshot })
      })
    }} />}
    {onDevices && <IconButton icon="remote" label="Manage devices" onClick={() => { setDetailsKey(undefined); onDevices() }} />}
    <IconButton icon="refresh" label="Reconnect Agent Host" title="Reconnect Agent Host (F5)" aria-keyshortcuts="F5" disabled={busy} onClick={() => { setDetailsKey(undefined); void reconnect() }} />
    {onDetach && <IconButton icon="debug-disconnect" label="Detach conversation" disabled={busy || pending || hasRemovingQueued} onClick={() => { setDetailsKey(undefined); onDetach() }} />}
    {!workspace && !hideClose && <IconButton icon="close" label={closeLabel} onClick={() => { setDetailsKey(undefined); onClose() }} />}
  </>
  const HeaderTag = headerTarget ? 'div' : 'header'
  const header = <HeaderTag className="ahp-chat-header" aria-label="Chat header" role={headerTarget ? 'group' : undefined} onContextMenu={onHeaderContextMenu ? (event) => {
    event.preventDefault()
    event.stopPropagation()
    onActivatePane?.()
    onHeaderContextMenu(
      { x: event.clientX, y: event.clientY },
      () => liveDraftRef.current,
      (snapshot) => dispatchComposerCommand({ kind: 'clear-if-matches', snapshot }),
      onRenameTitle ? () => setEditingTitleKey(key) : undefined,
    )
  } : undefined}>
    <div className="ahp-chat-title">
      {!minimalHeader && <Icon name={providerIcon} />}
      {showTaskBadge && task && <span className="ahp-chat-task-badge" title={task.title}>{task.id}</span>}
      {editingTitle && onRenameTitle ? (
        <HeaderTitleInput
          value={displayTitle}
          onFinish={(next) => {
            setEditingTitleKey(undefined)
            if (next !== undefined) {
              const trimmed = next.trim()
              if (trimmed !== displayTitle) onRenameTitle(trimmed ? trimmed : null)
            }
          }}
        />
      ) : (
        <strong
          title={displayTitle}
          onDoubleClick={onRenameTitle ? (event) => {
            event.stopPropagation()
            setEditingTitleKey(key)
          } : undefined}
        >{displayTitle}</strong>
      )}
      {sessionSwitcher}
    </div>
    <div className="ahp-chat-meta">
      <span className="ahp-chat-status" role="status" data-state={stateLabel} title={stateLabel}><span aria-hidden="true" /><span className="ahp-chat-state-label">{stateLabel}</span></span>
      <span className="ahp-chat-machine" title={machineName}>{!minimalHeader && <Icon name="server" />}<span>{minimalHeader ? ownerLabel : `${providerName} @ ${ownerLabel}`}</span></span>
    </div>
    <div className="ahp-chat-actions">
      <IconButton icon={headerTarget || minimalHeader || paneSlot === 'primary' || paneSlot === 'secondary' ? 'ellipsis' : 'info'} label="Chat details" title={headerTarget || minimalHeader || paneSlot === 'primary' || paneSlot === 'secondary' ? 'Chat details and actions' : 'Chat details'} aria-haspopup="dialog" aria-expanded={detailsOpen} onClick={() => setDetailsKey(key)} />
      {minimalHeader
        ? (!workspace && !hideClose && <IconButton icon="close" label={closeLabel} onClick={() => { setDetailsKey(undefined); onClose() }} />)
        : headerTarget
          ? <IconButton icon="refresh" label="Reconnect Agent Host" title="Reconnect Agent Host (F5)" aria-keyshortcuts="F5" disabled={busy} onClick={() => { setDetailsKey(undefined); void reconnect() }} />
          : (paneSlot === 'primary' || paneSlot === 'secondary')
            ? <div className="ahp-chat-secondary-actions">
                {onToggleSplitOrientation && <IconButton icon={splitOrientation === 'vertical' ? 'split-horizontal' : 'split-vertical'} label={splitOrientation === 'vertical' ? 'Switch to left/right split' : 'Switch to top/bottom split'} title={splitOrientation === 'vertical' ? 'Switch to left/right split' : 'Switch to top/bottom split'} onClick={() => { setDetailsKey(undefined); onToggleSplitOrientation() }} />}
                {onSwapSplit && <IconButton icon="arrow-swap" label="Swap split panes" title="Swap split panes" onClick={() => { setDetailsKey(undefined); onSwapSplit() }} />}
                <IconButton icon="refresh" label="Reconnect Agent Host" title="Reconnect Agent Host (F5)" aria-keyshortcuts="F5" disabled={busy} onClick={() => { setDetailsKey(undefined); void reconnect() }} />
                {!workspace && !hideClose && <IconButton icon="close" label={closeLabel} onClick={() => { setDetailsKey(undefined); onClose() }} />}
              </div>
            : <div className="ahp-chat-secondary-actions">{chatActions}</div>}
    </div>
  </HeaderTag>
  return <ChatLinkTargetContext.Provider value={stableTarget}><ChatLinkActiveContext.Provider value={active}><aside ref={panel} className="chat-panel ahp-panel" data-pane-slot={paneSlot} data-pane-focused={paneSlot && paneSlot !== 'single' ? active || undefined : undefined} aria-label={workspace ? 'Agent Host task creation chat' : paneSlot === 'secondary' ? 'Secondary split Agent Host task chat' : 'Agent Host task chat'} aria-keyshortcuts="F5" onPointerDownCapture={onActivatePane ? () => onActivatePane() : undefined} onFocusCapture={onActivatePane ? () => onActivatePane() : undefined}>
    {headerTarget ? (visible && active && createPortal(header, headerTarget)) : (visible && header)}
    {detailsOpen && <Dialog title="Chat details" className="ahp-chat-details" onClose={() => setDetailsKey(undefined)}>
      <dl>
        <dt>Conversation</dt><dd>{displayTitle}</dd>
        <dt>Harness</dt><dd>{providerName}</dd>
        <dt>{workspace ? 'Workspace' : 'Task'}</dt><dd>{contextLabel}</dd>
        <dt>Machine</dt><dd>{ownerLabel}</dd>
        <dt>Hostname</dt><dd>{machineName}</dd>
        <dt>Owner ID</dt><dd><code>{clientId}</code></dd>
        <dt>Session ID</dt><dd><code>{sessionId}</code></dd>
        <dt>Chat ID</dt><dd><code>{chatId}</code></dd>
        <dt>Protocol</dt><dd>{view?.protocolVersion ? `AHP ${view.protocolVersion}` : 'Not negotiated'}</dd>
      </dl>
      {(headerTarget || minimalHeader || paneSlot === 'primary' || paneSlot === 'secondary') && <div className="dialog-actions" role="group" aria-label="Chat actions">{chatActions}</div>}
    </Dialog>}
    <div className="chat-log" ref={log} role="log" aria-label={`Agent Host conversation for ${contextLabel}`} aria-live="polite" onCopy={(event) => {
      try { copyMarkdownSelection(event) }
      catch { event.preventDefault(); setError('The selected chat links could not be copied. Try a smaller selection or copy a link address.') }
    }} onScroll={(event) => {
      const element = event.currentTarget
      // Reflow scroll events are not a user leaving the bottom of the chat.
      if (element.clientWidth !== logSize.current.width || element.clientHeight !== logSize.current.height) return
      const upward = element.scrollTop < lastScrollTop.current - 2
      lastScrollTop.current = element.scrollTop
      const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 60
      if (atBottom) {
        following.current = true
        setUnseenBelow(false)
      } else if (upward) {
        following.current = false
      }
      if (upward && element.scrollTop < 120) void loadEarlierHistory()
    }}>
      {(view?.history?.hasMore || historyFailure) && <div className="ahp-history-pagination">
        {view?.history?.hasMore && <button type="button" className="text-button" disabled={!watchId || view.state !== 'connected' || view.history.loading} onClick={() => { void loadEarlierHistory() }}>
          <Icon name={view.history.loading ? 'loading' : 'chevron-up'} className={view.history.loading ? 'codicon-modifier-spin' : ''} />
          {view.history.loading ? 'Loading earlier messages...' : 'Load earlier messages'}
        </button>}
        {view?.state === 'offline' && <p className="muted">Only previously loaded history is available offline.</p>}
        {historyFailure && <p className="copilot-error" role="alert">{historyFailure}</p>}
      </div>}
      <ChatTranscript
        view={view}
        optimistic={activeOptimistic}
        providerName={providerName}
        providerIcon={providerIcon}
        currentTarget={stableTarget}
        machineName={machineName}
        ownerDisplay={ownerDisplay}
        aliases={aliases}
        localDevice={localDevice}
        models={models}
        userProfile={userProfile}
        linkedSessions={linkedSessions}
        onSelectLinkedSession={onSelectLinkedSession}
        onSelectGroupSession={onSelectGroupSession}
        canRemoveQueued={canRemoveQueued}
        removingQueued={removingQueued}
        onRemoveQueued={hasRemoveQueued ? handleRemoveQueued : undefined}
        owner={ownerLabel}
        bridge={bridge}
        watchId={watchId}
      />
      {unseenBelow && <div className="ahp-new-activity-bar"><button type="button" className="ahp-new-activity-pill" onClick={scrollToBottomAndFollow}><Icon name="arrow-down" /><span>New activity below</span></button></div>}
    </div>
    <AgentHostComposer
      liveDraftRef={liveDraftRef}
      commands={composerCommands}
      focusScopeKey={`${contextId}:${key}`}
      modelScopeKey={key}
      active={active}
      initialDraft={initialDraft}
      restoredDraft={restoredDraft}
      hasBridge={Boolean(bridge)}
      hasQueueBridge={Boolean(bridge?.queue)}
      hasSessionConfigBridge={Boolean(bridge?.setSessionConfig)}
      providerName={providerName}
      providerIcon={providerIcon}
      machineName={machineName}
      hasActiveTurn={Boolean(activeTurn)}
      shouldQueue={shouldQueue}
      queueSupported={queueSupported}
      canSubmit={canSubmit}
      canStageOnConnect={canStageOnConnect}
      canQueue={canQueue}
      canSteer={Boolean(canSteer)}
      controlBusy={controlBusy}
      actionBusy={busy}
      pending={pending}
      readOnly={viewReadOnly}
      connected={viewConnected}
      hasCatalog={Boolean(currentCatalog || warmModels)}
      models={models}
      modelId={modelId}
      selectedModel={selectedModel}
      modelReady={modelReady}
      config={config}
      configErrors={configErrors}
      sessionConfig={view?.sessionConfig}
      connectionError={connectionError}
      catalogError={catalogError}
      modelStatus={modelStatus}
      preferenceError={preferenceError}
      ownerHasDraft={Boolean(view?.chat?.draft?.text)}
      showReviewSessionLink={Boolean(onSessions && !view && (error || currentCatalog?.error))}
      uncertainTurnId={view?.pendingTurn?.state === 'uncertain' ? view.pendingTurn.id : undefined}
      deliveryReview={deliveryReview}
      onDraftChange={onDraftChange}
      onSubmitMessage={handleSubmitMessage}
      onStageSendOnConnect={handleStageSendOnConnect}
      onSteerMessage={handleSteerMessage}
      onScrollToBottom={scrollToBottomAndFollow}
      onCancel={handleCancel}
      onChooseModel={handleChooseModel}
      onUpdateSessionConfig={handleUpdateSessionConfig}
      onReconnect={handleReconnect}
      onReviewDelivery={handleReviewDelivery}
      onAcknowledgeDelivery={handleAcknowledgeDelivery}
      onSessions={onSessions}
    />
  </aside></ChatLinkActiveContext.Provider></ChatLinkTargetContext.Provider>
})