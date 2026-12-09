import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { WorkspaceGitSyncStatus } from '../shared/gitSync'
import { machineDisplayName } from '../shared/machineAliases'

type AwaitingSyncList = ReadonlyArray<NonNullable<WorkspaceGitSyncStatus['awaitingSync']>[number]>

interface GitSyncState {
  status?: WorkspaceGitSyncStatus
  error?: string
}

interface GitSyncContext extends GitSyncState {
  refresh(): Promise<WorkspaceGitSyncStatus | undefined>
}

export interface WorkbenchGitSyncSlice {
  readonly awaitingSync: AwaitingSyncList
  readonly provisionalTasks: readonly string[]
  readonly statusError?: string
  readonly rpcError?: string
  refresh(): Promise<WorkspaceGitSyncStatus | undefined>
}

interface RefreshScope {
  active: boolean
  pending?: Promise<WorkspaceGitSyncStatus | undefined>
  requested: boolean
}

export interface GitSyncExternalStore {
  subscribe(listener: () => void): () => void
  getFullSnapshot(): GitSyncContext
  getAliasesSnapshot(): Readonly<Record<string, string>>
  getLocalDeviceSnapshot(): { deviceId: string; machineName: string } | undefined
  getWorkbenchSnapshot(): WorkbenchGitSyncSlice
  start(): () => void
}

export const MachineAliasesContext = createContext<GitSyncContext | undefined>(undefined)
export const GitSyncStoreContext = createContext<GitSyncExternalStore | undefined>(undefined)
const noAliases: Readonly<Record<string, string>> = Object.freeze({})
const emptyAwaitingSync: AwaitingSyncList = Object.freeze([])
const emptyProvisionalTasks: readonly string[] = Object.freeze([])
const noopSubscribe = () => () => {}

function sameAliases(
  left: Readonly<Record<string, string>> | undefined,
  right: Readonly<Record<string, string>>,
): boolean {
  if (left === right) return true
  if (!left) return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false
  }
  return true
}

function plainEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!plainEqual(left[index], right[index])) return false
    }
    return true
  }
  const leftObj = left as Record<string, unknown>
  const rightObj = right as Record<string, unknown>
  const leftKeys = Object.keys(leftObj)
  const rightKeys = Object.keys(rightObj)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightObj, key) || !plainEqual(leftObj[key], rightObj[key])) return false
  }
  return true
}

function stabilizeGitSyncState(previous: GitSyncState, incoming: WorkspaceGitSyncStatus): GitSyncState {
  const rawAliases = incoming.machineAliases
  const incomingKeys = rawAliases ? Object.keys(rawAliases) : []
  const stableAliases = !rawAliases || incomingKeys.length === 0
    ? noAliases
    : sameAliases(previous.status?.machineAliases, rawAliases)
      ? previous.status!.machineAliases!
      : rawAliases
  const prevLocal = previous.status?.localDevice
  const nextLocal = incoming.localDevice
  const stableLocalDevice = prevLocal && nextLocal
    && prevLocal.deviceId === nextLocal.deviceId
    && prevLocal.machineName === nextLocal.machineName
    ? prevLocal
    : nextLocal
  const nextStatus = stableAliases === incoming.machineAliases && stableLocalDevice === incoming.localDevice
    ? incoming
    : {
        ...incoming,
        machineAliases: stableAliases,
        ...(stableLocalDevice ? { localDevice: stableLocalDevice } : {}),
      }
  if (previous.error === undefined && previous.status && plainEqual(previous.status, nextStatus)) {
    return previous
  }
  return { status: nextStatus }
}

export function createGitSyncExternalStore(enabled: boolean): GitSyncExternalStore {
  const listeners = new Set<() => void>()
  const scope: RefreshScope = { active: false, requested: false }
  let state: GitSyncState = {}
  let aliasesSnapshot: Readonly<Record<string, string>> = noAliases
  let localDeviceSnapshot: { deviceId: string; machineName: string } | undefined

  const notify = () => {
    for (const listener of [...listeners]) listener()
  }

  const refresh = (): Promise<WorkspaceGitSyncStatus | undefined> => {
    const api = window.remoteVSCode?.gitSync
    if (!enabled || !api || !scope.active) return Promise.resolve(undefined)
    if (scope.pending) { scope.requested = true; return scope.pending }
    scope.requested = false
    const work = Promise.resolve().then(async () => {
      let latest: WorkspaceGitSyncStatus | undefined
      do {
        if (!scope.active) return
        try {
          const status = await api.status()
          if (!scope.active) return
          latest = status
          if (!scope.requested) {
            const nextState = stabilizeGitSyncState(state, status)
            if (nextState !== state) {
              state = nextState
              aliasesSnapshot = nextState.status?.machineAliases ?? noAliases
              localDeviceSnapshot = nextState.status?.localDevice
              updateFullAndWorkbenchSnapshots()
              notify()
            }
          }
        } catch (failure) {
          latest = undefined
          if (scope.active && !scope.requested) {
            const errMsg = failure instanceof Error ? failure.message : 'Workspace machine names and Git synchronization status are unavailable.'
            if (state.error !== errMsg) {
              state = { ...state, error: errMsg }
              updateFullAndWorkbenchSnapshots()
              notify()
            }
          }
        }
        if (!scope.requested) return latest
        scope.requested = false
      } while (scope.active)
      return latest
    }).finally(() => {
      if (scope.pending === work) scope.pending = undefined
    })
    scope.pending = work
    return work
  }

  let fullSnapshot: GitSyncContext = { refresh }
  let workbenchSnapshot: WorkbenchGitSyncSlice = {
    awaitingSync: emptyAwaitingSync,
    provisionalTasks: emptyProvisionalTasks,
    refresh,
  }

  function updateFullAndWorkbenchSnapshots(): void {
    const effective = enabled && window.remoteVSCode?.gitSync ? state : {}
    fullSnapshot = { ...effective, refresh }

    const nextAwaiting = effective.status?.awaitingSync?.length
      ? (plainEqual(workbenchSnapshot.awaitingSync, effective.status.awaitingSync) ? workbenchSnapshot.awaitingSync : effective.status.awaitingSync)
      : emptyAwaitingSync
    const nextProvisional = effective.status?.provisionalTasks?.length
      ? (plainEqual(workbenchSnapshot.provisionalTasks, effective.status.provisionalTasks) ? workbenchSnapshot.provisionalTasks : effective.status.provisionalTasks)
      : emptyProvisionalTasks
    const nextStatusError = effective.status?.error
    const nextRpcError = effective.error

    if (
      nextAwaiting !== workbenchSnapshot.awaitingSync
      || nextProvisional !== workbenchSnapshot.provisionalTasks
      || nextStatusError !== workbenchSnapshot.statusError
      || nextRpcError !== workbenchSnapshot.rpcError
    ) {
      workbenchSnapshot = {
        awaitingSync: nextAwaiting,
        provisionalTasks: nextProvisional,
        ...(nextStatusError !== undefined ? { statusError: nextStatusError } : {}),
        ...(nextRpcError !== undefined ? { rpcError: nextRpcError } : {}),
        refresh,
      }
    }
  }

  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getFullSnapshot: () => fullSnapshot,
    getAliasesSnapshot: () => aliasesSnapshot,
    getLocalDeviceSnapshot: () => localDeviceSnapshot,
    getWorkbenchSnapshot: () => workbenchSnapshot,
    start: () => {
      const api = window.remoteVSCode?.gitSync
      scope.active = true
      scope.requested = false
      if (!enabled || !api) {
        return () => { scope.active = false }
      }
      const update = () => { void refresh() }
      update()
      const timer = setInterval(() => { if (!scope.pending) update() }, 2000)
      const unlisten = api.onStatusChanged(update)
      return () => {
        scope.active = false
        clearInterval(timer)
        unlisten()
      }
    },
  }
}

export function useGitSyncStatus(enabled: boolean): GitSyncContext {
  const api = window.remoteVSCode?.gitSync
  const [state, setState] = useState<GitSyncState>({})
  const scope = useRef<RefreshScope>({ active: false, requested: false })
  const refresh = useCallback((): Promise<WorkspaceGitSyncStatus | undefined> => {
    const current = scope.current
    if (!enabled || !api || !current.active) return Promise.resolve(undefined)
    if (current.pending) { current.requested = true; return current.pending }
    current.requested = false
    const work = Promise.resolve().then(async () => {
      let latest: WorkspaceGitSyncStatus | undefined
      do {
        if (!current.active) return
        try {
          const status = await api.status()
          if (!current.active) return
          latest = status
          if (!current.requested) setState((previous) => stabilizeGitSyncState(previous, status))
        } catch (failure) {
          latest = undefined
          if (current.active && !current.requested) {
            setState((previous) => ({ ...previous, error: failure instanceof Error ? failure.message : 'Workspace machine names and Git synchronization status are unavailable.' }))
          }
        }
        if (!current.requested) return latest
        current.requested = false
      } while (current.active)
      return latest
    }).finally(() => {
      if (current.pending === work) current.pending = undefined
    })
    current.pending = work
    return work
  }, [api, enabled])

  useEffect(() => {
    const current: RefreshScope = { active: true, requested: false }
    scope.current = current
    if (!enabled || !api) return () => { current.active = false }
    const update = () => { void refresh() }
    update()
    const timer = setInterval(() => { if (!current.pending) update() }, 2000)
    const unlisten = api.onStatusChanged(update)
    return () => { current.active = false; clearInterval(timer); unlisten() }
  }, [api, enabled, refresh])

  return useMemo(() => ({ ...(enabled && api ? state : {}), refresh }), [api, enabled, state, refresh])
}

export function useMachineAliases(): Readonly<Record<string, string>> {
  const store = useContext(GitSyncStoreContext)
  const legacy = useContext(MachineAliasesContext)
  const fallback = legacy?.status?.machineAliases ?? noAliases
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getAliasesSnapshot : () => fallback,
    () => fallback,
  )
}

export function useLocalMachineDevice(): { deviceId: string; machineName: string } | undefined {
  const store = useContext(GitSyncStoreContext)
  const legacy = useContext(MachineAliasesContext)
  const fallback = legacy?.status?.localDevice
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getLocalDeviceSnapshot : () => fallback,
    () => fallback,
  )
}

export function useWorkbenchGitSync(): WorkbenchGitSyncSlice {
  const store = useContext(GitSyncStoreContext)
  const legacy = useContext(MachineAliasesContext)
  const standalone = useGitSyncStatus(store === undefined && legacy === undefined)
  const fallbackSource = legacy ?? standalone
  const fallback = useMemo<WorkbenchGitSyncSlice>(() => ({
    awaitingSync: fallbackSource.status?.awaitingSync ?? emptyAwaitingSync,
    provisionalTasks: fallbackSource.status?.provisionalTasks ?? emptyProvisionalTasks,
    ...(fallbackSource.status?.error !== undefined ? { statusError: fallbackSource.status.error } : {}),
    ...(fallbackSource.error !== undefined ? { rpcError: fallbackSource.error } : {}),
    refresh: fallbackSource.refresh,
  }), [fallbackSource])
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getWorkbenchSnapshot : () => fallback,
    () => fallback,
  )
}

export function useWorkspaceGitSync(): GitSyncContext {
  const store = useContext(GitSyncStoreContext)
  const legacy = useContext(MachineAliasesContext)
  const standalone = useGitSyncStatus(store === undefined && legacy === undefined)
  const fallback = legacy ?? standalone
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getFullSnapshot : () => fallback,
    () => fallback,
  )
}

export function machineLabel(owner: { clientId?: string; machineName: string }, aliases: Readonly<Record<string, string>>): string {
  return machineDisplayName(owner, aliases)
}
