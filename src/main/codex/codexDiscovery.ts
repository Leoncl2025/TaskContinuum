import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface CodexLaunchTarget {
  readonly kind: 'ws' | 'ws-managed' | 'socket' | 'stdio'
  readonly codexHome: string
  readonly wsUrl?: string
  readonly wsToken?: string
  readonly wsTokenFile?: string
  readonly socketPath?: string
  readonly executablePath?: string
  readonly args?: readonly string[]
}

export interface CodexSharedEndpointDescriptor {
  readonly version: 1
  readonly wsUrl: string
  readonly authMode: 'capability-token' | 'none'
  readonly tokenFile?: string
  readonly executablePath?: string
  readonly pid?: number
  readonly startedAt: string
  readonly powershellAttach?: string
  readonly posixAttach?: string
}

export interface CodexDiscoveryOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly lookupWindowsPackageRoots?: () => Promise<readonly string[]>
  readonly lookupWindowsUserPath?: () => Promise<string | undefined>
}

function codexPackageSuffix(platform: NodeJS.Platform, arch: string): string | undefined {
  if ((platform !== 'linux' && platform !== 'darwin' && platform !== 'win32')
    || (arch !== 'x64' && arch !== 'arm64')) {
    return undefined
  }
  return `${platform}-${arch}`
}

function codexBinaryTriple(sdkTarget: string): string | undefined {
  switch (sdkTarget) {
    case 'linux-x64': return 'x86_64-unknown-linux-musl'
    case 'linux-arm64': return 'aarch64-unknown-linux-musl'
    case 'darwin-x64': return 'x86_64-apple-darwin'
    case 'darwin-arm64': return 'aarch64-apple-darwin'
    case 'win32-x64': return 'x86_64-pc-windows-msvc'
    case 'win32-arm64': return 'aarch64-pc-windows-msvc'
    default: return undefined
  }
}

export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CODEX_HOME?.trim()
  if (configured) return resolve(configured)
  return join(homedir(), '.codex')
}

export function defaultCodexControlSocketPath(codexHome: string): string {
  return join(codexHome, 'app-server-control', 'app-server-control.sock')
}

export function defaultCodexSharedEndpointPath(codexHome: string): string {
  return join(codexHome, 'taskcontinuum-app-server.json')
}

export function defaultCodexSharedTokenPath(codexHome: string): string {
  return join(codexHome, 'taskcontinuum-app-server.token')
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return normalized === '127.0.0.1'
    || normalized === 'localhost'
    || normalized === '[::1]'
    || normalized === '::1'
}

export function isValidCodexWebSocketUrl(rawUrl: string, options: { requireLoopback?: boolean } = {}): boolean {
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.username || parsed.password) return false
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return false
    const loopback = isLoopbackHostname(parsed.hostname)
    if (options.requireLoopback && !loopback) return false
    // Plaintext ws:// is only allowed on loopback to prevent accidental remote credential exposure.
    if (parsed.protocol === 'ws:' && !loopback) return false
    if (parsed.port) {
      const portNum = Number(parsed.port)
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false
    } else if (loopback) {
      return false
    }
    return true
  } catch {
    return false
  }
}

function isPathInsideOrSameDirectory(candidateDir: string, parentDir: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidateDir))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function isUsableTokenFile(filePath: string): Promise<boolean> {
  try {
    const info = await lstat(filePath)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 8 * 1024) {
      return false
    }
    await access(filePath, constants.R_OK)
    return true
  } catch {
    return false
  }
}

export async function readSharedCodexEndpointTarget(codexHome: string): Promise<CodexLaunchTarget | undefined> {
  const descriptorPath = defaultCodexSharedEndpointPath(codexHome)
  try {
    const info = await lstat(descriptorPath)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 64 * 1024) {
      return undefined
    }
    const raw = await readFile(descriptorPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<CodexSharedEndpointDescriptor>
    if (!parsed || typeof parsed !== 'object' || typeof parsed.wsUrl !== 'string') {
      return undefined
    }
    if (parsed.pid !== undefined && (typeof parsed.pid !== 'number' || !isPidAlive(parsed.pid))) {
      return undefined
    }
    const wsUrl = parsed.wsUrl.trim()
    if (!isValidCodexWebSocketUrl(wsUrl, { requireLoopback: true })) {
      return undefined
    }
    const authMode = parsed.authMode === 'none' ? 'none' : 'capability-token'
    if (authMode === 'none') {
      return { kind: 'ws', codexHome, wsUrl }
    }
    const rawTokenFile = typeof parsed.tokenFile === 'string' && parsed.tokenFile.trim()
      ? resolve(parsed.tokenFile.trim())
      : defaultCodexSharedTokenPath(codexHome)
    const [realCodexHome, realTokenDir] = await Promise.all([
      realpath(codexHome),
      realpath(dirname(rawTokenFile)),
    ])
    if (!isPathInsideOrSameDirectory(realTokenDir, realCodexHome)) {
      return undefined
    }
    if (!(await isUsableTokenFile(rawTokenFile))) {
      return undefined
    }
    return {
      kind: 'ws',
      codexHome,
      wsUrl,
      wsTokenFile: rawTokenFile,
    }
  } catch {
    return undefined
  }
}

async function isUsableFile(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await lstat(filePath)
    if (info.isSymbolicLink()) {
      const target = await realpath(filePath)
      const targetInfo = await lstat(target)
      if (!targetInfo.isFile()) return false
    } else if (!info.isFile()) {
      return false
    }
    await access(filePath, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function isUsableSocketEndpoint(socketPath: string, platform: NodeJS.Platform): Promise<boolean> {
  if (!isAbsolute(socketPath)) return false
  if (platform === 'win32') {
    // Node's net.connect on Windows only supports Named Pipes (\\.\pipe\...), not WinSock AF_UNIX .sock reparse points.
    return socketPath.startsWith('\\\\.\\pipe\\')
  }
  try {
    const parent = dirname(socketPath)
    const parentInfo = await lstat(parent)
    if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) return false
    const uid = process.getuid?.()
    if (uid !== undefined && parentInfo.uid !== 0 && parentInfo.uid !== uid) return false
    if ((parentInfo.mode & 0o022) !== 0 && (parentInfo.mode & 0o1000) === 0) return false
    const info = await lstat(socketPath)
    if (info.isSymbolicLink()) {
      const resolved = await realpath(socketPath)
      const resolvedInfo = await lstat(resolved)
      return resolvedInfo.isSocket()
    }
    return info.isSocket()
  } catch {
    return false
  }
}

async function resolveVendorBinaryNearScope(
  openaiScopeDir: string,
  platform: NodeJS.Platform,
  arch: string,
): Promise<string | undefined> {
  const sdkTarget = codexPackageSuffix(platform, arch)
  const triple = sdkTarget ? codexBinaryTriple(sdkTarget) : undefined
  if (!sdkTarget || !triple) return undefined
  const binaryName = platform === 'win32' ? 'codex.exe' : 'codex'
  const scopes = [openaiScopeDir]
  try {
    const realCodexDir = await realpath(join(openaiScopeDir, 'codex'))
    const realScope = dirname(realCodexDir)
    if (realScope !== openaiScopeDir) scopes.push(realScope)
  } catch {
    // Direct platform package without @openai/codex wrapper.
  }
  for (const scope of scopes) {
    const candidate = join(scope, `codex-${sdkTarget}`, 'vendor', triple, 'bin', binaryName)
    if (await isUsableFile(candidate, platform)) {
      return realpath(candidate).catch(() => candidate)
    }
  }
  return undefined
}

async function upgradeShimToNativeBinary(
  candidatePath: string,
  platform: NodeJS.Platform,
  arch: string,
): Promise<string> {
  const dir = dirname(candidatePath)
  const npmScopeCandidates = [
    join(dir, 'node_modules', '@openai'),
    join(dir, '..', 'lib', 'node_modules', '@openai'),
    join(dir, '..', 'node_modules', '@openai'),
  ]
  for (const scope of npmScopeCandidates) {
    const vendor = await resolveVendorBinaryNearScope(scope, platform, arch)
    if (vendor) return vendor
  }
  return candidatePath
}

async function findExecutableOnPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  arch: string,
): Promise<string | undefined> {
  const rawPath = env.PATH ?? env.Path ?? ''
  if (!rawPath) return undefined
  const names = platform === 'win32'
    ? ['codex.exe', 'codex.cmd', 'codex']
    : ['codex']
  for (const rawDir of rawPath.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (await isUsableFile(candidate, platform)) {
        return upgradeShimToNativeBinary(candidate, platform, arch)
      }
    }
  }
  return undefined
}

const WINDOWS_APPMODEL_PACKAGES_KEY = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages'
const WINDOWS_MSIX_CACHE_TTL_MS = 30_000
let windowsMsixRootsCache: { expiresAt: number; roots: readonly string[] } | undefined
let windowsUserPathCache: { expiresAt: number; value: string | undefined } | undefined

async function defaultLookupWindowsUserPath(): Promise<string | undefined> {
  if (windowsUserPathCache && windowsUserPathCache.expiresAt > Date.now()) {
    return windowsUserPathCache.value
  }
  let value: string | undefined
  try {
    const { stdout } = await execFileAsync(
      'reg.exe',
      ['query', 'HKCU\\Environment', '/v', 'Path'],
      { timeout: 1500, windowsHide: true },
    )
    const match = stdout.match(/\bPath\s+REG_(?:EXPAND_)?SZ\s+(.+)/i)
    value = match?.[1]?.trim()
  } catch {
    value = undefined
  }
  windowsUserPathCache = { expiresAt: Date.now() + WINDOWS_MSIX_CACHE_TTL_MS, value }
  return value
}

async function collectSubdirBinaries(
  parentDir: string,
  relativeCandidates: ReadonlyArray<readonly string[]>,
  sortByMtime: boolean = false,
): Promise<string[]> {
  const entries = await readdir(parentDir, { withFileTypes: true }).catch(() => [])
  const dirNames = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  let subdirs: string[]
  if (sortByMtime && dirNames.length > 1) {
    const withMtime = await Promise.all(dirNames.map(async (name) => {
      const mtimeMs = await lstat(join(parentDir, name)).then((s) => s.mtimeMs).catch(() => 0)
      return { name, mtimeMs }
    }))
    subdirs = withMtime
      .sort((left, right) => (right.mtimeMs - left.mtimeMs) || right.name.localeCompare(left.name, undefined, { numeric: true }))
      .map((entry) => entry.name)
  } else {
    subdirs = dirNames.sort((left, right) => right.localeCompare(left, undefined, { numeric: true }))
  }
  const paths: string[] = []
  for (const subdir of subdirs.slice(0, 16)) {
    for (const rel of relativeCandidates) {
      paths.push(join(parentDir, subdir, ...rel))
    }
  }
  return paths
}

async function defaultLookupWindowsCodexPackageRoots(): Promise<readonly string[]> {
  if (windowsMsixRootsCache && windowsMsixRootsCache.expiresAt > Date.now()) {
    return windowsMsixRootsCache.roots
  }
  const roots: string[] = []
  try {
    // Query per-user MSIX package registry keys (works without elevation and takes ~30ms).
    const { stdout } = await execFileAsync(
      'reg.exe',
      ['query', WINDOWS_APPMODEL_PACKAGES_KEY, '/f', 'OpenAI.Codex', '/k'],
      { timeout: 1500, windowsHide: true },
    )
    const keys = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('HKEY_'))
      .sort()
      .reverse()
    for (const key of keys.slice(0, 8)) {
      try {
        const { stdout: valOut } = await execFileAsync(
          'reg.exe',
          ['query', key, '/v', 'PackageRootFolder'],
          { timeout: 1500, windowsHide: true },
        )
        const match = valOut.match(/PackageRootFolder\s+REG_SZ\s+(.+)/i)
        const folder = match?.[1]?.trim()
        if (folder) roots.push(folder)
      } catch {
        continue
      }
    }
  } catch {
    // Package not installed via Microsoft Store / MSIX, or reg.exe unavailable.
  }
  windowsMsixRootsCache = { expiresAt: Date.now() + WINDOWS_MSIX_CACHE_TTL_MS, roots }
  return roots
}

async function findFallbackInstalledBinary(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  arch: string,
  codexHome: string,
  lookupWindowsPackageRoots?: () => Promise<readonly string[]>,
): Promise<string | undefined> {
  const home = homedir()
  const binaryName = platform === 'win32' ? 'codex.exe' : 'codex'

  // Managed daemon & standalone Codex installs under CODEX_HOME/packages/*
  const managedCandidates = [
    join(codexHome, 'packages', 'app-server-daemon', 'current', 'bin', binaryName),
    join(codexHome, 'packages', 'app-server-daemon', 'current', binaryName),
    join(codexHome, 'packages', 'standalone', 'current', 'bin', binaryName),
    join(codexHome, 'packages', 'standalone', 'current', binaryName),
    join(codexHome, 'app-server-daemon', 'bin', binaryName),
  ]
  for (const candidate of managedCandidates) {
    if (await isUsableFile(candidate, platform)) {
      return upgradeShimToNativeBinary(candidate, platform, arch)
    }
  }

  const npmScopes: string[] = []
  if (platform === 'win32') {
    if (env.APPDATA) npmScopes.push(join(env.APPDATA, 'npm', 'node_modules', '@openai'))
    if (env.LOCALAPPDATA) npmScopes.push(join(env.LOCALAPPDATA, 'npm', 'node_modules', '@openai'))
  } else {
    npmScopes.push(
      '/opt/homebrew/lib/node_modules/@openai',
      '/usr/local/lib/node_modules/@openai',
      join(home, '.npm-global', 'lib', 'node_modules', '@openai'),
    )
  }
  for (const scope of npmScopes) {
    const vendor = await resolveVendorBinaryNearScope(scope, platform, arch)
    if (vendor) return vendor
  }

  const directCandidates: string[] = []
  if (platform === 'darwin') {
    directCandidates.push(
      '/Applications/Codex.app/Contents/Resources/codex',
      '/Applications/Codex.app/Contents/MacOS/codex',
      join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      join(home, '.local', 'bin', 'codex'),
      join(home, '.cargo', 'bin', 'codex'),
    )
  } else if (platform === 'win32') {
    const packageRoots = await (lookupWindowsPackageRoots ?? defaultLookupWindowsCodexPackageRoots)().catch(() => [] as readonly string[])
    for (const root of packageRoots) {
      directCandidates.push(
        join(root, 'app', 'resources', 'codex.exe'),
        join(root, 'app', 'resources', 'bin', 'codex.exe'),
        join(root, 'resources', 'codex.exe'),
        join(root, 'codex.exe'),
      )
    }
    if (env.LOCALAPPDATA) {
      // Versioned CLI installs (%LOCALAPPDATA%\Programs\Codex\<version>\codex.exe)
      // and Codex Desktop runtime hash directories (%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe)
      const [versionedProgramBins, desktopHashBins] = await Promise.all([
        collectSubdirBinaries(join(env.LOCALAPPDATA, 'Programs', 'Codex'), [
          ['codex.exe'],
          ['bin', 'codex.exe'],
          ['resources', 'codex.exe'],
          ['resources', 'bin', 'codex.exe'],
        ]),
        collectSubdirBinaries(join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin'), [
          ['codex.exe'],
          ['bin', 'codex.exe'],
        ], true),
      ])
      directCandidates.push(
        ...versionedProgramBins,
        ...desktopHashBins,
        join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin', 'codex.exe'),
        join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'codex.exe'),
        join(env.LOCALAPPDATA, 'Programs', 'Codex', 'codex.exe'),
        join(env.LOCALAPPDATA, 'Programs', 'Codex', 'resources', 'codex.exe'),
        join(env.LOCALAPPDATA, 'Programs', 'Codex', 'resources', 'bin', 'codex.exe'),
        join(env.LOCALAPPDATA, 'Codex', 'codex.exe'),
      )
    }
    if (env.ProgramFiles) {
      directCandidates.push(
        join(env.ProgramFiles, 'Codex', 'resources', 'codex.exe'),
        join(env.ProgramFiles, 'Codex', 'resources', 'bin', 'codex.exe'),
      )
    }
    directCandidates.push(
      join(home, '.cargo', 'bin', 'codex.exe'),
      join(home, 'scoop', 'shims', 'codex.exe'),
    )
  } else {
    directCandidates.push(
      join(home, '.local', 'bin', 'codex'),
      join(home, '.cargo', 'bin', 'codex'),
      '/usr/local/bin/codex',
      '/usr/bin/codex',
    )
  }

  for (const candidate of directCandidates) {
    if (await isUsableFile(candidate, platform)) {
      return upgradeShimToNativeBinary(candidate, platform, arch)
    }
  }

  // Last-resort check: VS Code's downloaded agent-sdk cache if present on disk.
  const vscodeRoots: string[] = []
  if (platform === 'win32' && env.APPDATA) {
    vscodeRoots.push(join(env.APPDATA, 'Code', 'agent-host'), join(env.APPDATA, 'Code - Insiders', 'agent-host'))
  } else if (platform === 'darwin') {
    vscodeRoots.push(
      join(home, 'Library', 'Application Support', 'Code', 'agent-host'),
      join(home, 'Library', 'Application Support', 'Code - Insiders', 'agent-host'),
    )
  } else {
    const configHome = env.XDG_CONFIG_HOME || join(home, '.config')
    vscodeRoots.push(join(configHome, 'Code', 'agent-host'), join(configHome, 'Code - Insiders', 'agent-host'))
  }
  for (const root of vscodeRoots) {
    const sdksDir = join(root, 'agent-sdks', 'codex')
    const versions = await readdir(sdksDir).catch(() => [] as string[])
    for (const version of versions.sort().reverse()) {
      const vendor = await resolveVendorBinaryNearScope(join(sdksDir, version, 'node_modules', '@openai'), platform, arch)
      if (vendor) return vendor
      const direct = join(sdksDir, version, binaryName)
      if (await isUsableFile(direct, platform)) return direct
    }
  }

  return undefined
}

function appendBinaryTargets(
  candidates: CodexLaunchTarget[],
  codexHome: string,
  executablePath: string,
  env: NodeJS.ProcessEnv,
): void {
  const transportPref = env.TASKCONTINUUM_CODEX_TRANSPORT?.trim().toLowerCase()
  if (transportPref !== 'stdio') {
    candidates.push({ kind: 'ws-managed', codexHome, executablePath })
  }
  candidates.push({ kind: 'stdio', codexHome, executablePath })
}

export async function discoverCodexLaunchTargets(options: CodexDiscoveryOptions = {}): Promise<CodexLaunchTarget[]> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  if (env.TASKCONTINUUM_CODEX_DISABLED === '1') return []

  const codexHome = resolveCodexHome(env)
  const explicitWsUrl = env.TASKCONTINUUM_CODEX_WS_URL?.trim()
  if (explicitWsUrl) {
    if (!isValidCodexWebSocketUrl(explicitWsUrl)) {
      return []
    }
    const wsToken = env.TASKCONTINUUM_CODEX_WS_TOKEN?.trim() || undefined
    if (wsToken && /[\r\n]/.test(wsToken)) {
      return []
    }
    const rawTokenFile = env.TASKCONTINUUM_CODEX_WS_TOKEN_FILE?.trim()
    const wsTokenFile = rawTokenFile ? resolve(rawTokenFile) : undefined
    if (wsTokenFile && !(await isUsableTokenFile(wsTokenFile))) {
      return []
    }
    return [{
      kind: 'ws',
      codexHome,
      wsUrl: explicitWsUrl,
      ...(wsToken ? { wsToken } : {}),
      ...(wsTokenFile ? { wsTokenFile } : {}),
    }]
  }

  const explicitSocket = env.TASKCONTINUUM_CODEX_SOCKET?.trim()
  if (explicitSocket) {
    if (await isUsableSocketEndpoint(explicitSocket, platform)) {
      return [{ kind: 'socket', codexHome, socketPath: explicitSocket }]
    }
    return []
  }

  const explicitPath = (env.TASKCONTINUUM_CODEX_PATH ?? env.CODEX_CLI_PATH)?.trim()
  if (explicitPath) {
    const resolved = resolve(explicitPath)
    if (await isUsableFile(resolved, platform)) {
      const binary = await upgradeShimToNativeBinary(resolved, platform, arch)
      const candidates: CodexLaunchTarget[] = []
      if (env.TASKCONTINUUM_CODEX_TRANSPORT?.trim().toLowerCase() !== 'stdio') {
        const sharedWs = await readSharedCodexEndpointTarget(codexHome)
        if (sharedWs) candidates.push(sharedWs)
      }
      appendBinaryTargets(candidates, codexHome, binary, env)
      return candidates
    }
    return []
  }

  const candidates: CodexLaunchTarget[] = []

  // Prefer attaching to an already-running local Codex app-server daemon socket on POSIX / Named Pipe,
  // followed by an already-running shared loopback WebSocket app-server descriptor, while keeping
  // ws-managed + stdio binary targets as automatic fallbacks if existing endpoints are stale.
  const controlSocket = defaultCodexControlSocketPath(codexHome)
  if (await isUsableSocketEndpoint(controlSocket, platform)) {
    candidates.push({ kind: 'socket', codexHome, socketPath: controlSocket })
  }

  if (env.TASKCONTINUUM_CODEX_TRANSPORT?.trim().toLowerCase() !== 'stdio') {
    const sharedWs = await readSharedCodexEndpointTarget(codexHome)
    if (sharedWs) {
      candidates.push(sharedWs)
    }
  }

  const fromPath = await findExecutableOnPath(env, platform, arch)
  if (fromPath) {
    appendBinaryTargets(candidates, codexHome, fromPath, env)
    return candidates
  }

  // On Windows, if Electron was launched from an older shell before User PATH was updated,
  // also check the live HKCU\Environment Path registry value.
  if (platform === 'win32' && (options.lookupWindowsUserPath || !options.env)) {
    const liveUserPath = await (options.lookupWindowsUserPath ?? defaultLookupWindowsUserPath)().catch(() => undefined)
    if (liveUserPath) {
      const fromLiveUserPath = await findExecutableOnPath({ ...env, PATH: liveUserPath }, platform, arch)
      if (fromLiveUserPath) {
        appendBinaryTargets(candidates, codexHome, fromLiveUserPath, env)
        return candidates
      }
    }
  }

  const fallback = await findFallbackInstalledBinary(env, platform, arch, codexHome, options.lookupWindowsPackageRoots)
  if (fallback) {
    appendBinaryTargets(candidates, codexHome, fallback, env)
  }

  return candidates
}

export async function discoverCodexLaunchTarget(options: CodexDiscoveryOptions = {}): Promise<CodexLaunchTarget | undefined> {
  const targets = await discoverCodexLaunchTargets(options)
  return targets[0]
}
