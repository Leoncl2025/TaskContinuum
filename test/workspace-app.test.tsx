import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from '../src/renderer/App'
import { fixtureTasks } from './task-fixture'
import { workspaceBridgeFixture } from './workspace-ui-fixture'
import type { WorkspaceBridge, WorkspaceSnapshot, WorkspaceState } from '../src/shared/workspace'
import { taskSessionLinks } from '../src/shared/sessionBindings'
import type { SessionLinksSnapshot } from '../src/shared/sessionBindings'
import type { AgentHostBridge, AgentHostSession, AgentHostTarget, AgentHostView } from '../src/shared/agentHost'
import type { AgentHostCreation, AgentHostWorker } from '../src/shared/agentHostCreation'
import { agentHostTargetFixture } from './immutable-bindings-fixture'
import { gitSyncUiFixture } from './remote-config-ui-fixture'
import { sessionBindingKey } from '../src/renderer/chat/sessionBindings'
import * as taskViewer from '../src/renderer/components/TaskViewer'

afterEach(() => { delete window.workspace; delete window.agentHost; delete window.remoteVSCode; vi.unstubAllGlobals(); vi.restoreAllMocks() })

function fixtures() {
  const first: WorkspaceSnapshot = { id: 'workspace-one', name: 'TaskContinuum-ad', title: 'Task Continuum', root: 'Q:\\src\\Projects\\TaskContinuum-ad', tasks: [{ ...fixtureTasks[1], title: 'Actual UI task', status: 'done', documents: { requirements: '# Actual requirements\n\nSaved in the first workspace.', plan: '# Actual plan\n\nA persisted plan.', checklist: null } }], warnings: [], loadedAt: '2026-09-06T00:00:00Z' }
  const second: WorkspaceSnapshot = { ...first, id: 'workspace-two', name: 'Other-ad', root: 'Q:\\src\\Projects\\Other-ad', tasks: [{ ...first.tasks[0], title: 'Different task with same ID', status: 'blocked' }] }
  let state: WorkspaceState = { current: null, recent: [first, second] }
  const repository: Record<string, SessionLinksSnapshot> = {}
  let revision = 0
  const bridge: WorkspaceBridge = {
    ...workspaceBridgeFixture(),
    getState: vi.fn(async () => state),
    openFolder: vi.fn(async () => { state = { ...state, current: first }; return state }),
    openRecent: vi.fn(async (id) => { state = { ...state, current: id === first.id ? first : second }; return state }),
    refresh: vi.fn(async () => state),
    closeWorkspace: vi.fn(async () => { state = { ...state, current: null }; return state }),
    getSessionLinks: vi.fn(async (id) => repository[id] ?? { document: { schemaVersion: '2.1', bindings: {} }, revision: null }),
    updateSessionLink: vi.fn(async (request) => {
      if (request.expectedRevision !== (repository[request.workspaceId]?.revision ?? null)) throw new Error('Workspace session links changed.')
      const current = repository[request.workspaceId]?.document.bindings ?? {}
      const bindings = Object.fromEntries(Object.keys(current).map((taskId) => [taskId, [...taskSessionLinks(current, taskId)]]))
      if (request.sessionId === null) {
        if (!request.detachTarget) throw new Error('An exact detach target is required.')
        const remaining = (bindings[request.taskId] ?? []).filter((link) =>
          link.sessionId !== request.detachTarget!.sessionId
          || link.chatId !== request.detachTarget!.chatId
          || link.owner.clientId !== request.detachTarget!.owner.clientId)
        if (remaining.length) bindings[request.taskId] = remaining
        else delete bindings[request.taskId]
      } else {
        if (!request.agentHost || !request.owner) throw new Error('An owned Agent Host target is required.')
        const link = { provider: 'agent-host' as const, ...request.agentHost, sessionId: request.sessionId, owner: request.owner }
        bindings[request.taskId] = [...(bindings[request.taskId] ?? []).filter((item) =>
          item.sessionId !== link.sessionId || item.owner.clientId !== link.owner.clientId), link]
      }
      return repository[request.workspaceId] = { document: { schemaVersion: '2.1', bindings }, revision: (++revision).toString(16).padStart(64, '0') }
    }),
  }
  window.workspace = bridge
  return { bridge, first, second, repository }
}

function creationFixture() {
  const workspace = fixtures()
  const owner = { clientId: crypto.randomUUID(), machineName: 'Creation-worker' }
  const target = { sessionId: 'ahp-session:/new-chat', chatId: 'ahp-chat:/new-chat/main', owner }
  const session: AgentHostSession = { ...target, title: 'Created chat', provider: 'copilotcli', updatedAt: '', canSend: true }
  const worker: AgentHostWorker = { id: 'paired-worker', owner, state: 'connected', hosts: [{ hostId: 'exact-host-123', name: 'Native Host', available: true }], workspaces: [{ id: 'worker-workspace', name: 'Worker project', canSend: true, taskState: 'available', expectedRevision: 'd'.repeat(64) }] }
  const saved = new Map<string, AgentHostCreation>()
  const listeners = new Set<Parameters<AgentHostBridge['onView']>[0]>()
  const watched = new Map<string, AgentHostView>()
  const agentHost: AgentHostBridge = {
    localCreationHosts: vi.fn(async () => []), localCreations: vi.fn(async () => []),
    createLocal: vi.fn(async () => { throw new Error('No local creation in this fixture.') }),
    localCreationStatus: vi.fn(async () => { throw new Error('No local creation in this fixture.') }),
    list: vi.fn(async () => ({ sessions: [], warnings: [] })), creationWorkers: vi.fn(async () => [worker]),
    creations: vi.fn(async (taskId) => [...saved.values()].filter((operation) => operation.taskId === taskId)),
    create: vi.fn(async (request) => {
      const operation: AgentHostCreation = { ...request, state: 'ready', session }
      saved.set(request.operationId, operation)
      const current = workspace.repository[workspace.first.id]?.document.bindings ?? {}
      workspace.repository[workspace.first.id] = { document: { schemaVersion: '2.1', bindings: { ...current, [request.taskId]: [...taskSessionLinks(current, request.taskId), { provider: 'agent-host', ...target }] } }, revision: 'e'.repeat(64) }
      return operation
    }),
    creationStatus: vi.fn(async (id) => saved.get(id)!),
    bindCreation: vi.fn(async (id) => saved.get(id)!),
    abandonCreation: vi.fn(async () => { throw new Error('No creation cleanup in this fixture.') }),
    models: vi.fn(async () => [{ id: 'ui-model', name: 'UI model', provider: 'copilotcli' }]),
    watch: vi.fn(async (target: AgentHostTarget) => {
      const id = crypto.randomUUID()
      const view: AgentHostView = { target, state: 'connected', canSend: true, readOnly: false, terminals: {}, chat: { resource: target.chatId, title: 'Original Host chat', modifiedAt: '', status: 1, turns: [] } }
      watched.set(id, view)
      for (const listener of listeners) listener({ id, view })
      return id
    }),
    unwatch: vi.fn(async (id) => { watched.delete(id) }), loadHistory: vi.fn(async () => {}), terminal: vi.fn(async () => {}), releaseTerminal: vi.fn(async () => {}),
    onHistoryTransfer: vi.fn(() => () => {}),
    send: vi.fn(async () => {}), resolveDelivery: vi.fn(async () => 'not-found' as const), cancel: vi.fn(async () => {}),
    onView: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  window.agentHost = agentHost
  return { ...workspace, agentHost, target, saved }
}

function sessionShortcutFixture() {
  const setup = creationFixture()
  const sessions = [
    setup.target,
    { ...setup.target, chatId: 'ahp-chat:/second-chat' },
    agentHostTargetFixture('third-session', { clientId: crypto.randomUUID(), machineName: 'Another owner' }),
  ]
  const other = agentHostTargetFixture('other-task-session')
  setup.first.tasks.push({ ...setup.first.tasks[0], id: 'T-0003', title: 'Other task' })
  setup.repository[setup.first.id] = { document: { schemaVersion: '2.1', bindings: {
    'T-0002': sessions.map((target) => ({ provider: 'agent-host', ...target })),
    'T-0003': [{ provider: 'agent-host', ...other }],
  } }, revision: 'a'.repeat(64) }
  const key = `taskcontinuum:workbench-selection:v2:${setup.first.id}`
  localStorage.setItem(key, JSON.stringify({
    version: 2, taskId: 'T-0002', openTaskIds: ['T-0002', 'T-0003'], sessions: {},
  }))
  const selected = () => JSON.parse(localStorage.getItem(key)!).sessions['T-0002']
  return { ...setup, sessions, other, selected }
}

async function selectCreationTarget(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
  expect(screen.getByRole('complementary', { name: 'Agent Host sessions' })).toBeInTheDocument()
  expect(screen.queryByRole('dialog', { name: 'Agent Host sessions' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('tab', { name: 'Create' }))
  await screen.findByRole('option', { name: /Creation-worker/ })
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Remote worker' })).toBeEnabled())
  await user.selectOptions(screen.getByRole('combobox', { name: 'Remote worker' }), 'paired-worker')
  await user.selectOptions(screen.getByRole('combobox', { name: 'Shared worker workspace' }), 'worker-workspace')
  await user.selectOptions(screen.getByRole('combobox', { name: 'Exact Agent Host' }), 'exact-host-123')
}

describe('workspace switching in the desktop workbench', () => {
  it('updates pane geometry without rerendering task content for every native resize pixel', async () => {
    const { bridge } = fixtures()
    await bridge.openFolder()
    vi.stubGlobal('innerWidth', 1440)
    const viewer = vi.spyOn(taskViewer, 'TaskViewer')
    render(<App />)
    await screen.findByRole('tab', { name: 'Actual UI task' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Browse Agent Host sessions' })).toBeEnabled())
    expect(screen.queryByRole('complementary', { name: 'Task details' })).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true, altKey: true })
    expect(viewer).toHaveBeenCalled()
    viewer.mockClear()
    for (const width of [1439, 1438, 1437, 1200, 1100, 1001, 1500]) {
      vi.stubGlobal('innerWidth', width)
      fireEvent(window, new Event('resize'))
    }
    expect(viewer).not.toHaveBeenCalled()
    expect(screen.getByRole('separator', { name: 'Resize Explorer' })).toHaveAttribute('aria-valuenow', '258')
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
  })

  it('restores the last task and exact chat after restart without opening a default chat during link loading', async () => {
    const { first, repository, bridge, agentHost, target } = creationFixture()
    const firstChat = agentHostTargetFixture('remembered-session')
    const secondChat = { ...firstChat, chatId: 'ahp-chat:/remembered-session/second' }
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Remembered task' })
    const snapshot: SessionLinksSnapshot = {
      document: { schemaVersion: '2.1', bindings: {
        'T-0002': [{ provider: 'agent-host', ...target }],
        'T-0003': [{ provider: 'agent-host', ...firstChat }, { provider: 'agent-host', ...secondChat }],
      } }, revision: 'a'.repeat(64),
    }
    repository[first.id] = snapshot
    vi.mocked(agentHost.list).mockResolvedValue({ sessions: [
      { ...firstChat, title: 'First chat', provider: 'copilotcli', updatedAt: '', canSend: true },
      { ...secondChat, title: 'Second chat', provider: 'copilotcli', updatedAt: '', canSend: true },
    ], warnings: [] })
    const user = userEvent.setup()
    const mounted = render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await user.click(screen.getByRole('button', { name: 'Search tasks and jump back in' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Quick open' })).getByRole('button', { name: /Remembered task/ }))
    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    await user.click(await screen.findByRole('button', { name: 'Open Second chat' }))
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledWith(secondChat))
    const saved = localStorage.getItem(`taskcontinuum:workbench-selection:v2:${first.id}`)
    expect(JSON.parse(saved!)).toMatchObject({ taskId: 'T-0003', sessions: { 'T-0003': sessionBindingKey({ agentHost: secondChat }) } })
    mounted.unmount()
    vi.mocked(agentHost.watch).mockClear()
    let release!: (value: SessionLinksSnapshot) => void
    vi.mocked(bridge.getSessionLinks).mockImplementation(() => new Promise((resolve) => { release = resolve }))
    render(<App />)
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Remembered task' })).toHaveAttribute('aria-selected', 'true'))
    expect(within(screen.getByRole('tablist', { name: 'Open tasks' })).getAllByRole('tab').map((tab) => tab.textContent))
      .toEqual(['Actual UI task', 'Remembered task'])
    expect(agentHost.watch).not.toHaveBeenCalled()
    expect(localStorage.getItem(`taskcontinuum:workbench-selection:v2:${first.id}`)).toBe(saved)
    await act(async () => release(snapshot))
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledExactlyOnceWith(secondChat))
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
  })

  it.each(['owner', 'chat', 'removed'] as const)('does not replace a saved session when its %s binding no longer matches', async (change) => {
    const { first, repository, agentHost, target } = creationFixture()
    const savedKey = sessionBindingKey({ agentHost: target })
    const replacement = change === 'owner'
      ? { ...target, owner: { ...target.owner, clientId: crypto.randomUUID() } }
      : { ...target, chatId: 'ahp-chat:/replacement' }
    repository[first.id] = {
      document: { schemaVersion: '2.1', bindings: { 'T-0002': change === 'removed' ? [] : [{ provider: 'agent-host', ...replacement }] } },
      revision: 'a'.repeat(64),
    }
    localStorage.setItem(`taskcontinuum:workbench-selection:v1:${first.id}`, JSON.stringify({
      version: 1, taskId: 'T-0002', sessions: { 'T-0002': savedKey },
    }))
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    expect(await screen.findByText(/last selected session is no longer linked/)).toBeInTheDocument()
    expect(agentHost.watch).not.toHaveBeenCalled()
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
  })

  it('restores workspace-specific sessions even when the workspaces have identical task IDs', async () => {
    const { first, second, repository, agentHost, target, bridge } = creationFixture()
    const preferred = { ...target, chatId: 'ahp-chat:/preferred' }
    const other = { ...target, owner: { clientId: crypto.randomUUID(), machineName: 'Other-workspace-owner' } }
    repository[first.id] = {
      document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }, { provider: 'agent-host', ...preferred }] } },
      revision: 'a'.repeat(64),
    }
    repository[second.id] = {
      document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...other }] } },
      revision: 'b'.repeat(64),
    }
    vi.mocked(agentHost.list).mockResolvedValue({ sessions: [
      { ...target, title: 'Original selection', provider: 'copilotcli', updatedAt: '', canSend: true },
      { ...preferred, title: 'Preferred selection', provider: 'copilotcli', updatedAt: '', canSend: true },
    ], warnings: [] })
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    await user.click(await screen.findByRole('button', { name: 'Open Preferred selection' }))
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledWith(preferred))
    await user.click(screen.getByRole('button', { name: 'Tasks' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workspace' })).toBeEnabled())
    await user.selectOptions(screen.getByRole('combobox', { name: 'Workspace' }), second.id)
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledWith(other))
    vi.mocked(agentHost.watch).mockClear()
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workspace' })).toBeEnabled())
    await user.selectOptions(screen.getByRole('combobox', { name: 'Workspace' }), first.id)
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledExactlyOnceWith(preferred))
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
  })

  it('preserves a cleared session across restart even when other bindings are still present', async () => {
    const { first, repository, agentHost, target } = creationFixture()
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'a'.repeat(64) }
    localStorage.setItem(`taskcontinuum:workbench-selection:v1:${first.id}`, JSON.stringify({
      version: 1, taskId: 'T-0002', sessions: { 'T-0002': null },
    }))
    const user = userEvent.setup()
    let mounted = render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workspace' })).toBeEnabled())
    mounted.unmount()
    mounted = render(<App />)
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true'))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workspace' })).toBeEnabled())
    expect(screen.queryByRole('complementary', { name: 'Agent Host task chat' })).not.toBeInTheDocument()
    expect(screen.queryByText(/last selected session is no longer linked/)).not.toBeInTheDocument()
    expect(agentHost.watch).not.toHaveBeenCalled()
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
    mounted.unmount()
  })

  it('keeps the active chat when a different chat is unlinked while local preferences cannot be read', async () => {
    const { first, repository, agentHost, target } = creationFixture()
    const other = { ...target, chatId: 'ahp-chat:/other' }
    repository[first.id] = {
      document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }, { provider: 'agent-host', ...other }] } },
      revision: 'a'.repeat(64),
    }
    vi.mocked(agentHost.list).mockResolvedValue({ sessions: [
      { ...target, title: 'Active chat', provider: 'copilotcli', updatedAt: '', canSend: true },
      { ...other, title: 'Other chat', provider: 'copilotcli', updatedAt: '', canSend: true },
    ], warnings: [] })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage denied') })
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledExactlyOnceWith(target))
    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    await user.pointer({ target: await screen.findByRole('button', { name: 'Open Other chat' }), keys: '[MouseRight]' })
    await user.click(screen.getByRole('menuitem', { name: 'Unlink Session' }))
    await user.click(within(screen.getByRole('region', { name: 'Detach conversation' })).getByRole('button', { name: 'Detach session' }))
    await waitFor(() => expect(repository[first.id].document.bindings['T-0002']).toEqual([{ provider: 'agent-host', ...target }]))
    expect(screen.getByRole('complementary', { name: 'Agent Host task chat' })).toBeInTheDocument()
    expect(agentHost.watch).toHaveBeenCalledExactlyOnceWith(target)
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
  })

  it('retains a remembered offline chat while preserving owner authorization checks', async () => {
    const { first, repository, agentHost, target, bridge } = creationFixture()
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'a'.repeat(64) }
    localStorage.setItem(`taskcontinuum:workbench-selection:v1:${first.id}`, JSON.stringify({
      version: 1, taskId: 'T-0002', sessions: { 'T-0002': sessionBindingKey({ agentHost: target }) },
    }))
    vi.mocked(agentHost.watch).mockRejectedValue(new Error('Owner authorization is required.'))
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Owner authorization is required.')
    expect(agentHost.watch).toHaveBeenCalledExactlyOnceWith(target)
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
  })

  it('restores ordered open tabs, skips missing tasks and keeps a closed inactive tab closed after restart', async () => {
    const { first } = fixtures()
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Clean up codes' })
    first.tasks.push({ ...first.tasks[0], id: 'T-0004', title: 'Other open task' })
    localStorage.setItem(`taskcontinuum:workbench-selection:v2:${first.id}`, JSON.stringify({
      version: 2, taskId: 'T-0004', openTaskIds: ['T-0003', 'T-9999', 'T-0002', 'T-0004'], sessions: {},
    }))
    const user = userEvent.setup()
    const mounted = render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    const titles = () => within(screen.getByRole('tablist', { name: 'Open tasks' })).getAllByRole('tab').map((tab) => tab.textContent)
    expect(titles()).toEqual(['Clean up codes', 'Actual UI task', 'Other open task'])
    expect(screen.getByRole('tab', { name: 'Other open task' })).toHaveAttribute('aria-selected', 'true')
    await user.click(screen.getByRole('button', { name: 'Close Actual UI task' }))
    expect(titles()).toEqual(['Clean up codes', 'Other open task'])
    expect(screen.getByRole('tab', { name: 'Other open task' })).toHaveAttribute('aria-selected', 'true')
    mounted.unmount()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Other open task' })).toHaveAttribute('aria-selected', 'true'))
    expect(titles()).toEqual(['Clean up codes', 'Other open task'])
  })

  it('cycles open task tabs in displayed order with Ctrl+PageUp/PageDown, wraps, and skips closed tabs', async () => {
    const { first } = fixtures()
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Second task' }, { ...first.tasks[0], id: 'T-0004', title: 'Third task' })
    localStorage.setItem(`taskcontinuum:workbench-selection:v2:${first.id}`, JSON.stringify({
      version: 2, taskId: 'T-0003', openTaskIds: ['T-0004', 'T-0002', 'T-0003'], sessions: {},
    }))
    const user = userEvent.setup()
    const mounted = render(<App />)
    await user.click(await screen.findByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Second task' })
    const tab = (name: string) => within(screen.getByRole('tablist', { name: 'Open tasks' })).getByRole('tab', { name })
    await user.keyboard('{Control>}{PageDown}{/Control}')
    expect(tab('Third task')).toHaveAttribute('aria-selected', 'true')
    expect(tab('Third task')).toHaveFocus()
    await user.keyboard('{Control>}{PageUp}{/Control}')
    expect(tab('Second task')).toHaveAttribute('aria-selected', 'true')
    await user.keyboard('{Control>}{PageUp}{/Control}')
    expect(tab('Actual UI task')).toHaveAttribute('aria-selected', 'true')
    await user.click(screen.getByRole('button', { name: 'Close Second task' }))
    await user.keyboard('{Control>}{PageDown}{/Control}')
    expect(tab('Third task')).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('tab', { name: 'Second task' })).not.toBeInTheDocument()
    act(() => {
      fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true })
      fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true })
    })
    expect(tab('Third task')).toHaveAttribute('aria-selected', 'true')
    mounted.unmount()
    render(<App />)
    await waitFor(() => expect(tab('Third task')).toHaveAttribute('aria-selected', 'true'))
    expect(within(screen.getByRole('tablist', { name: 'Open tasks' })).getAllByRole('tab').map((element) => element.textContent))
      .toEqual(['Third task', 'Actual UI task'])
  })

  it.each([
    { ctrlKey: false }, { shiftKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true },
  ])('does not switch task tabs for an unrelated or composing PageDown shortcut: %j', async (modifiers) => {
    const { first } = fixtures()
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Second task' })
    localStorage.setItem(`taskcontinuum:workbench-selection:v2:${first.id}`, JSON.stringify({
      version: 2, taskId: 'T-0002', openTaskIds: ['T-0002', 'T-0003'], sessions: {},
    }))
    render(<App />)
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Second task' })
    expect(fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true, ...modifiers })).toBe(true)
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
  })

  it('handles one or no open tabs without opening tasks, and leaves an open dialog in control', async () => {
    fixtures()
    const user = userEvent.setup()
    render(<App />)
    expect(fireEvent.keyDown(window, { key: 'PageUp', ctrlKey: true })).toBe(true)
    await user.click(await screen.findByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Actual UI task' })
    expect(fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true })).toBe(false)
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
    await user.click(screen.getByRole('button', { name: 'Preferences' }))
    expect(screen.getByText('Previous task tab')).toBeInTheDocument()
    expect(screen.getByText('Next task tab')).toBeInTheDocument()
    expect(fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true })).toBe(true)
    expect(screen.getByRole('dialog', { name: 'Preferences' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Close Preferences' }))
    await user.click(screen.getByRole('button', { name: 'Close Actual UI task' }))
    expect(fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true })).toBe(true)
    expect(within(screen.getByRole('tablist', { name: 'Open tasks' })).queryAllByRole('tab')).toEqual([])
  })

  it('switches task tabs from the composer without losing drafts, changing bindings, or bypassing chat dialogs', async () => {
    const { first, repository, target, agentHost, bridge } = creationFixture()
    const other = { ...target, sessionId: 'ahp-session:/other-shortcut', chatId: 'ahp-chat:/other-shortcut/main' }
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Second bound task' })
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: {
      'T-0002': [{ provider: 'agent-host', ...target }], 'T-0003': [{ provider: 'agent-host', ...other }],
    } }, revision: 'a'.repeat(64) }
    localStorage.setItem(`taskcontinuum:workbench-selection:v2:${first.id}`, JSON.stringify({
      version: 2, taskId: 'T-0002', openTaskIds: ['T-0002', 'T-0003'], sessions: {},
    }))
    const user = userEvent.setup()
    render(<App />)
    await user.click(await screen.findByRole('button', { name: 'Open workspace folder' }))
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    await user.keyboard('First task draft')
    await user.keyboard('{Control>}{PageDown}{/Control}')
    expect(screen.getByRole('tab', { name: 'Second bound task' })).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    await user.keyboard('Second task draft')
    await user.keyboard('{Control>}{PageUp}{/Control}')
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('First task draft')
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Chat details' }))
    await user.keyboard('{Control>}{PageDown}{/Control}')
    expect(screen.getByRole('dialog', { name: 'Chat details' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
    await user.click(screen.getByRole('button', { name: 'Close Chat details' }))
    const consumed = new KeyboardEvent('keydown', { key: 'PageDown', ctrlKey: true, cancelable: true })
    consumed.preventDefault()
    act(() => window.dispatchEvent(consumed))
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
    await user.keyboard('{Control>}{PageDown}{/Control}')
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Second task draft')
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    expect(agentHost.send).not.toHaveBeenCalled()
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
  })

  it('cycles the current task sessions with Ctrl+Shift+PageUp/PageDown and preserves drafts and input focus', async () => {
    const { bridge, agentHost, sessions, other, selected } = sessionShortcutFixture()
    const user = userEvent.setup()
    await bridge.openFolder()
    render(<App />)
    const firstDraft = await screen.findByRole('textbox', { name: 'Message Agent Host' })
    if (!(firstDraft instanceof HTMLTextAreaElement)) throw new Error('The chat composer must be a textarea.')
    await user.type(firstDraft, 'Draft for the first session')
    firstDraft.setSelectionRange(6, 6)
    await user.keyboard('{Control>}{Shift>}{PageUp}{/Shift}{/Control}')
    await waitFor(() => expect(selected()).toBe(sessionBindingKey({ agentHost: sessions[2] })))
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    await user.keyboard('Draft for the third session')
    await user.keyboard('{Control>}{Shift>}{PageDown}{/Shift}{/Control}')
    const restored = await screen.findByRole('textbox', { name: 'Message Agent Host' })
    expect(restored).toBe(firstDraft)
    expect(restored).toHaveValue('Draft for the first session')
    expect(restored).toHaveFocus()
    expect(firstDraft.selectionStart).toBe(6)
    await user.keyboard('{Control>}{Shift>}{PageDown}{/Shift}{/Control}')
    await waitFor(() => expect(agentHost.watch).toHaveBeenLastCalledWith(sessions[1]))
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('')
    await user.keyboard('Draft for the second chat')
    await user.keyboard('{Control>}{Shift>}{PageDown}{/Shift}{/Control}')
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Draft for the third session')
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
    act(() => {
      fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true, shiftKey: true })
      fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true, shiftKey: true })
    })
    expect(selected()).toBe(sessionBindingKey({ agentHost: sessions[1] }))
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Draft for the second chat')
    expect(agentHost.watch).not.toHaveBeenCalledWith(other)
    await user.keyboard('{Control>}{PageDown}{/Control}')
    expect(screen.getByRole('tab', { name: 'Other task' })).toHaveAttribute('aria-selected', 'true')
    await user.keyboard('{Control>}{PageUp}{/Control}')
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Draft for the second chat')
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
    expect(agentHost.cancel).not.toHaveBeenCalled()
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
  })

  it('cycles in grouped order and reveals a collapsed group without writing a session link', async () => {
    const { bridge, agentHost, first, sessions, selected } = sessionShortcutFixture()
    const keys = sessions.map((agentHost) => sessionBindingKey({ agentHost }))
    const group = { id: 'grp:00000000-0000-4000-8000-000000000033', title: 'Benchmarks', collapsed: true, memberKeys: [keys[2], keys[1]] }
    localStorage.setItem(`taskcontinuum:workbench-selection:v2:${first.id}`, JSON.stringify({
      version: 2, taskId: 'T-0002', openTaskIds: ['T-0002', 'T-0003'], sessions: { 'T-0002': keys[0] },
      sessionGroups: { 'T-0002': { order: [keys[0], group.id], groups: [group] } },
    }))
    await bridge.openFolder()
    render(<App />)
    await screen.findByRole('textbox', { name: 'Message Agent Host' })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    const header = screen.getByRole('treeitem', { name: group.title })
    expect(header).toHaveAttribute('aria-expanded', 'false')
    fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true, shiftKey: true })
    expect(selected()).toBe(keys[2])
    expect(header).toHaveAttribute('aria-expanded', 'true')
    expect(within(header).getAllByRole('treeitem')[0]).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(agentHost.watch).toHaveBeenLastCalledWith(sessions[2]))
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
  })

  it.each([false, true])('opens the current task chat when cycling sessions from a hidden pane (compact=%s)', async (compact) => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: compact, media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: () => true,
    }))
    const { bridge, agentHost, sessions } = sessionShortcutFixture()
    const user = userEvent.setup()
    await bridge.openFolder()
    render(<App />)
    await screen.findByRole('textbox', { name: 'Message Agent Host' })
    await user.click(screen.getByRole('button', { name: 'Toggle chat panel' }))
    expect(screen.queryByRole('textbox', { name: 'Message Agent Host' })).not.toBeInTheDocument()
    const watchesBeforeHiddenF5 = vi.mocked(agentHost.watch).mock.calls.length
    expect(fireEvent.keyDown(window, { key: 'F5' })).toBe(true)
    expect(agentHost.watch).toHaveBeenCalledTimes(watchesBeforeHiddenF5)
    expect(fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true, shiftKey: true })).toBe(false)
    const composer = await screen.findByRole('textbox', { name: 'Message Agent Host' })
    await waitFor(() => expect(composer).toHaveFocus())
    expect(agentHost.watch).toHaveBeenLastCalledWith(sessions[1])
    vi.mocked(agentHost.watch).mockClear()
    vi.mocked(agentHost.models).mockClear()
    expect(fireEvent.keyDown(window, { key: 'F5' })).toBe(false)
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledExactlyOnceWith(sessions[1]))
    expect(agentHost.models).toHaveBeenCalledExactlyOnceWith(sessions[1])
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
  })

  it.each([
    { ctrlKey: false }, { altKey: true }, { metaKey: true }, { isComposing: true },
  ])('does not switch sessions for unrelated or composing modifiers: %j', async (modifiers) => {
    const { bridge, agentHost, sessions, selected } = sessionShortcutFixture()
    await bridge.openFolder()
    render(<App />)
    await screen.findByRole('textbox', { name: 'Message Agent Host' })
    await waitFor(() => expect(selected()).toBe(sessionBindingKey({ agentHost: sessions[0] })))
    expect(fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true, shiftKey: true, ...modifiers })).toBe(true)
    expect(selected()).toBe(sessionBindingKey({ agentHost: sessions[0] }))
    expect(agentHost.watch).toHaveBeenCalledExactlyOnceWith(sessions[0])
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
  })

  it('leaves modal dialogs and previously handled events in control of session shortcuts', async () => {
    const { bridge, agentHost, sessions, selected } = sessionShortcutFixture()
    const user = userEvent.setup()
    await bridge.openFolder()
    render(<App />)
    await screen.findByRole('textbox', { name: 'Message Agent Host' })
    const consumed = new KeyboardEvent('keydown', { key: 'PageDown', ctrlKey: true, shiftKey: true, cancelable: true })
    consumed.preventDefault()
    act(() => window.dispatchEvent(consumed))
    expect(selected()).toBe(sessionBindingKey({ agentHost: sessions[0] }))
    await user.click(screen.getByRole('button', { name: 'Preferences' }))
    expect(screen.getByText('Previous session in current task')).toBeInTheDocument()
    expect(screen.getByText('Next session in current task')).toBeInTheDocument()
    expect(screen.getByText('Reconnect Agent Host and retry models')).toBeInTheDocument()
    expect(fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true, shiftKey: true })).toBe(true)
    expect(fireEvent.keyDown(window, { key: 'F5' })).toBe(true)
    expect(agentHost.watch).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'Close Preferences' }))
    await user.click(screen.getByRole('button', { name: 'Chat details' }))
    expect(fireEvent.keyDown(window, { key: 'PageUp', ctrlKey: true, shiftKey: true })).toBe(true)
    expect(fireEvent.keyDown(window, { key: 'F5' })).toBe(true)
    expect(screen.getByRole('dialog', { name: 'Chat details' })).toBeInTheDocument()
    expect(selected()).toBe(sessionBindingKey({ agentHost: sessions[0] }))
    expect(agentHost.watch).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: 'Close Chat details' }))
    expect(fireEvent.keyDown(window, { key: 'F5' })).toBe(false)
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledTimes(2))
    expect(agentHost.watch).toHaveBeenLastCalledWith(sessions[0])
    expect(agentHost.models).toHaveBeenCalledTimes(2)
  })

  it.each([0, 1])('does not create or select another task when the current task has %s sessions', async (count) => {
    const { bridge, first, repository, agentHost, sessions } = sessionShortcutFixture()
    repository[first.id].document.bindings['T-0002'] = sessions.slice(0, count).map((target) => ({ provider: 'agent-host', ...target }))
    await bridge.openFolder()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workspace' })).toBeEnabled())
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledTimes(count))
    expect(fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true, shiftKey: true })).toBe(count === 0)
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
    expect(agentHost.watch).toHaveBeenCalledTimes(count)
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
  })

  it('waits for current task bindings before allowing session shortcuts', async () => {
    const { bridge, first, repository, agentHost, sessions } = sessionShortcutFixture()
    let finish!: (value: SessionLinksSnapshot) => void
    vi.mocked(bridge.getSessionLinks).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    await bridge.openFolder()
    render(<App />)
    await waitFor(() => expect(bridge.getSessionLinks).toHaveBeenCalled())
    expect(fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true, shiftKey: true })).toBe(true)
    expect(agentHost.watch).not.toHaveBeenCalled()
    await act(async () => finish(repository[first.id]))
    await screen.findByRole('textbox', { name: 'Message Agent Host' })
    expect(fireEvent.keyDown(window, { key: 'PageDown', ctrlKey: true, shiftKey: true })).toBe(false)
    await waitFor(() => expect(agentHost.watch).toHaveBeenLastCalledWith(sessions[1]))
  })

  it.each(['PageUp', 'PageDown'])('uses explicit %s navigation to recover a missing remembered session within the current task', async (key) => {
    const { bridge, first, sessions, selected, agentHost } = sessionShortcutFixture()
    localStorage.setItem(`taskcontinuum:workbench-selection:v2:${first.id}`, JSON.stringify({
      version: 2, taskId: 'T-0002', openTaskIds: ['T-0002', 'T-0003'],
      sessions: { 'T-0002': sessionBindingKey({ agentHost: agentHostTargetFixture('no-longer-linked') }) },
    }))
    await bridge.openFolder()
    render(<App />)
    await screen.findByText(/The last selected session is no longer linked/)
    expect(fireEvent.keyDown(window, { key, ctrlKey: true, shiftKey: true })).toBe(false)
    const target = key === 'PageUp' ? sessions[2] : sessions[0]
    await waitFor(() => expect(selected()).toBe(sessionBindingKey({ agentHost: target })))
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    expect(agentHost.watch).toHaveBeenCalledExactlyOnceWith(target)
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
  })

  it.each([false, true])('automatically opens and focuses a selected task chat without creating missing sessions (compact=%s)', async (compact) => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: compact, media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: () => true,
    }))
    const { first, repository, target, agentHost, bridge } = creationFixture()
    const other = { ...target, sessionId: 'ahp-session:/focus-other', chatId: 'ahp-chat:/focus-other/main' }
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Second bound task' }, { ...first.tasks[0], id: 'T-0004', title: 'Unlinked task' })
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: {
      'T-0002': [{ provider: 'agent-host', ...target }], 'T-0003': [{ provider: 'agent-host', ...other }],
    } }, revision: 'a'.repeat(64) }
    const user = userEvent.setup()
    await bridge.openFolder()
    render(<App />)
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    await user.keyboard('First task draft')
    await user.click(screen.getByRole('button', { name: 'Chat details' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Chat details' })).getByRole('button', { name: 'Hide chat panel' }))
    expect(screen.queryByRole('textbox', { name: 'Message Agent Host' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Tasks' }))
    await user.click(screen.getByRole('button', { name: 'T-0003 Second bound task' }))
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    await user.keyboard('Second task draft')
    await user.click(screen.getByRole('tab', { name: 'Actual UI task' }))
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('First task draft')
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Tasks' }))
    await user.click(screen.getByRole('button', { name: 'T-0004 Unlinked task' }))
    expect(screen.queryByRole('textbox', { name: 'Message Agent Host' })).not.toBeInTheDocument()
    expect(screen.getByText(/No Agent Host chat is linked to T-0004/)).toBeInTheDocument()
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
  })

  it('keeps all task tabs closed across restart and handles a removed remembered task', async () => {
    const { first } = fixtures()
    const user = userEvent.setup()
    let mounted = render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await user.click(screen.getByRole('button', { name: 'Close Actual UI task' }))
    mounted.unmount()
    mounted = render(<App />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workspace' })).toHaveValue(first.id))
    expect(within(screen.getByRole('tablist', { name: 'Open tasks' })).queryAllByRole('tab')).toEqual([])
    mounted.unmount()
    localStorage.removeItem(`taskcontinuum:workbench-selection:v2:${first.id}`)
    localStorage.setItem(`taskcontinuum:workbench-selection:v1:${first.id}`, JSON.stringify({
      version: 1, taskId: 'T-9999', sessions: {},
    }))
    render(<App />)
    expect(await screen.findByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
  })

  it('reports unavailable local preference storage without preventing task navigation', async () => {
    fixtures()
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage denied') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage denied') })
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('last opened task and session could not be read')
    await user.click(screen.getByRole('tab', { name: 'Actual UI task' }))
    expect(screen.getByRole('alert')).toHaveTextContent('could not be saved')
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
  })

  it('shows only the selected task conversation in the titlebar and retains drafts across task switches', async () => {
    const { first, repository, target, agentHost, bridge } = creationFixture()
    const other = { ...target, sessionId: 'ahp-session:/other', chatId: 'ahp-chat:/other/main',
      owner: { clientId: crypto.randomUUID(), machineName: 'Other owner' } }
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Another bound task' })
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: {
      'T-0002': [{ provider: 'agent-host', ...target }],
      'T-0003': [{ provider: 'agent-host', ...other }],
    } }, revision: 'a'.repeat(64) }
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(await screen.findByRole('button', { name: 'Open workspace folder' }))
    await screen.findByText('Copilot @ Creation-worker')
    const titlebar = screen.getByRole('banner', { name: 'Workbench toolbar' })
    await within(titlebar).findByText('Connected', { exact: true })
    expect(within(titlebar).getAllByLabelText('Chat header')).toHaveLength(1)
    expect(within(screen.getByRole('complementary', { name: 'Agent Host task chat' })).queryByLabelText('Chat header')).not.toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Draft for the first task')
    await user.keyboard('{Control>}p{/Control}')
    const picker = screen.getByRole('dialog', { name: 'Quick open' })
    await user.click(within(picker).getByRole('button', { name: /Another bound task/ }))
    await within(titlebar).findByText('Copilot @ Other owner')
    expect(within(titlebar).getAllByLabelText('Chat header')).toHaveLength(1)
    expect(within(titlebar).queryByText('Copilot @ Creation-worker')).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Actual UI task' }))
    await within(titlebar).findByText('Copilot @ Creation-worker')
    expect(within(titlebar).getAllByLabelText('Chat header')).toHaveLength(1)
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Draft for the first task')
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
  })

  it('shares updated aliases with chat without rebinding, restarting watches, or losing drafts', async () => {
    const { first, repository, target, bridge, agentHost } = creationFixture()
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'a'.repeat(64) }
    const git = gitSyncUiFixture()
    window.remoteVSCode = git.remote
    git.setStatus({ ...git.getStatus(), enabled: true, state: 'idle', machineAliases: { [target.owner.clientId]: 'Office' } })
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    expect(git.api.status).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByText('Copilot @ Office')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), await screen.findByRole('option', { name: 'UI model' }))
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Keep this workspace draft')
    repository[first.id] = { ...repository[first.id], revision: 'b'.repeat(64) }
    git.setStatus({ ...git.getStatus(), machineAliases: { [target.owner.clientId]: 'Build desk' } })
    await act(async () => git.notify())
    expect(screen.getByText('Copilot @ Build desk')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep this workspace draft')
    expect(screen.getByRole('combobox', { name: 'Agent Host model' })).toHaveValue('ui-model')
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
    expect(agentHost.watch).toHaveBeenCalledExactlyOnceWith(target)
    expect(agentHost.models).toHaveBeenCalledExactlyOnceWith(target)
    expect(agentHost.unwatch).not.toHaveBeenCalled()
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
    expect(agentHost.cancel).not.toHaveBeenCalled()
    expect(agentHost.create).not.toHaveBeenCalled()
    git.setStatus({ ...git.getStatus(), machineAliases: {} })
    await act(async () => git.notify())
    expect(screen.getByText('Copilot @ Creation-worker')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep this workspace draft')
    expect(agentHost.watch).toHaveBeenCalledOnce()
  })

  it('scopes aliases for the same machine to the currently selected workspace', async () => {
    const { first, second, repository, target, agentHost } = creationFixture()
    const other = { ...target, sessionId: 'ahp-session:/second-workspace', chatId: 'ahp-chat:/second-workspace/main' }
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'a'.repeat(64) }
    repository[second.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...other }] } }, revision: 'b'.repeat(64) }
    const git = gitSyncUiFixture()
    window.remoteVSCode = git.remote
    git.setStatus({ ...git.getStatus(), machineAliases: { [target.owner.clientId]: 'First workspace name' } })
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByText('Copilot @ First workspace name')
    git.setStatus({ ...git.getStatus(), machineAliases: { [target.owner.clientId]: 'Second workspace name' } })
    await user.selectOptions(screen.getByRole('combobox', { name: 'Workspace' }), second.id)
    await screen.findByText('Copilot @ Second workspace name')
    expect(screen.queryByText(/First workspace name/)).not.toBeInTheDocument()
    expect(agentHost.watch).toHaveBeenNthCalledWith(1, target)
    expect(agentHost.watch).toHaveBeenNthCalledWith(2, other)
    git.setStatus({ ...git.getStatus(), machineAliases: {} })
    await user.selectOptions(screen.getByRole('combobox', { name: 'Workspace' }), first.id)
    await screen.findByText('Copilot @ Creation-worker')
    expect(screen.queryByText(/Second workspace name/)).not.toBeInTheDocument()
    expect(agentHost.watch).toHaveBeenCalledTimes(3)
    expect(agentHost.send).not.toHaveBeenCalled()
  })

  it('surfaces alias status errors only for an open workspace and provides a retry', async () => {
    fixtures()
    const git = gitSyncUiFixture()
    window.remoteVSCode = git.remote
    vi.mocked(git.api.status).mockRejectedValueOnce(new Error('Workspace aliases could not be loaded.'))
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(git.api.status).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Workspace aliases could not be loaded.')
    await user.click(screen.getByRole('button', { name: 'Reload workspace machine aliases' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('does not select a replacement chat when the created binding changes during reload', async () => {
    const { bridge, first, repository, agentHost, target } = creationFixture()
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Keep selected task' })
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Actual UI task' })
    await user.click(screen.getByRole('button', { name: 'T-0003 Keep selected task' }))
    await user.click(screen.getByRole('tab', { name: 'Actual UI task' }))
    await selectCreationTarget(user)
    let finishReload!: (snapshot: SessionLinksSnapshot) => void
    vi.mocked(bridge.getSessionLinks).mockImplementationOnce(() => new Promise((resolve) => { finishReload = resolve }))
    await user.click(screen.getByRole('button', { name: 'Create and assign to T-0002' }))
    await waitFor(() => expect(finishReload).toBeTypeOf('function'))
    fireEvent.click(screen.getByRole('tab', { name: 'Keep selected task' }))
    const replacement = { ...target, sessionId: 'ahp-session:/replacement', chatId: 'ahp-chat:/replacement/main' }
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...replacement }] } }, revision: 'f'.repeat(64) }
    await act(async () => { finishReload(repository[first.id]) })
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Keep selected task' })).toHaveAttribute('aria-selected', 'true'))
    expect(agentHost.watch).not.toHaveBeenCalled()
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
  })

  it('keeps the selected task when creation finishes, then exposes the saved session on its original task', async () => {
    const { bridge, first, repository, agentHost, target } = creationFixture()
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Other task draft' })
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Actual UI task' })
    await user.click(screen.getByRole('button', { name: 'T-0003 Other task draft' }))
    expect(screen.queryByRole('textbox', { name: /Message/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Actual UI task' }))
    expect(agentHost.create).not.toHaveBeenCalled()
    await selectCreationTarget(user)
    let finishReload!: (snapshot: SessionLinksSnapshot) => void
    vi.mocked(bridge.getSessionLinks).mockImplementationOnce(() => new Promise((resolve) => { finishReload = resolve }))
    await user.click(screen.getByRole('button', { name: 'Create and assign to T-0002' }))
    await waitFor(() => expect(finishReload).toBeTypeOf('function'))
    fireEvent.click(screen.getByRole('tab', { name: 'Other task draft' }))
    expect(screen.getByRole('tab', { name: 'Other task draft' })).toHaveAttribute('aria-selected', 'true')
    await act(async () => { finishReload(repository[first.id]) })
    expect(screen.getByRole('tab', { name: 'Other task draft' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('complementary', { name: 'Agent Host sessions' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Current' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('dialog', { name: 'Agent Host sessions' })).not.toBeInTheDocument()
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(agentHost.create).toHaveBeenCalledExactlyOnceWith({ operationId: expect.any(String), taskId: 'T-0002', workerId: 'paired-worker', workspaceId: 'worker-workspace', hostId: 'exact-host-123', expectedRevision: 'd'.repeat(64) })
    expect(agentHost.send).not.toHaveBeenCalled()
    await user.click(screen.getByRole('tab', { name: 'Actual UI task' }))
    await user.click(await screen.findByRole('button', { name: 'Open Created chat' }))
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledWith(target))
    expect(await screen.findByRole('complementary', { name: 'Agent Host task chat' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Chat details' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Chat details' })).getByRole('button', { name: 'Detach conversation' }))
    expect(screen.getByRole('complementary', { name: 'Agent Host sessions' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Unlink Created chat' }))
    await user.click(screen.getByRole('button', { name: 'Detach session' }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: /Message/ })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Browse Agent Host sessions' })).toBeInTheDocument()
  })

  it('retains a ready operation for recovery when reloading its saved binding fails', async () => {
    const { bridge, agentHost } = creationFixture()
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Actual UI task' })
    await selectCreationTarget(user)
    vi.mocked(bridge.getSessionLinks).mockRejectedValueOnce(new Error('Saved links could not be read.'))
    await user.click(screen.getByRole('button', { name: 'Create and assign to T-0002' }))
    const sidebar = screen.getByRole('complementary', { name: 'Agent Host sessions' })
    expect(await screen.findByText(/Saved links could not be read/)).toBeInTheDocument()
    expect(within(sidebar).getByText('ahp-session:/new-chat')).toBeInTheDocument()
    await user.click(within(sidebar).getByRole('button', { name: 'Open created chat' }))
    expect(await screen.findByRole('complementary', { name: 'Agent Host task chat' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Agent Host sessions' })).not.toBeInTheDocument()
    expect(agentHost.create).toHaveBeenCalledTimes(1)
    expect(agentHost.bindCreation).not.toHaveBeenCalled()
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
  })

  it('does not apply an old creation callback in a new workspace with the same task ID', async () => {
    const { bridge, first, second, repository, agentHost } = creationFixture()
    const user = userEvent.setup()
    const original = render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Actual UI task' })
    await selectCreationTarget(user)
    let finishReload!: (snapshot: SessionLinksSnapshot) => void
    vi.mocked(bridge.getSessionLinks).mockImplementationOnce(() => new Promise((resolve) => { finishReload = resolve }))
    await user.click(screen.getByRole('button', { name: 'Create and assign to T-0002' }))
    await waitFor(() => expect(finishReload).toBeTypeOf('function'))
    original.unmount()
    const secondTarget = agentHostTargetFixture('existing-second-workspace')
    const secondSnapshot: SessionLinksSnapshot = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...secondTarget }] } }, revision: 'b'.repeat(64) }
    repository[second.id] = secondSnapshot
    await bridge.openRecent(second.id)
    render(<App />)
    await screen.findByRole('tab', { name: 'Different task with same ID' })
    await user.type(await screen.findByRole('textbox', { name: 'Message Agent Host' }), 'Keep the new workspace draft')
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep the new workspace draft')
    await act(async () => { finishReload(repository[first.id]) })
    expect(screen.getByRole('tab', { name: 'Different task with same ID' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep the new workspace draft')
    expect(screen.getByRole('complementary', { name: 'Agent Host task chat' })).toBeInTheDocument()
    expect(agentHost.watch).toHaveBeenLastCalledWith(secondTarget)
    expect(repository[second.id]).toEqual(secondSnapshot)
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(agentHost.create).toHaveBeenCalledTimes(1)
    expect(agentHost.send).not.toHaveBeenCalled()
  })

  it('does not replace a newly opened sessions sidebar when an old creation completion arrives', async () => {
    const { bridge, first, repository, agentHost } = creationFixture()
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'New picker task' })
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Actual UI task' })
    await selectCreationTarget(user)
    let finishReload!: (snapshot: SessionLinksSnapshot) => void
    vi.mocked(bridge.getSessionLinks).mockImplementationOnce(() => new Promise((resolve) => { finishReload = resolve }))
    await user.click(screen.getByRole('button', { name: 'Create and assign to T-0002' }))
    await waitFor(() => expect(finishReload).toBeTypeOf('function'))
    await user.click(screen.getByRole('button', { name: 'Hide session sidebar' }))
    await user.click(screen.getByRole('button', { name: 'Tasks' }))
    await user.click(screen.getByRole('button', { name: 'T-0003 New picker task' }))
    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    await act(async () => { finishReload(repository[first.id]) })
    expect(screen.getByRole('complementary', { name: 'Agent Host sessions' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'New picker task' })).toHaveAttribute('aria-selected', 'true')
    await user.click(screen.getByRole('tab', { name: 'Create' }))
    expect(screen.getByRole('button', { name: 'Create and assign to T-0003' })).toBeInTheDocument()
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(agentHost.create).toHaveBeenCalledTimes(1)
  })

  it('allows another native session to be created for a task that already has one', async () => {
    const { first, repository, agentHost } = creationFixture()
    const existing = agentHostTargetFixture('existing-chat')
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...existing }] } }, revision: 'b'.repeat(64) }
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Actual UI task' })
    await selectCreationTarget(user)
    expect(screen.getByRole('button', { name: 'Create and assign to T-0002' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Create and assign to T-0002' }))
    await waitFor(() => expect(agentHost.create).toHaveBeenCalledOnce())
    expect(taskSessionLinks(repository[first.id].document.bindings, 'T-0002')).toHaveLength(2)
  })

  it('explicitly reconfirms an existing Agent Host link and retries access without losing its draft', async () => {
    const { bridge, first, repository, agentHost, target } = creationFixture()
    const snapshot: SessionLinksSnapshot = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'a'.repeat(64), localOwner: target.owner }
    repository[first.id] = snapshot
    vi.mocked(agentHost.list).mockResolvedValue({ sessions: [{ ...target, title: 'Original Host chat', provider: 'copilotcli', updatedAt: '', canSend: true }], warnings: [] })
    const message = 'A Git-only edit cannot grant local Agent Host access. Confirm the link on its owner.'
    vi.mocked(agentHost.watch).mockRejectedValueOnce(new Error(message))
    vi.mocked(agentHost.models).mockRejectedValueOnce(new Error(message))
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    const panel = await screen.findByRole('complementary', { name: 'Agent Host task chat' })
    await waitFor(() => expect(within(panel).getAllByRole('alert')).toHaveLength(1))
    expect(within(panel).getByRole('alert')).toHaveTextContent(message)
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    await user.type(within(panel).getByRole('textbox', { name: 'Message Agent Host' }), 'Keep this unsent draft')
    await user.click(within(panel).getByRole('button', { name: 'Review session link' }))
    await user.click(screen.getByRole('tab', { name: 'Link' }))
    await user.click(await screen.findByRole('button', { name: 'Link Original Host chat to T-0002' }))
    await waitFor(() => expect(bridge.updateSessionLink).toHaveBeenCalledExactlyOnceWith({
      workspaceId: first.id, taskId: 'T-0002', sessionId: target.sessionId,
      agentHost: { chatId: target.chatId }, owner: target.owner, expectedRevision: snapshot.revision,
    }))
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledTimes(2))
    expect(agentHost.watch).toHaveBeenLastCalledWith(target)
    expect(agentHost.models).toHaveBeenCalledTimes(2)
    expect(within(screen.getByLabelText('Chat header')).getByText('Connected', { exact: true })).toBeInTheDocument()
    expect(within(panel).queryAllByRole('alert')).toEqual([])
    expect(within(panel).getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep this unsent draft')
    expect(taskSessionLinks(repository[first.id].document.bindings, 'T-0002')).toEqual([{ provider: 'agent-host', ...target }])
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
  })

  it('shows lightweight progress only for the current workspace without creating another chat watch', async () => {
    const { first, repository, agentHost, target } = creationFixture()
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'a'.repeat(64), localOwner: target.owner }
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await waitFor(() => expect(agentHost.onHistoryTransfer).toHaveBeenCalledOnce())
    await user.click(await screen.findByRole('button', { name: 'Agent Host sessions' }))
    const sidebar = await screen.findByRole('complementary', { name: 'Agent Host sessions' })
    const notify = vi.mocked(agentHost.onHistoryTransfer).mock.calls[0][0]
    const progress = { receivedBytes: 1024 * 1024, totalBytes: 117.1 * 1024 * 1024, kind: 'recent' as const }
    act(() => notify({ root: 'Q:\\different-workspace', target, progress }))
    expect(within(sidebar).queryByRole('progressbar')).not.toBeInTheDocument()
    const watches = vi.mocked(agentHost.watch).mock.calls.length
    act(() => notify({ root: first.root, target, progress }))
    expect(await within(sidebar).findByRole('progressbar')).toHaveAttribute('aria-valuetext', 'Recent history: 0.8% (1.0 / 117.1 MiB)')
    expect(agentHost.watch).toHaveBeenCalledTimes(watches)
    act(() => notify({ root: first.root, target }))
    expect(within(sidebar).queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('opens the exact AHP Git link without creating, sending or cancelling a session', async () => {
    const { first, repository, agentHost, target } = creationFixture()
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'a'.repeat(64), localOwner: target.owner }
    const user = userEvent.setup()
    const view = render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    expect(await screen.findByRole('complementary', { name: 'Agent Host task chat' })).toBeInTheDocument()
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledWith(target))
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
    expect(agentHost.cancel).not.toHaveBeenCalled()
    expect(screen.queryByRole('complementary', { name: 'VS Code task chat' })).not.toBeInTheDocument()
    view.unmount()
    await waitFor(() => expect(agentHost.unwatch).toHaveBeenCalledOnce())
    expect(agentHost.cancel).not.toHaveBeenCalled()
  })

  it('manages multiple task sessions through alias updates without replacing links or losing per-session drafts', async () => {
    const { bridge, first, repository, agentHost } = creationFixture()
    const sessionA = agentHostTargetFixture('session-a')
    const sessionB = agentHostTargetFixture('session-b')
    const sessionC = agentHostTargetFixture('session-c')
    repository[first.id] = {
      document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...sessionA }, { provider: 'agent-host', ...sessionB }] } },
      revision: 'a'.repeat(64),
    }
    vi.mocked(agentHost.list).mockResolvedValue({
      sessions: [
        { ...sessionA, title: 'Session A', provider: 'copilotcli', updatedAt: '', canSend: true },
        { ...sessionB, title: 'Session B', provider: 'copilotcli', updatedAt: '', canSend: true },
        { ...sessionC, title: 'Session C', provider: 'copilotcli', updatedAt: '', canSend: true },
      ],
      warnings: [],
    })
    const git = gitSyncUiFixture()
    window.remoteVSCode = git.remote
    git.setStatus({ ...git.getStatus(), machineAliases: { [sessionA.owner.clientId]: 'Desk', [sessionB.owner.clientId]: 'Desk' } })
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    const firstDraft = await screen.findByRole('textbox', { name: 'Message Agent Host' })
    expect(firstDraft).toHaveFocus()
    await user.keyboard('Draft for session A')
    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    const sidebar = screen.getByRole('complementary', { name: 'Agent Host sessions' })
    const tree = within(sidebar).getByRole('tree', { name: 'Sessions for T-0002' })
    expect(within(tree).getAllByRole('treeitem')).toHaveLength(2)
    expect(within(tree).getByRole('treeitem', { name: 'Session A' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('dialog', { name: 'Agent Host sessions' })).not.toBeInTheDocument()

    await user.click(await within(within(tree).getByRole('button', { name: 'Open Session B' })).findByText('Desk'))
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    expect(within(tree).getByRole('treeitem', { name: 'Session B' })).toHaveAttribute('aria-expanded', 'false')
    await user.keyboard('Draft for session B')
    const watches = vi.mocked(agentHost.watch).mock.calls.length
    const unwatches = vi.mocked(agentHost.unwatch).mock.calls.length
    git.setStatus({ ...git.getStatus(), machineAliases: { [sessionA.owner.clientId]: 'Renamed desk', [sessionB.owner.clientId]: 'Renamed desk' } })
    await act(async () => git.notify())
    expect(screen.getByText('Copilot @ Renamed desk')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Draft for session B')
    expect(within(tree).getByRole('treeitem', { name: 'Session B' })).toHaveAttribute('aria-selected', 'true')
    expect(agentHost.watch).toHaveBeenCalledTimes(watches)
    expect(agentHost.unwatch).toHaveBeenCalledTimes(unwatches)
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(taskSessionLinks(repository[first.id].document.bindings, 'T-0002')).toEqual([{ provider: 'agent-host', ...sessionA }, { provider: 'agent-host', ...sessionB }])
    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    await user.click(screen.getByRole('button', { name: 'Open Session A' }))
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Draft for session A')
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    expect(screen.getByText('Copilot @ Renamed desk')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    await user.click(screen.getByRole('tab', { name: 'Link' }))
    await user.click(await screen.findByRole('button', { name: 'Link Session C to T-0002' }))
    await waitFor(() => expect(taskSessionLinks(repository[first.id].document.bindings, 'T-0002')).toHaveLength(3))
    expect(screen.getByRole('tab', { name: 'Current' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('complementary', { name: 'Agent Host sessions' })).toBeInTheDocument()

    await user.pointer({ target: screen.getByRole('button', { name: 'Open Session A' }), keys: '[MouseRight]' })
    await user.click(screen.getByRole('menuitem', { name: 'Unlink Session' }))
    await user.click(within(screen.getByRole('region', { name: 'Detach conversation' })).getByRole('button', { name: 'Detach session' }))
    await waitFor(() => expect(taskSessionLinks(repository[first.id].document.bindings, 'T-0002').map((link) => link.sessionId)).toEqual([sessionB.sessionId, sessionC.sessionId]))
    expect(screen.getByRole('button', { name: 'Open Session B' })).toBeInTheDocument()

    await user.pointer({ target: screen.getByRole('button', { name: 'Open Session C' }), keys: '[MouseRight]' })
    await user.click(screen.getByRole('menuitem', { name: 'Unlink Session' }))
    await user.click(within(screen.getByRole('region', { name: 'Detach conversation' })).getByRole('button', { name: 'Detach session' }))
    await waitFor(() => expect(screen.getByText(/Choose a linked session for T-0002/)).toBeInTheDocument())
    expect(taskSessionLinks(repository[first.id].document.bindings, 'T-0002')).toEqual([{ provider: 'agent-host', ...sessionB }])
    expect(screen.getByRole('complementary', { name: 'Agent Host sessions' })).toBeInTheDocument()
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
    expect(agentHost.cancel).not.toHaveBeenCalled()
    expect(bridge.updateSessionLink).toHaveBeenCalledTimes(3)
  })

  it('preserves the selected session and its draft across compact sidebar and chat pane switches', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: true, media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: () => true,
    }))
    const { bridge, first, repository, agentHost } = creationFixture()
    const sessionA = agentHostTargetFixture('compact-a')
    const sessionB = agentHostTargetFixture('compact-b')
    repository[first.id] = {
      document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...sessionA }, { provider: 'agent-host', ...sessionB }] } },
      revision: 'a'.repeat(64),
    }
    vi.mocked(agentHost.list).mockResolvedValue({
      sessions: [
        { ...sessionA, title: 'Compact A', provider: 'copilotcli', updatedAt: '', canSend: true },
        { ...sessionB, title: 'Compact B', provider: 'copilotcli', updatedAt: '', canSend: true },
      ],
      warnings: [],
    })
    const user = userEvent.setup()
    await bridge.openFolder()
    render(<App />)
    await screen.findByRole('textbox', { name: 'Message Agent Host' })

    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    const tree = await screen.findByRole('tree', { name: 'Sessions for T-0002' })
    await user.click(within(tree).getByRole('button', { name: 'Open Compact B' }))
    const panel = await screen.findByRole('complementary', { name: 'Agent Host task chat' })
    expect(screen.getByRole('button', { name: 'Toggle chat panel' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(panel).getByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    await user.keyboard('Compact session B draft')

    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    const reopenedTree = await screen.findByRole('tree', { name: 'Sessions for T-0002' })
    expect(within(reopenedTree).getByRole('treeitem', { name: 'Compact B' })).toHaveAttribute('aria-selected', 'true')
    await user.click(within(reopenedTree).getByRole('button', { name: 'Open Compact B' }))
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Compact session B draft')
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveFocus()
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
    expect(agentHost.cancel).not.toHaveBeenCalled()
  })

  it('opens real tasks and documents, then closes to an empty workbench', async () => {
    const { first } = fixtures()
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    expect(await screen.findByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('complementary', { name: 'Task details' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Toggle task details' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Actual UI task' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Workspace' })).toHaveValue(first.id)
    expect(screen.getByRole('combobox', { name: 'Task status' })).toHaveValue('done')
    expect(screen.getByRole('combobox', { name: 'Task status' })).toBeDisabled()
    expect(screen.getAllByRole('checkbox').every((input) => (input as HTMLInputElement).disabled)).toBe(true)
    expect(screen.queryByText('Sample task')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create demo task' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Requirements' }))
    expect(screen.getByText('Saved in the first workspace.')).toBeInTheDocument()
    await user.selectOptions(screen.getByRole('combobox', { name: 'Workspace' }), '')
    expect(await screen.findByRole('heading', { level: 1, name: 'Create your task repository' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create task repository' })).toBeEnabled()
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
  })

  it('keeps the current workspace and draft if folder selection is cancelled or fails', async () => {
    const { bridge, first, repository, target } = creationFixture()
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'a'.repeat(64) }
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Actual UI task' })
    await user.type(await screen.findByRole('textbox', { name: 'Message Agent Host' }), 'Keep my draft')
    vi.mocked(bridge.openFolder).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('Not an AgentDesk workspace'))
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep my draft')
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Not an AgentDesk workspace')
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep my draft')
  })

  it('isolates exact Agent Host identities across identical task IDs in different workspaces', async () => {
    const { first, second, repository, agentHost } = creationFixture()
    const firstTarget = agentHostTargetFixture('first-session')
    const secondTarget = agentHostTargetFixture('second-session')
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...firstTarget }] } }, revision: 'a'.repeat(64) }
    repository[second.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...secondTarget }] } }, revision: 'b'.repeat(64) }
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledWith(firstTarget))
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'First workspace draft')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Workspace' }), second.id)
    expect(await screen.findByRole('tab', { name: 'Different task with same ID' })).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledWith(secondTarget))
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('')
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
    expect(agentHost.cancel).not.toHaveBeenCalled()
  })

  it('locks workspace changes during an explicit native send and releases them after completion', async () => {
    const { first, repository, target, agentHost } = creationFixture()
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'a'.repeat(64) }
    let finish!: () => void
    vi.mocked(agentHost.send).mockImplementation(() => new Promise<void>((resolve) => { finish = resolve }))
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('option', { name: 'UI model' })
    await user.selectOptions(screen.getByRole('combobox', { name: 'Agent Host model' }), 'ui-model')
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Continue')
    await user.click(screen.getByRole('button', { name: 'Send to Agent Host' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workspace' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Switch workspace folder' })).toBeDisabled()
    expect(agentHost.send).toHaveBeenCalledExactlyOnceWith(target, expect.any(String), 'Continue', undefined, { id: 'ui-model' })
    await act(async () => finish())
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Workspace' })).toBeEnabled())
    expect(agentHost.create).not.toHaveBeenCalled()
  })

  it('refreshes actual task content without dropping the draft or selected task', async () => {
    const { bridge, first, repository, target } = creationFixture()
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'a'.repeat(64) }
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Actual UI task' })
    await user.type(await screen.findByRole('textbox', { name: 'Message Agent Host' }), 'Draft stays here')
    vi.mocked(bridge.refresh).mockResolvedValue({ current: { ...first, tasks: [{ ...first.tasks[0], title: 'Changed on disk' }] }, recent: [first] })
    await user.click(screen.getByRole('button', { name: 'Refresh workspace' }))
    expect(await screen.findByRole('tab', { name: 'Changed on disk' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Draft stays here')
  })

  it('handles an empty real workspace without inventing demo tasks', async () => {
    const { bridge, first } = fixtures()
    vi.mocked(bridge.openFolder).mockResolvedValue({ current: { ...first, tasks: [] }, recent: [first] })
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    expect(await screen.findByRole('heading', { name: 'No tasks in this workspace' })).toBeInTheDocument()
    expect(screen.queryByText('Sample task')).not.toBeInTheDocument()
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
  })

  it('does not discover or migrate old browser session links while opening a workspace', async () => {
    const { bridge, first } = fixtures()
    const key = `taskcontinuum:session-bindings:v1:${first.id}`
    const content = JSON.stringify({ 'T-0002': { id: 'legacy-session', title: 'Private conversation title' } })
    localStorage.setItem(key, content)
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Actual UI task' })
    expect(screen.queryByRole('button', { name: 'Review links' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save links to workspace' })).not.toBeInTheDocument()
    expect(screen.queryByText('legacy-session')).not.toBeInTheDocument()
    expect(screen.queryByText('Private conversation title')).not.toBeInTheDocument()
    expect(bridge).not.toHaveProperty('migrateSessionLinks')
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(localStorage.getItem(key)).toBe(content)
  })

  it('keeps the original AH binding visible and detachable when its Host is unavailable', async () => {
    const { bridge, first, repository, target, agentHost } = creationFixture()
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'c'.repeat(64) }
    vi.mocked(agentHost.watch).mockRejectedValue(new Error('The original Agent Host is unavailable.'))
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The original Agent Host is unavailable.')
    await user.click(screen.getByRole('button', { name: 'Chat details' }))
    const unavailableDetails = screen.getByRole('dialog', { name: 'Chat details' })
    expect(within(unavailableDetails).getByText(target.sessionId)).toBeInTheDocument()
    await user.click(within(unavailableDetails).getByRole('button', { name: 'Close Chat details' }))
    expect(screen.getByRole('button', { name: 'Send to Agent Host' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Chat details' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Chat details' })).getByRole('button', { name: 'Detach conversation' }))
    await user.click(screen.getByRole('button', { name: `Unlink ${target.sessionId}` }))
    const confirmation = screen.getByRole('region', { name: 'Detach conversation' })
    await user.click(within(confirmation).getByRole('button', { name: 'Detach session' }))
    await waitFor(() => expect(bridge.updateSessionLink).toHaveBeenCalledWith({
      workspaceId: first.id, taskId: 'T-0002', sessionId: null, detachTarget: target, expectedRevision: 'c'.repeat(64),
    }))
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
  })

  it('does not silently reassign a session that belongs to another task', async () => {
    const { bridge, first, repository, target, agentHost } = creationFixture()
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Another task' })
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0003': [{ provider: 'agent-host', ...target }] } }, revision: 'd'.repeat(64) }
    vi.mocked(agentHost.list).mockResolvedValue({ sessions: [{ ...target, title: 'Existing Host work', provider: 'copilotcli', updatedAt: '', canSend: true }], warnings: [] })
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await screen.findByRole('tab', { name: 'Actual UI task' })
    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    await user.click(screen.getByRole('tab', { name: 'Link' }))
    const row = await screen.findByRole('button', { name: 'Link Existing Host work to T-0002' })
    expect(row).toBeDisabled()
    expect(screen.getByText('Linked to T-0003')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    expect(taskSessionLinks(repository[first.id].document.bindings, 'T-0003')).toEqual([{ provider: 'agent-host', ...target }])
    expect(agentHost.create).not.toHaveBeenCalled()
    expect(agentHost.send).not.toHaveBeenCalled()
  })

  it('keeps detach confirmation recoverable and cannot remove a binding changed by a notification', async () => {
    const { bridge, first, repository, target } = creationFixture()
    const remote = gitSyncUiFixture()
    window.remoteVSCode = remote.remote
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } }, revision: 'a'.repeat(64) }
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await user.click(await screen.findByRole('button', { name: 'Chat details' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Chat details' })).getByRole('button', { name: 'Detach conversation' }))
    await user.click(screen.getByRole('button', { name: `Unlink ${target.sessionId}` }))
    const confirmation = screen.getByRole('region', { name: 'Detach conversation' })
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: {} }, revision: 'b'.repeat(64) }
    await act(async () => remote.notifyBindings())
    expect(await within(confirmation).findByRole('alert')).toHaveTextContent('The task binding changed.')
    expect(within(confirmation).getByRole('button', { name: 'Detach session' })).toBeDisabled()
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
    await user.click(within(confirmation).getByRole('button', { name: 'Keep conversation' }))
    expect(screen.queryByRole('region', { name: 'Detach conversation' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Tasks' }))
    expect(screen.getByRole('combobox', { name: 'Workspace' })).toBeEnabled()
  })

  it('drags sessions into a custom order, cycles shortcuts in that order, and restores it across restart without rebinding', async () => {
    const { bridge, sessions, agentHost } = sessionShortcutFixture()
    const expectedKeys = [sessions[2], sessions[0], sessions[1]].map((target) => sessionBindingKey({ agentHost: target }))
    const user = userEvent.setup()
    await bridge.openFolder()
    const mounted = render(<App />)
    const composer = await screen.findByRole('textbox', { name: 'Message Agent Host' })
    await user.type(composer, 'Keep first session draft')
    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    const tree = await screen.findByRole('tree', { name: 'Sessions for T-0002' })
    const itemKeys = (container: HTMLElement) => within(container).getAllByRole('treeitem').map((item) => item.getAttribute('data-session-key'))
    expect(itemKeys(tree)).toEqual(sessions.map((target) => sessionBindingKey({ agentHost: target })))

    const items = within(tree).getAllByRole('treeitem')
    const thirdRow = items[2].querySelector('.session-tree-row')!
    fireEvent.dragStart(thirdRow)
    fireEvent.dragOver(items[0])
    fireEvent.drop(items[0])
    expect(itemKeys(tree)).toEqual(expectedKeys)
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Keep first session draft')
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()

    // Ctrl+Shift+PageUp from sessions[0] (now at index 1) moves up to sessions[2] (now at index 0).
    expect(fireEvent.keyDown(window, { key: 'PageUp', ctrlKey: true, shiftKey: true })).toBe(false)
    await waitFor(() => expect(agentHost.watch).toHaveBeenLastCalledWith(sessions[2]))

    mounted.unmount()
    render(<App />)
    await screen.findByRole('textbox', { name: 'Message Agent Host' })
    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    const restoredTree = await screen.findByRole('tree', { name: 'Sessions for T-0002' })
    expect(itemKeys(restoredTree)).toEqual(expectedKeys)
    expect(bridge.updateSessionLink).not.toHaveBeenCalled()
  })

  it('shows a clear awaiting-sync status in chat and sidebar instead of reporting unlinked or missing sessions', async () => {
    const { first, repository, target } = creationFixture()
    const git = gitSyncUiFixture()
    const pendingOp = 'f'.repeat(64)
    git.api.cancelPendingBinding = vi.fn(async () => {
      git.setStatus({ ...git.getStatus(), awaitingSync: [] })
      git.notify()
      return true
    })
    git.setStatus({
      ...git.getStatus(),
      enabled: true,
      state: 'idle',
      revision: 'a'.repeat(64),
      awaitingSync: [{ operationId: pendingOp, taskId: 'T-0002' }],
    })
    window.remoteVSCode = git.remote
    repository[first.id] = { document: { schemaVersion: '2.1', bindings: {} }, revision: 'a'.repeat(64) }
    localStorage.setItem(`taskcontinuum:workbench-selection:v2:${first.id}`, JSON.stringify({
      version: 2,
      taskId: 'T-0002',
      openTaskIds: ['T-0002'],
      sessions: { 'T-0002': sessionBindingKey({ agentHost: target }) },
    }))
    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))

    expect(await screen.findByRole('heading', { name: 'Session links waiting for Git sync' })).toBeInTheDocument()
    expect(screen.queryByText(/No Agent Host chat is linked to T-0002/)).not.toBeInTheDocument()
    expect(screen.queryByText(/last selected session is no longer linked/)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Browse Agent Host sessions' }))
    const sidebar = screen.getByRole('complementary', { name: 'Agent Host sessions' })
    expect(within(sidebar).getByRole('status', { name: 'Pending binding synchronization' }))
      .toHaveTextContent('waiting for the publishing device to finish Git synchronization')
    expect(within(sidebar).queryByText('No sessions linked to this task.')).not.toBeInTheDocument()

    await user.click(within(sidebar).getByRole('button', { name: 'Sync now' }))
    expect(git.api.syncNow).toHaveBeenCalledOnce()

    await user.click(within(sidebar).getByRole('button', { name: 'Remote devices' }))
    const dialog = screen.getByRole('dialog', { name: 'Remote devices' })
    await user.click(within(dialog).getByRole('button', { name: 'Cancel pending for T-0002' }))
    expect(git.api.cancelPendingBinding).toHaveBeenCalledExactlyOnceWith('T-0002', [pendingOp], 'a'.repeat(64))
  })

  it('preserves unsent drafts when closing a Task Page tab (including the last tab or a split pane) and reopening it', async () => {
    const { first, repository, target } = creationFixture()
    const secondTarget = agentHostTargetFixture('second-task-session')
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Companion task' })
    repository[first.id] = {
      document: {
        schemaVersion: '2.1',
        bindings: {
          'T-0002': [{ provider: 'agent-host', ...target }],
          'T-0003': [{ provider: 'agent-host', ...secondTarget }],
        },
      },
      revision: 'a'.repeat(64),
    }

    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))

    // Type an unsent draft in T-0002 ("Actual UI task"), then close its tab completely (last open tab -> empty tabs).
    const composer = await screen.findByRole('textbox', { name: 'Message Agent Host' })
    await user.type(composer, 'Keep this unsent draft across tab close')
    await user.click(screen.getByRole('button', { name: 'Close Actual UI task' }))
    expect(within(screen.getByRole('tablist', { name: 'Open tasks' })).queryAllByRole('tab')).toEqual([])

    // Reopen T-0002 from Quick Open -> unsent draft is intact!
    await user.keyboard('{Control>}p{/Control}')
    await user.click(within(screen.getByRole('dialog', { name: 'Quick open' })).getByRole('button', { name: /Actual UI task/ }))
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' }))
      .toHaveValue('Keep this unsent draft across tab close')

    // Also open T-0003 in a split pane, type a draft in Split Pane 2, close Split Pane 2, and open T-0003 in Pane 1 -> draft is intact!
    await user.keyboard('{Control>}\\{/Control}')
    const pane2 = await screen.findByRole('region', { name: 'Screen pane 2' })
    await user.click(within(pane2).getByLabelText('Chat header'))
    await user.keyboard('{Control>}p{/Control}')
    await user.click(within(screen.getByRole('dialog', { name: 'Quick open' })).getByRole('button', { name: /Companion task/ }))
    const pane2Composer = within(pane2).getByRole('textbox', { name: 'Message Agent Host' })
    await user.type(pane2Composer, 'Draft written inside split pane before close')
    await user.click(within(pane2).getByRole('button', { name: 'Close split pane' }))
    expect(screen.queryByRole('region', { name: 'Screen pane 2' })).not.toBeInTheDocument()

    await user.keyboard('{Control>}p{/Control}')
    await user.click(within(screen.getByRole('dialog', { name: 'Quick open' })).getByRole('button', { name: /Companion task/ }))
    expect(await screen.findByRole('textbox', { name: 'Message Agent Host' }))
      .toHaveValue('Draft written inside split pane before close')
  })

  it('forks a session from right-click context menu and auto-links it to the chosen task in the background without blocking UI', async () => {
    const { bridge, first, repository, target, agentHost } = creationFixture()
    first.tasks.push({ ...first.tasks[0], id: 'T-0003', title: 'Target feature task' })
    repository[first.id] = {
      document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } },
      revision: 'a'.repeat(64),
      localOwner: target.owner,
    }
    vi.mocked(agentHost.list).mockResolvedValue({
      sessions: [{ ...target, title: 'Guide', provider: 'copilotcli', updatedAt: '', canSend: true }],
      warnings: [],
    })

    let resolveFork!: (forked: AgentHostSession) => void
    agentHost.forkSession = vi.fn(
      () => new Promise<AgentHostSession>((resolve) => { resolveFork = resolve }),
    )

    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))
    await user.click(await screen.findByRole('button', { name: 'Agent Host sessions' }))

    const sidebar = await screen.findByRole('complementary', { name: 'Agent Host sessions' })
    const guideBtn = await within(sidebar).findByRole('button', { name: 'Open Guide' })
    await user.pointer({ target: guideBtn, keys: '[MouseRight]' })

    const forkMenuItem = await screen.findByRole('menuitem', { name: 'Fork Session' })
    fireEvent.mouseEnter(forkMenuItem.parentElement!)
    const submenu = await screen.findByRole('menu', { name: 'Fork session to task' })
    await user.click(within(submenu).getByRole('menuitem', { name: /T-0003 · Target feature task/ }))

    // Menu closed immediately and UI remains 100% interactive while forkSession is in flight!
    expect(screen.queryByRole('menu', { name: 'Session view actions' })).not.toBeInTheDocument()
    expect(await screen.findByText(/Forking "Guide" to T-0003/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Switch workspace folder' })).toBeEnabled()
    await user.type(screen.getByRole('textbox', { name: 'Message Agent Host' }), 'Still typing without UI freeze')
    expect(screen.getByRole('textbox', { name: 'Message Agent Host' })).toHaveValue('Still typing without UI freeze')

    const forkedTarget = {
      sessionId: 'ahp-session:/forked-independent-uuid',
      chatId: 'ahp-chat://forked-chat/new',
      owner: target.owner,
    }
    await act(async () => {
      resolveFork({
        ...forkedTarget,
        title: 'Guide (Fork)',
        provider: 'copilotcli',
        updatedAt: new Date().toISOString(),
        canSend: true,
      })
    })

    await waitFor(() => expect(bridge.updateSessionLink).toHaveBeenCalledWith({
      workspaceId: first.id,
      taskId: 'T-0003',
      sessionId: forkedTarget.sessionId,
      agentHost: { chatId: forkedTarget.chatId },
      owner: target.owner,
      expectedRevision: 'a'.repeat(64),
    }))
    await waitFor(() => expect(screen.queryByText(/Forking "Guide" to T-0003/)).not.toBeInTheDocument())
    expect(taskSessionLinks(repository[first.id].document.bindings, 'T-0003')).toEqual([
      { provider: 'agent-host', ...forkedTarget },
    ])
  })

  it('creates a new task and a remote worker session in the background without blocking chat typing, sidebar navigation, or task switching', async () => {
    const { bridge, first, repository, target, agentHost } = creationFixture()
    const remoteOwner = { clientId: '00000000-0000-4000-8000-000000000099', machineName: 'DJEK5-Remote' }
    const remoteWorker: AgentHostWorker = {
      id: 'worker-djek5',
      owner: remoteOwner,
      state: 'connected',
      hosts: [{ hostId: 'remote-host-1', name: 'Remote VS Code Host', available: true }],
      workspaces: [{
        id: 'remote-ws-1',
        name: 'Shared project',
        canSend: true,
        taskState: 'available',
        expectedRevision: 'a'.repeat(64),
      }],
    }
    repository[first.id] = {
      document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ provider: 'agent-host', ...target }] } },
      revision: 'a'.repeat(64),
      localOwner: target.owner,
    }
    vi.mocked(agentHost.creationWorkers).mockResolvedValue([remoteWorker])
    vi.mocked(agentHost.creations).mockResolvedValue([])
    vi.mocked(bridge.getTaskCreationContext).mockResolvedValue({
      workspaceId: first.id,
      root: first.root,
      members: [{ id: 'owner', name: 'Owner' }],
      levels: [{ id: 'epic', title: 'Epic', rank: 0 }, { id: 'task', title: 'Task', rank: 1 }, { id: 'subtask', title: 'Subtask', rank: 2 }],
      parents: [],
      types: ['feature', 'bug', 'chore', 'spike', 'doc', 'ops'],
      priorities: ['P0', 'P1', 'P2', 'P3'],
      defaults: { owner: 'owner', level: 'task', type: 'feature', priority: 'P2' },
    })

    let resolveCreateTask!: (res: { state: WorkspaceState; taskId: string }) => void
    vi.mocked(bridge.createTask).mockImplementation(
      () => new Promise((resolve) => { resolveCreateTask = resolve }),
    )

    let resolveRemoteCreate!: (res: AgentHostCreation) => void
    vi.mocked(agentHost.create).mockImplementation(
      () => new Promise((resolve) => { resolveRemoteCreate = resolve }),
    )

    const user = userEvent.setup()
    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open workspace folder' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Open workspace folder' }))

    // 1. Trigger Create New Task -> modal closes immediately, UI is NOT inert, user keeps typing in T-0002 chat!
    await user.keyboard('{Control>}n{/Control}')
    const taskDialog = await screen.findByRole('dialog', { name: 'Create task' })
    await waitFor(() => expect(bridge.getTaskCreationContext).toHaveBeenCalledWith(first.id))
    await user.type(within(taskDialog).getByRole('textbox', { name: 'Task title' }), 'Async background task')
    await user.click(within(taskDialog).getByRole('button', { name: 'Create task' }))

    expect(screen.queryByRole('dialog', { name: 'Create task' })).not.toBeInTheDocument()
    expect(document.querySelector('.workbench')).not.toHaveAttribute('inert')
    expect(screen.getByRole('button', { name: 'Switch workspace folder' })).toBeEnabled()
    expect(screen.getByText(/Creating task "Async background task"/)).toBeInTheDocument()

    const composer = await screen.findByRole('textbox', { name: 'Message Agent Host' })
    composer.focus()
    await user.type(composer, 'Typing while task + git push run')
    expect(composer).toHaveValue('Typing while task + git push run')

    // Resolve createTask while user has focus in T-0002's composer -> adds T-0003 without stealing typing focus!
    const createdTaskRecord = {
      ...first.tasks[0],
      id: 'T-0003',
      title: 'Async background task',
      documents: { readme: '# Async background task\n\nFree-form notes.', requirements: '# Async background task\n\nFree-form notes.', plan: null, checklist: null },
    }
    const updatedSnapshot: WorkspaceSnapshot = { ...first, tasks: [...first.tasks, createdTaskRecord] }
    await act(async () => {
      resolveCreateTask({ state: { current: updatedSnapshot, recent: [updatedSnapshot] }, taskId: 'T-0003' })
    })
    await waitFor(() => expect(screen.queryByText(/Creating task "Async background task"/)).not.toBeInTheDocument())
    expect(composer).toHaveValue('Typing while task + git push run')
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')

    // 2. Switch to T-0003, start Create Remote New Session, then IMMEDIATELY close sidebar and switch back to T-0002 to keep typing!
    await user.click(screen.getByRole('tab', { name: 'Async background task' }))
    await user.click(screen.getByRole('button', { name: 'Agent Host sessions' }))
    const sidebar = await screen.findByRole('complementary', { name: 'Agent Host sessions' })
    await user.click(within(sidebar).getByRole('tab', { name: 'Create' }))

    await waitFor(() => expect(within(sidebar).getByRole('combobox', { name: 'Remote worker' })).toBeEnabled())
    await user.selectOptions(within(sidebar).getByRole('combobox', { name: 'Remote worker' }), 'worker-djek5')
    await user.selectOptions(within(sidebar).getByRole('combobox', { name: 'Shared worker workspace' }), 'remote-ws-1')
    await user.selectOptions(within(sidebar).getByRole('combobox', { name: 'Exact Agent Host' }), 'remote-host-1')
    await user.click(within(sidebar).getByRole('button', { name: 'Create and assign to T-0003' }))

    // Immediately close sidebar and switch back to T-0002 while remote SSH session creation is still pending!
    expect(await screen.findByText(/Creating session on DJEK5-Remote for T-0003/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Switch workspace folder' })).toBeEnabled()
    await user.click(within(sidebar).getByRole('button', { name: 'Hide session sidebar' }))
    expect(screen.queryByRole('complementary', { name: 'Agent Host sessions' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Actual UI task' }))

    // Remote worker finishes creating the session in the background!
    const remoteSession: AgentHostSession = {
      sessionId: 'ahp-session:/remote-created-uuid',
      chatId: 'ahp-chat://default/remote',
      owner: remoteOwner,
      title: 'Remote Copilot Chat',
      provider: 'copilotcli',
      updatedAt: new Date().toISOString(),
      canSend: true,
    }
    const createdReq = vi.mocked(agentHost.create).mock.calls[0][0]
    repository[first.id] = {
      document: {
        schemaVersion: '2.1',
        bindings: {
          'T-0002': [{ provider: 'agent-host', ...target }],
          'T-0003': [{ provider: 'agent-host', sessionId: remoteSession.sessionId, chatId: remoteSession.chatId, owner: remoteOwner }],
        },
      },
      revision: 'b'.repeat(64),
      localOwner: target.owner,
    }
    await act(async () => {
      resolveRemoteCreate({
        ...createdReq,
        state: 'ready',
        session: remoteSession,
      })
    })

    await waitFor(() => expect(screen.queryByText(/Creating session on DJEK5-Remote for T-0003/)).not.toBeInTheDocument())
    // Switching back to T-0003 immediately connects to the newly created remote session!
    await user.click(screen.getByRole('tab', { name: 'Async background task' }))
    await waitFor(() => expect(agentHost.watch).toHaveBeenCalledWith({
      sessionId: remoteSession.sessionId,
      chatId: remoteSession.chatId,
      owner: remoteOwner,
    }))
  })

  it('selects a task on right-click and deletes the task, child tasks, and bound sessions non-blockingly in authorization order', async () => {
    const { first, repository, bridge, agentHost, target } = creationFixture()
    const childTarget: AgentHostTarget = {
      sessionId: 'ahp-session:/child-bound',
      chatId: 'ahp-chat:/child-bound/main',
      owner: target.owner,
    }
    first.tasks.push(
      { ...first.tasks[0], id: 'T-0003', title: 'Target parent task', kind: 'epic' },
      { ...first.tasks[0], id: 'T-0004', title: 'Nested child task', kind: 'task', parentId: 'T-0003' },
    )
    repository[first.id] = {
      document: {
        schemaVersion: '2.1',
        bindings: {
          'T-0003': [{ provider: 'agent-host', ...target }],
          'T-0004': [{ provider: 'agent-host', ...childTarget }],
        },
      },
      revision: 'a'.repeat(64),
      localOwner: target.owner,
    }

    const callOrder: string[] = []
    let resolveDeleteTask!: () => void
    agentHost.disposeSession = vi.fn(async (disposedTarget) => {
      callOrder.push(`dispose:${disposedTarget.sessionId}`)
    })
    bridge.deleteTask = vi.fn(async ({ taskId }) => {
      callOrder.push(`deleteTask:${taskId}`)
      await new Promise<void>((resolve) => { resolveDeleteTask = resolve })
      delete repository[first.id].document.bindings['T-0003']
      delete repository[first.id].document.bindings['T-0004']
      const nextFirst: WorkspaceSnapshot = {
        ...first,
        tasks: first.tasks.filter((item) => item.id !== 'T-0003' && item.id !== 'T-0004'),
      }
      return {
        state: { current: nextFirst, recent: [nextFirst] },
        deletedTaskIds: ['T-0003', 'T-0004'],
      }
    })

    const user = userEvent.setup()
    const { container } = render(<App />)
    await user.click(await screen.findByRole('button', { name: 'Open workspace folder' }))
    expect(screen.getByRole('tab', { name: 'Actual UI task' })).toHaveAttribute('aria-selected', 'true')

    // Right-click unselected task T-0003 in TaskTree -> selects T-0003 immediately and opens context menu!
    const parentTreeItem = screen.getByRole('treeitem', { name: /T-0003/ })
    await user.pointer({ target: within(parentTreeItem).getByText('Target parent task'), keys: '[MouseRight]' })
    expect(screen.getByRole('tab', { name: 'Target parent task' })).toHaveAttribute('aria-selected', 'true')

    await user.click(await screen.findByRole('menuitem', { name: /Delete Task\.\.\./ }))
    const dialog = await screen.findByRole('dialog', { name: 'Delete T-0003' })
    expect(within(dialog).getByText(/and 1 child task/)).toBeInTheDocument()
    const sessionCheckbox = within(dialog).getByRole('checkbox', { name: 'Delete 2 bound sessions on Agent Host' })
    expect(sessionCheckbox).toBeChecked()

    await user.click(within(dialog).getByRole('button', { name: 'Delete task' }))

    // Dialog closes immediately, workbench stays interactive (no inert attribute), and tasks disappear optimistically at 0ms!
    expect(screen.queryByRole('dialog', { name: 'Delete T-0003' })).not.toBeInTheDocument()
    expect(container.querySelector('.workbench')).not.toHaveAttribute('inert')
    expect(screen.queryByRole('treeitem', { name: /T-0003/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('treeitem', { name: /T-0004/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Target parent task' })).not.toBeInTheDocument()

    // Bound sessions are disposed BEFORE workspace.deleteTask revokes authorization!
    await waitFor(() => expect(bridge.deleteTask).toHaveBeenCalledWith({ workspaceId: first.id, taskId: 'T-0003' }))
    expect(callOrder).toEqual([
      `dispose:${target.sessionId}`,
      `dispose:${childTarget.sessionId}`,
      'deleteTask:T-0003',
    ])

    await act(async () => {
      resolveDeleteTask()
    })
  })
})