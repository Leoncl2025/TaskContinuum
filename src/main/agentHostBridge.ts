import { app, ipcMain } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AgentHostTarget } from '../shared/agentHost'
import { agentHostKey } from '../shared/agentHost'
import { chatSubmissionSchema } from '../shared/chatAttachments'
import { agentHostInputSubmissionSchema, agentHostModelSelectionSchema, agentHostSessionConfigPatchSchema, agentHostTargetSchema, agentHostTerminalIdSchema, agentHostToolConfirmationSchema } from './agentHostProtocol'
import { logAgentHostDiagnostic } from './agentHostDiagnostics'
import type { AgentHostManager } from './agentHostManager'
import type { AgentHostConnection } from './agentHostConnection'
import { isAgentHostTurnBoundary } from './agentHostConnection'
import type { AgentHostEvent } from './agentHostConnection'
import { readClientIdentity } from './clientIdentity'
import { resolveLocalUserProfile } from './userProfile'
import { agentHostCreateRequestSchema, creationLocationSchema, creationTaskIdSchema } from './agentHostCreationProtocol'
import { localAgentHostCreateRequestSchema } from './localAgentHostCreationService'
import { handleDesktopOperation, handleDesktopReadOperation } from './desktopOperations'
import type { TaskContinuumAgentHostTools } from './taskContinuumAgentHostTools'

export function registerAgentHostBridge(
  requireWindow: (event: IpcMainInvokeEvent) => BrowserWindow,
  currentRoot: () => Promise<string>,
  manager: AgentHostManager,
  tools?: TaskContinuumAgentHostTools,
) {
  const watches = new Map<string, { window: BrowserWindow; root: string; target: AgentHostTarget; connection: AgentHostConnection; leases: Map<string, Set<string>>; close(): void }>()
  const progressWatches = new Map<string, { window: BrowserWindow; connection: AgentHostConnection; schedule(): void; close(): void }>()
  async function current(event: IpcMainInvokeEvent, window: BrowserWindow, root: string, target?: AgentHostTarget): Promise<void> {
    if (window.isDestroyed() || window.webContents.isDestroyed() || requireWindow(event) !== window || await currentRoot() !== root) throw new Error('The workspace or window changed. No message was sent.')
    if (target) await manager.authorize(root, target)
    if (window.isDestroyed() || requireWindow(event) !== window || await currentRoot() !== root) throw new Error('The workspace changed while verifying the session.')
  }
  async function acquire(event: IpcMainInvokeEvent, window: BrowserWindow, root: string, target: AgentHostTarget): Promise<{ connection: AgentHostConnection; release(): void }> {
    const connection = await manager.connection(root, target)
    const release = connection.retain?.() ?? (() => {})
    try {
      await current(event, window, root, target)
      return { connection, release }
    } catch (error) {
      release()
      throw error
    }
  }
  const progressKey = (window: BrowserWindow, root: string, target: AgentHostTarget) => JSON.stringify([window.id, root, agentHostKey(target)])
  function trackProgress(event: IpcMainInvokeEvent, window: BrowserWindow, root: string, target: AgentHostTarget, connection: AgentHostConnection): void {
    const key = progressKey(window, root, target)
    const existing = progressWatches.get(key)
    if (existing) {
      if (existing.connection === connection) return
      existing.close()
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let publishing = false
    let dirty = false
    let stopped = false
    let lastProgress: string | undefined
    const close = () => {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      unlisten()
      progressWatches.delete(key)
      if (lastProgress !== '' && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('agent-host:history-transfer', { root, target })
      }
    }
    const publish = async () => {
      timer = undefined
      if (stopped || publishing) return
      publishing = true
      dirty = false
      try {
        await current(event, window, root, target)
        if (stopped) return
        const progress = connection.historyProgress
        const signature = progress ? JSON.stringify(progress) : ''
        if (signature !== lastProgress) {
          lastProgress = signature
          window.webContents.send('agent-host:history-transfer', { root, target, progress })
        }
        const observed = [...watches.values()].some((watch) => watch.window === window && watch.root === root && watch.connection === connection)
        if (!observed && !progress && connection.state !== 'connecting') close()
      } catch (error) {
        logAgentHostDiagnostic('connection.subscribe', { target, status: 'error', step: 'authorization', error })
        close()
      } finally {
        publishing = false
        if (dirty && !stopped) schedule()
      }
    }
    const schedule = () => {
      if (stopped) return
      dirty = true
      if (!publishing && !timer) timer = setTimeout(() => { void publish() }, 25)
    }
    const unlisten = connection.listen((event) => { if (event.type === 'state' || event.type === 'history-progress') schedule() })
    progressWatches.set(key, { window, connection, schedule, close })
    schedule()
  }
  handleDesktopReadOperation(ipcMain, 'agent-host:list', async (event, scopeValue?: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const scope = z.enum(['local', 'all']).optional().parse(scopeValue) ?? 'all'
    const result = await manager.list(root, scope)
    await current(event, window, root)
    return result
  })
  handleDesktopReadOperation(ipcMain, 'agent-host:creation-workers', async (event, value: unknown, locationValue?: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const taskId = creationTaskIdSchema.parse(value)
    const location = creationLocationSchema.optional().parse(locationValue) ?? 'remote'
    await current(event, window, root)
    const result = await manager.creations.workers(root, taskId, location)
    await current(event, window, root)
    return result
  })
  for (const [channel, method] of [['local-creation-hosts', 'hosts'], ['local-creations', 'list']] as const) {
    handleDesktopReadOperation(ipcMain, `agent-host:${channel}`, async (event) => {
      const window = requireWindow(event)
      const root = await currentRoot()
      await current(event, window, root)
      const result = await manager.localCreations[method](root, () => current(event, window, root))
      await current(event, window, root)
      return result
    })
  }
  handleDesktopOperation(ipcMain, 'agent-host:create-local', async (event, value: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const request = localAgentHostCreateRequestSchema.parse(value)
    await current(event, window, root)
    const result = await manager.localCreations.create(root, request, () => current(event, window, root))
    await current(event, window, root)
    return result
  })
  handleDesktopReadOperation(ipcMain, 'agent-host:local-creation-status', async (event, value: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const operationId = z.uuid().parse(value)
    await current(event, window, root)
    const result = await manager.localCreations.status(root, operationId, () => current(event, window, root))
    await current(event, window, root)
    return result
  })
  handleDesktopReadOperation(ipcMain, 'agent-host:creations', async (event, value: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const taskId = creationTaskIdSchema.parse(value)
    const result = await manager.creations.list(root, taskId)
    await current(event, window, root)
    return result
  })
  handleDesktopOperation(ipcMain, 'agent-host:create', async (event, value: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const request = agentHostCreateRequestSchema.parse(value)
    await current(event, window, root)
    const result = await manager.creations.create(root, request, () => current(event, window, root))
    await current(event, window, root)
    return result
  })
  for (const [channel, method] of [['creation-status', 'status'], ['bind-creation', 'bind'], ['abandon-creation', 'abandon']] as const) {
    const registerChannel = channel === 'creation-status' ? handleDesktopReadOperation : handleDesktopOperation
    registerChannel(ipcMain, `agent-host:${channel}`, async (event, value: unknown) => {
      const window = requireWindow(event)
      const root = await currentRoot()
      const id = z.uuid().parse(value)
      await current(event, window, root)
      const result = await manager.creations[method](root, id, () => current(event, window, root))
      await current(event, window, root)
      return result
    })
  }
  handleDesktopReadOperation(ipcMain, 'agent-host:watch', async (event, value: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    if (watches.size >= 64) throw new Error('Too many active Agent Host views.')
    const { connection, release } = await acquire(event, window, root, target)
    const id = randomUUID()
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let refreshing = false
    let dirty = false
    let urgent = false
    const leases = new Map<string, Set<string>>()
    const publish = async () => {
      timer = undefined
      if (stopped || refreshing) return
      refreshing = true
      dirty = false
      urgent = false
      try {
        await current(event, window, root, target)
        if (!stopped) window.webContents.send('agent-host:view', { id, view: connection.view })
      } catch { close() }
      finally { refreshing = false; if (dirty && !stopped) schedule() }
    }
    const schedule = (event?: AgentHostEvent) => {
      if (stopped) return
      if (event?.type === 'history-progress') return
      dirty = true
      urgent ||= event !== undefined && isAgentHostTurnBoundary(event)
      if (refreshing) return
      if (urgent) { clearTimeout(timer); timer = undefined; void publish() }
      else if (!timer) timer = setTimeout(() => { void publish() }, 25)
    }
    const unlisten = connection.listen(schedule)
    const detachTools = tools?.attach(root, connection, async (scope) => {
      await current(event, window, root)
      await manager.authorize(scope, target)
    })
    const close = () => {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      unlisten()
      detachTools?.()
      release()
      watches.delete(id)
      progressWatches.get(progressKey(window, root, target))?.schedule()
      for (const [resource, owners] of leases) owners.forEach(() => connection.releaseTerminal(resource))
      leases.clear()
    }
    watches.set(id, { window, root, target, connection, leases, close })
    trackProgress(event, window, root, target, connection)
    schedule()
    void connection.open().catch(() => schedule())
    return id
  })
  handleDesktopReadOperation(ipcMain, 'agent-host:unwatch', (event, value: unknown) => {
    const window = requireWindow(event)
    const watch = watches.get(z.uuid().parse(value))
    if (watch && watch.window !== window) throw new Error('This view belongs to another window.')
    watch?.close()
  })
  handleDesktopReadOperation(ipcMain, 'agent-host:load-history', async (event, value: unknown) => {
    const window = requireWindow(event)
    const id = z.uuid().parse(value)
    const watch = watches.get(id)
    if (!watch || watch.window !== window) throw new Error('This Agent Host view is no longer active.')
    await current(event, window, watch.root, watch.target)
    if (watches.get(id) !== watch) throw new Error('This Agent Host view is no longer active.')
    await watch.connection.loadHistory()
    await current(event, window, watch.root, watch.target)
    if (watches.get(id) !== watch) throw new Error('This Agent Host view is no longer active.')
  })
  handleDesktopReadOperation(ipcMain, 'agent-host:terminal', async (event, watchValue: unknown, resourceValue: unknown, leaseValue: unknown, retryValue?: unknown) => {
    const window = requireWindow(event)
    const id = z.uuid().parse(watchValue)
    const resource = agentHostTerminalIdSchema.parse(resourceValue)
    const lease = z.uuid().parse(leaseValue)
    const retry = z.boolean().optional().parse(retryValue) ?? false
    const watch = watches.get(id)
    if (!watch || watch.window !== window) throw new Error('This Agent Host view is no longer active.')
    const verify = async () => {
      try { await current(event, window, watch.root, watch.target) }
      catch (error) { watch.close(); throw error }
    }
    await verify()
    await watch.connection.open()
    await verify()
    if (watches.get(id) !== watch) throw new Error('This Agent Host view is no longer active.')
    let owners = watch.leases.get(resource)
    if (!owners?.has(lease)) {
      if (watch.leases.size >= 32 && !owners || [...watch.leases.values()].reduce((total, group) => total + group.size, 0) >= 64) throw new Error('Too many terminal outputs are open in this view.')
      watch.connection.retainTerminal(resource)
      owners ??= new Set<string>()
      owners.add(lease)
      watch.leases.set(resource, owners)
    }
    let failure: unknown
    try { await watch.connection.terminal(resource, retry) }
    catch (error) { failure = error }
    await verify()
    if (watches.get(id) !== watch) throw new Error('This Agent Host view is no longer active.')
    if (failure) throw new Error('The owner Host could not load this terminal output. Retry manually.')
  })
  handleDesktopReadOperation(ipcMain, 'agent-host:release-terminal', (event, watchValue: unknown, resourceValue: unknown, leaseValue: unknown) => {
    const window = requireWindow(event)
    const watch = watches.get(z.uuid().parse(watchValue))
    const resource = agentHostTerminalIdSchema.parse(resourceValue)
    const lease = z.uuid().parse(leaseValue)
    if (watch && watch.window !== window) throw new Error('This Agent Host view belongs to another window.')
    const owners = watch?.leases.get(resource)
    if (watch && owners?.delete(lease)) {
      watch.connection.releaseTerminal(resource)
      if (!owners.size) watch.leases.delete(resource)
    }
  })
  handleDesktopReadOperation(ipcMain, 'agent-host:models', async (event, value: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const started = performance.now()
    let step: 'authorization' | 'root' = 'authorization'
    logAgentHostDiagnostic('ipc.models', { target, status: 'begin', step })
    try {
      const { connection, release } = await acquire(event, window, root, target)
      try {
        step = 'root'
        const models = await connection.models()
        step = 'authorization'
        await current(event, window, root, target)
        logAgentHostDiagnostic('ipc.models', { target, status: 'ok', step, elapsedMs: performance.now() - started, count: models.length })
        return models
      } finally { release() }
    } catch (error) {
      logAgentHostDiagnostic('ipc.models', { target, status: 'error', step, elapsedMs: performance.now() - started, error })
      throw error
    }
  })
  handleDesktopOperation(ipcMain, 'agent-host:send', async (event, value: unknown, id: unknown, text: unknown, images: unknown, model: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const command = chatSubmissionSchema.parse({ id, text, ...(images === undefined ? {} : { images }) })
    const selection = agentHostModelSelectionSchema.optional().parse(model)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      const [identity, profile] = await Promise.all([
        readClientIdentity(app.getPath('userData')),
        resolveLocalUserProfile(app.getPath('userData'), root).catch(() => undefined),
      ])
      const actor = profile?.displayName && profile.displayName !== identity.username
        ? { ...identity, displayName: profile.displayName }
        : identity
      return await connection.send(command.id, command.text, command.images, () => current(event, window, root, target), actor, selection)
    } finally { release() }
  })
  handleDesktopOperation(ipcMain, 'agent-host:queue', async (event, value: unknown, id: unknown, text: unknown, images: unknown, model: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const command = chatSubmissionSchema.parse({ id, text, ...(images === undefined ? {} : { images }) })
    const selection = agentHostModelSelectionSchema.optional().parse(model)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      const [identity, profile] = await Promise.all([
        readClientIdentity(app.getPath('userData')),
        resolveLocalUserProfile(app.getPath('userData'), root).catch(() => undefined),
      ])
      const actor = profile?.displayName && profile.displayName !== identity.username
        ? { ...identity, displayName: profile.displayName }
        : identity
      return await connection.queue(command.id, command.text, command.images, () => current(event, window, root, target), actor, selection)
    } finally { release() }
  })
  handleDesktopOperation(ipcMain, 'agent-host:remove-queued', async (event, value: unknown, idValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const queuedId = z.string().min(1).max(200).parse(idValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      return await connection.removeQueued(queuedId, () => current(event, window, root, target))
    } finally { release() }
  })
  handleDesktopOperation(ipcMain, 'agent-host:resolve-delivery', async (event, value: unknown, turnValue: unknown, actionValue: unknown, acknowledged: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const turnId = z.uuid().parse(turnValue)
    const action = z.enum(['check', 'abandon']).parse(actionValue)
    if (action === 'abandon') z.literal(true).parse(acknowledged)
    else z.undefined().parse(acknowledged)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      const result = await connection.resolveDelivery(turnId, action, () => current(event, window, root, target))
      await current(event, window, root, target)
      return result
    } finally { release() }
  })
  handleDesktopOperation(ipcMain, 'agent-host:cancel', async (event, value: unknown, id: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const turnId = z.string().min(1).max(200).parse(id)
    const connection = await manager.connection(root, target)
    const release = connection.retain?.() ?? (() => {})
    try {
      return await connection.cancel(turnId, () => current(event, window, root, target))
    } finally { release() }
  })
  handleDesktopOperation(ipcMain, 'agent-host:steer', async (event, value: unknown, id: unknown, text: unknown, images: unknown, expectedTurnIdValue?: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const command = chatSubmissionSchema.parse({ id, text, ...(images === undefined ? {} : { images }) })
    const expectedTurnId = expectedTurnIdValue === undefined ? undefined : z.string().min(1).max(200).parse(expectedTurnIdValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      const [identity, profile] = await Promise.all([
        readClientIdentity(app.getPath('userData')),
        resolveLocalUserProfile(app.getPath('userData'), root).catch(() => undefined),
      ])
      const actor = profile?.displayName && profile.displayName !== identity.username
        ? { ...identity, displayName: profile.displayName }
        : identity
      await connection.steer(command.id, command.text, command.images, () => current(event, window, root, target), actor, expectedTurnId)
    } finally { release() }
  })
  handleDesktopOperation(ipcMain, 'agent-host:confirm-tool', async (event, value: unknown, confirmationValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const confirmation = agentHostToolConfirmationSchema.parse(confirmationValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      await connection.confirmToolCall(confirmation, () => current(event, window, root, target))
    } finally { release() }
  })
  handleDesktopOperation(ipcMain, 'agent-host:respond-input', async (event, value: unknown, submissionValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const submission = agentHostInputSubmissionSchema.parse(submissionValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      await connection.respondToInput(submission, () => current(event, window, root, target))
    } finally { release() }
  })
  handleDesktopOperation(ipcMain, 'agent-host:rename', async (event, value: unknown, titleValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const title = z.string().trim().min(1).max(200).parse(titleValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      await connection.rename(title, () => current(event, window, root, target))
    } finally { release() }
  })
  handleDesktopOperation(ipcMain, 'agent-host:set-session-config', async (event, value: unknown, patchValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const patch = agentHostSessionConfigPatchSchema.parse(patchValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      await connection.setSessionConfig(patch, () => current(event, window, root, target))
    } finally { release() }
  })
  handleDesktopOperation(ipcMain, 'agent-host:fork', async (event, value: unknown, taskIdValue: unknown, titleValue?: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const taskId = creationTaskIdSchema.parse(taskIdValue)
    const title = titleValue === undefined ? undefined : z.string().trim().min(1).max(200).parse(titleValue)
    await current(event, window, root, target)
    const forked = await manager.forkSession(root, target, taskId, title)
    await current(event, window, root)
    return forked
  })
  handleDesktopOperation(ipcMain, 'agent-host:promote-chat', async (event, value: unknown, taskIdValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const taskId = creationTaskIdSchema.parse(taskIdValue)
    await current(event, window, root)
    const promoted = await manager.promoteChat(root, target, taskId)
    await current(event, window, root)
    return promoted
  })
  return {
    close: () => {
      for (const watch of watches.values()) watch.close()
      for (const progress of progressWatches.values()) progress.close()
    },
    closeWindow: (window: BrowserWindow) => {
      for (const watch of watches.values()) if (watch.window === window) watch.close()
      for (const progress of progressWatches.values()) if (progress.window === window) progress.close()
    },
  }
}