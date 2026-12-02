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
  sessions: z.array(sessionEntrySchema).max(2000),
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
    while (this.bySessionId.size > 2000) {
      const oldestKey = this.bySessionId.keys().next().value
      if (oldestKey === undefined) break
      const evicted = this.bySessionId.get(oldestKey)
      this.bySessionId.delete(oldestKey)
      if (evicted?.threadId) this.byThreadId.delete(evicted.threadId)
    }
    await this.flush(merged.sessionId)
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

  private serializeBounded(protectedSessionId?: string): string {
    const serializeCurrent = () => {
      const snapshot: z.infer<typeof storeDocumentSchema> = {
        schemaVersion: 1,
        sessions: [...this.bySessionId.values()],
      }
      return JSON.stringify(snapshot, null, 2) + '\n'
    }

    let serialized = serializeCurrent()
    while (Buffer.byteLength(serialized, 'utf8') > MAX_STORE_FILE_BYTES) {
      // First evict oldest sessions (other than protectedSessionId if more than 1 session exists).
      let evictedAny = false
      for (const [key, item] of this.bySessionId) {
        if (this.bySessionId.size > 1 && key === protectedSessionId) continue
        if (this.bySessionId.size > 1) {
          this.bySessionId.delete(key)
          if (item.threadId) this.byThreadId.delete(item.threadId)
          evictedAny = true
          break
        }
      }
      if (!evictedAny) {
        // Only one session left; trim its oldest turnMap entries or oversized title.
        const sole = protectedSessionId ? this.bySessionId.get(protectedSessionId) : this.bySessionId.values().next().value
        if (!sole) break
        const turns = Object.entries(sole.turnMap ?? {})
        if (turns.length > 0) {
          const keepCount = Math.floor(turns.length / 2)
          const updated: CodexPersistedSession = {
            ...sole,
            turnMap: keepCount > 0 ? Object.fromEntries(turns.slice(-keepCount)) : undefined,
          }
          this.bySessionId.set(updated.sessionId, updated)
          if (updated.threadId) this.byThreadId.set(updated.threadId, updated)
          evictedAny = true
        }
      }
      if (!evictedAny) break
      serialized = serializeCurrent()
    }

    if (Buffer.byteLength(serialized, 'utf8') > MAX_STORE_FILE_BYTES) {
      throw new Error('Codex session record exceeds maximum storage size.')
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
