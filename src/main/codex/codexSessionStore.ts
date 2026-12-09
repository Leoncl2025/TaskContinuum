import { join } from 'node:path'
import { z } from 'zod'
import { readJsonBounded, writeTextAtomic } from '../shared/storage'

const MAX_STORE_FILE_BYTES = 4 * 1024 * 1024

export const codexPermissionsPresetSchema = z.enum(['default', 'auto-review', 'read-only'])
export type CodexPermissionsPreset = z.infer<typeof codexPermissionsPresetSchema>

const persistedPermissionsPresetSchema = z.preprocess(
  (value) => (value === 'full-access' ? 'default' : value),
  codexPermissionsPresetSchema.optional(),
)

export const codexCollaborationModeSchema = z.enum(['interactive', 'plan'])
export type CodexCollaborationMode = z.infer<typeof codexCollaborationModeSchema>

const sessionEntrySchema = z.object({
  sessionId: z.string().min(1).max(512),
  threadId: z.string().max(512),
  cwd: z.string().min(1).max(8192),
  createdAt: z.string().max(100),
  createdViaTc: z.boolean().optional(),
  title: z.string().max(2000).optional(),
  mode: codexCollaborationModeSchema.optional(),
  permissionsPreset: persistedPermissionsPresetSchema,
  turnMap: z.record(z.string().min(1).max(256), z.string().min(1).max(256)).optional(),
}).strict()

const storeDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  sessions: z.array(sessionEntrySchema).max(20000),
}).strict()

export type CodexPersistedSession = z.infer<typeof sessionEntrySchema>

export class CodexSessionStore {
  private readonly file: string
  private loaded?: Promise<void>
  private writing: Promise<void> = Promise.resolve()
  private readonly bySessionId = new Map<string, CodexPersistedSession>()
  private readonly byThreadId = new Map<string, CodexPersistedSession>()

  constructor(directory: string) {
    this.file = join(directory, 'codex-harness-sessions.json')
  }

  async load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const doc = storeDocumentSchema.parse(await readJsonBounded(this.file, MAX_STORE_FILE_BYTES))
        for (const entry of doc.sessions) {
          this.bySessionId.set(entry.sessionId, entry)
          if (entry.threadId) this.byThreadId.set(entry.threadId, entry)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error('Codex harness session records could not be read.')
        }
      }
    })()
    return this.loaded
  }

  allSessions(): CodexPersistedSession[] {
    return [...this.bySessionId.values()]
  }

  getBySessionId(sessionId: string): CodexPersistedSession | undefined {
    return this.bySessionId.get(sessionId)
  }

  getByThreadId(threadId: string): CodexPersistedSession | undefined {
    if (!threadId) return undefined
    return this.byThreadId.get(threadId)
  }

  async upsert(entry: CodexPersistedSession): Promise<void> {
    await this.load()
    const prior = this.bySessionId.get(entry.sessionId)
    if (!prior && this.bySessionId.size >= 20000) {
      throw new Error('Codex session storage entry limit reached; cannot add new session without evicting existing session links.')
    }
    if (prior?.threadId && prior.threadId !== entry.threadId) {
      this.byThreadId.delete(prior.threadId)
    }
    const merged: CodexPersistedSession = {
      ...prior,
      ...entry,
      turnMap: { ...(prior?.turnMap ?? {}), ...(entry.turnMap ?? {}) },
    }
    // Bound turnMap per session to the latest 500 turns so the state file remains compact.
    const turnEntries = Object.entries(merged.turnMap ?? {})
    if (turnEntries.length > 500) {
      merged.turnMap = Object.fromEntries(turnEntries.slice(-500))
    }
    this.bySessionId.delete(merged.sessionId)
    this.bySessionId.set(merged.sessionId, merged)
    if (merged.threadId) this.byThreadId.set(merged.threadId, merged)
    try {
      await this.flush(merged.sessionId)
    } catch (error) {
      // Roll back in-memory mutation if persisting under the 4 MiB limit is impossible.
      if (prior) {
        this.bySessionId.set(prior.sessionId, prior)
        if (prior.threadId) this.byThreadId.set(prior.threadId, prior)
        if (merged.threadId && merged.threadId !== prior.threadId) this.byThreadId.delete(merged.threadId)
      } else {
        this.bySessionId.delete(merged.sessionId)
        if (merged.threadId) this.byThreadId.delete(merged.threadId)
      }
      throw error
    }
  }

  async recordTurnMapping(sessionId: string, threadId: string, cwd: string, codexTurnId: string, hostTurnId: string): Promise<void> {
    await this.load()
    const existing = this.bySessionId.get(sessionId) ?? this.byThreadId.get(threadId)
    const entry: CodexPersistedSession = existing
      ? {
          ...existing,
          turnMap: { ...(existing.turnMap ?? {}), [codexTurnId]: hostTurnId },
        }
      : {
          sessionId,
          threadId,
          cwd,
          createdAt: new Date().toISOString(),
          turnMap: { [codexTurnId]: hostTurnId },
        }
    await this.upsert(entry)
  }

  resolveHostTurnId(threadId: string, codexTurnId: string): string | undefined {
    return this.byThreadId.get(threadId)?.turnMap?.[codexTurnId]
  }

  async remove(sessionId: string): Promise<boolean> {
    await this.load()
    const prior = this.bySessionId.get(sessionId)
    if (!prior) return false
    this.bySessionId.delete(sessionId)
    if (prior.threadId) this.byThreadId.delete(prior.threadId)
    try {
      await this.flush()
    } catch (error) {
      this.bySessionId.set(prior.sessionId, prior)
      if (prior.threadId) this.byThreadId.set(prior.threadId, prior)
      throw error
    }
    return true
  }

  private serializeBounded(protectedSessionId?: string): string {
    const serializeCurrent = () => {
      const snapshot: z.infer<typeof storeDocumentSchema> = {
        schemaVersion: 1,
        sessions: [...this.bySessionId.values()],
      }
      return JSON.stringify(snapshot, null, 2) + '\n'
    }

    let serialized = serializeCurrent()
    // Phase 1: compact discardable historical turnMap mappings (oldest sessions first), NEVER deleting sessionId <-> threadId!
    while (Buffer.byteLength(serialized, 'utf8') > MAX_STORE_FILE_BYTES) {
      let compacted = false
      for (const [key, item] of this.bySessionId) {
        if (key === protectedSessionId) continue
        if (item.turnMap && Object.keys(item.turnMap).length > 0) {
          const rest = { ...item }
          delete rest.turnMap
          this.bySessionId.set(key, rest)
          if (rest.threadId) this.byThreadId.set(rest.threadId, rest)
          compacted = true
          break
        }
      }
      if (!compacted && protectedSessionId) {
        const current = this.bySessionId.get(protectedSessionId)
        const turns = Object.entries(current?.turnMap ?? {})
        if (current && turns.length > 0) {
          const keepCount = Math.floor(turns.length / 2)
          const rest: CodexPersistedSession = { ...current }
          if (keepCount > 0) rest.turnMap = Object.fromEntries(turns.slice(-keepCount))
          else delete rest.turnMap
          this.bySessionId.set(protectedSessionId, rest)
          if (rest.threadId) this.byThreadId.set(rest.threadId, rest)
          compacted = true
        }
      }
      if (!compacted) break
      serialized = serializeCurrent()
    }

    // Phase 2: compact optional cached titles (oldest sessions first; titles are recoverable from Codex thread metadata).
    while (Buffer.byteLength(serialized, 'utf8') > MAX_STORE_FILE_BYTES) {
      let trimmedTitle = false
      for (const [key, item] of this.bySessionId) {
        if (item.title !== undefined) {
          const rest = { ...item }
          delete rest.title
          this.bySessionId.set(key, rest)
          if (rest.threadId) this.byThreadId.set(rest.threadId, rest)
          trimmedTitle = true
          break
        }
      }
      if (!trimmedTitle) break
      serialized = serializeCurrent()
    }

    if (Buffer.byteLength(serialized, 'utf8') > MAX_STORE_FILE_BYTES) {
      throw new Error('Codex session storage limit (4 MiB) reached; refusing to evict existing session identity links.')
    }
    return serialized
  }

  private flush(protectedSessionId?: string): Promise<void> {
    const serialized = this.serializeBounded(protectedSessionId)
    const op = this.writing.then(() => writeTextAtomic(this.file, serialized))
    this.writing = op.catch(() => undefined)
    return op
  }
}
