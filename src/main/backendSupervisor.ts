import { join } from 'node:path'
import {
  app,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  safeStorage,
  shell,
  utilityProcess,
} from 'electron'
import type {
  BrowserWindow,
  IpcMainEvent,
  IpcMainInvokeEvent,
  MessageBoxOptions,
  OpenDialogOptions,
  SaveDialogOptions,
  UtilityProcess,
} from 'electron'
import type { AgentHostTarget } from '../shared/agentHost'
import {
  deserializeBackendError,
  isBackendHostedChannel,
  serializeBackendError,
} from '../shared/backendPortProtocol'
import type {
  BackendInitConfig,
  BackendToMainControlMessage,
  MainToBackendControlMessage,
} from '../shared/backendPortProtocol'
import type { DesktopInfo } from '../shared/desktop'
import type { WorkspaceState } from '../shared/workspace'

type LocalUserProfile = DesktopInfo['userProfile']

export const BACKEND_STARTUP_TIMEOUT_MS = 60_000
const BACKEND_SHUTDOWN_RPC_TIMEOUT_MS = 5_000
const BACKEND_EXIT_TIMEOUT_MS = 1_500

export interface BackendSupervisorOptions {
  readonly requireTrustedWindow: (event: IpcMainInvokeEvent) => BrowserWindow
  readonly isMainWindow: (window: BrowserWindow) => boolean
  readonly onWorkspaceRootChanged: (root: string | undefined) => void
}

export class BackendSupervisor {
  private child?: UtilityProcess
  private starting?: Promise<void>
  private closing?: Promise<void>
  private started = false
  private stopping = false
  private nextCallId = 1
  private backendPid?: number
  private cachedUserProfile?: { expiresAt: number; value: LocalUserProfile | undefined }
  private readonly expectedExitChildren = new WeakSet<UtilityProcess>()
  private readonly pendingCalls = new Map<number, {
    readonly child: UtilityProcess
    resolve(value: unknown): void
    reject(error: Error): void
  }>()
  private readonly attachedWindows = new Map<number, {
    window: BrowserWindow
    isMain: boolean
  }>()
  private readonly connectingWindows = new Map<number, Promise<void>>()
  private readonly overriddenChannels = new Set<string>()
  private restoreIpcHooks?: () => void

  constructor(private readonly options: BackendSupervisorOptions) {}

  get pid(): number | undefined {
    return this.backendPid
  }

  private buildInitConfig(): BackendInitConfig {
    const protectorAvailable = safeStorage.isEncryptionAvailable()
      && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
    return {
      paths: {
        userData: app.getPath('userData'),
        appData: app.getPath('appData'),
        downloads: app.getPath('downloads'),
      },
      appPath: app.getAppPath(),
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      protectorAvailable,
    }
  }

  installIpcBridge(): void {
    const origHandle = ipcMain.handle.bind(ipcMain)
    const origRemove = ipcMain.removeHandler.bind(ipcMain)

    const broadcastOverrides = () => {
      const list = [...this.overriddenChannels]
      for (const { window } of this.attachedWindows.values()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('backend-port:overrides', list)
        }
      }
    }

    ipcMain.handle = ((channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      origHandle(channel, listener)
      if (isBackendHostedChannel(channel) && !this.overriddenChannels.has(channel)) {
        this.overriddenChannels.add(channel)
        broadcastOverrides()
      }
    }) as typeof ipcMain.handle

    ipcMain.removeHandler = ((channel: string) => {
      origRemove(channel)
      if (this.overriddenChannels.delete(channel)) {
        broadcastOverrides()
      }
    }) as typeof ipcMain.removeHandler

    const onPortRequest = (event: IpcMainEvent) => {
      if (this.stopping || !this.started) return
      let window: BrowserWindow
      try {
        window = this.options.requireTrustedWindow(event as unknown as IpcMainInvokeEvent)
      } catch {
        return
      }
      void this.connectWindowPort(window, this.options.isMainWindow(window)).catch(() => {
        if (!this.stopping && !window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('backend-port:disconnected')
        }
      })
    }

    ipcMain.on('backend-port:request', onPortRequest)

    this.restoreIpcHooks = () => {
      ipcMain.handle = origHandle
      ipcMain.removeHandler = origRemove
      ipcMain.removeListener('backend-port:request', onPortRequest)
    }
  }

  async start(): Promise<void> {
    if (this.stopping) throw new Error('Backend Host supervisor is stopping.')
    this.started = true
    if (this.child && !this.starting) return
    if (this.starting) return this.starting

    const work = this.spawnBackend().finally(() => {
      if (this.starting === work) this.starting = undefined
    })
    this.starting = work
    return work
  }

  private spawnBackend(): Promise<void> {
    const entryPath = join(__dirname, 'backendHost.cjs')
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const child = utilityProcess.fork(entryPath, [], {
        serviceName: 'Task Continuum Backend Host',
        env: { ...process.env } as Record<string, string>,
      })
      this.child = child

      const startupTimer = setTimeout(() => {
        if (settled) return
        settled = true
        this.expectedExitChildren.add(child)
        if (this.child === child) {
          this.child = undefined
          this.backendPid = undefined
        }
        try { child.kill() } catch { /* Ignore */ }
        reject(new Error('Task Continuum Backend Host timed out during startup.'))
      }, BACKEND_STARTUP_TIMEOUT_MS)
      startupTimer.unref?.()

      child.on('message', (raw: unknown) => {
        const msg = raw as BackendToMainControlMessage | undefined
        if (!msg || typeof msg !== 'object') return

        switch (msg.type) {
          case 'ready': {
            if (settled) return
            settled = true
            clearTimeout(startupTimer)
            this.backendPid = msg.pid
            resolve()
            return
          }
          case 'main-reply': {
            const pending = this.pendingCalls.get(msg.id)
            if (!pending || pending.child !== child) return
            this.pendingCalls.delete(msg.id)
            if (msg.ok) pending.resolve(msg.value)
            else pending.reject(deserializeBackendError(msg.error))
            return
          }
          case 'platform-call': {
            void this.executePlatformCall(msg).then(
              (value) => this.postToSpecificBackend(child, { type: 'platform-reply', id: msg.id, ok: true, value }),
              (error: unknown) => this.postToSpecificBackend(child, {
                type: 'platform-reply',
                id: msg.id,
                ok: false,
                error: serializeBackendError(error),
              }),
            )
            return
          }
          case 'workspace-root-changed': {
            if (this.child !== child) return
            this.cachedUserProfile = undefined
            this.options.onWorkspaceRootChanged(msg.root)
            return
          }
        }
      })

      child.once('exit', (code) => {
        clearTimeout(startupTimer)
        if (this.child === child) {
          this.child = undefined
          this.backendPid = undefined
        }
        const expected = this.stopping || this.expectedExitChildren.has(child)
        const err = new Error(
          expected
            ? 'Task Continuum Backend Host stopped.'
            : `Task Continuum Backend Host exited unexpectedly (code ${String(code)}).`,
        )
        for (const [callId, pending] of [...this.pendingCalls.entries()]) {
          if (pending.child === child) {
            this.pendingCalls.delete(callId)
            pending.reject(err)
          }
        }
        if (!settled) {
          settled = true
          reject(err)
          return
        }
        if (!expected) {
          this.notifyWindowsBackendDisconnected()
          void this.recoverAfterCrash()
        }
      })

      this.postToSpecificBackend(child, {
        type: 'init',
        config: this.buildInitConfig(),
      })
    })
  }

  private notifyWindowsBackendDisconnected(): void {
    for (const [windowId, entry] of [...this.attachedWindows.entries()]) {
      if (entry.window.isDestroyed() || entry.window.webContents.isDestroyed()) {
        this.attachedWindows.delete(windowId)
        continue
      }
      entry.window.webContents.send('backend-port:disconnected')
    }
  }

  private async recoverAfterCrash(): Promise<void> {
    if (this.stopping) return
    try {
      const liveEntries: Array<{ window: BrowserWindow; isMain: boolean }> = []
      for (const [windowId, entry] of [...this.attachedWindows.entries()]) {
        if (entry.window.isDestroyed() || entry.window.webContents.isDestroyed()) {
          this.attachedWindows.delete(windowId)
          continue
        }
        liveEntries.push(entry)
      }
      const starting = this.start()
      await Promise.all([
        starting,
        ...liveEntries.map((entry) => this.connectWindowPort(entry.window, entry.isMain)),
      ])
    } catch (error) {
      console.error('Backend Host crash recovery failed:', error)
      this.notifyWindowsBackendDisconnected()
    }
  }

  private postToSpecificBackend(
    targetChild: UtilityProcess,
    message: MainToBackendControlMessage,
    transfer?: Electron.MessagePortMain[],
  ): boolean {
    if (this.child !== targetChild) return false
    try {
      if (transfer && transfer.length > 0) {
        targetChild.postMessage(message, transfer)
      } else {
        targetChild.postMessage(message)
      }
      return true
    } catch {
      return false
    }
  }

  private postToBackend(message: MainToBackendControlMessage, transfer?: Electron.MessagePortMain[]): void {
    if (!this.child) throw new Error('Backend Host is not running.')
    if (!this.postToSpecificBackend(this.child, message, transfer)) {
      throw new Error('Backend Host is not running.')
    }
  }

  async connectWindowPort(window: BrowserWindow, isMain: boolean): Promise<void> {
    if (this.stopping || window.isDestroyed() || window.webContents.isDestroyed()) return
    const windowId = window.id
    const existing = this.connectingWindows.get(windowId)
    if (existing) return existing

    const work = (async () => {
      await this.start()
      if (this.stopping || window.isDestroyed() || window.webContents.isDestroyed() || !this.child) return

      if (!this.attachedWindows.has(windowId)) {
        window.once('closed', () => {
          this.detachWindow(windowId)
        })
      }
      this.attachedWindows.set(windowId, { window, isMain })

      const { port1, port2 } = new MessageChannelMain()
      this.postToBackend({ type: 'attach-window', windowId, isMain }, [port2])
      window.webContents.postMessage(
        'backend-port:connect',
        { windowId, isMain, overrides: [...this.overriddenChannels] },
        [port1],
      )
    })().finally(() => {
      if (this.connectingWindows.get(windowId) === work) {
        this.connectingWindows.delete(windowId)
      }
    })
    this.connectingWindows.set(windowId, work)
    return work
  }

  detachWindow(windowId: number): void {
    this.attachedWindows.delete(windowId)
    if (!this.child || this.stopping) return
    try {
      this.postToBackend({ type: 'detach-window', windowId })
    } catch {
      // Ignore if backend already stopped.
    }
  }

  private resolveRequiredDialogWindow(windowId?: number): BrowserWindow | undefined {
    if (windowId !== undefined) {
      const entry = this.attachedWindows.get(windowId)
      if (!entry || entry.window.isDestroyed() || entry.window.webContents.isDestroyed()) {
        throw new Error('The target window closed before completing this action.')
      }
      return entry.window
    }
    for (const entry of this.attachedWindows.values()) {
      if (entry.isMain && !entry.window.isDestroyed() && !entry.window.webContents.isDestroyed()) {
        return entry.window
      }
    }
    return undefined
  }

  private async executePlatformCall(
    msg: Extract<BackendToMainControlMessage, { type: 'platform-call' }>,
  ): Promise<unknown> {
    switch (msg.method) {
      case 'protectorAvailable': {
        return safeStorage.isEncryptionAvailable()
          && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
      }
      case 'protectorEncrypt': {
        const [plain] = msg.args as [string]
        return safeStorage.encryptString(plain).toString('base64')
      }
      case 'protectorDecrypt': {
        const [encoded] = msg.args as [string]
        return safeStorage.decryptString(Buffer.from(encoded, 'base64'))
      }
      case 'showOpenDialog': {
        const [options] = msg.args as [OpenDialogOptions]
        const win = this.resolveRequiredDialogWindow(msg.windowId)
        return win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options)
      }
      case 'showSaveDialog': {
        const [options] = msg.args as [SaveDialogOptions]
        const win = this.resolveRequiredDialogWindow(msg.windowId)
        return win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options)
      }
      case 'showMessageBox': {
        const [options] = msg.args as [MessageBoxOptions]
        const win = this.resolveRequiredDialogWindow(msg.windowId)
        return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
      }
      case 'openExternal': {
        const [url] = msg.args as [string]
        await shell.openExternal(url)
        return undefined
      }
      case 'openPath': {
        const [targetPath] = msg.args as [string]
        return shell.openPath(targetPath)
      }
      case 'writeClipboardText': {
        const [text] = msg.args as [string]
        clipboard.writeText(text)
        return undefined
      }
      case 'popupLinkContextMenu': {
        const [href] = msg.args as [string]
        const win = this.resolveRequiredDialogWindow(msg.windowId)
        if (!win || win.isDestroyed()) {
          throw new Error('The link window closed.')
        }
        return new Promise<{ copied: boolean }>((resolve, reject) => {
          let copied = false
          Menu.buildFromTemplate([{
            label: 'Copy link address',
            click: () => {
              try {
                if (win.isDestroyed()) throw new Error('The link window closed.')
                clipboard.writeText(href)
                copied = true
              } catch (error) {
                reject(error)
              }
            },
          }]).popup({ window: win, callback: () => resolve({ copied }) })
        })
      }
    }
  }

  private async callBackend<T>(
    method: Extract<MainToBackendControlMessage, { type: 'main-call' }>['method'],
    args: readonly unknown[] = [],
  ): Promise<T> {
    if (!this.stopping) await this.start()
    const targetChild = this.child
    if (!targetChild) throw new Error('Backend Host is not running.')
    const id = this.nextCallId++
    return new Promise<T>((resolve, reject) => {
      this.pendingCalls.set(id, {
        child: targetChild,
        resolve: (value) => resolve(value as T),
        reject,
      })
      if (!this.postToSpecificBackend(targetChild, { type: 'main-call', id, method, args })) {
        this.pendingCalls.delete(id)
        reject(new Error('Backend Host is not running.'))
      }
    })
  }

  getWorkspaceState = (): Promise<WorkspaceState> => this.callBackend<WorkspaceState>('getWorkspaceState')

  prepareWorkspace = (root: string): Promise<void> => this.callBackend<void>('prepareWorkspace', [root])

  authorizeSession = (root: string, target: AgentHostTarget): Promise<void> =>
    this.callBackend<void>('authorizeSession', [root, target])

  async getUserProfile(): Promise<LocalUserProfile | undefined> {
    const now = Date.now()
    if (this.cachedUserProfile && this.cachedUserProfile.expiresAt > now) {
      return this.cachedUserProfile.value
    }
    try {
      const value = await this.callBackend<LocalUserProfile | undefined>('getUserProfile')
      this.cachedUserProfile = { expiresAt: Date.now() + 60_000, value }
      return value
    } catch {
      return undefined
    }
  }

  acquireInstallLock = (drainTimeoutMs?: number): Promise<void> =>
    this.callBackend<void>('acquireInstallLock', [drainTimeoutMs])

  unlockInstallLock = (): Promise<void> => this.callBackend<void>('unlockInstallLock')

  requireRestart = (): Promise<void> => this.callBackend<void>('requireRestart')

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.stopping = true
    this.restoreIpcHooks?.()
    this.restoreIpcHooks = undefined
    this.closing = (async () => {
      const wasStarting = Boolean(this.starting)
      const child = this.child
      if (!child) {
        await this.starting?.catch(() => undefined)
        return
      }
      this.expectedExitChildren.add(child)
      let exited = false
      const exitPromise = new Promise<void>((resolve) => {
        child.once('exit', () => {
          exited = true
          resolve()
        })
      })

      if (wasStarting) {
        if (this.child === child) {
          this.child = undefined
          this.backendPid = undefined
        }
        try { child.kill() } catch { /* Already exited */ }
        await this.starting?.catch(() => undefined)
        if (!exited) {
          let exitTimer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([
            exitPromise,
            new Promise<void>((resolve) => {
              exitTimer = setTimeout(resolve, BACKEND_EXIT_TIMEOUT_MS)
              exitTimer.unref?.()
            }),
          ])
          if (exitTimer !== undefined) clearTimeout(exitTimer)
        }
        return
      }

      let shutdownFailure: unknown
      let shutdownTimedOut = false
      let shutdownTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          this.callBackend<void>('shutdown'),
          new Promise<never>((_resolve, reject) => {
            shutdownTimer = setTimeout(() => {
              shutdownTimedOut = true
              reject(new Error('Task Continuum Backend Host shutdown timed out.'))
            }, BACKEND_SHUTDOWN_RPC_TIMEOUT_MS)
            shutdownTimer.unref?.()
          }),
        ])
      } catch (error) {
        // If child already exited cleanly immediately after replying, ignore synthetic stop rejection; keep real persistence errors or timeouts.
        if (shutdownTimedOut || !exited) {
          shutdownFailure = error
        }
      } finally {
        if (shutdownTimer !== undefined) clearTimeout(shutdownTimer)
        if (this.child === child) {
          this.child = undefined
          this.backendPid = undefined
        }
        if (!exited) {
          try { child.kill() } catch { /* Already exited */ }
          let exitTimer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([
            exitPromise,
            new Promise<void>((resolve) => {
              exitTimer = setTimeout(resolve, BACKEND_EXIT_TIMEOUT_MS)
              exitTimer.unref?.()
            }),
          ])
          if (exitTimer !== undefined) clearTimeout(exitTimer)
        }
      }
      if (shutdownFailure) {
        throw shutdownFailure
      }
    })()
    return this.closing
  }
}
