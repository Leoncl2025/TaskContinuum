import { taskJsonSchema, workspaceConfigSchema, type TaskJsonRecord, type WorkspaceConfig } from '../../src/shared/workspaceConfig'

export interface TaskSpec {
  id: string
  level?: string
  parent?: string | null
  status?: string
  priority?: string
  manualPercent?: number | null
  progressMode?: string
}

export const LEVELS = [
  { id: 'epic' as const, rank: 0, title: 'Epic' },
  { id: 'feature' as const, rank: 1, title: 'Feature' },
  { id: 'story' as const, rank: 2, title: 'Story' },
  { id: 'task' as const, rank: 3, title: 'Task' },
  { id: 'subtask' as const, rank: 4, title: 'Subtask' },
]

export function makeConfig(overrides: Record<string, unknown> = {}): WorkspaceConfig {
  return workspaceConfigSchema.parse({
    schemaVersion: '1.0',
    workspace: 'fixture',
    levels: LEVELS,
    members: [{ id: 'tester', name: 'Tester', kind: 'human' }],
    ...overrides,
  })
}

export function makeTask(spec: TaskSpec): TaskJsonRecord {
  return taskJsonSchema.parse({
    schemaVersion: '1.0',
    id: spec.id,
    slug: spec.id.toLowerCase(),
    title: `Task ${spec.id}`,
    type: 'feature',
    status: spec.status ?? 'backlog',
    priority: spec.priority ?? 'P1',
    owner: 'tester',
    relations: {
      level: spec.level ?? 'task',
      parent: spec.parent ?? null,
    },
    ...(spec.progressMode || spec.manualPercent !== undefined ? {
      progress: {
        mode: spec.progressMode ?? 'checklist',
        percent: 0,
        manualPercent: spec.manualPercent ?? null,
      },
    } : {}),
  })
}
