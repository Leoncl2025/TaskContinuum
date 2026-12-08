import { app, dialog, ipcMain, safeStorage, shell } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { z } from 'zod'
import { DeviceSshKeys } from './devTunnel/identity'
import { ManagedDevTunnels } from './devTunnel/manager'
import { VSCodeDeviceHost } from './vscodeDeviceHost'
import { VSCodeDeviceClient } from './vscodeDeviceClient'
import { readClientIdentity } from './clientIdentity'
import { AgentHostRegistry } from './agentHostRegistry'
import { AgentHostManager } from './agentHostManager'
import { CodexAhpHost } from './codex/codexAhpHost'
import { LocalTaskAgentHostWorker } from './localTaskAgentHostWorker'
import { WorkspaceSyncService } from './remoteConfig/service'
import { registerGitSyncBridge } from './remoteConfig/bridge'
import { FileTransferSource } from './fileTransferSource'
import { FileTransferService } from './fileTransferService'
import { startFileTransferMcpBridge } from './fileTransferMcpBridge'
import { FileTransferBudget } from './fileTransferBudget'
import { ChatLinkService } from './chatLinkService'
import { registerGroupSessionBridge } from './groupSessionBridge'
import { GroupSessionService } from './groupSessionService'
import { SessionCollaborationService } from './sessionCollaborationService'
import { TaskContinuumAgentHostTools } from './taskContinuumAgentHostTools'
import { startSessionCollaborationMcpBridge } from './sessionCollaborationMcpBridge'
import { desktopOperations, handleDesktopOperation, handleDesktopReadOperation } from './desktopOperations'

export function registerRemoteVSCodeBridge(requireWindow: (event: IpcMainInvokeEvent) => BrowserWindow, currentRoot: () => Promise<string>,
  onStatusChanged: () => void = () => {}, onBindingsChanged: () => void = () => {}, onGroupSessionsChanged: () => void = () => {}) {
  const protector = {
    available: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
    encrypt: (value: string) => safeStorage.encryptString(value), decrypt: (value: Buffer) => safeStorage.decryptString(value),
  }
  const keys = new DeviceSshKeys(app.getPath('userData'), protector)
  const tunnels = new ManagedDevTunnels(app.getPath('userData'), keys)
  const clientIdentity = () => readClientIdentity(app.getPath('userData'))
  const host = new VSCodeDeviceHost(app.getPath('userData'), protector, desktopOperations)
  const fileBudget = new FileTransferBudget()
  const fileSource = new FileTransferSource(app.getPath('userData'), app.getVersion())
  host.setFileTransferSource(fileSource, fileBudget)
  const devices = new VSCodeDeviceClient(app.getPath('userData'), protector,
    (invitation, signal) => tunnels.connect(invitation.devTunnel, invitation.id, invitation.port, signal),
    async (invitation) => {
      if (JSON.stringify(invitation.participant) !== JSON.stringify(await clientIdentity()) || invitation.devTunnel.clientPublicKey !== (await keys.get('client')).publicKey) throw new Error('This invitation belongs to a different device identity.')
    },
    (root, owner, signal): Promise<void> => gitSync.whenOwnerConnected(root, owner, signal))
  const files = new FileTransferService(app.getPath('userData'), fileSource, devices, fileBudget)
  const filesReady = startFileTransferMcpBridge(app.getPath('userData'), (root) => files.forWorkspace(root), desktopOperations)
  void filesReady.catch(() => console.error('The local file transfer MCP bridge could not start.'))
  const customTestDiscoveryOnly = !app.isPackaged
    && Boolean(process.env.TASKCONTINUUM_AGENT_HOST_DISCOVERY)
    && process.env.TASKCONTINUUM_CODEX_ENABLED !== '1'
    && !process.env.TASKCONTINUUM_CODEX_PATH
    && !process.env.TASKCONTINUUM_CODEX_SOCKET
  const codexHost = customTestDiscoveryOnly || process.env.TASKCONTINUUM_CODEX_DISABLED === '1'
    ? undefined
    : new CodexAhpHost({ stateDirectory: app.getPath('userData') })
  const discovery = !app.isPackaged && process.env.TASKCONTINUUM_AGENT_HOST_DISCOVERY ? [process.env.TASKCONTINUUM_AGENT_HOST_DISCOVERY]
    : ['Code', 'Code - Insiders'].map((name) => join(app.getPath('appData'), name, 'agent-host', 'local-endpoint', 'entries'))
  const registry = new AgentHostRegistry(app.getPath('userData'), discovery, async () => {
    const { clientId, machineName } = await clientIdentity()
    return { clientId, machineName }
  }, codexHost)
  const localTaskWorker = new LocalTaskAgentHostWorker(registry, () => host.taskCreationService, (root) => agentHosts.hasConsent(root))
  const agentHosts: AgentHostManager = new AgentHostManager(app.getPath('userData'), registry, devices, async () => {
    const { clientId, machineName } = await clientIdentity()
    return { clientId, machineName }
  }, localTaskWorker)
  const collaboration = new SessionCollaborationService({
    directory: app.getPath('userData'),
    agentHosts,
    devices,
    identity: clientIdentity,
  })
  const groupSessions = new GroupSessionService({
    directory: app.getPath('userData'),
    collaboration,
    agentHosts,
    identity: clientIdentity,
    peerMessages: (root, groupId) => devices.fetchGroupSessionMessages(root, groupId),
    onChange: () => onGroupSessionsChanged(),
  })
  host.setGroupSessionReader((root, groupId) => groupSessions.readMessagesForPeer(root, groupId))
  registerGroupSessionBridge(requireWindow, currentRoot, groupSessions)
  const nativeTools = new TaskContinuumAgentHostTools((root, target, beforeAccept, turnId) => ({
    collaboration: collaboration.forWorkspace(root, { target, beforeAccept }),
    groupSessions: groupSessions.forWorkspaceTools(root, { target, turnId, beforeAccept }),
  }), { includeGroupTools: true })
  collaboration.setNativeTools(nativeTools)
  agentHosts.setToolRelay((root, target, request, verify) =>
    desktopOperations.runAsync(() => nativeTools.executeForCaller(root, target, request, verify)))
  const collaborationReady = startSessionCollaborationMcpBridge(
    app.getPath('userData'),
    (root) => collaboration.forWorkspace(root),
    desktopOperations,
  ).catch(() => {
    console.error('The local session collaboration MCP bridge could not start. Native Agent Host tools remain available.')
    return undefined
  })
  const chatLinks = new ChatLinkService({
    files, owner: clientIdentity,
    device: (root, owner) => devices.fileDeviceForOwner(root, owner),
    authorize: (root, target) => agentHosts.authorize(root, target),
    directories: async (root, target) => {
      const connection = await agentHosts.connection(root, target)
      const release = connection.retain()
      try {
        await connection.open()
        const state = connection.snapshot(target.sessionId).state
        const parsed = z.object({ workingDirectories: z.array(z.string().max(8192)).max(8).optional() }).parse(state)
        return parsed.workingDirectories ?? []
      } finally { release() }
    },
    openExternal: (url) => shell.openExternal(url),
  })
  host.setAgentHostAccess(registry, async (root) => {
    await gitSync.requireReadyRoot(root)
    const lease = await agentHosts.access.acquire(root)
    return lease.targets.filter((target) => target.owner.clientId === lease.owner.clientId)
  },
    (ownerId, workspaceId) => localTaskWorker.authorize(ownerId, workspaceId), async (root) => {
      if (!gitSync.sessionAccessReady(root)) throw new Error('The workspace is not ready for Agent Host access.')
      const access = await agentHosts.access.acquire(root)
      if (!gitSync.sessionAccessReady(root)) throw new Error('Workspace access changed while connecting.')
      return { ...access, current: () => gitSync.sessionAccessReady(root) && access.current() }
    }, nativeTools)
  const gitSync = new WorkspaceSyncService({
    directory: app.getPath('userData'), keys, tunnels, host, devices,
    groupSessions,
    identity: clientIdentity, onChange: onStatusChanged, onBindingsChanged,
  })
  groupSessions.setConfigSyncNotifier((root) => gitSync.notifyGroupSessionChanged(root))
  registerGitSyncBridge(requireWindow, currentRoot, gitSync)
  const recovery = gitSync.restore().then(() => tunnels.startRecovery(async () => {
    const pairs = (await host.list()).filter((pair) => Date.parse(pair.expiresAt) > Date.now())
    if (pairs.length) {
      const port = await host.start()
      for (const pair of pairs) tunnels.authorize(pair, pair.publicKey, port)
    }
    await gitSync.restoreControlGrants()
  })).then(() => gitSync.startRestored())
  void recovery.catch((error: unknown) => console.error('Automatic workspace recovery failed:', error instanceof Error ? error.message : 'Invalid saved state'))
  const id = (value: unknown) => z.uuid().parse(value)
  function handle(channel: string, action: (window: BrowserWindow, ...values: unknown[]) => unknown): void {
    handleDesktopOperation(ipcMain, `remote-vscode:${channel}`, (event, ...values: unknown[]) => action(requireWindow(event), ...values))
  }
  function handleRead(channel: string, action: (window: BrowserWindow, ...values: unknown[]) => unknown): void {
    handleDesktopReadOperation(ipcMain, `remote-vscode:${channel}`, (event, ...values: unknown[]) => action(requireWindow(event), ...values))
  }
  async function unchanged(root: string): Promise<void> {
    if (await currentRoot() !== root) throw new Error('The task workspace changed. Reopen the remote connection action; no replacement workspace was used.')
  }
  handleRead('devices', async () => devices.list(await currentRoot()))
  handle('device-connect', async (_window, value) => devices.connect(await currentRoot(), id(value)))
  handle('device-disconnect', async (_window, value) => devices.disconnect(await currentRoot(), id(value)))
  handle('device-forget', async (window, value) => {
    const root = await currentRoot()
    const consent = await dialog.showMessageBox(window, { type: 'question', message: 'Forget this device connection?', detail: 'Repository links, original sessions, historical data and device SSH keys are not deleted.', buttons: ['Cancel', 'Forget'], defaultId: 0, cancelId: 0 })
    if (consent.response === 1) { await unchanged(root); await devices.forget(root, id(value)) }
  })
  handleRead('tunnel-status', async (_window, refresh) => { await currentRoot(); return tunnels.status(z.boolean().optional().parse(refresh) ?? false) })
  handle('tunnel-login', async () => { await currentRoot(); await tunnels.login() })
  handle('tunnel-cancel', async () => { await currentRoot(); await tunnels.cancel() })
  handle('tunnel-reset', async (window) => {
    const root = await currentRoot()
    const confirmation = await dialog.showMessageBox(window, { type: 'warning', title: 'Reset saved publication', message: 'Forget this publication and disconnect its remote desktops?',
      detail: 'The next Publish creates a new private tunnel; automatic workspace links exchange the updated route and invitations. Native Agent Host sessions and device SSH keys are kept. This removes only the saved local publication; the old cloud resource remains owner-managed until its configured expiry.', buttons: ['Cancel', 'Reset publication'], defaultId: 0, cancelId: 0 })
    if (confirmation.response === 1) { await unchanged(root); await tunnels.reset() }
  })
  handle('tunnel-installation', async () => { await shell.openExternal('https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/get-started') })
  handle('tunnel-publish', async () => {
    const root = await currentRoot()
    await unchanged(root)
    await tunnels.publish()
  })
  handle('tunnel-stop', async (window) => {
    const root = await currentRoot()
    const confirmation = await dialog.showMessageBox(window, { type: 'warning', title: 'Stop private publication', message: 'Disconnect remote desktops from this publication?', detail: 'Native Agent Host sessions are not stopped. Automatic workspace links exchange new invitations after publishing again.', buttons: ['Cancel', 'Stop publication'], defaultId: 0, cancelId: 0 })
    if (confirmation.response === 1) { await unchanged(root); await tunnels.stop() }
  })
  let closing: Promise<void> | undefined
  return { agentHosts, gitSync, filesReady, chatLinks, nativeTools, groupSessions,
    hasActiveWork: () => agentHosts.hasActiveWork || host.hasActiveWork || files.hasActiveWork || fileSource.hasActiveWork || collaboration.hasActiveWork || groupSessions.hasActiveWork,
    close: () => closing ??= (async () => {
      const safeClose = async (label: string, step: () => Promise<unknown> | void): Promise<void> => {
        try {
          await step()
        } catch (error) {
          console.error(`Shutdown warning while closing ${label}:`, error instanceof Error ? error.message : error)
        }
      }
      await safeClose('collaboration MCP bridge', async () => { await (await collaborationReady)?.close() })
      await safeClose('group sessions', () => groupSessions.close())
      await safeClose('session collaboration', () => collaboration.close())
      await safeClose('file transfer MCP bridge', async () => { await (await filesReady).close() })
      await safeClose('file transfer service', () => files.close())
      await safeClose('file transfer source', () => fileSource.close())
      await safeClose('workspace recovery', async () => { await recovery })
      await safeClose('git sync', () => gitSync.close())
      await safeClose('device client', () => { devices.close() })
      await safeClose('dev tunnels', () => tunnels.close())
      await safeClose('device host', () => host.close())
      await safeClose('agent hosts', () => agentHosts.close())
    })().catch((error: unknown) => {
      closing = undefined
      throw error
    }) }
}