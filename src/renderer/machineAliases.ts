import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { WorkspaceGitSyncStatus } from '../shared/gitSync'
import { machineDisplayName } from '../shared/machineAliases'

interface GitSyncState {
  status?: WorkspaceGitSyncStatus
  error?: string
}

interface GitSyncContext extends GitSyncState {
  refresh(): Promise<WorkspaceGitSyncStatus | undefined>
}

interface RefreshScope {
  active: boolean
  pending?: Promise<WorkspaceGitSyncStatus | undefined>
  requested: boolean
}

export const MachineAliasesContext = createContext<GitSyncContext | undefined>(undefined)
const noAliases: Readonly<Record<string, string>> = Object.freeze({})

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
  return useContext(MachineAliasesContext)?.status?.machineAliases ?? noAliases
}

export function useLocalMachineDevice(): { deviceId: string; machineName: string } | undefined {
  return useContext(MachineAliasesContext)?.status?.localDevice
}

export function useWorkspaceGitSync(): GitSyncContext {
  const shared = useContext(MachineAliasesContext)
  const standalone = useGitSyncStatus(shared === undefined)
  return shared ?? standalone
}

export function machineLabel(owner: { clientId?: string; machineName: string }, aliases: Readonly<Record<string, string>>): string {
  return machineDisplayName(owner, aliases)
}
