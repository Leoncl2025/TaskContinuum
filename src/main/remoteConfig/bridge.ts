import { z } from 'zod'
import type { WorkspaceGitSyncStatus } from '../../shared/gitSync'
import { remoteConfigLimits } from '../../shared/remoteConfig'
import { defaultElectronBackendRuntime } from '../backendRuntime'
import type { BackendInvokeEvent, BackendPlatformRuntime, BackendWindowHandle } from '../backendRuntime'
import type { RemoteSettingChanges } from './settingsFile'
import { machineAliasChangeSchema } from './machineAlias'
import { handleDesktopOperation, handleDesktopReadOperation } from '../desktopOperations'

export interface GitSyncActions {
  status(root: string): Promise<WorkspaceGitSyncStatus>
  activeStatus?(root: string): Promise<WorkspaceGitSyncStatus>
  enable(root: string): Promise<void>
  disable(root: string): Promise<void>
  syncNow(root: string): Promise<void>
  cancelPendingBinding?(root: string, taskId: string, operationIds: string[], expectedRevision: string | null): Promise<void>
  revokeDevice(root: string, deviceId: string): Promise<void>
  setSettings(root: string, expectedRevision: string | null, changes: RemoteSettingChanges): Promise<void>
  setMachineAlias(root: string, deviceId: string, alias: string | null, expectedRevision: string | null): Promise<void>
}

export function registerGitSyncBridge<W extends BackendWindowHandle = BackendWindowHandle, E extends BackendInvokeEvent = BackendInvokeEvent>(
  requireWindow: (event: E) => W,
  currentRoot: () => Promise<string>,
  service: GitSyncActions,
  runtime: BackendPlatformRuntime = defaultElectronBackendRuntime(),
): void {
  function handle(name: string, action: (window: W, value: unknown) => Promise<unknown>) {
    handleDesktopOperation(runtime.ipc, `remote-vscode:git-${name}`, async (event: E, value: unknown) => action(requireWindow(event), value))
  }
  function handleRead(name: string, action: (window: W, value: unknown) => Promise<unknown>) {
    handleDesktopReadOperation(runtime.ipc, `remote-vscode:git-${name}`, async (event: E, value: unknown) => action(requireWindow(event), value))
  }
  async function unchanged(root: string) {
    if (await currentRoot() !== root) throw new Error('The active workspace changed. Repeat this action in the intended workspace.')
  }
  handleRead('status', async () => {
    const root = await currentRoot()
    return service.activeStatus ? service.activeStatus(root) : service.status(root)
  })
  handle('enable', async () => {
    const root = await currentRoot()
    await unchanged(root)
    await service.enable(root)
    return true
  })
  handle('disable', async () => {
    throw new Error('Automatic workspace links is always enabled and cannot be disabled.')
  })
  handle('sync', async () => service.syncNow(await currentRoot()))
  handle('cancel-pending-binding', async (window, value) => {
    const request = z.object({
      taskId: z.string().max(64).regex(/^T-\d{4,}$/),
      operationIds: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(remoteConfigLimits.overlayOperations)
        .refine((ids) => new Set(ids).size === ids.length, 'Duplicate pending operation IDs.'),
      expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    }).strict().parse(value)
    if (!service.cancelPendingBinding) throw new Error('Pending binding cancellation is unavailable in this build.')
    const root = await currentRoot()
    const consent = await runtime.showMessageBox(window, {
      type: 'warning', title: 'Cancel pending remote binding change',
      message: `Cancel ${request.operationIds.length} unresolved pending binding change(s) for ${request.taskId}?`,
      detail: `Workspace: ${root}\nThis removes only local pending markers on this device. Signed binding history and original chats are not deleted or modified. If the publishing device pushes that operation to Git later, it will still be validated and applied.`,
      buttons: ['Keep waiting', 'Cancel pending change'], defaultId: 0, cancelId: 0,
    })
    if (consent.response !== 1) return false
    await unchanged(root)
    await service.cancelPendingBinding(root, request.taskId, request.operationIds, request.expectedRevision)
    return true
  })
  handle('revoke', async (window, value) => {
    const root = await currentRoot()
    const deviceId = z.uuid().parse(value)
    const consent = await runtime.showMessageBox(window, {
      type: 'warning', message: 'Revoke this device from automatic workspace links?',
      detail: 'This blocks future automatic admission and closes the workspace connection. Original sessions and other workspaces are not deleted.',
      buttons: ['Cancel', 'Revoke'], defaultId: 0, cancelId: 0,
    })
    if (consent.response !== 1) return
    await unchanged(root)
    await service.revokeDevice(root, deviceId)
  })
  handle('setting', async (_window, value) => {
    const request = z.object({
      key: z.enum(['autoLink', 'tunnelEnabled', 'connectTimeoutMs']),
      value: z.union([z.boolean(), z.number(), z.null()]),
      expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    }).strict().parse(value)
    const root = await currentRoot()
    if (request.key === 'connectTimeoutMs') {
      const timeout = request.value === null ? null : z.number().int().min(1000).max(120000).parse(request.value)
      await service.setSettings(root, request.expectedRevision, { connectTimeoutMs: timeout })
    } else {
      const flag = request.value === null ? null : z.boolean().parse(request.value)
      await service.setSettings(root, request.expectedRevision, { [request.key]: flag })
    }
  })
  handle('machine-alias', async (_window, value) => {
    const request = z.object({
      deviceId: z.uuid(),
      alias: machineAliasChangeSchema,
      expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    }).strict().parse(value)
    await service.setMachineAlias(await currentRoot(), request.deviceId, request.alias, request.expectedRevision)
  })
  handle('open-settings', async () => {
    const root = await currentRoot()
    const file = (await service.status(root)).settingsFile
    if (!file) throw new Error('Enable workspace synchronization before opening its local configuration editor.')
    const error = await runtime.openPath(file)
    if (error) throw new Error(error)
  })
}
