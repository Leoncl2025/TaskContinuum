import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readClientIdentity } from './clientIdentity'
import type { DesktopUserProfile } from '../shared/desktop'

const execFileAsync = promisify(execFile)
export const MAX_USER_DISPLAY_NAME_LENGTH = 80
const REPO_GIT_NAME_TTL_MS = 60_000
const MAX_REPO_GIT_NAME_CACHE_ENTRIES = 64

let cachedGlobalGitName: Promise<string | undefined> | undefined
const repoGitNameCache = new Map<string, { value?: string; expiresAt: number; pending?: Promise<string | undefined> }>()

function sanitizeDisplayName(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? ''
  if (!firstLine) return undefined
  for (let index = 0; index < firstLine.length; index++) {
    const code = firstLine.charCodeAt(index)
    if (code < 32 || code === 127) return undefined
  }
  return firstLine.slice(0, MAX_USER_DISPLAY_NAME_LENGTH)
}

async function queryGitUserName(args: readonly string[], cwd?: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      ...(cwd ? { cwd } : {}),
      timeout: 1500,
      windowsHide: true,
      maxBuffer: 4096,
    })
    return sanitizeDisplayName(stdout)
  } catch {
    return undefined
  }
}

function globalGitUserName(): Promise<string | undefined> {
  cachedGlobalGitName ??= queryGitUserName(['config', '--global', 'user.name'])
  return cachedGlobalGitName
}

function repoGitUserName(workspaceRoot: string): Promise<string | undefined> {
  const key = process.platform === 'win32' ? workspaceRoot.toLowerCase() : workspaceRoot
  const now = Date.now()
  const existing = repoGitNameCache.get(key)
  if (existing && existing.expiresAt > now && !existing.pending) {
    return Promise.resolve(existing.value)
  }
  if (existing?.pending) return existing.pending
  if (!existing && repoGitNameCache.size >= MAX_REPO_GIT_NAME_CACHE_ENTRIES) {
    const oldestKey = repoGitNameCache.keys().next().value
    if (oldestKey !== undefined) repoGitNameCache.delete(oldestKey)
  }
  const pending = queryGitUserName(['config', 'user.name'], workspaceRoot).then((value) => {
    repoGitNameCache.set(key, { value, expiresAt: Date.now() + REPO_GIT_NAME_TTL_MS })
    return value
  }).finally(() => {
    const current = repoGitNameCache.get(key)
    if (current?.pending === pending) current.pending = undefined
  })
  repoGitNameCache.set(key, { value: existing?.value, expiresAt: existing?.expiresAt ?? 0, pending })
  return pending
}

export async function resolveLocalUserProfile(
  userDataDir: string,
  workspaceRoot?: string,
  preloadedIdentity?: Awaited<ReturnType<typeof readClientIdentity>>,
): Promise<DesktopUserProfile> {
  const identity = preloadedIdentity ?? await readClientIdentity(userDataDir)
  const repoName = workspaceRoot ? await repoGitUserName(workspaceRoot) : undefined
  const gitName = repoName ?? await globalGitUserName()
  return {
    clientId: identity.clientId,
    loginUsername: identity.username,
    displayName: gitName || identity.username,
  }
}
