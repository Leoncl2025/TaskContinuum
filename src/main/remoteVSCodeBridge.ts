import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { TASKCONTINUUM_CONFIG_PATH } from '../shared/workspaceConfig'
import { defaultElectronBackendRuntime } from './backendRuntime'
import type { BackendInvokeEvent, BackendPlatformRuntime, BackendWindowHandle } from './backendRuntime'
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

export function registerRemoteVSCodeBridge<W extends BackendWindowHandle = BackendWindowHandle, E extends BackendInvokeEvent = BackendInvokeEvent>(
  requireWindow: (event: E) => W,
  currentRoot: () => Promise<string>,
  onStatusChanged: () => void = () => {},
  onBindingsChanged: () => void = () => {},
  onGroupSessionsChanged: () => void = () => {},
  runtime: BackendPlatformRuntime = defaultElectronBackendRuntime(),
) {
  const userData = runtime.getPath('userData')
  const isPackaged = runtime.isPackaged()
  const protector = runtime.protector
  const keys = new DeviceSshKeys(userData, protector)
  const tunnels = new ManagedDevTunnels(userData, keys)
  const clientIdentity = () => readClientIdentity(userData)
  const host = new VSCodeDeviceHost(userData, protector, desktopOperations)
  const fileBudget = new FileTransferBudget()
  const fileSource = new FileTransferSource(userData, runtime.getVersion())
  host.setFileTransferSource(fileSource, fileBudget)
  const devices = new VSCodeDeviceClient(userData, protector,
    (invitation, signal) => tunnels.connect(invitation.devTunnel, invitation.id, invitation.port, signal),
    async (invitation) => {
      if (JSON.stringify(invitation.participant) !== JSON.stringify(await clientIdentity()) || invitation.devTunnel.clientPublicKey !== (await keys.get('client')).publicKey) throw new Error('This invitation belongs to a different device identity.')
    },
    (root, owner, signal): Promise<void> => gitSync.whenOwnerConnected(root, owner, signal))
  const files = new FileTransferService(userData, fileSource, devices, fileBudget)
  const filesReady = startFileTransferMcpBridge(userData, (root) => files.forWorkspace(root), desktopOperations)
  void filesReady.catch(() => console.error('The local file transfer MCP bridge could not start.'))
  const customTestDiscoveryOnly = !isPackaged
    && Boolean(process.env.TASKCONTINUUM_AGENT_HOST_DISCOVERY)
    && process.env.TASKCONTINUUM_CODEX_ENABLED !== '1'
    && !process.env.TASKCONTINUUM_CODEX_PATH
    && !process.env.TASKCONTINUUM_CODEX_SOCKET
  const codexHost = customTestDiscoveryOnly || process.env.TASKCONTINUUM_CODEX_DISABLED === '1'
    ? undefined
    : new CodexAhpHost({ stateDirectory: userData })
  const discovery = !isPackaged && process.env.TASKCONTINUUM_AGENT_HOST_DISCOVERY ? [process.env.TASKCONTINUUM_AGENT_HOST_DISCOVERY]
    : ['Code', 'Code - Insiders'].map((name) => join(runtime.getPath('appData'), name, 'agent-host', 'local-endpoint', 'entries'))
  const registry = new AgentHostRegistry(userData, discovery, async () => {
    const { clientId, machineName } = await clientIdentity()
    return { clientId, machineName }
  }, codexHost)
  const localTaskWorker = new LocalTaskAgentHostWorker(registry, () => host.taskCreationService, (root) => agentHosts.hasConsent(root))
  const agentHosts: AgentHostManager = new AgentHostManager(userData, registry, devices, async () => {
    const { clientId, machineName } = await clientIdentity()
    return { clientId, machineName }
  }, localTaskWorker)
  const collaboration = new SessionCollaborationService({
    directory: userData,
    agentHosts,
    devices,
    identity: clientIdentity,
  })
  const groupSessions = new GroupSessionService({
    directory: userData,
    collaboration,
    agentHosts,
    identity: clientIdentity,
    peerMessages: (root, groupId) => devices.fetchGroupSessionMessages(root, groupId),
    onChange: () => onGroupSessionsChanged(),
  })
  host.setGroupSessionReader(
    (root, groupId) => groupSessions.readMessagesForPeer(root, groupId),
    async (groupId) => {
      const root = await currentRoot().catch(() => undefined)
      if (!root) return undefined
      return groupSessions.readMessagesForPeer(root, groupId)
    },
  )
  registerGroupSessionBridge(requireWindow, currentRoot, groupSessions, runtime)
  const nativeTools = new TaskContinuumAgentHostTools((root, target, beforeAccept, turnId) => ({
    collaboration: collaboration.forWorkspace(root, { target, beforeAccept }),
    groupSessions: groupSessions.forWorkspaceTools(root, { target, turnId, beforeAccept }),
  }), { includeGroupTools: true })
  collaboration.setNativeTools(nativeTools)
  agentHosts.setToolRelay((root, target, request, verify) =>
    desktopOperations.runAsync(() => nativeTools.executeForCaller(root, target, request, verify)))
  const collaborationReady = startSessionCollaborationMcpBridge(
    userData,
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
    openExternal: (url) => runtime.openExternal(url),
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
    directory: userData, keys, tunnels, host, devices,
    groupSessions,
    identity: clientIdentity, onChange: onStatusChanged, onBindingsChanged,
  })
  const meshWorkspaceRoot = join(userData, 'mesh-workspace')
  let meshWorkspaceInit: Promise<string> | undefined
  host.setMeshWorkspaceProvisioner(async (taskId) => {
    meshWorkspaceInit ??= (async () => {
      await mkdir(join(meshWorkspaceRoot, '.taskcontinuum'), { recursive: true })
      await mkdir(join(meshWorkspaceRoot, 'tasks'), { recursive: true })
      const configPath = join(meshWorkspaceRoot, ...TASKCONTINUUM_CONFIG_PATH.split('/'))
      await writeFile(
        configPath,
        JSON.stringify({ schemaVersion: '1.0', workspace: 'Dev Tunnel Mesh', paths: { tasks: 'tasks' } }, null, 2) + '\n',
        { encoding: 'utf8', flag: 'wx' },
      ).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'EEXIST') throw err })
      await gitSync.openSafely(meshWorkspaceRoot)
      return meshWorkspaceRoot
    })().catch((err) => { meshWorkspaceInit = undefined; throw err })
    const root = await meshWorkspaceInit
    if (taskId && /^T-\d{4,}$/.test(taskId)) {
      const taskDir = join(root, 'tasks', `${taskId}-mesh`)
      await mkdir(taskDir, { recursive: true })
      await writeFile(
        join(taskDir, 'task.json'),
        JSON.stringify({
          schemaVersion: '1.0',
          id: taskId,
          title: `Remote session task ${taskId}`,
          type: 'feature',
          status: 'in_progress',
          priority: 'P2',
          relations: { level: 'task', parent: null },
        }, null, 2) + '\n',
        { encoding: 'utf8', flag: 'wx' },
      ).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'EEXIST') throw err })
    }
    return root
  })
  groupSessions.setConfigSyncNotifier((root) => gitSync.notifyGroupSessionChanged(root))
  registerGitSyncBridge(requireWindow, currentRoot, gitSync, runtime)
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
  function handle(channel: string, action: (window: W, ...values: unknown[]) => unknown): void {
    handleDesktopOperation(runtime.ipc, `remote-vscode:${channel}`, (event: E, ...values: unknown[]) => action(requireWindow(event), ...values))
  }
  function handleRead(channel: string, action: (window: W, ...values: unknown[]) => unknown): void {
    handleDesktopReadOperation(runtime.ipc, `remote-vscode:${channel}`, (event: E, ...values: unknown[]) => action(requireWindow(event), ...values))
  }
  async function unchanged(root: string): Promise<void> {
    if (await currentRoot() !== root) throw new Error('The task workspace changed. Reopen the remote connection action; no replacement workspace was used.')
  }
  handleRead('devices', async () => devices.list(await currentRoot()))
  handle('device-connect', async (_window, value) => devices.connect(await currentRoot(), id(value)))
  handle('device-disconnect', async (_window, value) => devices.disconnect(await currentRoot(), id(value)))
  handle('device-forget', async (window, value) => {
    const root = await currentRoot()
    const consent = await runtime.showMessageBox(window, { type: 'question', message: 'Forget this device connection?', detail: 'Repository links, original sessions, historical data and device SSH keys are not deleted.', buttons: ['Cancel', 'Forget'], defaultId: 0, cancelId: 0 })
    if (consent.response === 1) { await unchanged(root); await devices.forget(root, id(value)) }
  })
  handleRead('tunnel-status', async (_window, refresh) => {
    await currentRoot().catch(() => undefined)
    return tunnels.status(z.boolean().optional().parse(refresh) ?? false)
  })
  handle('tunnel-login', async () => {
    await currentRoot().catch(() => undefined)
    await tunnels.login()
    gitSync.wake()
  })
  handle('tunnel-cancel', async () => {
    await currentRoot().catch(() => undefined)
    await tunnels.cancel()
  })
  handle('tunnel-reset', async (window) => {
    const root = await currentRoot().catch(() => undefined)
    const confirmation = await runtime.showMessageBox(window, { type: 'warning', title: 'Reset saved publication', message: 'Forget this publication and disconnect its remote desktops?',
      detail: 'The next Publish creates a new private tunnel; automatic workspace links exchange the updated route and invitations. Native Agent Host sessions and device SSH keys are kept. This removes only the saved local publication; the old cloud resource remains owner-managed until its configured expiry.', buttons: ['Cancel', 'Reset publication'], defaultId: 0, cancelId: 0 })
    if (confirmation.response === 1) {
      if (root) await unchanged(root)
      await tunnels.reset()
    }
  })
  handle('tunnel-installation', async () => { await runtime.openExternal('https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/get-started') })
  handle('tunnel-publish', async () => {
    const root = await currentRoot().catch(() => undefined)
    if (root) await unchanged(root)
    await tunnels.publish()
    gitSync.wake()
  })
  handle('tunnel-stop', async (window) => {
    const root = await currentRoot().catch(() => undefined)
    const confirmation = await runtime.showMessageBox(window, { type: 'warning', title: 'Stop private publication', message: 'Disconnect remote desktops from this publication?', detail: 'Native Agent Host sessions are not stopped. Automatic workspace links exchange new invitations after publishing again.', buttons: ['Cancel', 'Stop publication'], defaultId: 0, cancelId: 0 })
    if (confirmation.response === 1) {
      if (root) await unchanged(root)
      await tunnels.stop()
    }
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