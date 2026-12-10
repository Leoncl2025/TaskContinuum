// @vitest-environment node
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { access } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DevTunnelCli, parseDevTunnelJson, resolveDevTunnelExecutable, runDevTunnelJson } from '../src/main/devTunnel/cli'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
vi.mock('node:fs/promises', () => ({ access: vi.fn(async () => {}) }))

function cliResponse(output: string, code = 0) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() })
  vi.mocked(spawn).mockImplementationOnce(() => {
    queueMicrotask(() => { child.stdout.end(output); child.stderr.end('private diagnostic fixture'); child.emit('close', code) })
    return child as unknown as ReturnType<typeof spawn>
  })
  return child
}

afterEach(() => { vi.clearAllMocks() })

describe('Dev Tunnel CLI process policy', () => {
  it('allows an interactive Windows sign-in window without exposing authentication output', async () => {
    cliResponse('private authentication output fixture')
    const cli = new DevTunnelCli()
    await expect(cli.login(new AbortController().signal)).resolves.toBeUndefined()
    if (process.platform === 'win32') expect(spawn).toHaveBeenCalledWith(expect.stringMatching(/cmd\.exe$/), ['/d', '/v:off', '/s', '/c', expect.stringMatching(/^start "Task Continuum Microsoft sign-in" \/wait "[^"\r\n%!&|<>^]+devtunnel\.exe" user login --entra --use-browser-auth --json$/)], expect.objectContaining({ windowsHide: true, windowsVerbatimArguments: true, shell: false, stdio: 'ignore' }))
    else expect(spawn).toHaveBeenCalledWith(expect.any(String), ['user', 'login', '--entra', '--use-browser-auth', '--json'], expect.objectContaining({ shell: false, stdio: ['ignore', 'pipe', 'pipe'] }))
  })

  it('keeps non-interactive status commands hidden and returns only their structured result', async () => {
    cliResponse('{"status":"Not logged in"}')
    await expect(new DevTunnelCli().status()).resolves.toEqual({ installed: true })
    expect(spawn).toHaveBeenCalledWith(expect.any(String), ['user', 'show', '--json'], expect.objectContaining({ windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] }))
  })

  it('reports a sign-in failure without returning private CLI diagnostics', async () => {
    cliResponse('private authentication output fixture', 1)
    await expect(new DevTunnelCli().login(new AbortController().signal)).rejects.toThrow('Microsoft sign-in did not complete. Complete the account window, or sign in with the official Dev Tunnel CLI and refresh.')
  })

  it('does not launch a cancelled authentication attempt', async () => {
    const abort = new AbortController()
    abort.abort()
    await expect(runDevTunnelJson(['user', 'login', '--entra', '--use-browser-auth', '--json'], abort.signal)).rejects.toThrow()
    expect(spawn).not.toHaveBeenCalled()
  })

  it.runIf(process.platform === 'win32')('cancels only the spawned sign-in process tree', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 12345, kill: vi.fn() })
    const cleanup = new EventEmitter()
    vi.mocked(spawn).mockImplementationOnce(() => child as unknown as ReturnType<typeof spawn>)
    vi.mocked(spawn).mockImplementationOnce(() => {
      queueMicrotask(() => { child.emit('close', 1); cleanup.emit('close', 0) })
      return cleanup as unknown as ReturnType<typeof spawn>
    })
    const abort = new AbortController()
    const pending = new DevTunnelCli().login(abort.signal)
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce())
    abort.abort()
    await expect(pending).rejects.toThrow('Dev Tunnel operation cancelled.')
    expect(spawn).toHaveBeenNthCalledWith(2, expect.stringMatching(/taskkill\.exe$/), ['/PID', '12345', '/T', '/F'], expect.objectContaining({ windowsHide: true, shell: false, stdio: 'ignore' }))
    expect(child.kill).not.toHaveBeenCalled()
  })

  it.runIf(process.platform === 'win32')('rejects command expansion characters in the executable path', async () => {
    vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\invalid%name\\AppData\\Local')
    try {
      await expect(new DevTunnelCli().login(new AbortController().signal)).rejects.toThrow('standard location')
      expect(spawn).not.toHaveBeenCalled()
    } finally { vi.unstubAllEnvs() }
  })

  it('parses structured JSON preceded by arbitrary CLI banners (welcome, version upgrade warnings, CRLF)', () => {
    const banner = [
      'You are using an older version of the devtunnel CLI. Please upgrade to the latest version.',
      '- Direct download: https://aka.ms/TunnelsCliDownload/win-x64',
      '{\r',
      '  "status": "Logged in",\r',
      '  "provider": "microsoft"\r',
      '}',
    ].join('\r\n')
    expect(parseDevTunnelJson(banner)).toEqual({ status: 'Logged in', provider: 'microsoft' })
  })

  it.runIf(process.platform === 'win32')('discovers a newly installed devtunnel.exe from live Windows Registry Path when stale process.env.PATH lacks it', async () => {
    vi.stubEnv('PATH', 'C:\\Windows\\System32')
    vi.stubEnv('USERPROFILE', 'C:\\Users\\tester')
    vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\tester\\AppData\\Local')
    const expectedExe = 'C:\\Users\\tester\\custom-devtunnel-dir\\devtunnel.exe'
    vi.mocked(access).mockImplementation(async (candidate) => {
      if (String(candidate).toLowerCase() === expectedExe.toLowerCase()) return
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    })
    // Mock HKCU and HKLM reg.exe queries: HKCU returns newly added %USERPROFILE%\custom-devtunnel-dir!
    vi.mocked(spawn).mockImplementation((_cmd, args) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() })
      const regKey = Array.isArray(args) ? String(args[1] ?? '') : ''
      queueMicrotask(() => {
        if (regKey === 'HKCU\\Environment') {
          child.stdout.end('\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\custom-devtunnel-dir;C:\\Other\r\n\r\n')
          child.emit('close', 0)
        } else {
          child.stdout.end('')
          child.emit('close', 1)
        }
      })
      return child as unknown as ReturnType<typeof spawn>
    })
    try {
      await expect(resolveDevTunnelExecutable()).resolves.toBe(expectedExe)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('caches unexpired Dev Tunnel JWT tokens in memory, deduplicates concurrent lookups, and refreshes near expiry or on logout', async () => {
    const makeJwt = (expSec: number, tag: string) => {
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({ exp: expSec, tag })).toString('base64url')
      return `${header}.${payload}.sig`
    }

    let nowMs = 1_700_000_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    try {
      const sig = AbortSignal.timeout(5000)
      let calls = 0
      let loggedIn = true
      let currentExpSec = Math.floor((nowMs + 60 * 60_000) / 1000) // +60m
      const cli = new DevTunnelCli(async (args) => {
        if (args[0] === 'user' && args[1] === 'show') {
          return loggedIn
            ? { status: 'Logged in', provider: 'microsoft', username: 'user@example.com', tenantId: 't1', objectId: 'o1' }
            : { status: 'Not logged in' }
        }
        calls++
        await new Promise((r) => setTimeout(r, 10))
        return { token: makeJwt(currentExpSec, `tok-${calls}`) }
      })

      // 1. Two concurrent token() calls for the same tunnel+scope share one CLI invocation:
      const [firstA, firstB] = await Promise.all([
        cli.token('fast-tunnel.usw2', 'connect', sig),
        cli.token('fast-tunnel.usw2', 'connect', sig),
      ])
      expect(firstA).toBe(firstB)
      expect(calls).toBe(1)

      // 2. Subsequent call 30 minutes later hits memory cache in 0 subprocesses:
      nowMs += 30 * 60_000
      const cached = await cli.token('fast-tunnel.usw2', 'connect', sig)
      expect(cached).toBe(firstA)
      expect(calls).toBe(1)

      // 3. Within the 5-minute expiry safety buffer (+56m elapsed of 60m), refreshes automatically:
      nowMs += 26 * 60_000
      currentExpSec = Math.floor((nowMs + 60 * 60_000) / 1000)
      const refreshedNearExpiry = await cli.token('fast-tunnel.usw2', 'connect', sig)
      expect(refreshedNearExpiry).not.toBe(firstA)
      expect(calls).toBe(2)

      // 4. forceRefresh bypasses cache (e.g. tunnel SDK token-refresh callback or 401 retry):
      const forced = await cli.token('fast-tunnel.usw2', 'connect', sig, true)
      expect(forced).not.toBe(refreshedNearExpiry)
      expect(calls).toBe(3)

      // 5. Signed-out status() or invalidateTokens() evicts cached tokens immediately:
      loggedIn = false
      await cli.status(sig)
      const afterSignOut = await cli.token('fast-tunnel.usw2', 'connect', sig)
      expect(afterSignOut).not.toBe(forced)
      expect(calls).toBe(4)
    } finally {
      nowSpy.mockRestore()
    }
  })
})