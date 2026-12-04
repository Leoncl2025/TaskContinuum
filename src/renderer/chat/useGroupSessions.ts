import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  CreateGroupSessionRequest,
  GroupParticipantInput,
  GroupSessionId,
  GroupSessionRecord,
  ResumeGroupDeliveryRequest,
  SendGroupMessageRequest,
} from '../../shared/groupSessions'

export interface GroupSessionsController {
  readonly available: boolean
  readonly groups: readonly GroupSessionRecord[]
  readonly groupsByTask: Readonly<Record<string, readonly GroupSessionRecord[]>>
  readonly groupsById: ReadonlyMap<GroupSessionId, GroupSessionRecord>
  readonly loading: boolean
  readonly busy: boolean
  readonly error: string | null
  dismissError(): void
  reload(): Promise<GroupSessionRecord[]>
  syncHistory(groupId: GroupSessionId): Promise<GroupSessionRecord | null>
  create(request: CreateGroupSessionRequest): Promise<GroupSessionRecord>
  rename(groupId: GroupSessionId, title: string): Promise<GroupSessionRecord>
  updateParticipants(groupId: GroupSessionId, participants: readonly GroupParticipantInput[]): Promise<GroupSessionRecord>
  remove(groupId: GroupSessionId): Promise<void>
  sendMessage(request: SendGroupMessageRequest): Promise<GroupSessionRecord>
  resumeDelivery(request: ResumeGroupDeliveryRequest): Promise<GroupSessionRecord>
}

const EMPTY_GROUPS: readonly GroupSessionRecord[] = []

export function useGroupSessions(workspaceId: string | null | undefined): GroupSessionsController {
  const bridge = window.groupSessions
  const [scopedState, setScopedState] = useState<{
    workspaceId: string | null | undefined
    groups: GroupSessionRecord[]
    loaded: boolean
    error: string | null
  }>(() => ({
    workspaceId,
    groups: [],
    loaded: !workspaceId || !bridge,
    error: null,
  }))
  if (scopedState.workspaceId !== workspaceId) {
    setScopedState({
      workspaceId,
      groups: [],
      loaded: !workspaceId || !bridge,
      error: null,
    })
  }
  const [busy, setBusy] = useState(false)
  const mountedRef = useRef(true)
  const workspaceRef = useRef(workspaceId)

  useEffect(() => {
    workspaceRef.current = workspaceId
  }, [workspaceId])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const reload = useCallback(async (): Promise<GroupSessionRecord[]> => {
    const activeWorkspace = workspaceRef.current
    if (!activeWorkspace || !bridge) {
      return []
    }
    try {
      const items = await bridge.list()
      if (mountedRef.current && workspaceRef.current === activeWorkspace) {
        setScopedState({ workspaceId: activeWorkspace, groups: items, loaded: true, error: null })
      }
      return items
    } catch (failure) {
      const msg = failure instanceof Error ? failure.message : 'Group sessions could not be loaded.'
      if (mountedRef.current && workspaceRef.current === activeWorkspace) {
        setScopedState((prev) => prev.workspaceId === activeWorkspace
          ? { ...prev, loaded: true, error: msg }
          : prev)
      }
      return []
    }
  }, [bridge])

  useEffect(() => {
    if (!workspaceId || !bridge) return
    let active = true
    void bridge.list().then((items) => {
      if (active && mountedRef.current) {
        setScopedState({ workspaceId, groups: items, loaded: true, error: null })
      }
    }).catch((failure: unknown) => {
      const msg = failure instanceof Error ? failure.message : 'Group sessions could not be loaded.'
      if (active && mountedRef.current) {
        setScopedState((prev) => prev.workspaceId === workspaceId ? { ...prev, loaded: true, error: msg } : prev)
      }
    })
    const unsubscribe = bridge.onChanged(() => {
      void reload()
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [workspaceId, bridge, reload])

  const upsertLocal = useCallback((record: GroupSessionRecord) => {
    setScopedState((current) => {
      const filtered = current.groups.filter((item) => item.id !== record.id)
      return {
        ...current,
        loaded: true,
        error: null,
        groups: [record, ...filtered].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
      }
    })
  }, [])

  const setLocalError = useCallback((msg: string | null) => {
    setScopedState((current) => ({ ...current, error: msg }))
  }, [])

  const create = useCallback(async (request: CreateGroupSessionRequest): Promise<GroupSessionRecord> => {
    if (!bridge) throw new Error('The Group Sessions desktop API is unavailable.')
    setBusy(true)
    try {
      const created = await bridge.create(request)
      if (mountedRef.current) {
        upsertLocal(created)
      }
      return created
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'Group session could not be created.'
      if (mountedRef.current) setLocalError(message)
      throw failure
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [bridge, upsertLocal, setLocalError])

  const rename = useCallback(async (groupId: GroupSessionId, title: string): Promise<GroupSessionRecord> => {
    if (!bridge) throw new Error('The Group Sessions desktop API is unavailable.')
    const updated = await bridge.rename({ groupId, title })
    if (mountedRef.current) {
      upsertLocal(updated)
    }
    return updated
  }, [bridge, upsertLocal])

  const updateParticipants = useCallback(async (
    groupId: GroupSessionId,
    participants: readonly GroupParticipantInput[],
  ): Promise<GroupSessionRecord> => {
    if (!bridge) throw new Error('The Group Sessions desktop API is unavailable.')
    setBusy(true)
    try {
      const updated = await bridge.updateParticipants({ groupId, participants: [...participants] })
      if (mountedRef.current) {
        upsertLocal(updated)
      }
      return updated
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [bridge, upsertLocal])

  const remove = useCallback(async (groupId: GroupSessionId): Promise<void> => {
    if (!bridge) throw new Error('The Group Sessions desktop API is unavailable.')
    setBusy(true)
    try {
      await bridge.delete(groupId)
      if (mountedRef.current) {
        setScopedState((current) => ({
          ...current,
          error: null,
          groups: current.groups.filter((item) => item.id !== groupId),
        }))
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [bridge])

  const sendMessage = useCallback(async (request: SendGroupMessageRequest): Promise<GroupSessionRecord> => {
    if (!bridge) throw new Error('The Group Sessions desktop API is unavailable.')
    const updated = await bridge.sendMessage(request)
    if (mountedRef.current) {
      upsertLocal(updated)
    }
    return updated
  }, [bridge, upsertLocal])

  const resumeDelivery = useCallback(async (request: ResumeGroupDeliveryRequest): Promise<GroupSessionRecord> => {
    if (!bridge) throw new Error('The Group Sessions desktop API is unavailable.')
    const updated = await bridge.resumeDelivery(request)
    if (mountedRef.current) {
      upsertLocal(updated)
    }
    return updated
  }, [bridge, upsertLocal])

  const syncHistory = useCallback(async (groupId: GroupSessionId): Promise<GroupSessionRecord | null> => {
    if (!bridge?.syncHistory) return null
    const synced = await bridge.syncHistory(groupId)
    if (synced && mountedRef.current) {
      upsertLocal(synced)
    }
    return synced
  }, [bridge, upsertLocal])

  const groups = scopedState.workspaceId === workspaceId ? scopedState.groups : EMPTY_GROUPS
  const loading = Boolean(workspaceId && bridge && (scopedState.workspaceId !== workspaceId || !scopedState.loaded))
  const error = scopedState.workspaceId === workspaceId ? scopedState.error : null

  const groupsByTask = useMemo(() => {
    const map: Record<string, GroupSessionRecord[]> = {}
    for (const group of groups) {
      const bucket = map[group.taskId]
      if (bucket) bucket.push(group)
      else map[group.taskId] = [group]
    }
    return map
  }, [groups])

  const groupsById = useMemo(
    () => new Map(groups.map((group) => [group.id, group] as const)),
    [groups],
  )

  return {
    available: Boolean(bridge),
    groups,
    groupsByTask,
    groupsById,
    loading,
    busy,
    error,
    dismissError: useCallback(() => setLocalError(null), [setLocalError]),
    reload,
    syncHistory,
    create,
    rename,
    updateParticipants,
    remove,
    sendMessage,
    resumeDelivery,
  }
}
