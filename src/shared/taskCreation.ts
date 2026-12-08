import { z } from 'zod'
import {
  memberIdSchema,
  slugSchema,
  taskIdSchema,
  taskLevelSchema,
  taskPrioritySchema,
  taskTypeSchema,
  type TaskLevel,
  type TaskPriority,
  type TaskType,
} from './workspaceConfig'
import type { WorkspaceState } from './workspace'

export const taskCreationDraftSchema = z.object({
  title: z.string().trim().min(1, 'Enter a task title.').max(120),
  description: z.string().max(8000).optional(),
  parentId: taskIdSchema.nullable().optional(),
  owner: memberIdSchema.optional(),
  level: taskLevelSchema.optional(),
  type: taskTypeSchema.optional(),
  priority: taskPrioritySchema.optional(),
  slug: slugSchema.optional(),
  acceptance: z.array(
    z.string().trim().min(1).max(500).refine((value) => !/[\r\n]/.test(value), 'Each acceptance criterion must be a single line.'),
  ).max(30).optional(),
}).strict()

export type TaskCreationDraft = z.infer<typeof taskCreationDraftSchema>

export interface TaskCreationContext {
  root: string
  members: Array<{ id: string; name: string }>
  levels: Array<{ id: TaskLevel; title: string; rank: number }>
  parents: Array<{ id: string; title: string; level: TaskLevel }>
  types: TaskType[]
  priorities: TaskPriority[]
  defaults: {
    owner: string
    level: TaskLevel
    type: TaskType
    priority: TaskPriority
  }
}

export interface WorkspaceTaskCreationContext extends TaskCreationContext {
  workspaceId: string
}

export interface CreateWorkspaceTaskRequest {
  workspaceId: string
  draft: TaskCreationDraft
}

export interface CreateWorkspaceTaskResult {
  state: WorkspaceState
  taskId: string
}

export interface TaskAgentInstructionsRequest {
  workspaceId: string
  goal: string
  parentId?: string | null
}
