import {
  createGroupSessionRequestSchema,
  groupSessionIdSchema,
  renameGroupSessionRequestSchema,
  resumeGroupDeliveryRequestSchema,
  sendGroupMessageRequestSchema,
  updateGroupParticipantsRequestSchema,
} from '../shared/groupSessions'
import { collaborationTaskIdSchema } from '../shared/sessionCollaboration'
import { defaultElectronBackendRuntime } from './backendRuntime'
import type { BackendInvokeEvent, BackendPlatformRuntime, BackendWindowHandle } from './backendRuntime'
import { handleDesktopOperation, handleDesktopReadOperation } from './desktopOperations'
import type { GroupSessionService } from './groupSessionService'

export function registerGroupSessionBridge<W extends BackendWindowHandle = BackendWindowHandle, E extends BackendInvokeEvent = BackendInvokeEvent>(
  requireWindow: (event: E) => W,
  currentRoot: () => Promise<string>,
  service: GroupSessionService,
  runtime: BackendPlatformRuntime = defaultElectronBackendRuntime(),
): void {
  function handle(channel: string, action: (window: W, ...values: unknown[]) => unknown): void {
    handleDesktopOperation(runtime.ipc, `group-sessions:${channel}`, (event: E, ...values: unknown[]) =>
      action(requireWindow(event), ...values),
    )
  }
  function handleRead(channel: string, action: (window: W, ...values: unknown[]) => unknown): void {
    handleDesktopReadOperation(runtime.ipc, `group-sessions:${channel}`, (event: E, ...values: unknown[]) =>
      action(requireWindow(event), ...values),
    )
  }

  handleRead('list', async (_window, rawTaskId) => {
    const taskId = rawTaskId === undefined ? undefined : collaborationTaskIdSchema.parse(rawTaskId)
    return service.list(await currentRoot(), taskId)
  })

  handleRead('get', async (_window, rawGroupId) => {
    const groupId = groupSessionIdSchema.parse(rawGroupId)
    return service.get(await currentRoot(), groupId)
  })

  handleRead('sync-history', async (_window, rawGroupId) => {
    const groupId = groupSessionIdSchema.parse(rawGroupId)
    return service.syncHistory(await currentRoot(), groupId)
  })

  handle('create', async (_window, rawRequest) => {
    const request = createGroupSessionRequestSchema.parse(rawRequest)
    return service.create(await currentRoot(), request)
  })

  handle('rename', async (_window, rawRequest) => {
    const request = renameGroupSessionRequestSchema.parse(rawRequest)
    return service.rename(await currentRoot(), request)
  })

  handle('update-participants', async (_window, rawRequest) => {
    const request = updateGroupParticipantsRequestSchema.parse(rawRequest)
    return service.updateParticipants(await currentRoot(), request)
  })

  handle('delete', async (_window, rawGroupId) => {
    const groupId = groupSessionIdSchema.parse(rawGroupId)
    await service.delete(await currentRoot(), groupId)
  })

  handle('send', async (_window, rawRequest) => {
    const request = sendGroupMessageRequestSchema.parse(rawRequest)
    return service.sendMessage(await currentRoot(), request)
  })

  handle('resume-delivery', async (_window, rawRequest) => {
    const request = resumeGroupDeliveryRequestSchema.parse(rawRequest)
    return service.resumeDelivery(await currentRoot(), request)
  })
}
