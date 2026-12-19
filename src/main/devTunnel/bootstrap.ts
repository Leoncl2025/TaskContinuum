import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import { getSharedRustKernel, resolveRustSidecarBinary } from '../sidecar/rustKernelClient'

const MIN_BINARY_BYTES = 5 * 1024 * 1024
const MAX_BINARY_BYTES = 80 * 1024 * 1024
const MAX_REDIRECTS = 5

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'aka.ms',
  'tunnelsassetsprod.blob.core.windows.net',
  'download.visualstudio.microsoft.com',
])

export interface DevTunnelBootstrapDeps {
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly fetchImpl?: typeof fetch
  readonly minBytes?: number
  readonly maxBytes?: number
  readonly verifySignature?: (filePath: string, signal: AbortSignal) => Promise<void>
  readonly extractMacZip?: (zipPath: string, destDir: string, signal: AbortSignal) => Promise<string>
}

const inFlightBootstraps = new Map<string, Promise<string>>()

export function officialDevTunnelDownloadUrl(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === 'win32') {
    return 'https://aka.ms/TunnelsCliDownload/win-x64'
  }
  if (platform === 'darwin') {
    return arch === 'arm64'
      ? 'https://aka.ms/TunnelsCliDownload/osx-arm64-zip'
      : 'https://aka.ms/TunnelsCliDownload/osx-x64-zip'
  }
  if (platform === 'linux') {
    return arch === 'arm64'
      ? 'https://aka.ms/TunnelsCliDownload/linux-arm64'
      : 'https://aka.ms/TunnelsCliDownload/linux-x64'
  }
  throw new Error(`Automatic Dev Tunnel CLI bootstrap is not supported on ${platform}.`)
}

function assertAllowedDownloadUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Dev Tunnel download returned an invalid redirect URL.')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
    throw new Error('Dev Tunnel download requires an unauthenticated HTTPS endpoint.')
  }
  const host = parsed.hostname.toLowerCase()
  if (!ALLOWED_DOWNLOAD_HOSTS.has(host)) {
    throw new Error(`Dev Tunnel download redirected to an untrusted host (${host}).`)
  }
  return parsed
}

async function openRedirectVerifiedResponse(
  initialUrl: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<Response> {
  let currentUrl = initialUrl
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    signal.throwIfAborted()
    const verified = assertAllowedDownloadUrl(currentUrl)
    const response = await fetchImpl(verified.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal,
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      try { await response.body?.cancel() } catch { /* ignore */ }
      if (!location) throw new Error('Dev Tunnel download returned an empty redirect.')
      currentUrl = new URL(location, verified).toString()
      continue
    }
    if (response.status !== 200 || !response.body) {
      try { await response.body?.cancel() } catch { /* ignore */ }
      throw new Error(`Dev Tunnel runtime download failed (HTTP ${response.status}).`)
    }
    return response
  }
  throw new Error('Dev Tunnel download exceeded maximum redirects.')
}

function assertBinaryMagicHeader(header: Buffer, platform: NodeJS.Platform): void {
  if (platform === 'win32') {
    if (header.length < 2 || header[0] !== 0x4d || header[1] !== 0x5a) {
      throw new Error('Downloaded Dev Tunnel file is not a valid Windows executable.')
    }
    return
  }
  if (platform === 'darwin') {
    if (header.length < 4 || header[0] !== 0x50 || header[1] !== 0x4b || header[2] !== 0x03 || header[3] !== 0x04) {
      throw new Error('Downloaded Dev Tunnel archive is not a valid macOS ZIP package.')
    }
    return
  }
  if (platform === 'linux') {
    if (header.length < 4 || header[0] !== 0x7f || header[1] !== 0x45 || header[2] !== 0x4c || header[3] !== 0x46) {
      throw new Error('Downloaded Dev Tunnel file is not a valid Linux ELF binary.')
    }
  }
}

function runBoundedProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      signal,
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    child.stdout?.on('data', (chunk: Buffer) => {
      outBytes += chunk.byteLength
      if (outBytes <= 65536) out.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      errBytes += chunk.byteLength
      if (errBytes <= 65536) err.push(chunk)
    })
    child.once('error', (error) => reject(error))
    child.once('close', (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString('utf8').trim(),
        stderr: Buffer.concat(err).toString('utf8').trim(),
      })
    })
  })
}

export async function verifyOfficialDevTunnelSignature(filePath: string, signal: AbortSignal): Promise<void> {
  let hasRustSidecar = false
  try {
    await resolveRustSidecarBinary()
    hasRustSidecar = true
  } catch {
    hasRustSidecar = false
  }
  if (hasRustSidecar) {
    const res = await getSharedRustKernel().verifyAuthenticode(filePath, AbortSignal.any([signal, AbortSignal.timeout(15000)]))
    if (!res.valid) {
      throw new Error('The downloaded Dev Tunnel CLI did not pass native signature verification.')
    }
    return
  }

  if (process.platform === 'win32') {
    const psExe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = '$s = Get-AuthenticodeSignature -LiteralPath $env:TC_DT_VERIFY_PATH; @{ Status = [string]$s.Status; Subject = [string]$s.SignerCertificate.Subject } | ConvertTo-Json -Compress'
    const result = await runBoundedProcess(
      psExe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { ...process.env, TC_DT_VERIFY_PATH: filePath },
      AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    )
    if (result.code !== 0 || !result.stdout) {
      throw new Error('Could not verify the Microsoft Authenticode signature of the downloaded Dev Tunnel CLI.')
    }
    let parsed: { Status?: unknown; Subject?: unknown }
    try {
      parsed = JSON.parse(result.stdout) as { Status?: unknown; Subject?: unknown }
    } catch {
      throw new Error('Invalid Authenticode verification response for the downloaded Dev Tunnel CLI.')
    }
    const status = typeof parsed.Status === 'string' ? parsed.Status : ''
    const subject = typeof parsed.Subject === 'string' ? parsed.Subject : ''
    if (status !== 'Valid' || !/^CN=Microsoft Corporation\s*,/i.test(subject)) {
      throw new Error('The downloaded Dev Tunnel CLI did not pass Microsoft Corporation signature verification.')
    }
    return
  }

  if (process.platform === 'darwin') {
    const verifyRes = await runBoundedProcess(
      '/usr/bin/codesign',
      ['--verify', '--deep', '--strict', filePath],
      process.env,
      AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    )
    const infoRes = await runBoundedProcess(
      '/usr/bin/codesign',
      ['-dv', filePath],
      process.env,
      AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    )
    const combined = `${infoRes.stdout}\n${infoRes.stderr}`
    if (verifyRes.code !== 0 || !combined.includes('TeamIdentifier=UBF8T346G9')) {
      throw new Error('The downloaded Dev Tunnel CLI did not pass Microsoft Apple code-signature verification.')
    }
  }
}

async function defaultExtractMacZip(zipPath: string, destDir: string, signal: AbortSignal): Promise<string> {
  await fsPromises.mkdir(destDir, { recursive: true })
  const res = await runBoundedProcess(
    '/usr/bin/ditto',
    ['-x', '-k', zipPath, destDir],
    process.env,
    AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  )
  if (res.code !== 0) throw new Error('Could not unpack the downloaded macOS Dev Tunnel archive.')
  const binary = join(destDir, 'devtunnel')
  await fsPromises.access(binary)
  return binary
}

export async function bootstrapManagedDevTunnelExecutable(
  managedBinDir: string,
  signal: AbortSignal,
  deps: DevTunnelBootstrapDeps = {},
): Promise<string> {
  const platform = deps.platform ?? process.platform
  const arch = deps.arch ?? process.arch
  const exeName = platform === 'win32' ? 'devtunnel.exe' : 'devtunnel'
  const finalPath = join(managedBinDir, exeName)

  try {
    await fsPromises.access(finalPath)
    return finalPath
  } catch {
    // Proceed with managed download.
  }

  const key = `${platform}:${arch}:${finalPath.toLowerCase()}`
  const existing = inFlightBootstraps.get(key)
  if (existing && !signal.aborted) {
    return existing
  }

  const work = (async () => {
    const fetchImpl = deps.fetchImpl ?? fetch
    const minBytes = deps.minBytes ?? MIN_BINARY_BYTES
    const maxBytes = deps.maxBytes ?? MAX_BINARY_BYTES
    const verifySignature = deps.verifySignature ?? verifyOfficialDevTunnelSignature
    const extractMacZip = deps.extractMacZip ?? defaultExtractMacZip

    await fsPromises.mkdir(managedBinDir, { recursive: true })
    const id = randomUUID()
    // Keep .exe suffix on Windows staging file so WinVerifyTrust PE SIP recognizes it prior to atomic rename.
    const stagingDownload = join(
      managedBinDir,
      platform === 'win32' ? `devtunnel.staging-${id}.exe` : platform === 'darwin' ? `devtunnel.staging-${id}.zip` : `devtunnel.staging-${id}.bin`,
    )
    const stagingExtractDir = platform === 'darwin' ? join(managedBinDir, `devtunnel.extract-${id}`) : undefined

    try {
      const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(120000)])
      const response = await openRedirectVerifiedResponse(officialDevTunnelDownloadUrl(platform, arch), fetchImpl, downloadSignal)
      const declaredLength = Number(response.headers.get('content-length') ?? '0')
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        try { await response.body?.cancel() } catch { /* ignore */ }
        throw new Error('Downloaded Dev Tunnel CLI exceeds the allowed size limit.')
      }

      const handle = await fsPromises.open(stagingDownload, 'wx', 0o700)
      let totalBytes = 0
      let headerChecked = false
      let headerBuffer = Buffer.alloc(0)
      try {
        const reader = response.body!.getReader()
        for (;;) {
          downloadSignal.throwIfAborted()
          const { done, value } = await reader.read()
          if (done) break
          if (!value?.byteLength) continue
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          totalBytes += chunk.byteLength
          if (totalBytes > maxBytes) {
            throw new Error('Downloaded Dev Tunnel CLI exceeds the allowed size limit.')
          }
          if (!headerChecked) {
            headerBuffer = Buffer.concat([headerBuffer, chunk.subarray(0, 8)])
            if (headerBuffer.length >= 4) {
              assertBinaryMagicHeader(headerBuffer, platform)
              headerChecked = true
            }
          }
          await handle.write(chunk)
        }
        if (!headerChecked) {
          assertBinaryMagicHeader(headerBuffer, platform)
        }
        if (totalBytes < minBytes) {
          throw new Error('Downloaded Dev Tunnel CLI is unexpectedly small or incomplete.')
        }
      } finally {
        await handle.close()
      }

      let verifiedCandidate = stagingDownload
      if (platform === 'darwin' && stagingExtractDir) {
        verifiedCandidate = await extractMacZip(stagingDownload, stagingExtractDir, downloadSignal)
      }

      await verifySignature(verifiedCandidate, downloadSignal)
      if (platform !== 'win32') {
        await fsPromises.chmod(verifiedCandidate, 0o755)
      }

      try {
        await fsPromises.rename(verifiedCandidate, finalPath)
      } catch (renameError) {
        // Another concurrent process may have placed finalPath while we verified.
        try {
          await fsPromises.access(finalPath)
          return finalPath
        } catch {
          throw renameError
        }
      }
      return finalPath
    } catch (error) {
      if (signal.aborted) {
        throw new Error('Dev Tunnel operation cancelled.')
      }
      throw error
    } finally {
      await fsPromises.rm(stagingDownload, { force: true }).catch(() => undefined)
      if (stagingExtractDir) {
        await fsPromises.rm(stagingExtractDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  })().finally(() => {
    if (inFlightBootstraps.get(key) === work) {
      inFlightBootstraps.delete(key)
    }
  })

  inFlightBootstraps.set(key, work)
  return work
}
