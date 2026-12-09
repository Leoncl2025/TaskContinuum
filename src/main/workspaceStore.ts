import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { DeleteWorkspaceTaskResult, WorkspaceDescriptor, WorkspaceRepositoryPushPlan, WorkspaceRepositoryStatus, WorkspaceSnapshot, WorkspaceState } from '../shared/workspace'
import { readTaskWorkspace } from './workspaceReader'
import { readRepositorySessionLinks, removeRepositorySessionLink, sessionOwnerSchema, updateRepositoryAgentHostLink } from './repositorySessionLinks'
import { taskSessionLinks, type SessionLinksSnapshot, type SessionOwner } from '../shared/sessionBindings'
import { readClientIdentity } from './clientIdentity'
import { recordLocalLink } from './linkedSessionPolicy'
import type { AgentHostTarget } from '../shared/agentHost'
import { agentHostChatIdSchema, agentHostKey, agentHostSessionIdSchema, agentHostTargetSchema } from './agentHostProtocol'
import { createWorkspaceRepositorySchema, repositoryPushRequestSchema, workspaceRepositoryIdSchema, WorkspaceRepositoryService } from './workspaceRepository'
import { createTaskDocuments, getTaskCreationContext, prepareTaskDeletion } from './taskDocuments/create'
import type { CreateWorkspaceTaskResult, WorkspaceTaskCreationContext } from '../shared/taskCreation'
import { createWorkspaceTaskRequestSchema, taskAgentInstructions, taskAgentInstructionsRequestSchema } from './workspaceTaskCreation'
import { GitReplica } from './remoteConfig/git'

const descriptorSchema = z.object({ id: z.string().regex(/^[a-f\d]{64}$/), name: z.string().max(300), title: z.string().max(200), root: z.string().min(1).max(4096) })
const stateSchema = z.object({ currentId: z.string().nullable(), recent: z.array(descriptorSchema).max(10) })
const linkRequestSchema = z.object({
  workspaceId: z.string().regex(/^[a-f\d]{64}$/), taskId: z.string().regex(/^T-\d{4,}$/),
  expectedRevision: z.string().regex(/^[a-f\d]{64}$/).nullable(),
}).strict()
const linkChangeSchema = z.union([
  linkRequestSchema.extend({
    sessionId: agentHostSessionIdSchema,
    agentHost: z.object({ chatId: agentHostChatIdSchema }).strict(),
    owner: sessionOwnerSchema,
  }),
  linkRequestSchema.extend({ sessionId: z.null(), detachTarget: agentHostTargetSchema.optional() }),
])

function descriptor(snapshot: WorkspaceSnapshot): WorkspaceDescriptor {
  return { id: snapshot.id, name: snapshot.name, title: snapshot.title, root: snapshot.root }
}

function visibleLinks(snapshot: SessionLinksSnapshot, localOwner?: SessionOwner): SessionLinksSnapshot {
  return { document: snapshot.document, revision: snapshot.revision, ...(localOwner ? { localOwner } : {}) }
}

export interface DeleteWorkspaceTaskHooks {
  disposeBoundSession?(root: string, target: AgentHostTarget, beforeCommit: () => Promise<void>): Promise<void>
  deleteTaskGroups?(root: string, deletedTaskIds: readonly string[]): Promise<void>
}

export class WorkspaceStore {
  private readonly stateFile: string
  private readonly startupFolder?: string
  private state: WorkspaceState = { current: null, recent: [] }
  private loading?: Promise<void>
  private pending: Promise<unknown> = Promise.resolve()
  private readonly activePublications = new Set<Promise<void>>()
  private pendingSelections = 0

  constructor(private readonly stateDirectory: string, startupFolder?: string, private readonly verifyAgentHost?: (root: string, target: AgentHostTarget) => Promise<AgentHostTarget>, private readonly repositories = new WorkspaceRepositoryService()) {
    this.stateFile = join(stateDirectory, 'workspaces.json')
    this.startupFolder = startupFolder
  }

  async flush(): Promise<void> {
    await this.loading?.catch(() => undefined)
    await this.pending.catch(() => undefined)
    if (this.activePublications.size > 0) {
      await Promise.allSettled([...this.activePublications])
    }
    await this.pending.catch(() => undefined)
  }

  private load(): Promise<void> {
    this.loading ??= (async () => {
      let currentId: string | null = null
      try {
        if ((await stat(this.stateFile)).size > 65536) throw new Error('Workspace history exceeds its size limit.')
        const saved = stateSchema.parse(JSON.parse(await readFile(this.stateFile, 'utf8')))
        this.state.recent = saved.recent
        currentId = saved.currentId
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.state.warning = 'Saved workspace history could not be read. Open a workspace folder to continue.'
      }
      const root = this.startupFolder ?? this.state.recent.find((item) => item.id === currentId)?.root
      if (!root) return
      try {
        const current = await readTaskWorkspace(root)
        this.state = { current, recent: [descriptor(current), ...this.state.recent.filter((item) => item.id !== current.id)].slice(0, 10) }
        if (this.startupFolder) await this.save(this.state)
      } catch (error) {
        this.state.warning = `The previous workspace could not be opened: ${error instanceof Error ? error.message : 'Folder unavailable.'}`
      }
    })()
    return this.loading
  }

  private async save(next: WorkspaceState): Promise<void> {
    const content = JSON.stringify({ currentId: next.current?.id ?? null, recent: next.recent }, null, 2) + '\n'
    await mkdir(dirname(this.stateFile), { recursive: true })
    const temporary = `${this.stateFile}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.stateFile)
    } finally { await rm(temporary, { force: true }) }
  }

  private update<Result>(action: () => Promise<Result>, changesSelection = false): Promise<Result> {
    if (changesSelection) this.pendingSelections++
    const work = this.pending.then(async () => { await this.load(); return action() })
      .finally(() => { if (changesSelection) this.pendingSelections-- })
    this.pending = work.catch(() => undefined)
    return work
  }

  async getCurrentRoot(): Promise<string> {
    await this.load()
    // Binding guards may hold the configuration queue while a workspace link
    // read waits on it. Identity checks must not wait on that workspace queue.
    if (this.pendingSelections) throw new Error('The workspace selection is changing. Wait for it to finish and retry the original operation.')
    if (!this.state.current) throw new Error('Open a real task workspace before using shared sessions.')
    return this.state.current.root
  }

  async getState(): Promise<WorkspaceState> {
    await this.pending
    await this.load()
    return structuredClone(this.state)
  }

  private async open(root: string): Promise<WorkspaceState> {
    const current = await readTaskWorkspace(root)
    const next: WorkspaceState = { current, recent: [descriptor(current), ...this.state.recent.filter((item) => item.id !== current.id)].slice(0, 10) }
    await this.save(next)
    this.state = next
    return structuredClone(next)
  }

  openFolder(root: string): Promise<WorkspaceState> { return this.update(() => this.open(root), true) }

  createRepository(value: unknown): Promise<WorkspaceState> {
    return this.update(async () => {
      const request = createWorkspaceRepositorySchema.parse(value)
      const root = await this.repositories.create(request)
      try { return await this.open(root) } catch (error) {
        throw new Error(`The repository was created at ${root}, but could not be selected or saved. Use Open existing to recover it. ${error instanceof Error ? error.message : 'Workspace history could not be saved.'}`)
      }
    }, true)
  }

  getRepositoryStatus(value: unknown): Promise<WorkspaceRepositoryStatus> {
    return this.update(() => this.repositories.status(this.repositoryWorkspace(workspaceRepositoryIdSchema.parse(value))))
  }

  getTaskCreationContext(value: unknown): Promise<WorkspaceTaskCreationContext> {
    return this.update(async () => {
      const workspace = this.repositoryWorkspace(workspaceRepositoryIdSchema.parse(value))
      return { workspaceId: workspace.id, ...getTaskCreationContext(workspace.root) }
    })
  }

  async createTask(value: unknown): Promise<CreateWorkspaceTaskResult> {
    const request = createWorkspaceTaskRequestSchema.parse(value)
    const { workspace, created, initialState } = await this.update(async () => {
      const current = this.repositoryWorkspace(request.workspaceId)
      const createdFiles = createTaskDocuments(current.root, request.draft, { source: 'ui' })
      try {
        const state = await this.open(current.root)
        return { workspace: current, created: createdFiles, initialState: state }
      } catch (error) {
        throw new Error(`Task ${createdFiles.taskId} was created at ${createdFiles.directory}, but the workspace could not be refreshed. Use Refresh workspace instead of creating it again. ${error instanceof Error ? error.message : 'Workspace history could not be saved.'}`)
      }
    })
    let publicationError: string | undefined
    const publishCreateWork = (async () => {
      try {
        const git = await GitReplica.open({
          workspaceRoot: workspace.root, stateDirectory: join(this.stateDirectory, 'task-publication', workspace.id), prepare: false,
        })
        try { await git.publishCreatedTask(created.taskId, created.directory, created.files) }
        finally { await git.close() }
      } catch (error) {
        publicationError = `Task ${created.taskId} was created locally, but automatic Git publication did not complete. ${error instanceof Error ? error.message : 'Check repository access and publish the task in terminal Git.'} Do not create the task again.`
      }
    })()
    this.activePublications.add(publishCreateWork)
    try {
      await publishCreateWork
    } finally {
      this.activePublications.delete(publishCreateWork)
    }
    if (!publicationError) return { state: initialState, taskId: created.taskId }
    const state = await this.update(async () => {
      if (this.state.current?.id === workspace.id) {
        this.state.warning = publicationError
        const next = structuredClone(this.state)
        next.warning = publicationError
        return next
      }
      return { ...initialState, warning: publicationError }
    })
    return { state, taskId: created.taskId }
  }

  async deleteTask(
    value: unknown,
    hooksOrBeforeRemove?: DeleteWorkspaceTaskHooks | ((root: string, deletedTaskIds: readonly string[]) => Promise<void>),
  ): Promise<DeleteWorkspaceTaskResult> {
    const request = z.object({
      workspaceId: workspaceRepositoryIdSchema,
      taskId: z.string().regex(/^T-\d{4}$/),
      deleteBoundSessions: z.boolean().optional(),
    }).strict().parse(value)
    const hooks: DeleteWorkspaceTaskHooks = typeof hooksOrBeforeRemove === 'function'
      ? { deleteTaskGroups: hooksOrBeforeRemove }
      : hooksOrBeforeRemove ?? {}

    const { workspace, deleted, initialState } = await this.update(async () => {
      const current = this.repositoryWorkspace(request.workspaceId)
      const plan = prepareTaskDeletion(current.root, request.taskId)
      try {
        const deletedSet = new Set(plan.deletedTaskIds)
        const localOwner = await this.localOwner()
        let linksSnapshot: SessionLinksSnapshot | undefined
        try {
          linksSnapshot = await readRepositorySessionLinks(current.root)
        } catch {
          linksSnapshot = undefined
        }

        if (request.deleteBoundSessions && hooks.disposeBoundSession && linksSnapshot) {
          const outsideKeys = new Set<string>()
          for (const taskId of Object.keys(linksSnapshot.document.bindings)) {
            if (deletedSet.has(taskId)) continue
            for (const link of taskSessionLinks(linksSnapshot.document.bindings, taskId)) {
              outsideKeys.add(agentHostKey(link))
            }
          }
          const plannedDisposals: Array<{ taskId: string; target: AgentHostTarget }> = []
          const seenTargetKeys = new Set<string>()
          for (const taskId of plan.deletedTaskIds) {
            for (const link of taskSessionLinks(linksSnapshot.document.bindings, taskId)) {
              const key = agentHostKey(link)
              if (outsideKeys.has(key) || seenTargetKeys.has(key)) continue
              seenTargetKeys.add(key)
              plannedDisposals.push({
                taskId,
                target: { sessionId: link.sessionId, chatId: link.chatId, owner: link.owner },
              })
            }
          }

          const disposedItems: Array<{ taskId: string; target: AgentHostTarget }> = []
          let disposeFailure: unknown
          for (const item of plannedDisposals) {
            try {
              await hooks.disposeBoundSession(current.root, item.target, async () => {
                this.repositoryWorkspace(request.workspaceId)
              })
              disposedItems.push(item)
            } catch (error) {
              disposeFailure = error
              break
            }
          }

          if (disposeFailure) {
            // Unlink only sessions already disposed so remaining failed sessions and task files stay intact & recoverable.
            for (const done of disposedItems) {
              try {
                linksSnapshot = await removeRepositorySessionLink(current.root, done.taskId, linksSnapshot.revision, done.target)
                const stillLinked = taskSessionLinks(linksSnapshot.document.bindings, done.taskId)
                const remainingLocal = stillLinked.find((item) => item.owner.clientId === localOwner?.clientId)
                await recordLocalLink(this.stateDirectory, current.root, done.taskId, remainingLocal, localOwner)
              } catch {
                // Keep remaining bindings untouched on partial cleanup error.
              }
            }
            throw new Error(
              `Bound Agent Host session could not be deleted (${disposeFailure instanceof Error ? disposeFailure.message : 'Host unavailable'}). Task ${request.taskId} and remaining sessions were retained.`,
              { cause: disposeFailure },
            )
          }
        }

        if (hooks.deleteTaskGroups) {
          await hooks.deleteTaskGroups(current.root, plan.deletedTaskIds)
        }

        this.repositoryWorkspace(request.workspaceId)
        plan.commit()

        if (linksSnapshot) {
          try {
            let latestLinks = await readRepositorySessionLinks(current.root)
            for (const id of plan.deletedTaskIds) {
              if (taskSessionLinks(latestLinks.document.bindings, id).length > 0) {
                latestLinks = await removeRepositorySessionLink(current.root, id, latestLinks.revision)
              }
              await recordLocalLink(this.stateDirectory, current.root, id, undefined, localOwner)
            }
          } catch {
            for (const id of plan.deletedTaskIds) {
              await recordLocalLink(this.stateDirectory, current.root, id, undefined, localOwner).catch(() => undefined)
            }
          }
        } else {
          for (const id of plan.deletedTaskIds) {
            await recordLocalLink(this.stateDirectory, current.root, id, undefined, localOwner).catch(() => undefined)
          }
        }

        const state = await this.open(current.root)
        return {
          workspace: current,
          deleted: {
            deletedTaskIds: plan.deletedTaskIds,
            directories: plan.directories,
            files: plan.files,
          },
          initialState: state,
        }
      } finally {
        plan.release()
      }
    })

    if (deleted.files.length > 0) {
      const publishDeleteWork = (async () => {
        try {
          const git = await GitReplica.open({
            workspaceRoot: workspace.root,
            stateDirectory: join(this.stateDirectory, 'task-publication', workspace.id),
            prepare: false,
          })
          try {
            await git.publishDeletedTasks(deleted.deletedTaskIds, deleted.directories, deleted.files)
          } finally {
            await git.close()
          }
        } catch {
          // Local deletion and binding cleanup already succeeded; uncommitted/offline Git repos stay unblocked.
        }
      })()
      this.activePublications.add(publishDeleteWork)
      try {
        await publishDeleteWork
      } finally {
        this.activePublications.delete(publishDeleteWork)
      }
    }

    return { state: initialState, deletedTaskIds: deleted.deletedTaskIds }
  }

  getTaskAgentInstructions(value: unknown, cliPath?: string): Promise<string> {
    return this.update(async () => {
      const request = taskAgentInstructionsRequestSchema.parse(value)
      const workspace = this.repositoryWorkspace(request.workspaceId)
      return taskAgentInstructions(getTaskCreationContext(workspace.root), request, cliPath)
    })
  }

  getRepositoryCreationUrl(value: unknown): Promise<string> {
    return this.update(async () => this.repositories.creationUrl(this.repositoryWorkspace(workspaceRepositoryIdSchema.parse(value))))
  }

  getRepositoryPushPlan(value: unknown): Promise<WorkspaceRepositoryPushPlan> {
    return this.update(async () => {
      const request = repositoryPushRequestSchema.parse(value)
      return this.repositories.preparePush(this.repositoryWorkspace(request.workspaceId), request.remoteUrl)
    })
  }

  verifyRepositoryPublication(value: unknown): Promise<{ url: string }> {
    return this.update(async () => {
      const request = repositoryPushRequestSchema.parse(value)
      return this.repositories.verifyPublication(this.repositoryWorkspace(request.workspaceId), request.remoteUrl)
    })
  }

  private repositoryWorkspace(workspaceId: string): WorkspaceSnapshot {
    const workspace = this.state.current
    if (!workspace || workspace.id !== workspaceId) throw new Error('The active workspace changed. Select the intended workspace before continuing.')
    return workspace
  }

  openRecent(id: unknown): Promise<WorkspaceState> {
    return this.update(async () => {
      const selected = this.state.recent.find((item) => typeof id === 'string' && item.id === id)
      if (!selected) throw new Error('That workspace is not in the recent list. Use Open workspace folder.')
      return this.open(selected.root)
    }, true)
  }

  refresh(): Promise<WorkspaceState> {
    return this.update(async () => this.state.current ? this.open(this.state.current.root) : structuredClone(this.state))
  }

  closeWorkspace(): Promise<WorkspaceState> {
    return this.update(async () => {
      const next = { current: null, recent: this.state.recent }
      await this.save(next)
      this.state = next
      return structuredClone(next)
    }, true)
  }

  private selectedWorkspace(workspaceId: unknown): WorkspaceSnapshot {
    const workspace = this.state.current
    if (!workspace || workspace.id !== workspaceId) throw new Error('The active workspace changed. Reopen the task before changing its session link.')
    return workspace
  }

  getSessionLinks(workspaceId: unknown): Promise<SessionLinksSnapshot> {
    return this.update(async () => visibleLinks(await readRepositorySessionLinks(this.selectedWorkspace(workspaceId).root), await this.localOwner()))
  }

  private async localOwner(): Promise<SessionOwner> {
    const { clientId, machineName } = await readClientIdentity(this.stateDirectory)
    return { clientId, machineName }
  }

  updateSessionLink(value: unknown): Promise<SessionLinksSnapshot> {
    return this.update(async () => {
      const request = linkChangeSchema.parse(value)
      const workspace = this.selectedWorkspace(request.workspaceId)
      if (request.sessionId !== null && !(await readTaskWorkspace(workspace.root)).tasks.some((task) => task.id === request.taskId)) {
        throw new Error('This task no longer exists in the selected workspace.')
      }
      const localOwner = await this.localOwner()
      let saved: SessionLinksSnapshot
      if (request.sessionId === null) {
        saved = await removeRepositorySessionLink(workspace.root, request.taskId, request.expectedRevision, request.detachTarget)
        await recordLocalLink(this.stateDirectory, workspace.root, request.taskId, undefined, localOwner, request.detachTarget)
      } else {
        if (!this.verifyAgentHost) throw new Error('Agent Host links require a verified target and its owner. The Agent Host verifier is unavailable.')
        const target = agentHostTargetSchema.parse({ ...request.agentHost, sessionId: request.sessionId, owner: request.owner })
        const verified = agentHostTargetSchema.parse(await this.verifyAgentHost(workspace.root, target))
        if (agentHostKey(verified) !== agentHostKey(target)) throw new Error('The verified Agent Host identity changed.')
        saved = await updateRepositoryAgentHostLink(workspace.root, request.taskId, verified, request.expectedRevision)
        await recordLocalLink(this.stateDirectory, workspace.root, request.taskId, { provider: 'agent-host', ...verified }, localOwner)
      }
      return visibleLinks(saved, localOwner)
    })
  }
}