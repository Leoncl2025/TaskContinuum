import { join } from 'node:path'
import { z } from 'zod'
import { readJsonBounded, writeJsonAtomic } from '../shared/storage'

export const codexPermissionsPresetSchema = z.enum(['default', 'auto-review', 'read-only'])
export type CodexPermissionsPreset = z.infer<typeof codexPermissionsPresetSchema>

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
  permissionsPreset: codexPermissionsPresetSchema.optional(),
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
        const doc = storeDocumentSchema.parse(await readJsonBounded(this.file, 4 * 1024 * 1024))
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
    this.bySessionId.set(merged.sessionId, merged)
    if (merged.threadId) this.byThreadId.set(merged.threadId, merged)
    await this.flush()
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

  private flush(): Promise<void> {
    const snapshot: z.infer<typeof storeDocumentSchema> = {
      schemaVersion: 1,
      sessions: [...this.bySessionId.values()].slice(-2000),
    }
    const op = this.writing.then(() => writeJsonAtomic(this.file, snapshot))
    this.writing = op.catch(() => undefined)
    return op
  }
}
