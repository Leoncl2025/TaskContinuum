// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  fetchLatestRelease,
  isNewer,
  LATEST_RELEASE_API,
  LATEST_RELEASE_METADATA_URL,
  parseLatestReleaseMetadata,
  parseRelease,
  stableReleaseTag,
  stableVersion,
} from '../src/main/updates/release'
import { createElectronInstaller, validateInstallerMetadata } from '../src/main/updates/updater'
import { createDesktopUpdateService } from '../src/main/updates'

const mock = vi.hoisted(() => {
  const listeners = new Map<string, Set<(value: never) => void>>()
  const updater = {
    checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), quitAndInstall: vi.fn(),
    on: vi.fn((event: string, callback: (value: never) => void) => {
      const set = listeners.get(event) ?? new Set()
      set.add(callback); listeners.set(event, set)
    }),
    removeListener: vi.fn((event: string, callback: (value: never) => void) => { listeners.get(event)?.delete(callback) }),
    autoDownload: true, autoInstallOnAppQuit: true, allowDowngrade: true, allowPrerelease: true,
    disableWebInstaller: false, disableDifferentialDownload: false,
    verifyUpdateCodeSignature: undefined as undefined | ((names: string[], path: string) => Promise<string | null>),
  }
  const constructor = vi.fn(function () { return updater })
  return { updater, constructor, listeners, launch: vi.fn<(file: string) => Promise<void>>(), quit: vi.fn() }
})
vi.mock('electron-updater', () => ({ NsisUpdater: mock.constructor }))
vi.mock('electron', () => ({ app: { quit: mock.quit } }))
vi.mock('../src/main/updates/installerLaunch', () => ({ launchNsisInstaller: mock.launch }))

function githubRelease() {
  return {
    tag_name: 'v0.2.0', name: 'Version 0.2.0', body: '<b>Release notes are plain data</b>',
    html_url: 'https://github.com/Leoncl2025/TaskContinuum/releases/tag/v0.2.0', draft: false, prerelease: false,
    assets: ['TaskContinuum-0.2.0-win-x64-setup.exe', 'latest.yml'].map(name => ({
      name, size: 100, browser_download_url: `https://github.com/Leoncl2025/TaskContinuum/releases/download/v0.2.0/${name}`,
    })),
  }
}
const release = parseRelease(githubRelease())
const payload = Buffer.from('installer bytes for validation')
const sha512 = createHash('sha512').update(payload).digest('base64')
const otherSha512 = createHash('sha512').update(Buffer.from('different bytes')).digest('base64')
const metadata = () => ({ version: '0.2.0', tag: 'v0.2.0', files: [{ url: release.installerName, sha512 }] })
function latestYml(version = '0.2.0', extra = '') {
  const installerName = `TaskContinuum-${version}-win-x64-setup.exe`
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${installerName}`,
    `    sha512: ${sha512}`,
    `    size: ${payload.length}`,
    `path: ${installerName}`,
    `sha512: ${sha512}`,
    "releaseDate: '2026-12-07T09:20:44.298Z'",
    ...(extra ? [extra] : []),
  ].join('\n') + '\n'
}
function mockStaticReleaseFetch(version = '0.2.0', yml = latestYml(version)) {
  const tag = `v${version}`
  const tagAssetUrl = `https://github.com/Leoncl2025/TaskContinuum/releases/download/${tag}/latest.yml`
  const cdnUrl = `https://release-assets.githubusercontent.com/github-production-release-asset/123/latest.yml?sig=test`
  return vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url === LATEST_RELEASE_METADATA_URL) {
      return { ok: false, status: 302, headers: new Headers({ location: tagAssetUrl }), text: async () => '' }
    }
    if (url === tagAssetUrl) {
      return { ok: false, status: 302, headers: new Headers({ location: cdnUrl }), text: async () => '' }
    }
    if (url === cdnUrl) {
      return { ok: true, status: 200, headers: new Headers({ 'content-length': String(Buffer.byteLength(yml, 'utf8')) }), text: async () => yml }
    }
    throw new Error(`Unexpected URL fetched: ${url}`)
  })
}
const paths: string[] = []
const directories: string[] = []
async function downloadedFile(bytes = payload) {
  const path = join(process.cwd(), `.updates-installer-test-${randomUUID()}.exe`)
  paths.push(path)
  await writeFile(path, bytes)
  return path
}
beforeEach(() => {
  vi.clearAllMocks()
  mock.listeners.clear()
  mock.updater.checkForUpdates.mockReset()
  mock.updater.downloadUpdate.mockReset()
  mock.updater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: metadata() })
  mock.launch.mockReset().mockResolvedValue(undefined)
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(paths.splice(0).map(path => rm(path, { force: true })))
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('stable GitHub releases', () => {
  it.each(['1.2.3', '0.0.0', '10.20.300'])('accepts strict stable version %s', version => { expect(stableVersion(version)).toBe(version) })
  it.each(['v1.2.3', '1.2', '01.2.3', '1.2.3-beta.1', '1.2.3+build', ' 1.2.3', '1.2.3 ', 'latest', '', null])('rejects non-stable version %s', version => {
    expect(() => stableVersion(version)).toThrow()
  })
  it('compares numeric version components', () => {
    expect(isNewer('0.10.0', '0.9.9')).toBe(true)
    expect(isNewer('0.2.0', '0.2.0')).toBe(false)
    expect(isNewer('0.1.9', '0.2.0')).toBe(false)
  })
  it('parses untrusted response into bounded plain release data', () => {
    expect(parseRelease(githubRelease())).toMatchObject({ version: '0.2.0', notes: '<b>Release notes are plain data</b>', hasInstaller: true })
    expect(parseRelease({ ...githubRelease(), body: 'x'.repeat(200_000) }).notes).toHaveLength(100_000)
    expect(parseRelease({ ...githubRelease(), assets: [] }).hasInstaller).toBe(false)
  })
  it('enforces strict vMAJOR.MINOR.PATCH release tags', () => {
    expect(stableReleaseTag('v0.2.0')).toEqual({ tag: 'v0.2.0', version: '0.2.0' })
    for (const invalid of ['0.2.0', 'v01.2.0', 'v0.2.0-beta.1', 'v0.2.0+1', 'v0.2', '', null]) {
      expect(() => stableReleaseTag(invalid)).toThrow()
    }
  })
  it.each([
    { draft: true }, { prerelease: true }, { tag_name: '0.2.0', html_url: 'https://github.com/Leoncl2025/TaskContinuum/releases/tag/0.2.0' },
    { tag_name: 'v0.2.0-beta.1' }, { tag_name: 'v00.2.0' },
    { html_url: 'https://evil.invalid' }, { assets: null }, { body: {} }, { name: [] },
  ])('rejects invalid release %j', override => {
    expect(() => parseRelease({ ...githubRelease(), ...override })).toThrow()
  })
  it.each([
    { name: '../installer.exe' }, { size: 0 }, { browser_download_url: 'https://evil.invalid/installer.exe' },
    { browser_download_url: 'https://github.com/Other/Repo/releases/download/v0.2.0/installer.exe' },
  ])('rejects invalid asset %j', override => {
    const input = githubRelease()
    input.assets[0] = { ...input.assets[0], ...override }
    expect(() => parseRelease(input)).toThrow()
  })
  it('rejects duplicate assets', () => {
    const input = githubRelease()
    input.assets.push(input.assets[0])
    expect(() => parseRelease(input)).toThrow()
  })
  it('reads static latest.yml first with zero GitHub REST calls and no ambient auth tokens', async () => {
    const prevGh = process.env.GH_TOKEN
    const prevGithub = process.env.GITHUB_TOKEN
    process.env.GH_TOKEN = 'gho_secret_must_not_be_sent'
    process.env.GITHUB_TOKEN = 'ghp_secret_must_not_be_sent'
    try {
      const yml = latestYml('0.2.6', "releaseName: 'Task Continuum v0.2.6'\nreleaseNotes: 'Static-first update check'")
      const fetcher = mockStaticReleaseFetch('0.2.6', yml)
      vi.stubGlobal('fetch', fetcher)

      const candidate = await fetchLatestRelease()
      expect(candidate).toEqual({
        version: '0.2.6',
        tag: 'v0.2.6',
        url: 'https://github.com/Leoncl2025/TaskContinuum/releases/tag/v0.2.6',
        installerName: 'TaskContinuum-0.2.6-win-x64-setup.exe',
        name: 'Task Continuum v0.2.6',
        notes: 'Static-first update check',
        hasInstaller: true,
      })

      const calledUrls = fetcher.mock.calls.map(([url]) => String(url))
      expect(calledUrls).not.toContain(LATEST_RELEASE_API)
      expect(calledUrls[0]).toBe(LATEST_RELEASE_METADATA_URL)
      for (const [, init] of fetcher.mock.calls as unknown as Array<[unknown, RequestInit]>) {
        expect(init).toMatchObject({ credentials: 'omit', redirect: 'manual' })
        const headers = new Headers(init?.headers)
        expect(headers.get('authorization')).toBeNull()
      }
    } finally {
      if (prevGh === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = prevGh
      if (prevGithub === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevGithub
    }
  })

  it('rejects untrusted redirects on both tag resolution and asset CDN hops without calling REST', async () => {
    const badTagLocations = [
      null,
      'http://github.com/Leoncl2025/TaskContinuum/releases/download/v0.2.0/latest.yml',
      'https://evil.invalid/Leoncl2025/TaskContinuum/releases/download/v0.2.0/latest.yml',
      'https://github.com:8443/Leoncl2025/TaskContinuum/releases/download/v0.2.0/latest.yml',
      'https://user@github.com/Leoncl2025/TaskContinuum/releases/download/v0.2.0/latest.yml',
      'https://github.com/OtherOwner/TaskContinuum/releases/download/v0.2.0/latest.yml',
      'https://github.com/Leoncl2025/TaskContinuum/releases/download/v0.2.0/other.yml',
      'https://github.com/Leoncl2025/TaskContinuum/releases/download/v0.2.0/latest.yml?token=1',
      'https://github.com/Leoncl2025/TaskContinuum/releases/download/v0.2.0/latest.yml#frag',
      'https://github.com/Leoncl2025/TaskContinuum/releases/download/0.2.0/latest.yml',
      'https://github.com/Leoncl2025/TaskContinuum/releases/download/v00.2.0/latest.yml',
      'https://github.com/Leoncl2025/TaskContinuum/releases/download/v0.2.0-beta.1/latest.yml',
      'https://github.com/Leoncl2025/TaskContinuum/releases/download/%2e%2e/latest.yml',
      'https://github.com/Leoncl2025/TaskContinuum/releases/download/%760.2.0/latest.yml',
    ]
    for (const location of badTagLocations) {
      const fetcher = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: location ? new Headers({ location }) : new Headers(),
      })
      vi.stubGlobal('fetch', fetcher)
      await expect(fetchLatestRelease()).rejects.toThrow()
      expect(fetcher).toHaveBeenCalledTimes(1)
    }

    // Direct 200 without GitHub tag redirect is rejected
    const direct200 = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, text: async () => latestYml('0.2.0') })
    vi.stubGlobal('fetch', direct200)
    await expect(fetchLatestRelease()).rejects.toThrow('redirect')
    expect(direct200).toHaveBeenCalledTimes(1)

    // Untrusted CDN redirect hosts / protocols / cross-repo bounce
    const validHop0 = {
      ok: false,
      status: 302,
      headers: new Headers({ location: 'https://github.com/Leoncl2025/TaskContinuum/releases/download/v0.2.0/latest.yml' }),
    }
    const badAssetLocations = [
      null,
      'https://evil.invalid/latest.yml',
      'http://release-assets.githubusercontent.com/latest.yml',
      'https://release-assets.githubusercontent.com:8443/latest.yml',
      'https://github.com/OtherOwner/Repo/releases/download/v0.2.0/latest.yml',
      'https://release-assets.githubusercontent.com/latest.yml#frag',
    ]
    for (const assetLocation of badAssetLocations) {
      const fetcher = vi.fn()
        .mockResolvedValueOnce(validHop0)
        .mockResolvedValueOnce({
          ok: false,
          status: 302,
          headers: assetLocation ? new Headers({ location: assetLocation }) : new Headers(),
        })
      vi.stubGlobal('fetch', fetcher)
      await expect(fetchLatestRelease()).rejects.toThrow()
      expect(fetcher.mock.calls.map(([u]) => String(u))).not.toContain(LATEST_RELEASE_API)
    }

    // Too many CDN redirect hops (> 3)
    const loopFetcher = vi.fn()
      .mockResolvedValueOnce(validHop0)
      .mockResolvedValue({
        ok: false,
        status: 302,
        headers: new Headers({ location: 'https://objects.githubusercontent.com/hop/latest.yml' }),
      })
    vi.stubGlobal('fetch', loopFetcher)
    await expect(fetchLatestRelease()).rejects.toThrow('Too many release asset redirects')
    expect(loopFetcher.mock.calls.map(([u]) => String(u))).not.toContain(LATEST_RELEASE_API)
  })

  it('rejects tag, version, YAML, size, and installer metadata mismatches without falling back to REST', async () => {
    const badMetadataSamples = [
      // Version vs tag mismatch
      latestYml('0.2.1'),
      latestYml('0.2.0').replace('version: 0.2.0', 'version: 0.2.0-beta.1'),
      // Malformed / duplicate / anchored YAML
      'version: [',
      `${latestYml('0.2.0')}version: 0.2.0\n`,
      latestYml('0.2.0').replace('version: 0.2.0', 'version: &v 0.2.0').replace('releaseDate:', 'extra: *v\nreleaseDate:'),
      latestYml('0.2.0').replace('version: 0.2.0', 'version: &v 0.2.0'),
      '[]',
      'null',
      // Wrong path / ZIP / traversal / foreign URL / multiple files / missing files / web-installer packages
      latestYml('0.2.0').replace('path: TaskContinuum-0.2.0-win-x64-setup.exe', 'path: TaskContinuum-0.2.0-win-x64.zip'),
      latestYml('0.2.0').replace('url: TaskContinuum-0.2.0-win-x64-setup.exe', 'url: ../TaskContinuum-0.2.0-win-x64-setup.exe'),
      latestYml('0.2.0').replace('url: TaskContinuum-0.2.0-win-x64-setup.exe', 'url: https://evil.invalid/setup.exe'),
      latestYml('0.2.0', 'packages: {}'),
      latestYml('0.2.0', 'unexpectedField: true'),
      latestYml('0.2.0').replace(`size: ${payload.length}`, 'size: 0'),
      latestYml('0.2.0').replace(`sha512: ${sha512}`, `sha512: ${otherSha512}`),
      latestYml('0.2.0').replaceAll(sha512, 'not-a-valid-sha512'),
    ]
    for (const invalidYml of badMetadataSamples) {
      expect(() => parseLatestReleaseMetadata(invalidYml, 'v0.2.0')).toThrow()
      const fetcher = mockStaticReleaseFetch('0.2.0', invalidYml)
      vi.stubGlobal('fetch', fetcher)
      await expect(fetchLatestRelease()).rejects.toThrow()
      expect(fetcher.mock.calls.map(([u]) => String(u))).not.toContain(LATEST_RELEASE_API)
    }

    // Oversized streamed metadata (> 64 KiB) is aborted before buffering unbounded bytes
    const hugeChunk = new Uint8Array(70_000).fill(0x61)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(hugeChunk)
        controller.close()
      },
    })
    const oversizedFetcher = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ location: 'https://github.com/Leoncl2025/TaskContinuum/releases/download/v0.2.0/latest.yml' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: stream,
        text: async () => 'x'.repeat(70_000),
      })
    vi.stubGlobal('fetch', oversizedFetcher)
    await expect(fetchLatestRelease()).rejects.toThrow('too large')
    expect(oversizedFetcher.mock.calls.map(([u]) => String(u))).not.toContain(LATEST_RELEASE_API)
  })

  it('uses REST only as fallback on static HTTP/network failure and reports clear error, timeout, and cancellation results', async () => {
    // 1. Static HTTP 404 (e.g. manual-only release without latest.yml) -> REST fallback succeeds with matching tag
    const manualRelease = { ...githubRelease(), assets: [] }
    const fallbackSuccess = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ location: 'https://github.com/Leoncl2025/TaskContinuum/releases/download/v0.2.0/latest.yml' }),
      })
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify(manualRelease) })
    vi.stubGlobal('fetch', fallbackSuccess)
    expect(await fetchLatestRelease()).toMatchObject({ version: '0.2.0', tag: 'v0.2.0', hasInstaller: false })
    expect(fallbackSuccess).toHaveBeenLastCalledWith(
      LATEST_RELEASE_API,
      expect.objectContaining({ redirect: 'error', credentials: 'omit', headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } }),
    )

    // 2. Mismatched fallback tag vs redirect tag is rejected
    const fallbackTagMismatch = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 302,
        headers: new Headers({ location: 'https://github.com/Leoncl2025/TaskContinuum/releases/download/v0.2.0/latest.yml' }),
      })
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ...githubRelease(),
          tag_name: 'v0.2.1',
          html_url: 'https://github.com/Leoncl2025/TaskContinuum/releases/tag/v0.2.1',
          assets: [],
        }),
      })
    vi.stubGlobal('fetch', fallbackTagMismatch)
    await expect(fetchLatestRelease()).rejects.toThrow('Fallback release tag does not match')

    // 3. Static HTTP 503 + REST HTTP 403 rate limit -> clear combined HTTP status error
    const bothHttpFail = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: false, status: 403 })
    vi.stubGlobal('fetch', bothHttpFail)
    await expect(fetchLatestRelease()).rejects.toThrow('Release check failed (HTTP 503; fallback HTTP 403). Please try again later.')

    // 4. Static network error + REST network error -> clear network error
    const bothNetFail = vi.fn()
      .mockRejectedValueOnce(new Error('DNS lookup failed'))
      .mockRejectedValueOnce(new Error('DNS lookup failed'))
    vi.stubGlobal('fetch', bothNetFail)
    await expect(fetchLatestRelease()).rejects.toThrow('Release check failed (DNS lookup failed). Please try again later.')

    // 5. Caller cancellation -> clear message, zero REST calls
    const abortController = new AbortController()
    const cancelFetcher = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    }))
    vi.stubGlobal('fetch', cancelFetcher)
    const cancelling = fetchLatestRelease(abortController.signal)
    abortController.abort()
    await expect(cancelling).rejects.toThrow('Release check was cancelled.')
    expect(cancelFetcher).toHaveBeenCalledTimes(1)

    // 6. 30-second timeout -> clear timeout message, zero REST calls
    vi.useFakeTimers()
    try {
      const timeoutFetcher = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Timed out', 'TimeoutError')), { once: true })
      }))
      vi.stubGlobal('fetch', timeoutFetcher)
      const timingOut = fetchLatestRelease()
      const expectation = expect(timingOut).rejects.toThrow('Release check timed out. Please try again later.')
      await vi.advanceTimersByTimeAsync(30_000)
      await expectation
      expect(timeoutFetcher).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('real Electron installer adapter', () => {
  it('uses fixed public feed and disables automatic download, quit installation, downgrade and prerelease', () => {
    createElectronInstaller(['Publisher'])
    expect(mock.constructor).toHaveBeenCalledWith({ provider: 'github', owner: 'Leoncl2025', repo: 'TaskContinuum', private: false })
    expect(mock.updater).toMatchObject({
      autoDownload: false, autoInstallOnAppQuit: false, allowDowngrade: false,
      allowPrerelease: false, disableWebInstaller: true, disableDifferentialDownload: true,
    })
    expect(mock.updater.checkForUpdates).not.toHaveBeenCalled()
    expect(mock.updater.quitAndInstall).not.toHaveBeenCalled()
    expect(() => createElectronInstaller([])).not.toThrow()
    expect(() => createElectronInstaller([''])).toThrow()
  })
  it('downloads and installs unsigned packages without invoking Windows signature verification', async () => {
    const path = await downloadedFile()
    mock.updater.downloadUpdate.mockResolvedValue([path])
    const verify = vi.fn(async () => { throw new Error('Windows signing must not be required for this installation.') })
    const installer = createElectronInstaller([], verify)
    try {
      await expect(mock.updater.verifyUpdateCodeSignature!([], path)).resolves.toBeNull()
      await installer.download(release, () => {})
      await installer.install()
      expect(verify).not.toHaveBeenCalled()
      expect(mock.launch).toHaveBeenCalledExactlyOnceWith(path)
      expect(mock.quit).toHaveBeenCalledOnce()
    } finally { installer.close() }
  })
  it('wires a real unsigned NSIS distribution through static latest.yml, automatic download, and explicit restart', async () => {
    const directory = await mkdtemp(join(process.cwd(), '.updates-unsigned-nsis-'))
    directories.push(directory)
    await mkdir(join(directory, 'resources'))
    await writeFile(join(directory, 'taskcontinuum-install.json'), JSON.stringify({
      schemaVersion: 1, distribution: 'nsis', appId: 'com.leoncl2025.taskcontinuum',
    }))
    const path = await downloadedFile()
    mock.updater.downloadUpdate.mockResolvedValue([path])
    const fetcher = mockStaticReleaseFetch('0.2.0')
    vi.stubGlobal('fetch', fetcher)
    const prepareInstall = vi.fn(async (install: () => Promise<void>) => { await install() })
    const service = await createDesktopUpdateService({
      currentVersion: '0.1.1', isPackaged: true, platform: 'win32', arch: 'x64',
      execPath: join(directory, 'TaskContinuum.exe'), resourcesPath: join(directory, 'resources'),
      userData: join(directory, 'profile'), openExternal: async () => {}, install: prepareInstall,
    })
    try {
      expect(service.state()).toMatchObject({ distribution: 'nsis', canInstall: true, autoCheck: true })
      expect(await service.check()).toMatchObject({ phase: 'downloaded', canInstall: true, progress: 100 })
      expect(fetcher.mock.calls.map(([u]) => String(u))).not.toContain(LATEST_RELEASE_API)
      expect(mock.launch).not.toHaveBeenCalled()
      await service.install()
      expect(prepareInstall).toHaveBeenCalledOnce()
      expect(mock.launch).toHaveBeenCalledExactlyOnceWith(path)
      expect(mock.quit).toHaveBeenCalledOnce()
    } finally { service.close() }
  })
  it('forbids automatic download or installation in development builds while still checking static latest.yml on request', async () => {
    const directory = await mkdtemp(join(process.cwd(), '.updates-dev-build-'))
    directories.push(directory)
    const fetcher = mockStaticReleaseFetch('0.2.0')
    vi.stubGlobal('fetch', fetcher)
    const prepareInstall = vi.fn(async (install: () => Promise<void>) => { await install() })
    const service = await createDesktopUpdateService({
      currentVersion: '0.1.1', isPackaged: false, platform: 'win32', arch: 'x64',
      execPath: join(directory, 'electron.exe'), resourcesPath: join(directory, 'resources'),
      userData: join(directory, 'profile'), openExternal: async () => {}, install: prepareInstall,
    })
    try {
      expect(service.state()).toMatchObject({ distribution: 'development', canInstall: false })
      expect(mock.constructor).not.toHaveBeenCalled()
      expect(await service.check()).toMatchObject({
        phase: 'available',
        distribution: 'development',
        canInstall: false,
        release: { version: '0.2.0', url: 'https://github.com/Leoncl2025/TaskContinuum/releases/tag/v0.2.0' },
      })
      expect(fetcher.mock.calls.map(([u]) => String(u))).not.toContain(LATEST_RELEASE_API)
      expect(mock.updater.downloadUpdate).not.toHaveBeenCalled()
      await expect(service.download()).rejects.toThrow()
      await expect(service.install()).rejects.toThrow()
      expect(prepareInstall).not.toHaveBeenCalled()
      expect(mock.launch).not.toHaveBeenCalled()
    } finally { service.close() }
  })
  it.each([
    { version: '0.3.0' }, { version: '0.1.0' }, { version: '0.2.0-beta.1' }, { tag: '0.2.0' },
    { files: [] }, { files: [{ url: 'https://evil.invalid/setup.exe', sha512 }] },
    { files: [{ url: '../setup.exe', sha512 }] },
    { files: [{ url: release.installerName, sha512: 'missing' }] },
    { packages: {} },
  ])('rejects metadata race/unsafe data %j before download', async override => {
    const info = { ...metadata(), ...override }
    expect(() => validateInstallerMetadata(info, release)).toThrow()
    mock.updater.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: info })
    const installer = createElectronInstaller(['Publisher'], vi.fn(async () => {}))
    await expect(installer.download(release, () => {})).rejects.toThrow()
    expect(mock.updater.downloadUpdate).not.toHaveBeenCalled()
    await expect(installer.install()).rejects.toThrow('No verified')
    installer.close()
  })
  it('rechecks checksum and signature for cached files and again immediately before install', async () => {
    const path = await downloadedFile()
    mock.updater.downloadUpdate.mockResolvedValue([path])
    const verify = vi.fn(async () => {})
    const installer = createElectronInstaller(['Publisher'], verify)
    await installer.download(release, () => {})
    expect(verify).toHaveBeenCalledWith(path, ['Publisher'])
    expect(mock.updater.quitAndInstall).not.toHaveBeenCalled()
    await installer.install()
    expect(verify).toHaveBeenCalledTimes(2)
    expect(mock.launch).toHaveBeenCalledExactlyOnceWith(path)
    expect(mock.quit).toHaveBeenCalledOnce()
    expect(mock.updater.quitAndInstall).not.toHaveBeenCalled()
    await expect(installer.install()).rejects.toThrow()
    installer.close()
  })
  it.each([{ publishers: [] }, { publishers: ['Publisher'] }])('rejects checksum corruption and retries with publishers $publishers', async ({ publishers }) => {
    const path = await downloadedFile(Buffer.from('corrupted'))
    mock.updater.downloadUpdate.mockResolvedValue([path])
    const verify = vi.fn(async () => {})
    const installer = createElectronInstaller(publishers, verify)
    await expect(installer.download(release, () => {})).rejects.toThrow('checksum')
    expect(verify).not.toHaveBeenCalled()
    await expect(installer.install()).rejects.toThrow()
    await writeFile(path, payload)
    await installer.download(release, () => {})
    await installer.install()
    expect(mock.launch).toHaveBeenCalledTimes(1)
    expect(mock.quit).toHaveBeenCalledOnce()
    installer.close()
  })
  it('rejects invalid publisher and unavailable signature verification without a bypass', async () => {
    const path = await downloadedFile()
    mock.updater.downloadUpdate.mockResolvedValue([path])
    const verify = vi.fn(async () => { throw new Error('Untrusted publisher') })
    const installer = createElectronInstaller(['Publisher'], verify)
    await expect(mock.updater.verifyUpdateCodeSignature!([], path)).rejects.toThrow('Untrusted publisher')
    await expect(installer.download(release, () => {})).rejects.toThrow('Untrusted publisher')
    await expect(installer.install()).rejects.toThrow()
    expect(mock.updater.quitAndInstall).not.toHaveBeenCalled()
    installer.close()
  })

  it('does not quit on asynchronous installer launch failure', async () => {
    const path = await downloadedFile()
    mock.updater.downloadUpdate.mockResolvedValue([path])
    mock.launch.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      queueMicrotask(() => reject(Object.assign(new Error('Installer launch denied'), { code: 'EPERM' })))
    }))
    const installer = createElectronInstaller(['Publisher'], async () => {})
    await installer.download(release, () => {})
    await expect(installer.install()).rejects.toThrow('Installer launch denied')
    expect(mock.quit).not.toHaveBeenCalled()
    expect(mock.updater.quitAndInstall).not.toHaveBeenCalled()
    installer.close()
  })

  it('waits for successful installer launch before quitting', async () => {
    const path = await downloadedFile()
    mock.updater.downloadUpdate.mockResolvedValue([path])
    let finish = () => {}
    mock.launch.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve }))
    const installer = createElectronInstaller(['Publisher'], async () => {})
    await installer.download(release, () => {})
    const installing = installer.install()
    await vi.waitFor(() => expect(mock.launch).toHaveBeenCalledOnce())
    expect(mock.quit).not.toHaveBeenCalled()
    finish()
    await installing
    expect(mock.quit).toHaveBeenCalledOnce()
    installer.close()
  })
  it.each([{ publishers: [] }, { publishers: ['Publisher'] }])('rejects pre-install tampering with publishers $publishers', async ({ publishers }) => {
    const path = await downloadedFile()
    mock.updater.downloadUpdate.mockResolvedValue([path])
    const installer = createElectronInstaller(publishers, async () => {})
    await installer.download(release, () => {})
    await writeFile(path, 'changed')
    await expect(installer.install()).rejects.toThrow('checksum')
    expect(mock.updater.quitAndInstall).not.toHaveBeenCalled()
    installer.close()
  })
  it('does not expose stale installer after a later network failure', async () => {
    const path = await downloadedFile()
    mock.updater.downloadUpdate.mockResolvedValue([path])
    const installer = createElectronInstaller(['Publisher'], async () => {})
    await installer.download(release, () => {})
    mock.updater.checkForUpdates.mockRejectedValueOnce(new Error('Network disconnected'))
    await expect(installer.download(release, () => {})).rejects.toThrow('Network disconnected')
    await expect(installer.install()).rejects.toThrow()
    installer.close()
  })
  it('removes progress listeners after errors and never installs on close', async () => {
    mock.updater.downloadUpdate.mockRejectedValue(new Error('Download failed'))
    const installer = createElectronInstaller(['Publisher'], async () => {})
    await expect(installer.download(release, () => {})).rejects.toThrow('Download failed')
    expect(mock.listeners.get('download-progress')?.size).toBe(0)
    installer.close()
    expect(mock.updater.quitAndInstall).not.toHaveBeenCalled()
  })
})
