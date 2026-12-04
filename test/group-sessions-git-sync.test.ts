// @vitest-environment node
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentHostTarget } from '../src/shared/agentHost'
import { newSshKeyPair } from '../src/main/devTunnel/sessionSsh'
import { GroupSessionService } from '../src/main/groupSessionService'
import { RemoteSyncScheduler } from '../src/main/remoteConfig/scheduler'
import { WorkspaceSyncService } from '../src/main/remoteConfig/service'
import type { WorkspaceSyncOptions } from '../src/main/remoteConfig/service'
import { WorkspaceGitReplica as GitReplica } from '../src/main/remoteConfig/workspaceGit'
import { readRepositorySessionLinks, updateRepositoryAgentHostLink } from '../src/main/repositorySessionLinks'
import { VSCodeDeviceClient } from '../src/main/vscodeDeviceClient'
import { VSCodeDeviceHost } from '../src/main/vscodeDeviceHost'
import { makeConfig, makeTask } from './taskDocuments/fixtures'

const execute = promisify(execFile)
const roots: string[] = []
const cleanup: (() => Promise<void>)[] = []

beforeEach(() => {
  const request = RemoteSyncScheduler.prototype.request
  vi.spyOn(RemoteSyncScheduler.prototype, 'request').mockImplementation(function (this: RemoteSyncScheduler, reason) {
    if (reason !== 'interval') request.call(this, reason)
  })
})

afterEach(async () => {
  const failures: unknown[] = []
  try {
    for (const close of cleanup.splice(0).reverse()) {
      try { await close() } catch (error) { failures.push(error) }
    }
    for (const root of roots.splice(0)) {
      try { await rm(root, { recursive: true, force: true }) } catch (error) { failures.push(error) }
    }
  } finally {
    vi.restoreAllMocks()
  }
  if (failures.length) throw new AggregateError(failures, 'Group session git sync fixture cleanup failed.')
})

async function git(root: string, ...args: string[]) {
  return (await execute('git', ['--no-pager', '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', ...args], { cwd: root, timeout: 30000 })).stdout.trim()
}

async function seedWorkspaceFiles(selectedRoot: string) {
  await mkdir(join(selectedRoot, '.agentdesk'), { recursive: true })
  const taskDir = join(selectedRoot, 'tasks', 'T-0001-t-0001')
  await mkdir(taskDir, { recursive: true })
  await writeFile(join(selectedRoot, '.agentdesk', 'config.json'), JSON.stringify(makeConfig()))
  await writeFile(join(taskDir, 'task.json'), JSON.stringify(makeTask({ id: 'T-0001' })))
  for (const [file, kind] of [['RequirementAnalysis.md', 'requirement-analysis'], ['Plan.md', 'plan'], ['Checklist.md', 'checklist']]) {
    await writeFile(join(taskDir, file), `---\ndoc: ${kind}\nupdated: "2026-09-14"\n---\n`)
  }
}

async function createMultiTerminalFixture(count = 2) {
  const root = await mkdtemp(join(tmpdir(), 'tc-group-git-sync-'))
  roots.push(root)
  const remote = join(root, 'remote.git')
  await git(root, 'init', '--bare', '--initial-branch=main', remote)
  const initial = join(root, 'seed')
  await git(root, 'clone', remote, initial)
  await git(initial, 'config', 'core.autocrlf', 'false')
  await git(initial, 'config', 'user.name', 'Test')
  await git(initial, 'config', 'user.email', 'test@example.invalid')
  await writeFile(join(initial, 'README.md'), 'Workspace repository.\n')
  await seedWorkspaceFiles(initial)
  await git(initial, 'add', '.')
  await git(initial, 'commit', '-m', 'Initialize workspace')
  await git(initial, 'push', '-u', 'origin', 'main')

  const terminals = []

  for (let index = 0; index < count; index++) {
    const name = String.fromCharCode(65 + index)
    const checkout = join(root, `terminal-${name}`)
    await git(root, 'clone', remote, checkout)
    await git(checkout, 'config', 'core.autocrlf', 'false')
    const data = join(root, `data-${name}`)
    await mkdir(data, { recursive: true })

    const identity = { clientId: randomUUID(), username: 'lianc', machineName: `Terminal-${name}` }
    const clientKey = newSshKeyPair()
    const hostKey = newSshKeyPair()
    const tunnelId = `terminal-${name.toLowerCase()}.test`

    const tunnels: WorkspaceSyncOptions['tunnels'] = {
      publish: async () => {},
      publicEndpoint: () => ({ tunnelId, sshPort: 2222 + index, hostPublicKey: hostKey.publicKey }),
      authorize: (_grant, publicKey) => ({ kind: 'dev-tunnel', tunnelId, sshPort: 2222 + index, hostPublicKey: hostKey.publicKey, clientPublicKey: publicKey }),
      authorizeTrust: (_id, publicKey) => ({ kind: 'dev-tunnel', tunnelId, sshPort: 2222 + index, hostPublicKey: hostKey.publicKey, clientPublicKey: publicKey }),
      revoke: () => {},
      connect: async () => { throw new Error('Git-only sync fixture does not open SSH tunnels.') },
    }

    const protector = {
      available: () => true,
      encrypt: (value: string) => Buffer.from(value),
      decrypt: (value: Buffer) => value.toString('utf8'),
    }
    const host = new VSCodeDeviceHost(data, protector)
    cleanup.push(() => host.close())

    const serviceRef: { current?: WorkspaceSyncService } = {}
    const devices = new VSCodeDeviceClient(
      data,
      protector,
      (invitation, signal) => tunnels.connect(invitation.devTunnel, invitation.id, invitation.port, signal),
      async () => {},
      (wsRoot, owner, signal) => serviceRef.current!.whenOwnerConnected(wsRoot, owner, signal),
    )
    cleanup.push(async () => devices.close())

    const onGroupChanged = vi.fn()
    const groupSessions = new GroupSessionService({
      directory: data,
      collaboration: {
        forWorkspace: () => ({
          listSessions: async () => ({ collaboration: { queuedCount: 0 }, sessions: [] }),
          readContext: async () => { throw new Error('unused') },
          sendMessage: async (req) => ({
            messageId: req.messageId,
            taskId: req.taskId ?? 'T-0001',
            targetRef: req.targetRef,
            state: 'delivered' as const,
            turnId: req.messageId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }),
          messageStatus: async (id) => ({
            messageId: id,
            taskId: 'T-0001',
            targetRef: 'tc-session:v1:stub',
            state: 'delivered' as const,
            turnId: id,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }),
        }),
      },
      agentHosts: {
        authorize: async () => {},
        connection: async () => ({
          retain: () => () => {},
          listen: () => () => {},
          open: async () => {},
          view: { state: 'connected', canSend: true, readOnly: false, terminals: {} },
        }) as never,
      },
      identity: async () => identity,
      onChange: onGroupChanged,
    })
    cleanup.push(() => groupSessions.close())

    let publicationGate: Promise<void> | undefined
    let releasePublication: (() => void) | undefined
    let syncCalls = 0

    const service = new WorkspaceSyncService({
      directory: data,
      identity: async () => identity,
      keys: { get: async (purpose) => purpose === 'client' ? clientKey : hostKey },
      tunnels,
      host,
      devices,
      groupSessions,
      onChange: () => {},
      createReplica: async (options) => {
        const replica = await GitReplica.open(options)
        return {
          root: replica.root,
          workspaceRelativePath: replica.workspaceRelativePath,
          remote: replica.remote,
          branch: replica.branch,
          upstreamUrl: replica.upstreamUrl,
          assertUpstream: () => replica.assertUpstream(),
          sync: async (files, syncOpts) => {
            syncCalls++
            if (publicationGate) {
              await new Promise<void>((resolve, reject) => {
                const abort = () => reject(new Error('Delayed publication canceled.'))
                syncOpts?.signal?.addEventListener('abort', abort, { once: true })
                void publicationGate!.then(() => {
                  syncOpts?.signal?.removeEventListener('abort', abort)
                  resolve()
                })
              })
            }
            return replica.sync(files, syncOpts)
          },
          close: () => replica.close(),
        }
      },
    })
    serviceRef.current = service
    groupSessions.setConfigSyncNotifier((wsRoot) => service.notifyGroupSessionChanged(wsRoot))
    cleanup.push(() => service.close())
    cleanup.push(async () => { releasePublication?.() })

    terminals.push({
      checkout,
      data,
      identity,
      service,
      groupSessions,
      onGroupChanged,
      getSyncCalls: () => syncCalls,
      holdGitPush: () => { publicationGate = new Promise<void>((resolve) => { releasePublication = resolve }) },
      releaseGitPush: () => { releasePublication?.(); publicationGate = undefined },
    })
  }

  return { root, remote, terminals }
}

describe('Group Session async Git config push and multi-terminal sync', () => {
  it('never blocks UI on create/rename/update/delete when Git push is slow, then pushes to upstream so other terminals see every Group Session', async () => {
    const { remote, terminals } = await createMultiTerminalFixture(2)
    const [terminalA, terminalB] = terminals

    const sessionCopilot: AgentHostTarget = {
      sessionId: 'copilotcli:/sess-collab-1',
      chatId: 'ahp-chat:/chat-collab-1',
      owner: { clientId: terminalA.identity.clientId, machineName: terminalA.identity.machineName },
    }
    const sessionCodex: AgentHostTarget = {
      sessionId: 'codex:/01a23bf1-codex-thread',
      chatId: 'ahp-chat:/01a23bf1-codex-thread',
      owner: { clientId: terminalA.identity.clientId, machineName: terminalA.identity.machineName },
    }
    const sessionReviewer: AgentHostTarget = {
      sessionId: 'copilotcli:/sess-review-2',
      chatId: 'ahp-chat:/chat-review-2',
      owner: { clientId: terminalA.identity.clientId, machineName: terminalA.identity.machineName },
    }

    // Batch setup on Terminal A into a single sync cycle
    await terminalA.service.enable(terminalA.checkout)
    await expect.poll(async () => (await terminalA.service.status(terminalA.checkout)).pending, { timeout: 25_000 }).toBe(0)
    const revA1 = (await readRepositorySessionLinks(terminalA.checkout)).revision
    const afterFirst = await updateRepositoryAgentHostLink(terminalA.checkout, 'T-0001', sessionCopilot, revA1)
    const afterSecond = await updateRepositoryAgentHostLink(terminalA.checkout, 'T-0001', sessionCodex, afterFirst.revision)
    const afterThird = await updateRepositoryAgentHostLink(terminalA.checkout, 'T-0001', sessionReviewer, afterSecond.revision)
    await terminalA.service.setSettings(terminalA.checkout, afterThird.revision, { autoLink: false, tunnelEnabled: false })
    await terminalA.service.syncNow(terminalA.checkout)

    // Terminal B enables sync (already fetches Terminal A's bindings during enable!)
    await terminalB.service.enable(terminalB.checkout)
    const revB0 = (await readRepositorySessionLinks(terminalB.checkout)).revision
    await terminalB.service.setSettings(terminalB.checkout, revB0, { autoLink: false, tunnelEnabled: false })

    // 1. Hold Git push on Terminal A to simulate a stalled/slow network!
    terminalA.holdGitPush()
    const startedAt = performance.now()
    const created = await terminalA.groupSessions.create(terminalA.checkout, {
      taskId: 'T-0001',
      title: '发版Session Group+Codex',
      participants: [
        { taskId: 'T-0001', target: sessionCopilot, label: 'Session Collaboration', handle: 'collab' },
        { taskId: 'T-0001', target: sessionCodex, label: 'codex开发', handle: 'codex' },
      ],
    })
    const uiElapsedMs = performance.now() - startedAt

    // UI returns immediately without waiting for Git push!
    expect(uiElapsedMs).toBeLessThan(500)
    expect((await terminalA.groupSessions.list(terminalA.checkout)).map((g) => g.title)).toEqual(['发版Session Group+Codex'])

    // Remote bare repo does NOT have the group record yet because Git push is still held in the background
    const remoteFilesWhileHeld = await git(remote, '--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main')
    expect(remoteFilesWhileHeld).not.toContain('.taskcontinuum/group-sessions/v1/')

    // 2. Release Git push -> background scheduler finishes committing and pushing to remote.git!
    terminalA.releaseGitPush()
    await expect.poll(
      async () => await git(remote, '--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main'),
      { timeout: 25_000 },
    ).toContain(`.taskcontinuum/group-sessions/v1/${created.id.slice('room:'.length)}/`)

    // 3. Terminal B syncs from Git and immediately sees the Group Session!
    terminalB.onGroupChanged.mockClear()
    await terminalB.service.syncNow(terminalB.checkout)
    const groupsOnB = await terminalB.groupSessions.list(terminalB.checkout)
    expect(groupsOnB).toHaveLength(1)
    expect(groupsOnB[0].id).toBe(created.id)
    expect(groupsOnB[0].title).toBe('发版Session Group+Codex')
    expect(groupsOnB[0].participants.map((p) => `@${p.handle}`)).toEqual(['@collab', '@codex'])
    expect(terminalB.onGroupChanged).toHaveBeenCalled()

    // 4. Terminal B records a local chat message; Terminal A renames & adds @review while Git push is held again
    await terminalB.groupSessions.sendMessage(terminalB.checkout, {
      groupId: created.id,
      messageId: randomUUID(),
      text: '@collab hello from Terminal B',
    })
    expect((await terminalB.groupSessions.get(terminalB.checkout, created.id))?.messages).toHaveLength(1)

    terminalA.holdGitPush()
    const renamed = await terminalA.groupSessions.rename(terminalA.checkout, {
      groupId: created.id,
      title: 'Release Room v2',
    })
    expect(renamed.title).toBe('Release Room v2')
    await terminalA.groupSessions.updateParticipants(terminalA.checkout, {
      groupId: created.id,
      participants: [
        { taskId: 'T-0001', target: sessionCopilot, label: 'Session Collaboration', handle: 'collab' },
        { taskId: 'T-0001', target: sessionCodex, label: 'codex开发', handle: 'codex' },
        { taskId: 'T-0001', target: sessionReviewer, label: 'code review', handle: 'review' },
      ],
    })
    terminalA.releaseGitPush()
    await terminalA.service.syncNow(terminalA.checkout)

    // Terminal B pulls the updated title & participants while keeping its local message history intact!
    await terminalB.service.syncNow(terminalB.checkout)
    const updatedOnB = await terminalB.groupSessions.get(terminalB.checkout, created.id)
    expect(updatedOnB?.title).toBe('Release Room v2')
    expect(updatedOnB?.participants.map((p) => `@${p.handle}`)).toEqual(['@collab', '@codex', '@review'])
    expect(updatedOnB?.messages).toHaveLength(1)
    expect(updatedOnB?.messages[0].text).toBe('@collab hello from Terminal B')

    // 5. Deleting on Terminal A is also non-blocking and propagates to Terminal B via Git!
    terminalA.holdGitPush()
    await terminalA.groupSessions.delete(terminalA.checkout, created.id)
    expect(await terminalA.groupSessions.list(terminalA.checkout)).toHaveLength(0)
    terminalA.releaseGitPush()
    await terminalA.service.syncNow(terminalA.checkout)

    await terminalB.service.syncNow(terminalB.checkout)
    expect(await terminalB.groupSessions.list(terminalB.checkout)).toHaveLength(0)
  }, 180_000)

  it('automatically seeds pre-existing local Group Sessions to Git when WorkspaceSyncService opens', async () => {
    const { remote, terminals: [terminalA, terminalB] } = await createMultiTerminalFixture(2)

    await terminalA.service.enable(terminalA.checkout)
    await expect.poll(async () => (await terminalA.service.status(terminalA.checkout)).pending, { timeout: 25_000 }).toBe(0)
    const targetA: AgentHostTarget = {
      sessionId: 'copilotcli:/pre-existing-sess',
      chatId: 'ahp-chat:/pre-existing-chat',
      owner: { clientId: terminalA.identity.clientId, machineName: terminalA.identity.machineName },
    }
    const revA = (await readRepositorySessionLinks(terminalA.checkout)).revision
    const afterLink = await updateRepositoryAgentHostLink(terminalA.checkout, 'T-0001', targetA, revA)
    await terminalA.service.setSettings(terminalA.checkout, afterLink.revision, { autoLink: false, tunnelEnabled: false })
    await terminalA.service.syncNow(terminalA.checkout)

    terminalA.groupSessions.setConfigSyncNotifier(() => {})
    const preExisting = await terminalA.groupSessions.create(terminalA.checkout, {
      taskId: 'T-0001',
      title: 'Legacy Local Room',
      participants: [{ taskId: 'T-0001', target: targetA, label: 'Main Dev', handle: 'dev' }],
    })
    await terminalA.groupSessions.acknowledgeConfigMutations(
      terminalA.checkout,
      (await terminalA.groupSessions.collectConfigMutationsForSync(terminalA.checkout, new Set([preExisting.id]))).map((m) => m.mutationId),
    )

    terminalA.groupSessions.setConfigSyncNotifier((wsRoot) => terminalA.service.notifyGroupSessionChanged(wsRoot))
    await terminalA.service.syncNow(terminalA.checkout)

    const remoteTree = await git(remote, '--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main')
    expect(remoteTree).toContain(`.taskcontinuum/group-sessions/v1/${preExisting.id.slice('room:'.length)}/`)

    await terminalB.service.enable(terminalB.checkout)
    const groupsOnB = await terminalB.groupSessions.list(terminalB.checkout)
    expect(groupsOnB.map((g) => g.title)).toEqual(['Legacy Local Room'])
  }, 180_000)
})
