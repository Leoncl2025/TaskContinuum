import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import type { Stats } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir, hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { FILE_MCP_DESCRIPTOR, FileTransferError, localFileEndpointSchema } from '../../shared/fileTransfer'
import type { z } from 'zod'

export type LocalFileEndpoint = z.infer<typeof localFileEndpointSchema>
const execute = promisify(execFile)
const MAX_DESCRIPTOR_BYTES = 1024
const STALE_PENDING_DESCRIPTOR_AGE_MS = 60_000
const UUID_SUFFIX_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const SDDL_TRUSTEE_SIDS: Readonly<Record<string, string>> = {
  AC: 'S-1-15-2-1',
  AN: 'S-1-5-7',
  AO: 'S-1-5-32-548',
  AU: 'S-1-5-11',
  BA: 'S-1-5-32-544',
  BG: 'S-1-5-32-546',
  BO: 'S-1-5-32-551',
  BU: 'S-1-5-32-545',
  CG: 'S-1-3-1',
  CO: 'S-1-3-0',
  HI: 'S-1-16-12288',
  IU: 'S-1-5-4',
  LS: 'S-1-5-19',
  LW: 'S-1-16-4096',
  ME: 'S-1-16-8192',
  NO: 'S-1-5-32-556',
  NS: 'S-1-5-20',
  NU: 'S-1-5-2',
  OW: 'S-1-3-4',
  PO: 'S-1-5-32-550',
  PS: 'S-1-5-10',
  PU: 'S-1-5-32-547',
  RC: 'S-1-5-12',
  RD: 'S-1-5-32-555',
  RE: 'S-1-5-32-552',
  SI: 'S-1-16-16384',
  SO: 'S-1-5-32-549',
  SU: 'S-1-5-6',
  SY: 'S-1-5-18',
  WD: 'S-1-1-0',
  WR: 'S-1-5-33',
}

interface WindowsUserIdentity {
  readonly accountName: string
  readonly sid: string
  readonly isLocalMachineAccount: boolean
}

let cachedCurrentUserIdentity: Promise<WindowsUserIdentity> | undefined

function windowsSystemExecutable(name: string): string {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', name)
}

function getCurrentWindowsUserIdentity(): Promise<WindowsUserIdentity> {
  cachedCurrentUserIdentity ??= (async () => {
    const { stdout } = await execute(
      windowsSystemExecutable('whoami.exe'),
      ['/user', '/fo', 'csv', '/nh'],
      { windowsHide: true, timeout: 10_000, maxBuffer: 4096 },
    )
    const trimmed = stdout.trim()
    const sidMatch = /","(S-1-\d+(?:-\d+)+)"$/i.exec(trimmed)
    const firstQuote = trimmed.indexOf('"')
    if (firstQuote < 0 || !sidMatch?.[1] || sidMatch.index <= firstQuote) {
      throw new Error('Unable to resolve current Windows user identity.')
    }
    const accountName = trimmed.slice(firstQuote + 1, sidMatch.index)
    const sid = sidMatch[1]
    const authority = accountName.split('\\')[0] ?? ''
    const isLocalMachineAccount = authority.toUpperCase() === hostname().toUpperCase()
    return { accountName, sid, isLocalMachineAccount }
  })().catch((error: unknown) => {
    cachedCurrentUserIdentity = undefined
    throw error
  })
  return cachedCurrentUserIdentity
}

export interface ParsedSddlAce {
  readonly aceType: string
  readonly aceFlags: string
  readonly rights: string
  readonly trustee: string
  readonly trusteeSid: string
}

export function parseSddlDacl(sddlLine: string): ParsedSddlAce[] {
  const trimmed = sddlLine.trim()
  if (!trimmed.startsWith('D:')) {
    throw new Error('Missing SDDL DACL header.')
  }
  const firstParen = trimmed.indexOf('(')
  if (firstParen < 0) return []
  const body = trimmed.slice(firstParen)
  const aces: ParsedSddlAce[] = []
  let index = 0
  while (index < body.length) {
    if (body[index] !== '(') throw new Error('Malformed SDDL ACE clause.')
    const close = body.indexOf(')', index + 1)
    if (close < 0) throw new Error('Unterminated SDDL ACE clause.')
    const fields = body.slice(index + 1, close).split(';')
    if (fields.length !== 6) throw new Error('Unexpected SDDL ACE field count.')
    const [aceType, aceFlags, rights, , , rawTrustee] = fields
    const trustee = rawTrustee.trim()
    if (!trustee) throw new Error('Missing SDDL ACE trustee.')
    const trusteeSid = SDDL_TRUSTEE_SIDS[trustee.toUpperCase()] ?? trustee
    aces.push({ aceType: aceType.toUpperCase(), aceFlags: aceFlags.toUpperCase(), rights: rights.toUpperCase(), trustee, trusteeSid })
    index = close + 1
  }
  return aces
}

function aceGrantsReadData(rights: string): boolean {
  if (rights.includes('FA') || rights.includes('GA') || rights.includes('FR') || rights.includes('GR')) {
    return true
  }
  if (rights.startsWith('0X')) {
    const mask = Number.parseInt(rights.slice(2), 16)
    // FILE_READ_DATA (0x1), GENERIC_ALL (0x10000000), GENERIC_READ (0x80000000)
    if (Number.isFinite(mask) && ((mask & 0x1) !== 0 || (mask & 0x10000000) !== 0 || (mask & 0x80000000) !== 0)) {
      return true
    }
  }
  return false
}

function aceMatchesCurrentOwner(
  ace: ParsedSddlAce,
  normalizedOwnerSid: string,
  isLocalMachineAccount?: boolean,
): boolean {
  const sid = ace.trusteeSid.toUpperCase()
  if (sid === normalizedOwnerSid) return true
  if (isLocalMachineAccount && /^S-1-5-21-\d+-\d+-\d+-500$/i.test(normalizedOwnerSid) && ace.trustee.toUpperCase() === 'LA') {
    return true
  }
  if (isLocalMachineAccount && /^S-1-5-21-\d+-\d+-\d+-501$/i.test(normalizedOwnerSid) && ace.trustee.toUpperCase() === 'LG') {
    return true
  }
  return false
}

export function isOwnerOnlyWindowsDacl(
  sddlLine: string,
  currentSid: string,
  options?: { isLocalMachineAccount?: boolean },
): boolean {
  let aces: ParsedSddlAce[]
  try {
    aces = parseSddlDacl(sddlLine)
  } catch {
    return false
  }
  const normalizedOwner = currentSid.toUpperCase()
  let ownerAllowedRead = false
  for (const ace of aces) {
    const matchesOwner = aceMatchesCurrentOwner(ace, normalizedOwner, options?.isLocalMachineAccount)
    const sid = ace.trusteeSid.toUpperCase()
    if (ace.aceType === 'A' || ace.aceType === 'OA' || ace.aceType === 'ZA') {
      if (!matchesOwner) return false
      if (aceGrantsReadData(ace.rights)) ownerAllowedRead = true
    } else if (ace.aceType === 'D' || ace.aceType === 'OD' || ace.aceType === 'ZD') {
      if (matchesOwner || sid === 'S-1-1-0' || sid === 'S-1-5-11' || sid === 'S-1-5-32-545') {
        return false
      }
    } else {
      return false
    }
  }
  return ownerAllowedRead
}

async function verifyWindowsFileOwner(file: string, identity: WindowsUserIdentity): Promise<void> {
  if (/["\r\n\0]/.test(file)) throw new Error('Invalid descriptor path.')
  const canUseFastDirOwnerCheck = /^[!\x23-\x3e\x40-\x7e]{1,21}$/.test(identity.accountName)
  if (canUseFastDirOwnerCheck) {
    const leaf = basename(file)
    const { stdout } = await execute(
      process.env.ComSpec || windowsSystemExecutable('cmd.exe'),
      ['/d', '/v:off', '/s', '/c', 'dir /q /a /-c "%TASKCONTINUUM_DESCRIPTOR_FILE%"'],
      {
        env: { ...process.env, DIRCMD: '', TASKCONTINUUM_DESCRIPTOR_FILE: file },
        windowsHide: true,
        windowsVerbatimArguments: true,
        timeout: 10_000,
        maxBuffer: 16_384,
      },
    )
    const line = stdout.split(/\r?\n/).find((candidate) => /^\S/.test(candidate) && candidate.endsWith(leaf) && candidate.length > leaf.length + 23)
    if (!line) throw new Error('Unable to inspect descriptor file owner.')
    const ownerColumn = line.slice(line.length - leaf.length - 23, line.length - leaf.length)
    if (!ownerColumn.endsWith('  ') || ownerColumn.trimEnd().toLowerCase() !== identity.accountName.toLowerCase()) {
      throw new Error('Descriptor file owner does not match current user.')
    }
    return
  }
  const psPath = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout: ownerSidOut } = await execute(
    psPath,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '[System.IO.File]::GetAccessControl($env:TASKCONTINUUM_DESCRIPTOR_FILE).GetOwner([System.Security.Principal.SecurityIdentifier]).Value'],
    { env: { ...process.env, TASKCONTINUUM_DESCRIPTOR_FILE: file }, windowsHide: true, timeout: 10_000, maxBuffer: 4096 },
  )
  if (ownerSidOut.trim().toUpperCase() !== identity.sid.toUpperCase()) {
    throw new Error('Descriptor file owner SID does not match current user.')
  }
}

async function readWindowsFileSddl(file: string): Promise<string> {
  const sddlFile = join(tmpdir(), `.tc-acl-${process.pid}-${randomUUID()}.sddl`)
  try {
    await execute(
      windowsSystemExecutable('icacls.exe'),
      [file, '/save', sddlFile, '/q'],
      { windowsHide: true, timeout: 10_000, maxBuffer: 16_384 },
    )
    const raw = await readFile(sddlFile)
    const text = raw.toString('utf16le').replace(/^\uFEFF/, '')
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    const daclLine = lines.find((line) => line.startsWith('D:'))
    if (!daclLine) throw new Error('icacls /save returned no SDDL DACL line.')
    return daclLine
  } finally {
    await unlink(sddlFile).catch(() => {})
  }
}

export function defaultDataDirectory(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.TASKCONTINUUM_DATA_DIR) return env.TASKCONTINUUM_DATA_DIR
  if (platform === 'win32') return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Task Continuum')
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Task Continuum')
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Task Continuum')
}

function privateFile(info: Stats): void {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > MAX_DESCRIPTOR_BYTES
    || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) {
    throw new FileTransferError('ACCESS_DENIED', 'Unsafe local bridge descriptor.')
  }
}

async function windowsPermissions(file: string, set: boolean): Promise<void> {
  if (process.platform !== 'win32') return
  try {
    const identity = await getCurrentWindowsUserIdentity()
    const { sid, isLocalMachineAccount } = identity
    const normalizedSid = sid.toUpperCase()
    const icacls = windowsSystemExecutable('icacls.exe')
    if (set) {
      await execute(icacls, [file, '/inheritance:r', '/grant:r', `*${sid}:F`, '/q'], { windowsHide: true, timeout: 10_000, maxBuffer: 4096 })
      await execute(icacls, [file, '/setowner', `*${sid}`, '/q'], { windowsHide: true, timeout: 10_000, maxBuffer: 4096 })
      const initialSddl = await readWindowsFileSddl(file)
      const foreignSpecs = [...new Set(
        parseSddlDacl(initialSddl)
          .filter((ace) => !aceMatchesCurrentOwner(ace, normalizedSid, isLocalMachineAccount))
          .map((ace) => {
            if (/^S-1-\d+(?:-\d+)+$/i.test(ace.trusteeSid)) return `*${ace.trusteeSid}`
            if (/^[A-Z]{2}$/i.test(ace.trustee)) return `*${ace.trustee.toUpperCase()}`
            return undefined
          })
          .filter((spec): spec is string => Boolean(spec)),
      )]
      if (foreignSpecs.length > 0) {
        await execute(
          icacls,
          [file, '/remove', ...foreignSpecs, '/q'],
          { windowsHide: true, timeout: 10_000, maxBuffer: 4096 },
        )
      }
    }
    const verifiedSddl = await readWindowsFileSddl(file)
    if (!isOwnerOnlyWindowsDacl(verifiedSddl, sid, { isLocalMachineAccount })) {
      throw new Error('Descriptor DACL is not restricted to current user SID.')
    }
    await verifyWindowsFileOwner(file, identity)
  } catch {
    throw new FileTransferError('ACCESS_DENIED', 'Local bridge descriptor must be private to its owner.')
  }
}

async function cleanupStalePendingDescriptors(directory: string, descriptorName: string, activePendingName: string): Promise<void> {
  const prefix = `.${descriptorName}.`
  const entries = await readdir(directory).catch(() => [] as string[])
  const now = Date.now()
  for (const name of entries) {
    if (name === activePendingName || !name.startsWith(prefix)) continue
    const suffix = name.slice(prefix.length)
    if (!UUID_SUFFIX_PATTERN.test(suffix)) continue
    const candidate = join(directory, name)
    try {
      const info = await lstat(candidate)
      if (info.isFile() && !info.isSymbolicLink() && info.size === 0 && now - info.mtimeMs > STALE_PENDING_DESCRIPTOR_AGE_MS) {
        await unlink(candidate).catch(() => {})
      }
    } catch {
      // Ignore concurrent cleanup or transient stat failures.
    }
  }
}

async function checkDirectory(directory: string): Promise<void> {
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink()
    || (process.platform !== 'win32' && ((info.mode & 0o022) !== 0 || info.uid !== process.getuid?.()))) {
    throw new FileTransferError('ACCESS_DENIED', 'Unsafe local bridge directory.')
  }
}

export async function readEndpoint(directory: string, descriptorName: string = FILE_MCP_DESCRIPTOR): Promise<LocalFileEndpoint> {
  try {
    await checkDirectory(directory)
    const file = join(directory, descriptorName)
    const before = await lstat(file)
    privateFile(before)
    await windowsPermissions(file, false)
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try {
      const info = await handle.stat()
      privateFile(info)
      if (info.ino !== before.ino || info.dev !== before.dev) throw new Error('Descriptor changed')
      const buffer = Buffer.alloc(MAX_DESCRIPTOR_BYTES + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      if (bytesRead > MAX_DESCRIPTOR_BYTES) throw new Error('Descriptor too large')
      const after = await lstat(file)
      privateFile(after)
      if (info.ino !== after.ino || info.dev !== after.dev) throw new Error('Descriptor changed')
      return localFileEndpointSchema.parse(JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')))
    } finally { await handle.close() }
  } catch (error) {
    if (error instanceof FileTransferError) throw error
    throw new FileTransferError('UNAVAILABLE', 'No valid local file transfer bridge is available.')
  }
}

export async function writeEndpoint(directory: string, endpoint: LocalFileEndpoint, descriptorName: string = FILE_MCP_DESCRIPTOR): Promise<void> {
  const file = join(directory, descriptorName)
  const pendingName = `.${descriptorName}.${randomUUID()}`
  const pending = join(directory, pendingName)
  try {
    const content = JSON.stringify(localFileEndpointSchema.parse(endpoint))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await checkDirectory(directory)
    await cleanupStalePendingDescriptors(directory, descriptorName, pendingName)
    try {
      privateFile(await lstat(file))
      await windowsPermissions(file, false)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const handle = await open(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    try {
      await windowsPermissions(pending, true)
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally { await handle.close() }
    await rename(pending, file)
  } catch {
    throw new FileTransferError('ACCESS_DENIED', 'Could not publish a private local bridge descriptor.')
  } finally { await unlink(pending).catch(() => {}) }
}

export async function removeEndpoint(directory: string, endpoint: LocalFileEndpoint, descriptorName: string = FILE_MCP_DESCRIPTOR): Promise<void> {
  try {
    const current = await readEndpoint(directory, descriptorName)
    if (current.token === endpoint.token && current.port === endpoint.port) await unlink(join(directory, descriptorName))
  } catch { /* A replacement or inaccessible descriptor belongs to its current owner. */ }
}
