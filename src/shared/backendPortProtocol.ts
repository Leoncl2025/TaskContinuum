export interface SerializedBackendError {
  readonly name?: string
  readonly message: string
  readonly code?: string
}

export type RendererToBackendPortMessage = {
  readonly type: 'invoke'
  readonly id: number
  readonly channel: string
  readonly args: readonly unknown[]
}

export type BackendToRendererPortMessage =
  | {
      readonly type: 'result'
      readonly id: number
      readonly ok: true
      readonly value: unknown
    }
  | {
      readonly type: 'result'
      readonly id: number
      readonly ok: false
      readonly error: SerializedBackendError
    }
  | {
      readonly type: 'event'
      readonly channel: string
      readonly args: readonly unknown[]
    }

export interface BackendInitConfig {
  readonly paths: {
    readonly userData: string
    readonly appData: string
    readonly downloads: string
  }
  readonly appPath: string
  readonly version: string
  readonly isPackaged: boolean
  readonly protectorAvailable: boolean
}

export type MainToBackendControlMessage =
  | {
      readonly type: 'init'
      readonly config: BackendInitConfig
    }
  | {
      readonly type: 'attach-window'
      readonly windowId: number
      readonly isMain: boolean
    }
  | {
      readonly type: 'detach-window'
      readonly windowId: number
    }
  | {
      readonly type: 'wake'
    }
  | {
      readonly type: 'main-call'
      readonly id: number
      readonly method:
        | 'getWorkspaceState'
        | 'prepareWorkspace'
        | 'authorizeSession'
        | 'getUserProfile'
        | 'acquireInstallLock'
        | 'unlockInstallLock'
        | 'requireRestart'
        | 'shutdown'
      readonly args: readonly unknown[]
    }
  | {
      readonly type: 'platform-reply'
      readonly id: number
      readonly ok: true
      readonly value: unknown
    }
  | {
      readonly type: 'platform-reply'
      readonly id: number
      readonly ok: false
      readonly error: SerializedBackendError
    }

export type BackendToMainControlMessage =
  | {
      readonly type: 'ready'
      readonly pid: number
    }
  | {
      readonly type: 'main-reply'
      readonly id: number
      readonly ok: true
      readonly value: unknown
    }
  | {
      readonly type: 'main-reply'
      readonly id: number
      readonly ok: false
      readonly error: SerializedBackendError
    }
  | {
      readonly type: 'platform-call'
      readonly id: number
      readonly method:
        | 'showOpenDialog'
        | 'showSaveDialog'
        | 'showMessageBox'
        | 'openExternal'
        | 'openPath'
        | 'writeClipboardText'
        | 'popupLinkContextMenu'
        | 'protectorAvailable'
        | 'protectorEncrypt'
        | 'protectorDecrypt'
      readonly windowId?: number
      readonly args: readonly unknown[]
    }
  | {
      readonly type: 'workspace-root-changed'
      readonly root?: string
    }

export const BACKEND_PORT_CHANNELS_PREFIXES = [
  'workspace:',
  'agent-host:',
  'group-sessions:',
  'remote-vscode:',
  'desktop:chat-link-',
] as const

export function isBackendHostedChannel(channel: string): boolean {
  return BACKEND_PORT_CHANNELS_PREFIXES.some((prefix) => channel.startsWith(prefix))
}

export function serializeBackendError(error: unknown): SerializedBackendError {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return {
      name: error.name,
      message: error.message,
      ...(typeof code === 'string' ? { code } : {}),
    }
  }
  return {
    message: typeof error === 'string' ? error : 'Backend operation failed.',
  }
}

export function deserializeBackendError(serialized: SerializedBackendError): Error {
  const err = new Error(serialized.message) as Error & { code?: string }
  if (serialized.name) err.name = serialized.name
  if (serialized.code) err.code = serialized.code
  return err
}
