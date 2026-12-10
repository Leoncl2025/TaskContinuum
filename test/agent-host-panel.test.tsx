import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Activity, Profiler, useState } from 'react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatState, McpAuthRequiredReason, MessageEmbeddedResourceAttachment, MessageResourceAttachment, ResponsePart, ResponsePartKind, ToolCallCancellationReason, ToolCallCompletedState, ToolCallConfirmationReason, ToolCallContributorKind, ToolCallResponsePart, ToolCallStatus, ToolResultContentType, TurnState } from '@microsoft/agent-host-protocol'
import { MessageKind } from '@microsoft/agent-host-protocol'
import type { AgentHostBridge, AgentHostView } from '../src/shared/agentHost'
import { AgentHostPanel } from '../src/renderer/components/AgentHostPanel'
import { formatTurnTimestamps } from '../src/renderer/chat/turnTime'
import { readModelPreference, saveModelPreference } from '../src/renderer/chat/modelPreferences'
import { fixtureTasks as demoTasks } from './task-fixture'
import { modelConfigFixture } from './agent-host-model-fixture'
import { MachineAliasesProvider } from '../src/renderer/MachineAliasesProvider'
import { UserProfileContext } from '../src/renderer/userProfile'
import { gitSyncUiFixture } from './remote-config-ui-fixture'
import { updateBlockers } from '../src/renderer/installSafety'
import * as messageImages from '../src/renderer/chat/messageImages'

afterEach(() => { delete window.agentHost; delete window.desktop; delete window.remoteVSCode })

function fixture() {
  const target = { sessionId: 'ahp-session:/original', chatId: 'ahp-chat:/original/main', owner: { clientId: crypto.randomUUID(), machineName: 'Owner-B' } }
  const listeners = new Set<Parameters<AgentHostBridge['onView']>[0]>()
  const view: AgentHostView = { target, state: 'connected', protocolVersion: '0.9.0', canSend: true, readOnly: false, terminals: {}, chat: { resource: target.chatId, title: 'Same original Host chat', modifiedAt: '', status: 1, turns: [] } }
  let watchId = ''
  const bridge: AgentHostBridge = {
    list: vi.fn(async () => ({ sessions: [], warnings: [] })),
    localCreationHosts: vi.fn(async () => []), localCreations: vi.fn(async () => []),
    createLocal: vi.fn(async () => { throw new Error('No local creation in this fixture.') }),
    localCreationStatus: vi.fn(async () => { throw new Error('No local creation in this fixture.') }),
    creationWorkers: vi.fn(async () => []), creations: vi.fn(async () => []),
    create: vi.fn(async () => { throw new Error('The chat panel must not create a session.') }),
    creationStatus: vi.fn(async () => { throw new Error('No creation operation in the chat panel.') }),
    bindCreation: vi.fn(async () => { throw new Error('No creation operation in the chat panel.') }),
    abandonCreation: vi.fn(async () => { throw new Error('No creation operation in the chat panel.') }),
    models: vi.fn(async () => [{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli' }]),
    watch: vi.fn(async () => { watchId = crypto.randomUUID(); for (const listener of listeners) listener({ id: watchId, view: structuredClone(view) }); return watchId }),
    unwatch: vi.fn(async () => {}), loadHistory: vi.fn(async () => {}), terminal: vi.fn(async () => {}), releaseTerminal: vi.fn(async () => {}),
    onHistoryTransfer: vi.fn(() => () => {}),
    send: vi.fn(async () => {}),
    queue: vi.fn(async () => {}),
    removeQueued: vi.fn(async () => {}),
    resolveDelivery: vi.fn(async () => 'not-found' as const),
    cancel: vi.fn(async () => {}),
    onView: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
  }
  window.agentHost = bridge
  return { target, bridge, view, emit: () => { for (const listener of listeners) listener({ id: watchId, view: structuredClone(view) }) } }
}

async function browseHistory(log: HTMLElement) {
  let scrollHeight = 2000
  Object.defineProperties(log, {
    clientWidth: { configurable: true, value: 600 },
    clientHeight: { configurable: true, value: 500 },
    scrollHeight: { configurable: true, get: () => scrollHeight },
  })
  await act(async () => {
    fireEvent(window, new Event('resize'))
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  })
  log.scrollTop = 400
  fireEvent.scroll(log)
  return (height: number) => { scrollHeight = height }
}

describe('chat following on explicit send', () => {
  it.each(['Enter', 'send button'])('jumps to the bottom on %s before delivery completes and respects later history browsing', async (method) => {
    const setup = fixture()
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Agent Host model' }), await screen.findByRole('option', { name: 'GPT-6' }))
    const log = screen.getByRole('log')
    const grow = await browseHistory(log)
    act(() => setup.emit())
    expect(log.scrollTop).toBe(400)
    const input = screen.getByRole('textbox', { name: 'Message Agent Host' })
    fireEvent.change(input, { target: { value: 'Show the latest output' } })
    let complete!: () => void
    vi.mocked(setup.bridge.send).mockImplementation(() => {
      expect(log.scrollTop).toBe(2000)
      return new Promise<void>((resolve) => { complete = resolve })
    })
    if (method === 'Enter') fireEvent.keyDown(input, { key: 'Enter' })
    else fireEvent.click(screen.getByRole('button', { name: 'Send to Agent Host' }))
    expect(log.scrollTop).toBe(2000)
    expect(setup.bridge.send).toHaveBeenCalledOnce()
    expect(input).toHaveValue('')
    expect(within(log).getByText('Show the latest output')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    grow(2600)
    act(() => setup.emit())
    expect(log.scrollTop).toBe(2600)
    log.scrollTop = 300
    fireEvent.scroll(log)
    grow(3200)
    act(() => setup.emit())
    expect(log.scrollTop).toBe(300)
    await act(async () => { complete() })
    grow(4000)
    act(() => setup.emit())
    expect(log.scrollTop).toBe(300)
    expect(input).toHaveValue('')
    expect(setup.bridge.send).toHaveBeenCalledOnce()
    expect(setup.bridge.watch).toHaveBeenCalledOnce()
  })

  it.each([
    { name: 'Shift+Enter', draft: 'Keep my draft', selectModel: true, readOnly: false, event: { key: 'Enter', shiftKey: true } },
    { name: 'IME composition', draft: 'Keep my draft', selectModel: true, readOnly: false, event: { key: 'Enter', isComposing: true } },
    { name: 'an unselected model', draft: 'Keep my draft', selectModel: false, readOnly: false, event: { key: 'Enter' } },
    { name: 'a read-only chat', draft: 'Keep my draft', selectModel: true, readOnly: true, event: { key: 'Enter' } },
  ])('keeps the history position for $name', async ({ draft, selectModel, readOnly, event }) => {
    const setup = fixture()
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const option = await screen.findByRole('option', { name: 'GPT-6' })
    if (selectModel) await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), option)
    const log = screen.getByRole('log')
    const grow = await browseHistory(log)
    const input = screen.getByRole('textbox', { name: 'Message Agent Host' })
    fireEvent.change(input, { target: { value: draft } })
    if (readOnly) act(() => { setup.view.readOnly = true; setup.emit() })
    fireEvent.keyDown(input, event)
    expect(log.scrollTop).toBe(400)
    expect(setup.bridge.send).not.toHaveBeenCalled()
    grow(2600)
    act(() => setup.emit())
    expect(log.scrollTop).toBe(400)
    expect(input).toHaveValue(draft)
  })
})

it('retains unsent input in a hidden Activity pane without blocking updates or sending/clearing it', async () => {
  const setup = fixture()
  const panel = <AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />
  const rendered = render(<Activity mode="visible">{panel}</Activity>)
  await screen.findByRole('status', { name: 'Connected' })
  fireEvent.change(screen.getByRole('textbox', { name: 'Message Agent Host' }), { target: { value: 'Keep this unsent draft' } })
  expect(updateBlockers(document)).toEqual([])
  rendered.rerender(<Activity mode="hidden">{panel}</Activity>)
  expect(updateBlockers(document)).toEqual([])
  expect(setup.bridge.send).not.toHaveBeenCalled()
  rendered.rerender(<Activity mode="visible">{panel}</Activity>)
  expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep this unsent draft')
  fireEvent.change(screen.getByRole('textbox', { name: 'Message Agent Host' }), { target: { value: '' } })
  expect(updateBlockers(document)).toEqual([])
})

it('keeps following after resize-induced scrolling, but preserves deliberate history browsing and cancels pending resize work', async () => {
  const setup = fixture()
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id) })
  const flush = () => act(() => {
    const pending = [...frames.values()]
    frames.clear()
    for (const callback of pending) callback(0)
  })
  const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
  await screen.findByRole('status', { name: 'Connected' })
  const log = screen.getByRole('log')
  let width = 600, height = 500, scrollHeight = 2000
  Object.defineProperties(log, {
    clientWidth: { configurable: true, get: () => width },
    clientHeight: { configurable: true, get: () => height },
    scrollHeight: { configurable: true, get: () => scrollHeight },
  })
  flush()
  log.scrollTop = scrollHeight - height
  fireEvent.scroll(log)
  width = 800
  height = 650
  scrollHeight = 3000
  fireEvent.scroll(log)
  const requested = requestFrame.mock.calls.length
  fireEvent(window, new Event('resize'))
  fireEvent(window, new Event('resize'))
  expect(requestFrame).toHaveBeenCalledTimes(requested + 1)
  flush()
  expect(log.scrollTop).toBe(scrollHeight)
  log.scrollTop = 400
  fireEvent.scroll(log)
  width = 500
  height = 400
  scrollHeight = 4000
  fireEvent(window, new Event('resize'))
  fireEvent.scroll(log)
  flush()
  expect(log.scrollTop).toBe(400)
  act(() => setup.emit())
  expect(log.scrollTop).toBe(400)
  log.scrollTop = scrollHeight - height
  fireEvent.scroll(log)
  scrollHeight = 4200
  act(() => setup.emit())
  expect(log.scrollTop).toBe(scrollHeight)
  fireEvent(window, new Event('resize'))
  const pendingFrame = nextFrame
  rendered.unmount()
  expect(cancelFrame).toHaveBeenCalledWith(pendingFrame)
  expect(frames.size).toBe(0)
  const calls = requestFrame.mock.calls.length
  fireEvent(window, new Event('resize'))
  expect(requestFrame).toHaveBeenCalledTimes(calls)
  expect(setup.bridge.watch).toHaveBeenCalledOnce()
  expect(setup.bridge.send).not.toHaveBeenCalled()
})

it('does not reprocess the loaded transcript for draft edits or viewport-only parent renders', async () => {
  const setup = fixture()
  historicalOutput(setup.view, 'ahp-terminal:/completed-output')
  const images = vi.spyOn(messageImages, 'messageImages')
  const props = { task: demoTasks[1], target: setup.target, onDetach: vi.fn(), onClose: vi.fn() }
  const rendered = render(<div style={{ width: 800 }}><AgentHostPanel {...props} /></div>)
  await screen.findByRole('status', { name: 'Connected' })
  expect(images).toHaveBeenCalled()
  images.mockClear()
  const draft = screen.getByRole('textbox', { name: 'Message Agent Host' })
  fireEvent.change(draft, { target: { value: 'Keep my draft and caret' } })
  for (const width of [780, 760, 740, 1000, 1200]) {
    rendered.rerender(<div style={{ width }}><AgentHostPanel {...props} /></div>)
  }
  expect(images).not.toHaveBeenCalled()
  expect(draft).toHaveValue('Keep my draft and caret')
  setup.view.chat!.turns[0].message.text = 'Updated original history'
  act(() => setup.emit())
  expect(screen.getByText('Updated original history')).toBeInTheDocument()
  expect(images).toHaveBeenCalledOnce()
  expect(setup.bridge.watch).toHaveBeenCalledOnce()
  expect(setup.bridge.send).not.toHaveBeenCalled()
  expect(setup.bridge.create).not.toHaveBeenCalled()
})

function historicalOutput(view: AgentHostView, resource: string, duplicate = false): void {
  const content = { type: 'terminal', resource, title: 'Historical output', result: { preview: 'Preview before loading' } }
  view.chat!.turns = [{
    id: 'previous-turn', state: 'complete', message: { text: 'Prior request', origin: { kind: 'user' } },
    responseParts: [{ kind: 'toolCall', toolCall: { toolCallId: 'previous-tool', toolName: 'terminal', displayName: 'Previous command',
      status: 'completed', content: duplicate ? [content, content] : [content] } }], usage: undefined,
  }] as ChatState['turns']
}

function completedTool(id: string, name = 'Read'): { kind: ResponsePartKind.ToolCall; toolCall: ToolCallCompletedState } {
  return { kind: 'toolCall' as ResponsePartKind.ToolCall, toolCall: {
    toolCallId: id, toolName: name, displayName: name, status: 'completed' as ToolCallStatus.Completed,
    confirmed: 'not-needed' as ToolCallConfirmationReason.NotNeeded, invocationMessage: `Inspect ${id}`,
    success: true, pastTenseMessage: `Inspected ${id}`, content: [{ type: 'text' as ToolResultContentType.Text, text: `Output for ${id}` }],
  } }
}

function runningTool(id: string): ToolCallResponsePart {
  return { kind: 'toolCall' as ResponsePartKind.ToolCall, toolCall: {
    toolCallId: id, toolName: 'shell', displayName: 'Run checks', status: 'running' as ToolCallStatus.Running,
    confirmed: 'not-needed' as ToolCallConfirmationReason.NotNeeded, invocationMessage: 'Run targeted tests',
  } }
}

function responseHistory(view: AgentHostView, parts: ResponsePart[]): void {
  view.chat!.turns = [{
    id: 'activity-turn', state: 'complete' as TurnState.Complete, message: { text: 'Review the workspace', origin: { kind: MessageKind.User } },
    responseParts: parts, usage: undefined,
  }]
}

describe('Compact chat activity', () => {
  it('collapses a long tool burst to one row while keeping reasoning and the answer readable', async () => {
    const setup = fixture()
    const tools = Array.from({ length: 40 }, (_, index) => completedTool(`read-${index}`))
    responseHistory(setup.view, [
      { kind: 'reasoning' as ResponsePartKind.Reasoning, id: 'reasoning', content: 'Inspection reasoning' },
      { kind: 'markdown' as ResponsePartKind.Markdown, id: 'intro', content: 'I will inspect the relevant files.' },
      ...tools,
      { kind: 'markdown' as ResponsePartKind.Markdown, id: 'answer', content: '## Result\n\nThe answer stays in the conversation.' },
    ])
    const user = userEvent.setup()
    const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const summary = await screen.findByLabelText('40 tool calls, completed')
    const group = summary.closest('details')!
    expect(group).not.toHaveAttribute('open')
    expect(summary).toHaveTextContent('Read (40)')
    expect(screen.getByText('I will inspect the relevant files.')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Result' })).toBeVisible()
    expect(screen.getByText('Inspection reasoning')).not.toBeVisible()
    expect(rendered.container.querySelectorAll('.ahp-tool-entry')).toHaveLength(0)
    expect(setup.bridge.terminal).not.toHaveBeenCalled()
    await user.click(summary)
    expect(group).toHaveAttribute('open')
    expect(rendered.container.querySelectorAll('.ahp-tool-entry')).toHaveLength(40)
    expect(screen.queryByText('Output for read-0')).not.toBeInTheDocument()
    await user.click(within(group).getAllByText('Read', { exact: true })[0])
    expect(screen.getByText('Output for read-0')).toBeVisible()
    await user.click(summary)
    expect(rendered.container.querySelectorAll('.ahp-tool-entry')).toHaveLength(0)
    expect(screen.getByText('The answer stays in the conversation.')).toBeVisible()
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('does not group across text, reasoning, system notifications or input requests', async () => {
    const setup = fixture()
    responseHistory(setup.view, [
      completedTool('first'), completedTool('second'),
      { kind: 'markdown' as ResponsePartKind.Markdown, id: 'update', content: 'Found the relevant implementation.' },
      completedTool('third', 'Search'), completedTool('fourth', 'Search'),
      { kind: 'systemNotification' as ResponsePartKind.SystemNotification, content: 'Owner notification' },
      { kind: 'inputRequest' as ResponsePartKind.InputRequest, request: { id: 'question', message: 'Choose the deployment target.' } },
      { kind: 'reasoning' as ResponsePartKind.Reasoning, id: 'next-reasoning', content: 'Further reasoning' },
      { kind: 'error' as ResponsePartKind.Error, error: { errorType: 'test-error', message: 'The turn could not continue.' } },
      { kind: 'markdown' as ResponsePartKind.Markdown, id: 'answer', content: 'Final recommendation.' },
    ])
    const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByText('Final recommendation.')
    const body = rendered.container.querySelector('.message-assistant')!
    expect([...body.children].map((element) => element.textContent)).toEqual([
      'CopilotOwner-B', '2 tool callsRead (2)', 'Found the relevant implementation.',
      '2 tool callsSearch (2)', 'Owner notification',
      'Input required on Owner-BChoose the deployment target.', 'ReasoningFurther reasoning',
      'The turn could not continue.', 'Final recommendation.',
    ])
    expect(screen.getByText('Choose the deployment target.')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('The turn could not continue.')
  })

  const attentionTools: [string, ToolCallResponsePart['toolCall'], string][] = [
    ['failure', { ...completedTool('attention', 'Run checks').toolCall, success: false, error: { message: 'Tests failed.' } }, 'Tests failed.'],
    ['failure without details', { ...completedTool('attention', 'Run checks').toolCall, success: false }, 'The tool reported a failure. Review its output for details.'],
    ['error despite success flag', { ...completedTool('attention', 'Run checks').toolCall, error: { message: 'Owner reported an error.' } }, 'Owner reported an error.'],
    ['approval', { toolCallId: 'attention', toolName: 'shell', displayName: 'Run checks', status: 'pending-confirmation' as ToolCallStatus.PendingConfirmation, invocationMessage: 'Run the checks' }, 'Awaiting confirmation on Owner-B'],
    ['result approval', { ...completedTool('attention', 'Run checks').toolCall, status: 'pending-result-confirmation' as ToolCallStatus.PendingResultConfirmation }, 'Awaiting confirmation on Owner-B'],
    ['authentication', {
      toolCallId: 'attention', toolName: 'shell', displayName: 'Run checks', status: 'auth-required' as ToolCallStatus.AuthRequired,
      confirmed: 'not-needed' as ToolCallConfirmationReason.NotNeeded, invocationMessage: 'Run the checks',
      contributor: { kind: 'mcp' as ToolCallContributorKind.MCP, customizationId: 'test-service' },
      auth: { reason: 'insufficient-scope' as McpAuthRequiredReason.InsufficientScope, resource: { resource: 'https://example.invalid', authorization_servers: ['https://example.invalid'] } },
    }, 'Authentication required on Owner-B'],
    ['cancellation', { toolCallId: 'attention', toolName: 'shell', displayName: 'Run checks', status: 'cancelled' as ToolCallStatus.Cancelled, invocationMessage: 'Run the checks', reason: 'denied' as ToolCallCancellationReason.Denied, reasonMessage: 'The owner declined this command.' }, 'The owner declined this command.'],
  ]
  it.each(attentionTools)('keeps %s outside collapsed groups, with its notice visible even when details close', async (_name, toolCall, notice) => {
    const setup = fixture()
    responseHistory(setup.view, [
      completedTool('first'), completedTool('second'),
      { kind: 'toolCall' as ResponsePartKind.ToolCall, toolCall },
      completedTool('third'), completedTool('fourth'),
    ])
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const title = await screen.findByText('Run checks', { exact: true })
    expect(screen.getAllByLabelText('2 tool calls, completed')).toHaveLength(2)
    expect(title.closest('.ahp-activity')).toBeNull()
    expect(screen.getByText(notice)).toBeVisible()
    await user.click(title)
    expect(screen.getByText(notice)).toBeVisible()
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('updates live group summaries without overriding the user expansion choice', async () => {
    const setup = fixture()
    setup.view.chat!.activeTurn = {
      id: 'live', startedAt: '', message: { text: 'Review', origin: { kind: MessageKind.User } },
      responseParts: [completedTool('first'), runningTool('running')], usage: undefined,
    }
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const summary = await screen.findByLabelText('2 tool calls, 1 running')
    expect(summary).toHaveTextContent('Running: Run targeted tests')
    expect(summary.closest('details')).not.toHaveAttribute('open')
    await user.click(summary)
    await user.click(screen.getByText('Read', { exact: true }))
    expect(screen.getByText('Output for first')).toBeVisible()
    act(() => {
      setup.view.chat!.activeTurn!.responseParts.push(completedTool('third', 'Search'))
      setup.emit()
    })
    expect(screen.getByLabelText('3 tool calls, 1 running').closest('details')).toHaveAttribute('open')
    expect(screen.getByText('Output for first')).toBeVisible()
    await user.click(summary)
    act(() => {
      setup.view.chat!.activeTurn!.responseParts[1] = completedTool('running', 'Run checks')
      setup.emit()
    })
    expect(screen.getByLabelText('3 tool calls, completed').closest('details')).not.toHaveAttribute('open')
    expect(screen.queryByText('Output for first')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop Agent Host response' })).toBeEnabled()
  })

  it('surfaces a running tool failure immediately even if its group is collapsed', async () => {
    const setup = fixture()
    responseHistory(setup.view, [completedTool('first'), runningTool('second')])
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByLabelText('2 tool calls, 1 running')
    const failed = completedTool('second', 'Run checks')
    failed.toolCall.success = false
    failed.toolCall.error = { message: 'Permission was revoked.' }
    act(() => {
      setup.view.chat!.turns[0].responseParts[1] = failed
      setup.emit()
    })
    expect(screen.getByRole('alert')).toHaveTextContent('Permission was revoked.')
    expect(screen.getByText('Run checks', { exact: true }).closest('details')).toHaveAttribute('open')
    expect(screen.queryByLabelText('2 tool calls, 1 running')).not.toBeInTheDocument()
  })

  it('loads grouped terminal output only after both disclosures open and releases it when the group closes', async () => {
    const setup = fixture()
    const command = completedTool('command', 'Run checks')
    const resource = 'ahp-terminal:/grouped-command'
    command.toolCall.content = [{ type: 'terminal' as ToolResultContentType.Terminal, resource, title: 'Grouped output', result: { preview: 'Command preview' } }]
    responseHistory(setup.view, [completedTool('first'), command])
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const summary = await screen.findByLabelText('2 tool calls, completed')
    expect(setup.bridge.terminal).not.toHaveBeenCalled()
    await user.click(summary)
    expect(setup.bridge.terminal).not.toHaveBeenCalled()
    await user.click(screen.getByText('Run checks', { exact: true }))
    await waitFor(() => expect(setup.bridge.terminal).toHaveBeenCalledOnce())
    expect(screen.getByLabelText('Grouped output on Owner-B')).toHaveTextContent('Command preview')
    await user.click(summary)
    await waitFor(() => expect(setup.bridge.releaseTerminal).toHaveBeenCalledExactlyOnceWith(expect.any(String), resource, vi.mocked(setup.bridge.terminal).mock.calls[0][2]))
    act(() => setup.emit())
    expect(setup.bridge.terminal).toHaveBeenCalledOnce()
    await user.click(summary)
    expect(setup.bridge.terminal).toHaveBeenCalledOnce()
    expect(screen.queryByLabelText('Grouped output on Owner-B')).not.toBeInTheDocument()
  })

  it('streams interleaved reasoning and tool steps inside one fixed rolling window with auto-scroll and Expand all', async () => {
    const setup = fixture()
    setup.view.chat!.activeTurn = {
      id: 'live-thinking',
      startedAt: '',
      message: { text: 'Investigate cross-session sync', origin: { kind: MessageKind.User } },
      responseParts: [
        { kind: 'reasoning' as ResponsePartKind.Reasoning, id: 'r1', content: 'First detailed paragraph.\nInspecting session collaboration service.' },
        completedTool('t1', 'Read'),
        completedTool('t2', 'Edit File'),
        { kind: 'reasoning' as ResponsePartKind.Reasoning, id: 'r2', content: 'Checking owner readiness edge cases.' },
      ],
      usage: undefined,
    }
    const user = userEvent.setup()
    const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)

    const card = await screen.findByRole('region', { name: 'Agent thinking process' })
    expect(rendered.container.querySelectorAll('.ahp-thinking-card')).toHaveLength(1)
    expect(card).toHaveAttribute('data-mode', 'rolling')
    expect(within(card).getByRole('button', { name: 'Thinking · 2 tool calls, in progress' })).toHaveAttribute('aria-expanded', 'true')

    const viewport = card.querySelector('.ahp-thinking-viewport') as HTMLDivElement
    expect(viewport).toHaveAttribute('data-rolling', 'true')
    // Earlier thought is compacted to a single preview line while latest thought renders in full.
    expect(within(card).queryByText('First detailed paragraph.')).not.toBeInTheDocument()
    expect(within(card).getByText('Inspecting session collaboration service.')).toBeInTheDocument()
    expect(within(card).getAllByText('Checking owner readiness edge cases.').length).toBeGreaterThanOrEqual(1)

    // Mock scrollable dimensions to verify auto-scroll to latest status and manual scroll pause/resume.
    let scrollHeight = 420
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, get: () => 150 })

    act(() => {
      setup.view.chat!.activeTurn!.responseParts.push(
        runningTool('t3'),
        { kind: 'reasoning' as ResponsePartKind.Reasoning, id: 'r3', content: 'Verifying updated client timeout.' },
      )
      setup.emit()
    })
    expect(viewport.scrollTop).toBe(420)

    // User scrolls up manually: auto-scroll pauses and surfaces the Latest button.
    viewport.scrollTop = 60
    fireEvent.scroll(viewport)
    expect(within(card).getByRole('button', { name: 'Scroll to latest thinking status' })).toBeInTheDocument()

    scrollHeight = 560
    act(() => {
      const latest = setup.view.chat!.activeTurn!.responseParts.at(-1) as { kind: 'reasoning'; content: string }
      latest.content += '\nAdding final verification check.'
      setup.emit()
    })
    expect(viewport.scrollTop).toBe(60)

    await user.click(within(card).getByRole('button', { name: 'Scroll to latest thinking status' }))
    expect(viewport.scrollTop).toBe(560)
    expect(within(card).queryByRole('button', { name: 'Scroll to latest thinking status' })).not.toBeInTheDocument()

    // Expand all shows full unclipped reasoning across all steps.
    await user.click(within(card).getByRole('button', { name: 'Expand full thinking process' }))
    expect(card).toHaveAttribute('data-mode', 'expanded')
    expect(viewport).not.toHaveAttribute('data-rolling')
    expect(within(card).getByText(/First detailed paragraph\./)).toBeVisible()

    // Return to rolling view, then finish the turn: auto mode collapses completed thinking into one compact bar.
    await user.click(within(card).getByRole('button', { name: 'Restore rolling thinking window' }))
    expect(card).toHaveAttribute('data-mode', 'rolling')

    act(() => {
      responseHistory(setup.view, [
        { kind: 'reasoning' as ResponsePartKind.Reasoning, id: 'r1', content: 'First detailed paragraph.\nInspecting session collaboration service.' },
        completedTool('t1', 'Read'),
        completedTool('t2', 'Edit File'),
        { kind: 'reasoning' as ResponsePartKind.Reasoning, id: 'r2', content: 'Checking owner readiness edge cases.' },
        { kind: 'markdown' as ResponsePartKind.Markdown, id: 'final', content: 'All checks passed.' },
      ])
      setup.view.chat!.activeTurn = undefined
      setup.emit()
    })

    const completedCard = screen.getByRole('region', { name: 'Agent thinking process' })
    expect(completedCard).toHaveAttribute('data-mode', 'collapsed')
    expect(within(completedCard).queryByText('Checking owner readiness edge cases.')).not.toBeInTheDocument()
    await user.click(within(completedCard).getByRole('button', { name: 'Expand full thinking process' }))
    expect(completedCard).toHaveAttribute('data-mode', 'expanded')
    expect(within(completedCard).getByText(/First detailed paragraph\./)).toBeVisible()
  })

  it('queues messages for the next turn while responding and cancels queued messages without losing current drafts', async () => {
    const setup = fixture()
    setup.view.chat!.activeTurn = {
      id: 'active-1',
      startedAt: '',
      message: { text: 'Run full benchmark', origin: { kind: MessageKind.User } },
      responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'm1', content: 'Benchmark in progress...' }],
      usage: undefined,
    }
    setup.view.canSend = false
    vi.mocked(setup.bridge.queue!).mockImplementation(async (_target, id, text, _images, model) => {
      setup.view.chat!.queuedMessages = [
        ...(setup.view.chat!.queuedMessages ?? []),
        { id, message: { text, origin: { kind: MessageKind.User }, ...(model ? { model } : {}) } },
      ]
      setup.emit()
    })
    vi.mocked(setup.bridge.removeQueued!).mockImplementation(async (_target, id) => {
      const remaining = (setup.view.chat!.queuedMessages ?? []).filter((item) => item.id !== id)
      setup.view.chat!.queuedMessages = remaining.length ? remaining : undefined
      setup.emit()
    })

    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)

    // Model selector remains interactive while responding, and both Stop and Queue buttons are available.
    const modelPicker = await screen.findByRole('combobox', { name: 'Agent Host model' })
    expect(modelPicker).toBeEnabled()
    await user.selectOptions(modelPicker, await screen.findByRole('option', { name: 'GPT-6' }))
    expect(screen.getByRole('button', { name: 'Stop Agent Host response' })).toBeEnabled()

    const input = screen.getByRole('textbox', { name: 'Message Agent Host' })
    expect(input).toHaveAttribute('placeholder', 'Queue message for next turn…')
    const queueBtn = screen.getByRole('button', { name: 'Queue for next turn' })
    expect(queueBtn).toBeDisabled()

    // Queue first message via button click
    await user.type(input, 'Compare P95 latency after warmup')
    expect(queueBtn).toBeEnabled()
    await user.click(queueBtn)
    expect(setup.bridge.queue).toHaveBeenCalledTimes(1)
    expect(setup.bridge.send).not.toHaveBeenCalled()
    expect(input).toHaveValue('')

    // Queue second message via Enter key while still responding
    await user.type(input, 'Export summary table{Enter}')
    expect(setup.bridge.queue).toHaveBeenCalledTimes(2)
    expect(input).toHaveValue('')

    const pendingRegion = screen.getByRole('region', { name: 'Pending session messages' })
    expect(within(pendingRegion).getAllByText('Queued for next turn')).toHaveLength(2)
    expect(within(pendingRegion).getByText('Compare P95 latency after warmup')).toBeInTheDocument()
    expect(within(pendingRegion).getByText('Export summary table')).toBeInTheDocument()

    // Type an unsent third draft, then cancel the first queued message without disturbing the draft or second queued item.
    await user.type(input, 'Keep this unsent draft')
    const firstQueuedId = vi.mocked(setup.bridge.queue!).mock.calls[0][1]
    await user.click(within(pendingRegion).getByRole('button', { name: 'Cancel queued message: Compare P95 latency after warmup' }))
    expect(setup.bridge.removeQueued).toHaveBeenCalledExactlyOnceWith(setup.target, firstQueuedId)
    expect(within(pendingRegion).queryByText('Compare P95 latency after warmup')).not.toBeInTheDocument()
    expect(within(pendingRegion).getByText('Export summary table')).toBeInTheDocument()
    expect(input).toHaveValue('Keep this unsent draft')

    act(() => {
      setup.view.chat!.activeTurn = undefined
      setup.emit()
    })
    expect(updateBlockers(document)).toEqual([])

    const secondQueuedId = vi.mocked(setup.bridge.queue!).mock.calls[1][1]
    await user.click(within(pendingRegion).getByRole('button', { name: 'Cancel queued message: Export summary table' }))
    expect(setup.bridge.removeQueued).toHaveBeenLastCalledWith(setup.target, secondQueuedId)
    expect(screen.queryByRole('region', { name: 'Pending session messages' })).not.toBeInTheDocument()

    // Once idle with zero queued messages, button switches back to immediate Send to Agent Host.
    act(() => {
      setup.view.canSend = true
      setup.emit()
    })
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeEnabled()
  })

  it('settles failed removeQueued requests while inside a hidden React Activity without sticking on Cancelling...', async () => {
    const setup = fixture()
    const user = userEvent.setup()
    setup.view.canSend = false
    setup.view.chat!.activeTurn = {
      id: 'turn-active-hidden',
      startedAt: '2026-04-20T09:00:00.000Z',
      message: { text: 'Running build', origin: { kind: MessageKind.User } },
      responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'ans-hidden', content: 'Building...' }],
      usage: undefined,
    }
    setup.view.chat!.queuedMessages = [
      { id: 'queued-hidden-1', message: { text: 'Deploy staging', origin: { kind: MessageKind.User } } },
    ]

    let rejectRemove!: (reason?: unknown) => void
    setup.bridge.removeQueued = vi.fn(() => new Promise<void>((_, reject) => {
      rejectRemove = reject
    }))

    function TabHarness({ mode }: { mode: 'visible' | 'hidden' }) {
      return (
        <Activity mode={mode}>
          <AgentHostPanel task={demoTasks[1]} target={setup.target} visible={mode === 'visible'} active={mode === 'visible'} onDetach={vi.fn()} onClose={vi.fn()} />
        </Activity>
      )
    }

    const rendered = render(<TabHarness mode="visible" />)
    const cancelBtn = await screen.findByRole('button', { name: 'Cancel queued message: Deploy staging' })
    await user.click(cancelBtn)
    expect(cancelBtn).toBeDisabled()
    expect(cancelBtn).toHaveTextContent('Cancelling...')

    // Hide the tab via React <Activity mode="hidden"> (pausing effects so mounted.current becomes false), then reject in-flight cancel.
    rendered.rerender(<TabHarness mode="hidden" />)
    await act(async () => {
      rejectRemove(new Error('Network timeout while cancelling queued item.'))
    })

    // Return to the tab: button must NOT be stuck on Cancelling..., and error alert must be displayed!
    rendered.rerender(<TabHarness mode="visible" />)
    const restoredBtn = await screen.findByRole('button', { name: 'Cancel queued message: Deploy staging' })
    expect(restoredBtn).toBeEnabled()
    expect(restoredBtn).toHaveTextContent('Cancel')
    expect(screen.getByRole('alert')).toHaveTextContent('Network timeout while cancelling queued item.')

    // Once active turn & queue clear, no stale removingQueued flag blocks app updates.
    act(() => {
      setup.view.chat!.activeTurn = undefined
      setup.view.chat!.queuedMessages = undefined
      setup.view.canSend = true
      setup.emit()
    })
    expect(updateBlockers(document)).toEqual([])
  })

  it('preserves user-expanded single Reasoning step and focus when Markdown begins streaming on the same turn', async () => {
    const setup = fixture()
    const user = userEvent.setup()
    setup.view.canSend = false
    setup.view.chat!.activeTurn = {
      id: 'turn-single-reasoning',
      startedAt: '2026-04-20T09:05:00.000Z',
      message: { text: 'Explain root cause', origin: { kind: MessageKind.User } },
      responseParts: [
        { kind: 'reasoning' as ResponsePartKind.Reasoning, id: 'r-only', content: 'Tracing socket lifecycle and promotion map...' },
      ],
      usage: undefined,
    }

    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const expandBtn = await screen.findByRole('button', { name: 'Expand full thinking process' })
    await user.click(expandBtn)

    const toggleBtn = screen.getByRole('button', { name: 'Restore rolling thinking window' })
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true')
    expect(document.activeElement).toBe(toggleBtn)
    expect(document.querySelector('.ahp-thinking-body')).toHaveTextContent('Tracing socket lifecycle and promotion map...')

    // Stream Markdown response after the single reasoning step on the same active turn:
    act(() => {
      setup.view.chat!.activeTurn!.responseParts.push({
        kind: 'markdown' as ResponsePartKind.Markdown,
        id: 'm-answer',
        content: 'Here is the root cause analysis.',
      })
      setup.emit()
    })

    // User's expanded state AND button focus must remain intact (not swapped to a closed <details>).
    expect(screen.getByText('Here is the root cause analysis.')).toBeInTheDocument()
    const stillToggleBtn = screen.getByRole('button', { name: 'Collapse thinking process' })
    expect(stillToggleBtn).toHaveAttribute('aria-pressed', 'true')
    expect(document.activeElement).toBe(stillToggleBtn)
    expect(document.querySelector('.ahp-thinking-body')).toHaveTextContent('Tracing socket lifecycle and promotion map...')
  })

  it('keeps expanded Reasoning open and focused when a leading routine tool transitions to pending-confirmation', async () => {
    const setup = fixture()
    const user = userEvent.setup()
    setup.view.canSend = false
    setup.view.chat!.activeTurn = {
      id: 'turn-tool-split-reasoning',
      startedAt: '2026-04-20T09:06:00.000Z',
      message: { text: 'Deploy preview', origin: { kind: MessageKind.User } },
      responseParts: [
        {
          kind: 'toolCall' as ResponsePartKind.ToolCall,
          toolCall: {
            toolCallId: 'lead-tool-1',
            toolName: 'runCommand',
            displayName: 'Run command',
            status: 'running' as ToolCallStatus.Running,
            confirmed: 'not-needed' as ToolCallConfirmationReason.NotNeeded,
            invocationMessage: 'Checking workspace',
          },
        },
        {
          kind: 'reasoning' as ResponsePartKind.Reasoning,
          id: 'r-after-tool',
          content: 'Evaluating approval requirements before mutating state...',
        },
      ],
      usage: undefined,
    }

    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const expandBtn = await screen.findByRole('button', { name: 'Expand full thinking process' })
    await user.click(expandBtn)

    const toggleBtn = screen.getByRole('button', { name: 'Restore rolling thinking window' })
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'true')
    expect(document.activeElement).toBe(toggleBtn)

    // Transition the leading tool to pending-confirmation so routineTool(toolCall) becomes false and splits out of the group!
    act(() => {
      const firstPart = setup.view.chat!.activeTurn!.responseParts[0]
      if (firstPart.kind === 'toolCall') {
        firstPart.toolCall = {
          toolCallId: 'lead-tool-1',
          toolName: 'runCommand',
          displayName: 'Run command',
          status: 'pending-confirmation' as ToolCallStatus.PendingConfirmation,
          invocationMessage: 'Checking workspace',
        }
      }
      setup.emit()
    })

    // Reasoning card must NOT unmount/remount as collapsed and must retain button focus!
    const afterSplitToggleBtn = screen.getByRole('button', { name: 'Restore rolling thinking window' })
    expect(afterSplitToggleBtn).toHaveAttribute('aria-pressed', 'true')
    expect(document.activeElement).toBe(afterSplitToggleBtn)
    expect(document.querySelector('.ahp-thinking-body')).toHaveTextContent('Evaluating approval requirements before mutating state...')
  })

  it('preserves focused inner Copy code button across middle-tool splits and header focus across reverse merges', async () => {
    const setup = fixture()
    const user = userEvent.setup()
    setup.view.canSend = false
    setup.view.chat!.activeTurn = {
      id: 'turn-mid-tool-split-merge',
      startedAt: '2026-04-20T09:07:00.000Z',
      message: { text: 'Audit patches', origin: { kind: MessageKind.User } },
      responseParts: [
        {
          kind: 'reasoning' as ResponsePartKind.Reasoning,
          id: 'r-first',
          content: 'Step 1 reasoning.',
        },
        {
          kind: 'toolCall' as ResponsePartKind.ToolCall,
          toolCall: {
            toolCallId: 'mid-tool-1',
            toolName: 'runCommand',
            displayName: 'Run command',
            status: 'running' as ToolCallStatus.Running,
            confirmed: 'not-needed' as ToolCallConfirmationReason.NotNeeded,
            invocationMessage: 'Running check',
          },
        },
        {
          kind: 'reasoning' as ResponsePartKind.Reasoning,
          id: 'r-second',
          content: 'Step 2 snippet:\n\n```ts\nconst safe = true\n```',
        },
      ],
      usage: undefined,
    }

    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await user.click(await screen.findByRole('button', { name: 'Expand full thinking process' }))

    const copyBtnBefore = screen.getByRole('button', { name: 'Copy code' })
    copyBtnBefore.focus()
    expect(document.activeElement).toBe(copyBtnBefore)

    // Middle tool transitions to pending-confirmation -> splits into [thinking:r-first, tool:mid-tool-1, thinking:r-second]!
    act(() => {
      const midPart = setup.view.chat!.activeTurn!.responseParts[1]
      if (midPart.kind === 'toolCall') {
        midPart.toolCall = {
          toolCallId: 'mid-tool-1',
          toolName: 'runCommand',
          displayName: 'Run command',
          status: 'pending-confirmation' as ToolCallStatus.PendingConfirmation,
          invocationMessage: 'Running check',
        }
      }
      setup.emit()
    })

    // Second reasoning card stays expanded AND restores focus to its Copy code button!
    const copyBtnAfterSplit = screen.getByRole('button', { name: 'Copy code' })
    expect(copyBtnAfterSplit).toBeVisible()
    expect(document.activeElement).toBe(copyBtnAfterSplit)

    // Now focus the second card's expand/collapse toggle button, then approve the middle tool back to `running` (reverse merge)!
    const toggleButtons = screen.getAllByRole('button', { name: /thinking window|thinking process/i })
    const secondCardToggle = toggleButtons.at(-1)!
    secondCardToggle.focus()
    expect(document.activeElement).toBe(secondCardToggle)

    act(() => {
      const midPart = setup.view.chat!.activeTurn!.responseParts[1]
      if (midPart.kind === 'toolCall') {
        midPart.toolCall = {
          toolCallId: 'mid-tool-1',
          toolName: 'runCommand',
          displayName: 'Run command',
          status: 'running' as ToolCallStatus.Running,
          confirmed: 'not-needed' as ToolCallConfirmationReason.NotNeeded,
          invocationMessage: 'Running check',
        }
      }
      setup.emit()
    })

    // Merged card retains expanded mode AND restores focus to the merged card's expand/rolling toggle button!
    const mergedToggle = screen.getByRole('button', { name: 'Restore rolling thinking window' })
    expect(mergedToggle).toHaveAttribute('aria-pressed', 'true')
    expect(document.activeElement).toBe(mergedToggle)

    // Intentionally blur the button while it stays mounted (e.g. clicking non-focusable body text), then stream markdown: must NOT steal focus back!
    act(() => {
      mergedToggle.blur()
    })
    await Promise.resolve()
    expect(document.activeElement).toBe(document.body)

    act(() => {
      const secondReasoning = setup.view.chat!.activeTurn!.responseParts[2]
      if (secondReasoning.kind === 'reasoning') {
        secondReasoning.content += '\nAppending more thought lines without unmounting.'
      }
      setup.emit()
    })
    expect(document.activeElement).toBe(document.body)
  })

  it('memoizes queued message image validation across streaming markdown deltas while invalidating on attachment change', async () => {
    const setup = fixture()
    const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const makeAttachment = (index: number): MessageEmbeddedResourceAttachment => ({
      type: 'embeddedResource' as MessageEmbeddedResourceAttachment['type'],
      contentType: 'image/png',
      data: tinyPngBase64,
      label: `queued-${index}.png`,
    })

    setup.view.canSend = false
    setup.view.chat!.activeTurn = {
      id: 'turn-stream-perf',
      startedAt: '2026-04-20T09:10:00.000Z',
      message: { text: 'Stream response', origin: { kind: MessageKind.User } },
      responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'ans-stream', content: 'Chunk 0' }],
      usage: undefined,
    }
    setup.view.chat!.queuedMessages = Array.from({ length: 5 }, (_, idx) => ({
      id: `q-img-${idx}`,
      message: {
        text: `Queued item ${idx}`,
        origin: { kind: MessageKind.User },
        attachments: [makeAttachment(idx)],
      },
    }))

    const imageSpy = vi.spyOn(messageImages, 'messageImages')
    try {
      render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
      await screen.findByText('Queued item 4')
      imageSpy.mockClear()

      // Emit 6 streaming markdown updates without changing queuedMessages:
      for (let step = 1; step <= 6; step++) {
        act(() => {
          const part = setup.view.chat!.activeTurn!.responseParts[0]
          if (part.kind === 'markdown') part.content = `Chunk ${step}`
          setup.emit()
        })
      }
      expect(screen.getByText('Chunk 6')).toBeInTheDocument()
      // Zero re-validations for the 5 unchanged queued messages (never 5×6=30).
      const queuedCalls = imageSpy.mock.calls.filter(([entry]) => entry.id.startsWith('q-img-'))
      expect(queuedCalls).toHaveLength(0)

      // Now mutate one queued item's attachment while keeping queuedMessages.length === 5: must re-validate ONLY that changed item!
      act(() => {
        setup.view.chat!.queuedMessages![2] = {
          id: 'q-img-2',
          message: {
            text: 'Queued item 2',
            origin: { kind: MessageKind.User },
            attachments: [{ ...makeAttachment(2), label: 'queued-2-updated.png' }],
          },
        }
        setup.emit()
      })
      const revalidated = imageSpy.mock.calls.filter(([entry]) => entry.id === 'q-img-2')
      expect(revalidated).toHaveLength(1)

      // Also verify optional contentType transitioning from undefined -> 'image/png' on a resource attachment invalidates memoization!
      act(() => {
        setup.view.chat!.queuedMessages![0] = {
          id: 'q-img-0',
          message: {
            text: 'Queued item 0',
            origin: { kind: MessageKind.User },
            attachments: [{ type: 'resource' as MessageResourceAttachment['type'], uri: 'file:///C:/tmp/blob-without-ext', label: 'Raw asset' }],
          },
        }
        setup.emit()
      })
      expect(screen.queryByRole('link', { name: 'Preview Raw asset' })).not.toBeInTheDocument()
      imageSpy.mockClear()

      act(() => {
        setup.view.chat!.queuedMessages![0] = {
          id: 'q-img-0',
          message: {
            text: 'Queued item 0',
            origin: { kind: MessageKind.User },
            attachments: [{ type: 'resource' as MessageResourceAttachment['type'], uri: 'file:///C:/tmp/blob-without-ext', label: 'Raw asset', contentType: 'image/png' }],
          },
        }
        setup.emit()
      })
      expect(imageSpy.mock.calls.filter(([entry]) => entry.id === 'q-img-0')).toHaveLength(1)
      expect(screen.getByRole('link', { name: 'Preview Raw asset' })).toBeInTheDocument()
    } finally {
      imageSpy.mockRestore()
    }
  })
})

describe('Agent Host chat UI', () => {
  it('pastes and sends exactly 12,000 characters without truncation', async () => {
    const setup = fixture()
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Agent Host model' }), await screen.findByRole('option', { name: 'GPT-6' }))
    const input = screen.getByRole('textbox', { name: 'Message Agent Host' })
    expect(input).toHaveAttribute('maxlength', '12000')
    const text = '\u4e2d'.repeat(12000)
    await user.click(input)
    await user.paste(text)
    expect(input).toHaveValue(text)
    await user.click(screen.getByRole('button', { name: 'Send to Agent Host' }))
    expect(setup.bridge.send).toHaveBeenCalledExactlyOnceWith(setup.target, expect.any(String), text, undefined, { id: 'gpt-6' })
    expect(setup.bridge.create).not.toHaveBeenCalled()
  })

  it('focuses only the activated composer, retaining its caret without stealing streaming or dialog focus', async () => {
    const setup = fixture()
    const user = userEvent.setup()
    const props = { task: demoTasks[1], target: setup.target, onDetach: vi.fn(), onClose: vi.fn() }
    const panel = (active: boolean, modal = false) => <>
      <input aria-label="Outside search" />
      {modal && <dialog open aria-label="Blocking dialog"><input aria-label="Dialog input" /></dialog>}
      <AgentHostPanel {...props} active={active} />
    </>
    const mounted = render(panel(false))
    const search = screen.getByRole('textbox', { name: 'Outside search' })
    search.focus()
    await screen.findByRole('status', { name: 'Connected' })
    expect(search).toHaveFocus()
    const composer = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message Agent Host' })
    mounted.rerender(panel(true))
    expect(composer).toHaveFocus()
    await user.keyboard('Keep this draft')
    composer.setSelectionRange(5, 5)
    search.focus()
    act(() => setup.emit())
    expect(search).toHaveFocus()
    mounted.rerender(panel(false))
    mounted.rerender(panel(true))
    expect(composer).toHaveFocus()
    expect(composer).toHaveValue('Keep this draft')
    expect(composer.selectionStart).toBe(5)
    expect(composer.selectionEnd).toBe(5)

    mounted.rerender(panel(false, true))
    const dialogInput = screen.getByRole('textbox', { name: 'Dialog input' })
    dialogInput.focus()
    mounted.rerender(panel(true, true))
    expect(dialogInput).toHaveFocus()
    act(() => setup.emit())
    expect(dialogInput).toHaveFocus()
    mounted.rerender(panel(true))
    search.focus()
    act(() => setup.emit())
    expect(search).toHaveFocus()
    expect(setup.bridge.send).not.toHaveBeenCalled()
    expect(setup.bridge.create).not.toHaveBeenCalled()
    expect(setup.bridge.watch).toHaveBeenCalledOnce()
  })

  it('shows a resource-backed screenshot from the Host instead of silently dropping it', async () => {
    const setup = fixture()
    setup.view.chat!.turns = [{
      id: 'sent-screenshot', state: 'complete' as TurnState.Complete,
      message: { text: 'Can you see this screenshot?', origin: { kind: MessageKind.User }, attachments: [{
        type: 'resource' as MessageResourceAttachment['type'], displayKind: 'image', label: 'Screenshot.png',
        uri: 'file:///C:/Users/owner/AppData/Roaming/Code/agentSessionData/original/attachments/Screenshot.png',
      }], _meta: { taskcontinuumActor: { clientId: 'sender', machineName: 'Sending-computer' } } },
      responseParts: [], usage: undefined,
    }]
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByText('Can you see this screenshot?')
    const cards = within(screen.getByRole('log')).queryAllByRole('link', { name: 'Preview Screenshot.png' })
    expect(cards).toHaveLength(1)
    expect(cards[0]).toHaveAttribute('href', setup.view.chat!.turns[0].message.attachments![0].type === 'resource'
      ? setup.view.chat!.turns[0].message.attachments![0].uri : '')
    expect(setup.bridge.send).not.toHaveBeenCalled()
    expect(setup.bridge.create).not.toHaveBeenCalled()
  })

  it.each(['0.9.0', '0.10.0', '1.0.0', undefined] as const)('shows the actual negotiated protocol in chat details (%s)', async (version) => {
    const setup = fixture()
    setup.view.protocolVersion = version
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByText('Connected', { exact: true })
    await user.click(screen.getByRole('button', { name: 'Chat details' }))
    expect(within(screen.getByRole('dialog', { name: 'Chat details' })).getByText(version ? `AHP ${version}` : 'Not negotiated')).toBeInTheDocument()
    expect(setup.bridge.create).not.toHaveBeenCalled()
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('moves only the active header into its titlebar slot without restarting the conversation', async () => {
    const setup = fixture()
    const onDevices = vi.fn()
    const user = userEvent.setup()
    function DockedPanel({ active }: { active: boolean }) {
      const [slot, setSlot] = useState<HTMLDivElement | null>(null)
      return <>
        <div ref={setSlot} aria-label="Titlebar slot" />
        <AgentHostPanel task={demoTasks[1]} target={setup.target} headerTarget={slot} active={active}
          onSplitRight={vi.fn()} onPopOut={vi.fn()} onDevices={onDevices} onDetach={vi.fn()} onClose={vi.fn()} />
      </>
    }
    const mounted = render(<DockedPanel active />)
    const slot = screen.getByLabelText('Titlebar slot')
    await within(slot).findByText('Connected')
    // Titlebar slot keeps only Chat details (...) and Reconnect Agent Host, omitting secondary clutter icons.
    expect(within(slot).getByRole('button', { name: 'Chat details' })).toBeInTheDocument()
    expect(within(slot).getByRole('button', { name: 'Reconnect Agent Host' })).toBeInTheDocument()
    for (const removedLabel of ['Split chat right', 'Open session in new window', 'Manage devices', 'Detach conversation', 'Hide chat panel']) {
      expect(within(slot).queryByRole('button', { name: removedLabel })).not.toBeInTheDocument()
    }
    const panel = screen.getByRole('complementary', { name: 'Agent Host task chat' })
    expect(within(panel).queryByLabelText('Chat header')).not.toBeInTheDocument()
    await user.type(within(panel).getByRole('textbox'), 'Keep my draft')
    await user.click(within(slot).getByRole('button', { name: 'Chat details' }))
    const details = screen.getByRole('dialog', { name: 'Chat details' })
    expect(within(details).getByText(setup.target.sessionId)).toBeInTheDocument()
    for (const retainedInDetails of ['Split chat right', 'Open session in new window', 'Manage devices', 'Detach conversation', 'Hide chat panel']) {
      expect(within(details).getByRole('button', { name: retainedInDetails })).toBeInTheDocument()
    }
    await user.click(within(details).getByRole('button', { name: 'Manage devices' }))
    expect(onDevices).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    mounted.rerender(<DockedPanel active={false} />)
    expect(within(slot).queryByLabelText('Chat header')).not.toBeInTheDocument()
    mounted.rerender(<DockedPanel active />)
    expect(within(slot).getAllByLabelText('Chat header')).toHaveLength(1)
    expect(within(panel).getByRole('textbox')).toHaveValue('Keep my draft')
    expect(setup.bridge.watch).toHaveBeenCalledOnce()
    expect(setup.bridge.models).toHaveBeenCalledOnce()
    expect(setup.bridge.unwatch).not.toHaveBeenCalled()
    expect(setup.bridge.create).not.toHaveBeenCalled()
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('keeps a compact header and exposes full identities without reconnecting or losing the draft', async () => {
    const setup = fixture()
    const onDevices = vi.fn()
    const onDetach = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDevices={onDevices} onDetach={onDetach} onClose={onClose} />)
    const header = screen.getByLabelText('Chat header')
    expect(await within(header).findByText('Same original Host chat')).toHaveAttribute('title', 'Same original Host chat')
    expect(within(header).getByRole('status')).toHaveTextContent('Connected')
    expect(within(header).getByText('Copilot @ Owner-B')).toBeInTheDocument()
    expect(screen.queryByText(setup.target.sessionId, { exact: true })).not.toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Keep this draft')
    const trigger = within(header).getByRole('button', { name: 'Chat details' })
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const details = screen.getByRole('dialog', { name: 'Chat details' })
    for (const value of [setup.target.sessionId, setup.target.chatId, setup.target.owner.clientId, demoTasks[1].id, 'AHP 0.9.0']) {
      expect(within(details).getByText(value, { exact: true })).toBeInTheDocument()
    }
    fireEvent(details, new Event('cancel', { cancelable: true }))
    expect(screen.queryByRole('dialog', { name: 'Chat details' })).not.toBeInTheDocument()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveFocus()
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep this draft')
    expect(setup.bridge.watch).toHaveBeenCalledOnce()
    expect(setup.bridge.send).not.toHaveBeenCalled()
    await user.click(within(header).getByRole('button', { name: 'Manage devices' }))
    await user.click(within(header).getByRole('button', { name: 'Detach conversation' }))
    await user.click(within(header).getByRole('button', { name: 'Hide chat panel' }))
    expect(onDevices).toHaveBeenCalledOnce()
    expect(onDetach).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('keeps offline and read-only states visible without opening details', async () => {
    const setup = fixture()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const header = screen.getByLabelText('Chat header')
    await within(header).findByText('Connected')
    setup.view.state = 'offline'
    setup.view.readOnly = true
    setup.view.canSend = false
    act(() => setup.emit())
    expect(within(header).getByRole('status')).toHaveTextContent('Offline history')
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    setup.view.state = 'connected'
    act(() => setup.emit())
    expect(within(header).getByRole('status')).toHaveTextContent('Read only')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('closes details when a panel becomes inactive or changes conversation', async () => {
    const setup = fixture()
    const user = userEvent.setup()
    const props = { task: demoTasks[1], target: setup.target, onDetach: vi.fn(), onClose: vi.fn() }
    const panel = render(<AgentHostPanel {...props} />)
    await user.click(screen.getByRole('button', { name: 'Chat details' }))
    expect(screen.getByRole('dialog', { name: 'Chat details' })).toBeInTheDocument()
    panel.rerender(<AgentHostPanel {...props} active={false} />)
    expect(screen.queryByRole('dialog', { name: 'Chat details' })).not.toBeInTheDocument()
    panel.rerender(<AgentHostPanel {...props} target={{ ...setup.target, chatId: 'ahp-chat:/other' }} />)
    expect(screen.queryByRole('dialog', { name: 'Chat details' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Chat details' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('exposes workspace context without task-only header actions', async () => {
    const setup = fixture()
    const user = userEvent.setup()
    render(<AgentHostPanel workspace={{ id: 'workspace', name: 'Planning workspace' }} target={setup.target} onClose={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Chat details' }))
    const details = screen.getByRole('dialog', { name: 'Chat details' })
    expect(within(details).getByText('Workspace', { exact: true })).toBeInTheDocument()
    expect(within(details).getByText('Planning workspace')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Detach conversation' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Hide chat panel' })).not.toBeInTheDocument()
    await user.click(within(details).getByRole('button', { name: 'Close Chat details' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('settles an in-flight send while a different session is visible without replaying it', async () => {
    const { target, bridge } = fixture()
    let complete!: () => void
    vi.mocked(bridge.send).mockImplementation(() => new Promise<void>((resolve) => { complete = resolve }))
    const user = userEvent.setup()
    const panel = (visible: boolean) => <Activity mode={visible ? 'visible' : 'hidden'}><AgentHostPanel task={demoTasks[1]} target={target} active={visible} onClose={vi.fn()} onDetach={vi.fn()} /></Activity>
    const view = render(panel(true))
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Agent Host model' }), await screen.findByRole('option', { name: 'GPT-6' }))
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Sent before switching')
    await user.click(screen.getByRole('button', { name: 'Send to Agent Host' }))
    await waitFor(() => expect(bridge.send).toHaveBeenCalledOnce())
    view.rerender(panel(false))
    await act(async () => complete())
    view.rerender(panel(true))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue(''))
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Next draft')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeEnabled())
    expect(bridge.send).toHaveBeenCalledOnce()
    expect(bridge.cancel).not.toHaveBeenCalled()
  })

  it('keeps transfer details out of the transcript while preserving retained turns during resume', async () => {
    const setup = fixture()
    const initialChat = setup.view.chat!
    setup.view.state = 'connecting'
    setup.view.canSend = false
    setup.view.chat = undefined
    setup.view.historyTransfer = { receivedBytes: 50 * 1024 * 1024, totalBytes: 100 * 1024 * 1024 }
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onClose={vi.fn()} onDetach={vi.fn()} />)
    expect(await screen.findByRole('status', { name: 'Syncing history...' })).toBeVisible()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(screen.queryByText(/50.0 \/ 100.0 MiB/)).not.toBeInTheDocument()

    setup.view.historyTransfer = { receivedBytes: 75 * 1024 * 1024, totalBytes: 100 * 1024 * 1024, resumed: true }
    act(() => setup.emit())
    expect(screen.getByRole('status', { name: 'Resuming history...' })).toBeVisible()
    expect(screen.queryByText(/75.0 \/ 100.0 MiB/)).not.toBeInTheDocument()

    setup.view.chat = initialChat
    responseHistory(setup.view, [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'retained-chunked', content: 'Loaded over chunks' }])
    setup.view.state = 'connected'
    setup.view.canSend = true
    setup.view.historyTransfer = undefined
    act(() => setup.emit())
    expect(screen.getByText('Loaded over chunks')).toBeVisible()

    // Background reconnect with chunked resume keeps the existing conversation visible alongside status.
    setup.view.state = 'connecting'
    setup.view.canSend = false
    setup.view.chat = undefined
    setup.view.historyTransfer = { receivedBytes: 40 * 1024 * 1024, totalBytes: 100 * 1024 * 1024, resumed: true }
    act(() => setup.emit())
    expect(screen.getByText('Loaded over chunks')).toBeVisible()
    expect(screen.getByRole('status', { name: 'Resuming history...' })).toBeVisible()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it.each([
    { kind: 'recent' as const, label: 'Loading recent history...' },
    { kind: 'earlier' as const, label: 'Loading earlier history...' },
  ])('labels a $kind transfer without confusing it with full history sync', async ({ kind, label }) => {
    const setup = fixture()
    setup.view.state = 'connecting'
    setup.view.canSend = false
    setup.view.historyTransfer = { receivedBytes: 1024, totalBytes: 4096, kind }
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onClose={vi.fn()} onDetach={vi.fn()} />)
    expect(await screen.findByRole('status', { name: label })).toBeVisible()
    expect(screen.queryByRole('status', { name: 'Syncing history...' })).not.toBeInTheDocument()
  })

  it('loads an earlier page on upward browsing and anchors the existing turns without changing the draft', async () => {
    const setup = fixture()
    responseHistory(setup.view, [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'current-answer', content: 'Current visible answer' }])
    setup.view.history = { hasMore: true, loadedTurns: 1, totalTurns: 10, loading: false }
    let release!: () => void
    vi.mocked(setup.bridge.loadHistory).mockImplementation(async () => {
      setup.view.history!.loading = true
      setup.emit()
      await new Promise<void>((resolve) => { release = resolve })
      const older = { ...structuredClone(setup.view.chat!.turns[0]), id: 'older-turn',
        responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'older-answer', content: 'Earlier visible answer' }] }
      setup.view.chat!.turns.unshift(older)
      setup.view.history = { hasMore: true, loadedTurns: 2, totalTurns: 10, loading: false }
      setup.emit()
    })
    const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onClose={vi.fn()} onDetach={vi.fn()} />)
    await screen.findByText('Current visible answer')
    const current = rendered.container.querySelector('[data-turn-id="activity-turn"]')
    const input = screen.getByRole('textbox', { name: 'Message Agent Host' })
    fireEvent.change(input, { target: { value: 'Keep my unsent draft' } })
    const log = screen.getByRole('log')
    const grow = await browseHistory(log)
    fireEvent.scroll(log, { target: { scrollTop: 80 } })
    await waitFor(() => expect(setup.bridge.loadHistory).toHaveBeenCalledOnce())
    expect(screen.getByRole('button', { name: 'Loading earlier messages...' })).toBeDisabled()
    fireEvent.scroll(log, { target: { scrollTop: 60 } })
    expect(setup.bridge.loadHistory).toHaveBeenCalledOnce()
    grow(3200)
    await act(async () => { release() })
    await screen.findByText('Earlier visible answer')
    expect(log.scrollTop).toBe(1280)
    expect(rendered.container.querySelector('[data-turn-id="activity-turn"]')).toBe(current)
    expect(input).toHaveValue('Keep my unsent draft')
    expect(setup.bridge.send).not.toHaveBeenCalled()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('surfaces an earlier-page failure without discarding messages or enabling offline history requests', async () => {
    const setup = fixture()
    responseHistory(setup.view, [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'kept-answer', content: 'Keep this loaded answer' }])
    setup.view.history = { hasMore: true, loadedTurns: 1, loading: false }
    vi.mocked(setup.bridge.loadHistory).mockRejectedValueOnce(new Error('Earlier page failed verification.'))
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onClose={vi.fn()} onDetach={vi.fn()} />)
    await user.click(await screen.findByRole('button', { name: 'Load earlier messages' }))
    expect(await screen.findByText('Earlier page failed verification.')).toHaveAttribute('role', 'alert')
    expect(screen.getByText('Keep this loaded answer')).toBeVisible()
    act(() => { setup.view.state = 'offline'; setup.emit() })
    expect(screen.getByRole('button', { name: 'Load earlier messages' })).toBeDisabled()
    expect(screen.getByText('Only previously loaded history is available offline.')).toBeVisible()
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('keeps loaded history when a hidden chat resumes with a connecting view, then accepts fresh updates and an empty reset', async () => {
    const setup = fixture()
    responseHistory(setup.view, [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'retained-answer', content: 'Previously loaded conversation' }])
    const history = setup.view.chat!
    const props = { task: demoTasks[1], target: setup.target, onClose: vi.fn(), onDetach: vi.fn() }
    const panel = (visible: boolean) => <Activity mode={visible ? 'visible' : 'hidden'}><AgentHostPanel {...props} active={visible} /></Activity>
    const mounted = render(panel(true))
    expect(await screen.findByText('Previously loaded conversation')).toBeVisible()
    const originalTurn = mounted.container.querySelector('[data-turn-id="activity-turn"]')
    const user = userEvent.setup()
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), await screen.findByRole('option', { name: 'GPT-6' }))
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Keep my draft')
    mounted.rerender(panel(false))
    setup.view.state = 'connecting'
    setup.view.canSend = false
    setup.view.chat = undefined
    mounted.rerender(panel(true))
    await waitFor(() => expect(setup.bridge.watch).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('status', { name: 'Connecting...' })).toBeVisible()
    expect(screen.getByText('Previously loaded conversation')).toBeVisible()
    expect(mounted.container.querySelector('[data-turn-id="activity-turn"]')).toBe(originalTurn)
    expect(screen.queryByText('Waiting for original history...')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep my draft')
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    setup.view.state = 'connected'
    setup.view.canSend = true
    setup.view.chat = { ...history, turns: [...history.turns, { ...history.turns[0], id: 'new-turn',
      responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'new-answer', content: 'Newly synchronized answer' }] }] }
    act(() => setup.emit())
    expect(screen.getByText('Newly synchronized answer')).toBeVisible()
    expect(mounted.container.querySelector('[data-turn-id="activity-turn"]')).toBe(originalTurn)
    expect(mounted.container.querySelectorAll('[data-turn-id]')).toHaveLength(2)
    setup.view.chat = { ...history, turns: [] }
    act(() => setup.emit())
    expect(screen.queryByText('Previously loaded conversation')).not.toBeInTheDocument()
    expect(screen.queryByText('Newly synchronized answer')).not.toBeInTheDocument()
    expect(screen.getByText('No messages.')).toBeVisible()
    expect(setup.bridge.send).not.toHaveBeenCalled()
    expect(setup.bridge.create).not.toHaveBeenCalled()
  })

  it('does not show retained history from another owner, chat or task while its watch is loading', async () => {
    const setup = fixture()
    responseHistory(setup.view, [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'private-answer', content: 'Only the original chat history' }])
    const props = { task: demoTasks[1], target: setup.target, onClose: vi.fn(), onDetach: vi.fn() }
    const mounted = render(<AgentHostPanel {...props} />)
    await screen.findByText('Only the original chat history')
    vi.mocked(setup.bridge.watch).mockImplementation(() => new Promise(() => {}))
    mounted.rerender(<AgentHostPanel {...props} target={{ ...setup.target, owner: { clientId: crypto.randomUUID(), machineName: 'Other owner' } }} />)
    expect(screen.queryByText('Only the original chat history')).not.toBeInTheDocument()
    mounted.rerender(<AgentHostPanel {...props} target={{ ...setup.target, chatId: 'ahp-chat:/other' }} />)
    expect(screen.queryByText('Only the original chat history')).not.toBeInTheDocument()
    mounted.rerender(<AgentHostPanel {...props} task={{ ...props.task, id: 'T-0999' }} />)
    expect(screen.queryByText('Only the original chat history')).not.toBeInTheDocument()
  })

  it('only accepts buffered history from its confirmed watch and ignores late events from a previous watch', async () => {
    const setup = fixture()
    responseHistory(setup.view, [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'old-answer', content: 'Loaded before reconnect' }])
    let receive: Parameters<AgentHostBridge['onView']>[0] | undefined
    const listen = setup.bridge.onView
    vi.spyOn(setup.bridge, 'onView').mockImplementation((listener) => { receive = listener; return listen(listener) })
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onClose={vi.fn()} onDetach={vi.fn()} />)
    await screen.findByText('Loaded before reconnect')
    const oldId = await vi.mocked(setup.bridge.watch).mock.results[0].value
    let finish!: (id: string) => void
    vi.mocked(setup.bridge.watch).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    await userEvent.setup().click(screen.getByRole('button', { name: 'Reconnect Agent Host' }))
    await waitFor(() => expect(setup.bridge.watch).toHaveBeenCalledTimes(2))
    if (!receive) throw new Error('Expected the new watch listener.')
    const listener = receive
    const newer = structuredClone(setup.view)
    newer.chat!.turns[0].responseParts = [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'new-answer', content: 'New verified history' }]
    act(() => {
      listener({ id: oldId, view: { ...setup.view, state: 'connecting', chat: undefined, canSend: false } })
      listener({ id: 'confirmed-watch', view: newer })
      listener({ id: 'confirmed-watch', view: { ...newer, state: 'connecting', chat: undefined, canSend: false } })
    })
    expect(screen.getByText('Loaded before reconnect')).toBeVisible()
    expect(screen.queryByText('New verified history')).not.toBeInTheDocument()
    await act(async () => finish('confirmed-watch'))
    expect(screen.getByText('New verified history')).toBeVisible()
    expect(screen.getByRole('status', { name: 'Connecting...' })).toBeVisible()
    act(() => listener({ id: oldId, view: setup.view }))
    expect(screen.getByText('New verified history')).toBeVisible()
    expect(screen.queryByText('Loaded before reconnect')).not.toBeInTheDocument()
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('keeps loaded history readable after reconnect authorization fails but disables sending', async () => {
    const setup = fixture()
    responseHistory(setup.view, [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'answer', content: 'Loaded authorized history' }])
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onClose={vi.fn()} onDetach={vi.fn()} />)
    await screen.findByText('Loaded authorized history')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), await screen.findByRole('option', { name: 'GPT-6' }))
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Unsent question')
    vi.mocked(setup.bridge.watch).mockRejectedValueOnce(new Error('Owner authorization was revoked.'))
    await user.click(screen.getByRole('button', { name: 'Reconnect Agent Host' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Owner authorization was revoked.')
    expect(screen.getByText('Loaded authorized history')).toBeVisible()
    expect(screen.getByRole('status', { name: 'Offline history' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Unsent question')
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('updates aliases during streaming without restarting watches or changing drafts, models, or protocol targets', async () => {
    const setup = fixture()
    const git = gitSyncUiFixture()
    window.remoteVSCode = git.remote
    const senderId = crypto.randomUUID()
    git.setStatus({ ...git.getStatus(), machineAliases: { [setup.target.owner.clientId]: 'Office' } })
    const user = userEvent.setup()
    render(<MachineAliasesProvider workspaceId="workspace"><AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} /></MachineAliasesProvider>)
    await screen.findByText('Copilot @ Office')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), await screen.findByRole('option', { name: 'GPT-6' }))
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Keep my next question')
    const terminal = 'ahp-terminal:/streaming'
    setup.view.chat!.activeTurn = {
      id: 'streaming-turn', startedAt: '', message: { text: 'Original request', origin: { kind: 'user' }, _meta: { taskcontinuumActor: { clientId: senderId, username: 'Alice', machineName: 'Sender-A' } } },
      responseParts: [
        { kind: 'markdown', id: 'stream', content: 'Streaming answer' },
        { kind: 'toolCall', toolCall: { toolCallId: 'terminal-tool', toolName: 'terminal', displayName: 'Live checks', status: 'running', content: [{ type: 'terminal', resource: terminal, title: 'Checks', result: { preview: 'Still running' } }] } },
      ], usage: undefined,
    } as ChatState['activeTurn']
    act(() => setup.emit())
    expect(await screen.findByLabelText('Checks on Office')).toHaveTextContent('Still running')
    await waitFor(() => expect(setup.bridge.terminal).toHaveBeenCalledOnce())
    const terminalRequest = vi.mocked(setup.bridge.terminal).mock.calls[0]
    git.setStatus({ ...git.getStatus(), machineAliases: { [setup.target.owner.clientId]: 'Build station', [senderId]: 'Portable' } })
    await act(async () => git.notify())
    expect(screen.getByText('Copilot @ Build station')).toBeInTheDocument()
    expect(screen.getByLabelText('Checks on Build station')).toHaveTextContent('Still running')
    expect(within(screen.getByRole('log')).getByText('Build station')).toHaveAttribute('title', 'Owner-B')
    expect(within(screen.getByRole('log')).getByText('Portable')).toHaveAttribute('title', 'Sender-A')
    expect(within(screen.getByRole('log')).queryByText(/\(Owner-B\)|\(Sender-A\)/)).not.toBeInTheDocument()
    expect(screen.getByText('Streaming answer')).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue('Keep my next question')
    expect(screen.getByRole('combobox', { name: 'Agent Host model' })).toHaveValue('gpt-6')
    expect(readModelPreference(setup.target.owner.clientId, 'copilotcli')).toEqual({ model: { id: 'gpt-6' } })
    expect(setup.bridge.watch).toHaveBeenCalledExactlyOnceWith(setup.target)
    expect(setup.bridge.models).toHaveBeenCalledExactlyOnceWith(setup.target)
    expect(setup.bridge.unwatch).not.toHaveBeenCalled()
    expect(setup.bridge.terminal).toHaveBeenCalledOnce()
    expect(setup.bridge.releaseTerminal).not.toHaveBeenCalled()
    expect(setup.bridge.send).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Stop Agent Host response' }))
    expect(setup.bridge.cancel).toHaveBeenCalledExactlyOnceWith(setup.target, 'streaming-turn')
    git.setStatus({ ...git.getStatus(), machineAliases: {} })
    await act(async () => git.notify())
    expect(screen.getByText('Copilot @ Owner-B')).toBeInTheDocument()
    expect(within(screen.getByRole('log')).getByText('Owner-B')).toBeInTheDocument()
    expect(within(screen.getByRole('log')).getByText('Sender-A')).toBeInTheDocument()
    expect(screen.getByLabelText('Checks on Owner-B')).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue('Keep my next question')
    expect(setup.bridge.watch).toHaveBeenCalledOnce()
    expect(setup.bridge.terminal).toHaveBeenCalledOnce()
    expect(setup.bridge.releaseTerminal).not.toHaveBeenCalled()
    await user.click(screen.getByText('Live checks'))
    await waitFor(() => expect(setup.bridge.releaseTerminal).toHaveBeenCalledExactlyOnceWith(...terminalRequest))
    setup.view.chat!.activeTurn = undefined
    act(() => setup.emit())
    await user.click(screen.getByRole('button', { name: 'Send to Agent Host' }))
    expect(setup.bridge.send).toHaveBeenCalledExactlyOnceWith(setup.target, expect.any(String), 'Keep my next question', undefined, { id: 'gpt-6' })
    expect(setup.target.owner.machineName).toBe('Owner-B')
    expect(setup.bridge.create).not.toHaveBeenCalled()
    expect(setup.bridge.createLocal).not.toHaveBeenCalled()
  })

  it('remembers the explicit model and options when reopening another task chat on the same owner', async () => {
    const setup = fixture()
    vi.mocked(setup.bridge.models).mockResolvedValue([{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli', configSchema: modelConfigFixture }])
    const user = userEvent.setup()
    const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), await screen.findByRole('option', { name: 'GPT-6' }))
    expect(screen.queryByRole('radiogroup', { name: 'Thinking Level' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Model options' })).toHaveTextContent('Medium · 272K')
    await user.click(screen.getByRole('button', { name: 'Model options' }))
    await user.click(within(screen.getByRole('radiogroup', { name: 'Thinking Level' })).getByRole('radio', { name: 'Max' }))
    await user.click(within(screen.getByRole('radiogroup', { name: 'Context Size' })).getByRole('radio', { name: '872K' }))
    rendered.unmount()
    const target = { ...setup.target, sessionId: 'ahp-session:/another', chatId: 'ahp-chat:/another/main' }
    setup.view.target = target
    setup.view.chat!.resource = target.chatId
    render(<AgentHostPanel task={demoTasks[2]} target={target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await user.click(await screen.findByRole('button', { name: 'Model options' }))
    await screen.findByRole('radiogroup', { name: 'Thinking Level' })
    expect(screen.getByRole('combobox', { name: 'Agent Host model' })).toHaveValue('gpt-6')
    expect(within(screen.getByRole('radiogroup', { name: 'Thinking Level' })).getByRole('radio', { name: 'Max' })).toHaveAttribute('aria-checked', 'true')
    expect(within(screen.getByRole('radiogroup', { name: 'Context Size' })).getByRole('radio', { name: '872K' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText('Choose a model below to enable sending.')).not.toBeInTheDocument()
    expect(setup.bridge.send).not.toHaveBeenCalled()
    expect(setup.bridge.create).not.toHaveBeenCalled()
    expect(setup.bridge.createLocal).not.toHaveBeenCalled()
    await user.type(screen.getByRole('textbox'), 'Use the remembered choice')
    await user.click(screen.getByRole('button', { name: 'Send to Agent Host' }))
    expect(setup.bridge.send).toHaveBeenCalledExactlyOnceWith(target, expect.any(String), 'Use the remembered choice', undefined, { id: 'gpt-6', config: { thinkingLevel: 'max', contextSize: 872000 } })
  })

  it.each(['owner', 'provider'])('does not borrow another %s preference, even for the same model ID', async (scope) => {
    const setup = fixture()
    saveModelPreference(setup.target.owner.clientId, 'copilotcli', { id: 'gpt-6' })
    if (scope === 'owner') setup.target.owner.clientId = crypto.randomUUID()
    else vi.mocked(setup.bridge.models).mockResolvedValue([{ id: 'gpt-6', name: 'GPT-6', provider: 'another-provider' }])
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'GPT-6' })
    expect(screen.getByRole('combobox', { name: 'Agent Host model' })).toHaveValue('')
    expect(screen.getByText('Choose a model below to enable sending.')).toBeInTheDocument()
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('keeps an unavailable saved model until it returns instead of falling back or auto-sending', async () => {
    const setup = fixture()
    saveModelPreference(setup.target.owner.clientId, 'copilotcli', { id: 'saved-model' })
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'saved-model (unavailable)' })
    expect(screen.getByRole('combobox')).toHaveValue('saved-model')
    await user.type(screen.getByRole('textbox'), 'Wait for my model')
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    vi.mocked(setup.bridge.models).mockResolvedValue([{ id: 'saved-model', name: 'Saved model', provider: 'copilotcli' }])
    await user.click(screen.getByRole('button', { name: 'Retry loading models' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeEnabled())
    expect(screen.getByRole('textbox')).toHaveValue('Wait for my model')
    expect(readModelPreference(setup.target.owner.clientId, 'copilotcli')).toEqual({ model: { id: 'saved-model' } })
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('validates restored options against the current schema and remembers an explicit reset', async () => {
    const setup = fixture()
    saveModelPreference(setup.target.owner.clientId, 'copilotcli', { id: 'gpt-6', config: { thinkingLevel: 'max' } })
    vi.mocked(setup.bridge.models).mockResolvedValue([{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli', configSchema: {
      type: 'object', properties: { thinkingLevel: { type: 'string', title: 'Thinking Level', enum: ['low'], default: 'low' } },
    } }])
    const user = userEvent.setup()
    const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('unsupported value')
    await user.type(screen.getByRole('textbox'), 'Keep this draft')
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Model options' }))
    await user.click(screen.getByRole('button', { name: 'Reset model options to defaults' }))
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeEnabled()
    expect(screen.getByRole('textbox')).toHaveValue('Keep this draft')
    rendered.unmount()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await user.click(await screen.findByRole('button', { name: 'Model options' }))
    expect(within(await screen.findByRole('radiogroup', { name: 'Thinking Level' })).getByRole('radio', { name: 'low' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Agent Host model' })).toHaveValue('gpt-6')
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('clears a remembered choice explicitly and does not restore it on reconnect or reopen', async () => {
    const setup = fixture()
    saveModelPreference(setup.target.owner.clientId, 'copilotcli', { id: 'gpt-6' })
    const user = userEvent.setup()
    const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'GPT-6' })
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), '')
    expect(readModelPreference(setup.target.owner.clientId, 'copilotcli')).toEqual({})
    await user.click(screen.getByRole('button', { name: 'Reconnect Agent Host' }))
    await screen.findByRole('option', { name: 'GPT-6' })
    expect(screen.getByRole('combobox')).toHaveValue('')
    rendered.unmount()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'GPT-6' })
    expect(screen.getByRole('combobox')).toHaveValue('')
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('reports invalid saved data and replaces it only after an explicit choice', async () => {
    const setup = fixture()
    const stored = vi.spyOn(Storage.prototype, 'getItem').mockReturnValue('{')
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('saved model preference is invalid')
    expect(screen.getByRole('combobox')).toHaveValue('')
    stored.mockRestore()
    await user.selectOptions(screen.getByRole('combobox'), 'gpt-6')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(readModelPreference(setup.target.owner.clientId, 'copilotcli')).toEqual({ model: { id: 'gpt-6' } })
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('reports a save failure while allowing the current explicit selection and a later retry', async () => {
    const setup = fixture()
    const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded') })
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await user.selectOptions(screen.getByRole('combobox'), await screen.findByRole('option', { name: 'GPT-6' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be saved')
    expect(screen.getByRole('combobox')).toHaveValue('gpt-6')
    await user.type(screen.getByRole('textbox'), 'Only send when I ask')
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeEnabled()
    save.mockRestore()
    await user.selectOptions(screen.getByRole('combobox'), 'gpt-6')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(readModelPreference(setup.target.owner.clientId, 'copilotcli')).toEqual({ model: { id: 'gpt-6' } })
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('renders Host config options, preserves typed values on reconnect, and sends them explicitly', async () => {
    const setup = fixture()
    vi.mocked(setup.bridge.models).mockResolvedValue([{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli', configSchema: modelConfigFixture }])
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'GPT-6' })
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), 'gpt-6')
    await user.click(screen.getByRole('button', { name: 'Model options' }))
    expect(within(screen.getByRole('radiogroup', { name: 'Thinking Level' })).getByRole('radio', { name: 'Medium' })).toHaveAttribute('aria-checked', 'true')
    expect(within(screen.getByRole('radiogroup', { name: 'Context Size' })).getByRole('radio', { name: '272K' })).toHaveAttribute('aria-checked', 'true')
    await user.click(within(screen.getByRole('radiogroup', { name: 'Thinking Level' })).getByRole('radio', { name: 'Max' }))
    await user.click(within(screen.getByRole('radiogroup', { name: 'Context Size' })).getByRole('radio', { name: '872K' }))
    await user.click(screen.getByRole('button', { name: 'Reconnect Agent Host' }))
    await user.click(await screen.findByRole('button', { name: 'Model options' }))
    await screen.findByRole('radiogroup', { name: 'Thinking Level' })
    expect(within(screen.getByRole('radiogroup', { name: 'Thinking Level' })).getByRole('radio', { name: 'Max' })).toHaveAttribute('aria-checked', 'true')
    await user.type(screen.getByRole('textbox'), 'Use model config')
    await user.click(screen.getByRole('button', { name: 'Send to Agent Host' }))
    expect(setup.bridge.send).toHaveBeenCalledExactlyOnceWith(setup.target, expect.any(String), 'Use model config', undefined, { id: 'gpt-6', config: { thinkingLevel: 'max', contextSize: 872000 } })
  })

  it('clears config on model change and restores Host defaults without copying native config', async () => {
    const setup = fixture()
    vi.mocked(setup.bridge.models).mockResolvedValue([{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli', configSchema: modelConfigFixture }, { id: 'other', name: 'Other model', provider: 'copilotcli' }])
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'GPT-6' })
    const picker = screen.getByRole('combobox', { name: 'Agent Host model' })
    await user.selectOptions(picker, 'gpt-6')
    await user.click(screen.getByRole('button', { name: 'Model options' }))
    await user.click(within(screen.getByRole('radiogroup', { name: 'Thinking Level' })).getByRole('radio', { name: 'Max' }))
    await user.selectOptions(picker, 'other')
    expect(screen.queryByRole('radiogroup', { name: 'Thinking Level' })).not.toBeInTheDocument()
    await user.selectOptions(picker, 'gpt-6')
    await user.click(screen.getByRole('button', { name: 'Model options' }))
    expect(within(screen.getByRole('radiogroup', { name: 'Thinking Level' })).getByRole('radio', { name: 'Medium' })).toHaveAttribute('aria-checked', 'true')
    await user.click(within(screen.getByRole('radiogroup', { name: 'Context Size' })).getByRole('radio', { name: '872K' }))
    await user.click(screen.getByRole('button', { name: 'Reset model options to defaults' }))
    await user.type(screen.getByRole('textbox'), 'Use defaults')
    await user.click(screen.getByRole('button', { name: 'Send to Agent Host' }))
    expect(setup.bridge.send).toHaveBeenCalledExactlyOnceWith(setup.target, expect.any(String), 'Use defaults', undefined, { id: 'gpt-6' })
  })

  it('blocks a config value invalidated by a catalog refresh until the user resets it', async () => {
    const setup = fixture()
    vi.mocked(setup.bridge.models).mockResolvedValue([{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli', configSchema: modelConfigFixture }])
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'GPT-6' })
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), 'gpt-6')
    await user.click(screen.getByRole('button', { name: 'Model options' }))
    await user.click(within(screen.getByRole('radiogroup', { name: 'Thinking Level' })).getByRole('radio', { name: 'Max' }))
    vi.mocked(setup.bridge.models).mockResolvedValue([{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli', configSchema: { type: 'object', properties: { thinkingLevel: { type: 'string', title: 'Thinking Level', enum: ['low'], default: 'low' } } } }])
    await user.click(screen.getByRole('button', { name: 'Retry loading models' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('unsupported value')
    await user.type(screen.getByRole('textbox'), 'Do not silently change config')
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Model options' }))
    await user.click(screen.getByRole('button', { name: 'Reset model options to defaults' }))
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeEnabled()
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('switches Copilot Agent mode (Autopilot) and Permissions (Allow all) via segmented tracks in AgentHostPanel', async () => {
    const setup = fixture()
    const setSessionConfig = vi.fn(async (_target, patch: { mode?: string; autoApprove?: string | boolean }) => {
      if (patch.mode && setup.view.sessionConfig?.mode) {
        setup.view.sessionConfig = {
          ...setup.view.sessionConfig,
          mode: { ...setup.view.sessionConfig.mode, currentValue: patch.mode },
        }
      }
      if (patch.autoApprove !== undefined && setup.view.sessionConfig?.autoApprove) {
        setup.view.sessionConfig = {
          ...setup.view.sessionConfig,
          autoApprove: { ...setup.view.sessionConfig.autoApprove, currentValue: patch.autoApprove },
        }
      }
      setup.emit()
    })
    setup.bridge.setSessionConfig = setSessionConfig
    setup.view.sessionConfig = {
      mode: {
        key: 'mode',
        title: 'Agent mode',
        channel: 'session',
        currentValue: 'interactive',
        options: [
          { value: 'interactive', label: 'Interactive', description: 'Step-by-step collaboration', icon: 'comment-discussion' },
          { value: 'plan', label: 'Plan', description: 'Plan first, execute when ready', icon: 'tasklist' },
          { value: 'autopilot', label: 'Autopilot', description: 'Works autonomously within permissions', icon: 'rocket' },
        ],
      },
      autoApprove: {
        key: 'autoApprove',
        title: 'Permissions',
        channel: 'session',
        currentValue: 'default',
        options: [
          { value: 'default', label: 'Manual', description: 'Asks when approval settings don’t apply', icon: 'key' },
          { value: 'assisted', label: 'Assisted', description: 'Evaluates risk before running tools', icon: 'sparkle' },
          { value: 'autoApprove', label: 'Allow all', description: 'Runs tool calls without asking', icon: 'warning' },
        ],
      },
    }
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const trigger = await screen.findByRole('button', { name: 'Agent mode and permissions' })
    expect(trigger).toHaveTextContent('Interactive · Manual')
    await user.click(trigger)
    await user.click(within(screen.getByRole('radiogroup', { name: 'Agent mode' })).getByRole('radio', { name: 'Autopilot' }))
    expect(setSessionConfig).toHaveBeenLastCalledWith(setup.target, { mode: 'autopilot' })
    expect(trigger).toHaveTextContent('Autopilot · Manual')
    await user.click(within(screen.getByRole('radiogroup', { name: 'Permissions' })).getByRole('radio', { name: 'Allow all' }))
    expect(setSessionConfig).toHaveBeenLastCalledWith(setup.target, { autoApprove: 'autoApprove' })
    expect(trigger).toHaveTextContent('Autopilot · Allow all')
  })

  it('requires an explicit model and keeps it across native updates and reconnects', async () => {
    const setup = fixture()
    setup.view.chat!.draft = { text: '', origin: { kind: MessageKind.User }, model: { id: 'owner-model' } }
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'GPT-6' })
    expect(screen.getByRole('combobox').closest('form')).toBe(screen.getByRole('textbox').closest('form'))
    expect(screen.getByText('Choose a model below to enable sending.')).toBeInTheDocument()
    await user.type(screen.getByRole('textbox'), 'Use the selected model')
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), 'gpt-6')
    act(() => setup.emit())
    saveModelPreference(setup.target.owner.clientId, 'copilotcli', { id: 'changed-in-another-chat' })
    await user.click(screen.getByRole('button', { name: 'Reconnect Agent Host' }))
    await waitFor(() => expect(setup.bridge.models).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeEnabled())
    expect(screen.getByRole('combobox')).toHaveValue('gpt-6')
    await user.click(screen.getByRole('button', { name: 'Send to Agent Host' }))
    expect(setup.bridge.send).toHaveBeenCalledExactlyOnceWith(setup.target, expect.any(String), 'Use the selected model', undefined, { id: 'gpt-6' })
  })

  it('surfaces catalog failures and refuses to use a historical model', async () => {
    const setup = fixture()
    vi.mocked(setup.bridge.models).mockRejectedValue(new Error('Update the owner device.'))
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Update the owner device.')
    await user.type(screen.getByRole('textbox'), 'No silent fallback')
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it.each([false, true])('recovers model loading without losing or auto-sending the draft (saved choice: %s)', async (remembered) => {
    const setup = fixture()
    if (remembered) saveModelPreference(setup.target.owner.clientId, 'copilotcli', { id: 'gpt-6' })
    vi.mocked(setup.bridge.models).mockRejectedValue(new Error('The owner model catalog is unavailable.'))
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const alert = await screen.findByRole('alert')
    expect(alert.closest('form')).toBe(screen.getByRole('textbox').closest('form'))
    expect(screen.getByRole('option', { name: 'Models unavailable' })).toBeInTheDocument()
    await user.type(screen.getByRole('textbox'), 'Keep the draft while retrying')
    vi.mocked(setup.bridge.models).mockResolvedValue([{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli' }])
    await user.click(screen.getByRole('button', { name: 'Retry loading models' }))
    await screen.findByRole('option', { name: 'GPT-6' })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue('Keep the draft while retrying')
    expect(setup.bridge.send).not.toHaveBeenCalled()
    expect(screen.getByRole('combobox')).toHaveValue(remembered ? 'gpt-6' : '')
    if (!remembered) await user.selectOptions(screen.getByRole('combobox'), 'gpt-6')
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Send to Agent Host' }))
    expect(setup.bridge.send).toHaveBeenCalledExactlyOnceWith(setup.target, expect.any(String), 'Keep the draft while retrying', undefined, { id: 'gpt-6' })
  })

  it('blocks a selection removed from the catalog instead of switching to another model', async () => {
    const setup = fixture()
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'GPT-6' })
    await user.selectOptions(screen.getByRole('combobox'), 'gpt-6')
    await user.type(screen.getByRole('textbox'), 'Keep this unsent prompt')
    vi.mocked(setup.bridge.models).mockResolvedValue([{ id: 'owner-model', name: 'Owner model', provider: 'copilotcli' }])
    await user.click(screen.getByRole('button', { name: 'Reconnect Agent Host' }))
    await screen.findByRole('option', { name: 'Owner model' })
    expect(screen.getByRole('combobox')).toHaveValue('gpt-6')
    expect(screen.getByRole('option', { name: 'gpt-6 (unavailable)' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    expect(screen.getByRole('textbox')).toHaveValue('Keep this unsent prompt')
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('shows incremental Markdown, preserves the draft and cancels only the selected active turn', async () => {
    const setup = fixture()
    const user = userEvent.setup()
    const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByText('Same original Host chat')
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Keep my next question')
    setup.view.chat!.activeTurn = { id: 'running-turn', startedAt: '', message: { text: 'Original request', origin: { kind: 'user' as NonNullable<ChatState['activeTurn']>['message']['origin']['kind'] } }, responseParts: [{ kind: 'markdown', id: 'answer', content: '**Live** response' }], usage: undefined } as ChatState['activeTurn']
    setup.view.canSend = false
    act(() => setup.emit())
    expect(await screen.findByText('Live')).toHaveProperty('tagName', 'STRONG')
    expect(screen.getByRole('textbox')).toHaveValue('Keep my next question')
    await user.click(screen.getByRole('button', { name: 'Stop Agent Host response' }))
    expect(setup.bridge.cancel).toHaveBeenCalledExactlyOnceWith(setup.target, 'running-turn')
    setup.view.readOnly = true
    act(() => setup.emit())
    expect(screen.getByRole('button', { name: 'Stop Agent Host response' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Reconnect Agent Host' }))
    await waitFor(() => expect(setup.bridge.watch).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('textbox')).toHaveValue('Keep my next question')
    expect(setup.bridge.send).not.toHaveBeenCalled()
    rendered.unmount()
    await waitFor(() => expect(setup.bridge.unwatch).toHaveBeenCalledTimes(2))
  })

  it('keeps pasted images without a picker after interrupted delivery and never resends on reconnect or a late confirmation', async () => {
    const setup = fixture()
    vi.mocked(setup.bridge.send).mockRejectedValue(new Error('Delivery outcome unknown.'))
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByText('Same original Host chat')
    expect(screen.queryByRole('button', { name: 'Attach images' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Image files')).not.toBeInTheDocument()
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), await screen.findByRole('option', { name: 'GPT-6' }))
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
    const file = new File([Uint8Array.from(atob(data), (character) => character.charCodeAt(0))], 'Screenshot.png', { type: 'image/png' })
    fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }], getData: () => '' } })
    await screen.findByRole('img', { name: file.name })
    await user.click(screen.getByRole('button', { name: 'Send to Agent Host' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Delivery outcome unknown.')
    expect(screen.getByRole('img', { name: file.name })).toBeInTheDocument()
    const command = vi.mocked(setup.bridge.send).mock.calls[0]
    expect(command).toEqual([setup.target, expect.any(String), '', [{ id: expect.any(String), name: file.name, mimeType: file.type, data }], { id: 'gpt-6' }])
    setup.view.state = 'offline'
    setup.view.canSend = false
    setup.view.pendingTurn = { id: command[1], state: 'uncertain' }
    act(() => setup.emit())
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Reconnect Agent Host' }))
    await waitFor(() => expect(setup.bridge.watch).toHaveBeenCalledTimes(2))
    expect(setup.bridge.send).toHaveBeenCalledOnce()
    await user.type(screen.getByRole('textbox'), 'Do not clear this later draft')
    setup.view.chat!.turns = [{ id: command[1], message: { text: '', origin: { kind: 'user' } }, responseParts: [], state: 'complete', usage: undefined }] as ChatState['turns']
    setup.view.pendingTurn = undefined
    setup.view.state = 'connected'
    setup.view.canSend = true
    act(() => setup.emit())
    await waitFor(() => expect(screen.queryByRole('button', { name: `Remove ${file.name}` })).not.toBeInTheDocument())
    expect(screen.getByRole('textbox')).toHaveValue('Do not clear this later draft')
    expect(setup.bridge.send).toHaveBeenCalledOnce()
  })

  it('renders bounded terminal output as inert text and retains exact tool status', async () => {
    const setup = fixture()
    const terminal = 'ahp-terminal:/original-terminal'
    setup.view.chat!.activeTurn = { id: 'turn', startedAt: '', message: { text: 'Run checks', origin: { kind: 'user' } }, responseParts: [{ kind: 'toolCall', toolCall: { toolCallId: 'tool', toolName: 'terminal', displayName: 'Run tests', status: 'running', content: [{ type: 'terminal', resource: terminal, title: 'Tests' }] } }], usage: undefined } as ChatState['activeTurn']
    setup.view.terminals[terminal] = { title: 'Tests', content: [{ type: 'unclassified', value: '\u001b[32mPASS\u001b[0m\n<script>not executable</script>' }], lifecycle: { status: 'running' }, claim: { kind: 'session', session: setup.target.sessionId, chat: setup.target.chatId } } as AgentHostView['terminals'][string]
    const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const output = await screen.findByLabelText('Tests on Owner-B')
    expect(output).toHaveTextContent('PASS')
    expect(output).toHaveTextContent('<script>not executable</script>')
    expect(output.textContent).not.toContain('\u001b')
    expect(rendered.container.querySelector('script')).toBeNull()
    expect(within(screen.getByRole('log')).getByText('Run tests')).toBeInTheDocument()
  })

  it('loads historical output only when expanded, deduplicates repeated resources and releases on collapse', async () => {
    const setup = fixture()
    const resource = 'ahp-terminal:/previous-command'
    historicalOutput(setup.view, resource, true)
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByText('Previous command')
    expect(setup.bridge.terminal).not.toHaveBeenCalled()
    await user.click(screen.getByText('Previous command'))
    await waitFor(() => expect(setup.bridge.terminal).toHaveBeenCalledOnce())
    expect(setup.bridge.terminal).toHaveBeenCalledWith(expect.any(String), resource, expect.any(String))
    setup.view.terminals[resource] = { title: 'Historical output', content: [{ type: 'unclassified', value: 'Full output <script>inert</script>' }],
      lifecycle: { status: 'exited' }, claim: { kind: 'session', session: setup.target.sessionId, chat: setup.target.chatId } } as AgentHostView['terminals'][string]
    act(() => setup.emit())
    await waitFor(() => expect(screen.getAllByLabelText('Historical output on Owner-B')).toHaveLength(2))
    expect(screen.getAllByLabelText('Historical output on Owner-B')[0]).toHaveTextContent('Full output <script>inert</script>')
    expect(document.querySelector('script')).toBeNull()
    await user.click(screen.getByText('Previous command'))
    await waitFor(() => expect(setup.bridge.releaseTerminal).toHaveBeenCalledOnce())
    expect(setup.bridge.releaseTerminal).toHaveBeenCalledWith(expect.any(String), resource, vi.mocked(setup.bridge.terminal).mock.calls[0][2])
  })

  it('shows the preview and a failed state until the user explicitly retries the terminal', async () => {
    const setup = fixture()
    const resource = 'ahp-terminal:/failed-command'
    historicalOutput(setup.view, resource)
    vi.mocked(setup.bridge.terminal).mockRejectedValueOnce(new Error('The owner Host could not load this terminal output. Retry manually.'))
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await user.click(await screen.findByText('Previous command'))
    await screen.findByRole('alert', { name: '' })
    expect(screen.getByLabelText('Historical output on Owner-B')).toHaveTextContent('Preview before loading')
    expect(screen.getByText('Preview only - full terminal output has not loaded.')).toBeInTheDocument()
    act(() => { setup.emit(); setup.emit() })
    expect(setup.bridge.terminal).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'Retry terminal output' }))
    await waitFor(() => expect(setup.bridge.terminal).toHaveBeenCalledTimes(2))
    expect(setup.bridge.terminal).toHaveBeenLastCalledWith(expect.any(String), resource, vi.mocked(setup.bridge.terminal).mock.calls[0][2], true)
    setup.view.terminals[resource] = { title: 'Historical output', content: [{ type: 'unclassified', value: 'Loaded on retry' }],
      lifecycle: { status: 'exited' }, claim: { kind: 'session', session: setup.target.sessionId, chat: setup.target.chatId } } as AgentHostView['terminals'][string]
    act(() => setup.emit())
    await waitFor(() => expect(screen.getByLabelText('Historical output on Owner-B')).toHaveTextContent('Loaded on retry'))
    expect(screen.queryByText('Preview only - full terminal output has not loaded.')).not.toBeInTheDocument()
  })

  it('does not automatically retry historical output after reconnect', async () => {
    const setup = fixture()
    const resource = 'ahp-terminal:/reconnect-command'
    historicalOutput(setup.view, resource)
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await user.click(await screen.findByText('Previous command'))
    await waitFor(() => expect(setup.bridge.terminal).toHaveBeenCalledOnce())
    setup.view.terminals[resource] = { title: 'Historical output', content: [{ type: 'unclassified', value: 'Old output' }],
      lifecycle: { status: 'exited' }, claim: { kind: 'session', session: setup.target.sessionId, chat: setup.target.chatId } } as AgentHostView['terminals'][string]
    act(() => setup.emit())
    act(() => {
      setup.view.state = 'offline'
      setup.view.terminals = {}
      setup.emit()
    })
    act(() => { setup.view.state = 'connected'; setup.emit() })
    expect(setup.bridge.terminal).toHaveBeenCalledOnce()
    await screen.findByText('Terminal output was not restored after reconnect.')
    await user.click(screen.getByRole('button', { name: 'Retry terminal output' }))
    expect(setup.bridge.terminal).toHaveBeenLastCalledWith(expect.any(String), resource, expect.any(String), true)
  })

  it('keeps an uncertain draft blocked until an explicit original-chat review and acknowledgement', async () => {
    const setup = fixture()
    const turnId = crypto.randomUUID()
    setup.view.pendingTurn = { id: turnId, state: 'uncertain' }
    setup.view.canSend = false
    vi.mocked(setup.bridge.resolveDelivery).mockImplementation(async (_target, _id, action) => action === 'abandon' ? 'abandoned' : 'not-found')
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByRole('combobox', { name: 'Agent Host model' })).toBeDisabled()
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Keep this new draft')
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Abandon this attempt and unlock sending' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Check original chat for this turn' }))
    await waitFor(() => expect(setup.bridge.resolveDelivery).toHaveBeenCalledExactlyOnceWith(setup.target, turnId, 'check', undefined))
    expect(await screen.findByText(/This turn is not in the current Host snapshot/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Abandon this attempt and unlock sending' })).toBeDisabled()
    expect(setup.bridge.send).not.toHaveBeenCalled()
    await user.click(screen.getByRole('checkbox', { name: /I checked the original chat/ }))
    await user.click(screen.getByRole('button', { name: 'Abandon this attempt and unlock sending' }))
    await waitFor(() => expect(setup.bridge.resolveDelivery).toHaveBeenLastCalledWith(setup.target, turnId, 'abandon', true))
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep this new draft')
    expect(setup.bridge.send).not.toHaveBeenCalled()
    act(() => { setup.view.pendingTurn = undefined; setup.view.canSend = true; setup.emit() })
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), screen.getByRole('option', { name: 'GPT-6' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeEnabled())
  })

  it('does not offer abandonment after a failed review, or while the original Host is offline', async () => {
    const setup = fixture()
    setup.view.pendingTurn = { id: crypto.randomUUID(), state: 'uncertain' }
    setup.view.canSend = false
    setup.view.state = 'offline'
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const check = await screen.findByRole('button', { name: 'Check original chat for this turn' })
    expect(check).toBeDisabled()
    expect(setup.bridge.resolveDelivery).not.toHaveBeenCalled()
    act(() => { setup.view.state = 'connected'; setup.emit() })
    vi.mocked(setup.bridge.resolveDelivery).mockRejectedValueOnce(new Error('The original Host is unavailable.'))
    await user.click(check)
    await screen.findByRole('alert', { name: '' })
    expect(screen.getByText('The original Host is unavailable.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Abandon this attempt and unlock sending' })).not.toBeInTheDocument()
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('automatically clears the warning after verifying that the original chat contains the turn', async () => {
    const setup = fixture()
    setup.view.pendingTurn = { id: crypto.randomUUID(), state: 'uncertain' }
    setup.view.canSend = false
    vi.mocked(setup.bridge.resolveDelivery).mockResolvedValueOnce('confirmed')
    const user = userEvent.setup()
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await user.click(await screen.findByRole('button', { name: 'Check original chat for this turn' }))
    await waitFor(() => expect(setup.bridge.resolveDelivery).toHaveBeenCalledOnce())
    expect(screen.queryByRole('checkbox', { name: /I checked the original chat/ })).not.toBeInTheDocument()
    act(() => { setup.view.pendingTurn = undefined; setup.view.canSend = true; setup.emit() })
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Resolve uncertain delivery' })).not.toBeInTheDocument())
    expect(setup.bridge.send).not.toHaveBeenCalled()
  })

  it('reconnects and retries loading models on F5 while preserving drafts and ignoring modified, repeat, inactive, or modal events', async () => {
    const setup = fixture()
    vi.mocked(setup.bridge.models).mockRejectedValue(new Error('The owner model catalog is unavailable.'))
    const user = userEvent.setup()
    const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('The owner model catalog is unavailable.')
    expect(screen.getByRole('button', { name: 'Reconnect Agent Host' })).toHaveAttribute('title', 'Reconnect Agent Host (F5)')
    expect(screen.getByRole('button', { name: 'Retry loading models' })).toHaveAttribute('title', 'Retry loading models (F5)')

    const composer = screen.getByRole('textbox', { name: 'Message Agent Host' })
    await user.type(composer, 'Keep this draft across F5')
    const initialModelCalls = vi.mocked(setup.bridge.models).mock.calls.length
    vi.mocked(setup.bridge.models).mockResolvedValue([{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli' }])

    for (const ignored of [
      { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { metaKey: true }, { repeat: true }, { isComposing: true },
    ]) {
      expect(fireEvent.keyDown(composer, { key: 'F5', ...ignored })).toBe(true)
    }
    expect(setup.bridge.watch).toHaveBeenCalledOnce()
    expect(setup.bridge.models).toHaveBeenCalledTimes(initialModelCalls)

    expect(fireEvent.keyDown(composer, { key: 'F5' })).toBe(false)
    await screen.findByRole('option', { name: 'GPT-6' })
    expect(setup.bridge.watch).toHaveBeenCalledTimes(2)
    expect(setup.bridge.models).toHaveBeenCalledTimes(initialModelCalls + 1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(composer).toHaveValue('Keep this draft across F5')
    expect(setup.bridge.send).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Chat details' }))
    expect(screen.getByRole('dialog', { name: 'Chat details' })).toBeInTheDocument()
    expect(fireEvent.keyDown(window, { key: 'F5' })).toBe(true)
    expect(setup.bridge.watch).toHaveBeenCalledTimes(2)
    await user.click(screen.getByRole('button', { name: 'Close Chat details' }))

    rendered.rerender(<AgentHostPanel task={demoTasks[1]} target={setup.target} active={false} onDetach={vi.fn()} onClose={vi.fn()} />)
    expect(fireEvent.keyDown(window, { key: 'F5' })).toBe(true)
    expect(setup.bridge.watch).toHaveBeenCalledTimes(2)
    expect(setup.bridge.models).toHaveBeenCalledTimes(initialModelCalls + 1)
  })

  it('skips completed-turn re-renders and duplicate model fetches when switching active focus or resuming Activity visibility', async () => {
    const setup = fixture()
    responseHistory(setup.view, [
      { kind: 'markdown' as ResponsePartKind.Markdown, id: 'rich-answer', content: 'Review [Report](file:///C:/Work/report.txt) and `inlineCode`' },
    ])
    const imageSpy = vi.spyOn(messageImages, 'messageImages')
    const onDetach = vi.fn()
    const onClose = vi.fn()
    const renderInActivity = (visible: boolean, active: boolean) => (
      <Activity mode={visible ? 'visible' : 'hidden'}>
        <AgentHostPanel task={demoTasks[1]} target={setup.target} visible={visible} active={active} onDetach={onDetach} onClose={onClose} />
      </Activity>
    )

    const mounted = render(renderInActivity(true, true))
    const link = await screen.findByRole('link', { name: 'Report' })
    await screen.findByRole('option', { name: 'GPT-6' })
    const turnNode = mounted.container.querySelector('[data-turn-id="activity-turn"]')
    expect(setup.bridge.models).toHaveBeenCalledTimes(1)
    imageSpy.mockClear()

    mounted.rerender(renderInActivity(true, false))
    mounted.rerender(renderInActivity(true, true))
    expect(imageSpy).not.toHaveBeenCalled()
    expect(mounted.container.querySelector('[data-turn-id="activity-turn"]')).toBe(turnNode)
    expect(screen.getByRole('link', { name: 'Report' })).toBe(link)

    mounted.rerender(renderInActivity(false, false))
    mounted.rerender(renderInActivity(true, true))
    await waitFor(() => expect(setup.bridge.watch).toHaveBeenCalledTimes(2))
    expect(setup.bridge.models).toHaveBeenCalledTimes(1)
    expect(imageSpy).not.toHaveBeenCalled()
    expect(mounted.container.querySelector('[data-turn-id="activity-turn"]')).toBe(turnNode)
    expect(screen.getByRole('link', { name: 'Report' })).toBe(link)
    imageSpy.mockRestore()
  })

  it('renders subtle timestamps underneath User and completed Assistant messages', async () => {
    const now = new Date(2026, 10, 23, 21, 10, 0).getTime()
    const todayStart = new Date(2026, 10, 23, 21, 2, 18).toISOString()
    const prevDayStart = new Date(2026, 10, 22, 18, 28, 40).toISOString()

    const completedToday = formatTurnTimestamps({ startedAt: todayStart, duration: 14_200 }, false, now)
    expect(completedToday.user?.short).toBe('21:02')
    expect(completedToday.assistant?.short).toBe('21:02')
    expect(completedToday.assistant?.duration).toBe('14s')
    expect(completedToday.assistant?.tooltip).toContain('Completed')

    const prevDay = formatTurnTimestamps({ startedAt: prevDayStart, duration: 72_000 }, false, now)
    expect(prevDay.user?.short).toBe('Nov 22, 18:28')
    expect(prevDay.assistant?.short).toBe('Nov 22, 18:29')
    expect(prevDay.assistant?.duration).toBe('1m 12s')

    const setup = fixture()
    setup.view.chat!.turns = [{
      id: 'turn-done',
      startedAt: prevDayStart,
      duration: 72_000,
      state: 'complete' as TurnState.Complete,
      message: { text: 'Summarize the architecture', origin: { kind: MessageKind.User } },
      responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'done-md', content: 'All modules are isolated.' }],
      usage: undefined,
    }]
    setup.view.chat!.activeTurn = {
      id: 'turn-live',
      startedAt: todayStart,
      message: { text: 'Run verification now', origin: { kind: MessageKind.User } },
      responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'live-md', content: 'Checking...' }],
      usage: undefined,
    }

    const rendered = render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByText('All modules are isolated.')

    const doneTurn = rendered.container.querySelector('[data-turn-id="turn-done"]')!
    expect(doneTurn.querySelector('.message-turn-meta-user time')).not.toBeNull()
    expect(doneTurn.querySelector('.message-turn-meta-assistant time')).not.toBeNull()
    expect(doneTurn.querySelector('.message-turn-duration')?.textContent).toContain('1m 12s')

    const liveTurn = rendered.container.querySelector('[data-turn-id="turn-live"]')!
    expect(liveTurn.querySelector('.message-turn-meta-user time')).not.toBeNull()
    expect(liveTurn.querySelector('.message-turn-meta-assistant')).toBeNull()
  })

  it('renders clean turn headers with friendly user display name, alias-only machine badges, and compact model/config pill', async () => {
    const setup = fixture()
    const git = gitSyncUiFixture()
    window.remoteVSCode = git.remote
    const senderClientId = crypto.randomUUID()
    setup.target.owner.machineName = 'CPC-lianc-L5CN7'
    setup.view.target = setup.target
    git.setStatus({
      ...git.getStatus(),
      machineAliases: {
        [setup.target.owner.clientId]: 'Runner3',
        [senderClientId]: 'Surface',
      },
    })
    setup.view.chat!.turns = [{
      id: 'turn-clean-header',
      startedAt: '2026-11-24T02:04:00.000Z',
      duration: 9_400,
      state: 'complete' as TurnState.Complete,
      message: {
        text: 'Redesign the turn headers cleanly.',
        origin: { kind: MessageKind.User },
        model: { id: 'gemini-4-carbon', config: { reasoningEffort: 'high', contextSize: 936000 } },
        _meta: { taskcontinuumActor: { clientId: senderClientId, username: 'lianc', machineName: 'lianc-surface' } },
      },
      responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'clean-md', content: 'Updated the turn headers.' }],
      usage: undefined,
    }]

    render(
      <UserProfileContext.Provider value={{
        clientId: senderClientId,
        loginUsername: 'lianc',
        displayName: 'Leon',
        customDisplayName: '',
        effectiveDisplayName: 'Leon',
        setCustomDisplayName: vi.fn(),
      }}>
        <MachineAliasesProvider workspaceId="workspace">
          <AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />
        </MachineAliasesProvider>
      </UserProfileContext.Provider>,
    )

    const log = await screen.findByRole('log')
    await within(log).findByText('Updated the turn headers.')
    expect(within(log).getByText('Leon')).toHaveAttribute('title', 'lianc')
    expect(within(log).queryByText('lianc')).not.toBeInTheDocument()
    expect(within(log).getByText('Surface')).toHaveAttribute('title', 'lianc-surface')
    expect(within(log).getByText('Runner3')).toHaveAttribute('title', 'CPC-lianc-L5CN7')
    expect(within(log).queryByText(/CPC-lianc-L5CN7|lianc-surface/)).not.toBeInTheDocument()
    expect(within(log).getByText('gemini-4-carbon')).toBeInTheDocument()
    expect(within(log).getByText('High · 936K')).toBeInTheDocument()
    expect(within(log).queryByText(/Requested model:|Requested config:/)).not.toBeInTheDocument()
  })

  it('isolates IME typing and unchanged alias polls from transcript re-renders, clears immediately on Enter, and restores failed sends without losing follow-up input', async () => {
    const setup = fixture()
    const git = gitSyncUiFixture()
    window.remoteVSCode = git.remote
    git.setStatus({
      ...git.getStatus(),
      machineAliases: { [setup.target.owner.clientId]: 'Studio' },
    })
    responseHistory(setup.view, [
      { kind: 'markdown' as ResponsePartKind.Markdown, id: 'existing-md', content: 'Existing conversation turn' },
    ])

    const imageSpy = vi.spyOn(messageImages, 'messageImages')
    const onDraftChange = vi.fn()
    const user = userEvent.setup()
    let commits = 0

    render(
      <Profiler id="panel" onRender={() => { commits += 1 }}>
        <UserProfileContext.Provider value={{
          clientId: git.getStatus().localDevice?.deviceId,
          loginUsername: 'lianc',
          displayName: 'Liang Chen',
          customDisplayName: '',
          effectiveDisplayName: 'Liang Chen',
          setCustomDisplayName: vi.fn(),
        }}>
          <MachineAliasesProvider workspaceId="workspace">
            <AgentHostPanel
              task={demoTasks[1]}
              target={setup.target}
              onDraftChange={onDraftChange}
              onDetach={vi.fn()}
              onClose={vi.fn()}
            />
          </MachineAliasesProvider>
        </UserProfileContext.Provider>
      </Profiler>,
    )

    const log = await screen.findByRole('log')
    await within(log).findByText('Existing conversation turn')
    const modelCombo = await screen.findByRole('combobox', { name: 'Agent Host model' })
    await user.selectOptions(modelCombo, await screen.findByRole('option', { name: 'GPT-6' }))

    imageSpy.mockClear()
    onDraftChange.mockClear()
    commits = 0

    const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message Agent Host' })

    // 1. Simulate Chinese IME composition ("a's'da" -> "安师大"):
    //    First non-empty char flips hasText (1 tiny leaf commit); all subsequent keystrokes trigger ZERO React commits!
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'a' } })
    expect(commits).toBe(1)
    commits = 0
    for (const partial of ["a's", "a's'd", "a's'da", '安师大', '安师大测试']) {
      fireEvent.change(input, { target: { value: partial } })
    }
    expect(commits).toBe(0)
    expect(onDraftChange).not.toHaveBeenCalled()
    expect(imageSpy).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '安师大测试消息' } })
    fireEvent.compositionEnd(input, { currentTarget: { value: '安师大测试消息' } })
    expect(commits).toBe(0)
    expect(onDraftChange).toHaveBeenCalledExactlyOnceWith('安师大测试消息')
    expect(imageSpy).not.toHaveBeenCalled()

    // 2. Streaming delta view with turnsOmitted=true retains history in O(1) without touching completed turns or input
    setup.view.chat = { ...setup.view.chat!, turnsRevision: 'rev-1' }
    act(() => setup.emit())
    imageSpy.mockClear()
    setup.view.chat = {
      ...setup.view.chat!,
      turns: [],
      turnsRevision: 'rev-1',
      turnsOmitted: true,
      activeTurn: {
        id: 'turn-streaming-delta',
        startedAt: '2026-12-09T03:00:00.000Z',
        message: { text: 'Streaming check', origin: { kind: MessageKind.User } },
        responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'delta-md', content: 'Live chunk 1' }],
        usage: undefined,
      },
    }
    act(() => setup.emit())
    expect(within(log).getByText('Existing conversation turn')).toBeInTheDocument()
    expect(within(log).getByText('Live chunk 1')).toBeInTheDocument()
    expect(input).toHaveValue('安师大测试消息')

    // Restore clean idle view for subsequent send assertions
    setup.view.chat = {
      ...setup.view.chat!,
      turns: [{
        id: 'activity-turn',
        startedAt: '',
        state: 'complete' as TurnState.Complete,
        message: { text: 'Original prompt', origin: { kind: MessageKind.User } },
        responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'existing-md', content: 'Existing conversation turn' }],
        usage: undefined,
      }],
      turnsRevision: 'rev-2',
      turnsOmitted: false,
      activeTurn: undefined,
    }
    setup.view.canSend = true
    act(() => setup.emit())
    imageSpy.mockClear()

    // 2. Fresh IPC status objects with identical machineAliases do not bust ChatTurnItem memo
    git.setStatus({
      ...git.getStatus(),
      machineAliases: { [setup.target.owner.clientId]: 'Studio' },
    })
    await act(async () => git.notify())
    expect(imageSpy).not.toHaveBeenCalled()

    // 3. Pressing Enter clears composer in 0ms, shows optimistic outgoing bubble, and keeps model picker enabled
    let rejectSend!: (reason?: unknown) => void
    vi.mocked(setup.bridge.send).mockImplementationOnce(() => new Promise<void>((_, reject) => {
      rejectSend = reject
    }))

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(setup.bridge.send).toHaveBeenCalledOnce()
    expect(input).toHaveValue('')
    expect(modelCombo).toBeEnabled()
    const optimisticTurn = log.querySelector('[data-optimistic-turn="true"]') as HTMLElement
    expect(optimisticTurn).not.toBeNull()
    expect(within(optimisticTurn).getByText('Liang Chen')).toBeInTheDocument()
    expect(within(optimisticTurn).getByText('安师大测试消息')).toBeInTheDocument()
    expect(within(optimisticTurn).getByText('Sending…')).toBeInTheDocument()

    // User immediately types a follow-up draft while previous send is still in flight
    fireEvent.change(input, { target: { value: '下一句补充' } })
    expect(input).toHaveValue('下一句补充')

    // If the in-flight send fails, the failed draft is restored without discarding the newly typed text
    await act(async () => {
      rejectSend(new Error('Network link dropped.'))
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('Network link dropped.')
    expect(within(log).queryByText('Sending…')).not.toBeInTheDocument()
    expect(input).toHaveValue('安师大测试消息\n下一句补充')

    imageSpy.mockRestore()
  })

  it('scrolls to the bottom on Enter (both when submitting and when empty) without async scroll-growth races cancelling follow mode', async () => {
    const setup = fixture()
    saveModelPreference(setup.target.owner.clientId, 'copilotcli', { id: 'gpt-6' })
    render(<AgentHostPanel task={demoTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'GPT-6' })

    const log = screen.getByRole('log') as HTMLDivElement
    let currentScrollHeight = 2000
    let currentScrollTop = 1400
    Object.defineProperty(log, 'clientWidth', { configurable: true, get: () => 600 })
    Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => 600 })
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => currentScrollHeight })
    Object.defineProperty(log, 'scrollTop', {
      configurable: true,
      get: () => currentScrollTop,
      set: (v: number) => { currentScrollTop = Math.min(v, Math.max(0, currentScrollHeight - 600)) },
    })
    act(() => { window.dispatchEvent(new Event('resize')) })
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)) })

    // Simulate user scrolling up in history, then a new turn arrives -> "New activity below" pill appears!
    currentScrollTop = 200
    fireEvent.scroll(log)
    setup.view.chat!.activeTurn = {
      id: 'active-1',
      startedAt: '',
      message: { text: 'Streaming work', origin: { kind: 'user' } },
      responseParts: [{ kind: 'markdown', id: 'm1', content: 'Thinking...' }],
      usage: undefined,
    } as ChatState['activeTurn']
    act(() => setup.emit())
    expect(await screen.findByRole('button', { name: 'New activity below' })).toBeInTheDocument()

    const input = screen.getByRole('textbox', { name: 'Message Agent Host' })

    // 1. Pressing Enter in an empty composer jumps to the bottom and clears "New activity below" without sending!
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(setup.bridge.send).not.toHaveBeenCalled()
    expect(currentScrollTop).toBe(1400)
    expect(screen.queryByRole('button', { name: 'New activity below' })).not.toBeInTheDocument()

    // 2. Scroll up again, type a queued message, press Enter while scrollHeight grows asynchronously before onScroll fires!
    currentScrollTop = 150
    fireEvent.scroll(log)
    setup.view.chat!.activeTurn = {
      id: 'active-2',
      startedAt: '',
      message: { text: 'Second turn', origin: { kind: 'user' } },
      responseParts: [{ kind: 'markdown', id: 'm2', content: 'More output...' }],
      usage: undefined,
    } as ChatState['activeTurn']
    act(() => setup.emit())
    expect(await screen.findByRole('button', { name: 'New activity below' })).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '排队下一句' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    // Simulate content-visibility / optimistic bubble expanding scrollHeight by +350px right as async scroll event fires:
    currentScrollHeight = 2350
    fireEvent.scroll(log)
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })

    // Follow mode was NOT cancelled by the scrollHeight growth race — it settled all the way to the new bottom!
    expect(currentScrollTop).toBe(1750)
    expect(screen.queryByRole('button', { name: 'New activity below' })).not.toBeInTheDocument()
  })

  it('warms same-owner model catalog in 0ms, stages Enter during Connecting... with auto-dispatch when ready, and safely restores composer if read-only', async () => {
    // 1. Session 1 populates warm model catalog for (owner, copilotcli):
    const sharedOwner = { clientId: crypto.randomUUID(), machineName: 'Remote-DevBox' }
    const setup1 = fixture()
    setup1.target.owner = sharedOwner
    setup1.view.target.owner = sharedOwner
    setup1.view.provider = 'copilotcli'
    saveModelPreference(sharedOwner.clientId, 'copilotcli', { id: 'gpt-6' })

    const view1 = render(<AgentHostPanel task={demoTasks[1]} target={setup1.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByRole('option', { name: 'GPT-6' })
    view1.unmount()

    // 2. Switch to sibling Session 2 on the SAME remote owner while watch() is still Connecting... and models() hasn't resolved yet:
    const setup2 = fixture()
    setup2.target.sessionId = 'ahp-session:/sibling-2'
    setup2.target.chatId = 'ahp-chat:/sibling-2/main'
    setup2.target.owner = sharedOwner
    setup2.view.target = structuredClone(setup2.target)
    setup2.view.provider = 'copilotcli'
    setup2.view.state = 'connecting'
    setup2.view.canSend = false
    setup2.view.chat = { resource: setup2.target.chatId, title: 'Cached sibling chat', modifiedAt: '', status: 1, turns: [] }

    let resolveModels2!: (models: Awaited<ReturnType<AgentHostBridge['models']>>) => void
    vi.mocked(setup2.bridge.models).mockImplementation(
      () => new Promise((resolve) => { resolveModels2 = resolve }),
    )

    const view2 = render(<AgentHostPanel task={demoTasks[1]} target={setup2.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await waitFor(() => expect(setup2.bridge.watch).toHaveBeenCalledOnce())

    // Warm model catalog immediately populates GPT-6 option BEFORE setup2.bridge.models resolves!
    expect(screen.getByRole('option', { name: 'GPT-6' })).toBeInTheDocument()
    // Meanwhile Send button stays disabled while connecting (preserving button contract):
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()

    // User types a prompt and hits Enter while still Connecting...:
    const input2 = screen.getByRole('textbox', { name: 'Message Agent Host' })
    fireEvent.change(input2, { target: { value: '连接后立刻执行诊断' } })
    fireEvent.keyDown(input2, { key: 'Enter' })

    // Composer clears in 0ms and optimistic bubble shows "Connecting & sending…", without premature bridge.send:
    expect(input2).toHaveValue('')
    expect(setup2.bridge.send).not.toHaveBeenCalled()
    const log2 = screen.getByRole('log')
    expect(within(log2).getByText('连接后立刻执行诊断')).toBeInTheDocument()
    expect(within(log2).getByText('Connecting & sending…')).toBeInTheDocument()

    // Now remote connection finishes and authoritative models resolve -> staged prompt dispatches automatically!
    await act(async () => {
      setup2.view.state = 'connected'
      setup2.view.canSend = true
      setup2.view.readOnly = false
      setup2.emit()
      resolveModels2([{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli' }])
    })
    await waitFor(() => expect(setup2.bridge.send).toHaveBeenCalledOnce())
    expect(setup2.bridge.send).toHaveBeenCalledWith(
      setup2.target,
      expect.any(String),
      '连接后立刻执行诊断',
      undefined,
      { id: 'gpt-6' },
    )
    view2.unmount()

    // 3. Safety rollback: if Session 3 connects as readOnly, staged Enter NEVER sends and restores draft intact!
    const setup3 = fixture()
    setup3.target.sessionId = 'ahp-session:/sibling-readonly'
    setup3.target.chatId = 'ahp-chat:/sibling-readonly/main'
    setup3.target.owner = sharedOwner
    setup3.view.target = structuredClone(setup3.target)
    setup3.view.provider = 'copilotcli'
    setup3.view.state = 'connecting'
    setup3.view.canSend = false
    setup3.view.chat = { resource: setup3.target.chatId, title: 'Read-only chat', modifiedAt: '', status: 1, turns: [] }

    render(<AgentHostPanel task={demoTasks[1]} target={setup3.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await waitFor(() => expect(setup3.bridge.watch).toHaveBeenCalledOnce())

    const input3 = screen.getByRole('textbox', { name: 'Message Agent Host' })
    fireEvent.change(input3, { target: { value: '只读会话草稿不能丢' } })
    fireEvent.keyDown(input3, { key: 'Enter' })
    expect(input3).toHaveValue('')

    await act(async () => {
      setup3.view.state = 'connected'
      setup3.view.canSend = false
      setup3.view.readOnly = true
      setup3.emit()
    })

    await waitFor(() => expect(input3).toHaveValue('只读会话草稿不能丢'))
    expect(setup3.bridge.send).not.toHaveBeenCalled()
    expect(await screen.findByRole('alert')).toHaveTextContent('read-only')
  })
})