import semver from 'semver'
import { isAlias, isCollection, isScalar, parseDocument, visit } from 'yaml'
import type { UpdateRelease } from '../../shared/updates'

export const RELEASE_REPOSITORY = 'Leoncl2025/TaskContinuum'
export const RELEASES_URL = `https://github.com/${RELEASE_REPOSITORY}/releases`
export const LATEST_RELEASE_METADATA_URL = `${RELEASES_URL}/latest/download/latest.yml`
export const LATEST_RELEASE_API = `https://api.github.com/repos/${RELEASE_REPOSITORY}/releases/latest`

const RELEASE_CHECK_TIMEOUT_MS = 30_000
const MAX_METADATA_BYTES = 65_536
const MAX_REST_RESPONSE_BYTES = 2_000_000
const MAX_ASSET_REDIRECT_HOPS = 3

const TRUSTED_CDN_HOSTS = new Set([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])

const ALLOWED_METADATA_KEYS = new Set([
  'version',
  'files',
  'path',
  'sha512',
  'size',
  'releaseDate',
  'releaseName',
  'releaseNotes',
])

const ALLOWED_FILE_KEYS = new Set([
  'url',
  'sha512',
  'size',
  'blockMapSize',
  'isAdminRightsRequired',
])

class ReleaseValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReleaseValidationError'
  }
}

class StaticUnavailableError extends Error {
  readonly status?: number
  readonly causeError?: unknown
  readonly expectedTag?: string

  constructor(status?: number, causeError?: unknown, expectedTag?: string) {
    super(status !== undefined ? `Static release check failed (HTTP ${status}).` : 'Static release check failed.')
    this.name = 'StaticUnavailableError'
    this.status = status
    this.causeError = causeError
    this.expectedTag = expectedTag
  }
}

export interface ReleaseCandidate extends UpdateRelease {
  tag: string
  installerName: string
  hasInstaller: boolean
}

export function stableVersion(value: unknown): string {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value) || semver.valid(value) !== value) {
    throw new ReleaseValidationError('Only strict stable semantic versions are supported.')
  }
  return value
}

export function stableReleaseTag(value: unknown): { tag: string; version: string } {
  if (typeof value !== 'string' || !value.startsWith('v')) {
    throw new ReleaseValidationError('Release tag must start with v and a strict stable semantic version.')
  }
  const version = stableVersion(value.slice(1))
  return { tag: value, version }
}

export function isNewer(version: string, current: string): boolean {
  return semver.gt(stableVersion(version), stableVersion(current))
}

export function releaseUrl(tag: string): string {
  stableReleaseTag(tag)
  return `${RELEASES_URL}/tag/${tag}`
}

function isValidSha512Base64(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9+/]{86}==$/.test(value) &&
    Buffer.from(value, 'base64').length === 64
  )
}

export function parseLatestReleaseMetadata(ymlText: string, tag: string): ReleaseCandidate {
  const { version } = stableReleaseTag(tag)
  const url = releaseUrl(tag)
  if (typeof ymlText !== 'string' || Buffer.byteLength(ymlText, 'utf8') > MAX_METADATA_BYTES) {
    throw new ReleaseValidationError('Release metadata is too large.')
  }
  const document = parseDocument(ymlText, { uniqueKeys: true, strict: true })
  if (document.errors.length > 0) {
    throw new ReleaseValidationError('Invalid release metadata YAML.')
  }
  visit(document, (_key, node) => {
    if (isAlias(node) || ((isScalar(node) || isCollection(node)) && node.anchor)) {
      throw new ReleaseValidationError('YAML anchors and aliases are not allowed in release metadata.')
    }
  })
  let raw: unknown
  try {
    raw = document.toJS({ maxAliasCount: 0 })
  } catch {
    throw new ReleaseValidationError('Invalid release metadata structure.')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ReleaseValidationError('Invalid release metadata object.')
  }
  const metadata = raw as Record<string, unknown>
  if (metadata.packages != null || Object.keys(metadata).some(key => !ALLOWED_METADATA_KEYS.has(key))) {
    throw new ReleaseValidationError('Unexpected fields in release metadata.')
  }
  if (typeof metadata.version !== 'string' || stableVersion(metadata.version) !== version) {
    throw new ReleaseValidationError('Release metadata version does not match release tag.')
  }
  const installerName = `TaskContinuum-${version}-win-x64-setup.exe`
  if (metadata.path !== installerName) {
    throw new ReleaseValidationError('Release metadata path does not match expected installer.')
  }
  if (!Array.isArray(metadata.files) || metadata.files.length !== 1) {
    throw new ReleaseValidationError('Expected a single full Windows installer in release metadata.')
  }
  const fileEntry = metadata.files[0]
  if (!fileEntry || typeof fileEntry !== 'object' || Array.isArray(fileEntry)) {
    throw new ReleaseValidationError('Invalid installer file entry in release metadata.')
  }
  const file = fileEntry as Record<string, unknown>
  if (Object.keys(file).some(key => !ALLOWED_FILE_KEYS.has(key))) {
    throw new ReleaseValidationError('Unexpected installer file fields in release metadata.')
  }
  if (file.url !== installerName) {
    throw new ReleaseValidationError('Invalid installer filename in release metadata.')
  }
  if (!isValidSha512Base64(file.sha512) || metadata.sha512 !== file.sha512) {
    throw new ReleaseValidationError('Invalid or mismatched installer SHA-512 checksum in release metadata.')
  }
  if (typeof file.size !== 'number' || !Number.isSafeInteger(file.size) || file.size <= 0) {
    throw new ReleaseValidationError('Invalid installer size in release metadata.')
  }
  if (metadata.size !== undefined && metadata.size !== file.size) {
    throw new ReleaseValidationError('Mismatched installer size in release metadata.')
  }
  if (
    file.blockMapSize !== undefined &&
    (typeof file.blockMapSize !== 'number' || !Number.isSafeInteger(file.blockMapSize) || file.blockMapSize <= 0)
  ) {
    throw new ReleaseValidationError('Invalid blockmap size in release metadata.')
  }
  if (file.isAdminRightsRequired !== undefined && typeof file.isAdminRightsRequired !== 'boolean') {
    throw new ReleaseValidationError('Invalid installer rights flag in release metadata.')
  }
  if (metadata.releaseDate !== undefined && typeof metadata.releaseDate !== 'string') {
    throw new ReleaseValidationError('Invalid release date in release metadata.')
  }
  if (metadata.releaseName !== undefined && typeof metadata.releaseName !== 'string') {
    throw new ReleaseValidationError('Invalid release name in release metadata.')
  }
  if (metadata.releaseNotes !== undefined && typeof metadata.releaseNotes !== 'string') {
    throw new ReleaseValidationError('Invalid release notes in release metadata.')
  }
  return {
    version,
    tag,
    url,
    installerName,
    name: typeof metadata.releaseName === 'string' && metadata.releaseName.trim().length > 0
      ? metadata.releaseName.slice(0, 500)
      : tag,
    notes: typeof metadata.releaseNotes === 'string' ? metadata.releaseNotes.slice(0, 100_000) : '',
    hasInstaller: true,
  }
}

export function parseRelease(input: unknown): ReleaseCandidate {
  if (!input || typeof input !== 'object') throw new ReleaseValidationError('Invalid GitHub release response.')
  const value = input as Record<string, unknown>
  if (value.draft !== false || value.prerelease !== false || typeof value.tag_name !== 'string') {
    throw new ReleaseValidationError('The release is not a published stable release.')
  }
  const { tag, version } = stableReleaseTag(value.tag_name)
  const url = releaseUrl(tag)
  if (value.html_url !== url || !Array.isArray(value.assets)) throw new ReleaseValidationError('Invalid release URL or assets.')
  const installerName = `TaskContinuum-${version}-win-x64-setup.exe`
  const names = new Set<string>()
  for (const asset of value.assets) {
    if (!asset || typeof asset !== 'object' || typeof asset.name !== 'string' || names.has(asset.name) ||
        asset.browser_download_url !== `https://github.com/${RELEASE_REPOSITORY}/releases/download/${tag}/${asset.name}` ||
        !/^[A-Za-z0-9._-]+$/.test(asset.name) || typeof asset.size !== 'number' || asset.size <= 0) {
      throw new ReleaseValidationError('Invalid release assets.')
    }
    names.add(asset.name)
  }
  if (value.body != null && typeof value.body !== 'string') throw new ReleaseValidationError('Invalid release notes.')
  if (value.name != null && typeof value.name !== 'string') throw new ReleaseValidationError('Invalid release name.')
  return {
    version, tag, url, installerName,
    name: typeof value.name === 'string' ? value.name.slice(0, 500) : tag,
    notes: typeof value.body === 'string' ? value.body.slice(0, 100_000) : '',
    hasInstaller: names.has(installerName) && names.has('latest.yml'),
  }
}

function parseLatestMetadataRedirect(locationHeader: string | null): { tag: string; downloadUrl: string } {
  if (!locationHeader) {
    throw new ReleaseValidationError('Latest release metadata redirect is missing Location header.')
  }
  let parsed: URL
  try {
    parsed = new URL(locationHeader, LATEST_RELEASE_METADATA_URL)
  } catch {
    throw new ReleaseValidationError('Invalid latest release metadata redirect URL.')
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'github.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new ReleaseValidationError('Untrusted latest release metadata redirect.')
  }
  const prefix = `/${RELEASE_REPOSITORY}/releases/download/`
  const suffix = '/latest.yml'
  if (
    !parsed.pathname.startsWith(prefix) ||
    !parsed.pathname.endsWith(suffix) ||
    parsed.pathname.length <= prefix.length + suffix.length
  ) {
    throw new ReleaseValidationError('Untrusted latest release metadata redirect path.')
  }
  const rawTag = parsed.pathname.slice(prefix.length, -suffix.length)
  if (!rawTag || rawTag.includes('/') || rawTag.includes('\\')) {
    throw new ReleaseValidationError('Invalid release tag in metadata redirect.')
  }
  let decodedTag: string
  try {
    decodedTag = decodeURIComponent(rawTag)
  } catch {
    throw new ReleaseValidationError('Malformed release tag encoding in metadata redirect.')
  }
  if (encodeURIComponent(decodedTag) !== rawTag) {
    throw new ReleaseValidationError('Unexpected percent-encoding in release tag redirect.')
  }
  const { tag } = stableReleaseTag(decodedTag)
  return { tag, downloadUrl: parsed.toString() }
}

function validateTrustedAssetRedirectTarget(target: URL): void {
  if (
    target.protocol !== 'https:' ||
    !TRUSTED_CDN_HOSTS.has(target.hostname) ||
    target.port !== '' ||
    target.username !== '' ||
    target.password !== '' ||
    target.hash !== ''
  ) {
    throw new ReleaseValidationError('Untrusted release asset redirect host.')
  }
}

async function readBoundedText(response: Response, maxBytes: number, tooLargeMessage: string): Promise<string> {
  const contentLengthHeader = response.headers?.get?.('content-length')
  if (contentLengthHeader != null && contentLengthHeader !== '') {
    const declaredLength = Number(contentLengthHeader)
    if (!Number.isFinite(declaredLength) || declaredLength < 0 || declaredLength > maxBytes) {
      throw new ReleaseValidationError(tooLargeMessage)
    }
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          totalBytes += value.byteLength
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {})
            throw new ReleaseValidationError(tooLargeMessage)
          }
          chunks.push(value)
        }
      }
    } finally {
      reader.releaseLock()
    }
    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(combined)
    } catch {
      throw new ReleaseValidationError('Invalid UTF-8 in release response.')
    }
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ReleaseValidationError(tooLargeMessage)
  }
  return text
}

async function fetchLatestReleaseStatic(signal: AbortSignal): Promise<ReleaseCandidate> {
  let hop0: Response
  try {
    hop0 = await fetch(LATEST_RELEASE_METADATA_URL, {
      headers: { Accept: 'text/yaml, text/plain, application/octet-stream, */*' },
      credentials: 'omit',
      signal,
      redirect: 'manual',
    })
  } catch (error) {
    if (signal.aborted) throw error
    throw new StaticUnavailableError(undefined, error)
  }
  if (hop0.status < 300 || hop0.status >= 400) {
    if (!hop0.ok) {
      throw new StaticUnavailableError(hop0.status)
    }
    throw new ReleaseValidationError('Expected GitHub latest release redirect with tag.')
  }
  const { tag, downloadUrl } = parseLatestMetadataRedirect(hop0.headers?.get?.('location') ?? null)

  let currentUrl = downloadUrl
  for (let hop = 0; hop <= MAX_ASSET_REDIRECT_HOPS; hop += 1) {
    let response: Response
    try {
      response = await fetch(currentUrl, {
        headers: { Accept: 'text/yaml, text/plain, application/octet-stream, */*' },
        credentials: 'omit',
        signal,
        redirect: 'manual',
      })
    } catch (error) {
      if (signal.aborted) throw error
      throw new StaticUnavailableError(undefined, error, tag)
    }
    if (response.status >= 300 && response.status < 400) {
      const nextLocation = response.headers?.get?.('location') ?? null
      if (!nextLocation) {
        throw new ReleaseValidationError('Release asset redirect is missing Location header.')
      }
      if (hop === MAX_ASSET_REDIRECT_HOPS) {
        throw new ReleaseValidationError('Too many release asset redirects.')
      }
      let nextParsed: URL
      try {
        nextParsed = new URL(nextLocation, currentUrl)
      } catch {
        throw new ReleaseValidationError('Invalid release asset redirect URL.')
      }
      validateTrustedAssetRedirectTarget(nextParsed)
      currentUrl = nextParsed.toString()
      continue
    }
    if (!response.ok) {
      throw new StaticUnavailableError(response.status, undefined, tag)
    }
    let ymlText: string
    try {
      ymlText = await readBoundedText(response, MAX_METADATA_BYTES, 'Release metadata is too large.')
    } catch (error) {
      if (signal.aborted || error instanceof ReleaseValidationError) throw error
      throw new StaticUnavailableError(undefined, error, tag)
    }
    return parseLatestReleaseMetadata(ymlText, tag)
  }
  throw new ReleaseValidationError('Too many release asset redirects.')
}

function formatStaticFailure(primary: StaticUnavailableError, fallbackStatus?: number): Error {
  if (primary.status !== undefined) {
    const suffix = fallbackStatus !== undefined && fallbackStatus !== primary.status
      ? `; fallback HTTP ${fallbackStatus}`
      : ''
    return new Error(`Release check failed (HTTP ${primary.status}${suffix}). Please try again later.`)
  }
  const causeMsg = primary.causeError instanceof Error && primary.causeError.message && primary.causeError.message !== 'fetch failed'
    ? primary.causeError.message
    : 'network error'
  const suffix = fallbackStatus !== undefined ? `; fallback HTTP ${fallbackStatus}` : ''
  return new Error(`Release check failed (${causeMsg}${suffix}). Please try again later.`)
}

async function fetchLatestReleaseRestFallback(
  effectiveSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
  primaryError: StaticUnavailableError,
): Promise<ReleaseCandidate> {
  let response: Response
  try {
    response = await fetch(LATEST_RELEASE_API, {
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      credentials: 'omit',
      signal: effectiveSignal,
      redirect: 'error',
    })
  } catch {
    if (callerSignal?.aborted) {
      throw new Error('Release check was cancelled.')
    }
    if (timeoutSignal.aborted || effectiveSignal.aborted) {
      throw new Error('Release check timed out. Please try again later.')
    }
    throw formatStaticFailure(primaryError)
  }
  if (!response.ok) {
    throw formatStaticFailure(primaryError, response.status)
  }
  let text: string
  try {
    text = await readBoundedText(response, MAX_REST_RESPONSE_BYTES, 'Release response is too large.')
  } catch (error) {
    if (callerSignal?.aborted) throw new Error('Release check was cancelled.')
    if (timeoutSignal.aborted || effectiveSignal.aborted) {
      throw new Error('Release check timed out. Please try again later.')
    }
    if (error instanceof ReleaseValidationError) throw error
    throw formatStaticFailure(primaryError)
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(text)
  } catch {
    throw new ReleaseValidationError('Invalid GitHub release JSON.')
  }
  const candidate = parseRelease(parsedJson)
  if (primaryError.expectedTag && candidate.tag !== primaryError.expectedTag) {
    throw new ReleaseValidationError('Fallback release tag does not match latest release redirect.')
  }
  return candidate
}

export async function fetchLatestRelease(signal?: AbortSignal): Promise<ReleaseCandidate> {
  if (signal?.aborted) {
    throw new Error('Release check was cancelled.')
  }
  const timeoutController = new AbortController()
  const timeoutTimer = setTimeout(() => {
    timeoutController.abort(new DOMException('Release check timed out.', 'TimeoutError'))
  }, RELEASE_CHECK_TIMEOUT_MS)
  timeoutTimer.unref?.()
  const timeoutSignal = timeoutController.signal
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

  try {
    return await fetchLatestReleaseStatic(effectiveSignal)
  } catch (error) {
    if (signal?.aborted) {
      throw new Error('Release check was cancelled.')
    }
    if (timeoutSignal.aborted || effectiveSignal.aborted) {
      throw new Error('Release check timed out. Please try again later.')
    }
    if (!(error instanceof StaticUnavailableError)) {
      throw error
    }
    return await fetchLatestReleaseRestFallback(effectiveSignal, signal, timeoutSignal, error)
  } finally {
    clearTimeout(timeoutTimer)
  }
}
