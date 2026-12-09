import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentHostTargetFixture } from './immutable-bindings-fixture'

const ipc = vi.hoisted(() => ({
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
  on: vi.fn(),
  removeListener: vi.fn(),
  expose: vi.fn((name: string, value: unknown) => { Reflect.set(window, name, value) }),
}))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: ipc.expose },
  ipcRenderer: { invoke: ipc.invoke, on: ipc.on, removeListener: ipc.removeListener },
}))

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  await import('../src/preload/index')
})
afterEach(() => {
  for (const name of ['desktop', 'workspace', 'agentHost', 'groupSessions', 'remoteVSCode', 'updates', 'copilot', 'vscodeChat', 'sharedSessions']) Reflect.deleteProperty(window, name)
})

describe('native-only preload boundary', () => {
  it('forwards explicit link actions through scoped desktop IPC without exposing filesystem paths or shell commands', async () => {
    const links = window.desktop?.links
    if (!links) throw new Error('Link preload API missing.')
    const target = agentHostTargetFixture('linked-file')
    const open = { target, href: 'file:///C:/Work/report.txt', requestId: crypto.randomUUID() }
    const reference = { target, transferId: crypto.randomUUID() }
    const preview = { ...reference, fileId: crypto.randomUUID(), offset: 20 }
    await links.open(open)
    await links.status(reference)
    await links.preview(preview)
    await links.save(preview)
    await links.cancel(reference)
    await links.save({ ...preview, openAfterSave: true })
    await links.contextMenu?.('https://example.com/pull/42')
    expect(ipc.invoke.mock.calls).toEqual([
      ['desktop:chat-link-open', open],
      ['desktop:chat-link-status', reference],
      ['desktop:chat-link-preview', preview],
      ['desktop:chat-link-save', preview],
      ['desktop:chat-link-cancel', reference],
      ['desktop:chat-link-save', { ...preview, openAfterSave: true }],
      ['desktop:chat-link-menu', 'https://example.com/pull/42'],
    ])
    expect(links).not.toHaveProperty('openPath')
    expect(links).not.toHaveProperty('execute')
  })
  it('exposes scoped native full-screen state, toggle, and removable state notifications', async () => {
    const bridge = window.desktop
    if (!bridge) throw new Error('Desktop preload API missing.')
    ipc.invoke.mockResolvedValueOnce(false)
    expect(await bridge.getFullScreen()).toBe(false)
    await bridge.toggleFullScreen()
    expect(ipc.invoke.mock.calls).toEqual([['desktop:full-screen'], ['desktop:toggle-full-screen']])
    const changed = vi.fn()
    const unsubscribe = bridge.onFullScreenChanged(changed)
    expect(ipc.on).toHaveBeenCalledWith('desktop:full-screen-changed', expect.any(Function))
    const receive = ipc.on.mock.calls.find(([channel]) => channel === 'desktop:full-screen-changed')![1]
    receive({}, true)
    expect(changed).toHaveBeenCalledExactlyOnceWith(true)
    unsubscribe()
    expect(ipc.removeListener).toHaveBeenCalledExactlyOnceWith('desktop:full-screen-changed', receive)
  })

  it('exposes scoped session pop-out window actions without arbitrary URLs or filesystem paths', async () => {
    const windows = window.desktop?.windows
    if (!windows) throw new Error('Session windows preload API missing.')
    const target = agentHostTargetFixture('popout')
    await windows.getContext()
    await windows.open({ taskId: 'T-0001', target, draft: 'Hello' })
    await windows.focus({ taskId: 'T-0001', target })
    await windows.dock()
    await windows.dock({ taskId: 'T-0001', target, draft: 'Back' })
    await windows.list()
    expect(ipc.invoke.mock.calls).toEqual([
      ['desktop:window-context'],
      ['desktop:session-window-open', { taskId: 'T-0001', target, draft: 'Hello' }],
      ['desktop:session-window-focus', { taskId: 'T-0001', target }],
      ['desktop:session-window-dock'],
      ['desktop:session-window-dock', { taskId: 'T-0001', target, draft: 'Back' }],
      ['desktop:session-window-list'],
    ])
    const onChanged = vi.fn()
    const onActivate = vi.fn()
    const disposeChanged = windows.onChanged(onChanged)
    const disposeActivate = windows.onActivateSession(onActivate)
    disposeChanged()
    disposeActivate()
    expect(ipc.removeListener).toHaveBeenCalledTimes(2)
  })

  it('exposes scoped group session IPC without exposing filesystem paths or shell commands', async () => {
    const groups = window.groupSessions
    if (!groups) throw new Error('Group sessions preload API missing.')
    const target = agentHostTargetFixture('group-member')
    const groupId = `room:${crypto.randomUUID()}` as const
    const messageId = crypto.randomUUID()
    await groups.list()
    await groups.list('T-0001')
    await groups.get(groupId)
    await groups.create({ taskId: 'T-0001', title: 'Sync Room', participants: [{ handle: 'dev', taskId: 'T-0001', target }] })
    await groups.rename({ groupId, title: 'Updated Room' })
    await groups.updateParticipants({ groupId, participants: [{ handle: 'dev', taskId: 'T-0001', target }] })
    await groups.sendMessage({ groupId, messageId, text: '@dev check build' })
    await groups.resumeDelivery({ groupId, messageId, handle: 'dev' })
    await groups.delete(groupId)
    expect(ipc.invoke.mock.calls).toEqual([
      ['group-sessions:list'],
      ['group-sessions:list', 'T-0001'],
      ['group-sessions:get', groupId],
      ['group-sessions:create', { taskId: 'T-0001', title: 'Sync Room', participants: [{ handle: 'dev', taskId: 'T-0001', target }] }],
      ['group-sessions:rename', { groupId, title: 'Updated Room' }],
      ['group-sessions:update-participants', { groupId, participants: [{ handle: 'dev', taskId: 'T-0001', target }] }],
      ['group-sessions:send', { groupId, messageId, text: '@dev check build' }],
      ['group-sessions:resume-delivery', { groupId, messageId, handle: 'dev' }],
      ['group-sessions:delete', groupId],
    ])
    const listener = vi.fn()
    const dispose = groups.onChanged(listener)
    const receive = ipc.on.mock.calls.find(([channel]) => channel === 'group-sessions:changed')![1]
    receive({})
    expect(listener).toHaveBeenCalledOnce()
    dispose()
    expect(ipc.removeListener).toHaveBeenCalledWith('group-sessions:changed', receive)
  })

  it('exposes only native sessions, workspace metadata and retained desktop/device APIs', () => {
    expect(ipc.expose.mock.calls.map(([name]) => name).sort()).toEqual(['agentHost', 'desktop', 'groupSessions', 'remoteVSCode', 'updates', 'workspace'])
    for (const name of ['copilot', 'vscodeChat', 'sharedSessions']) expect(Reflect.has(window, name)).toBe(false)
    expect(window.workspace).not.toHaveProperty('migrateSessionLinks')
    expect(window.workspace).not.toHaveProperty('useDemo')
    expect(window.remoteVSCode).toBeDefined()
    expect(Object.keys(window.remoteVSCode ?? {}).sort()).toEqual(['devTunnels', 'devices', 'gitSync'])
    for (const name of ['list', 'connect', 'disconnect', 'forget', 'share', 'grants', 'revoke', 'importInvitation', 'exportIdentity']) expect(window.remoteVSCode).not.toHaveProperty(name)
    expect(Object.keys(window.remoteVSCode?.devices ?? {}).sort()).toEqual(['connect', 'disconnect', 'forget', 'list'])
    for (const name of ['share', 'unshare', 'recipients', 'pair', 'workspace', 'adoptLinks', 'import', 'revoke']) expect(window.remoteVSCode?.devices).not.toHaveProperty(name)
    expect(ipc.invoke).not.toHaveBeenCalled()
  })

  it('exposes parameterless update actions and removes update event listeners', async () => {
    const updates = window.updates
    if (!updates) throw new Error('Update preload API missing.')
    await updates.getState()
    await updates.check()
    await updates.setAutoCheck(false)
    await updates.openRelease()
    await updates.download()
    await updates.install()
    const id = crypto.randomUUID()
    await updates.respondToInstall(id, ['Unsent draft'])
    expect(ipc.invoke.mock.calls).toEqual([
      ['updates:getState'], ['updates:check'], ['updates:setAutoCheck', false],
      ['updates:openRelease'], ['updates:download'], ['updates:install'],
      ['updates:respondToInstall', id, ['Unsent draft']],
    ])
    const disposers = [updates.onState(vi.fn()), updates.onPrepareInstall(vi.fn()), updates.onInstallAborted(vi.fn())]
    for (const dispose of disposers) dispose()
    expect(ipc.removeListener.mock.calls).toEqual(ipc.on.mock.calls)
  })

  it('forwards only explicit creation, browser, terminal planning and read-only verification operations', async () => {
    const bridge = window.workspace
    if (!bridge) throw new Error('Workspace preload API missing.')
    const create = { parentPath: 'Q:\\parent', name: 'real-tasks' }
    const push = { workspaceId: 'a'.repeat(64), remoteUrl: 'https://github.com/fixture_emu/real-tasks.git' }
    await bridge.chooseParentFolder()
    await bridge.createRepository(create)
    await bridge.getRepositoryStatus(push.workspaceId)
    await bridge.openRepositoryCreation(push.workspaceId)
    await bridge.getRepositoryPushPlan(push)
    await bridge.verifyRepositoryPublication(push)
    await bridge.closeWorkspace()
    expect(ipc.invoke.mock.calls).toEqual([
      ['workspace:choose-parent-folder'],
      ['workspace:create-repository', create],
      ['workspace:repository-status', push.workspaceId],
      ['workspace:open-repository-creation', push.workspaceId],
      ['workspace:repository-push-plan', push],
      ['workspace:verify-repository-publication', push],
      ['workspace:close'],
    ])
    expect(bridge).not.toHaveProperty('publishRepository')
  })

  it('forwards explicit native send, queue, removeQueued, and cancel with the original target and model', async () => {
    const bridge = window.agentHost
    if (!bridge) throw new Error('Agent Host preload API missing.')
    const target = agentHostTargetFixture('original')
    await bridge.watch(target)
    await bridge.send(target, 'command-one', 'Explicit native request', undefined, { id: 'native-model' })
    await bridge.queue?.(target, 'queued-one', 'Queued follow-up', undefined, { id: 'native-model' })
    await bridge.removeQueued?.(target, 'queued-one')
    await bridge.cancel(target, 'turn-one')
    expect(ipc.invoke.mock.calls).toEqual([
      ['agent-host:watch', target],
      ['agent-host:send', target, 'command-one', 'Explicit native request', undefined, { id: 'native-model' }],
      ['agent-host:queue', target, 'queued-one', 'Queued follow-up', undefined, { id: 'native-model' }],
      ['agent-host:remove-queued', target, 'queued-one'],
      ['agent-host:cancel', target, 'turn-one'],
    ])
  })

  it('scopes terminal requests to a view and a single lease', async () => {
    const bridge = window.agentHost
    if (!bridge) throw new Error('Agent Host preload API missing.')
    const view = crypto.randomUUID()
    const lease = crypto.randomUUID()
    const resource = 'ahp-terminal:/existing'
    await bridge.terminal(view, resource, lease)
    await bridge.terminal(view, resource, lease, true)
    await bridge.releaseTerminal(view, resource, lease)
    expect(ipc.invoke.mock.calls).toEqual([
      ['agent-host:terminal', view, resource, lease, undefined],
      ['agent-host:terminal', view, resource, lease, true],
      ['agent-host:release-terminal', view, resource, lease],
    ])
  })

  it('forwards explicit uncertain-delivery review without sending a new message', async () => {
    const bridge = window.agentHost
    if (!bridge) throw new Error('Agent Host preload API missing.')
    const target = agentHostTargetFixture('review')
    const turnId = crypto.randomUUID()
    await bridge.resolveDelivery(target, turnId, 'check')
    await bridge.resolveDelivery(target, turnId, 'abandon', true)
    expect(ipc.invoke.mock.calls).toEqual([
      ['agent-host:resolve-delivery', target, turnId, 'check', undefined],
      ['agent-host:resolve-delivery', target, turnId, 'abandon', true],
    ])
    expect(ipc.invoke.mock.calls.some(([channel]) => channel === 'agent-host:send')).toBe(false)
  })

  it('does not expose per-task collaboration switches in preload', () => {
    const bridge = window.agentHost
    if (!bridge) throw new Error('Agent Host preload API missing.')
    expect(bridge).not.toHaveProperty('collaborationPolicy')
    expect(bridge).not.toHaveProperty('setCollaborationPolicy')
  })

  it('exposes root-scoped local creation without caller-selected paths, tasks, or remote workers', async () => {
    const bridge = window.agentHost
    if (!bridge) throw new Error('Agent Host preload API missing.')
    const request = { operationId: crypto.randomUUID(), hostId: 'local-host-123' }
    await bridge.localCreationHosts()
    await bridge.localCreations()
    await bridge.createLocal(request)
    await bridge.localCreationStatus(request.operationId)
    expect(ipc.invoke.mock.calls).toEqual([
      ['agent-host:local-creation-hosts'],
      ['agent-host:local-creations'],
      ['agent-host:create-local', request],
      ['agent-host:local-creation-status', request.operationId],
    ])
  })

  it('exposes scoped tool confirmation, user input elicitation, and active-turn steering IPC channels', async () => {
    const bridge = window.agentHost
    if (!bridge) throw new Error('Agent Host preload API missing.')
    const target = agentHostTargetFixture('codex-interactive')
    const turnId = crypto.randomUUID()
    const steerId = crypto.randomUUID()
    await bridge.steer?.(target, steerId, 'Focus on parser.ts', undefined)
    await bridge.steer?.(target, steerId, 'Bound to turn', undefined, turnId)
    await bridge.confirmToolCall?.(target, { turnId, toolCallId: 'cmd-1', approved: true, selectedOptionId: 'accept' })
    await bridge.respondToInput?.(target, { requestId: 'ask-1', response: 'accept', answers: { env: { state: 'submitted', value: { kind: 'text', value: 'staging' } } } })
    expect(ipc.invoke.mock.calls).toEqual([
      ['agent-host:steer', target, steerId, 'Focus on parser.ts', undefined],
      ['agent-host:steer', target, steerId, 'Bound to turn', undefined, turnId],
      ['agent-host:confirm-tool', target, { turnId, toolCallId: 'cmd-1', approved: true, selectedOptionId: 'accept' }],
      ['agent-host:respond-input', target, { requestId: 'ask-1', response: 'accept', answers: { env: { state: 'submitted', value: { kind: 'text', value: 'staging' } } } }],
    ])
  })

  it('exposes explicit task creation and agent instructions without opening or sending to Agent Host', async () => {
    const bridge = window.workspace
    if (!bridge) throw new Error('Workspace preload API missing.')
    const workspaceId = 'a'.repeat(64)
    const create = { workspaceId, draft: { title: 'First task' } }
    const agent = { workspaceId, goal: 'Create a sign-in task', parentId: null }
    await bridge.getTaskCreationContext(workspaceId)
    await bridge.createTask(create)
    await bridge.getTaskAgentInstructions(agent)
    expect(ipc.invoke.mock.calls).toEqual([
      ['workspace:task-creation-context', workspaceId],
      ['workspace:create-task', create],
      ['workspace:task-agent-instructions', agent],
    ])
  })

  it('forwards display-only machine alias edits separately from authenticated session targets', async () => {
    const bridge = window.remoteVSCode?.gitSync
    if (!bridge) throw new Error('Workspace synchronization preload API missing.')
    const deviceId = crypto.randomUUID()
    const revision = 'a'.repeat(64)
    await bridge.setMachineAlias(deviceId, 'Build workstation', revision)
    await bridge.setMachineAlias(deviceId, null, revision)
    expect(ipc.invoke.mock.calls).toEqual([
      ['remote-vscode:git-machine-alias', { deviceId, alias: 'Build workstation', expectedRevision: revision }],
      ['remote-vscode:git-machine-alias', { deviceId, alias: null, expectedRevision: revision }],
    ])
  })

  it('retains device connections, automatic revocation, Dev Tunnel controls and binding notification cleanup', async () => {
    const bridge = window.remoteVSCode
    if (!bridge?.devices || !bridge.devTunnels || !bridge.gitSync) throw new Error('Remote device preload APIs missing.')
    await bridge.devices.list()
    await bridge.devices.connect('automatic-device')
    await bridge.devices.disconnect('automatic-device')
    await bridge.devices.forget('automatic-device')
    await bridge.gitSync.revokeDevice('automatic-device')
    await bridge.gitSync.disable()
    await bridge.devTunnels.status(true)
    expect(ipc.invoke.mock.calls).toEqual([
      ['remote-vscode:devices'],
      ['remote-vscode:device-connect', 'automatic-device'],
      ['remote-vscode:device-disconnect', 'automatic-device'],
      ['remote-vscode:device-forget', 'automatic-device'],
      ['remote-vscode:git-revoke', 'automatic-device'],
      ['remote-vscode:git-disable'],
      ['remote-vscode:tunnel-status', true],
    ])
    const stop = bridge.gitSync.onBindingsChanged(vi.fn())
    expect(ipc.on).toHaveBeenCalledWith('remote-vscode:git-bindings-changed', expect.any(Function))
    stop()
    expect(ipc.removeListener).toHaveBeenCalledWith('remote-vscode:git-bindings-changed', ipc.on.mock.calls[0][1])
  })

  it('keeps status-only notifications separate from session binding changes', () => {
    const api = window.remoteVSCode!.gitSync!
    const status = vi.fn(), bindings = vi.fn()
    const stopStatus = api.onStatusChanged(status)
    const stopBindings = api.onBindingsChanged(bindings)
    const onStatus = ipc.on.mock.calls.find(([name]) => name === 'remote-vscode:git-status-changed')![1]
    const onBindings = ipc.on.mock.calls.find(([name]) => name === 'remote-vscode:git-bindings-changed')![1]
    onStatus({})
    expect(status).toHaveBeenCalledOnce()
    expect(bindings).not.toHaveBeenCalled()
    onBindings({})
    expect(bindings).toHaveBeenCalledOnce()
    stopStatus()
    stopBindings()
    expect(ipc.removeListener).toHaveBeenCalledWith('remote-vscode:git-status-changed', onStatus)
    expect(ipc.removeListener).toHaveBeenCalledWith('remote-vscode:git-bindings-changed', onBindings)
  })

  it('routes backend calls and streaming events directly over MessagePort with zero main-process hops and recovers on port swap', async () => {
    vi.resetModules()
    vi.clearAllMocks()
    const send = vi.fn()
    vi.doMock('electron', () => ({
      contextBridge: { exposeInMainWorld: ipc.expose },
      ipcRenderer: { invoke: ipc.invoke, on: ipc.on, removeListener: ipc.removeListener, send },
    }))
    try {
      await import('../src/preload/index')
      expect(send).toHaveBeenCalledWith('backend-port:request')
      const onConnect = ipc.on.mock.calls.find(([channel]) => channel === 'backend-port:connect')![1]
      const onDisconnected = ipc.on.mock.calls.find(([channel]) => channel === 'backend-port:disconnected')![1]
      const onOverrides = ipc.on.mock.calls.find(([channel]) => channel === 'backend-port:overrides')![1]

      const channel1 = new MessageChannel()
      const receivedOnBackend: Array<{ id: number; channel: string; args: unknown[] }> = []
      channel1.port2.onmessage = (ev) => {
        const msg = ev.data as { type: string; id: number; channel: string; args: unknown[] }
        if (msg.type === 'invoke') {
          receivedOnBackend.push({ id: msg.id, channel: msg.channel, args: msg.args })
          if (msg.channel === 'workspace:state') {
            channel1.port2.postMessage({ type: 'result', id: msg.id, ok: true, value: { current: null, recent: [] } })
          } else if (msg.channel === 'agent-host:watch') {
            channel1.port2.postMessage({ type: 'result', id: msg.id, ok: true, value: 'backend-watch-1' })
          } else if (msg.channel === 'agent-host:terminal') {
            channel1.port2.postMessage({ type: 'result', id: msg.id, ok: true, value: undefined })
          }
          // Leave 'agent-host:list' pending to verify crash-restart rejection on port swap!
        }
      }
      channel1.port2.start()

      onConnect({ ports: [channel1.port1] }, { overrides: [] })

      // 1. Direct MessagePort RPC — zero ipcRenderer.invoke hops!
      const state = await window.workspace!.getState()
      expect(state).toEqual({ current: null, recent: [] })
      expect(ipc.invoke).not.toHaveBeenCalled()

      // 2. Managed watch + terminal lease recovery across utilityProcess crash!
      const viewEvents: Array<{ id: string; view: { state: string } }> = []
      const unlistenView = window.agentHost!.onView((ev) => viewEvents.push(ev as { id: string; view: { state: string } }))
      const target = agentHostTargetFixture('direct-port')
      const clientWatchId = await window.agentHost!.watch(target)
      await window.agentHost!.terminal(clientWatchId, 'ahp-terminal:/t1', 'lease-1')

      channel1.port2.postMessage({
        type: 'event',
        channel: 'agent-host:view',
        args: [{ id: 'backend-watch-1', view: { target, state: 'connected', canSend: true, readOnly: false, terminals: {} } }],
      })
      await vi.waitFor(() => expect(viewEvents).toHaveLength(1))
      expect(viewEvents[0]).toMatchObject({ id: clientWatchId, view: { state: 'connected' } })

      // Crash notification immediately marks watch offline (never stuck showing fake Connected)!
      const pendingList = window.agentHost!.list('local')
      await vi.waitFor(() => expect(receivedOnBackend.some((c) => c.channel === 'agent-host:list')).toBe(true))
      onDisconnected({})
      await expect(pendingList).rejects.toThrow('Backend service restarted')
      expect(viewEvents.at(-1)).toMatchObject({ id: clientWatchId, view: { state: 'offline' } })

      // Replacement utilityProcess port automatically rebinds watch & terminal lease under same clientWatchId!
      const channel2 = new MessageChannel()
      const receivedOnBackend2: Array<{ channel: string; args: unknown[] }> = []
      channel2.port2.onmessage = (ev) => {
        const msg = ev.data as { type: string; id: number; channel: string; args: unknown[] }
        if (msg.type === 'invoke') {
          receivedOnBackend2.push({ channel: msg.channel, args: msg.args })
          if (msg.channel === 'agent-host:watch') {
            channel2.port2.postMessage({ type: 'result', id: msg.id, ok: true, value: 'backend-watch-2' })
            channel2.port2.postMessage({
              type: 'event',
              channel: 'agent-host:view',
              args: [{ id: 'backend-watch-2', view: { target, state: 'connected', canSend: true, readOnly: false, terminals: {} } }],
            })
          } else if (msg.channel === 'agent-host:terminal') {
            channel2.port2.postMessage({ type: 'result', id: msg.id, ok: true, value: undefined })
          } else if (msg.channel === 'agent-host:list') {
            channel2.port2.postMessage({ type: 'result', id: msg.id, ok: true, value: { sessions: [], warnings: [] } })
          }
        }
      }
      channel2.port2.start()
      onConnect({ ports: [channel2.port1] }, { overrides: [] })

      await vi.waitFor(() => expect(viewEvents.at(-1)).toMatchObject({ id: clientWatchId, view: { state: 'connected' } }))
      await vi.waitFor(() => expect(receivedOnBackend2).toContainEqual({
        channel: 'agent-host:terminal',
        args: ['backend-watch-2', 'ahp-terminal:/t1', 'lease-1', false],
      }))
      expect(await window.agentHost!.list('local')).toEqual({ sessions: [], warnings: [] })
      expect(ipc.invoke).not.toHaveBeenCalled()
      unlistenView()

      // 4. Overridden ipcMain channel seamlessly delegates only that channel to ipcRenderer.invoke!
      onOverrides({}, ['agent-host:list'])
      ipc.invoke.mockResolvedValueOnce({ sessions: [], warnings: ['from-ipc-override'] })
      expect(await window.agentHost!.list('local')).toEqual({ sessions: [], warnings: ['from-ipc-override'] })
      expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('agent-host:list', 'local')

      channel1.port1.close()
      channel1.port2.close()
      channel2.port1.close()
      channel2.port2.close()
    } finally {
      vi.doMock('electron', () => ({
        contextBridge: { exposeInMainWorld: ipc.expose },
        ipcRenderer: { invoke: ipc.invoke, on: ipc.on, removeListener: ipc.removeListener },
      }))
    }
  })
})
