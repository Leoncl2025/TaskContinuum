import { dirname, join } from 'node:path'
import type { WorkspaceState } from '../shared/workspace'
import { WorkspaceStore } from './workspaceStore'
import type { DeleteWorkspaceTaskHooks } from './workspaceStore'
import type { AgentHostTarget } from '../shared/agentHost'
import { defaultElectronBackendRuntime } from './backendRuntime'
import type { BackendInvokeEvent, BackendPlatformRuntime, BackendWindowHandle } from './backendRuntime'
import { handleDesktopOperation, handleDesktopReadOperation } from './desktopOperations'

export function registerWorkspaceBridge<W extends BackendWindowHandle = BackendWindowHandle, E extends BackendInvokeEvent = BackendInvokeEvent>(
  requireWindow: (event: E) => W,
  verifyAgentHost?: (root: string, target: AgentHostTarget) => Promise<AgentHostTarget>,
  onOpen?: (root: string) => Promise<void>,
  onWorkspaceRootChanged?: (root: string | undefined) => void,
  requireReadWindow: (event: E) => W = requireWindow,
  onBindingsMutated?: () => void,
  onTasksDeleted?: DeleteWorkspaceTaskHooks | ((root: string, deletedTaskIds: readonly string[]) => Promise<void>),
  runtime: BackendPlatformRuntime = defaultElectronBackendRuntime(),
) {
  const store = new WorkspaceStore(runtime.getPath('userData'), process.env.TASKCONTINUUM_WORKSPACE, verifyAgentHost)
  const taskCli = runtime.isPackaged()
    ? join(dirname(runtime.getAppPath()), 'cli', 'task-documents.cjs')
    : join(runtime.getAppPath(), 'scripts', 'task-documents.mjs')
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
  function handle<Result>(channel: string, action: (window: W, value: unknown) => Promise<Result>, guard = requireWindow): void {
    handleDesktopOperation(runtime.ipc, `workspace:${channel}`, (event: E, value: unknown) => action(guard(event), value))
  }
  function handleRead<Result>(channel: string, action: (window: W, value: unknown) => Promise<Result>, guard = requireWindow): void {
    handleDesktopReadOperation(runtime.ipc, `workspace:${channel}`, (event: E, value: unknown) => action(guard(event), value))
  }
  handleRead('state', async () => scheduleOpen(await store.getState()), requireReadWindow)
  handle('open-folder', async (window) => {
    const state = await store.getState()
    const chosen = await runtime.showOpenDialog(window, { title: 'Open Task Continuum workspace', properties: ['openDirectory'], defaultPath: state.current?.root ?? process.cwd() })
    if (chosen.canceled || !chosen.filePaths[0]) return null
    return scheduleOpen(await store.openFolder(chosen.filePaths[0]))
  })
  handle('choose-parent-folder', async (window) => {
    const state = await store.getState()
    const chosen = await runtime.showOpenDialog(window, {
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
  handle('open-repository-creation', async (_window, id) => { await runtime.openExternal(await store.getRepositoryCreationUrl(id)) })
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
  return { currentRoot: () => store.getCurrentRoot(), getState: () => store.getState(), flush: () => store.flush() }
}