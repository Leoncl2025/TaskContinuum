import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { createGitSyncExternalStore, GitSyncStoreContext } from './machineAliases'

function WorkspaceMachineAliases({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [store] = useState(() => createGitSyncExternalStore(enabled))
  useEffect(() => store.start(), [store])
  return <GitSyncStoreContext.Provider value={store}>{children}</GitSyncStoreContext.Provider>
}

export function MachineAliasesProvider({ workspaceId, children }: { workspaceId: string | null; children: ReactNode }) {
  return <WorkspaceMachineAliases key={workspaceId === null ? 'no-workspace' : `workspace:${workspaceId}`} enabled={workspaceId !== null}>{children}</WorkspaceMachineAliases>
}
