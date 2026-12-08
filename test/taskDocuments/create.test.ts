import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTaskDocuments, getTaskCreationContext, readTaskCreationDraft } from '../../src/main/taskDocuments/create'
import { run } from '../../src/main/taskDocuments/cli'
import { readTaskWorkspace } from '../../src/main/workspaceReader'
import { taskJsonSchema } from '../../src/shared/workspaceConfig'
import { makeConfig, makeTask } from './fixtures'

const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function fixture(options: { legacy?: boolean; overrides?: Record<string, unknown> } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'taskcon-lightweight-create-')))
  roots.push(root)
  const config = makeConfig(options.overrides)
  const configDir = path.join(root, options.legacy ? '.agentdesk' : '.taskcontinuum')
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`)
  return { root, config }
}

describe('lightweight Option A task creation and legacy compatibility', () => {
  it('creates lightweight task.json + free-form README.md without frontmatter or .agentdesk overhead', async () => {
    const { root } = fixture()
    fs.mkdirSync(path.join(root, '.git'))
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')

    const result = createTaskDocuments(root, {
      title: '  Create a lightweight task  ',
      description: 'Free-form Markdown notes and design decisions.\n\nSecond paragraph.',
      acceptance: ['Ship without YAML frontmatter', 'Support plain GFM checkboxes'],
    })

    expect(result).toEqual({
      taskId: 'T-0001',
      directory: 'tasks/T-0001-create-a-lightweight-task',
      files: [
        'tasks/T-0001-create-a-lightweight-task/task.json',
        'tasks/T-0001-create-a-lightweight-task/README.md',
      ],
    })

    const taskDir = path.join(root, 'tasks', 'T-0001-create-a-lightweight-task')
    expect(fs.readdirSync(taskDir).sort()).toEqual(['README.md', 'task.json'])

    const parsedTask = taskJsonSchema.parse(JSON.parse(fs.readFileSync(path.join(taskDir, 'task.json'), 'utf8')))
    expect(parsedTask).toMatchObject({
      schemaVersion: '1.0',
      id: 'T-0001',
      slug: 'create-a-lightweight-task',
      title: 'Create a lightweight task',
      type: 'feature',
      status: 'backlog',
      priority: 'P2',
      owner: 'tester',
      summary: 'Free-form Markdown notes and design decisions.',
      relations: { level: 'task', parent: null },
    })

    const readme = fs.readFileSync(path.join(taskDir, 'README.md'), 'utf8')
    expect(readme.startsWith('---\n')).toBe(false)
    expect(readme).toContain('# Create a lightweight task')
    expect(readme).toContain('Free-form Markdown notes and design decisions.')
    expect(readme).toContain('- [ ] Ship without YAML frontmatter')
    expect(readme).toContain('- [ ] Support plain GFM checkboxes')
    expect(fs.readdirSync(path.join(root, '.taskcontinuum', 'cache'))).toEqual([])

    const loaded = await readTaskWorkspace(root)
    expect(loaded.warnings).toEqual([])
    expect(loaded.tasks).toHaveLength(1)
    expect(loaded.tasks[0]).toMatchObject({
      id: 'T-0001',
      title: 'Create a lightweight task',
      summary: 'Free-form Markdown notes and design decisions.',
      checklist: [
        { id: '#1', title: 'Ship without YAML frontmatter', done: false },
        { id: '#2', title: 'Support plain GFM checkboxes', done: false },
      ],
    })
    expect(loaded.tasks[0].documents?.readme).toContain('Free-form Markdown notes and design decisions.')
  })

  it('supports legacy .agentdesk/config.json workspaces, hierarchy ranks, archived ID reservations, and draft reading', () => {
    const { root } = fixture({ legacy: true })
    const parentTask = makeTask({ id: 'T-0004', level: 'story' })
    const parentDir = path.join(root, 'tasks', 'T-0004-parent')
    fs.mkdirSync(parentDir, { recursive: true })
    fs.writeFileSync(path.join(parentDir, 'task.json'), JSON.stringify(parentTask, null, 2))

    // Archived task T-0007 reserves its ID so next allocated ID is T-0008.
    const archiveDir = path.join(root, 'archive', 'T-0007-old')
    fs.mkdirSync(archiveDir, { recursive: true })

    const context = getTaskCreationContext(root)
    expect(context.parents).toEqual([{ id: 'T-0004', title: 'Task T-0004', level: 'story' }])

    const draftPath = path.join(root, '.agentdesk', 'cache', 'draft.json')
    fs.mkdirSync(path.dirname(draftPath), { recursive: true })
    fs.writeFileSync(draftPath, JSON.stringify({
      title: 'Child implementation',
      parentId: 'T-0004',
    }))

    const parsedDraft = readTaskCreationDraft(root, '.agentdesk/cache/draft.json')
    const created = createTaskDocuments(root, parsedDraft, { source: 'agent', actor: 'copilot' })
    expect(created.taskId).toBe('T-0008')

    const childTask = taskJsonSchema.parse(JSON.parse(fs.readFileSync(path.join(root, created.directory, 'task.json'), 'utf8')))
    expect(childTask.relations).toEqual({ level: 'task', parent: 'T-0004' })

    expect(() => createTaskDocuments(root, { title: 'Invalid rank', parentId: 'T-0004', level: 'epic' }))
      .toThrow(/hierarchy/)
    expect(run(['validate', '--root', root], root)).toBe(0)
  })
})
