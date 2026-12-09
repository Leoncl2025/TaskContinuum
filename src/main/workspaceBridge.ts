import { app, dialog, ipcMain, shell } from 'electron'
import { dirname, join } from 'node:path'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { WorkspaceState } from '../shared/workspace'
import { WorkspaceStore } from './workspaceStore'
import type { AgentHostTarget } from '../shared/agentHost'
import { handleDesktopOperation, handleDesktopReadOperation } from './desktopOperations'

export function registerWorkspaceBridge(
  requireWindow: (event: IpcMainInvokeEvent) => BrowserWindow,
  verifyAgentHost?: (root: string, target: AgentHostTarget) => Promise<AgentHostTarget>,
  onOpen?: (root: string) => Promise<void>,
  onWorkspaceRootChanged?: (root: string | undefined) => void,
  requireReadWindow: (event: IpcMainInvokeEvent) => BrowserWindow = requireWindow,
  onBindingsMutated?: () => void,
  onTasksDeleted?: (root: string, deletedTaskIds: readonly string[]) => Promise<void>,
) {
  const store = new WorkspaceStore(app.getPath('userData'), process.env.TASKCONTINUUM_WORKSPACE, verifyAgentHost)
  const taskCli = app.isPackaged
    ? join(dirname(app.getAppPath()), 'cli', 'task-documents.cjs')
    : join(app.getAppPath(), 'scripts', 'task-documents.mjs')
  function scheduleOpen(state: WorkspaceState): WorkspaceState {
    if (state.current && onOpen) {
      void onOpen(state.current.root).catch(() => {})
    }
    onWorkspaceRootChanged?.(state.current?.root)
    return state
  }
  async function authorize(state: WorkspaceState): Promise<WorkspaceState> {
    if (state.current) await onOpen?.(state.current.root)
    onWorkspaceRootChanged?.(state.current?.root)
    return state
  }
  function handle<Result>(channel: string, action: (window: BrowserWindow, value: unknown) => Promise<Result>, guard = requireWindow): void {
    handleDesktopOperation(ipcMain, `workspace:${channel}`, (event, value: unknown) => action(guard(event), value))
  }
  function handleRead<Result>(channel: string, action: (window: BrowserWindow, value: unknown) => Promise<Result>, guard = requireWindow): void {
    handleDesktopReadOperation(ipcMain, `workspace:${channel}`, (event, value: unknown) => action(guard(event), value))
  }
  handleRead('state', async () => scheduleOpen(await store.getState()), requireReadWindow)
  handle('open-folder', async (window) => {
    const state = await store.getState()
    const chosen = await dialog.showOpenDialog(window, { title: 'Open Task Continuum workspace', properties: ['openDirectory'], defaultPath: state.current?.root ?? process.cwd() })
    if (chosen.canceled || !chosen.filePaths[0]) return null
    return scheduleOpen(await store.openFolder(chosen.filePaths[0]))
  })
  handle('choose-parent-folder', async (window) => {
    const state = await store.getState()
    const chosen = await dialog.showOpenDialog(window, {
      title: 'Choose the parent folder for a new task repository',
      properties: ['openDirectory'],
      defaultPath: state.current ? dirname(state.current.root) : process.cwd(),
    })
    return chosen.canceled ? null : chosen.filePaths[0] ?? null
  })
  handle('create-repository', async (_window, request) => scheduleOpen(await store.createRepository(request)))
  handleRead('task-creation-context', async (_window, id) => store.getTaskCreationContext(id))
  handle('create-task', async (_window, request) => { const created = await store.createTask(request); onBindingsMutated?.(); return created })
  handle('delete-task', async (_window, request) => {
    await authorize(await store.getState())
    const result = await store.deleteTask(request, onTasksDeleted)
    onBindingsMutated?.()
    return result
  })
  handleRead('task-agent-instructions', async (_window, request) => store.getTaskAgentInstructions(request, taskCli))
  handleRead('repository-status', async (_window, id) => store.getRepositoryStatus(id))
  handle('open-repository-creation', async (_window, id) => { await shell.openExternal(await store.getRepositoryCreationUrl(id)) })
  handleRead('repository-push-plan', async (_window, request) => store.getRepositoryPushPlan(request))
  handle('verify-repository-publication', async (_window, request) => store.verifyRepositoryPublication(request))
  handle('open-recent', async (_window, id) => scheduleOpen(await store.openRecent(id)))
  handle('refresh', async () => { const refreshed = scheduleOpen(await store.refresh()); onBindingsMutated?.(); return refreshed })
  handle('close', async () => { const state = await store.closeWorkspace(); onWorkspaceRootChanged?.(undefined); return state })
  handleRead('session-links', async (_window, id) => { await authorize(await store.getState()); return store.getSessionLinks(id) }, requireReadWindow)
  handle('update-session-link', async (_window, request) => {
    await authorize(await store.getState())
    const updated = await store.updateSessionLink(request)
    onBindingsMutated?.()
    return updated
  })
  return { currentRoot: () => store.getCurrentRoot(), getState: () => store.getState() }
}