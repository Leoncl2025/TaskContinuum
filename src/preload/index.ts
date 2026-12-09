import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopBridge, DesktopInfo, SessionWindowActivatedEvent, SessionWindowFocusSyncEvent, SessionWindowHandoffEvent, SessionWindowNavigateEvent, SessionWindowSummary } from '../shared/desktop'
import type { WorkspaceBridge } from '../shared/workspace'
import type { RemoteVSCodeBridge } from '../shared/remoteVSCode'
import type { AgentHostBridge, AgentHostView } from '../shared/agentHost'
import type { GroupSessionBridge } from '../shared/groupSessions'
import type { UpdateBridge, UpdateState } from '../shared/updates'

const bridge: DesktopBridge = {
  links: {
    contextMenu: (href) => ipcRenderer.invoke('desktop:chat-link-menu', href),
    open: (request) => ipcRenderer.invoke('desktop:chat-link-open', request),
    status: (request) => ipcRenderer.invoke('desktop:chat-link-status', request),
    preview: (request) => ipcRenderer.invoke('desktop:chat-link-preview', request),
    save: (request) => ipcRenderer.invoke('desktop:chat-link-save', request),
    cancel: (request) => ipcRenderer.invoke('desktop:chat-link-cancel', request),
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
  list: (scope) => scope === undefined ? ipcRenderer.invoke('agent-host:list') : ipcRenderer.invoke('agent-host:list', scope),
  localCreationHosts: () => ipcRenderer.invoke('agent-host:local-creation-hosts'),
  localCreations: () => ipcRenderer.invoke('agent-host:local-creations'),
  createLocal: (request) => ipcRenderer.invoke('agent-host:create-local', request),
  localCreationStatus: (operationId) => ipcRenderer.invoke('agent-host:local-creation-status', operationId),
  creationWorkers: (taskId, location) => location === undefined ? ipcRenderer.invoke('agent-host:creation-workers', taskId) : ipcRenderer.invoke('agent-host:creation-workers', taskId, location),
  creations: (taskId) => ipcRenderer.invoke('agent-host:creations', taskId),
  create: (request) => ipcRenderer.invoke('agent-host:create', request),
  creationStatus: (operationId) => ipcRenderer.invoke('agent-host:creation-status', operationId),
  bindCreation: (operationId) => ipcRenderer.invoke('agent-host:bind-creation', operationId),
  abandonCreation: (operationId) => ipcRenderer.invoke('agent-host:abandon-creation', operationId),
  models: (target) => ipcRenderer.invoke('agent-host:models', target),
  watch: (target) => ipcRenderer.invoke('agent-host:watch', target),
  unwatch: (id) => ipcRenderer.invoke('agent-host:unwatch', id),
  loadHistory: (watchId) => ipcRenderer.invoke('agent-host:load-history', watchId),
  terminal: (watchId, resource, leaseId, retry) => ipcRenderer.invoke('agent-host:terminal', watchId, resource, leaseId, retry),
  releaseTerminal: (watchId, resource, leaseId) => ipcRenderer.invoke('agent-host:release-terminal', watchId, resource, leaseId),
  send: (target, id, text, images, model) => ipcRenderer.invoke('agent-host:send', target, id, text, images, model),
  queue: (target, id, text, images, model) => ipcRenderer.invoke('agent-host:queue', target, id, text, images, model),
  removeQueued: (target, id) => ipcRenderer.invoke('agent-host:remove-queued', target, id),
  steer: (target, id, text, images, expectedTurnId) => expectedTurnId === undefined
    ? ipcRenderer.invoke('agent-host:steer', target, id, text, images)
    : ipcRenderer.invoke('agent-host:steer', target, id, text, images, expectedTurnId),
  confirmToolCall: (target, confirmation) => ipcRenderer.invoke('agent-host:confirm-tool', target, confirmation),
  respondToInput: (target, submission) => ipcRenderer.invoke('agent-host:respond-input', target, submission),
  resolveDelivery: (target, turnId, action, acknowledged) => ipcRenderer.invoke('agent-host:resolve-delivery', target, turnId, action, acknowledged),
  cancel: (target, turnId) => ipcRenderer.invoke('agent-host:cancel', target, turnId),
  rename: (target, title) => ipcRenderer.invoke('agent-host:rename', target, title),
  setSessionConfig: (target, patch) => ipcRenderer.invoke('agent-host:set-session-config', target, patch),
  forkSession: (target, taskId, title) => title === undefined
    ? ipcRenderer.invoke('agent-host:fork', target, taskId)
    : ipcRenderer.invoke('agent-host:fork', target, taskId, title),
  promoteChat: (target, taskId) => ipcRenderer.invoke('agent-host:promote-chat', target, taskId),
  disposeSession: (target) => ipcRenderer.invoke('agent-host:dispose', target),
  onView: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, value: { id: string; view: AgentHostView }) => listener(value)
    ipcRenderer.on('agent-host:view', receive)
    return () => ipcRenderer.removeListener('agent-host:view', receive)
  },
  onHistoryTransfer: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value)
    ipcRenderer.on('agent-host:history-transfer', receive)
    return () => ipcRenderer.removeListener('agent-host:history-transfer', receive)
  },
}
contextBridge.exposeInMainWorld('agentHost', agentHost)

const remoteVSCode: RemoteVSCodeBridge = {
  gitSync: {
    status: () => ipcRenderer.invoke('remote-vscode:git-status'),
    enable: () => ipcRenderer.invoke('remote-vscode:git-enable'),
    disable: () => ipcRenderer.invoke('remote-vscode:git-disable'),
    syncNow: () => ipcRenderer.invoke('remote-vscode:git-sync'),
    cancelPendingBinding: (taskId, operationIds, expectedRevision) => ipcRenderer.invoke('remote-vscode:git-cancel-pending-binding', { taskId, operationIds, expectedRevision }),
    revokeDevice: (deviceId) => ipcRenderer.invoke('remote-vscode:git-revoke', deviceId),
    setMachineAlias: (deviceId, alias, expectedRevision) => ipcRenderer.invoke('remote-vscode:git-machine-alias', { deviceId, alias, expectedRevision }),
    setSetting: (key, value, expectedRevision) => ipcRenderer.invoke('remote-vscode:git-setting', { key, value, expectedRevision }),
    openSettings: () => ipcRenderer.invoke('remote-vscode:git-open-settings'),
    onStatusChanged: (listener) => {
      const receive = () => listener()
      ipcRenderer.on('remote-vscode:git-status-changed', receive)
      return () => ipcRenderer.removeListener('remote-vscode:git-status-changed', receive)
    },
    onBindingsChanged: (listener) => {
      const receive = () => listener()
      ipcRenderer.on('remote-vscode:git-bindings-changed', receive)
      return () => ipcRenderer.removeListener('remote-vscode:git-bindings-changed', receive)
    },
  },
  devices: {
    list: () => ipcRenderer.invoke('remote-vscode:devices'),
    connect: (id) => ipcRenderer.invoke('remote-vscode:device-connect', id),
    disconnect: (id) => ipcRenderer.invoke('remote-vscode:device-disconnect', id),
    forget: (id) => ipcRenderer.invoke('remote-vscode:device-forget', id),
  },
  devTunnels: {
    status: (refresh) => ipcRenderer.invoke('remote-vscode:tunnel-status', refresh),
    login: () => ipcRenderer.invoke('remote-vscode:tunnel-login'),
    publish: () => ipcRenderer.invoke('remote-vscode:tunnel-publish'),
    stop: () => ipcRenderer.invoke('remote-vscode:tunnel-stop'),
    cancel: () => ipcRenderer.invoke('remote-vscode:tunnel-cancel'),
    reset: () => ipcRenderer.invoke('remote-vscode:tunnel-reset'),
    installationGuide: () => ipcRenderer.invoke('remote-vscode:tunnel-installation'),
  },
}
contextBridge.exposeInMainWorld('remoteVSCode', remoteVSCode)

const workspace: WorkspaceBridge = {
  getState: () => ipcRenderer.invoke('workspace:state'),
  openFolder: () => ipcRenderer.invoke('workspace:open-folder'),
  chooseParentFolder: () => ipcRenderer.invoke('workspace:choose-parent-folder'),
  createRepository: (request) => ipcRenderer.invoke('workspace:create-repository', request),
  getTaskCreationContext: (id) => ipcRenderer.invoke('workspace:task-creation-context', id),
  createTask: (request) => ipcRenderer.invoke('workspace:create-task', request),
  deleteTask: (request) => ipcRenderer.invoke('workspace:delete-task', request),
  getTaskAgentInstructions: (request) => ipcRenderer.invoke('workspace:task-agent-instructions', request),
  getRepositoryStatus: (id) => ipcRenderer.invoke('workspace:repository-status', id),
  openRepositoryCreation: (id) => ipcRenderer.invoke('workspace:open-repository-creation', id),
  getRepositoryPushPlan: (request) => ipcRenderer.invoke('workspace:repository-push-plan', request),
  verifyRepositoryPublication: (request) => ipcRenderer.invoke('workspace:verify-repository-publication', request),
  openRecent: (id) => ipcRenderer.invoke('workspace:open-recent', id),
  refresh: () => ipcRenderer.invoke('workspace:refresh'),
  closeWorkspace: () => ipcRenderer.invoke('workspace:close'),
  getSessionLinks: (id) => ipcRenderer.invoke('workspace:session-links', id),
  updateSessionLink: (request) => ipcRenderer.invoke('workspace:update-session-link', request),
}
contextBridge.exposeInMainWorld('workspace', workspace)

const groupSessions: GroupSessionBridge = {
  list: (taskId) => taskId === undefined ? ipcRenderer.invoke('group-sessions:list') : ipcRenderer.invoke('group-sessions:list', taskId),
  get: (groupId) => ipcRenderer.invoke('group-sessions:get', groupId),
  syncHistory: (groupId) => ipcRenderer.invoke('group-sessions:sync-history', groupId),
  create: (request) => ipcRenderer.invoke('group-sessions:create', request),
  rename: (request) => ipcRenderer.invoke('group-sessions:rename', request),
  updateParticipants: (request) => ipcRenderer.invoke('group-sessions:update-participants', request),
  delete: (groupId) => ipcRenderer.invoke('group-sessions:delete', groupId),
  sendMessage: (request) => ipcRenderer.invoke('group-sessions:send', request),
  resumeDelivery: (request) => ipcRenderer.invoke('group-sessions:resume-delivery', request),
  onChanged: (listener) => {
    const receive = () => listener()
    ipcRenderer.on('group-sessions:changed', receive)
    return () => ipcRenderer.removeListener('group-sessions:changed', receive)
  },
}
contextBridge.exposeInMainWorld('groupSessions', groupSessions)
