import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createConnection, createServer as createNetServer } from 'node:net'
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkspaceSyncService } from '../src/main/remoteConfig/service'
import type { WorkspaceSyncOptions } from '../src/main/remoteConfig/service'
import { PeerControlServer } from '../src/main/remoteConfig/peerControl'
import { newSshKeyPair, openSessionSshBridge, startSessionSshHost } from '../src/main/devTunnel/sessionSsh'
import { VSCodeDeviceHost } from '../src/main/vscodeDeviceHost'
import { VSCodeDeviceClient } from '../src/main/vscodeDeviceClient'
import { readRepositorySessionLinks, updateRepositoryAgentHostLink, removeRepositorySessionLink, writeRepositorySessionLinks } from '../src/main/repositorySessionLinks'
import { makeConfig, makeTask } from './taskDocuments/fixtures'
import type { DevTunnelRoute } from '../src/main/devTunnel/protocol'
import { LocalEnrollments } from '../src/main/remoteConfig/enrollment'
import { WorkspaceGitReplica as GitReplica } from '../src/main/remoteConfig/workspaceGit'
import { RemoteConfigStore } from '../src/main/remoteConfig/store'
import { RemoteSyncScheduler } from '../src/main/remoteConfig/scheduler'
import { canonicalPolicyRoot, locallyLinkedAgentHostSessions, recordLocalLink } from '../src/main/linkedSessionPolicy'
import { readRecords, recordPath, resolveRecords } from '../src/main/remoteConfig/records'
import { AgentHostRegistry } from '../src/main/agentHostRegistry'
import { AgentHostCreationClient } from '../src/main/agentHostCreationClient'
import { agentHostCreationWorkspaceId } from '../src/main/agentHostCreationService'
import { startAgentHostCreationFixture } from './agent-host-creation-fixture'
import type { RemoteConfigSnapshot } from '../src/shared/remoteConfig'

const execute = promisify(execFile)
const roots: string[] = []
const cleanup: (() => Promise<void>)[] = []
beforeEach(() => {
  // These fixtures drive synchronization explicitly; periodic ticks must not add
  // unrelated Git cycles or race the revision selected by a test.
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
  } finally { vi.restoreAllMocks() }
  if (failures.length) throw new AggregateError(failures, 'Workspace synchronization fixture cleanup failed.')
})
async function git(root: string, ...args: string[]) {
  return (await execute('git', ['--no-pager', '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', ...args], { cwd: root, timeout: 30000 })).stdout.trim()
}
function workspacePath(root: string, workspaceDirectory = '') {
  return workspaceDirectory ? join(root, ...workspaceDirectory.split('/')) : root
}
async function present(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}
async function workspace(root: string, workspaceDirectory = '') {
  const selectedRoot = workspacePath(root, workspaceDirectory)
  await mkdir(join(selectedRoot, '.agentdesk'), { recursive: true })
  const task = join(selectedRoot, 'tasks', 'T-0001-t-0001')
  await mkdir(task, { recursive: true })
  await writeFile(join(selectedRoot, '.agentdesk', 'config.json'), JSON.stringify(makeConfig()))
  await writeFile(join(task, 'task.json'), JSON.stringify(makeTask({ id: 'T-0001' })))
  for (const [file, kind] of [['RequirementAnalysis.md', 'requirement-analysis'], ['Plan.md', 'plan'], ['Checklist.md', 'checklist']]) {
    await writeFile(join(task, file), `---\ndoc: ${kind}\nupdated: "2026-09-14"\n---\n`)
  }
}

async function fixture(count: number, workspaceDirectory = '', additionalWorkspaceDirectories: string[] = []) {
  const root = await mkdtemp(join(process.cwd(), '.test-full-sync-'))
  roots.push(root)
  const remote = join(root, 'remote.git')
  await git(root, 'init', '--bare', '--initial-branch=main', remote)
  const initial = join(root, 'seed')
  await git(root, 'clone', remote, initial)
  await git(initial, 'config', 'core.autocrlf', 'false')
  await git(initial, 'config', 'user.name', 'Test')
  await git(initial, 'config', 'user.email', 'test@example.invalid')
  await writeFile(join(initial, 'README.md'), 'Original repository prose.\n')
  for (const directory of new Set([workspaceDirectory, ...additionalWorkspaceDirectories])) await workspace(initial, directory)
  await git(initial, 'add', '.')
  await git(initial, 'commit', '-m', 'Initialize fixture')
  await git(initial, 'push', '-u', 'origin', 'main')
  const hub = new Map<string, { port: number }>()
  const peers = []
  for (let index = 0; index < count; index++) {
    const name = String.fromCharCode(65 + index)
    const checkout = join(root, name)
    await git(root, 'clone', remote, checkout)
    await git(checkout, 'config', 'core.autocrlf', 'false')
    const folder = workspacePath(checkout, workspaceDirectory)
    const data = join(root, `data-${name}`)
    await mkdir(data)
    const identity = { clientId: randomUUID(), username: 'test', machineName: `Machine-${name}` }
    const clientKey = newSshKeyPair(), hostKey = newSshKeyPair()
    const ssh = await startSessionSshHost(hostKey)
    cleanup.push(() => ssh.close())
    const tunnelId = `machine-${name.toLowerCase()}.test`
    hub.set(tunnelId, { port: ssh.port })
    const blocked = { value: false }
    const activeGrants = new Set<string>()
    let tunnelGate: Promise<void> | undefined
    let releaseTunnel: (() => void) | undefined
    let tunnelStarted = false
    let tunnelFinished = false
    const tunnels: WorkspaceSyncOptions['tunnels'] = {
      publish: async () => { if (tunnelGate) { tunnelStarted = true; await tunnelGate; tunnelFinished = true } },
      publicEndpoint: () => ({ tunnelId, sshPort: ssh.port, hostPublicKey: hostKey.publicKey }),
      authorize: (grant, publicKey, port) => {
        ssh.allow(grant.id, publicKey, port, grant.expiresAt)
        activeGrants.add(grant.id)
        return { kind: 'dev-tunnel', tunnelId, sshPort: ssh.port, hostPublicKey: hostKey.publicKey, clientPublicKey: publicKey }
      },
      authorizeTrust: (id, publicKey, port, current) => {
        ssh.allowTrust(id, publicKey, port, current)
        activeGrants.add(id)
        return { kind: 'dev-tunnel', tunnelId, sshPort: ssh.port, hostPublicKey: hostKey.publicKey, clientPublicKey: publicKey }
      },
      revoke: (id) => { ssh.revoke(id); activeGrants.delete(id) },
      connect: async (route: DevTunnelRoute, grantId: string, port: number, signal: AbortSignal) => {
        if (blocked.value) throw new Error('Fixture SSH offline.')
        const peer = hub.get(route.tunnelId)
        if (!peer) throw new Error('Unknown fixture tunnel.')
        const socket = createConnection({ host: '127.0.0.1', port: peer.port })
        return openSessionSshBridge(socket, { key: clientKey, hostPublicKey: route.hostPublicKey, grantId, targetPort: port, signal })
      },
    }
    const protector = { available: () => true, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString('utf8') }
    const host = new VSCodeDeviceHost(data, protector)
    cleanup.push(() => host.close())
    let privateGrantGate: Promise<void> | undefined
    let releasePrivateGrant: (() => void) | undefined
    let privateGrantStarted = false
    const hostApi: WorkspaceSyncOptions['host'] = {
      pair: (...args) => host.pair(...args), list: () => host.list(), start: () => host.start(), ownerId: () => host.ownerId(), revoke: (id) => host.revoke(id),
      setWorkspace: async (...args) => {
        if (args[2] !== null && privateGrantGate) { privateGrantStarted = true; await privateGrantGate }
        await host.setWorkspace(...args)
      },
    }
    const devices = new VSCodeDeviceClient(data, protector, (invitation, signal) => tunnels.connect(invitation.devTunnel, invitation.id, invitation.port, signal), async (invitation) => {
      expect(invitation.participant).toEqual(identity)
      expect(invitation.devTunnel.clientPublicKey).toBe(clientKey.publicKey)
    }, (root, owner, signal) => service.whenOwnerConnected(root, owner, signal))
    cleanup.push(async () => devices.close())
    const onChange = vi.fn()
    const onBindingsChanged = vi.fn()
    let publicationGate: Promise<void> | undefined
    let releasePublication: (() => void) | undefined
    const serviceOptions: WorkspaceSyncOptions = {
      directory: data, identity: async () => identity, keys: { get: async (purpose) => purpose === 'client' ? clientKey : hostKey }, tunnels, host: hostApi, devices, onChange, onBindingsChanged,
      createReplica: async (options) => {
        const replica = await GitReplica.open(options)
        return {
          root: replica.root, workspaceRelativePath: replica.workspaceRelativePath, remote: replica.remote, branch: replica.branch, upstreamUrl: replica.upstreamUrl,
          assertUpstream: () => replica.assertUpstream(),
          sync: async (files, options) => {
            if (publicationGate) {
              await new Promise<void>((resolve, reject) => {
                const abort = () => reject(new Error('Delayed publication canceled.'))
                options?.signal?.addEventListener('abort', abort, { once: true })
                void publicationGate!.then(() => { options?.signal?.removeEventListener('abort', abort); resolve() })
              })
            }
            return replica.sync(files, options)
          },
          close: () => replica.close(),
        }
      },
    }
    let service = new WorkspaceSyncService(serviceOptions)
    cleanup.push(() => service.close())
    cleanup.push(async () => { releasePrivateGrant?.(); releasePublication?.(); releaseTunnel?.() })
    peers.push({
      folder, checkout, data, identity, service, host, devices, onChange, onBindingsChanged, blocked,
      holdPublication: () => { publicationGate = new Promise<void>((resolve) => { releasePublication = resolve }) },
      releasePublication: () => { releasePublication?.(); publicationGate = undefined },
      holdPrivateGrant: () => { privateGrantStarted = false; privateGrantGate = new Promise<void>((resolve) => { releasePrivateGrant = resolve }) },
      releasePrivateGrant: () => { releasePrivateGrant?.(); privateGrantGate = undefined },
      privateGrantStarted: () => privateGrantStarted,
      holdTunnel: () => { tunnelStarted = false; tunnelFinished = false; tunnelGate = new Promise<void>((resolve) => { releaseTunnel = resolve }) },
      releaseTunnel: () => { releaseTunnel?.(); tunnelGate = undefined },
      tunnelStarted: () => tunnelStarted,
      tunnelFinished: () => tunnelFinished,
      activeGrantCount: () => activeGrants.size,
      restart: async () => { await service.close(); service = new WorkspaceSyncService(serviceOptions); return service },
    })
  }
  return { root, remote, peers }
}

async function settle(peers: Awaited<ReturnType<typeof fixture>>['peers']) {
  for (let round = 0; round < 8; round++) {
    await Promise.all(peers.map(async (peer) => {
      try { await peer.service.syncNow(peer.folder) } catch (error) {
        if (round === 7) throw error
      }
    }))
    const statuses = await Promise.all(peers.map((peer) => peer.service.status(peer.folder)))
    if (statuses.every((status) => status.peers.length === peers.length - 1 && status.peers.every((peer) => peer.state === 'linked') && !status.pending)) {
      const frontiers = await Promise.all(peers.map(async (peer) => {
        const directory = (await readdir(join(peer.data, 'workspace-sync')))[0]
        const metadata = JSON.parse(await readFile(join(peer.data, 'workspace-sync', directory, 'runtime.json'), 'utf8'))
        return (await readRecords(metadata.recordsRoot)).map((record) => record.operationId).sort().join(',')
      }))
      if (frontiers.every((frontier) => frontier === frontiers[0])) return
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Peers did not converge: ${JSON.stringify(await Promise.all(peers.map((peer) => peer.service.status(peer.folder))))}`)
}

it('issues only until-revoked trust and keeps public history stable across days, renewal and restart', async () => {
  const { remote, peers } = await fixture(2)
  for (const peer of peers) await peer.service.enable(peer.folder)
  await settle(peers)
  const [a, b] = peers
  const baseline = await readRecords(a.folder)
  const grants = baseline.filter((record) => record.kind === 'invitation' && record.payload.action === 'grant' && record.payload.lifetime === 'until-revoked')
  expect(grants).toHaveLength(2)
  expect(baseline.filter((record) => record.kind === 'invitation')).toHaveLength(2)
  const ids = baseline.map((record) => record.operationId)
  const head = await git(remote, '--git-dir', remote, 'rev-parse', 'main')
  const privateIds = await Promise.all(peers.map(async (peer) => (await peer.host.list()).map((pair) => pair.id)))
  await settle(peers)
  expect((await readRecords(a.folder)).map((record) => record.operationId)).toEqual(ids)
  const base = Date.now()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    for (const days of [2, 7, 32]) {
      vi.setSystemTime(base + days * 86400000)
      await settle(peers)
      expect((await readRecords(a.folder)).map((record) => record.operationId)).toEqual(ids)
      expect(await git(remote, '--git-dir', remote, 'rev-parse', 'main')).toBe(head)
      for (const peer of peers) {
        await peer.service.whenConnectionsSettled(peer.folder)
        expect((await peer.service.status(peer.folder)).peers, `Day ${days} ${peer.identity.machineName}`).toEqual([
          expect.objectContaining({ state: 'linked' }),
        ])
        expect((await peer.host.list()).every((pair) => Date.parse(pair.expiresAt) > Date.now())).toBe(true)
      }
      expect(await Promise.all(peers.map(async (peer) => (await peer.host.list()).map((pair) => pair.id)))).toEqual(privateIds)
    }
    a.service = await a.restart()
    b.service = await b.restart()
    await settle(peers)
    expect((await readRecords(a.folder)).map((record) => record.operationId)).toEqual(ids)
    expect(await b.devices.ownerConnected(b.folder, a.identity.clientId)).toBe(true)
    const runtime = Reflect.get(a.service, 'runtimes').get(await canonicalPolicyRoot(a.folder))
    const store = Reflect.get(runtime, 'store')
    if (!(store instanceof RemoteConfigStore)) throw new Error('The fixture store is unavailable.')
    Reflect.get(runtime, 'grants').clear()
    const grant = grants.find((record) => record.kind === 'invitation' && record.payload.issuerId === a.identity.clientId)
    if (grant?.kind !== 'invitation' || grant.payload.action !== 'grant') throw new Error('The outgoing trust fixture is unavailable.')
    await store.append('invitation', {
      action: 'revoke', issuerId: grant.payload.issuerId, recipientId: grant.payload.recipientId, grantId: grant.payload.grantId,
      issuerIdentityRef: grant.payload.issuerIdentityRef, recipientIdentityRef: grant.payload.recipientIdentityRef, revokes: grant.operationId,
    })
    await expect.poll(async () => (await a.host.list()).every((pair) => !pair.workspaces.some((policy) => policy.root === a.folder.toLowerCase()))).toBe(true)
    await expect(b.devices.connectOwner(b.folder, a.identity.clientId)).rejects.toThrow()
    expect(await b.devices.ownerConnected(b.folder, a.identity.clientId)).toBe(false)
  } finally { vi.useRealTimers() }
}, 240000)

it('serves 100 status requests without queuing configuration work and separates status from binding changes', async () => {
  const { peers: [peer] } = await fixture(1)
  await peer.service.enable(peer.folder)
  await peer.service.whenConnectionsSettled(peer.folder)
  const before = await peer.service.status(peer.folder)
  const read = vi.spyOn(RemoteConfigStore.prototype, 'read')
  const pending = vi.spyOn(RemoteConfigStore.prototype, 'getPendingRecords')
  peer.onChange.mockClear()
  peer.onBindingsChanged.mockClear()
  const results = await Promise.all(Array.from({ length: 100 }, () => peer.service.status(peer.folder)))
  for (const status of results) expect(status).toEqual(before)
  expect(read).not.toHaveBeenCalled()
  expect(pending).not.toHaveBeenCalled()
  expect(peer.onChange).not.toHaveBeenCalled()
  expect(peer.onBindingsChanged).not.toHaveBeenCalled()
  results[0].peers.push({ deviceId: 'display-only', machineName: 'Injected copy', state: 'offline' })
  expect((await peer.service.status(peer.folder)).peers).toEqual(before.peers)
  await peer.service.setMachineAlias(peer.folder, peer.identity.clientId, 'Desktop label', before.revision)
  await peer.service.whenConnectionsSettled(peer.folder)
  expect((await peer.service.status(peer.folder)).machineAliases?.[peer.identity.clientId]).toBe('Desktop label')
  expect(peer.onChange).toHaveBeenCalled()
  expect(peer.onBindingsChanged).not.toHaveBeenCalled()
  const bindings = await readRepositorySessionLinks(peer.folder)
  const target = { owner: { clientId: peer.identity.clientId, machineName: peer.identity.machineName },
    sessionId: 'copilotcli:/bounded-status', chatId: 'ahp-chat:/bounded-status' }
  await updateRepositoryAgentHostLink(peer.folder, 'T-0001', target, bindings.revision)
  expect(peer.onBindingsChanged).toHaveBeenCalledTimes(1)
  expect((await peer.service.status(peer.folder)).revision).not.toBe(bindings.revision)
}, 60000)

it('coalesces backend refresh callers and does not overwrite a newer edit with an older in-flight snapshot', async () => {
  const { peers: [peer] } = await fixture(1)
  await peer.service.enable(peer.folder)
  await peer.service.whenConnectionsSettled(peer.folder)
  const runtimes: Map<string, unknown> = Reflect.get(peer.service, 'runtimes')
  const runtime = runtimes.get(await canonicalPolicyRoot(peer.folder))
  if (!runtime || typeof runtime !== 'object') throw new Error('The workspace runtime was not initialized.')
  const scheduler = Reflect.get(runtime, 'scheduler')
  if (!(scheduler instanceof RemoteSyncScheduler)) throw new Error('The workspace scheduler was not initialized.')
  // Setup publication also reads the store; isolate the refresh callers being counted.
  await scheduler.whenIdle()
  await scheduler.stop()
  await peer.service.whenConnectionsSettled(peer.folder)
  const refresh = () => Reflect.apply(Reflect.get(peer.service, 'refresh'), peer.service, [runtime]) as Promise<RemoteConfigSnapshot>
  const originalRead = RemoteConfigStore.prototype.read
  let release!: () => void, entered!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const started = new Promise<void>((resolve) => { entered = resolve })
  const read = vi.spyOn(RemoteConfigStore.prototype, 'read').mockImplementationOnce(async function (this: RemoteConfigStore) {
    const snapshot = await originalRead.call(this)
    entered()
    await gate
    return snapshot
  })
  const calls = Array.from({ length: 20 }, refresh)
  let edit: Promise<void> | undefined
  try {
    await started
    expect(read).toHaveBeenCalledOnce()
    const before = await peer.service.status(peer.folder)
    edit = peer.service.setMachineAlias(peer.folder, peer.identity.clientId, 'Newer alias', before.revision)
    await expect.poll(async () => (await peer.service.status(peer.folder)).machineAliases?.[peer.identity.clientId]).toBe('Newer alias')
    release()
    const snapshots = await Promise.all(calls)
    await edit
    expect(snapshots.every((snapshot) => snapshot.resolution.machineAliases[peer.identity.clientId] === 'Newer alias')).toBe(true)
    expect((await peer.service.status(peer.folder)).machineAliases?.[peer.identity.clientId]).toBe('Newer alias')
  } finally { release(); await Promise.all(calls); await edit }
}, 60000)

it('converges A/B/C over real SSH using only each peer\'s selected checkout', async () => {
  const { peers, remote } = await fixture(3)
  const [a, b, c] = peers
  for (const peer of [b, c, a]) {
    try { await peer.service.enable(peer.folder) } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('upstream advanced during all three')) throw error
    }
  }
  await settle(peers)
  const states = await Promise.all(peers.map((peer) => peer.service.status(peer.folder)))
  expect(new Set(states.map((state) => state.workspaceId)).size).toBe(1)
  expect(states.every((state) => state.peers.every((peer) => peer.state === 'linked'))).toBe(true)
  for (const peer of peers) {
    const pairs = await peer.host.list()
    expect(pairs).toHaveLength(2)
    for (const pair of pairs) expect(pair.workspaces).toEqual([{ root: await canonicalPolicyRoot(peer.folder), canSend: true }])
  }
  const target = { sessionId: 'copilotcli:/original-session', chatId: 'ahp-chat:/original-chat', owner: { clientId: b.identity.clientId, machineName: b.identity.machineName } }
  a.holdPublication()
  const before = await readRepositorySessionLinks(a.folder)
  await updateRepositoryAgentHostLink(a.folder, 'T-0001', target, before.revision)
  await vi.waitFor(async () => {
    expect((await readRepositorySessionLinks(b.folder)).document.bindings['T-0001']).toEqual([{ provider: 'agent-host', ...target }])
  }, { timeout: 15000, interval: 100 })
  expect((await b.service.status(b.folder)).provisionalTasks).toContain('T-0001')
  await b.service.syncNow(b.folder)
  expect((await b.service.status(b.folder)).provisionalTasks).toContain('T-0001')
  a.releasePublication()
  await settle(peers)
  for (const peer of [a, b, c]) {
    expect((await readRepositorySessionLinks(peer.folder)).document.bindings['T-0001']).toEqual([{ provider: 'agent-host', ...target }])
    expect((await peer.service.status(peer.folder)).provisionalTasks).toEqual([])
  }
  const tracked = await git(remote, '--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main', '.taskcontinuum')
  expect(tracked).toContain('records/v1/bindings/T-0001/')
  for (const file of tracked.split('\n').filter(Boolean)) {
    expect(await git(remote, '--git-dir', remote, 'show', `main:${file}`)).not.toMatch(/"token"|"privateKey"|"encrypted"|PRIVATE KEY/)
  }
  a.holdPublication()
  b.holdPublication()
  const aSettings = await a.service.status(a.folder)
  await a.service.setSettings(a.folder, aSettings.revision, { connectTimeoutMs: 10000 })
  const bFile = (await b.service.status(b.folder)).settingsFile!
  const bSettings = JSON.parse(await readFile(bFile, 'utf8'))
  bSettings.values.connectTimeoutMs = 15000
  await writeFile(bFile, JSON.stringify(bSettings))
  await vi.waitFor(async () => {
    const status = await b.service.status(b.folder)
    expect(status.settings?.connectTimeoutMs, status.error).toBe(15000)
  }, { timeout: 15000, interval: 100 })
  a.releasePublication()
  b.releasePublication()
  await settle(peers)
  const effective = []
  for (const peer of peers) {
    const directory = (await readdir(join(peer.data, 'workspace-sync')))[0]
    const metadata = JSON.parse(await readFile(join(peer.data, 'workspace-sync', directory, 'runtime.json'), 'utf8'))
    const enrollment = (await new LocalEnrollments(peer.data).get(peer.folder))!
    effective.push((await resolveRecords(await readRecords(metadata.recordsRoot), {
      workspaceId: enrollment.workspaceId, trustedKey: (actor) => enrollment.pins[actor.deviceId]?.clientPublicKey, authorize: () => true,
    })).settings)
  }
  expect(effective[0]).toEqual(effective[1])
  expect(effective[0]).toEqual(effective[2])
  expect(effective[0].devices[a.identity.clientId].connectTimeoutMs).toBe(10000)
  expect(effective[0].devices[b.identity.clientId].connectTimeoutMs).toBe(15000)
  const enrollments = new LocalEnrollments(a.data)
  expect((await enrollments.get(a.folder))?.enabled).toBe(true)
  await a.service.disable(a.folder)
  expect((await readRepositorySessionLinks(a.folder)).document.bindings['T-0001']).toEqual([{ provider: 'agent-host', ...target }])
  expect((await a.service.status(a.folder)).enabled).toBe(false)
  expect(await readFile(join(a.data, 'git-workspace-enrollments.json'), 'utf8')).not.toContain('privateKey')
  b.holdPublication()
  const settingsFile = (await b.service.status(b.folder)).settingsFile!
  const settings = JSON.parse(await readFile(settingsFile, 'utf8'))
  settings.values.tunnelEnabled = false
  await writeFile(settingsFile, JSON.stringify(settings))
  await vi.waitFor(async () => {
    expect((await b.service.status(b.folder)).settings?.tunnelEnabled).toBe(false)
    expect((await b.host.list()).some((pair) => pair.workspaces.some((policy) => policy.root.toLowerCase() === b.folder.toLowerCase()))).toBe(false)
  }, { timeout: 15000, interval: 100 })
  b.releasePublication()
}, 300000)

it.each(['', 'Project With Spaces [AD]/Planning'])('synchronizes machine aliases across desktops and restart without changing connection or multi-session binding identities (%s)', async (folder) => {
  const { peers } = await fixture(2, folder)
  const [a, b] = peers
  await expect(a.service.setMachineAlias(a.folder, a.identity.clientId, 'Office', null)).rejects.toThrow('Enable automatic workspace links')
  for (const peer of peers) await peer.service.enable(peer.folder)
  await settle(peers)
  const target = { sessionId: 'copilotcli:/original-session', chatId: 'ahp-chat:/original-chat', owner: { clientId: b.identity.clientId, machineName: b.identity.machineName } }
  const bindings = [
    { provider: 'agent-host' as const, ...target },
    { provider: 'agent-host' as const, sessionId: 'copilotcli:/second-session', chatId: 'ahp-chat:/second-chat', owner: { clientId: a.identity.clientId, machineName: a.identity.machineName } },
  ]
  const initial = await readRepositorySessionLinks(a.folder)
  await writeRepositorySessionLinks(a.folder, initial.revision, () => ({ schemaVersion: '2.1', bindings: { 'T-0001': bindings } }))
  await settle(peers)
  const identityRecords = (await readRecords(a.folder)).filter((record) => record.kind === 'device')
  const connections = await a.devices.list(a.folder)
  const before = await a.service.status(a.folder)
  expect(before.localDevice).toEqual({ deviceId: a.identity.clientId, machineName: a.identity.machineName })
  await expect(a.service.setMachineAlias(a.folder, randomUUID(), 'Unknown', before.revision)).rejects.toThrow('not enrolled')
  await a.service.setMachineAlias(a.folder, b.identity.clientId, '  Build workstation  ', before.revision)
  await settle(peers)
  for (const peer of peers) {
    const status = await peer.service.status(peer.folder)
    expect(status.machineAliases).toEqual({ [b.identity.clientId]: 'Build workstation' })
    expect(status.peers.every((device) => device.state === 'linked')).toBe(true)
    expect((await readRepositorySessionLinks(peer.folder)).document).toEqual({ schemaVersion: '2.1', bindings: { 'T-0001': bindings } })
    if (folder) expect(await present(join(peer.checkout, '.taskcontinuum'))).toBe(false)
  }
  expect((await readRecords(a.folder)).filter((record) => record.kind === 'device')).toEqual(identityRecords)
  expect((await a.devices.list(a.folder)).map(({ id, ownerClientId, machineName }) => ({ id, ownerClientId, machineName })))
    .toEqual(connections.map(({ id, ownerClientId, machineName }) => ({ id, ownerClientId, machineName })))
  await expect(a.service.setMachineAlias(a.folder, b.identity.clientId, 'Stale name', before.revision)).rejects.toThrow('changed on disk')
  a.service = await a.restart()
  expect((await a.service.status(a.folder)).machineAliases).toEqual({ [b.identity.clientId]: 'Build workstation' })
  await settle(peers)
  const localEdit = await b.service.status(b.folder)
  await b.service.setMachineAlias(b.folder, b.identity.clientId, 'Office laptop', localEdit.revision)
  await settle(peers)
  expect((await a.service.status(a.folder)).machineAliases?.[b.identity.clientId]).toBe('Office laptop')
  for (const peer of peers) peer.holdPublication()
  const concurrent = await Promise.all(peers.map((peer) => peer.service.status(peer.folder)))
  await a.service.setMachineAlias(a.folder, b.identity.clientId, 'Office', concurrent[0].revision)
  await b.service.setMachineAlias(b.folder, b.identity.clientId, 'Laptop', concurrent[1].revision)
  for (const peer of peers) peer.releasePublication()
  await settle(peers)
  for (const peer of peers) {
    const status = await peer.service.status(peer.folder)
    expect(status.machineAliases).toEqual({})
    expect(status.conflicts).toEqual([`alias:${b.identity.clientId}`])
    expect(status.peers.every((device) => device.state === 'linked')).toBe(true)
    expect(status.settings).toMatchObject({ autoLink: true, tunnelEnabled: true })
    expect(status.peers[0].machineName).toBe(peer === a ? b.identity.machineName : a.identity.machineName)
    expect((await readRepositorySessionLinks(peer.folder)).document.bindings['T-0001']).toEqual(bindings)
  }
  const clear = await a.service.status(a.folder)
  await a.service.setMachineAlias(a.folder, b.identity.clientId, null, clear.revision)
  await settle(peers)
  for (const peer of peers) {
    const status = await peer.service.status(peer.folder)
    expect(status.machineAliases).toEqual({})
    expect(status.conflicts).toEqual([])
    expect(status.peers[0].machineName).toBe(peer === a ? b.identity.machineName : a.identity.machineName)
    expect((await readRepositorySessionLinks(peer.folder)).document.bindings['T-0001']).toEqual(bindings)
  }
  await a.service.disable(a.folder)
  await expect(a.service.setMachineAlias(a.folder, a.identity.clientId, 'Paused', (await a.service.status(a.folder)).revision)).rejects.toThrow('Enable automatic workspace links')
}, 300000)

it('upgrades saved enrolled links and creates and assigns with write access without another permission step', async () => {
  const { peers, root } = await fixture(2)
  const [a, b] = peers
  const native = await startAgentHostCreationFixture()
  cleanup.push(() => native.close())
  const discovery = join(b.data, 'discovery')
  await mkdir(discovery)
  await writeFile(join(discovery, 'host.json'), JSON.stringify(native.endpoint))
  const owner = { clientId: b.identity.clientId, machineName: b.identity.machineName }
  const registry = new AgentHostRegistry(b.data, [discovery], async () => owner)
  cleanup.push(() => registry.close())
  b.host.setAgentHostAccess(registry, (folder) => locallyLinkedAgentHostSessions(b.data, folder, owner))
  const client = new AgentHostCreationClient(a.data, a.devices)
  cleanup.push(() => client.close())
  await b.service.enable(b.folder)
  await a.service.enable(a.folder)
  await settle(peers)
  const pair = (await b.host.list()).find((entry) => entry.participant.clientId === a.identity.clientId)!
  const unrelated = join(root, 'unrelated-workspace')
  await mkdir(unrelated)
  b.service = await b.restart()
  await b.host.setWorkspace(pair.id, b.folder, false)
  await b.host.setWorkspace(pair.id, unrelated, false)
  await b.service.restore()
  b.service.startRestored()
  await settle(peers)
  const restored = (await b.host.list()).find((entry) => entry.id === pair.id)!
  expect(restored.token).toBe(pair.token)
  expect(restored.workspaces).toContainEqual({ root: await canonicalPolicyRoot(b.folder), canSend: true })
  expect(restored.workspaces).toContainEqual({ root: await canonicalPolicyRoot(unrelated), canSend: false })
  expect(native.creations).toHaveLength(0)
  const worker = (await client.workers(a.folder, 'T-0001')).find((entry) => entry.owner?.clientId === owner.clientId)!
  expect(worker.state).toBe('connected')
  expect(worker.hosts).toContainEqual(expect.objectContaining({ hostId: native.hostId, available: true }))
  const workspaceId = await agentHostCreationWorkspaceId(b.folder)
  const workspace = worker.workspaces.find((entry) => entry.id === workspaceId)!
  expect(workspace).toMatchObject({ canSend: true, taskState: 'available' })
  const bindingFailures: string[] = []
  const update = RemoteConfigStore.prototype.update
  const updates = vi.spyOn(RemoteConfigStore.prototype, 'update').mockImplementation(async function (this: RemoteConfigStore, ...args) {
    try { return await update.apply(this, args) } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      bindingFailures.push(typeof code === 'string' && /^[a-z-]{1,40}$/.test(code) ? code : 'other')
      throw error
    }
  })
  cleanup.push(async () => { updates.mockRestore() })
  const started = await client.create(a.folder, {
    operationId: randomUUID(), taskId: 'T-0001', workerId: worker.id, workspaceId: workspace.id,
    hostId: native.hostId, expectedRevision: workspace.expectedRevision,
  }, async () => {})
  await expect.poll(async () => {
    const result = await client.status(a.folder, started.operationId, async () => {})
    return ['ready', 'created-unbound', 'failed'].includes(result.state)
  }, { timeout: 15000, interval: 100 }).toBe(true)
  const result = await client.status(a.folder, started.operationId, async () => {})
  const created = result.session
  const callerHasCreatedSession = !!created && ((await readRepositorySessionLinks(a.folder)).document.bindings['T-0001']?.some((binding) => binding.provider === 'agent-host'
    && binding.sessionId === created.sessionId && binding.chatId === created.chatId
    && binding.owner.clientId === created.owner.clientId && binding.owner.machineName === created.owner.machineName) ?? false)
  expect(bindingFailures.filter((code) => code !== 'stale-revision')).toEqual([])
  expect({ state: result.state, error: result.error, callerHasCreatedSession })
    .toEqual({ state: 'ready', error: undefined, callerHasCreatedSession: true })
  expect(native.creations).toHaveLength(1)
  expect(native.calls.some((call) => call.method === 'dispatchAction')).toBe(false)
  const { sessionId, chatId, owner: sessionOwner } = result.session!
  const binding = { provider: 'agent-host', sessionId, chatId, owner: sessionOwner }
  expect((await readRepositorySessionLinks(a.folder)).document.bindings['T-0001']).toEqual([binding])
  expect((await readRepositorySessionLinks(b.folder)).document.bindings['T-0001']).toEqual([binding])
  await b.service.revokeDevice(b.folder, a.identity.clientId)
  expect((await b.host.list()).find((entry) => entry.id === pair.id)!.workspaces).toEqual([{ root: await canonicalPolicyRoot(unrelated), canSend: false }])
}, 120000)

it('does not start Git enrollment or publication just by opening an unconfigured workspace', async () => {
  const { peers } = await fixture(1)
  const [peer] = peers
  await peer.service.open(peer.folder)
  expect(await peer.service.status(peer.folder)).toMatchObject({ enabled: false, state: 'disabled' })
  expect(await git(peer.folder, 'status', '--porcelain')).toBe('')
  await expect(readRepositorySessionLinks(peer.folder)).rejects.toThrow('Enable Automatic workspace links')
}, 30000)

it('enables a fresh workspace after legacy v2 bindings were deleted before enrollment', async () => {
  const { root, peers, remote } = await fixture(1)
  const [peer] = peers
  const seed = join(root, 'seed')
  const legacyPath = `.taskcontinuum/records/v1/bindings/T-0001/${'a'.repeat(64)}.json`
  await mkdir(join(seed, '.taskcontinuum', 'records', 'v1', 'bindings', 'T-0001'), { recursive: true })
  await writeFile(join(seed, ...legacyPath.split('/')), JSON.stringify({ kind: 'binding', payload: { schemaVersion: '2' } }))
  await git(seed, 'add', legacyPath)
  await git(seed, 'commit', '-m', 'Legacy v2 binding')
  await git(seed, 'rm', legacyPath)
  await git(seed, 'commit', '-m', 'Clean old binding configuration')
  await git(seed, 'push')
  const cleanupHead = await git(seed, 'rev-parse', 'HEAD')

  await peer.service.enable(peer.folder)
  await peer.service.whenConnectionsSettled(peer.folder)
  await peer.service.syncNow(peer.folder)
  expect(await peer.service.status(peer.folder)).toMatchObject({ enabled: true, pending: 0, error: undefined })
  expect((await readRepositorySessionLinks(peer.folder)).document.bindings).toEqual({})
  expect(await present(join(peer.folder, ...legacyPath.split('/')))).toBe(false)
  expect(await git(remote, '--git-dir', remote, 'merge-base', '--is-ancestor', cleanupHead, 'main')).toBe('')
  expect((await readRecords(peer.folder)).some((record) => record.kind === 'device')).toBe(true)
  expect(await git(peer.folder, 'status', '--porcelain')).toBe('')
}, 60000)

it('rejects old replica state without migrating, deleting, or publishing it', async () => {
  const { peers, remote } = await fixture(1)
  const [peer] = peers
  const workspaceId = randomUUID()
  const canonical = await canonicalPolicyRoot(peer.folder)
  await new LocalEnrollments(peer.data).enable(peer.folder, workspaceId, true)
  const directory = join(peer.data, 'workspace-sync', createHash('sha256').update(canonical).digest('hex'))
  const legacy = join(directory, 'old-replica')
  await mkdir(legacy, { recursive: true })
  const retained = join(legacy, 'pending-recovery.txt')
  await writeFile(retained, 'Do not silently import or delete this data.')
  const state = JSON.stringify({ schemaVersion: 1, workspaceId, recordsRoot: legacy, managedPairs: {} })
  await writeFile(join(directory, 'runtime.json'), state)
  const head = await git(remote, '--git-dir', remote, 'rev-parse', 'main')
  await expect(peer.service.enable(peer.folder)).rejects.toThrow('old replicas are not migrated')
  expect(await readFile(join(directory, 'runtime.json'), 'utf8')).toBe(state)
  expect(await readFile(retained, 'utf8')).toBe('Do not silently import or delete this data.')
  expect(await readdir(directory)).toEqual(expect.arrayContaining(['old-replica', 'runtime.json']))
  expect(await readdir(directory)).not.toContain('records-cache')
  expect(await git(remote, '--git-dir', remote, 'rev-parse', 'main')).toBe(head)
  expect(await git(peer.folder, 'status', '--porcelain')).toBe('')
}, 30000)

it('drains a private link grant and removes its permission before pause completes', async () => {
  const { peers } = await fixture(2)
  const [a, b] = peers
  await b.service.enable(b.folder)
  b.holdPrivateGrant()
  await a.service.enable(a.folder)
  for (let round = 0; round < 5 && !b.privateGrantStarted(); round++) {
    await Promise.all(peers.map(async (peer) => {
      try { await peer.service.syncNow(peer.folder) } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('upstream advanced during all three')) throw error
      }
    }))
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  await vi.waitFor(() => expect(b.privateGrantStarted()).toBe(true), { timeout: 20000 })
  let paused = false
  const pause = b.service.disable(b.folder).then(() => { paused = true })
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(paused).toBe(false)
  b.releasePrivateGrant()
  await pause
  expect((await b.host.list()).some((pair) => pair.workspaces.some((policy) => policy.root.toLowerCase() === b.folder.toLowerCase()))).toBe(false)
  await expect(b.service.requireReadyRoot(b.folder.toLowerCase())).rejects.toThrow('authoritative')
  b.holdTunnel()
  const connects = vi.spyOn(b.devices, 'connectOwner')
  await b.service.enable(b.folder)
  await vi.waitFor(() => expect(b.tunnelStarted()).toBe(true), { timeout: 15000 })
  await b.service.disable(b.folder)
  const before = connects.mock.calls.length
  b.releaseTunnel()
  await vi.waitFor(() => expect(b.tunnelFinished()).toBe(true))
  expect(connects).toHaveBeenCalledTimes(before)
  expect(b.activeGrantCount()).toBe(0)
}, 120000)

it('does not restore metadata grants from a delayed read after auto-linking is disabled', async () => {
  const { peers } = await fixture(2)
  const [a, b] = peers
  await b.service.enable(b.folder)
  await a.service.enable(a.folder)
  await settle(peers)
  let unblock!: () => void
  const gate = new Promise<void>((resolve) => { unblock = resolve })
  const original = RemoteConfigStore.prototype.read
  let captured = false
  const spy = vi.spyOn(RemoteConfigStore.prototype, 'read').mockImplementation(async function (this: RemoteConfigStore) {
    const result = await original.call(this)
    if (!captured && this.options.workspaceRoot.toLowerCase() === b.folder.toLowerCase()) {
      captured = true
      await gate
    }
    return result
  })
  cleanup.push(async () => { unblock(); spy.mockRestore() })
  const recovery = b.service.restoreControlGrants()
  await vi.waitFor(() => expect(captured).toBe(true))
  const snapshot = await readRepositorySessionLinks(b.folder)
  await b.service.setSettings(b.folder, snapshot.revision, { autoLink: false })
  await vi.waitFor(() => expect(b.activeGrantCount()).toBe(0), { timeout: 15000 })
  unblock()
  await recovery
  expect(b.activeGrantCount()).toBe(0)
  await expect(b.service.requireReadyRoot(b.folder.toLowerCase())).rejects.toThrow('authoritative')
}, 120000)

it('initializes without legacy bindings and restores an unopened immutable backend before session authorization', async () => {
  const { peers, remote } = await fixture(1)
  const [peer] = peers
  const owner = { clientId: peer.identity.clientId, machineName: peer.identity.machineName }
  const target = { sessionId: 'copilotcli:/owner-session', chatId: 'ahp-chat:/owner-chat', owner }
  const legacyFile = join(peer.folder, '.taskcontinuum', 'session-bindings.json')
  await mkdir(join(peer.folder, '.taskcontinuum'), { recursive: true })
  await writeFile(legacyFile, '{ unsupported legacy configuration')
  await git(peer.folder, 'add', '--', '.taskcontinuum/session-bindings.json')
  await git(peer.folder, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Retain archived legacy configuration')
  await git(peer.folder, 'push', 'origin', 'main')
  await expect(readRepositorySessionLinks(peer.folder)).rejects.toThrow('Enable Automatic workspace links')
  peer.holdTunnel()
  await peer.service.enable(peer.folder)
  await vi.waitFor(() => expect(peer.tunnelStarted()).toBe(true))
  const empty = await readRepositorySessionLinks(peer.folder)
  expect(empty.document.bindings).toEqual({})
  const linked = await updateRepositoryAgentHostLink(peer.folder, 'T-0001', target, empty.revision)
  await recordLocalLink(peer.data, peer.folder, 'T-0001', linked.document.bindings['T-0001'], owner)
  expect(await git(remote, '--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main', '.taskcontinuum/records/v1')).toBe('')
  peer.releaseTunnel()
  await vi.waitFor(async () => {
    await peer.service.syncNow(peer.folder)
    expect((await peer.service.status(peer.folder)).pending).toBe(0)
  }, { timeout: 20000, interval: 100 })
  const current = await readRepositorySessionLinks(peer.folder)
  await removeRepositorySessionLink(peer.folder, 'T-0001', current.revision)
  await peer.service.syncNow(peer.folder)
  expect(await locallyLinkedAgentHostSessions(peer.data, peer.folder, owner)).toEqual([])
  const restored = await peer.restart()
  await expect(restored.requireReadyRoot(peer.folder.toLowerCase())).rejects.toThrow('authoritative')
  await restored.restore()
  await restored.requireReadyRoot(peer.folder.toLowerCase())
  expect(await locallyLinkedAgentHostSessions(peer.data, peer.folder, owner)).toEqual([])
  expect((await readRepositorySessionLinks(peer.folder)).document.bindings).toEqual({})
  expect(await readFile(legacyFile, 'utf8')).toBe('{ unsupported legacy configuration')
}, 60000)

it('denies and persists revocation even when the canonical configuration becomes unreadable', async () => {
  const { peers } = await fixture(2)
  const [a, b] = peers
  await b.service.enable(b.folder)
  await a.service.enable(a.folder)
  await settle(peers)
  const directory = (await readdir(join(b.data, 'workspace-sync')))[0]
  const metadata = JSON.parse(await readFile(join(b.data, 'workspace-sync', directory, 'runtime.json'), 'utf8'))
  const records = await readRecords(metadata.recordsRoot)
  await writeFile(join(metadata.recordsRoot, recordPath(records[0])), '{invalid')
  await expect(b.service.revokeDevice(b.folder, a.identity.clientId)).rejects.toThrow()
  expect((await new LocalEnrollments(b.data).list())[0].pins[a.identity.clientId].blocked).toBe(true)
  expect(b.activeGrantCount()).toBe(0)
  expect((await b.host.list()).filter((pair) => pair.participant.clientId === a.identity.clientId).every((pair) => !pair.workspaces.length)).toBe(true)
}, 120000)

it('opens an enrolled workspace without upstream and retains local edits and trust across restart', async () => {
  const { peers, remote } = await fixture(1)
  const [peer] = peers
  await peer.service.enable(peer.folder)
  await settle(peers)
  const enrolled = (await new LocalEnrollments(peer.data).list())[0]
  const before = await git(remote, '--git-dir', remote, 'rev-parse', 'main')
  await git(peer.folder, 'switch', '-c', 'local-task')
  await peer.service.open(peer.folder)
  const status = await peer.service.status(peer.folder)
  expect(status.state).toBe('error')
  expect(status.error).toMatch(/upstream|track/i)
  const target = {
    sessionId: 'copilotcli:/untracked-session', chatId: 'ahp-chat:/untracked-chat',
    owner: { clientId: peer.identity.clientId, machineName: peer.identity.machineName },
  }
  const current = await readRepositorySessionLinks(peer.folder)
  await updateRepositoryAgentHostLink(peer.folder, 'T-0001', target, current.revision)
  const revision = (await peer.service.status(peer.folder)).revision
  await peer.service.setSettings(peer.folder, revision, { connectTimeoutMs: 15000 })
  await expect(peer.service.syncNow(peer.folder)).rejects.toThrow(/upstream|track/i)
  expect(await git(remote, '--git-dir', remote, 'rev-parse', 'main')).toBe(before)
  const restored = await peer.restart()
  await restored.restore()
  await restored.open(peer.folder)
  expect((await readRepositorySessionLinks(peer.folder)).document.bindings['T-0001']).toEqual([{ provider: 'agent-host', ...target }])
  const pending = await restored.status(peer.folder)
  expect(pending.pending).toBeGreaterThan(0)
  expect(pending.settings?.connectTimeoutMs).toBe(15000)
  const after = (await new LocalEnrollments(peer.data).list())[0]
  expect(after.workspaceId).toBe(enrolled.workspaceId)
  expect(after.pins[peer.identity.clientId].clientPublicKey).toBe(enrolled.pins[peer.identity.clientId].clientPublicKey)
  expect(after.pins[peer.identity.clientId].hostPublicKey).toBe(enrolled.pins[peer.identity.clientId].hostPublicKey)
  await git(peer.folder, 'switch', 'main')
  restored.startRestored()
  await restored.open(peer.folder)
  await restored.syncNow(peer.folder)
  expect((await restored.status(peer.folder)).pending).toBe(0)
  expect((await restored.status(peer.folder)).error).toBeUndefined()
  expect(await git(remote, '--git-dir', remote, 'rev-parse', 'main')).not.toBe(before)
  expect((await readRepositorySessionLinks(peer.folder)).document.bindings['T-0001']).toEqual([{ provider: 'agent-host', ...target }])

  const mainHead = await git(remote, '--git-dir', remote, 'rev-parse', 'main')
  await git(peer.folder, 'switch', '-c', 'tracked-task')
  await git(peer.folder, 'push', '-u', 'origin', 'tracked-task')
  await restored.open(peer.folder)
  await restored.setSettings(peer.folder, (await restored.status(peer.folder)).revision, { connectTimeoutMs: 30000 })
  await restored.syncNow(peer.folder)
  expect(await git(remote, '--git-dir', remote, 'rev-parse', 'main')).toBe(mainHead)
  expect(await git(remote, '--git-dir', remote, 'rev-parse', 'tracked-task')).not.toBe(mainHead)
  await git(peer.folder, 'switch', 'main')
  await git(peer.folder, 'merge', '--ff-only', 'tracked-task')
  await git(peer.folder, 'push', 'origin', 'main')
  await git(peer.folder, 'push', 'origin', '--delete', 'tracked-task')
  await git(peer.folder, 'branch', '-d', 'tracked-task')
  await restored.open(peer.folder)
  await restored.syncNow(peer.folder)
  expect((await restored.status(peer.folder)).settings?.connectTimeoutMs).toBe(30000)
  expect((await restored.status(peer.folder)).workspaceId).toBe(enrolled.workspaceId)
}, 120000)

it('publishes metadata across staged, unstaged, and untracked user work, and defers only when a Git operation is active', async () => {
  const { peers, remote } = await fixture(1)
  const [peer] = peers
  await peer.service.enable(peer.folder)
  await settle(peers)
  const directory = (await readdir(join(peer.data, 'workspace-sync')))[0]
  const metadata = JSON.parse(await readFile(join(peer.data, 'workspace-sync', directory, 'runtime.json'), 'utf8'))
  expect(metadata.schemaVersion).toBe(2)
  expect(metadata.recordsRoot).toBe(join(peer.data, 'workspace-sync', directory, 'records-cache'))
  expect(metadata.legacyReplicaRoot).toBeUndefined()
  const cached = await readRecords(metadata.recordsRoot)
  expect(cached.length).toBeGreaterThan(0)
  expect(await readRecords(peer.folder)).toEqual(cached)
  const appFiles = await readdir(peer.data, { recursive: true })
  expect(appFiles.filter((file) => /(^|[/\\])(?:\.git|\.agentdesk|tasks)([/\\]|$)/.test(file))).toEqual([])
  const before = await git(remote, '--git-dir', remote, 'rev-parse', 'main')
  expect(await git(peer.folder, 'rev-parse', 'HEAD')).toBe(before)
  peer.holdPublication()
  const taskFile = join(peer.folder, 'tasks', 'T-0001-t-0001', 'Plan.md')
  const scratchFile = join(peer.folder, 'dirty.txt')
  const original = await readFile(taskFile, 'utf8')
  await writeFile(taskFile, `${original}\nUser's next plan step.\n`)
  await git(peer.folder, 'add', '--', 'tasks/T-0001-t-0001/Plan.md')
  await writeFile(taskFile, `${original}\nUnstaged follow-up to the staged plan.\n`)
  await writeFile(scratchFile, 'Untracked runner scratch.\n')
  const index = await git(peer.folder, 'diff', '--cached')
  const dirty = await git(peer.folder, 'diff')
  await peer.service.setSettings(peer.folder, (await peer.service.status(peer.folder)).revision, { connectTimeoutMs: 15000 })
  peer.releasePublication()
  await peer.service.syncNow(peer.folder)
  expect((await peer.service.status(peer.folder)).pending).toBe(0)
  expect(await git(peer.folder, 'rev-parse', 'HEAD')).toBe(await git(remote, '--git-dir', remote, 'rev-parse', 'main'))
  expect((await git(peer.folder, 'diff', '--name-only', `${before}..HEAD`)).split('\n').every((path) => path.startsWith('.taskcontinuum/'))).toBe(true)
  expect(await git(peer.folder, 'diff', '--cached')).toBe(index)
  expect(await git(peer.folder, 'diff')).toBe(dirty)
  expect(await readFile(scratchFile, 'utf8')).toBe('Untracked runner scratch.\n')

  // An in-progress Git merge operation still defers publication safely across restart.
  const afterDirtyPublish = await git(peer.folder, 'rev-parse', 'HEAD')
  peer.holdPublication()
  await writeFile(join(peer.folder, '.git', 'MERGE_HEAD'), afterDirtyPublish)
  await peer.service.setSettings(peer.folder, (await peer.service.status(peer.folder)).revision, { connectTimeoutMs: 30000 })
  peer.releasePublication()
  await expect(peer.service.syncNow(peer.folder)).rejects.toThrow(/Git operation is in progress/i)
  expect((await peer.service.status(peer.folder)).pending).toBeGreaterThan(0)
  const restarted = await peer.restart()
  await restarted.restore()
  expect((await restarted.status(peer.folder)).settings?.connectTimeoutMs).toBe(30000)
  expect((await restarted.status(peer.folder)).pending).toBeGreaterThan(0)
  await rm(join(peer.folder, '.git', 'MERGE_HEAD'))
  restarted.startRestored()
  await restarted.syncNow(peer.folder)
  expect((await restarted.status(peer.folder)).pending).toBe(0)
  expect(await git(peer.folder, 'diff', '--cached')).toBe(index)
  expect(await git(peer.folder, 'diff')).toBe(dirty)
}, 120000)

it('scopes nested workspace sync identity, backend paths, and immutable metadata to the selected AgentDesk folder', async () => {
  const { peers, remote } = await fixture(3, 'Project', ['Sibling'])
  const [a, b, c] = peers
  const sibling = join(c.checkout, 'Sibling')
  await a.service.enable(a.folder)
  await b.service.enable(b.folder)
  await c.service.enable(sibling)
  const projectStatus = await a.service.status(a.folder)
  const siblingStatus = await c.service.status(sibling)
  const clonedProjectStatus = await b.service.status(b.folder)
  const projectRoot = await canonicalPolicyRoot(a.folder)
  const siblingRoot = await canonicalPolicyRoot(sibling)
  expect(projectStatus.workspaceId).toBe(clonedProjectStatus.workspaceId)
  expect(projectStatus.workspaceId).not.toBe(siblingStatus.workspaceId)
  expect(projectStatus.settingsFile).toBe(join(a.data, 'workspace-sync', createHash('sha256').update(projectRoot).digest('hex'), 'settings.json'))
  expect(siblingStatus.settingsFile).toBe(join(c.data, 'workspace-sync', createHash('sha256').update(siblingRoot).digest('hex'), 'settings.json'))
  expect(projectStatus.settingsFile).not.toBe(siblingStatus.settingsFile)
  expect(await readRepositorySessionLinks(a.folder)).toMatchObject({ document: { bindings: {} } })
  expect(await readRepositorySessionLinks(sibling)).toMatchObject({ document: { bindings: {} } })
  await expect(readRepositorySessionLinks(c.checkout)).rejects.toThrow('Enable Automatic workspace links')

  await settle([a, b])
  const aliasRevision = (await a.service.status(a.folder)).revision
  await a.service.setMachineAlias(a.folder, a.identity.clientId, 'Nested workstation', aliasRevision)
  await settle([a, b])
  await c.service.syncNow(sibling)
  expect((await b.service.status(b.folder)).machineAliases).toEqual({ [a.identity.clientId]: 'Nested workstation' })
  expect((await c.service.status(sibling)).machineAliases).toEqual({})
  expect((await readRecords(c.folder)).some((record) => record.kind === 'alias')).toBe(true)

  const tracked = (await git(remote, '--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main')).split('\n').filter(Boolean)
  expect(tracked).toContain('Project/.taskcontinuum/workspace.json')
  expect(tracked).toContain('Sibling/.taskcontinuum/workspace.json')
  expect(tracked.some((path) => path.startsWith('Project/.taskcontinuum/records/v1/devices/'))).toBe(true)
  expect(tracked.some((path) => path.startsWith('Sibling/.taskcontinuum/records/v1/devices/'))).toBe(true)
  expect(tracked.some((path) => path.startsWith(`Project/.taskcontinuum/records/v1/aliases/${a.identity.clientId}/`))).toBe(true)
  expect(tracked.some((path) => path.startsWith('Sibling/.taskcontinuum/records/v1/aliases/'))).toBe(false)
  expect(tracked.some((path) => path === '.taskcontinuum/workspace.json' || path.startsWith('.taskcontinuum/records/v1/'))).toBe(false)

  const projectDescriptor = JSON.parse(await readFile(join(a.folder, '.taskcontinuum', 'workspace.json'), 'utf8'))
  const siblingDescriptor = JSON.parse(await readFile(join(sibling, '.taskcontinuum', 'workspace.json'), 'utf8'))
  expect(projectDescriptor.workspaceId).toBe(projectStatus.workspaceId)
  expect(siblingDescriptor.workspaceId).toBe(siblingStatus.workspaceId)
  expect(await present(join(a.checkout, '.taskcontinuum'))).toBe(false)
  expect(await present(join(c.checkout, '.taskcontinuum'))).toBe(false)
  expect(await git(a.checkout, 'status', '--porcelain')).toBe('')
  expect(await git(c.checkout, 'status', '--porcelain')).toBe('')
}, 300000)

it('serves repeated activeStatus and readRepositorySessionLinks polls from memory without spawning git or fsync locks', async () => {
  const { peers } = await fixture(1)
  const [a] = peers
  const first = await a.service.activeStatus(a.folder)
  expect(first.enabled).toBe(true)
  await readRepositorySessionLinks(a.folder)

  const started = performance.now()
  for (let i = 0; i < 20; i += 1) {
    const status = await a.service.activeStatus(a.folder)
    const links = await readRepositorySessionLinks(a.folder)
    expect(status.workspaceId).toBe(first.workspaceId)
    expect(links.revision).toBe(first.revision)
  }
  expect(performance.now() - started).toBeLessThan(200)
}, 60000)

it('recovers when persisted runtime.json controlPort fails with EADDRINUSE or EACCES on restart and republishes updated routes', async () => {
  const { peers } = await fixture(2)
  const [a, b] = peers
  await a.service.enable(a.folder)
  const target = {
    sessionId: 'copilotcli:/port-recovery-session',
    chatId: 'ahp-chat:/port-recovery-chat',
    owner: { clientId: a.identity.clientId, machineName: a.identity.machineName },
  }
  const initial = await readRepositorySessionLinks(a.folder)
  const linked = await updateRepositoryAgentHostLink(a.folder, 'T-0001', target, initial.revision)
  await recordLocalLink(a.data, a.folder, 'T-0001', linked.document.bindings['T-0001'], target.owner)
  await b.service.enable(b.folder)
  await settle(peers)

  const syncSubdir = (await readdir(join(a.data, 'workspace-sync')))[0]
  const runtimePath = join(a.data, 'workspace-sync', syncSubdir, 'runtime.json')
  const blocker = createNetServer((socket) => socket.destroy())
  cleanup.push(async () => {
    await new Promise<void>((resolve) => { if (blocker.listening) blocker.close(() => resolve()); else resolve() })
  })

  // 1. Restart with EADDRINUSE on persisted controlPort
  const stalePort1 = (JSON.parse(await readFile(runtimePath, 'utf8')) as { controlPort: number }).controlPort
  await a.service.close()
  await new Promise<void>((resolve) => blocker.listen(stalePort1, '127.0.0.1', resolve))

  a.service = await a.restart()
  await a.service.restore()
  expect((await readRepositorySessionLinks(a.folder)).document.bindings['T-0001']).toEqual([{ provider: 'agent-host', ...target }])
  const rotatedPort1 = (JSON.parse(await readFile(runtimePath, 'utf8')) as { controlPort: number }).controlPort
  expect(rotatedPort1).not.toBe(stalePort1)
  a.service.startRestored()
  await settle(peers)

  // 2. Restart with Windows excludedportrange EACCES on the newly persisted controlPort
  await a.service.close()
  const originalStart = PeerControlServer.prototype.start
  let failedOnce = false
  const startSpy = vi.spyOn(PeerControlServer.prototype, 'start').mockImplementation(async function (this: PeerControlServer) {
    if (!failedOnce && Reflect.get(this, 'listenPort') === rotatedPort1) {
      failedOnce = true
      throw Object.assign(new Error(`listen EACCES: permission denied 127.0.0.1:${rotatedPort1}`), { code: 'EACCES' })
    }
    return originalStart.call(this)
  })

  try {
    a.service = await a.restart()
    await a.service.restore()
    expect(failedOnce).toBe(true)
    expect((await readRepositorySessionLinks(a.folder)).document.bindings['T-0001']).toEqual([{ provider: 'agent-host', ...target }])
    const rotatedPort2 = (JSON.parse(await readFile(runtimePath, 'utf8')) as { controlPort: number }).controlPort
    expect(rotatedPort2).not.toBe(rotatedPort1)

    a.service.startRestored()
    await settle(peers)

    const records = await readRecords(a.folder)
    const publishedDevice = records.filter((record) => record.kind === 'device'
      && record.payload.action === 'publish'
      && record.payload.deviceId === a.identity.clientId)
    expect(publishedDevice.some((record) => record.payload.action === 'publish' && record.payload.routes[0]?.controlPort === rotatedPort1)).toBe(true)
    expect(publishedDevice.some((record) => record.payload.action === 'publish' && record.payload.routes[0]?.controlPort === rotatedPort2)).toBe(true)
    expect((await a.service.status(a.folder)).peers).toEqual([expect.objectContaining({ deviceId: b.identity.clientId, state: 'linked' })])
    expect((await b.service.status(b.folder)).peers).toEqual([expect.objectContaining({ deviceId: a.identity.clientId, state: 'linked' })])
  } finally {
    startSpy.mockRestore()
  }
}, 300000)
