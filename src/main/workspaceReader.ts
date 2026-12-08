import { createHash } from 'node:crypto'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkFrontmatter from 'remark-frontmatter'
import { toString } from 'mdast-util-to-string'
import type { AcceptanceItem, TaskRecord } from '../shared/tasks'
import { taskProgress } from '../shared/tasks'
import type { WorkspaceSnapshot } from '../shared/workspace'
import {
  LEGACY_AGENTDESK_CONFIG_PATH,
  TASKCONTINUUM_CONFIG_PATH,
  taskJsonSchema,
  workspaceConfigSchema,
  type WorkspaceDiagnostic,
} from '../shared/workspaceConfig'

const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, ['yaml'])
const maximumFileBytes = 1024 * 1024
const maximumWorkspaceBytes = 16 * 1024 * 1024

function inside(root: string, target: string): boolean {
  const child = relative(root, target)
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
}

async function containedPath(root: string, file: string): Promise<string> {
  if (!inside(root, resolve(file))) throw new Error('Workspace path escapes the selected folder.')
  const canonical = await realpath(file)
  if (!inside(root, canonical)) throw new Error('Workspace link escapes the selected folder.')
  return canonical
}

function documentData(text: string | null, allowPlainCheckboxes = false) {
  const tree = markdown.parse(text ?? '')
  const first = tree.children[0]
  const body = first?.type === 'yaml' ? (text ?? '').slice(first.position?.end.offset ?? 0).trimStart() : text
  const checklist: AcceptanceItem[] = []
  const requirements: string[] = []
  const goals: string[] = []
  const plan: string[] = []
  let firstParagraph = ''
  let autoIndex = 0
  for (const node of tree.children) {
    if (!firstParagraph && node.type === 'paragraph') {
      const candidate = toString(node).replace(/\s+/g, ' ').trim()
      if (candidate) firstParagraph = candidate
    }
    if (node.type === 'table') {
      for (const row of node.children) {
        const id = row.children[0] ? toString(row.children[0]) : ''
        const value = row.children[1] ? toString(row.children[1]).trim() : ''
        if (/^FR-\d+$/.test(id) && value) requirements.push(value)
        if (/^G\d+$/.test(id) && value) goals.push(value)
      }
    }
    if (node.type !== 'list') continue
    for (const item of node.children) {
      const paragraph = item.children[0]
      if (paragraph?.type !== 'paragraph') continue
      const itemText = paragraph.children.filter((child) => child.type !== 'html').map((child) => toString(child)).join('').trim()
      if (node.ordered && itemText) plan.push(itemText)
      if (typeof item.checked !== 'boolean') continue
      const identifier = paragraph.children[0]
      if (identifier?.type === 'inlineCode' && /^CL-\d{3}$/.test(identifier.value)) {
        checklist.push({ id: identifier.value, title: itemText.slice(identifier.value.length).trim(), done: item.checked })
      } else if (allowPlainCheckboxes && itemText) {
        autoIndex += 1
        checklist.push({ id: `#${autoIndex}`, title: itemText, done: item.checked })
      }
    }
  }
  return { body, checklist, requirements, goals, plan, firstParagraph }
}

async function openTaskWorkspace(folder: string) {
  if (!isAbsolute(folder)) throw new Error('Choose an absolute workspace folder.')
  const root = await realpath(folder)
  if (!(await stat(root)).isDirectory()) throw new Error('The workspace must be a folder.')
  const warnings: string[] = []
  let bytesRead = 0
  async function read(relativeFile: string): Promise<string> {
    const file = await containedPath(root, join(root, relativeFile))
    const handle = await open(file, 'r')
    try {
      const details = await handle.stat()
      if (!details.isFile() || details.size > maximumFileBytes) throw new Error(`${relativeFile} exceeds the 1 MB file limit or is not a file.`)
      if (bytesRead + details.size > maximumWorkspaceBytes) throw new Error('The workspace exceeds the 16 MB read limit.')
      const content = await handle.readFile()
      bytesRead += content.byteLength
      if (content.byteLength > maximumFileBytes || bytesRead > maximumWorkspaceBytes) throw new Error('Workspace data changed beyond the read limit. Refresh to retry.')
      return content.toString('utf8')
    } finally { await handle.close() }
  }
  async function readOptional(relativeFile: string): Promise<string | null> {
    try {
      return await read(relativeFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
  let rawConfig: unknown
  try {
    const primaryText = await readOptional(TASKCONTINUUM_CONFIG_PATH)
    const configText = primaryText ?? await readOptional(LEGACY_AGENTDESK_CONFIG_PATH)
    if (configText === null) {
      throw new Error(`Missing ${TASKCONTINUUM_CONFIG_PATH}.`)
    }
    rawConfig = JSON.parse(configText)
  } catch (error) {
    throw new Error(`Choose a Task Continuum workspace containing ${TASKCONTINUUM_CONFIG_PATH} (or legacy ${LEGACY_AGENTDESK_CONFIG_PATH}). ${error instanceof Error ? error.message : ''}`)
  }
  const parsedConfig = workspaceConfigSchema.safeParse(rawConfig)
  if (!parsedConfig.success) throw new Error('The selected folder has an invalid Task Continuum workspace configuration.')
  const config = parsedConfig.data
  if (isAbsolute(config.paths.tasks) || !inside(root, resolve(root, config.paths.tasks))) throw new Error('The configured tasks path must stay inside the workspace.')
  const tasksRoot = await containedPath(root, resolve(root, config.paths.tasks))
  const entries = (await readdir(tasksRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
  if (entries.length > 1000) throw new Error('The workspace exceeds the 1,000 task limit.')
  return { root, config, read, readOptional, warnings, entries: entries.sort((left, right) => left.name.localeCompare(right.name)) }
}

async function* taskEntries({ root, config, read, entries, warnings }: Awaited<ReturnType<typeof openTaskWorkspace>>) {
  const ids = new Set<string>()
  for (const entry of entries) {
    const directory = join(config.paths.tasks, entry.name)
    try {
      const canonical = await containedPath(root, join(root, directory))
      if (!(await stat(canonical)).isDirectory()) continue
      const rawTask: unknown = JSON.parse(await read(join(directory, 'task.json')))
      const parsed = taskJsonSchema.safeParse(rawTask)
      if (!parsed.success) throw new Error('task.json has invalid or unsupported fields.')
      const task = parsed.data
      if (ids.has(task.id)) throw new Error(`Duplicate task ID ${task.id}.`)
      ids.add(task.id)
      yield { task, directory, name: entry.name }
    } catch (error) {
      warnings.push(`${entry.name}: ${error instanceof Error ? error.message : 'Cannot read task.'}`)
    }
  }
}

export type WorkspaceTaskMetadata = Pick<TaskRecord, 'id' | 'title' | 'parentId'>

export async function readTaskWorkspaceMetadata(folder: string): Promise<{ tasks: WorkspaceTaskMetadata[] }> {
  const tasks: WorkspaceTaskMetadata[] = []
  for await (const { task } of taskEntries(await openTaskWorkspace(folder))) {
    tasks.push({ id: task.id, title: task.title, parentId: task.relations.parent ?? undefined })
  }
  return { tasks }
}

export async function readTaskWorkspace(folder: string): Promise<WorkspaceSnapshot> {
  const workspace = await openTaskWorkspace(folder)
  const { root, config, readOptional, warnings } = workspace
  const tasks: TaskRecord[] = []
  const rollupTaskIds = new Set<string>()
  for await (const { task, directory, name } of taskEntries(workspace)) {
    try {
      async function optionalDoc(file: string): Promise<string | null> {
        try {
          return await readOptional(join(directory, file))
        } catch (error) {
          warnings.push(`${name}/${file}: ${error instanceof Error ? error.message : 'Cannot read document.'}`)
          return null
        }
      }
      const readmeRaw = await optionalDoc('README.md')
      if (readmeRaw !== null) {
        const readme = documentData(readmeRaw, true)
        const seen = new Set<string>()
        const items = readme.checklist.filter((item) => {
          if (seen.has(item.id)) { warnings.push(`${name}: Duplicate acceptance ID ${item.id}.`); return false }
          seen.add(item.id)
          return true
        })
        if (task.progress?.mode === 'rollup') rollupTaskIds.add(task.id)
        const fallbackSummary = task.summary ?? (readme.firstParagraph || null)
        tasks.push({
          id: task.id,
          title: task.title,
          kind: task.relations.level === 'epic' ? 'epic' : task.type,
          parentId: task.relations.parent ?? undefined,
          status: task.status,
          priority: task.priority,
          owner: task.owner ?? 'Unassigned',
          summary: fallbackSummary ?? 'No summary recorded.',
          goal: readme.goals.join('\n') || fallbackSummary || 'No goal recorded.',
          nextAction: task.today?.nextAction ?? 'Open a session to work on this task.',
          requirements: readme.requirements,
          plan: readme.plan,
          checklist: items,
          progress: task.progress?.mode === 'manual'
            ? task.progress.manualPercent ?? task.progress.percent
            : task.progress?.mode === 'rollup'
              ? task.progress.percent
              : undefined,
          documents: { readme: readme.body, requirements: readme.body, plan: null, checklist: null },
        })
      } else {
        const requirements = documentData(await optionalDoc('RequirementAnalysis.md'))
        const plan = documentData(await optionalDoc('Plan.md'))
        const checklist = documentData(await optionalDoc('Checklist.md'), true)
        const seen = new Set<string>()
        const items = checklist.checklist.filter((item) => {
          if (seen.has(item.id)) { warnings.push(`${name}: Duplicate acceptance ID ${item.id}.`); return false }
          seen.add(item.id)
          return true
        })
        if (task.progress?.mode === 'rollup') rollupTaskIds.add(task.id)
        tasks.push({
          id: task.id,
          title: task.title,
          kind: task.relations.level === 'epic' ? 'epic' : task.type,
          parentId: task.relations.parent ?? undefined,
          status: task.status,
          priority: task.priority,
          owner: task.owner ?? 'Unassigned',
          summary: task.summary ?? 'No summary recorded.',
          goal: requirements.goals.join('\n') || task.summary || 'No goal recorded.',
          nextAction: task.today?.nextAction ?? 'No next action recorded.',
          requirements: requirements.requirements,
          plan: plan.plan,
          checklist: items,
          progress: task.progress?.mode === 'manual'
            ? task.progress.manualPercent ?? task.progress.percent
            : task.progress?.mode === 'rollup'
              ? task.progress.percent
              : undefined,
          documents: { readme: null, requirements: requirements.body, plan: plan.body, checklist: checklist.body },
        })
      }
    } catch (error) {
      warnings.push(`${name}: ${error instanceof Error ? error.message : 'Cannot read task.'}`)
    }
  }
  if (rollupTaskIds.size > 0) {
    const childrenByParent = new Map<string, TaskRecord[]>()
    for (const item of tasks) {
      if (!item.parentId) continue
      const list = childrenByParent.get(item.parentId) ?? []
      list.push(item)
      childrenByParent.set(item.parentId, list)
    }
    for (const item of tasks) {
      if (!rollupTaskIds.has(item.id)) continue
      const children = childrenByParent.get(item.id)
      if (children?.length) {
        item.progress = Math.round(children.reduce((sum, child) => sum + taskProgress(child), 0) / children.length)
      }
    }
  }
  const diagnostics: WorkspaceDiagnostic[] = []
  return {
    id: createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex'),
    name: basename(root), title: config.workspace, root, tasks, warnings, diagnostics, loadedAt: new Date().toISOString(),
  }
}