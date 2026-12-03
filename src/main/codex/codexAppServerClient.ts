import { execFile, spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { connect as connectNetSocket } from 'node:net'
import { join, resolve } from 'node:path'
import { promisify, stripVTControlCharacters } from 'node:util'
import WebSocket from 'ws'
import {
  defaultCodexSharedEndpointPath,
  defaultCodexSharedTokenPath,
  isValidCodexWebSocketUrl,
  type CodexLaunchTarget,
  type CodexSharedEndpointDescriptor,
} from './codexDiscovery'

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

export interface CodexActiveSharedEndpoint {
  readonly wsUrl: string
  readonly authMode: 'capability-token' | 'none'
  readonly tokenFile?: string
  readonly pid?: number
  readonly managed: boolean
  readonly powershellAttach?: string
  readonly posixAttach?: string
}

const execFileAsync = promisify(execFile)
const WS_BANNER_URL_RE = /(ws:\/\/(?:127\.0\.0\.1|\[::1\]|localhost):\d+)\s*\r?\n/i
const MANAGED_WS_BANNER_TIMEOUT_MS = 3_500

async function terminateProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    const exitPromise = new Promise<void>((done) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        done()
        return
      }
      const timer = setTimeout(done, 1500)
      timer.unref()
      child.once('exit', () => {
        clearTimeout(timer)
        done()
      })
    })
    await execFileAsync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 3_000,
    }).catch(() => {
      try { child.kill('SIGKILL') } catch { /* exited */ }
    })
    await exitPromise
    return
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
}

function escapeSingleQuotedLiteral(value: string): string {
  return value.replace(/'/g, "''")
}

function escapePosixSingleQuotedLiteral(value: string): string {
  return value.replace(/'/g, `'\\''`)
}

async function assertNotSymbolicLink(filePath: string): Promise<void> {
  const existing = await lstat(filePath).catch(() => undefined)
  if (existing?.isSymbolicLink()) {
    throw new Error(`Refusing to write through symbolic link: ${filePath}`)
  }
}

async function writeRestrictedFileAtomic(filePath: string, content: string, mode: number = 0o600): Promise<void> {
  await assertNotSymbolicLink(filePath)
  const tmpPath = `${filePath}.tmp-${randomUUID()}`
  await writeFile(tmpPath, content, { encoding: 'utf8', mode })
  try {
    await rename(tmpPath, filePath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

async function readSecretTokenFromFile(tokenFilePath: string): Promise<string> {
  const info = await lstat(tokenFilePath)
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 8 * 1024) {
    throw new Error(`Invalid Codex WebSocket token file: ${tokenFilePath}`)
  }
  const token = (await readFile(tokenFilePath, 'utf8')).trim()
  if (!token || /[\r\n]/.test(token)) {
    throw new Error(`Codex WebSocket token file is invalid or empty: ${tokenFilePath}`)
  }
  return token
}

function spawnCodexProcess(
  executablePath: string,
  args: readonly string[],
  codexHome: string,
  env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executablePath)
  const cmdInner = `"${executablePath.replace(/"/g, '""')}"${args.length ? ` ${args.map(quoteWindowsCmdArg).join(' ')}` : ''}`
  return isCmdShim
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
}

async function writeCliAttachHelpers(
  codexHome: string,
  descriptor: CodexSharedEndpointDescriptor,
): Promise<void> {
  const descriptorPath = defaultCodexSharedEndpointPath(codexHome)
  await writeRestrictedFileAtomic(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, 0o600)

  if (process.platform === 'win32') {
    const ps1Path = join(codexHome, 'tc-codex.ps1')
    const cmdPath = join(codexHome, 'tc-codex.cmd')
    const escapedDesc = escapeSingleQuotedLiteral(descriptorPath)
    const ps1Body = [
      '$ErrorActionPreference = "Stop"',
      `$descPath = '${escapedDesc}'`,
      'if (-not (Test-Path -LiteralPath $descPath)) {',
      '  throw "Task Continuum shared Codex app-server is not running ($descPath not found)."',
      '}',
      '$desc = Get-Content -Raw -LiteralPath $descPath | ConvertFrom-Json',
      '$bin = if ($desc.executablePath) { $desc.executablePath } else { "codex" }',
      'if ($desc.authMode -eq "capability-token" -and $desc.tokenFile) {',
      '  $env:TASKCONTINUUM_CODEX_WS_TOKEN = (Get-Content -Raw -LiteralPath $desc.tokenFile).Trim()',
      '  & $bin --remote $desc.wsUrl --remote-auth-token-env TASKCONTINUUM_CODEX_WS_TOKEN @args',
      '} else {',
      '  & $bin --remote $desc.wsUrl @args',
      '}',
      'exit $LASTEXITCODE',
      '',
    ].join('\r\n')
    const cmdBody = '@echo off\r\npowershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0tc-codex.ps1" %*\r\n'
    await Promise.all([
      writeRestrictedFileAtomic(ps1Path, ps1Body, 0o600).catch(() => undefined),
      writeRestrictedFileAtomic(cmdPath, cmdBody, 0o600).catch(() => undefined),
    ])
  } else {
    const shPath = join(codexHome, 'tc-codex')
    const escapedHome = escapePosixSingleQuotedLiteral(codexHome)
    const escapedBin = escapePosixSingleQuotedLiteral(descriptor.executablePath || 'codex')
    const shBody = [
      '#!/usr/bin/env sh',
      'set -eu',
      `CODEX_HOME_DIR='${escapedHome}'`,
      'DESC_FILE="$CODEX_HOME_DIR/taskcontinuum-app-server.json"',
      'if [ ! -f "$DESC_FILE" ]; then',
      '  echo "Task Continuum shared Codex app-server is not running ($DESC_FILE not found)." >&2',
      '  exit 1',
      'fi',
      'WS_URL=$(sed -n \'s/.*"wsUrl":[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$DESC_FILE" | head -n 1)',
      'TOKEN_FILE="$CODEX_HOME_DIR/taskcontinuum-app-server.token"',
      'if grep -q \'"authMode":[[:space:]]*"capability-token"\' "$DESC_FILE" && [ -f "$TOKEN_FILE" ]; then',
      '  TASKCONTINUUM_CODEX_WS_TOKEN=$(tr -d \'\\r\\n\' < "$TOKEN_FILE")',
      '  export TASKCONTINUUM_CODEX_WS_TOKEN',
      `  exec '${escapedBin}' --remote "$WS_URL" --remote-auth-token-env TASKCONTINUUM_CODEX_WS_TOKEN "$@"`,
      'else',
      `  exec '${escapedBin}' --remote "$WS_URL" "$@"`,
      'fi',
      '',
    ].join('\n')
    await writeRestrictedFileAtomic(shPath, shBody, 0o700).catch(() => undefined)
  }
}

async function removeSharedDescriptorIfOwned(codexHome: string, expectedWsUrl: string, expectedPid?: number): Promise<void> {
  const descriptorPath = defaultCodexSharedEndpointPath(codexHome)
  try {
    const info = await lstat(descriptorPath)
    if (!info.isFile() || info.isSymbolicLink()) return
    const parsed = JSON.parse(await readFile(descriptorPath, 'utf8')) as Partial<CodexSharedEndpointDescriptor>
    if (parsed.wsUrl !== expectedWsUrl) return
    if (expectedPid !== undefined && parsed.pid !== undefined && parsed.pid !== expectedPid) return
    await rm(descriptorPath, { force: true })
  } catch {
    // Already removed or unreadable.
  }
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
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawnCodexProcess(executablePath, args, codexHome, env)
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

function createTcpWebSocketFrameConnection(
  wsUrl: string,
  bearerToken?: string,
  signal?: AbortSignal,
): Promise<RawFrameConnection> {
  return new Promise((resolveConnection, rejectConnection) => {
    signal?.throwIfAborted()
    if (!isValidCodexWebSocketUrl(wsUrl)) {
      rejectConnection(new Error(`Unsafe or invalid Codex WebSocket URL: ${wsUrl}`))
      return
    }
    const headers: Record<string, string> = {}
    if (bearerToken) {
      headers.Authorization = `Bearer ${bearerToken}`
    }
    const ws = new WebSocket(wsUrl, {
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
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
      if (!opened) rejectConnection(new Error('Codex WebSocket connection cancelled.'))
      else notifyClose(new Error('Codex WebSocket connection cancelled.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    ws.on('message', (data, binary) => {
      if (closed || binary) return
      const text = (Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)).toString('utf8')
      for (const listener of messageListeners) listener(text)
    })

    ws.once('error', (err) => {
      signal?.removeEventListener('abort', onAbort)
      if (!opened) rejectConnection(new Error(`Codex WebSocket connection failed: ${err.message}`))
      else notifyClose(err)
    })

    ws.once('close', () => {
      signal?.removeEventListener('abort', onAbort)
      if (!opened) rejectConnection(new Error('Codex WebSocket closed before handshake.'))
      else notifyClose()
    })

    ws.once('open', () => {
      opened = true
      signal?.removeEventListener('abort', onAbort)
      resolveConnection({
        send(payload) {
          if (closed || ws.readyState !== WebSocket.OPEN) throw new Error('Codex WebSocket is closed.')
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

async function createManagedWsFrameConnection(
  executablePath: string,
  codexHome: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ frames: RawFrameConnection; endpoint: CodexActiveSharedEndpoint }> {
  signal?.throwIfAborted()
  await mkdir(codexHome, { recursive: true, mode: 0o700 })

  const authMode: 'capability-token' | 'none' = env.TASKCONTINUUM_CODEX_WS_AUTH?.trim().toLowerCase() === 'none'
    ? 'none'
    : 'capability-token'

  let token: string | undefined
  let tokenFile: string | undefined
  const args = ['app-server', '--listen', 'ws://127.0.0.1:0']
  if (authMode === 'capability-token') {
    token = randomBytes(32).toString('hex')
    tokenFile = resolve(defaultCodexSharedTokenPath(codexHome))
    await writeRestrictedFileAtomic(tokenFile, `${token}\n`, 0o600)
    args.push('--ws-auth', 'capability-token', '--ws-token-file', tokenFile)
  }

  let child: ChildProcessWithoutNullStreams
  try {
    child = spawnCodexProcess(executablePath, args, codexHome, env)
    child.stdin.on('error', () => { /* ws listener does not read stdin */ })
    child.stdin.end()
  } catch (error) {
    throw error instanceof Error ? error : new Error('Could not spawn shared Codex WebSocket app-server.')
  }

  let stderrTail = ''
  let processExitReason: Error | undefined
  const exitWaiters = new Set<(error?: Error) => void>()

  const terminateChild = (): Promise<void> => terminateProcessTree(child)

  const wsUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
    let settled = false
    const finishReject = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(bannerTimer)
      signal?.removeEventListener('abort', onAbort)
      rejectUrl(err)
    }
    const finishResolve = (url: string) => {
      if (settled) return
      settled = true
      clearTimeout(bannerTimer)
      signal?.removeEventListener('abort', onAbort)
      resolveUrl(url)
    }

    const onAbort = () => {
      void terminateChild()
      finishReject(signal?.reason instanceof Error ? signal.reason : new Error('Codex WebSocket app-server launch cancelled.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const bannerTimer = setTimeout(() => {
      const detail = stderrTail.trim() ? ` (${stderrTail.trim().split(/\r?\n/).at(-1)})` : ''
      finishReject(new Error(`Timed out waiting for Codex WebSocket app-server listener banner${detail}.`))
    }, MANAGED_WS_BANNER_TIMEOUT_MS)
    bannerTimer.unref()

    const inspectChunk = (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-MAX_STDERR_BYTES)
      if (settled) return
      const stripped = stripVTControlCharacters(stderrTail)
      const match = stripped.match(WS_BANNER_URL_RE)
      if (match?.[1]) {
        finishResolve(match[1])
      }
    }

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', inspectChunk)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', inspectChunk)

    child.once('error', (err) => {
      const wrapped = new Error(`Codex WebSocket app-server failed to spawn: ${err.message}`)
      processExitReason = wrapped
      finishReject(wrapped)
      for (const listener of exitWaiters) listener(wrapped)
    })

    child.once('exit', (code, exitSignal) => {
      const strippedTail = stripVTControlCharacters(stderrTail).trim()
      const detail = strippedTail ? ` (${strippedTail.split(/\r?\n/).at(-1)})` : ''
      const reason = code === 0 || exitSignal === 'SIGTERM'
        ? undefined
        : new Error(`Codex WebSocket app-server exited (${code !== null ? `code ${code}` : `signal ${exitSignal}`})${detail}`)
      processExitReason = reason ?? new Error('Codex WebSocket app-server exited.')
      finishReject(processExitReason)
      for (const listener of exitWaiters) listener(reason)
    })
  }).catch(async (error) => {
    await terminateChild()
    throw error
  })

  let wsFrames: RawFrameConnection
  try {
    wsFrames = await createTcpWebSocketFrameConnection(wsUrl, token, signal)
  } catch (error) {
    await terminateChild()
    throw error
  }

  const powershellAttach = tokenFile
    ? `$env:TASKCONTINUUM_CODEX_WS_TOKEN = (Get-Content -Raw -LiteralPath '${escapeSingleQuotedLiteral(tokenFile)}').Trim(); & '${escapeSingleQuotedLiteral(executablePath)}' --remote ${wsUrl} --remote-auth-token-env TASKCONTINUUM_CODEX_WS_TOKEN`
    : `& '${escapeSingleQuotedLiteral(executablePath)}' --remote ${wsUrl}`
  const posixAttach = tokenFile
    ? `TASKCONTINUUM_CODEX_WS_TOKEN="$(tr -d '\\r\\n' < '${escapePosixSingleQuotedLiteral(tokenFile)}')" '${escapePosixSingleQuotedLiteral(executablePath)}' --remote ${wsUrl} --remote-auth-token-env TASKCONTINUUM_CODEX_WS_TOKEN`
    : `'${escapePosixSingleQuotedLiteral(executablePath)}' --remote ${wsUrl}`

  const descriptor: CodexSharedEndpointDescriptor = {
    version: 1,
    wsUrl,
    authMode,
    ...(tokenFile ? { tokenFile } : {}),
    executablePath,
    ...(child.pid ? { pid: child.pid } : {}),
    startedAt: new Date().toISOString(),
    powershellAttach,
    posixAttach,
  }
  await writeCliAttachHelpers(codexHome, descriptor).catch(() => undefined)

  let wrapperClosed = false
  const closeListeners = new Set<(error?: Error) => void>()
  const fireClose = (error?: Error) => {
    if (wrapperClosed) return
    wrapperClosed = true
    void removeSharedDescriptorIfOwned(codexHome, wsUrl, child.pid)
    for (const listener of closeListeners) listener(error)
  }

  wsFrames.onClose((err) => fireClose(err ?? processExitReason))
  exitWaiters.add((err) => {
    void wsFrames.close().catch(() => undefined)
    fireClose(err)
  })
  if (child.exitCode !== null || child.signalCode !== null) {
    void wsFrames.close().catch(() => undefined)
    throw processExitReason ?? new Error('Codex WebSocket app-server exited before initialization.')
  }

  const endpoint: CodexActiveSharedEndpoint = {
    wsUrl,
    authMode,
    ...(tokenFile ? { tokenFile } : {}),
    ...(child.pid ? { pid: child.pid } : {}),
    managed: true,
    powershellAttach,
    posixAttach,
  }

  return {
    endpoint,
    frames: {
      send(payload) {
        wsFrames.send(payload)
      },
      onMessage(listener) {
        wsFrames.onMessage(listener)
      },
      onClose(listener) {
        closeListeners.add(listener)
      },
      async close() {
        wrapperClosed = true
        await removeSharedDescriptorIfOwned(codexHome, wsUrl, child.pid)
        await wsFrames.close().catch(() => undefined)
        await terminateChild()
      },
    },
  }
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
    readonly sharedEndpoint?: CodexActiveSharedEndpoint,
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
    let frames: RawFrameConnection
    let sharedEndpoint: CodexActiveSharedEndpoint | undefined

    if (target.kind === 'ws' && target.wsUrl) {
      const token = target.wsToken
        ?? (target.wsTokenFile ? await readSecretTokenFromFile(target.wsTokenFile) : undefined)
      frames = await createTcpWebSocketFrameConnection(target.wsUrl, token, options.signal)
      sharedEndpoint = {
        wsUrl: target.wsUrl,
        authMode: token ? 'capability-token' : 'none',
        ...(target.wsTokenFile ? { tokenFile: target.wsTokenFile } : {}),
        managed: false,
      }
    } else if (target.kind === 'ws-managed' && target.executablePath) {
      const launched = await createManagedWsFrameConnection(
        target.executablePath,
        target.codexHome,
        options.env ?? process.env,
        options.signal,
      )
      frames = launched.frames
      sharedEndpoint = launched.endpoint
    } else if (target.kind === 'socket' && target.socketPath) {
      frames = await createSocketFrameConnection(target.socketPath, options.signal)
    } else if (target.executablePath) {
      frames = await createStdioFrameConnection(
        target.executablePath,
        target.args ?? ['app-server', '--listen', 'stdio://'],
        target.codexHome,
        options.env ?? process.env,
        options.signal,
      )
    } else {
      throw new Error('Invalid Codex launch target.')
    }

    const client = new CodexAppServerClient(frames, target, sharedEndpoint)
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
