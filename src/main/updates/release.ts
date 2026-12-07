import semver from 'semver'
import type { UpdateRelease } from '../../shared/updates'

export const RELEASE_REPOSITORY = 'Leoncl2025/TaskContinuum'
export const RELEASES_URL = `https://github.com/${RELEASE_REPOSITORY}/releases`
export const LATEST_RELEASE_API = `https://api.github.com/repos/${RELEASE_REPOSITORY}/releases/latest`
export const LATEST_RELEASE_WEB_URL = `${RELEASES_URL}/latest`
export const RELEASES_ATOM_URL = `${RELEASES_URL}.atom`

const TRUSTED_ASSET_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])

export interface ReleaseCandidate extends UpdateRelease {
  tag: string
  installerName: string
  hasInstaller: boolean
}

export function stableVersion(value: unknown): string {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value) || semver.valid(value) !== value) {
    throw new Error('Only strict stable semantic versions are supported.')
  }
  return value
}

export function isNewer(version: string, current: string): boolean {
  return semver.gt(stableVersion(version), stableVersion(current))
}

export function releaseUrl(tag: string): string {
  stableVersion(tag.startsWith('v') ? tag.slice(1) : tag)
  return `${RELEASES_URL}/tag/${tag}`
}

export function parseRelease(input: unknown): ReleaseCandidate {
  if (!input || typeof input !== 'object') throw new Error('Invalid GitHub release response.')
  const value = input as Record<string, unknown>
  if (value.draft !== false || value.prerelease !== false || typeof value.tag_name !== 'string') {
    throw new Error('The release is not a published stable release.')
  }
  const tag = value.tag_name
  const version = stableVersion(tag.startsWith('v') ? tag.slice(1) : tag)
  const url = releaseUrl(tag)
  if (value.html_url !== url || !Array.isArray(value.assets)) throw new Error('Invalid release URL or assets.')
  const installerName = `TaskContinuum-${version}-win-x64-setup.exe`
  const names = new Set<string>()
  for (const asset of value.assets) {
    if (!asset || typeof asset !== 'object' || typeof asset.name !== 'string' || names.has(asset.name) ||
        asset.browser_download_url !== `https://github.com/${RELEASE_REPOSITORY}/releases/download/${tag}/${asset.name}` ||
        !/^[A-Za-z0-9._-]+$/.test(asset.name) || typeof asset.size !== 'number' || asset.size <= 0) {
      throw new Error('Invalid release assets.')
    }
    names.add(asset.name)
  }
  if (value.body != null && typeof value.body !== 'string') throw new Error('Invalid release notes.')
  if (value.name != null && typeof value.name !== 'string') throw new Error('Invalid release name.')
  return {
    version, tag, url, installerName,
    name: typeof value.name === 'string' ? value.name.slice(0, 500) : tag,
    notes: typeof value.body === 'string' ? value.body.slice(0, 100_000) : '',
    hasInstaller: names.has(installerName) && names.has('latest.yml'),
  }
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#([0-9]{1,7});/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function htmlFragmentToPlainNotes(html: string): string {
  return decodeXmlEntities(
    html
      .replace(/<\s*br\s*\/?>/gi, '\n')
      .replace(/<\/\s*(?:p|li|div|h[1-6])\s*>/gi, '\n')
      .replace(/<\s*li(?:\s[^>]*)?>/gi, '- ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 100_000)
}

function extractTagFromWebLatestLocation(locationHeader: string | null): string | undefined {
  if (!locationHeader) return undefined
  let parsed: URL
  try {
    parsed = new URL(locationHeader, 'https://github.com')
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parsed.search || parsed.hash) {
    return undefined
  }
  const prefix = `/${RELEASE_REPOSITORY}/releases/tag/`
  if (!parsed.pathname.startsWith(prefix)) return undefined
  const rawTag = decodeURIComponent(parsed.pathname.slice(prefix.length))
  if (!rawTag || rawTag.includes('/')) return undefined
  return rawTag
}

async function fetchTrustedReleaseAssetText(url: string, signal: AbortSignal, maxBytes: number): Promise<{ status: number; ok: boolean; text: string }> {
  let currentUrl = url
  for (let hop = 0; hop <= 3; hop += 1) {
    const parsed = new URL(currentUrl)
    if (parsed.protocol !== 'https:' || !TRUSTED_ASSET_HOSTS.has(parsed.hostname)) {
      throw new Error('Untrusted release asset redirect host.')
    }
    const resp = await fetch(currentUrl, {
      headers: { Accept: 'text/yaml, text/plain, application/octet-stream, */*' },
      signal,
      redirect: 'manual',
    })
    if (resp.status >= 300 && resp.status < 400) {
      const nextLocation = resp.headers?.get?.('location')
      if (!nextLocation || hop === 3) throw new Error('Invalid release asset redirect.')
      currentUrl = new URL(nextLocation, currentUrl).toString()
      continue
    }
    if (!resp.ok) return { status: resp.status, ok: false, text: '' }
    const text = await resp.text()
    if (text.length > maxBytes) throw new Error('Release asset metadata is too large.')
    return { status: resp.status, ok: true, text }
  }
  throw new Error('Too many release asset redirects.')
}

function verifyLatestYmlHasInstaller(ymlText: string, expectedVersion: string, installerName: string): boolean {
  const normalized = ymlText.replace(/\r\n/g, '\n')
  const versionMatch = /^version:\s*['"]?([^\s'"]+)['"]?\s*$/m.exec(normalized)
  if (!versionMatch || versionMatch[1] !== expectedVersion) return false
  const escapedInstaller = installerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const hasFileRef = new RegExp(`(?:^|\\n)\\s*(?:-\\s*url:|path:)\\s*['"]?${escapedInstaller}['"]?\\s*(?:$|\\n)`).test(normalized)
  const shaMatch = /(?:^|\n)\s*sha512:\s*['"]?([A-Za-z0-9+/]{86}==)['"]?\s*(?:$|\n)/.exec(normalized)
  if (!hasFileRef || !shaMatch) return false
  return Buffer.from(shaMatch[1], 'base64').length === 64
}

async function fetchAtomMetadataForTag(tag: string, signal: AbortSignal): Promise<{ name?: string; notes?: string }> {
  try {
    const resp = await fetch(RELEASES_ATOM_URL, {
      headers: { Accept: 'application/atom+xml, application/xml, text/xml' },
      signal,
      redirect: 'error',
    })
    if (!resp.ok) return {}
    const xml = await resp.text()
    if (xml.length > 2_000_000) return {}
    const expectedHref = `${RELEASES_URL}/tag/${tag}`
    const entryRegex = /<entry\b[^>]*>([\s\S]*?)<\/entry>/g
    let match: RegExpExecArray | null
    while ((match = entryRegex.exec(xml)) !== null) {
      const block = match[1]
      const linkMatch = /<link\b[^>]*\bhref="([^"]+)"[^>]*\/?>/.exec(block)
      if (!linkMatch || linkMatch[1] !== expectedHref) continue
      const titleMatch = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/.exec(block)
      const contentMatch = /<content(?:\s[^>]*)?>([\s\S]*?)<\/content>/.exec(block)
      const name = titleMatch ? decodeXmlEntities(titleMatch[1]).trim().slice(0, 500) : undefined
      const notes = contentMatch ? htmlFragmentToPlainNotes(decodeXmlEntities(contentMatch[1])) : undefined
      return {
        ...(name ? { name } : {}),
        ...(notes !== undefined ? { notes } : {}),
      }
    }
  } catch {
    // Atom enrichment is optional; version and installer checksum come from /releases/latest + latest.yml.
  }
  return {}
}

async function fetchLatestReleaseViaWebFallback(signal: AbortSignal, apiStatus: number): Promise<ReleaseCandidate> {
  const webResp = await fetch(LATEST_RELEASE_WEB_URL, {
    headers: { Accept: 'application/json' },
    signal,
    redirect: 'manual',
  })
  let tag: string | undefined
  if (webResp.status >= 300 && webResp.status < 400) {
    tag = extractTagFromWebLatestLocation(webResp.headers?.get?.('location') ?? null)
  } else if (webResp.ok) {
    const raw = await webResp.text()
    if (raw.length <= 256 * 1024) {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed?.tag_name === 'string') tag = parsed.tag_name
    }
  }
  if (!tag) {
    throw new Error(`Release check failed (HTTP ${apiStatus}). Please try again later.`)
  }
  const version = stableVersion(tag.startsWith('v') ? tag.slice(1) : tag)
  const url = releaseUrl(tag)
  const installerName = `TaskContinuum-${version}-win-x64-setup.exe`
  const latestYmlUrl = `https://github.com/${RELEASE_REPOSITORY}/releases/download/${tag}/latest.yml`
  const ymlResult = await fetchTrustedReleaseAssetText(latestYmlUrl, signal, 65_536)
  if (!ymlResult.ok && ymlResult.status !== 404) {
    throw new Error(`Release check failed (HTTP ${ymlResult.status || apiStatus}). Please try again later.`)
  }
  const hasInstaller = ymlResult.ok && verifyLatestYmlHasInstaller(ymlResult.text, version, installerName)
  const atomMeta = await fetchAtomMetadataForTag(tag, signal)
  return {
    version,
    tag,
    url,
    installerName,
    name: atomMeta.name || tag,
    notes: atomMeta.notes ?? '',
    hasInstaller,
  }
}

export async function fetchLatestRelease(signal?: AbortSignal): Promise<ReleaseCandidate> {
  const effectiveSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
  const response = await fetch(LATEST_RELEASE_API, {
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    signal: effectiveSignal,
    redirect: 'error',
  })
  if (!response.ok) {
    if (response.status === 403 || response.status === 429) {
      return fetchLatestReleaseViaWebFallback(effectiveSignal, response.status)
    }
    throw new Error(`Release check failed (HTTP ${response.status}). Please try again later.`)
  }
  const text = await response.text()
  if (text.length > 2_000_000) throw new Error('Release response is too large.')
  return parseRelease(JSON.parse(text))
}
