import { useEffect, useRef, useState } from 'react'
import type { CreateWorkspaceRepositoryRequest, DeleteWorkspaceTaskRequest, DeleteWorkspaceTaskResult, WorkspaceState } from '../shared/workspace'
import type { CreateWorkspaceTaskRequest, CreateWorkspaceTaskResult } from '../shared/taskCreation'

export function useWorkspaces() {
  const bridge = window.workspace
  const [state, setState] = useState<WorkspaceState>({ current: null, recent: [] })
  const [busy, setBusy] = useState(Boolean(bridge))
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(false)
  const pending = useRef(Boolean(bridge))
  const activeWorkspaceId = useRef<string | null>(null)
  const backgroundTaskQueue = useRef<Promise<void>>(Promise.resolve())

  function applyWorkspaceState(next: WorkspaceState): void {
    activeWorkspaceId.current = next.current?.id ?? null
    setState(next)
    setError(next.warning ?? null)
  }

  useEffect(() => {
    mounted.current = true
    void bridge?.getState().then((value) => {
      if (mounted.current) applyWorkspaceState(value)
    }).catch((failure: unknown) => {
      if (mounted.current) setError(failure instanceof Error ? failure.message : 'The workspace could not be loaded.')
    }).finally(() => {
      pending.current = false
      if (mounted.current) setBusy(false)
    })
    return () => { mounted.current = false }
  }, [bridge])

  async function change<Result>(action: () => Promise<Result>, snapshot: (result: Result) => WorkspaceState | null): Promise<Result> {
    if (pending.current) throw new Error('Another workspace operation is still in progress.')
    pending.current = true
    setBusy(true)
    setError(null)
    try {
      const value = await action()
      const next = snapshot(value)
      if (mounted.current && next) applyWorkspaceState(next)
      return value
    } finally {
      pending.current = false
      if (mounted.current) setBusy(false)
    }
  }

  async function createTaskBackground(request: CreateWorkspaceTaskRequest): Promise<CreateWorkspaceTaskResult> {
    const api = nativeBridge()
    let outcome!: CreateWorkspaceTaskResult
    const op = backgroundTaskQueue.current.then(async () => {
      outcome = await api.createTask(request)
      if (mounted.current && (activeWorkspaceId.current === request.workspaceId || activeWorkspaceId.current === null)) {
        applyWorkspaceState(outcome.state)
      }
    })
    backgroundTaskQueue.current = op.catch(() => undefined)
    try {
      await op
      return outcome
    } catch (failure) {
      if (mounted.current && activeWorkspaceId.current === request.workspaceId) {
        setError(failure instanceof Error ? failure.message : 'Task creation failed. Existing task files were retained.')
      }
      throw failure
    }
  }

  function optimisticRemoveTasks(workspaceId: string, removedIds: ReadonlySet<string>): () => void {
    let snapshotBefore: WorkspaceState | undefined
    setState((current) => {
      if (!current.current || current.current.id !== workspaceId) return current
      snapshotBefore = current
      return {
        ...current,
        current: {
          ...current.current,
          tasks: current.current.tasks.filter((item) => !removedIds.has(item.id)),
        },
      }
    })
    return () => {
      if (mounted.current && snapshotBefore && activeWorkspaceId.current === workspaceId) {
        setState(snapshotBefore)
      }
    }
  }

  async function deleteTaskBackground(request: DeleteWorkspaceTaskRequest): Promise<DeleteWorkspaceTaskResult> {
    const api = nativeBridge()
    if (!api.deleteTask) {
      throw new Error('Task deletion requires the desktop workspace API.')
    }
    let outcome!: DeleteWorkspaceTaskResult
    const op = backgroundTaskQueue.current.then(async () => {
      outcome = await api.deleteTask!(request)
      if (mounted.current && activeWorkspaceId.current === request.workspaceId) {
        applyWorkspaceState(outcome.state)
      }
    })
    backgroundTaskQueue.current = op.catch(() => undefined)
    try {
      await op
      return outcome
    } catch (failure) {
      if (mounted.current && activeWorkspaceId.current === request.workspaceId) {
        setError(failure instanceof Error ? failure.message : 'Task deletion failed.')
      }
      throw failure
    }
  }

  async function run(action: () => Promise<WorkspaceState | null>): Promise<void> {
    try { await change(action, (value) => value) } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : 'The workspace could not be opened.')
    }
  }

  function nativeBridge() {
    if (!bridge) throw new Error('Open Task Continuum in the desktop app to manage local repositories.')
    return bridge
  }

  return {
    state, busy, error, setError, available: Boolean(bridge),
    openFolder: () => run(() => nativeBridge().openFolder()),
    openRecent: (id: string) => run(() => nativeBridge().openRecent(id)),
    refresh: () => run(() => nativeBridge().refresh()),
    closeWorkspace: () => run(() => nativeBridge().closeWorkspace()),
    createRepository: (request: CreateWorkspaceRepositoryRequest) => change(() => nativeBridge().createRepository(request), (value) => value),
    createTask: (request: CreateWorkspaceTaskRequest) => change(() => nativeBridge().createTask(request), (value) => value.state),
    createTaskBackground,
    optimisticRemoveTasks,
    deleteTaskBackground,
    refreshCreatedTasks: () => change(() => nativeBridge().refresh(), (value) => value),
  }
}