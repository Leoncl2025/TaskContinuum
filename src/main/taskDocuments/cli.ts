import fs from 'node:fs'
import path from 'node:path'
import { taskJsonSchema, workspaceConfigSchema, type WorkspaceDiagnostic } from '../../shared/workspaceConfig.js'
import { DocumentFiles } from './files.js'
import { createTaskDocuments, readTaskCreationDraft, resolveWorkspaceConfigPath, taskCreationDraftSchema } from './create.js'

export function validateWorkspaceTasks(root: string, only?: string): {
  workspaceName: string
  taskCount: number
  diagnostics: WorkspaceDiagnostic[]
} {
  const files = new DocumentFiles(root)
  const { configPath } = resolveWorkspaceConfigPath(files)
  const config = workspaceConfigSchema.parse(JSON.parse(files.readFileSync(configPath, 'utf8')))
  const diagnostics: WorkspaceDiagnostic[] = []
  const seenIds = new Set<string>()
  let taskCount = 0
  const tasksDir = files.contained(path.resolve(files.root, config.paths.tasks))
  if (files.existsSync(tasksDir)) {
    for (const entry of files.readdirSync(tasksDir, { withFileTypes: true })) {
      const absolute = files.contained(path.join(tasksDir, entry.name))
      if (!fs.lstatSync(absolute).isDirectory()) continue
      const taskFile = path.join(absolute, 'task.json')
      if (!files.existsSync(taskFile)) {
        diagnostics.push({ severity: 'warn', code: 'MISSING_TASK_JSON', path: `${config.paths.tasks}/${entry.name}`, message: 'Directory has no task.json.' })
        continue
      }
      try {
        const parsed = taskJsonSchema.parse(JSON.parse(files.readFileSync(taskFile, 'utf8')))
        if (only && parsed.id !== only) continue
        taskCount++
        if (seenIds.has(parsed.id)) {
          diagnostics.push({ severity: 'error', code: 'DUPLICATE_TASK_ID', taskId: parsed.id, path: `${config.paths.tasks}/${entry.name}/task.json`, message: `Duplicate task ID ${parsed.id}.` })
        }
        seenIds.add(parsed.id)
      } catch (error) {
        diagnostics.push({
          severity: 'error',
          code: 'INVALID_TASK_JSON',
          path: `${config.paths.tasks}/${entry.name}/task.json`,
          message: error instanceof Error ? error.message : 'Invalid task.json.',
        })
      }
    }
  }
  return { workspaceName: config.workspace, taskCount, diagnostics }
}

export function run(args: string[], cwd: string): number {
  const [command, ...options] = args
  if (!command || command === '--help') {
    console.log([
      'task-documents validate [T-0001] [--root <directory>]',
      'task-documents create --title <title> [--description <text>] [--parent T-0001] [--owner <member>] [--level <level>] [--type <type>] [--priority <priority>] [--slug <slug>] [--acceptance <line> ...] [--actor <actor>] --root <directory>',
      'task-documents create --draft <workspace-contained JSON file> [--actor <actor>] --root <directory>',
    ].join('\n'))
    return command ? 0 : 2
  }
  if (command === 'create') return runCreate(options, cwd)
  if (command !== 'validate' && command !== 'check') throw new Error(`Unknown command: ${command}`)
  let root = cwd
  let only: string | undefined
  for (let i = 0; i < options.length; i++) {
    const option = options[i]
    if (option === '--root') {
      const value = options[++i]
      if (!value || value.startsWith('--')) throw new Error('--root requires a directory.')
      root = path.resolve(cwd, value)
    } else if (/^T-\d+$/.test(option) && command === 'validate' && !only) {
      only = option
    } else {
      throw new Error(`Unsupported argument: ${option}`)
    }
  }
  const result = validateWorkspaceTasks(root, only)
  for (const diagnostic of result.diagnostics) {
    console.log(`${diagnostic.severity.toUpperCase()} [${diagnostic.code}] ${diagnostic.taskId ?? diagnostic.path ?? '-'}${diagnostic.line ? `:${diagnostic.line}` : ''}: ${diagnostic.message}`)
  }
  const errors = result.diagnostics.filter((item) => item.severity === 'error').length
  const warnings = result.diagnostics.filter((item) => item.severity === 'warn').length
  console.log(`Workspace: ${result.workspaceName}; tasks: ${result.taskCount}; ${errors} error(s), ${warnings} warning(s).`)
  return errors ? 1 : 0
}

function runCreate(args: string[], cwd: string): number {
  let root = cwd
  let draftFile: string | undefined
  let actor: string | undefined
  const draft: Record<string, unknown> = {}
  const acceptance: string[] = []
  const seen = new Set<string>()
  const fields: Record<string, string> = {
    '--title': 'title', '--description': 'description', '--parent': 'parentId',
    '--owner': 'owner', '--level': 'level', '--type': 'type',
    '--priority': 'priority', '--slug': 'slug',
  }
  for (let i = 0; i < args.length; i++) {
    const option = args[i]
    if (!Object.hasOwn(fields, option) && !['--root', '--draft', '--actor', '--acceptance'].includes(option)) {
      throw new Error(`Unsupported create argument: ${option}`)
    }
    if (seen.has(option) && option !== '--acceptance') throw new Error(`Duplicate create argument: ${option}`)
    seen.add(option)
    const value = args[++i]
    if (value === undefined || value.startsWith('--')) throw new Error(`${option} requires a value.`)
    if (option === '--root') {
      if (!value.trim()) throw new Error('--root requires a directory.')
      root = path.resolve(cwd, value)
    } else if (option === '--draft') {
      if (!value.trim()) throw new Error('--draft requires a JSON file.')
      draftFile = value
    } else if (option === '--actor') actor = value
    else if (option === '--acceptance') acceptance.push(value)
    else draft[fields[option]] = value
  }
  if (acceptance.length) draft.acceptance = acceptance
  if (draftFile !== undefined && Object.keys(draft).length) {
    throw new Error('--draft cannot be combined with title, description, parent, owner, level, type, priority, slug, or acceptance overrides.')
  }
  const parsed = draftFile === undefined ? taskCreationDraftSchema.parse(draft) : readTaskCreationDraft(root, draftFile)
  const result = createTaskDocuments(root, parsed, { actor, source: 'agent' })
  console.log(JSON.stringify({ taskId: result.taskId, directory: result.directory }))
  return 0
}
