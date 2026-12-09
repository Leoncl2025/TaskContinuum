import * as electron from 'electron'
import type {
  BrowserWindow,
  IpcMainInvokeEvent,
  MessageBoxOptions,
  MessageBoxReturnValue,
  OpenDialogOptions,
  OpenDialogReturnValue,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from 'electron'

export interface BackendWindowHandle {
  readonly id?: number
  isDestroyed(): boolean
  readonly webContents: {
    isDestroyed(): boolean
    send(channel: string, ...args: unknown[]): void
  }
}

export interface BackendInvokeEvent {
  readonly sender?: unknown
  readonly senderFrame?: unknown
  readonly windowId?: number
}

export interface BackendIpcRouter {
  handle<Event = BackendInvokeEvent>(channel: string, listener: (event: Event, ...args: unknown[]) => unknown): void
}

export interface BackendSecretProtector {
  available(): boolean | Promise<boolean>
  encrypt(value: string): Buffer | Promise<Buffer>
  decrypt(value: Buffer): string | Promise<string>
}

export interface BackendPlatformRuntime {
  readonly ipc: BackendIpcRouter
  getPath(name: 'userData' | 'appData' | 'downloads'): string
  getAppPath(): string
  getVersion(): string
  isPackaged(): boolean
  readonly protector: BackendSecretProtector
  showOpenDialog(window: BackendWindowHandle, options: OpenDialogOptions): Promise<OpenDialogReturnValue>
  showSaveDialog(window: BackendWindowHandle, options: SaveDialogOptions): Promise<SaveDialogReturnValue>
  showMessageBox(window: BackendWindowHandle, options: MessageBoxOptions): Promise<MessageBoxReturnValue>
  openExternal(url: string): Promise<void>
  openPath(path: string): Promise<string>
  writeClipboardText(text: string): Promise<void> | void
  popupLinkContextMenu(window: BackendWindowHandle, href: string): Promise<{ copied: boolean }>
}

export function defaultElectronBackendRuntime(): BackendPlatformRuntime {
  return {
    ipc: {
      handle: <Event = BackendInvokeEvent>(channel: string, listener: (event: Event, ...args: unknown[]) => unknown) => {
        electron.ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => listener(event as unknown as Event, ...args))
      },
    },
    getPath: (name) => electron.app.getPath(name),
    getAppPath: () => electron.app.getAppPath(),
    getVersion: () => electron.app.getVersion(),
    isPackaged: () => Boolean(electron.app.isPackaged),
    protector: {
      available: () => electron.safeStorage.isEncryptionAvailable()
        && (process.platform !== 'linux' || electron.safeStorage.getSelectedStorageBackend() !== 'basic_text'),
      encrypt: (value) => electron.safeStorage.encryptString(value),
      decrypt: (value) => electron.safeStorage.decryptString(value),
    },
    showOpenDialog: (window, options) => electron.dialog.showOpenDialog(window as BrowserWindow, options),
    showSaveDialog: (window, options) => electron.dialog.showSaveDialog(window as BrowserWindow, options),
    showMessageBox: (window, options) => electron.dialog.showMessageBox(window as BrowserWindow, options),
    openExternal: (url) => electron.shell.openExternal(url),
    openPath: (path) => electron.shell.openPath(path),
    writeClipboardText: (text) => { electron.clipboard.writeText(text) },
    popupLinkContextMenu: (window, href) => new Promise<{ copied: boolean }>((resolve, reject) => {
      let copied = false
      electron.Menu.buildFromTemplate([{
        label: 'Copy link address',
        click: () => {
          try {
            if (window.isDestroyed()) throw new Error('The link window closed.')
            electron.clipboard.writeText(href)
            copied = true
          } catch (error) {
            reject(error)
          }
        },
      }]).popup({ window: window as BrowserWindow, callback: () => resolve({ copied }) })
    }),
  }
}
