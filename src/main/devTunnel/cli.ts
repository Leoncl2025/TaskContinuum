import { spawn } from 'node:child_process'
import * as fsPromises from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join, win32 } from 'node:path'
import { z } from 'zod'
import { devTunnelIdSchema } from './protocol'

export type TunnelLogin = { installed: boolean; account?: string; accountId?: string }
export type CliRunner = (args: string[], signal: AbortSignal) => Promise<unknown>
const infoSchema = z.object({ tunnel: z.object({ tunnelId: devTunnelIdSchema, accessControl: z.array(z.unknown()), hostConnections: z.number().optional() }) })
const signInFailure = 'Microsoft sign-in did not complete. Complete the account window, or sign in with the official Dev Tunnel CLI and refresh.'

export function parseDevTunnelJson(output: string): unknown {
  let value = output.trim()
  if (
    value.startsWith('Welcome to dev tunnels!')
    || value.startsWith('You are using an older version of the devtunnel CLI.')
  ) {
    const match = /\r?\n(\{[\s\S]*)$/.exec(value)
    if (!match) throw new Error('No structured CLI response.')
    value = match[1]
  }
  return JSON.parse(value) as unknown
}

function splitPathDirectories(rawPath: string | undefined): string[] {
  if (!rawPath) return []
  return rawPath
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
}

function expandWindowsEnvVars(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  const envByLower = new Map<string, string>()
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') envByLower.set(k.toLowerCase(), v)
  }
  return raw.replace(/%([^%]+)%/g, (match, varName: string) => envByLower.get(varName.toLowerCase()) ?? match)
}

async function queryWindowsRegistryPath(regKey: string): Promise<string | undefined> {
  const regExe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
  return new Promise<string | undefined>((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(regExe, ['query', regKey, '/v', 'Path'], {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'ignore'],
        signal: AbortSignal.timeout(1500),
      })
    } catch {
      resolve(undefined)
      return
    }
    if (!child?.stdout) {
      resolve(undefined)
      return
    }
    const chunks: Buffer[] = []
    let bytes = 0
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes <= 65536) chunks.push(chunk)
    })
    child.once('error', () => resolve(undefined))
    child.once('close', (code) => {
      if (code !== 0) { resolve(undefined); return }
      const text = Buffer.concat(chunks).toString('utf8')
      const match = /\bPath\s+REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/i.exec(text)
      resolve(match?.[1]?.trim())
    })
  })
}

async function wingetPackageCandidates(localAppData: string, name: string): Promise<string[]> {
  let entries: Array<{ name: string; isDirectory(): boolean }>
  const packagesRoot = join(localAppData, 'Microsoft', 'WinGet', 'Packages')
  try {
    if (typeof fsPromises.readdir !== 'function') return []
    entries = await fsPromises.readdir(packagesRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const results: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^Microsoft\.devtunnel/i.test(entry.name)) continue
    const pkgDir = join(packagesRoot, entry.name)
    results.push(join(pkgDir, name))
    try {
      const subEntries = await fsPromises.readdir(pkgDir, { withFileTypes: true })
      for (const sub of subEntries) {
        if (sub.isDirectory()) results.push(join(pkgDir, sub.name, name))
      }
    } catch {
      // Ignore unreadable package subdirectories.
    }
  }
  return results
}

export async function resolveDevTunnelExecutable(): Promise<string> {
  const name = process.platform === 'win32' ? 'devtunnel.exe' : 'devtunnel'
  const checked = new Set<string>()
  const tryCandidates = async (candidates: readonly string[]): Promise<string | undefined> => {
    for (const file of candidates) {
      const key = process.platform === 'win32' ? file.toLowerCase() : file
      if (!file || checked.has(key)) continue
      checked.add(key)
      try {
        await fsPromises.access(file)
        return file
      } catch {
        continue
      }
    }
    return undefined
  }

  const envPathDirs = splitPathDirectories(process.env.PATH ?? process.env.Path)
  const initialCandidates: string[] = []
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    const userProfile = process.env.USERPROFILE
    const programFiles = process.env.ProgramFiles
    const programData = process.env.ProgramData
    if (localAppData) initialCandidates.push(join(localAppData, 'Microsoft', 'WinGet', 'Links', name))
    if (programFiles) initialCandidates.push(join(programFiles, 'WinGet', 'Links', name))
    for (const dir of envPathDirs) initialCandidates.push(join(dir, name))
    if (userProfile) {
      initialCandidates.push(
        join(userProfile, 'bin', name),
        join(userProfile, 'scoop', 'shims', name),
      )
    }
    if (localAppData) {
      initialCandidates.push(
        join(localAppData, 'Programs', 'devtunnel', name),
        join(localAppData, 'Microsoft', 'DevTunnels', name),
        join(localAppData, 'Microsoft', 'WindowsApps', name),
      )
    }
    if (programData) initialCandidates.push(join(programData, 'chocolatey', 'bin', name))
  } else {
    for (const dir of envPathDirs) initialCandidates.push(join(dir, name))
    const home = process.env.HOME || homedir()
    initialCandidates.push(
      join(home, '.local', 'bin', name),
      join(home, 'bin', name),
      join('/opt/homebrew/bin', name),
      join('/usr/local/bin', name),
      join('/snap/bin', name),
    )
  }

  const fastHit = await tryCandidates(initialCandidates)
  if (fastHit) return fastHit

  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      const pkgHit = await tryCandidates(await wingetPackageCandidates(process.env.LOCALAPPDATA, name))
      if (pkgHit) return pkgHit
    }
    // Query live User and Machine PATH from Windows Registry so a CLI installed after TC launched is found on Refresh.
    const [userRegPath, machineRegPath] = await Promise.all([
      queryWindowsRegistryPath('HKCU\\Environment'),
      queryWindowsRegistryPath('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
    ])
    const regDirs = [
      ...splitPathDirectories(userRegPath ? expandWindowsEnvVars(userRegPath) : undefined),
      ...splitPathDirectories(machineRegPath ? expandWindowsEnvVars(machineRegPath) : undefined),
    ]
    const regHit = await tryCandidates(regDirs.map((dir) => join(dir, name)))
    if (regHit) return regHit
  }

  throw new Error('Install the Microsoft Dev Tunnel CLI, then refresh. No system SSH Server is needed for this mode.')
}

function parseJwtExpiryMs(rawToken: string): number | undefined {
  const parts = rawToken.split('.')
  if (parts.length !== 3 || !parts[1]) return undefined
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown }
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0) {
      return payload.exp * 1000
    }
  } catch {
    // Non-JWT or opaque token.
  }
  return undefined
}

async function executable(): Promise<string> {
  return resolveDevTunnelExecutable()
}

async function windowsSignIn(file: string, signal: AbortSignal): Promise<void> {
  if (!win32.isAbsolute(file) || /[\r\n"%!&|<>^]/.test(file)) throw new Error('The Dev Tunnel CLI path cannot be opened in a sign-in console. Install it in a standard location.')
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  return new Promise<void>((resolve, reject) => {
    const child = spawn(join(system, 'cmd.exe'), ['/d', '/v:off', '/s', '/c', `start "Task Continuum Microsoft sign-in" /wait "${file}" user login --entra --use-browser-auth --json`], { windowsHide: true, windowsVerbatimArguments: true, shell: false, stdio: 'ignore' })
    let stopping: Promise<void> | undefined
    let settled = false
    const abort = () => {
      if (settled || stopping) return
      stopping = new Promise<void>((complete) => {
        if (!child.pid) { child.kill(); complete(); return }
        const cleanup = spawn(join(system, 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' })
        cleanup.once('error', () => { child.kill(); complete() })
        cleanup.once('close', (code) => { if (code !== 0) child.kill(); complete() })
      })
    }
    const finish = async (error?: Error) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      await stopping
      if (signal.aborted) reject(new Error('Dev Tunnel operation cancelled.'))
      else if (error) reject(error)
      else resolve()
    }
    signal.addEventListener('abort', abort, { once: true })
    child.once('error', () => { void finish(new Error('The Dev Tunnel sign-in console could not start.')) })
    child.once('close', (code) => { void finish(code === 0 ? undefined : new Error(signInFailure)) })
    if (signal.aborted) abort()
  })
}

export async function runDevTunnelJson(args: string[], signal: AbortSignal): Promise<unknown> {
  const file = await executable()
  const signingIn = args[0] === 'user' && args[1] === 'login'
  signal = AbortSignal.any([signal, AbortSignal.timeout(signingIn ? 300000 : 30000)])
  signal.throwIfAborted()
  if (signingIn && process.platform === 'win32') { await windowsSignIn(file, signal); return {} }
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: !signingIn, shell: false, stdio: ['ignore', 'pipe', 'pipe'], signal })
    const chunks: Buffer[] = []
    let bytes = 0
    let diagnostic = ''
    let exceeded = false
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes > 512 * 1024) { exceeded = true; child.kill(); return }
      chunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => { diagnostic = (diagnostic + chunk.toString()).slice(-2048) })
    child.once('error', () => reject(new Error(signal.aborted ? 'Dev Tunnel operation cancelled.' : 'The Dev Tunnel CLI could not start.')))
    child.once('close', (code) => {
      if (signal.aborted) { reject(new Error('Dev Tunnel operation cancelled.')); return }
      if (exceeded) { reject(new Error('The Dev Tunnel CLI response exceeds its limit.')); return }
      const output = Buffer.concat(chunks).toString('utf8').trim()
      if (code !== 0) {
        if (args[0] === 'user' && args[1] === 'show' && /not logged in|not signed in|signed out|no user|login required/i.test(output + diagnostic)) { resolve({ status: 'Signed out' }); return }
        reject(new Error(signingIn ? signInFailure : `Dev Tunnel ${args[0]} failed. Check company sign-in, tunnel ownership, quota and approved network access.`))
        return
      }
      if (args[0] === 'delete' || signingIn) { resolve({}); return }
      try { resolve(output ? parseDevTunnelJson(output) : {}) } catch {
        reject(new Error(`The Dev Tunnel CLI returned an unsupported ${args[0]} response. Update the official CLI.`))
      }
    })
  })
}

const TOKEN_EXPIRY_BUFFER_MS = 5 * 60_000
const MAX_OPAQUE_TOKEN_CACHE_MS = 5 * 60_000
const MAX_JWT_TOKEN_CACHE_MS = 4 * 60 * 60_000

export class DevTunnelCli {
  private readonly tokenCache = new Map<string, { readonly token: string; readonly expiresAt: number }>()
  private readonly pendingTokens = new Map<string, Promise<string>>()

  constructor(private readonly run: CliRunner = runDevTunnelJson) {}

  invalidateTokens(id?: string): void {
    if (!id) {
      this.tokenCache.clear()
      return
    }
    for (const key of [...this.tokenCache.keys()]) {
      if (key.startsWith(`${id}:`)) this.tokenCache.delete(key)
    }
  }

  async status(signal: AbortSignal = AbortSignal.timeout(15000)): Promise<TunnelLogin> {
    if (this.run === runDevTunnelJson) { try { await executable() } catch { return { installed: false } } }
    try {
      const result = z.object({ status: z.string(), provider: z.string().optional(), username: z.string().max(300).optional(), tenantId: z.string().optional(), objectId: z.string().optional() }).parse(await this.run(['user', 'show', '--json'], signal))
      if (result.status !== 'Logged in') {
        this.invalidateTokens()
        return { installed: true }
      }
      if (result.provider !== 'microsoft' || !result.username || !result.tenantId || !result.objectId) throw new Error('Sign in to Dev Tunnel with your company Microsoft account.')
      return { installed: true, account: result.username, accountId: `${result.tenantId}:${result.objectId}` }
    } catch (error) {
      const wrapped = error instanceof Error ? error : new Error('Dev Tunnel status unavailable.')
      throw Object.assign(wrapped, { installed: true })
    }
  }
  async login(signal: AbortSignal): Promise<void> {
    this.invalidateTokens()
    await this.run(['user', 'login', '--entra', '--use-browser-auth', '--json'], signal)
    this.invalidateTokens()
  }
  async create(name: string, signal: AbortSignal): Promise<string> {
    z.string().regex(/^taskcontinuum-[a-f0-9]{32}$/).parse(name)
    const result = infoSchema.parse(await this.run(['create', name, '--expiration', '30d', '--json'], signal))
    if (result.tunnel.accessControl.length) throw new Error('The new tunnel is not owner-only. No SSH endpoint was published.')
    return result.tunnel.tunnelId
  }
  async inspect(id: string, signal: AbortSignal, allowRunningHost = false): Promise<void> {
    const value = infoSchema.parse(await this.run(['show', devTunnelIdSchema.parse(id), '--json'], signal))
    if (value.tunnel.tunnelId !== id || value.tunnel.accessControl.length) throw new Error('This tunnel is no longer owner-only or its identity changed. Restore its access policy before publishing.')
    if (value.tunnel.hostConnections && !allowRunningHost) throw new Error('This tunnel already has a running host. Stop it in the owning desktop first.')
  }
  async token(id: string, scope: 'host' | 'connect' | 'manage:ports', signal: AbortSignal, forceRefresh = false): Promise<string> {
    const validId = devTunnelIdSchema.parse(id)
    signal.throwIfAborted()
    const cacheKey = `${validId}:${scope}`
    const now = Date.now()
    if (!forceRefresh) {
      const cached = this.tokenCache.get(cacheKey)
      if (cached && cached.expiresAt > now) {
        return cached.token
      }
      const inFlight = this.pendingTokens.get(cacheKey)
      if (inFlight && !signal.aborted) {
        return inFlight
      }
    }
    const fetchOp = (async () => {
      const value = await this.run(['token', validId, '--scopes', scope, '--json'], signal)
      const parsedToken = z.object({ token: z.string().min(20).max(16384) }).parse(value).token
      const jwtExpMs = parseJwtExpiryMs(parsedToken)
      const fetchNow = Date.now()
      const expiresAt = jwtExpMs !== undefined
        ? Math.min(fetchNow + MAX_JWT_TOKEN_CACHE_MS, jwtExpMs - TOKEN_EXPIRY_BUFFER_MS)
        : fetchNow + MAX_OPAQUE_TOKEN_CACHE_MS
      if (expiresAt > fetchNow) {
        if (this.tokenCache.size >= 128 && !this.tokenCache.has(cacheKey)) {
          const oldest = this.tokenCache.keys().next().value
          if (oldest) this.tokenCache.delete(oldest)
        }
        this.tokenCache.set(cacheKey, { token: parsedToken, expiresAt })
      } else {
        this.tokenCache.delete(cacheKey)
      }
      return parsedToken
    })().finally(() => {
      if (this.pendingTokens.get(cacheKey) === fetchOp) {
        this.pendingTokens.delete(cacheKey)
      }
    })
    if (!forceRefresh) {
      this.pendingTokens.set(cacheKey, fetchOp)
    }
    return fetchOp
  }

  async remove(id: string, signal: AbortSignal): Promise<void> {
    const validId = devTunnelIdSchema.parse(id)
    this.invalidateTokens(validId)
    await this.run(['delete', validId, '--force', '--json'], signal)
  }
}