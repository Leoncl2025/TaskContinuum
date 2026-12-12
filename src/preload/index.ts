import { contextBridge, ipcRenderer } from 'electron'
import { deserializeBackendError } from '../shared/backendPortProtocol'
import type { BackendToRendererPortMessage, RendererToBackendPortMessage } from '../shared/backendPortProtocol'
import type { DesktopBridge, DesktopInfo, SessionWindowActivatedEvent, SessionWindowFocusSyncEvent, SessionWindowHandoffEvent, SessionWindowNavigateEvent, SessionWindowSummary } from '../shared/desktop'
import type { WorkspaceBridge } from '../shared/workspace'
import type { RemoteVSCodeBridge } from '../shared/remoteVSCode'
import type { AgentHostBridge, AgentHostTarget, AgentHostView } from '../shared/agentHost'
import type { GroupSessionBridge } from '../shared/groupSessions'
import type { UpdateBridge, UpdateState } from '../shared/updates'

interface PreloadPortMessageEvent {
  readonly data: BackendToRendererPortMessage | undefined
}

interface PreloadMessagePort {
  onmessage: ((event: PreloadPortMessageEvent) => void) | null
  postMessage(message: RendererToBackendPortMessage): void
  start(): void
  close(): void
}

interface ManagedWatchEntry {
  readonly clientWatchId: string
  readonly target: AgentHostTarget
  backendWatchId?: string
  needsRebind: boolean
  lastView?: AgentHostView
  closed: boolean
  readonly terminals: Map<string, { readonly resource: string; readonly leaseId: string }>
}

const directPortAvailable = typeof ipcRenderer.send === 'function'
let activePort: PreloadMessagePort | undefined
let portRequestInFlight = false
let hadConnectedPort = false
let portGeneration = 0
let nextRequestId = 1
let nextClientWatchSeq = 1
let overriddenChannels = new Set<string>()
const pendingRequests = new Map<number, {
  resolve(value: unknown): void
  reject(error: Error): void
}>()
const portEventListeners = new Map<string, Set<(...args: unknown[]) => void>>()
let waitingPortResolvers: Array<{
  resolve(port: PreloadMessagePort): void
  reject(error: Error): void
}> = []
const managedWatches = new Map<string, ManagedWatchEntry>()
const backendToClientWatchId = new Map<string, string>()
const earlyBackendViews = new Map<string, AgentHostView>()

function dispatchPortEvent(channel: string, args: readonly unknown[]): void {
  const set = portEventListeners.get(channel)
  if (!set) return
  for (const listener of [...set]) {
    try {
      listener(...args)
    } catch (error) {
      console.error(`Backend port event listener failed (${channel}):`, error)
    }
  }
}

function markManagedWatchesOffline(reason: string): void {
  backendToClientWatchId.clear()
  earlyBackendViews.clear()
  for (const entry of managedWatches.values()) {
    if (entry.closed) continue
    if (entry.backendWatchId !== undefined) {
      entry.needsRebind = true
    }
    entry.backendWatchId = undefined
    const baseView: AgentHostView = entry.lastView ?? {
      target: entry.target,
      state: 'offline',
      canSend: false,
      readOnly: false,
      terminals: {},
    }
    const offlineView: AgentHostView = {
      ...baseView,
      state: 'offline',
      canSend: false,
      error: reason,
    }
    entry.lastView = offlineView
    dispatchPortEvent('agent-host:view', [{ id: entry.clientWatchId, view: offlineView }])
  }
}

function handleBackendDisconnected(): void {
  const previous = activePort
  activePort = undefined
  portRequestInFlight = false
  if (previous) {
    try { previous.close() } catch { /* Ignore */ }
  }
  const err = new Error('Backend service restarted; retry your action.')
  const waiters = waitingPortResolvers
  waitingPortResolvers = []
  for (const waiter of waiters) {
    waiter.reject(err)
  }
  for (const pending of pendingRequests.values()) {
    pending.reject(err)
  }
  pendingRequests.clear()
  markManagedWatchesOffline('Backend service disconnected; reconnecting...')
}

function rebindManagedWatch(entry: ManagedWatchEntry, generation: number): void {
  if (entry.closed || portGeneration !== generation) return
  void invokeBackend<string>('agent-host:watch', entry.target).then(
    (newBackendId) => {
      if (entry.closed || portGeneration !== generation) {
        void invokeBackend('agent-host:unwatch', newBackendId).catch(() => undefined)
        return
      }
      entry.needsRebind = false
      entry.backendWatchId = newBackendId
      backendToClientWatchId.set(newBackendId, entry.clientWatchId)
      const buffered = earlyBackendViews.get(newBackendId)
      if (buffered) {
        earlyBackendViews.delete(newBackendId)
        entry.lastView = buffered
        dispatchPortEvent('agent-host:view', [{ id: entry.clientWatchId, view: buffered }])
      }
      for (const lease of entry.terminals.values()) {
        void invokeBackend('agent-host:terminal', newBackendId, lease.resource, lease.leaseId, false).catch(() => undefined)
      }
    },
    (error: unknown) => {
      if (entry.closed || portGeneration !== generation) return
      const offlineView: AgentHostView = {
        ...(entry.lastView ?? { target: entry.target, state: 'offline', canSend: false, readOnly: false, terminals: {} }),
        state: 'offline',
        canSend: false,
        error: error instanceof Error ? error.message : 'Agent Host access is unavailable.',
      }
      entry.lastView = offlineView
      dispatchPortEvent('agent-host:view', [{ id: entry.clientWatchId, view: offlineView }])
    },
  )
}

function routeBackendEvent(channel: string, args: readonly unknown[]): void {
  if (channel === 'agent-host:view' && args.length > 0) {
    const payload = args[0] as { id?: string; view?: AgentHostView } | undefined
    if (payload && typeof payload.id === 'string' && payload.view) {
      const clientId = backendToClientWatchId.get(payload.id)
      if (clientId) {
        const entry = managedWatches.get(clientId)
        if (entry && !entry.closed) {
          entry.lastView = payload.view
          dispatchPortEvent(channel, [{ id: clientId, view: payload.view }])
        }
        return
      }
      if (managedWatches.size > 0) {
        if (earlyBackendViews.size >= 64) {
          const oldest = earlyBackendViews.keys().next().value
          if (oldest) earlyBackendViews.delete(oldest)
        }
        earlyBackendViews.set(payload.id, payload.view)
        return
      }
    }
  }
  dispatchPortEvent(channel, args)
}

function attachDirectBackendPort(port: PreloadMessagePort, overrides?: readonly string[]): void {
  if (overrides) {
    overriddenChannels = new Set(overrides)
  }
  const isReconnect = hadConnectedPort
  hadConnectedPort = true
  const generation = ++portGeneration
  const previous = activePort
  if (previous && previous !== port) {
    try { previous.close() } catch { /* Ignore */ }
    const restartErr = new Error('Backend service restarted; retry your action.')
    for (const pending of pendingRequests.values()) {
      pending.reject(restartErr)
    }
    pendingRequests.clear()
    markManagedWatchesOffline('Backend service restarted; reconnecting...')
  }
  activePort = port
  portRequestInFlight = false

  port.onmessage = (event: PreloadPortMessageEvent) => {
    const msg = event.data
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'result') {
      const pending = pendingRequests.get(msg.id)
      if (!pending) return
      pendingRequests.delete(msg.id)
      if (msg.ok) pending.resolve(msg.value)
      else pending.reject(deserializeBackendError(msg.error))
      return
    }
    if (msg.type === 'event') {
      routeBackendEvent(msg.channel, msg.args)
    }
  }
  port.start()

  const resolvers = waitingPortResolvers
  waitingPortResolvers = []
  for (const waiter of resolvers) {
    waiter.resolve(port)
  }

  if (isReconnect) {
    dispatchPortEvent('remote-vscode:git-status-changed', [])
    dispatchPortEvent('remote-vscode:git-bindings-changed', [])
    dispatchPortEvent('group-sessions:changed', [])
    for (const entry of managedWatches.values()) {
      if (!entry.closed && entry.needsRebind) {
        rebindManagedWatch(entry, generation)
      }
    }
  }
}

if (directPortAvailable) {
  ipcRenderer.on('backend-port:overrides', (_event, channels: unknown) => {
    if (Array.isArray(channels)) {
      overriddenChannels = new Set(channels.filter((item): item is string => typeof item === 'string'))
    }
  })
  ipcRenderer.on('backend-port:disconnected', () => {
    handleBackendDisconnected()
  })
  ipcRenderer.on('backend-port:connect', (event, meta: { overrides?: readonly string[] } | undefined) => {
    const transferred = event.ports?.[0] as unknown as PreloadMessagePort | undefined
    if (transferred) {
      attachDirectBackendPort(transferred, meta?.overrides)
    }
  })
  portRequestInFlight = true
  ipcRenderer.send('backend-port:request')
}

function ensureBackendPort(): Promise<PreloadMessagePort> {
  if (activePort) return Promise.resolve(activePort)
  return new Promise<PreloadMessagePort>((resolve, reject) => {
    waitingPortResolvers.push({ resolve, reject })
    if (!portRequestInFlight) {
      portRequestInFlight = true
      ipcRenderer.send('backend-port:request')
    }
  })
}

async function invokeBackend<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  if (!directPortAvailable || overriddenChannels.has(channel)) {
    return ipcRenderer.invoke(channel, ...args) as Promise<T>
  }
  const port = await ensureBackendPort()
  if (overriddenChannels.has(channel)) {
    return ipcRenderer.invoke(channel, ...args) as Promise<T>
  }
  const id = nextRequestId++
  return new Promise<T>((resolve, reject) => {
    pendingRequests.set(id, {
      resolve: (value) => resolve(value as T),
      reject,
    })
    const payload: RendererToBackendPortMessage = { type: 'invoke', id, channel, args }
    port.postMessage(payload)
  })
}

function onBackendEvent(channel: string, listener: (...args: unknown[]) => void): () => void {
  let set = portEventListeners.get(channel)
  if (!set) {
    set = new Set()
    portEventListeners.set(channel, set)
  }
  set.add(listener)
  const ipcReceive = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => listener(...args)
  ipcRenderer.on(channel, ipcReceive)
  return () => {
    set?.delete(listener)
    if (set && set.size === 0) portEventListeners.delete(channel)
    ipcRenderer.removeListener(channel, ipcReceive)
  }
}

const bridge: DesktopBridge = {
  links: {
    contextMenu: (href) => invokeBackend('desktop:chat-link-menu', href),
    open: (request) => invokeBackend('desktop:chat-link-open', request),
    status: (request) => invokeBackend('desktop:chat-link-status', request),
    preview: (request) => invokeBackend('desktop:chat-link-preview', request),
    save: (request) => invokeBackend('desktop:chat-link-save', request),
    cancel: (request) => invokeBackend('desktop:chat-link-cancel', request),
  },
  windows: {
    getContext: () => ipcRenderer.invoke('desktop:window-context'),
    open: (request) => ipcRenderer.invoke('desktop:session-window-open', request),
    focus: (request) => ipcRenderer.invoke('desktop:session-window-focus', request),
    dock: (request) => request === undefined ? ipcRenderer.invoke('desktop:session-window-dock') : ipcRenderer.invoke('desktop:session-window-dock', request),
    savePaneTree: (tree) => ipcRenderer.invoke('desktop:session-window-save-tree', tree),
    reportState: (state) => ipcRenderer.invoke('desktop:session-window-report-state', state),
    navigate: (request) => ipcRenderer.invoke('desktop:session-window-navigate', request),
    acknowledgeHandoff: (ack) => ipcRenderer.invoke('desktop:session-window-handoff-ack', ack),
    list: () => ipcRenderer.invoke('desktop:session-window-list'),
    onChanged: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, windows: SessionWindowSummary[]) => listener(windows)
      ipcRenderer.on('desktop:session-windows-changed', receive)
      return () => ipcRenderer.removeListener('desktop:session-windows-changed', receive)
    },
    onActivateSession: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, event: SessionWindowActivatedEvent) => listener(event)
      ipcRenderer.on('desktop:activate-session', receive)
      return () => ipcRenderer.removeListener('desktop:activate-session', receive)
    },
    onFocusSync: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, event: SessionWindowFocusSyncEvent) => listener(event)
      ipcRenderer.on('desktop:session-window-focus-sync', receive)
      return () => ipcRenderer.removeListener('desktop:session-window-focus-sync', receive)
    },
    onNavigate: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, event: SessionWindowNavigateEvent) => listener(event)
      ipcRenderer.on('desktop:session-window-navigate', receive)
      return () => ipcRenderer.removeListener('desktop:session-window-navigate', receive)
    },
    onHandoff: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, event: SessionWindowHandoffEvent) => listener(event)
      ipcRenderer.on('desktop:session-window-handoff', receive)
      return () => ipcRenderer.removeListener('desktop:session-window-handoff', receive)
    },
  },
  getInfo: async () => {
    const info: Omit<DesktopInfo, 'security'> = await ipcRenderer.invoke('desktop:info')
    return { ...info, security: { contextIsolated: process.contextIsolated, sandboxed: process.sandboxed } }
  },
  minimize: () => ipcRenderer.invoke('desktop:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('desktop:toggle-maximize'),
  getFullScreen: () => ipcRenderer.invoke('desktop:full-screen'),
  toggleFullScreen: () => ipcRenderer.invoke('desktop:toggle-full-screen'),
  onFullScreenChanged: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, fullScreen: boolean) => listener(fullScreen)
    ipcRenderer.on('desktop:full-screen-changed', receive)
    return () => ipcRenderer.removeListener('desktop:full-screen-changed', receive)
  },
  close: () => ipcRenderer.invoke('desktop:close'),
  copyText: (text) => ipcRenderer.invoke('desktop:copy-text', text),
}
contextBridge.exposeInMainWorld('desktop', bridge)

const updates: UpdateBridge = {
  getState: () => ipcRenderer.invoke('updates:getState'),
  check: () => ipcRenderer.invoke('updates:check'),
  setAutoCheck: (enabled) => ipcRenderer.invoke('updates:setAutoCheck', enabled),
  openRelease: () => ipcRenderer.invoke('updates:openRelease'),
  download: () => ipcRenderer.invoke('updates:download'),
  install: () => ipcRenderer.invoke('updates:install'),
  onState: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, state: UpdateState) => listener(state)
    ipcRenderer.on('updates:state', receive)
    return () => ipcRenderer.removeListener('updates:state', receive)
  },
  onPrepareInstall: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, requestId: string) => listener(requestId)
    ipcRenderer.on('updates:prepare-install', receive)
    return () => ipcRenderer.removeListener('updates:prepare-install', receive)
  },
  respondToInstall: (requestId, blockers) => ipcRenderer.invoke('updates:respondToInstall', requestId, blockers),
  onInstallAborted: (listener) => {
    const receive = () => listener()
    ipcRenderer.on('updates:install-aborted', receive)
    return () => ipcRenderer.removeListener('updates:install-aborted', receive)
  },
}
contextBridge.exposeInMainWorld('updates', updates)

const agentHost: AgentHostBridge = {
  list: (scope) => scope === undefined ? invokeBackend('agent-host:list') : invokeBackend('agent-host:list', scope),
  localCreationHosts: () => invokeBackend('agent-host:local-creation-hosts'),
  localCreations: () => invokeBackend('agent-host:local-creations'),
  createLocal: (request) => invokeBackend('agent-host:create-local', request),
  localCreationStatus: (operationId) => invokeBackend('agent-host:local-creation-status', operationId),
  creationWorkers: (taskId, location) => location === undefined ? invokeBackend('agent-host:creation-workers', taskId) : invokeBackend('agent-host:creation-workers', taskId, location),
  creations: (taskId) => invokeBackend('agent-host:creations', taskId),
  create: (request) => invokeBackend('agent-host:create', request),
  creationStatus: (operationId) => invokeBackend('agent-host:creation-status', operationId),
  bindCreation: (operationId) => invokeBackend('agent-host:bind-creation', operationId),
  abandonCreation: (operationId) => invokeBackend('agent-host:abandon-creation', operationId),
  models: (target) => invokeBackend('agent-host:models', target),
  watch: async (target) => {
    if (!directPortAvailable || overriddenChannels.has('agent-host:watch')) {
      return invokeBackend<string>('agent-host:watch', target)
    }
    const clientWatchId = `cw-${nextClientWatchSeq++}-${Math.random().toString(36).slice(2, 10)}`
    const entry: ManagedWatchEntry = {
      clientWatchId,
      target,
      needsRebind: false,
      closed: false,
      terminals: new Map(),
    }
    managedWatches.set(clientWatchId, entry)
    try {
      const backendId = await invokeBackend<string>('agent-host:watch', target)
      if (entry.closed) {
        void invokeBackend('agent-host:unwatch', backendId).catch(() => undefined)
        return clientWatchId
      }
      entry.backendWatchId = backendId
      backendToClientWatchId.set(backendId, clientWatchId)
      const buffered = earlyBackendViews.get(backendId)
      if (buffered) {
        earlyBackendViews.delete(backendId)
        entry.lastView = buffered
        dispatchPortEvent('agent-host:view', [{ id: clientWatchId, view: buffered }])
      }
      return clientWatchId
    } catch (error) {
      managedWatches.delete(clientWatchId)
      throw error
    }
  },
  unwatch: async (id) => {
    const entry = managedWatches.get(id)
    if (!entry) {
      await invokeBackend('agent-host:unwatch', id)
      return
    }
    entry.closed = true
    managedWatches.delete(id)
    const backendId = entry.backendWatchId
    entry.backendWatchId = undefined
    if (backendId) {
      backendToClientWatchId.delete(backendId)
      earlyBackendViews.delete(backendId)
      await invokeBackend('agent-host:unwatch', backendId)
    }
  },
  loadHistory: (watchId) => {
    const entry = managedWatches.get(watchId)
    if (entry) {
      if (!entry.backendWatchId) return Promise.reject(new Error('Agent Host connection is reconnecting. Retry in a moment.'))
      return invokeBackend('agent-host:load-history', entry.backendWatchId)
    }
    return invokeBackend('agent-host:load-history', watchId)
  },
  terminal: async (watchId, resource, leaseId, retry) => {
    const entry = managedWatches.get(watchId)
    if (entry) {
      if (!entry.backendWatchId) throw new Error('Agent Host connection is reconnecting. Retry manually.')
      const leaseKey = `${resource}:${leaseId}`
      entry.terminals.set(leaseKey, { resource, leaseId })
      try {
        await invokeBackend('agent-host:terminal', entry.backendWatchId, resource, leaseId, retry)
      } catch (error) {
        entry.terminals.delete(leaseKey)
        throw error
      }
      return
    }
    await invokeBackend('agent-host:terminal', watchId, resource, leaseId, retry)
  },
  releaseTerminal: async (watchId, resource, leaseId) => {
    const entry = managedWatches.get(watchId)
    if (entry) {
      entry.terminals.delete(`${resource}:${leaseId}`)
      if (!entry.backendWatchId) return
      await invokeBackend('agent-host:release-terminal', entry.backendWatchId, resource, leaseId)
      return
    }
    await invokeBackend('agent-host:release-terminal', watchId, resource, leaseId)
  },
  send: (target, id, text, images, model) => invokeBackend('agent-host:send', target, id, text, images, model),
  queue: (target, id, text, images, model) => invokeBackend('agent-host:queue', target, id, text, images, model),
  removeQueued: (target, id) => invokeBackend('agent-host:remove-queued', target, id),
  steer: (target, id, text, images, expectedTurnId) => expectedTurnId === undefined
    ? invokeBackend('agent-host:steer', target, id, text, images)
    : invokeBackend('agent-host:steer', target, id, text, images, expectedTurnId),
  confirmToolCall: (target, confirmation) => invokeBackend('agent-host:confirm-tool', target, confirmation),
  respondToInput: (target, submission) => invokeBackend('agent-host:respond-input', target, submission),
  resolveDelivery: (target, turnId, action, acknowledged) => invokeBackend('agent-host:resolve-delivery', target, turnId, action, acknowledged),
  cancel: (target, turnId) => invokeBackend('agent-host:cancel', target, turnId),
  rename: (target, title) => invokeBackend('agent-host:rename', target, title),
  setSessionConfig: (target, patch) => invokeBackend('agent-host:set-session-config', target, patch),
  forkSession: (target, taskId, title) => title === undefined
    ? invokeBackend('agent-host:fork', target, taskId)
    : invokeBackend('agent-host:fork', target, taskId, title),
  promoteChat: (target, taskId) => invokeBackend('agent-host:promote-chat', target, taskId),
  onView: (listener) => onBackendEvent('agent-host:view', (value) => listener(value as { id: string; view: AgentHostView })),
  onHistoryTransfer: (listener) => onBackendEvent('agent-host:history-transfer', (value) => listener(value as Parameters<typeof listener>[0])),
}
contextBridge.exposeInMainWorld('agentHost', agentHost)

const remoteVSCode: RemoteVSCodeBridge = {
  gitSync: {
    status: () => invokeBackend('remote-vscode:git-status'),
    enable: () => invokeBackend('remote-vscode:git-enable'),
    disable: () => invokeBackend('remote-vscode:git-disable'),
    syncNow: () => invokeBackend('remote-vscode:git-sync'),
    cancelPendingBinding: (taskId, operationIds, expectedRevision) => invokeBackend('remote-vscode:git-cancel-pending-binding', { taskId, operationIds, expectedRevision }),
    revokeDevice: (deviceId) => invokeBackend('remote-vscode:git-revoke', deviceId),
    setMachineAlias: (deviceId, alias, expectedRevision) => invokeBackend('remote-vscode:git-machine-alias', { deviceId, alias, expectedRevision }),
    setSetting: (key, value, expectedRevision) => invokeBackend('remote-vscode:git-setting', { key, value, expectedRevision }),
    openSettings: () => invokeBackend('remote-vscode:git-open-settings'),
    onStatusChanged: (listener) => onBackendEvent('remote-vscode:git-status-changed', () => listener()),
    onBindingsChanged: (listener) => onBackendEvent('remote-vscode:git-bindings-changed', () => listener()),
  },
  devices: {
    list: () => invokeBackend('remote-vscode:devices'),
    connect: (id) => invokeBackend('remote-vscode:device-connect', id),
    disconnect: (id) => invokeBackend('remote-vscode:device-disconnect', id),
    forget: (id) => invokeBackend('remote-vscode:device-forget', id),
  },
  devTunnels: {
    status: (refresh) => invokeBackend('remote-vscode:tunnel-status', refresh),
    login: () => invokeBackend('remote-vscode:tunnel-login'),
    publish: () => invokeBackend('remote-vscode:tunnel-publish'),
    stop: () => invokeBackend('remote-vscode:tunnel-stop'),
    cancel: () => invokeBackend('remote-vscode:tunnel-cancel'),
    reset: () => invokeBackend('remote-vscode:tunnel-reset'),
    installationGuide: () => invokeBackend('remote-vscode:tunnel-installation'),
  },
}
contextBridge.exposeInMainWorld('remoteVSCode', remoteVSCode)

const workspace: WorkspaceBridge = {
  getState: () => invokeBackend('workspace:state'),
  openFolder: () => invokeBackend('workspace:open-folder'),
  chooseParentFolder: () => invokeBackend('workspace:choose-parent-folder'),
  createRepository: (request) => invokeBackend('workspace:create-repository', request),
  getTaskCreationContext: (id) => invokeBackend('workspace:task-creation-context', id),
  createTask: (request) => invokeBackend('workspace:create-task', request),
  deleteTask: (request) => invokeBackend('workspace:delete-task', request),
  getTaskAgentInstructions: (request) => invokeBackend('workspace:task-agent-instructions', request),
  getRepositoryStatus: (id) => invokeBackend('workspace:repository-status', id),
  openRepositoryCreation: (id) => invokeBackend('workspace:open-repository-creation', id),
  getRepositoryPushPlan: (request) => invokeBackend('workspace:repository-push-plan', request),
  verifyRepositoryPublication: (request) => invokeBackend('workspace:verify-repository-publication', request),
  openRecent: (id) => invokeBackend('workspace:open-recent', id),
  refresh: () => invokeBackend('workspace:refresh'),
  closeWorkspace: () => invokeBackend('workspace:close'),
  getSessionLinks: (id) => invokeBackend('workspace:session-links', id),
  updateSessionLink: (request) => invokeBackend('workspace:update-session-link', request),
}
contextBridge.exposeInMainWorld('workspace', workspace)

const groupSessions: GroupSessionBridge = {
  list: (taskId) => taskId === undefined ? invokeBackend('group-sessions:list') : invokeBackend('group-sessions:list', taskId),
  get: (groupId) => invokeBackend('group-sessions:get', groupId),
  syncHistory: (groupId) => invokeBackend('group-sessions:sync-history', groupId),
  create: (request) => invokeBackend('group-sessions:create', request),
  rename: (request) => invokeBackend('group-sessions:rename', request),
  updateParticipants: (request) => invokeBackend('group-sessions:update-participants', request),
  delete: (groupId) => invokeBackend('group-sessions:delete', groupId),
  sendMessage: (request) => invokeBackend('group-sessions:send', request),
  resumeDelivery: (request) => invokeBackend('group-sessions:resume-delivery', request),
  onChanged: (listener) => onBackendEvent('group-sessions:changed', () => listener()),
}
contextBridge.exposeInMainWorld('groupSessions', groupSessions)
