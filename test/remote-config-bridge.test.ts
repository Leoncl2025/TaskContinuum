import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserWindow } from 'electron'
import { registerGitSyncBridge } from '../src/main/remoteConfig/bridge'
import type { GitSyncActions } from '../src/main/remoteConfig/bridge'
import type { WorkspaceGitSyncStatus } from '../src/shared/gitSync'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, value?: unknown) => Promise<unknown>>(),
  consent: vi.fn<(window: unknown, options: { detail: string }) => Promise<{ response: number }>>(async () => ({ response: 0 })),
  open: vi.fn(async () => ''),
}))
vi.mock('electron', () => ({
  BrowserWindow: class {},
  ipcMain: { handle: (name: string, handler: (event: unknown, value?: unknown) => Promise<unknown>) => { mocks.handlers.set(name, handler) } },
  dialog: { showMessageBox: mocks.consent },
  shell: { openPath: mocks.open },
}))

beforeEach(() => {
  mocks.handlers.clear()
  mocks.consent.mockReset().mockResolvedValue({ response: 0 })
  mocks.open.mockReset().mockResolvedValue('')
})

function setup() {
  const status: WorkspaceGitSyncStatus = { enabled: false, state: 'disabled', intervalMs: 15000, pending: 0, provisionalTasks: [], peers: [], conflicts: [], revision: null }
  const service: GitSyncActions = {
    status: vi.fn(async () => status), enable: vi.fn(async () => {}), disable: vi.fn(async () => {}),
    syncNow: vi.fn(async () => {}), cancelPendingBinding: vi.fn(async () => {}), revokeDevice: vi.fn(async () => {}),
    setSettings: vi.fn(async () => {}), setMachineAlias: vi.fn(async () => {}),
  }
  const currentRoot = vi.fn(async () => 'Q:\\workspace')
  const requireWindow = vi.fn(() => new BrowserWindow())
  registerGitSyncBridge(requireWindow, currentRoot, service)
  const invoke = (name: string, value?: unknown) => {
    const handler = mocks.handlers.get(`remote-vscode:git-${name}`)
    if (!handler) throw new Error(`Missing handler ${name}`)
    return handler({}, value)
  }
  return { service, currentRoot, requireWindow, invoke }
}

describe('Git synchronization IPC boundary', () => {
  it('does not expose a legacy trust migration or compatibility switch', () => {
    setup()
    expect(mocks.handlers.has('remote-vscode:git-durable-trust')).toBe(false)
  })

  it('enables automatic workspace links directly without a confirmation dialog, preserves the selected root, and disallows disabling', async () => {
    const { service, invoke, currentRoot, requireWindow } = setup()
    expect(await invoke('enable')).toBe(true)
    expect(mocks.consent).not.toHaveBeenCalled()
    expect(service.enable).toHaveBeenCalledExactlyOnceWith('Q:\\workspace')
    expect(requireWindow).toHaveBeenCalled()
    currentRoot.mockResolvedValueOnce('Q:\\workspace').mockResolvedValueOnce('Q:\\different')
    await expect(invoke('enable')).rejects.toThrow('changed')
    expect(service.enable).toHaveBeenCalledTimes(1)
    await expect(invoke('disable')).rejects.toThrow('always enabled')
    expect(service.disable).not.toHaveBeenCalled()
  })

  it('validates typed settings and preserves explicit deletion rather than silently writing defaults', async () => {
    const { service, invoke } = setup()
    await invoke('setting', { key: 'autoLink', value: null, expectedRevision: null })
    expect(service.setSettings).toHaveBeenCalledExactlyOnceWith('Q:\\workspace', null, { autoLink: null })
    await expect(invoke('setting', { key: 'pollIntervalMs', value: 1, expectedRevision: null })).rejects.toThrow()
    await expect(invoke('setting', { key: 'connectTimeoutMs', value: 999999, expectedRevision: null })).rejects.toThrow()
    await expect(invoke('setting', { key: 'autoLink', value: 10, expectedRevision: null })).rejects.toThrow()
    expect(service.setSettings).toHaveBeenCalledTimes(1)
  })

  it('validates machine aliases and binds edits to the active workspace and observed revision', async () => {
    const { service, invoke, requireWindow } = setup()
    const deviceId = '10000000-0000-4000-8000-000000000002'
    const expectedRevision = 'a'.repeat(64)
    await invoke('machine-alias', { deviceId, alias: '  Build workstation  ', expectedRevision })
    expect(service.setMachineAlias).toHaveBeenCalledExactlyOnceWith('Q:\\workspace', deviceId, 'Build workstation', expectedRevision)
    await invoke('machine-alias', { deviceId, alias: '   ', expectedRevision })
    await invoke('machine-alias', { deviceId, alias: null, expectedRevision })
    expect(service.setMachineAlias).toHaveBeenLastCalledWith('Q:\\workspace', deviceId, null, expectedRevision)
    expect(requireWindow).toHaveBeenCalledTimes(3)
    for (const alias of ['x'.repeat(81), 'First\nSecond', '\nName', 'Name\n', 'Name\0', 'Name\u0085', 'Name\u2028', 42, {}, undefined]) {
      await expect(invoke('machine-alias', { deviceId, alias, expectedRevision })).rejects.toThrow()
    }
    await expect(invoke('machine-alias', { deviceId: 'machine-name', alias: 'Name', expectedRevision })).rejects.toThrow()
    await expect(invoke('machine-alias', { deviceId, alias: 'Name', expectedRevision: 'stale' })).rejects.toThrow()
    await expect(invoke('machine-alias', { deviceId, alias: 'Name', expectedRevision, root: 'Q:\\different' })).rejects.toThrow()
    expect(service.setMachineAlias).toHaveBeenCalledTimes(3)
    vi.mocked(service.setMachineAlias).mockRejectedValueOnce(new Error('The configuration changed on disk.'))
    await expect(invoke('machine-alias', { deviceId, alias: 'Name', expectedRevision })).rejects.toThrow('changed on disk')
    expect(service.enable).not.toHaveBeenCalled()
  })

  it('opens only the server-selected local editor and surfaces native failures', async () => {
    const { service, invoke } = setup()
    await expect(invoke('open-settings')).rejects.toThrow('Enable workspace')
    const status = await service.status('Q:\\workspace')
    vi.mocked(service.status).mockResolvedValue({ ...status, settingsFile: 'Q:\\appdata\\settings.json' })
    await invoke('open-settings', 'Q:\\untrusted-command')
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith('Q:\\appdata\\settings.json')
    mocks.open.mockResolvedValue('No associated editor.')
    await expect(invoke('open-settings')).rejects.toThrow('No associated editor')
  })

  it('requires native confirmation and validates revision-bound pending binding cancellation', async () => {
    const { service, invoke, currentRoot } = setup()
    const opId = 'a'.repeat(64)
    const rev = 'b'.repeat(64)
    expect(await invoke('cancel-pending-binding', { taskId: 'T-0072', operationIds: [opId], expectedRevision: rev })).toBe(false)
    expect(service.cancelPendingBinding).not.toHaveBeenCalled()
    mocks.consent.mockResolvedValue({ response: 1 })
    expect(await invoke('cancel-pending-binding', { taskId: 'T-0072', operationIds: [opId], expectedRevision: rev })).toBe(true)
    expect(service.cancelPendingBinding).toHaveBeenCalledExactlyOnceWith('Q:\\workspace', 'T-0072', [opId], rev)
    await expect(invoke('cancel-pending-binding', { taskId: 'bad', operationIds: [opId], expectedRevision: rev })).rejects.toThrow()
    await expect(invoke('cancel-pending-binding', { taskId: 'T-0072', operationIds: [opId, opId], expectedRevision: rev })).rejects.toThrow()
    currentRoot.mockResolvedValueOnce('Q:\\workspace').mockResolvedValueOnce('Q:\\other')
    await expect(invoke('cancel-pending-binding', { taskId: 'T-0072', operationIds: [opId], expectedRevision: rev })).rejects.toThrow('changed')
    expect(service.cancelPendingBinding).toHaveBeenCalledTimes(1)
  })
})
