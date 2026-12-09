import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { TextDecoder } from 'node:util'
import { z } from 'zod'
import { taskCreationDraftSchema, type TaskCreationContext, type TaskCreationDraft } from '../../shared/taskCreation.js'
import {
  canonicalTaskIdSchema,
  LEGACY_AGENTDESK_CONFIG_PATH,
  memberIdSchema,
  TASKCONTINUUM_CONFIG_PATH,
  taskJsonSchema,
  taskLevelSchema,
  taskPriorities,
  taskTypes,
  workspaceConfigSchema,
  type TaskLevel,
  type WorkspaceConfig,
} from '../../shared/workspaceConfig.js'
import { DocumentFiles } from './files.js'

export { taskCreationDraftSchema }

const MAX_TASKS = 1000
const MAX_BYTES = 16 * 1024 * 1024
const creationOptions = z.object({
  actor: memberIdSchema.optional(),
  source: z.enum(['ui', 'agent']).optional(),
}).strict()

function hashOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function assertUnlinked(file: string): void {
  let current = path.resolve(file)
  for (;;) {
    const stat = fs.lstatSync(current, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) throw new Error(`Linked workspace paths are not allowed for task creation: ${current}`)
    if (stat?.isFile() && stat.nlink !== 1) throw new Error(`Hard-linked workspace files are not allowed: ${current}`)
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
}

class SafeWorkspaceFiles extends DocumentFiles {
  override contained(file: string): string {
    const absolute = super.contained(file)
    assertUnlinked(absolute)
    return absolute
  }
}

function openFiles(root: string): SafeWorkspaceFiles {
  const absolute = path.resolve(root)
  assertUnlinked(absolute)
  return new SafeWorkspaceFiles(absolute)
}

export function resolveWorkspaceConfigPath(files: DocumentFiles): { configPath: string; isLegacy: boolean } {
  const primary = path.join(files.root, ...TASKCONTINUUM_CONFIG_PATH.split('/'))
  if (files.existsSync(primary)) return { configPath: primary, isLegacy: false }
  const legacy = path.join(files.root, ...LEGACY_AGENTDESK_CONFIG_PATH.split('/'))
  if (files.existsSync(legacy)) return { configPath: legacy, isLegacy: true }
  throw new Error(`Choose a Task Continuum workspace containing ${TASKCONTINUUM_CONFIG_PATH} (or legacy ${LEGACY_AGENTDESK_CONFIG_PATH}).`)
}

function readConfig(files: SafeWorkspaceFiles): { config: WorkspaceConfig; configPath: string; isLegacy: boolean } {
  const { configPath, isLegacy } = resolveWorkspaceConfigPath(files)
  const config = workspaceConfigSchema.parse(JSON.parse(files.readFileSync(configPath, 'utf8')))
  if (config.taskIdPrefix !== 'T-' || config.taskIdWidth !== 4) {
    throw new Error('Task creation requires taskIdPrefix "T-" and taskIdWidth 4.')
  }
  if (new Set(config.members.map((member) => member.id)).size !== config.members.length ||
      new Set(config.levels.map((level) => level.id)).size !== config.levels.length) {
    throw new Error('Task creation requires unique configured member IDs and level IDs.')
  }
  const directories = [config.paths.tasks, config.paths.archive].map((relative) => {
    if (!relative.trim() || path.isAbsolute(relative) || path.win32.isAbsolute(relative)) {
      throw new Error('Configured document paths must be workspace-relative directories.')
    }
    const directory = files.contained(path.resolve(files.root, relative))
    if (directory === files.root || inside(path.join(files.root, '.git'), directory)) {
      throw new Error('Configured document paths cannot target the workspace root or Git metadata.')
    }
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new Error(`Configured document path is not a directory: ${relative}`)
    return directory
  })
  const [tasks, archive] = directories
  const metadata = [path.join(files.root, '.taskcontinuum'), path.join(files.root, '.agentdesk')]
  for (const store of [tasks, archive]) {
    for (const other of [store === tasks ? archive : tasks, ...metadata]) {
      if (inside(store, other) || inside(other, store)) {
        throw new Error('Task/archive directories must not overlap other document stores or metadata.')
      }
    }
  }
  return { config, configPath, isLegacy }
}

interface ExistingTaskEntry {
  id: string
  title: string
  level: TaskLevel
  parent: string | null
  broken: boolean
  archived: boolean
  dirNameMismatch: boolean
}

interface Inventory {
  reserved: Set<number>
  count: number
  signature: string
  tasks: ExistingTaskEntry[]
}

function inventory(files: SafeWorkspaceFiles, config: WorkspaceConfig): Inventory {
  const reserved = new Set<number>()
  const snapshot: string[] = []
  const tasks: ExistingTaskEntry[] = []
  let count = 0
  const reserve = (id: string) => {
    const match = /^T-(\d{4})(?!\d)/i.exec(id)
    if (match) reserved.add(Number(match[1]))
  }
  for (const [index, relative] of [config.paths.tasks, config.paths.archive].entries()) {
    const archived = index === 1
    const directory = files.contained(path.resolve(files.root, relative))
    if (!files.existsSync(directory)) continue
    for (const entry of files.readdirSync(directory, { withFileTypes: true })) {
      const absolute = files.contained(path.join(directory, entry.name))
      const stat = fs.lstatSync(absolute)
      reserve(entry.name)
      snapshot.push(`${relative}/${entry.name}:${stat.dev}:${stat.ino}:${stat.isDirectory()}`)
      if (!stat.isDirectory()) continue
      if (++count > MAX_TASKS) throw new Error('The workspace exceeds the 1,000 task limit.')
      const taskFile = path.join(absolute, 'task.json')
      if (!files.existsSync(taskFile)) continue
      const text = files.readFileSync(taskFile, 'utf8')
      snapshot.push(`${entry.name}:${hashOf(text)}`)
      let raw: unknown
      try { raw = JSON.parse(text) }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        continue
      }
      if (raw && typeof raw === 'object' && 'id' in raw && typeof raw.id === 'string') {
        reserve(raw.id)
      }
      const parsed = taskJsonSchema.safeParse(raw)
      const parsedLevel = parsed.success ? taskLevelSchema.safeParse(parsed.data.relations.level) : undefined
      if (!parsed.success || !parsedLevel?.success) continue
      const expectedPrefix = `${parsed.data.id}-`
      tasks.push({
        id: parsed.data.id,
        title: parsed.data.title,
        level: parsedLevel.data,
        parent: parsed.data.relations.parent ?? null,
        broken: false,
        archived,
        dirNameMismatch: entry.name !== parsed.data.id && !entry.name.startsWith(expectedPrefix),
      })
    }
  }
  return { reserved, count, signature: hashOf(JSON.stringify(snapshot)), tasks }
}

function readState(files: SafeWorkspaceFiles) {
  const { config, configPath, isLegacy } = readConfig(files)
  const ids = inventory(files, config)
  return { config, configPath, isLegacy, ids }
}

type CreationState = ReturnType<typeof readState>

class HierarchyError extends Error {}

function checkHierarchy(state: CreationState, level: TaskLevel, parentId: string | null): void {
  const ranks = new Map(state.config.levels.map((item) => [item.id, item.rank]))
  let childRank = ranks.get(level)
  if (childRank === undefined) throw new HierarchyError(`Level "${level}" is not configured in this workspace.`)
  const seen = new Set<string>()
  let depth = 1
  let current = parentId
  while (current) {
    if (seen.has(current)) throw new HierarchyError('The selected parent has a hierarchy cycle.')
    seen.add(current)
    const matches = state.ids.tasks.filter((item) => item.id === current)
    if (matches.length !== 1 || matches[0].broken || matches[0].archived) {
      throw new HierarchyError(`Parent ${current} must identify one valid, live task.`)
    }
    const parent = matches[0]
    if (parent.dirNameMismatch) {
      throw new HierarchyError(`Parent ${current} has an incompatible task directory.`)
    }
    const parentRank = ranks.get(parent.level)
    if (parentRank === undefined || parentRank >= childRank ||
        (state.config.hierarchy.strictLevelStep && childRank - parentRank !== 1)) {
      throw new HierarchyError('The selected parent violates configured hierarchy ranks or strictLevelStep.')
    }
    if (++depth > state.config.hierarchy.maxDepth) throw new HierarchyError('The selected parent exceeds hierarchy.maxDepth.')
    childRank = parentRank
    current = parent.parent
  }
}

function parentChoices(state: CreationState): ExistingTaskEntry[] {
  const seenIds = new Map<string, number>()
  for (const item of state.ids.tasks) seenIds.set(item.id, (seenIds.get(item.id) ?? 0) + 1)
  return state.ids.tasks.filter((item) => {
    if (item.broken || item.archived || (seenIds.get(item.id) ?? 0) !== 1) return false
    return state.config.levels.some((level) => {
      try { checkHierarchy(state, level.id, item.id); return true }
      catch (error) {
        if (!(error instanceof HierarchyError)) throw error
        return false
      }
    })
  })
}

function automaticLevel(state: CreationState, parentId: string | null, fallback: TaskLevel): TaskLevel {
  if (!parentId) return fallback
  let failure: HierarchyError | undefined
  for (const level of [...state.config.levels].sort((left, right) => left.rank - right.rank)) {
    try { checkHierarchy(state, level.id, parentId); return level.id }
    catch (error) {
      if (!(error instanceof HierarchyError)) throw error
      failure = error
    }
  }
  throw failure ?? new HierarchyError('No configured hierarchy level can be created under the selected parent.')
}

function contextOf(files: SafeWorkspaceFiles, state: CreationState): TaskCreationContext {
  const owner = state.config.members.find((member) => member.kind === 'human') ?? state.config.members[0]
  const levels = [...state.config.levels].sort((a, b) => a.rank - b.rank)
  const level = levels.find((item) => item.id === 'task') ?? levels[levels.length - 1]
  return {
    root: files.root,
    members: state.config.members.map(({ id, name }) => ({ id, name })),
    levels: levels.map(({ id, title, rank }) => ({ id, title, rank })),
    parents: parentChoices(state).map((item) => ({ id: item.id, title: item.title, level: item.level })),
    types: [...taskTypes],
    priorities: [...taskPriorities],
    defaults: { owner: owner.id, level: level.id, type: 'feature', priority: 'P2' },
  }
}

export function getTaskCreationContext(root: string): TaskCreationContext {
  const files = openFiles(root)
  return contextOf(files, readState(files))
}

function sameIdentity(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.isDirectory() === b.isDirectory() && a.isFile() === b.isFile()
}

export function readTaskCreationDraft(root: string, file: string): TaskCreationDraft {
  const files = openFiles(root)
  const absolute = files.contained(path.resolve(files.root, file))
  const fd = fs.openSync(absolute, 'r')
  try {
    const stat = fs.fstatSync(fd)
    const maximum = 128 * 1024
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum) {
      throw new Error('Task drafts must be regular, unlinked JSON files no larger than 128 KB.')
    }
    if (!sameIdentity(stat, fs.lstatSync(files.contained(absolute)))) throw new Error('Task draft changed while opening it.')
    const bytes = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null)
      if (!count) break
      size += count
    }
    if (size !== stat.size) throw new Error('Task draft changed while reading it.')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))
    return taskCreationDraftSchema.parse(JSON.parse(text))
  } finally { fs.closeSync(fd) }
}

function slugFrom(title: string): string {
  return title.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '') || 'task'
}

function markdownInline(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/([\\`*_[\]<>#])/g, '\\$1')
}

function summarizeDescription(description: string | undefined): string | null {
  const trimmed = description?.trim()
  if (!trimmed) return null
  const firstParagraph = trimmed.split(/\r?\n\s*\r?\n/)[0]?.replace(/\s+/g, ' ').trim() ?? ''
  return firstParagraph ? firstParagraph.slice(0, 280) : null
}

function renderLightweightDocuments(
  task: {
    schemaVersion: '1.0'
    id: string
    slug: string
    title: string
    type: string
    status: 'backlog'
    priority: 'P0' | 'P1' | 'P2' | 'P3'
    owner: string
    summary: string | null
    relations: { level: TaskLevel; parent: string | null }
    createdAt: string
  },
  draft: TaskCreationDraft,
): Map<string, string> {
  const lines: string[] = [`# ${markdownInline(task.title)}`]
  const body = draft.description?.replace(/\r\n/g, '\n').trim()
  if (body) {
    lines.push('', body)
  }
  const criteria = draft.acceptance ?? []
  if (criteria.length > 0) {
    lines.push('', '## Acceptance criteria', '')
    for (const item of criteria) {
      lines.push(`- [ ] ${markdownInline(item)}`)
    }
  }
  return new Map([
    ['task.json', `${JSON.stringify(task, null, 2)}\n`],
    ['README.md', `${lines.join('\n')}\n`],
  ])
}

interface OwnedEntry { file: string; stat: fs.Stats }

function assertOwned(files: SafeWorkspaceFiles, entry: OwnedEntry): void {
  const current = fs.lstatSync(files.contained(entry.file), { throwIfNoEntry: false })
  if (!current || !sameIdentity(current, entry.stat)) throw new Error(`Creation artifact ownership changed; leaving it untouched: ${entry.file}`)
}

function makeDirectory(files: SafeWorkspaceFiles, directory: string): void {
  const target = files.contained(directory)
  if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true })
  if (!fs.lstatSync(files.contained(target)).isDirectory()) throw new Error(`Expected a directory: ${target}`)
}

export function createTaskDocuments(
  root: string,
  input: TaskCreationDraft,
  options: { actor?: string; source?: 'ui' | 'agent' } = {},
): { taskId: string; directory: string; files: string[] } {
  const draft = taskCreationDraftSchema.parse(input)
  creationOptions.parse(options)
  const files = openFiles(root)
  const initialConfig = readConfig(files)
  const cache = path.join(files.root, initialConfig.isLegacy ? '.agentdesk' : '.taskcontinuum', 'cache')
  makeDirectory(files, cache)
  const lockPath = files.contained(path.join(cache, 'task-creation.lock'))
  let lock: number
  try { lock = fs.openSync(lockPath, 'wx', 0o600) }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      throw new Error('Task creation is busy or has a stale task-creation.lock. Inspect the owning process before manually recovering it; the lock was not removed.')
    }
    throw error
  }
  const lockEntry = { file: lockPath, stat: fs.fstatSync(lock) }
  const owned: OwnedEntry[] = []
  let published = false
  let stagedTask: string | undefined
  try {
    fs.writeFileSync(lock, `${JSON.stringify({ token: randomUUID(), pid: process.pid, at: new Date().toISOString() })}\n`)
    const currentFiles = openFiles(root)
    const state = readState(currentFiles)
    const context = contextOf(currentFiles, state)
    if (state.ids.count >= MAX_TASKS) throw new Error('Creating a task would exceed the 1,000 task limit.')
    const next = Math.max(0, ...state.ids.reserved) + 1
    if (next > 9999) throw new Error('The fixed T-XXXX task ID range is exhausted.')
    const taskId = canonicalTaskIdSchema.parse(`T-${String(next).padStart(4, '0')}`)
    const owner = draft.owner ?? context.defaults.owner
    if (!state.config.members.some((member) => member.id === owner)) throw new Error(`Owner "${owner}" is not a configured workspace member.`)
    const parent = draft.parentId ?? null
    const level = draft.level ?? automaticLevel(state, parent, context.defaults.level)
    checkHierarchy(state, level, parent)
    const now = new Date()
    const slug = draft.slug ?? slugFrom(draft.title)
    const taskRecord = {
      schemaVersion: '1.0' as const,
      id: taskId,
      slug,
      title: draft.title,
      type: draft.type ?? context.defaults.type,
      status: 'backlog' as const,
      priority: draft.priority ?? context.defaults.priority,
      owner,
      summary: summarizeDescription(draft.description),
      relations: { level, parent },
      createdAt: now.toISOString(),
    }
    taskJsonSchema.parse(taskRecord)
    const documents = renderLightweightDocuments(taskRecord, draft)
    const bytes = [...currentFiles.texts.values(), ...documents.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0)
    if (bytes > MAX_BYTES) throw new Error('Creating this task would exceed the 16 MB workspace read limit.')
    const taskRoot = path.resolve(files.root, state.config.paths.tasks)
    makeDirectory(files, taskRoot)
    const baseline = inventory(openFiles(root), state.config)
    if (baseline.signature !== state.ids.signature) throw new Error('Task reservations changed during creation. Retry with fresh context.')
    const destination = files.contained(path.join(taskRoot, `${taskRecord.id}-${taskRecord.slug}`))
    if (fs.existsSync(destination)) throw new Error('The task destination is already occupied.')
    const stage = files.contained(path.join(cache, `task-create-${randomUUID()}`))
    stagedTask = path.join(stage, path.basename(destination))
    for (const directory of [stage, stagedTask]) {
      fs.mkdirSync(files.contained(directory))
      owned.push({ file: directory, stat: fs.lstatSync(directory) })
    }
    for (const [name, content] of documents) {
      if (Buffer.byteLength(content) > 1024 * 1024) throw new Error('Generated task document exceeds the 1 MB file limit.')
      const file = files.contained(path.join(stagedTask, name))
      const fd = fs.openSync(file, 'wx', 0o600)
      try {
        owned.push({ file, stat: fs.fstatSync(fd) })
        fs.writeFileSync(fd, content, 'utf8')
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
    }
    const fresh = openFiles(root)
    const freshConfig = readConfig(fresh)
    if (freshConfig.configPath !== state.configPath ||
        hashOf(fresh.readFileSync(freshConfig.configPath, 'utf8')) !== hashOf(currentFiles.readFileSync(state.configPath, 'utf8')) ||
        inventory(fresh, freshConfig.config).signature !== baseline.signature) {
      throw new Error('Workspace configuration or task IDs changed during creation. Retry with fresh context.')
    }
    assertOwned(files, lockEntry)
    for (const entry of owned) assertOwned(files, entry)
    if (fs.existsSync(files.contained(destination))) throw new Error('The task destination is already occupied.')
    fs.renameSync(files.contained(stagedTask), files.contained(destination))
    published = true
    const directory = path.relative(files.root, destination).split(path.sep).join('/')
    return { taskId, directory, files: [...documents.keys()].map((name) => `${directory}/${name}`) }
  } finally {
    try {
      for (const entry of owned) {
        if (!published || !stagedTask || !inside(stagedTask, entry.file)) assertOwned(files, entry)
      }
      for (const entry of [...owned].reverse()) {
        if (published && stagedTask && inside(stagedTask, entry.file)) continue
        if (entry.stat.isDirectory()) fs.rmdirSync(files.contained(entry.file))
        else fs.unlinkSync(files.contained(entry.file))
      }
    } finally {
      try {
        assertOwned(files, lockEntry)
        fs.unlinkSync(files.contained(lockPath))
      } finally { fs.closeSync(lock) }
    }
  }
}

function collectDirectoryDeletionPlan(
  files: SafeWorkspaceFiles,
  rootDir: string,
  currentDir: string,
  fileEntries: OwnedEntry[],
  dirEntries: OwnedEntry[],
  relativeFiles: string[],
): void {
  const checkedDir = files.contained(currentDir)
  const dirStat = fs.lstatSync(checkedDir)
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error(`Refusing to delete linked or non-directory task path: ${currentDir}`)
  }
  for (const entry of fs.readdirSync(checkedDir, { withFileTypes: true })) {
    if (entry.name.toLowerCase() === '.git') {
      throw new Error(`Refusing to delete task directory containing nested Git metadata (.git): ${path.join(checkedDir, entry.name)}`)
    }
    const childPath = files.contained(path.join(checkedDir, entry.name))
    const childStat = fs.lstatSync(childPath)
    if (childStat.isSymbolicLink()) {
      throw new Error(`Refusing to delete symbolic link inside task directory: ${childPath}`)
    }
    if (childStat.isDirectory()) {
      collectDirectoryDeletionPlan(files, rootDir, childPath, fileEntries, dirEntries, relativeFiles)
    } else if (childStat.isFile()) {
      if (childStat.nlink !== 1) {
        throw new Error(`Refusing to delete hard-linked task file: ${childPath}`)
      }
      fileEntries.push({ file: childPath, stat: childStat })
      relativeFiles.push(path.relative(rootDir, childPath).split(path.sep).join('/'))
    } else {
      throw new Error(`Refusing to delete special file inside task directory: ${childPath}`)
    }
  }
  // Bottom-up order: child directories are pushed before their parent directory.
  dirEntries.push({ file: checkedDir, stat: dirStat })
}

export interface PreparedTaskDeletion {
  readonly deletedTaskIds: string[]
  readonly directories: string[]
  readonly files: string[]
  commit(): void
  release(): void
}

export function prepareTaskDeletion(root: string, rawTaskId: string): PreparedTaskDeletion {
  const targetTaskId = canonicalTaskIdSchema.parse(rawTaskId)
  const files = openFiles(root)
  const initialConfig = readConfig(files)
  const cache = path.join(files.root, initialConfig.isLegacy ? '.agentdesk' : '.taskcontinuum', 'cache')
  makeDirectory(files, cache)
  const lockPath = files.contained(path.join(cache, 'task-creation.lock'))
  let lock: number
  try {
    lock = fs.openSync(lockPath, 'wx', 0o600)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      throw new Error('Another task creation or deletion is currently running. Retry in a moment.')
    }
    throw error
  }
  const lockEntry = { file: lockPath, stat: fs.fstatSync(lock) }
  let released = false
  const release = () => {
    if (released) return
    released = true
    try {
      assertOwned(files, lockEntry)
      fs.unlinkSync(files.contained(lockPath))
    } finally {
      fs.closeSync(lock)
    }
  }

  try {
    fs.writeFileSync(lock, `${JSON.stringify({ token: randomUUID(), pid: process.pid, at: new Date().toISOString(), action: 'delete', taskId: targetTaskId })}\n`)
    const currentFiles = openFiles(root)
    const { config } = readConfig(currentFiles)
    const tasksDir = currentFiles.contained(path.resolve(currentFiles.root, config.paths.tasks))
    if (!currentFiles.existsSync(tasksDir)) {
      throw new Error(`Task ${targetTaskId} does not exist in this workspace.`)
    }

    interface LocatedTask {
      id: string
      parent: string | null
      absoluteDir: string
      relativeDir: string
    }
    const byId = new Map<string, LocatedTask>()
    for (const entry of currentFiles.readdirSync(tasksDir, { withFileTypes: true })) {
      const abs = currentFiles.contained(path.join(tasksDir, entry.name))
      const st = fs.lstatSync(abs)
      if (!st.isDirectory() || st.isSymbolicLink()) continue
      const taskJsonPath = path.join(abs, 'task.json')
      if (!currentFiles.existsSync(taskJsonPath)) continue
      let parsedTask
      try {
        parsedTask = taskJsonSchema.safeParse(JSON.parse(currentFiles.readFileSync(taskJsonPath, 'utf8')))
      } catch {
        continue
      }
      if (!parsedTask.success) continue
      const id = parsedTask.data.id
      if (entry.name !== id && !entry.name.startsWith(`${id}-`)) continue
      if (byId.has(id)) {
        throw new Error(`Duplicate task directory detected for ${id}; resolve manually before deleting.`)
      }
      byId.set(id, {
        id,
        parent: parsedTask.data.relations.parent ?? null,
        absoluteDir: abs,
        relativeDir: path.relative(currentFiles.root, abs).split(path.sep).join('/'),
      })
    }

    const rootEntry = byId.get(targetTaskId)
    if (!rootEntry) {
      throw new Error(`Task ${targetTaskId} does not exist in this workspace.`)
    }

    // Collect targetTaskId plus any descendant child tasks so hierarchy integrity is preserved.
    const queue: string[] = [targetTaskId]
    const seen = new Set<string>([targetTaskId])
    while (queue.length > 0) {
      const cur = queue.shift()!
      for (const candidate of byId.values()) {
        if (candidate.parent === cur && !seen.has(candidate.id)) {
          seen.add(candidate.id)
          queue.push(candidate.id)
        }
      }
    }

    const orderedTargets = [...seen].map((id) => byId.get(id)!).reverse()
    const fileEntries: OwnedEntry[] = []
    const dirEntries: OwnedEntry[] = []
    const allFiles: string[] = []
    const allDirs: string[] = []
    for (const item of orderedTargets) {
      collectDirectoryDeletionPlan(currentFiles, currentFiles.root, item.absoluteDir, fileEntries, dirEntries, allFiles)
      allDirs.push(item.relativeDir)
    }

    let committed = false
    return {
      deletedTaskIds: [...seen],
      directories: allDirs,
      files: allFiles,
      commit: () => {
        if (released || committed) throw new Error('Task deletion plan is no longer active.')
        assertOwned(files, lockEntry)
        // Verify exact (dev, ino) identity of every approved file & directory before mutating disk!
        for (const fEntry of fileEntries) assertOwned(currentFiles, fEntry)
        for (const dEntry of dirEntries) assertOwned(currentFiles, dEntry)
        for (const fEntry of fileEntries) {
          assertOwned(currentFiles, fEntry)
          fs.unlinkSync(currentFiles.contained(fEntry.file))
        }
        for (const dEntry of dirEntries) {
          assertOwned(currentFiles, dEntry)
          fs.rmdirSync(currentFiles.contained(dEntry.file))
        }
        committed = true
      },
      release,
    }
  } catch (error) {
    release()
    throw error
  }
}

export function deleteTaskDocuments(
  root: string,
  rawTaskId: string,
): { deletedTaskIds: string[]; directories: string[]; files: string[] } {
  const plan = prepareTaskDeletion(root, rawTaskId)
  try {
    plan.commit()
    return {
      deletedTaskIds: plan.deletedTaskIds,
      directories: plan.directories,
      files: plan.files,
    }
  } finally {
    plan.release()
  }
}
