import { z } from 'zod'
import { taskStatuses } from './tasks'

export const TASKCONTINUUM_CONFIG_PATH = '.taskcontinuum/config.json'
export const LEGACY_AGENTDESK_CONFIG_PATH = '.agentdesk/config.json'

export const taskLevels = ['epic', 'feature', 'story', 'task', 'subtask'] as const
export type TaskLevel = typeof taskLevels[number]

export const taskTypes = ['feature', 'bug', 'chore', 'spike', 'doc', 'ops'] as const
export type TaskType = typeof taskTypes[number]

export const taskPriorities = ['P0', 'P1', 'P2', 'P3'] as const
export type TaskPriority = typeof taskPriorities[number]

export const taskIdSchema = z.string().regex(/^T-\d{4,}$/, 'Task ID must match T-0001.')
export const canonicalTaskIdSchema = z.string().regex(/^T-\d{4}$/, 'Task ID must match T-0001.')
export const slugSchema = z.string().min(1).max(40).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase kebab-case.')
export const memberIdSchema = z.string().min(1).max(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Invalid member ID.')
export const taskLevelSchema = z.enum(taskLevels)
export const taskTypeSchema = z.enum(taskTypes)
export const taskPrioritySchema = z.enum(taskPriorities)
export const taskStatusSchema = z.enum(taskStatuses)

export const defaultLevels = taskLevels.map((id, rank) => ({
  id,
  rank,
  title: id[0].toUpperCase() + id.slice(1),
}))

export const workspaceMemberSchema = z.object({
  id: memberIdSchema,
  name: z.string().min(1).max(120),
  kind: z.enum(['human', 'agent']).default('human'),
})

export const workspaceLevelConfigSchema = z.object({
  id: taskLevelSchema,
  rank: z.number().int().min(0).max(20),
  title: z.string().min(1).max(60),
})

export const workspaceConfigSchema = z.object({
  schemaVersion: z.enum(['1.0', '1.0.0']),
  workspace: z.string().min(1).max(200),
  taskIdPrefix: z.string().default('T-'),
  taskIdWidth: z.number().int().min(4).max(8).default(4),
  paths: z.object({
    tasks: z.string().min(1).max(1000).default('tasks'),
    archive: z.string().min(1).max(1000).default('archive'),
  }).default({ tasks: 'tasks', archive: 'archive' }),
  levels: z.array(workspaceLevelConfigSchema).min(1).max(16).default(defaultLevels),
  hierarchy: z.object({
    maxDepth: z.number().int().min(1).max(16).default(5),
    strictLevelStep: z.boolean().default(false),
  }).default({ maxDepth: 5, strictLevelStep: false }),
  members: z.array(workspaceMemberSchema).min(1).max(200).default([
    { id: 'owner', name: 'Owner', kind: 'human' },
  ]),
})

export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>

export const taskJsonSchema = z.object({
  schemaVersion: z.enum(['1.0', '1.0.0']),
  id: taskIdSchema,
  slug: z.string().min(1).max(120).optional(),
  title: z.string().min(1).max(500),
  type: z.string().min(1).max(60).default('feature'),
  status: taskStatusSchema,
  priority: taskPrioritySchema,
  owner: z.string().max(120).nullable().optional(),
  summary: z.string().max(8000).nullable().optional(),
  relations: z.object({
    level: z.string().min(1).max(60),
    parent: taskIdSchema.nullable().optional(),
  }),
  today: z.object({
    nextAction: z.string().max(2000).nullable().optional(),
  }).optional(),
  progress: z.object({
    mode: z.enum(['checklist', 'manual', 'rollup']).default('checklist'),
    percent: z.number().min(0).max(100).default(0),
    manualPercent: z.number().min(0).max(100).nullable().optional(),
  }).optional(),
  createdAt: z.string().max(64).optional(),
})

export type TaskJsonRecord = z.infer<typeof taskJsonSchema>

export interface WorkspaceDiagnostic {
  severity: 'error' | 'warn'
  code: string
  message: string
  taskId?: string
  path?: string
  line?: number
}
