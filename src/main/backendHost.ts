import os from 'node:os'
import type { MessageBoxOptions, MessageBoxReturnValue, MessagePortMain, OpenDialogOptions, OpenDialogReturnValue, SaveDialogOptions, SaveDialogReturnValue } from 'electron'
import type { AgentHostTarget } from '../shared/agentHost'
import {
  deserializeBackendError,
  serializeBackendError,
} from '../shared/backendPortProtocol'
import type {
  BackendInitConfig,
  BackendToMainControlMessage,
  BackendToRendererPortMessage,
  MainToBackendControlMessage,
  RendererToBackendPortMessage,
} from '../shared/backendPortProtocol'
import type { BackendInvokeEvent, BackendPlatformRuntime, BackendWindowHandle } from './backendRuntime'
import { registerAgentHostBridge } from './agentHostBridge'
import { startAgentHostDiagnostics, stopAgentHostDiagnostics } from './agentHostDiagnostics'
import { registerChatLinkBridge } from './chatLinkBridge'
import { desktopOperations } from './desktopOperations'
import { registerRemoteVSCodeBridge } from './remoteVSCodeBridge'
import { resolveLocalUserProfile } from './userProfile'
import { registerWorkspaceBridge } from './workspaceBridge'

function lowerBackendProcessPriority(): void {
  // Run steady-state background services at BELOW_NORMAL priority after startup completes so foreground UI preempts CPU.
  if (process.platform === 'win32') {
    try {
      os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // Best-effort scheduling hint.
    }
  }
}

interface ParentPortEvent {
  readonly data: MainToBackendControlMessage
  readonly ports: MessagePortMain[]
}

interface AttachedWindowProxy extends BackendWindowHandle {
  readonly id: number
  isMain: boolean
  readonly port: MessagePortMain
  destroy(): void
}

const parentPort = process.parentPort
if (!parentPort) {
  throw new Error('Task Continuum backendHost must be launched via Electron utilityProcess.fork().')
}

function postToMain(message: BackendToMainControlMessage): void {
  parentPort.postMessage(message)
}

let nextPlatformCallId = 1
const pendingPlatformCalls = new Map<number, {
  resolve(value: unknown): void
  reject(error: Error): void
}>()

function callMainPlatform<T>(
  method: Extract<BackendToMainControlMessage, { type: 'platform-call' }>['method'],
  args: readonly unknown[] = [],
  windowId?: number,
): Promise<T> {
  const id = nextPlatformCallId++
  return new Promise<T>((resolve, reject) => {
    pendingPlatformCalls.set(id, {
      resolve: (value) => resolve(value as T),
      reject,
    })
    postToMain({
      type: 'platform-call',
      id,
      method,
      ...(windowId !== undefined ? { windowId } : {}),
      args,
    })
  })
}

const handlers = new Map<string, (event: BackendInvokeEvent, ...args: unknown[]) => unknown>()
const windows = new Map<number, AttachedWindowProxy>()

let initConfig: BackendInitConfig | undefined
let initReadyPromise: Promise<void> | undefined
let workspaces: ReturnType<typeof registerWorkspaceBridge<AttachedWindowProxy, BackendInvokeEvent>> | undefined
let remoteVSCode: ReturnType<typeof registerRemoteVSCodeBridge<AttachedWindowProxy, BackendInvokeEvent>> | undefined
let agentHost: ReturnType<typeof registerAgentHostBridge<AttachedWindowProxy, BackendInvokeEvent>> | undefined
let shuttingDown: Promise<void> | undefined

function broadcastToWindows(channel: string, ...args: unknown[]): void {
  const payload: BackendToRendererPortMessage = { type: 'event', channel, args }
  for (const win of windows.values()) {
    if (!win.isDestroyed()) {
      try {
        win.port.postMessage(payload)
      } catch {
        // Ignore closed ports.
      }
    }
  }
}

function requireTrustedWindow(event: BackendInvokeEvent): AttachedWindowProxy {
  const id = event.windowId
  const win = id !== undefined ? windows.get(id) : undefined
  if (!win || win.isDestroyed()) {
    throw new Error('Untrusted desktop IPC request.')
  }
  return win
}

function requireMainWindow(event: BackendInvokeEvent): AttachedWindowProxy {
  const win = requireTrustedWindow(event)
  if (!win.isMain) {
    throw new Error('This workspace action is only available in the main window.')
  }
  return win
}

function detachWindow(windowId: number): void {
  const existing = windows.get(windowId)
  if (!existing) return
  windows.delete(windowId)
  existing.destroy()
  agentHost?.closeWindow(existing)
}

function attachWindow(windowId: number, isMain: boolean, port: MessagePortMain): void {
  // Replace any prior port from a reloaded frame on the same BrowserWindow.
  detachWindow(windowId)
  let destroyed = false
  const webContents = {
    isDestroyed: () => destroyed,
    send: (channel: string, ...args: unknown[]) => {
      if (destroyed) return
      const payload: BackendToRendererPortMessage = { type: 'event', channel, args }
      try {
        port.postMessage(payload)
      } catch {
        destroyed = true
      }
    },
  }
  const proxy: AttachedWindowProxy = {
    id: windowId,
    isMain,
    port,
    isDestroyed: () => destroyed,
    webContents,
    destroy: () => {
      if (destroyed) return
      destroyed = true
      try {
        port.close()
      } catch {
        // Ignore already-closed ports.
      }
    },
  }
  windows.set(windowId, proxy)

  port.on('message', (msgEvent) => {
    const data = msgEvent.data as RendererToBackendPortMessage | undefined
    if (!data || data.type !== 'invoke' || typeof data.id !== 'number' || typeof data.channel !== 'string') {
      return
    }
    const invokeEvent: BackendInvokeEvent = { windowId }
    void Promise.resolve()
      .then(async () => {
        if (initReadyPromise) await initReadyPromise
        const handler = handlers.get(data.channel)
        if (!handler) {
          throw new Error(`No handler registered for '${data.channel}'`)
        }
        return handler(invokeEvent, ...(Array.isArray(data.args) ? data.args : []))
      })
      .then(
        (value) => {
          if (destroyed) return
          const reply: BackendToRendererPortMessage = { type: 'result', id: data.id, ok: true, value }
          try { port.postMessage(reply) } catch { /* Port closed */ }
        },
        (error: unknown) => {
          if (destroyed) return
          const reply: BackendToRendererPortMessage = {
            type: 'result',
            id: data.id,
            ok: false,
            error: serializeBackendError(error),
          }
          try { port.postMessage(reply) } catch { /* Port closed */ }
        },
      )
  })
  port.on('close', () => {
    if (windows.get(windowId) === proxy) {
      detachWindow(windowId)
    }
  })
  port.start()
}

async function initializeBackend(config: BackendInitConfig): Promise<void> {
  if (initConfig) return
  initConfig = config
  if (process.env.TASKCONTINUUM_AHP_DIAGNOSTICS === '1') {
    await startAgentHostDiagnostics(config.paths.userData)
  }

  const runtime: BackendPlatformRuntime = {
    ipc: {
      handle: <Event = BackendInvokeEvent>(channel: string, listener: (event: Event, ...args: unknown[]) => unknown) => {
        handlers.set(channel, (event, ...args) => listener(event as unknown as Event, ...args))
      },
    },
    getPath: (name) => config.paths[name],
    getAppPath: () => config.appPath,
    getVersion: () => config.version,
    isPackaged: () => config.isPackaged,
    protector: {
      available: () => config.protectorAvailable ? true : callMainPlatform<boolean>('protectorAvailable'),
      encrypt: async (value: string) => {
        const encoded = await callMainPlatform<string>('protectorEncrypt', [value])
        return Buffer.from(encoded, 'base64')
      },
      decrypt: (value: Buffer) => callMainPlatform<string>('protectorDecrypt', [Buffer.from(value).toString('base64')]),
    },
    showOpenDialog: (win, options: OpenDialogOptions) =>
      callMainPlatform<OpenDialogReturnValue>('showOpenDialog', [options], win.id),
    showSaveDialog: (win, options: SaveDialogOptions) =>
      callMainPlatform<SaveDialogReturnValue>('showSaveDialog', [options], win.id),
    showMessageBox: (win, options: MessageBoxOptions) =>
      callMainPlatform<MessageBoxReturnValue>('showMessageBox', [options], win.id),
    openExternal: (url) => callMainPlatform<void>('openExternal', [url]),
    openPath: (path) => callMainPlatform<string>('openPath', [path]),
    writeClipboardText: (text) => callMainPlatform<void>('writeClipboardText', [text]),
    popupLinkContextMenu: (win, href) =>
      callMainPlatform<{ copied: boolean }>('popupLinkContextMenu', [href], win.id),
  }

  workspaces = registerWorkspaceBridge(
    requireMainWindow,
    async (root, target) => {
      if (!remoteVSCode) throw new Error('Agent Host access is not ready.')
      return remoteVSCode.agentHosts.verifyLink(root, target)
    },
    async (root) => {
      remoteVSCode?.gitSync.setActiveWorkspace?.(root)
      await remoteVSCode?.gitSync.openSafely(root)
    },
    (root) => {
      remoteVSCode?.gitSync.setActiveWorkspace?.(root)
      postToMain({ type: 'workspace-root-changed', root })
    },
    requireTrustedWindow,
    () => {
      broadcastToWindows('remote-vscode:git-bindings-changed')
    },
    {
      disposeBoundSession: async (root, target, beforeCommit) => {
        if (!remoteVSCode) throw new Error('Agent Host access is not ready.')
        await remoteVSCode.agentHosts.disposeSession(root, target, beforeCommit)
      },
      deleteTaskGroups: async (root, deletedTaskIds) => {
        if (!remoteVSCode?.groupSessions) return
        for (const id of deletedTaskIds) {
          const groups = await remoteVSCode.groupSessions.list(root, id).catch(() => [])
          for (const group of groups) {
            await remoteVSCode.groupSessions.delete(root, group.id)
          }
        }
      },
    },
    runtime,
  )

  remoteVSCode = registerRemoteVSCodeBridge(
    requireTrustedWindow,
    workspaces.currentRoot,
    () => broadcastToWindows('remote-vscode:git-status-changed'),
    () => broadcastToWindows('remote-vscode:git-bindings-changed'),
    () => broadcastToWindows('group-sessions:changed'),
    runtime,
  )

  // Activate periodic sync only for the initially restored current workspace (if any).
  void workspaces.getState().then((state) => {
    remoteVSCode?.gitSync.setActiveWorkspace?.(state.current?.root)
  }).catch(() => {})

  await remoteVSCode.filesReady
  registerChatLinkBridge(requireTrustedWindow, workspaces.currentRoot, remoteVSCode.chatLinks, runtime)
  agentHost = registerAgentHostBridge(requireTrustedWindow, workspaces.currentRoot, remoteVSCode.agentHosts, remoteVSCode.nativeTools, runtime)
}

function shutdownBackend(): Promise<void> {
  return shuttingDown ??= (async () => {
    for (const windowId of [...windows.keys()]) {
      detachWindow(windowId)
    }
    const results = await Promise.allSettled([
      Promise.resolve().then(() => workspaces?.flush()),
      Promise.resolve().then(() => agentHost?.close()),
      Promise.resolve().then(() => remoteVSCode?.close()),
    ])
    const diagnostics = await Promise.allSettled([stopAgentHostDiagnostics()])
    const failures = [...results, ...diagnostics].filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((item) => item.reason),
        'Backend services or local state could not finish closing.',
      )
    }
  })().catch((error: unknown) => {
    shuttingDown = undefined
    throw error
  })
}

function withBoundedDeadline<T>(work: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(timeoutMessage))
    }, timeoutMs)
    timer.unref?.()
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function handleMainCall(
  method: Extract<MainToBackendControlMessage, { type: 'main-call' }>['method'],
  args: readonly unknown[],
): Promise<unknown> {
  switch (method) {
    case 'getWorkspaceState': {
      if (!workspaces) throw new Error('Workspace store is not initialized.')
      return workspaces.getState()
    }
    case 'prepareWorkspace': {
      const [root] = args as [string]
      await remoteVSCode?.gitSync.openSafely(root)
      return undefined
    }
    case 'authorizeSession': {
      const [root, target] = args as [string, AgentHostTarget]
      if (!remoteVSCode) throw new Error('Agent Host access is not ready.')
      await remoteVSCode.agentHosts.authorize(root, target)
      return undefined
    }
    case 'getUserProfile': {
      if (!initConfig) return undefined
      const root = await workspaces?.currentRoot().catch(() => undefined)
      return resolveLocalUserProfile(initConfig.paths.userData, root).catch(() => undefined)
    }
    case 'acquireInstallLock': {
      const [drainTimeoutMs] = args as [number | undefined]
      if (!desktopOperations.tryLock()) {
        await desktopOperations.acquireInstallLock(drainTimeoutMs ?? 300, true)
      }
      if (workspaces) {
        try {
          await withBoundedDeadline(
            workspaces.flush(),
            10_000,
            'Workspace mutations are still writing to disk. Wait for them to finish before installing the update.',
          )
        } catch (error) {
          desktopOperations.unlock()
          throw error
        }
      }
      return undefined
    }
    case 'unlockInstallLock': {
      desktopOperations.unlock()
      return undefined
    }
    case 'requireRestart': {
      desktopOperations.requireRestart()
      return undefined
    }
    case 'shutdown': {
      await shutdownBackend()
      return undefined
    }
  }
}

parentPort.on('message', (event: ParentPortEvent) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return

  switch (msg.type) {
    case 'init': {
      initReadyPromise ??= initializeBackend(msg.config)
      void initReadyPromise.then(
        () => {
          postToMain({ type: 'ready', pid: process.pid })
          lowerBackendProcessPriority()
        },
        (error: unknown) => {
          console.error('Backend Host initialization failed:', error)
          process.exit(1)
        },
      )
      return
    }
    case 'attach-window': {
      const port = event.ports[0]
      if (port) attachWindow(msg.windowId, msg.isMain, port)
      return
    }
    case 'detach-window': {
      detachWindow(msg.windowId)
      return
    }
    case 'platform-reply': {
      const pending = pendingPlatformCalls.get(msg.id)
      if (!pending) return
      pendingPlatformCalls.delete(msg.id)
      if (msg.ok) pending.resolve(msg.value)
      else pending.reject(deserializeBackendError(msg.error))
      return
    }
    case 'main-call': {
      void handleMainCall(msg.method, msg.args).then(
        (value) => postToMain({ type: 'main-reply', id: msg.id, ok: true, value }),
        (error: unknown) => postToMain({ type: 'main-reply', id: msg.id, ok: false, error: serializeBackendError(error) }),
      )
      return
    }
  }
})
