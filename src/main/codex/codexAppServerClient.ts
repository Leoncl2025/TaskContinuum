import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { connect as connectNetSocket } from 'node:net'
import WebSocket from 'ws'
import type { CodexLaunchTarget } from './codexDiscovery'

export type CodexRequestId = number | string

export interface CodexRpcErrorShape {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export class CodexAppServerError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(error: CodexRpcErrorShape) {
    super(error.message || `Codex app-server error (${error.code})`)
    this.name = 'CodexAppServerError'
    this.code = error.code
    this.data = error.data
  }
}

export interface CodexNotificationMessage {
  readonly method: string
  readonly params: Record<string, unknown>
}

export interface CodexServerRequestMessage {
  readonly id: CodexRequestId
  readonly method: string
  readonly params: Record<string, unknown>
}

export type CodexNotificationHandler = (notification: CodexNotificationMessage) => void
export type CodexServerRequestHandler = (request: CodexServerRequestMessage) => Promise<unknown>

const MAX_MESSAGE_BYTES = 32 * 1024 * 1024
const MAX_STDERR_BYTES = 16 * 1024
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

export class CodexRequestExternallyResolvedError extends Error {
  constructor() {
    super('Codex server request was already resolved externally.')
    this.name = 'CodexRequestExternallyResolvedError'
  }
}

function quoteWindowsCmdArg(arg: string): string {
  if (!arg.length) return '""'
  if (!/[\s"&|<>^()]/.test(arg)) return arg
  return `"${arg.replace(/"/g, '""')}"`
}

interface RawFrameConnection {
  send(payload: string): void
  onMessage(listener: (payload: string) => void): void
  onClose(listener: (error?: Error) => void): void
  close(): Promise<void>
}

function createStdioFrameConnection(
  executablePath: string,
  args: readonly string[],
  codexHome: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<RawFrameConnection> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Codex app-server launch cancelled.'))
      return
    }
    const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executablePath)
    let child: ChildProcessWithoutNullStreams
    try {
      const cmdInner = `"${executablePath.replace(/"/g, '""')}"${args.length ? ` ${args.map(quoteWindowsCmdArg).join(' ')}` : ''}`
      child = isCmdShim
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmdInner}"`], {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: true,
            env: { ...env, CODEX_HOME: codexHome },
          })
        : spawn(executablePath, [...args], {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            env: { ...env, CODEX_HOME: codexHome },
          })
    } catch (error) {
      reject(error instanceof Error ? error : new Error('Could not spawn codex app-server.'))
      return
    }

    let settled = false
    let closed = false
    let stderrTail = ''
    let stdoutBuffer = ''
    const messageListeners = new Set<(payload: string) => void>()
    const closeListeners = new Set<(error?: Error) => void>()

    const notifyClose = (error?: Error) => {
      if (closed) return
      closed = true
      signal?.removeEventListener('abort', onAbort)
      for (const listener of closeListeners) listener(error)
    }

    const onAbort = () => {
      try { child.kill('SIGKILL') } catch { /* exited */ }
      const abortErr = signal?.reason instanceof Error ? signal.reason : new Error('Codex app-server launch cancelled.')
      if (!settled) {
        settled = true
        reject(abortErr)
      } else {
        notifyClose(abortErr)
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdin.on('error', (err) => {
      const wrapped = new Error(`Codex app-server stdin stream closed: ${err.message}`)
      if (!settled) {
        settled = true
        signal?.removeEventListener('abort', onAbort)
        reject(wrapped)
        return
      }
      notifyClose(wrapped)
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-MAX_STDERR_BYTES)
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (closed) return
      stdoutBuffer += chunk
      if (Buffer.byteLength(stdoutBuffer, 'utf8') > MAX_MESSAGE_BYTES) {
        child.kill('SIGKILL')
        notifyClose(new Error('Codex app-server exceeded the maximum frame size.'))
        return
      }
      let newlineIndex = stdoutBuffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const line = stdoutBuffer.slice(0, newlineIndex).trim()
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
        if (line.length > 0) {
          for (const listener of messageListeners) listener(line)
        }
        newlineIndex = stdoutBuffer.indexOf('\n')
      }
    })

    child.once('error', (err) => {
      const wrapped = new Error(`Codex app-server process failed: ${err.message}`)
      if (!settled) {
        settled = true
        reject(wrapped)
        return
      }
      notifyClose(wrapped)
    })

    child.once('exit', (code, signal) => {
      const detail = stderrTail.trim() ? ` (${stderrTail.trim().split(/\r?\n/).at(-1)})` : ''
      const reason = code === 0 || signal === 'SIGTERM'
        ? undefined
        : new Error(`Codex app-server exited (${code !== null ? `code ${code}` : `signal ${signal}`})${detail}`)
      if (!settled) {
        settled = true
        reject(reason ?? new Error('Codex app-server exited before initialization.'))
        return
      }
      notifyClose(reason)
    })

    child.once('spawn', () => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolve({
        send(payload) {
          if (closed || child.stdin.destroyed || !child.stdin.writable) {
            throw new Error('Codex app-server stdin is closed.')
          }
          child.stdin.write(`${payload}\n`, (err) => {
            if (err) notifyClose(new Error(`Codex app-server write failed: ${err.message}`))
          })
        },
        onMessage(listener) {
          messageListeners.add(listener)
        },
        onClose(listener) {
          closeListeners.add(listener)
        },
        async close() {
          if (closed) return
          closed = true
          try {
            child.stdin.end()
          } catch {
            // Ignore broken pipe during shutdown.
          }
          await new Promise<void>((done) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              done()
              return
            }
            const killTimer = setTimeout(() => {
              try { child.kill('SIGKILL') } catch { /* exited */ }
              done()
            }, 1500)
            killTimer.unref()
            child.once('exit', () => {
              clearTimeout(killTimer)
              done()
            })
            try { child.kill('SIGTERM') } catch { done() }
          })
        },
      })
    })
  })
}

function createSocketFrameConnection(socketPath: string, signal?: AbortSignal): Promise<RawFrameConnection> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const ws = new WebSocket('ws://localhost/', {
      createConnection: () => connectNetSocket(socketPath),
      maxPayload: MAX_MESSAGE_BYTES,
      handshakeTimeout: 8_000,
      followRedirects: false,
      perMessageDeflate: false,
    })

    let opened = false
    let closed = false
    const messageListeners = new Set<(payload: string) => void>()
    const closeListeners = new Set<(error?: Error) => void>()

    const notifyClose = (error?: Error) => {
      if (closed) return
      closed = true
      for (const listener of closeListeners) listener(error)
    }

    const onAbort = () => {
      ws.terminate()
      if (!opened) reject(new Error('Codex daemon socket connection cancelled.'))
      else notifyClose(new Error('Codex daemon socket connection cancelled.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    ws.on('message', (data, binary) => {
      if (closed || binary) return
      const text = (Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)).toString('utf8')
      for (const listener of messageListeners) listener(text)
    })

    ws.once('error', (err) => {
      signal?.removeEventListener('abort', onAbort)
      if (!opened) reject(new Error(`Codex daemon socket connection failed: ${err.message}`))
      else notifyClose(err)
    })

    ws.once('close', () => {
      signal?.removeEventListener('abort', onAbort)
      if (!opened) reject(new Error('Codex daemon socket closed before handshake.'))
      else notifyClose()
    })

    ws.once('open', () => {
      opened = true
      signal?.removeEventListener('abort', onAbort)
      resolve({
        send(payload) {
          if (closed || ws.readyState !== WebSocket.OPEN) throw new Error('Codex daemon WebSocket is closed.')
          ws.send(payload)
        },
        onMessage(listener) {
          messageListeners.add(listener)
        },
        onClose(listener) {
          closeListeners.add(listener)
        },
        async close() {
          if (closed) return
          closed = true
          await new Promise<void>((done) => {
            if (ws.readyState === WebSocket.CLOSED) {
              done()
              return
            }
            const timer = setTimeout(() => {
              ws.terminate()
              done()
            }, 1000)
            timer.unref()
            ws.once('close', () => {
              clearTimeout(timer)
              done()
            })
            ws.close()
          })
        },
      })
    })
  })
}

export class CodexAppServerClient {
  private nextRequestId = 1
  private closed = false
  private closeError?: Error
  private readonly pending = new Map<CodexRequestId, {
    resolve(value: unknown): void
    reject(error: Error): void
    timer: ReturnType<typeof setTimeout>
  }>()
  private readonly notificationListeners = new Set<CodexNotificationHandler>()
  private readonly closeListeners = new Set<(error?: Error) => void>()
  private serverRequestHandler?: CodexServerRequestHandler

  private constructor(
    private readonly frames: RawFrameConnection,
    readonly target: CodexLaunchTarget,
  ) {
    frames.onMessage((payload) => this.handleIncoming(payload))
    frames.onClose((error) => this.handleClose(error))
  }

  static async connect(
    target: CodexLaunchTarget,
    options: {
      clientVersion?: string
      env?: NodeJS.ProcessEnv
      signal?: AbortSignal
    } = {},
  ): Promise<CodexAppServerClient> {
    const frames = target.kind === 'socket' && target.socketPath
      ? await createSocketFrameConnection(target.socketPath, options.signal)
      : target.executablePath
        ? await createStdioFrameConnection(
            target.executablePath,
            target.args ?? ['app-server', '--listen', 'stdio://'],
            target.codexHome,
            options.env ?? process.env,
            options.signal,
          )
        : (() => { throw new Error('Invalid Codex launch target.') })()

    const client = new CodexAppServerClient(frames, target)
    try {
      await client.request('initialize', {
        clientInfo: {
          name: 'taskcontinuum_desktop',
          title: 'Task Continuum',
          version: options.clientVersion ?? '1.0.0',
        },
        capabilities: {
          experimentalApi: true,
        },
      }, 15_000, options.signal)
      client.notify('initialized', {})
      return client
    } catch (error) {
      await client.close()
      throw error
    }
  }

  get isClosed(): boolean {
    return this.closed
  }

  onNotification(listener: CodexNotificationHandler): () => void {
    this.notificationListeners.add(listener)
    return () => { this.notificationListeners.delete(listener) }
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  setServerRequestHandler(handler: CodexServerRequestHandler | undefined): void {
    this.serverRequestHandler = handler
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) throw this.closeError ?? new Error('Codex app-server client is closed.')
    this.frames.send(JSON.stringify(params !== undefined ? { method, params } : { method }))
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.closed) return Promise.reject(this.closeError ?? new Error('Codex app-server client is closed.'))
    if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Request cancelled.'))

    const id = this.nextRequestId++
    return new Promise<T>((resolve, reject) => {
      const cleanupAbort = () => signal?.removeEventListener('abort', onAbort)
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        cleanupAbort()
        reject(new Error(`Codex app-server request '${method}' timed out after ${timeoutMs}ms.`))
      }, timeoutMs)
      timer.unref()

      const onAbort = () => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        reject(signal?.reason instanceof Error ? signal.reason : new Error(`Codex app-server request '${method}' was cancelled.`))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(id, {
        resolve: (value) => { cleanupAbort(); resolve(value as T) },
        reject: (error) => { cleanupAbort(); reject(error) },
        timer,
      })

      try {
        this.frames.send(JSON.stringify(params !== undefined ? { id, method, params } : { id, method }))
      } catch (error) {
        if (this.pending.delete(id)) {
          clearTimeout(timer)
          cleanupAbort()
        }
        reject(error instanceof Error ? error : new Error('Failed to send Codex app-server request.'))
      }
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.handleClose(new Error('Codex app-server client closed.'))
    await this.frames.close()
  }

  private handleClose(error?: Error): void {
    if (this.closed) return
    this.closed = true
    this.closeError = error
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id)
      clearTimeout(waiter.timer)
      waiter.reject(error ?? new Error('Codex app-server connection closed.'))
    }
    for (const listener of this.closeListeners) listener(error)
  }

  private handleIncoming(payload: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const msg = parsed as Record<string, unknown>

    const hasId = typeof msg.id === 'number' || typeof msg.id === 'string'
    const hasMethod = typeof msg.method === 'string'

    if (hasId && !hasMethod) {
      const waiter = this.pending.get(msg.id as CodexRequestId)
      if (!waiter) return
      this.pending.delete(msg.id as CodexRequestId)
      clearTimeout(waiter.timer)
      if (msg.error && typeof msg.error === 'object' && !Array.isArray(msg.error)) {
        const rawErr = msg.error as Record<string, unknown>
        waiter.reject(new CodexAppServerError({
          code: typeof rawErr.code === 'number' ? rawErr.code : -32000,
          message: typeof rawErr.message === 'string' ? rawErr.message : 'Codex app-server request failed.',
          data: rawErr.data,
        }))
      } else {
        waiter.resolve(msg.result)
      }
      return
    }

    if (hasId && hasMethod) {
      const id = msg.id as CodexRequestId
      const method = msg.method as string
      const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? msg.params as Record<string, unknown>
        : {}
      const handler = this.serverRequestHandler
      if (!handler) {
        this.replyError(id, -32601, `Unsupported server request: ${method}`)
        return
      }
      void handler({ id, method, params }).then(
        (result) => {
          if (!this.closed) this.frames.send(JSON.stringify({ id, result: result ?? {} }))
        },
        (err: unknown) => {
          if (err instanceof CodexRequestExternallyResolvedError) return
          const message = err instanceof Error ? err.message : 'Server request handler failed.'
          this.replyError(id, -32000, message)
        },
      )
      return
    }

    if (hasMethod) {
      const method = msg.method as string
      const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? msg.params as Record<string, unknown>
        : {}
      for (const listener of this.notificationListeners) {
        try { listener({ method, params }) } catch { /* isolate listener errors */ }
      }
    }
  }

  private replyError(id: CodexRequestId, code: number, message: string): void {
    if (this.closed) return
    try {
      this.frames.send(JSON.stringify({ id, error: { code, message } }))
    } catch {
      // Connection closed concurrently.
    }
  }
}
