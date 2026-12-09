import { contextBridge, ipcRenderer } from 'electron'
import { deserializeBackendError } from '../shared/backendPortProtocol'
import type { BackendToRendererPortMessage, RendererToBackendPortMessage } from '../shared/backendPortProtocol'
import type { DesktopBridge, DesktopInfo, SessionWindowActivatedEvent, SessionWindowFocusSyncEvent, SessionWindowHandoffEvent, SessionWindowNavigateEvent, SessionWindowSummary } from '../shared/desktop'
import type { WorkspaceBridge } from '../shared/workspace'
import type { RemoteVSCodeBridge } from '../shared/remoteVSCode'
import type { AgentHostBridge, AgentHostView } from '../shared/agentHost'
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

const directPortAvailable = typeof ipcRenderer.send === 'function'
let activePort: PreloadMessagePort | undefined
let nextRequestId = 1
let overriddenChannels = new Set<string>()
const pendingRequests = new Map<number, {
  resolve(value: unknown): void
  reject(error: Error): void
}>()
const portEventListeners = new Map<string, Set<(...args: unknown[]) => void>>()
let waitingPortResolvers: Array<(port: PreloadMessagePort) => void> = []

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

function attachDirectBackendPort(port: PreloadMessagePort, overrides?: readonly string[]): void {
  if (overrides) {
    overriddenChannels = new Set(overrides)
  }
  const previous = activePort
  activePort = port
  if (previous && previous !== port) {
    try { previous.close() } catch { /* Ignore */ }
    const restartErr = new Error('Backend service restarted; retry your action.')
    for (const pending of pendingRequests.values()) {
      pending.reject(restartErr)
    }
    pendingRequests.clear()
  }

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
      dispatchPortEvent(msg.channel, msg.args)
    }
  }
  port.start()

  const resolvers = waitingPortResolvers
  waitingPortResolvers = []
  for (const resolve of resolvers) {
    resolve(port)
  }

  // Trigger state resynchronization if this port replaced a crashed backend host.
  if (previous && previous !== port) {
    dispatchPortEvent('remote-vscode:git-status-changed', [])
    dispatchPortEvent('remote-vscode:git-bindings-changed', [])
    dispatchPortEvent('group-sessions:changed', [])
  }
}

if (directPortAvailable) {
  ipcRenderer.on('backend-port:overrides', (_event, channels: unknown) => {
    if (Array.isArray(channels)) {
      overriddenChannels = new Set(channels.filter((item): item is string => typeof item === 'string'))
    }
  })
  ipcRenderer.on('backend-port:connect', (event, meta: { overrides?: readonly string[] } | undefined) => {
    const transferred = event.ports?.[0] as unknown as PreloadMessagePort | undefined
    if (transferred) {
      attachDirectBackendPort(transferred, meta?.overrides)
    }
  })
  ipcRenderer.send('backend-port:request')
}

function ensureBackendPort(): Promise<PreloadMessagePort> {
  if (activePort) return Promise.resolve(activePort)
  return new Promise<PreloadMessagePort>((resolve) => {
    waitingPortResolvers.push(resolve)
    ipcRenderer.send('backend-port:request')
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
  watch: (target) => invokeBackend('agent-host:watch', target),
  unwatch: (id) => invokeBackend('agent-host:unwatch', id),
  loadHistory: (watchId) => invokeBackend('agent-host:load-history', watchId),
  terminal: (watchId, resource, leaseId, retry) => invokeBackend('agent-host:terminal', watchId, resource, leaseId, retry),
  releaseTerminal: (watchId, resource, leaseId) => invokeBackend('agent-host:release-terminal', watchId, resource, leaseId),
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
  disposeSession: (target) => invokeBackend('agent-host:dispose', target),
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
