import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AgentHostTarget } from '../shared/agentHost'
import { agentHostKey } from '../shared/agentHost'
import { chatSubmissionSchema } from '../shared/chatAttachments'
import { defaultElectronBackendRuntime } from './backendRuntime'
import type { BackendInvokeEvent, BackendPlatformRuntime, BackendWindowHandle } from './backendRuntime'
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

export function registerAgentHostBridge<W extends BackendWindowHandle = BackendWindowHandle, E extends BackendInvokeEvent = BackendInvokeEvent>(
  requireWindow: (event: E) => W,
  currentRoot: () => Promise<string>,
  manager: AgentHostManager,
  tools?: TaskContinuumAgentHostTools,
  runtime: BackendPlatformRuntime = defaultElectronBackendRuntime(),
) {
  const ipc = runtime.ipc
  const watches = new Map<string, { window: W; root: string; target: AgentHostTarget; connection: AgentHostConnection; leases: Map<string, Set<string>>; close(): void }>()
  const progressWatches = new Map<string, { window: W; connection: AgentHostConnection; schedule(): void; close(): void }>()
  async function current(event: E, window: W, root: string, target?: AgentHostTarget): Promise<void> {
    if (window.isDestroyed() || window.webContents.isDestroyed() || requireWindow(event) !== window || await currentRoot() !== root) throw new Error('The workspace or window changed. No message was sent.')
    if (target) await manager.authorize(root, target)
    if (window.isDestroyed() || requireWindow(event) !== window || await currentRoot() !== root) throw new Error('The workspace changed while verifying the session.')
  }
  async function acquire(event: E, window: W, root: string, target: AgentHostTarget): Promise<{ connection: AgentHostConnection; release(): void }> {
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
  const progressKey = (window: W, root: string, target: AgentHostTarget) => JSON.stringify([window.id, root, agentHostKey(target)])
  function trackProgress(event: E, window: W, root: string, target: AgentHostTarget, connection: AgentHostConnection): void {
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
  handleDesktopReadOperation(ipc, 'agent-host:list', async (event: E, scopeValue?: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const scope = z.enum(['local', 'all']).optional().parse(scopeValue) ?? 'all'
    const result = await manager.list(root, scope)
    await current(event, window, root)
    return result
  })
  handleDesktopReadOperation(ipc, 'agent-host:creation-workers', async (event: E, value: unknown, locationValue?: unknown) => {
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
    handleDesktopReadOperation(ipc, `agent-host:${channel}`, async (event: E) => {
      const window = requireWindow(event)
      const root = await currentRoot()
      await current(event, window, root)
      const result = await manager.localCreations[method](root, () => current(event, window, root))
      await current(event, window, root)
      return result
    })
  }
  handleDesktopOperation(ipc, 'agent-host:create-local', async (event: E, value: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const request = localAgentHostCreateRequestSchema.parse(value)
    await current(event, window, root)
    const result = await manager.localCreations.create(root, request, () => current(event, window, root))
    await current(event, window, root)
    return result
  })
  handleDesktopReadOperation(ipc, 'agent-host:local-creation-status', async (event: E, value: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const operationId = z.uuid().parse(value)
    await current(event, window, root)
    const result = await manager.localCreations.status(root, operationId, () => current(event, window, root))
    await current(event, window, root)
    return result
  })
  handleDesktopReadOperation(ipc, 'agent-host:creations', async (event: E, value: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const taskId = creationTaskIdSchema.parse(value)
    const result = await manager.creations.list(root, taskId)
    await current(event, window, root)
    return result
  })
  handleDesktopOperation(ipc, 'agent-host:create', async (event: E, value: unknown) => {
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
    registerChannel(ipc, `agent-host:${channel}`, async (event: E, value: unknown) => {
      const window = requireWindow(event)
      const root = await currentRoot()
      const id = z.uuid().parse(value)
      await current(event, window, root)
      const result = await manager.creations[method](root, id, () => current(event, window, root))
      await current(event, window, root)
      return result
    })
  }
  handleDesktopReadOperation(ipc, 'agent-host:watch', async (event: E, value: unknown) => {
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
    let sentTurnsRevision: string | undefined
    const leases = new Map<string, Set<string>>()
    const publish = async () => {
      timer = undefined
      if (stopped || refreshing) return
      refreshing = true
      dirty = false
      urgent = false
      try {
        await current(event, window, root, target)
        if (!stopped) {
          const view = connection.viewSince ? connection.viewSince(sentTurnsRevision) : connection.view
          sentTurnsRevision = view.chat?.turnsRevision
          window.webContents.send('agent-host:view', { id, view })
        }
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
  handleDesktopReadOperation(ipc, 'agent-host:unwatch', (event: E, value: unknown) => {
    const window = requireWindow(event)
    const watch = watches.get(z.uuid().parse(value))
    if (watch && watch.window !== window) throw new Error('This view belongs to another window.')
    watch?.close()
  })
  handleDesktopReadOperation(ipc, 'agent-host:load-history', async (event: E, value: unknown) => {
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
  handleDesktopReadOperation(ipc, 'agent-host:terminal', async (event: E, watchValue: unknown, resourceValue: unknown, leaseValue: unknown, retryValue?: unknown) => {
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
  handleDesktopReadOperation(ipc, 'agent-host:release-terminal', (event: E, watchValue: unknown, resourceValue: unknown, leaseValue: unknown) => {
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
  handleDesktopReadOperation(ipc, 'agent-host:models', async (event: E, value: unknown) => {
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
  async function resolveSendActor(root: string) {
    const userDataDir = runtime.getPath('userData')
    const identity = await readClientIdentity(userDataDir)
    const profile = await resolveLocalUserProfile(userDataDir, root, identity).catch(() => undefined)
    return profile?.displayName && profile.displayName !== identity.username
      ? { ...identity, displayName: profile.displayName }
      : identity
  }
  handleDesktopOperation(ipc, 'agent-host:send', async (event: E, value: unknown, id: unknown, text: unknown, images: unknown, model: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const command = chatSubmissionSchema.parse({ id, text, ...(images === undefined ? {} : { images }) })
    const selection = agentHostModelSelectionSchema.optional().parse(model)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      const actor = await resolveSendActor(root)
      return await connection.send(command.id, command.text, command.images, () => current(event, window, root, target), actor, selection)
    } finally { release() }
  })
  handleDesktopOperation(ipc, 'agent-host:queue', async (event: E, value: unknown, id: unknown, text: unknown, images: unknown, model: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const command = chatSubmissionSchema.parse({ id, text, ...(images === undefined ? {} : { images }) })
    const selection = agentHostModelSelectionSchema.optional().parse(model)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      const actor = await resolveSendActor(root)
      return await connection.queue(command.id, command.text, command.images, () => current(event, window, root, target), actor, selection)
    } finally { release() }
  })
  handleDesktopOperation(ipc, 'agent-host:remove-queued', async (event: E, value: unknown, idValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const queuedId = z.string().min(1).max(200).parse(idValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      return await connection.removeQueued(queuedId, () => current(event, window, root, target))
    } finally { release() }
  })
  handleDesktopOperation(ipc, 'agent-host:resolve-delivery', async (event: E, value: unknown, turnValue: unknown, actionValue: unknown, acknowledged: unknown) => {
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
  handleDesktopOperation(ipc, 'agent-host:cancel', async (event: E, value: unknown, id: unknown) => {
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
  handleDesktopOperation(ipc, 'agent-host:steer', async (event: E, value: unknown, id: unknown, text: unknown, images: unknown, expectedTurnIdValue?: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const command = chatSubmissionSchema.parse({ id, text, ...(images === undefined ? {} : { images }) })
    const expectedTurnId = expectedTurnIdValue === undefined ? undefined : z.string().min(1).max(200).parse(expectedTurnIdValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      const actor = await resolveSendActor(root)
      await connection.steer(command.id, command.text, command.images, () => current(event, window, root, target), actor, expectedTurnId)
    } finally { release() }
  })
  handleDesktopOperation(ipc, 'agent-host:confirm-tool', async (event: E, value: unknown, confirmationValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const confirmation = agentHostToolConfirmationSchema.parse(confirmationValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      await connection.confirmToolCall(confirmation, () => current(event, window, root, target))
    } finally { release() }
  })
  handleDesktopOperation(ipc, 'agent-host:respond-input', async (event: E, value: unknown, submissionValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const submission = agentHostInputSubmissionSchema.parse(submissionValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      await connection.respondToInput(submission, () => current(event, window, root, target))
    } finally { release() }
  })
  handleDesktopOperation(ipc, 'agent-host:rename', async (event: E, value: unknown, titleValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const title = z.string().trim().min(1).max(200).parse(titleValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      await connection.rename(title, () => current(event, window, root, target))
    } finally { release() }
  })
  handleDesktopOperation(ipc, 'agent-host:set-session-config', async (event: E, value: unknown, patchValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const patch = agentHostSessionConfigPatchSchema.parse(patchValue)
    const { connection, release } = await acquire(event, window, root, target)
    try {
      await connection.setSessionConfig(patch, () => current(event, window, root, target))
    } finally { release() }
  })
  handleDesktopOperation(ipc, 'agent-host:fork', async (event: E, value: unknown, taskIdValue: unknown, titleValue?: unknown) => {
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
  handleDesktopOperation(ipc, 'agent-host:promote-chat', async (event: E, value: unknown, taskIdValue: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    const taskId = creationTaskIdSchema.parse(taskIdValue)
    await current(event, window, root)
    const promoted = await manager.promoteChat(root, target, taskId)
    await current(event, window, root)
    return promoted
  })
  handleDesktopOperation(ipc, 'agent-host:dispose', async (event: E, value: unknown) => {
    const window = requireWindow(event)
    const root = await currentRoot()
    const target = agentHostTargetSchema.parse(value)
    await current(event, window, root, target)
    await manager.disposeSession(root, target)
  })
  return {
    close: () => {
      for (const watch of watches.values()) watch.close()
      for (const progress of progressWatches.values()) progress.close()
    },
    closeWindow: (window: W) => {
      for (const watch of watches.values()) if (watch.window === window) watch.close()
      for (const progress of progressWatches.values()) if (progress.window === window) progress.close()
    },
  }
}