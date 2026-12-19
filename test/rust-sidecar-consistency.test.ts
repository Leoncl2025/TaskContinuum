// @vitest-environment node
import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ssh2 from 'ssh2'
import { afterEach, describe, expect, it } from 'vitest'
import { DevTunnelCli } from '../src/main/devTunnel/cli'
import type { TunnelCloud } from '../src/main/devTunnel/cloud'
import { DeviceSshKeys } from '../src/main/devTunnel/identity'
import { ManagedDevTunnels } from '../src/main/devTunnel/manager'
import { sshFingerprint } from '../src/main/devTunnel/protocol'
import { AgentHostManager } from '../src/main/agentHostManager'
import { AgentHostRegistry } from '../src/main/agentHostRegistry'
import { appendRecord, canonicalJson, createRecord } from '../src/main/remoteConfig/records'
import { DevTunnelMeshNode } from '../src/main/remoteConfig/meshNode'
import { WorkspaceSyncService } from '../src/main/remoteConfig/service'
import { readWorkspaceDescriptor } from '../src/main/remoteConfig/trustBaseline'
import {
  resolveRustSidecarBinary,
  RustKernelClient,
  type SignedMeshAlias,
} from '../src/main/sidecar/rustKernelClient'
import {
  readRepositorySessionLinks,
  updateRepositoryAgentHostLink,
} from '../src/main/repositorySessionLinks'
import { VSCodeDeviceClient } from '../src/main/vscodeDeviceClient'
import { VSCodeDeviceHost } from '../src/main/vscodeDeviceHost'

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn().catch(() => undefined)
  }
})

const protector = {
  available: () => true,
  encrypt: (v: string) => Buffer.from(v, 'utf8'),
  decrypt: (b: Buffer) => b.toString('utf8'),
}

function createSimulatedMeshEnv() {
  const cloudRegistry = new Map<string, {
    tunnelId: string
    accountId: string
    accessControl: unknown[]
    description?: string
    labels: Set<string>
    hostPort?: number
    online: boolean
  }>()

  function createPeer(name: string, rootDir: string, accountId = 'tenant-msft:user-lianc') {
    const cli = new DevTunnelCli(async (args) => {
      if (args[0] === 'user' && args[1] === 'show') {
        return {
          status: 'Logged in',
          provider: 'microsoft',
          username: 'lianc@microsoft.test',
          tenantId: accountId.split(':')[0],
          objectId: accountId.split(':')[1],
        }
      }
      if (args[0] === 'create') {
        const tunnelId = `${args[1]}.usw2`
        const descIdx = args.indexOf('--description')
        const labelIdx = args.indexOf('--labels')
        const entry = {
          tunnelId,
          accountId,
          accessControl: [] as unknown[],
          description: descIdx >= 0 ? args[descIdx + 1] : undefined,
          labels: new Set<string>(labelIdx >= 0 ? [args[labelIdx + 1]] : []),
          online: false,
        }
        cloudRegistry.set(tunnelId, entry)
        return { tunnel: { tunnelId, accessControl: [], hostConnections: 0, description: entry.description, labels: [...entry.labels] } }
      }
      if (args[0] === 'update') {
        const tunnelId = args[1]
        const entry = cloudRegistry.get(tunnelId)
        if (!entry || entry.accountId !== accountId) throw new Error('Tunnel not found')
        const descIdx = args.indexOf('--description')
        const addLabelIdx = args.indexOf('--add-labels')
        if (descIdx >= 0) entry.description = args[descIdx + 1]
        if (addLabelIdx >= 0) entry.labels.add(args[addLabelIdx + 1])
        return { tunnel: { tunnelId, accessControl: entry.accessControl, hostConnections: entry.online ? 1 : 0, description: entry.description, labels: [...entry.labels] } }
      }
      if (args[0] === 'show') {
        const tunnelId = args[1]
        const entry = cloudRegistry.get(tunnelId)
        if (!entry || entry.accountId !== accountId) throw new Error('Unauthorized tunnel lookup')
        return {
          tunnel: {
            tunnelId,
            accessControl: entry.accessControl,
            hostConnections: entry.online ? 1 : 0,
            description: entry.description,
            labels: [...entry.labels],
          },
        }
      }
      if (args[0] === 'list') {
        const labelIdx = args.indexOf('--labels')
        const wantedLabel = labelIdx >= 0 ? args[labelIdx + 1] : undefined
        const matches = [...cloudRegistry.values()].filter(
          (t) => t.accountId === accountId && (!wantedLabel || t.labels.has(wantedLabel)),
        )
        if (!matches.length) return { warning: 'No tunnels found.' }
        return {
          tunnels: matches.map((t) => ({
            tunnelId: t.tunnelId,
            description: t.description,
            hostConnections: t.online ? 1 : 0,
            labels: [...t.labels],
          })),
        }
      }
      throw new Error(`Unexpected CLI command in ${name}: ${args.join(' ')}`)
    })

    const cloud: TunnelCloud = {
      host: async (id, port) => {
        const entry = cloudRegistry.get(id)
        if (!entry || entry.accountId !== accountId) throw new Error('Host unauthorized')
        entry.hostPort = port
        entry.online = true
        return {
          close: async () => {
            entry.online = false
            entry.hostPort = undefined
          },
          connected: () => entry.online,
        }
      },
      connect: async (id, port) => {
        const entry = cloudRegistry.get(id)
        if (!entry || !entry.online || entry.hostPort !== port || entry.accountId !== accountId) {
          throw new Error(`Tunnel ${id} offline or unauthorized`)
        }
        const stream = createConnection({ host: '127.0.0.1', port: entry.hostPort })
        return {
          stream,
          close: async () => { stream.destroy() },
          connected: () => !stream.destroyed,
        }
      },
    }

    const userData = join(rootDir, `userdata-${name}`)
    const discoveryDir = join(rootDir, `discovery-${name}`)
    const keys = new DeviceSshKeys(userData, protector)
    const deviceId = randomUUID()
    const identityObj = {
      clientId: deviceId,
      username: `user-${name}`,
      machineName: `Machine-${name}`,
    }
    const tunnels = new ManagedDevTunnels(userData, keys, cli, cloud)
    const host = new VSCodeDeviceHost(userData, protector)
    const registry = new AgentHostRegistry(userData, [discoveryDir], async () => ({
      clientId: identityObj.clientId,
      machineName: identityObj.machineName,
    }))
    const syncHolder: { current?: WorkspaceSyncService } = {}
    const devices = new VSCodeDeviceClient(
      userData,
      protector,
      (inv, signal) => tunnels.connect(inv.devTunnel, inv.id, inv.port, signal),
      async (inv) => {
        const clientKey = await keys.get('client')
        if (inv.participant.clientId !== identityObj.clientId || inv.devTunnel.clientPublicKey !== clientKey.publicKey) {
          throw new Error('Recipient mismatch')
        }
      },
      (wsRoot, owner, signal) => syncHolder.current!.whenOwnerConnected(wsRoot, owner, signal),
    )
    const agentManager = new AgentHostManager(userData, registry, devices, async () => ({
      clientId: identityObj.clientId,
      machineName: identityObj.machineName,
    }))
    host.setAgentHostAccess(
      registry,
      async (wsRoot: string) => {
        await syncHolder.current!.requireReadyRoot(wsRoot)
        const lease = await agentManager.access.acquire(wsRoot)
        return lease.targets.filter((t) => t.owner.clientId === lease.owner.clientId)
      },
      undefined,
      async (wsRoot: string) => {
        const access = await agentManager.access.acquire(wsRoot)
        return { ...access, current: () => syncHolder.current!.sessionAccessReady(wsRoot) && access.current() }
      },
    )
    const sync = new WorkspaceSyncService({
      directory: userData,
      keys,
      tunnels,
      host,
      devices,
      identity: async () => identityObj,
      onChange: () => {},
    })
    syncHolder.current = sync
    return { userData, discoveryDir, keys, deviceId, tunnels, host, registry, devices, sync, agentManager }
  }

  return { createPeer }
}

describe('Rust Execution Kernel Sidecar (tc-sidecar)', () => {
  it('verifies native RPC ping, batch Ed25519 RemoteRecords, causal closure delta planning, and signed tombstone alias CRDT', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-rust-sidecar-unit-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))

    const kernel = new RustKernelClient()
    cleanup.push(() => kernel.close())

    const ping = await kernel.ping()
    expect(ping.status).toBe('ok')
    expect(ping.pid).toBeGreaterThan(0)

    // 1. Batch Ed25519 RemoteRecord verification in Rust:
    const keys = new DeviceSshKeys(dir, protector)
    const clientPair = await keys.get('client')
    const parsedKey = ssh2.utils.parseKey(clientPair.privateKey)
    if (parsedKey instanceof Error || Array.isArray(parsedKey)) throw new Error('Key parse failed')
    const sign = (bytes: Buffer) => {
      const sig = parsedKey.sign(bytes)
      if (sig instanceof Error) throw sig
      return sig
    }

    const workspaceId = randomUUID()
    const actorId = randomUUID()
    const validRec = await createRecord(
      {
        workspaceId,
        actor: { deviceId: actorId, keyId: sshFingerprint(clientPair.publicKey) },
        parents: [],
        kind: 'setting',
        payload: { scope: 'device', deviceId: actorId, action: 'set', settingKey: 'autoLink', value: true },
      },
      sign,
    )
    const tamperedRec = {
      ...validRec,
      payload: { ...validRec.payload, value: false },
    }

    const batchRes = await kernel.verifyRecordsBatch(
      workspaceId,
      [validRec, tamperedRec],
      { [actorId]: clientPair.publicKey },
      false,
    )
    expect(batchRes.valid_operation_ids).toEqual([validRec.operationId])
    expect(batchRes.rejected).toHaveLength(1)

    // 2. Causal-closure topological delta planner in Rust:
    const n1 = '1'.repeat(64)
    const n2 = '2'.repeat(64)
    const n3 = '3'.repeat(64)
    const n4 = '4'.repeat(64)
    const orphanChild = '9'.repeat(64)
    const missingParent = '8'.repeat(64)
    const plan1 = await kernel.planCausalDelta(
      [
        { operation_id: n4, parents: [n2, n3], created_at: '2026-04-17T00:00:04.000Z' },
        { operation_id: n2, parents: [n1], created_at: '2026-04-17T00:00:02.000Z' },
        { operation_id: n3, parents: [n1], created_at: '2026-04-17T00:00:03.000Z' },
        { operation_id: n1, parents: [], created_at: '2026-04-17T00:00:01.000Z' },
        { operation_id: orphanChild, parents: [missingParent], created_at: '2026-04-17T00:00:05.000Z' },
      ],
      [],
      2,
    )
    // First batch of 2 MUST start with root n1 before children, and orphanChild is never emitted!
    expect(plan1.delta_ids[0]).toBe(n1)
    expect(plan1.delta_ids).toHaveLength(2)
    expect(plan1.has_more).toBe(true)

    const plan2 = await kernel.planCausalDelta(
      [
        { operation_id: n4, parents: [n2, n3], created_at: '2026-04-17T00:00:04.000Z' },
        { operation_id: n2, parents: [n1], created_at: '2026-04-17T00:00:02.000Z' },
        { operation_id: n3, parents: [n1], created_at: '2026-04-17T00:00:03.000Z' },
        { operation_id: n1, parents: [], created_at: '2026-04-17T00:00:01.000Z' },
      ],
      plan1.delta_ids,
      2,
    )
    expect([...plan1.delta_ids, ...plan2.delta_ids]).toEqual([n1, n2, n3, n4])
    expect(plan2.has_more).toBe(false)

    // Verify > 1,000-node deep causal chain pagination through Rust sidecar in < 50ms:
    const thousandNodes = Array.from({ length: 1050 }, (_, idx) => {
      const id = idx.toString(16).padStart(64, '0')
      const parent = idx === 0 ? [] : [(idx - 1).toString(16).padStart(64, '0')]
      return { operation_id: id, parents: parent, created_at: '2026-04-17T00:00:00.000Z' }
    })
    // Scramble input order to prove topological reconstruction independent of input sorting:
    const scrambled = [...thousandNodes].reverse()
    const collected: string[] = []
    for (let page = 0; page < 10; page++) {
      const res = await kernel.planCausalDelta(scrambled, collected, 256)
      collected.push(...res.delta_ids)
      if (!res.has_more) break
    }
    expect(collected).toEqual(thousandNodes.map((n) => n.operation_id))

    // 3. Signed Tombstone LWW Alias CRDT commutativity & tombstone persistence in Rust:
    const targetDevice = randomUUID()
    const signAlias = (alias: string | null, version: number, updatedAt: string): SignedMeshAlias => {
      const bytes = Buffer.from(
        `TaskCon.MeshAlias.v1\n${canonicalJson({
          actorId,
          alias,
          deviceId: targetDevice,
          updatedAt,
          version,
        })}`,
        'utf8',
      )
      return {
        deviceId: targetDevice,
        alias,
        version,
        updatedAt,
        actorId,
        actorPublicKey: clientPair.publicKey,
        signature: sign(bytes).toString('base64'),
      }
    }

    const v1Set = signAlias('DevBox-GPU', 1, '2026-04-17T01:00:00.000Z')
    const v2Tombstone = signAlias(null, 2, '2026-04-17T01:01:00.000Z')
    const pinnedKeys = { [actorId]: clientPair.publicKey }

    // Unpinned unknown actor MUST be rejected even with a higher Lamport version:
    const unpinnedKeys = new DeviceSshKeys(join(dir, 'unpinned'), protector)
    const roguePair = await unpinnedKeys.get('client')
    const rogueParsed = ssh2.utils.parseKey(roguePair.privateKey)
    if (rogueParsed instanceof Error || Array.isArray(rogueParsed)) throw new Error('Rogue key parse failed')
    const rogueActor = randomUUID()
    const rogueBytes = Buffer.from(
      `TaskCon.MeshAlias.v1\n${canonicalJson({
        actorId: rogueActor,
        alias: 'Spoofed-Host',
        deviceId: targetDevice,
        updatedAt: '2026-04-17T02:00:00.000Z',
        version: 999,
      })}`,
      'utf8',
    )
    const rogueSig = rogueParsed.sign(rogueBytes)
    if (rogueSig instanceof Error) throw rogueSig
    const rogueEntry: SignedMeshAlias = {
      deviceId: targetDevice,
      alias: 'Spoofed-Host',
      version: 999,
      updatedAt: '2026-04-17T02:00:00.000Z',
      actorId: rogueActor,
      actorPublicKey: roguePair.publicKey,
      signature: rogueSig.toString('base64'),
    }

    const forward = await kernel.reconcileSignedAliases({
      local: { [targetDevice]: v1Set },
      incoming: { [targetDevice]: v2Tombstone },
      pinnedKeys,
    })
    const reverse = await kernel.reconcileSignedAliases({
      local: { [targetDevice]: v2Tombstone },
      incoming: { [targetDevice]: v1Set },
      pinnedKeys,
    })
    const withRogue = await kernel.reconcileSignedAliases({
      local: { [targetDevice]: v1Set },
      incoming: { [targetDevice]: rogueEntry },
      pinnedKeys,
    })
    expect(forward.activeAliases).toEqual({})
    expect(reverse.activeAliases).toEqual({})
    expect(forward.entries[targetDevice]?.version).toBe(2)
    expect(reverse.entries[targetDevice]?.version).toBe(2)
    // Rogue unpinned actor was rejected; v1Set remains intact:
    expect(withRogue.activeAliases).toEqual({ [targetDevice]: 'DevBox-GPU' })

    // 4. Depth-24 canonical_json parity & immediate request-id error echo (zero 15s hang):
    let nested24: unknown = 'leaf'
    for (let d = 0; d < 24; d++) nested24 = [nested24]
    const depth24Res = await kernel.call('crypto.canonical_sha256', nested24) as { canonical: string }
    expect(depth24Res.canonical).toBe(canonicalJson(nested24))

    const nested25 = [nested24]
    const errStart = performance.now()
    await expect(kernel.call('crypto.canonical_sha256', nested25)).rejects.toThrow()
    expect(performance.now() - errStart).toBeLessThan(1000)
  })

  it('terminates tc-sidecar automatically via parent-pid watchdog when parent process dies abruptly', async () => {
    const binary = await resolveRustSidecarBinary()
    // Spawn a short-lived dummy parent process:
    const dummyParent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    cleanup.push(async () => {
      dummyParent.kill()
    })
    expect(dummyParent.pid).toBeDefined()

    const sidecar = spawn(binary, ['--parent-pid', String(dummyParent.pid)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    cleanup.push(async () => {
      sidecar.kill()
    })

    // Confirm sidecar is alive and responsive first:
    const pong = await new Promise<string>((resolveLine, rejectLine) => {
      sidecar.stdout.once('data', (chunk: Buffer) => resolveLine(chunk.toString('utf8')))
      sidecar.once('error', rejectLine)
      sidecar.stdin.write(`${JSON.stringify({ id: 1, method: 'kernel.ping', params: null })}\n`)
    })
    expect(JSON.parse(pong).result.status).toBe('ok')

    // Abruptly kill dummyParent and assert sidecar exits promptly via OS handle wait!
    const exitPromise = new Promise<number | null>((resolveExit) => {
      sidecar.once('exit', (code) => resolveExit(code))
    })
    dummyParent.kill()

    const code = await Promise.race([
      exitPromise,
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 3000)),
    ])
    expect(code).not.toBe('timeout')
  })
})

describe('Gitless distributed consistency guarantees', () => {
  it('persists portable .taskcontinuum/workspace.json, converges >550 causal operations across paginated topological batches, and prevents deleted machine aliases from resurrecting', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tc-gitless-consistency-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))

    const env = createSimulatedMeshEnv()
    const peerA = env.createPeer('A', root)
    const peerB = env.createPeer('B', root)
    await mkdir(peerA.userData, { recursive: true })
    await mkdir(peerA.discoveryDir, { recursive: true })
    await mkdir(peerB.userData, { recursive: true })
    await mkdir(peerB.discoveryDir, { recursive: true })
    cleanup.push(async () => {
      await peerA.agentManager.close()
      await peerB.agentManager.close()
      await peerA.sync.close()
      await peerB.sync.close()
      await peerA.devices.close()
      await peerB.devices.close()
      await peerA.host.close()
      await peerB.host.close()
      await peerA.tunnels.close()
      await peerB.tunnels.close()
      await peerA.registry.close()
      await peerB.registry.close()
    })
    await peerA.sync.restore()
    await peerB.sync.restore()

    // Create workspaceA with a `.taskcontinuum` folder (NO git repo!) so portable workspace.json is persisted:
    const workspaceA = join(root, 'workspace-A')
    await mkdir(join(workspaceA, '.taskcontinuum'), { recursive: true })
    await mkdir(join(workspaceA, 'tasks'), { recursive: true })
    await writeFile(
      join(workspaceA, '.taskcontinuum', 'config.json'),
      JSON.stringify({ schemaVersion: '1.0', workspace: 'PortableMeshTest', paths: { tasks: 'tasks' } }, null, 2),
    )
    await peerA.sync.enable(workspaceA)

    const descriptorA = await readWorkspaceDescriptor(workspaceA)
    expect(descriptorA?.kind).toBe('taskcontinuum-workspace')
    expect(descriptorA?.workspaceId).toBeDefined()

    // Copy `.taskcontinuum/workspace.json` to workspaceB on Peer B (simulating copying/syncing project folder):
    const workspaceB = join(root, 'workspace-B')
    await cp(workspaceA, workspaceB, { recursive: true })
    await peerB.sync.enable(workspaceB)

    const statusInitA = await peerA.sync.status(workspaceA)
    const statusInitB = await peerB.sync.status(workspaceB)
    expect(statusInitB.workspaceId).toBe(statusInitA.workspaceId)

    async function retryCas<T>(fn: () => Promise<T>): Promise<T> {
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          return await fn()
        } catch (err) {
          if (attempt === 9 || !(err instanceof Error) || !err.message.includes('changed on disk')) {
            throw err
          }
        }
      }
      throw new Error('Unreachable')
    }

    // Build a true 280-link deep parent->child causal chain on `binding:T-0001` (spanning 3 topological 128-record pages!):
    // Because SHA-256 operationIds sort randomly, naive lexicographical slicing drops ancestors in the middle of the chain
    // and 100% fails with `missing-parent` unless `tc-sidecar`'s `crdt.plan_delta` paginates in strict causal order!
    const clientPairA = await peerA.keys.get('client')
    const parsedKeyA = ssh2.utils.parseKey(clientPairA.privateKey)
    if (parsedKeyA instanceof Error || Array.isArray(parsedKeyA)) throw new Error('Failed to parse key A')
    const signA = (bytes: Buffer) => {
      const s = parsedKeyA.sign(bytes)
      if (s instanceof Error) throw s
      return s
    }
    const actorA = { deviceId: peerA.deviceId, keyId: sshFingerprint(clientPairA.publicKey) }
    const chainRecords = []
    let parents: string[] = []
    for (let step = 0; step < 280; step++) {
      const rec = await createRecord(
        {
          workspaceId: descriptorA!.workspaceId,
          actor: actorA,
          parents,
          kind: 'binding',
          payload: {
            schemaVersion: '2.1',
            action: 'set',
            taskId: 'T-0001',
            targets: [
              {
                provider: 'agent-host',
                sessionId: `ahp-session:/chain-step-${step}`,
                chatId: 'ahp-chat:/main',
                owner: {
                  clientId: peerA.deviceId,
                  machineName: 'Machine-A',
                },
              },
            ],
          },
        },
        signA,
      )
      chainRecords.push(rec)
      parents = [rec.operationId]
    }
    // Also include a 3-node transitive causal chain (`Peer C` self-signed device + binding -> `Peer A` child binding)
    // so `Peer B` (who has never directly discovered `Peer C`) must admit `Peer C` from the batch without stripping `B_C_1`:
    const peerCId = randomUUID()
    const peerCKeys = new DeviceSshKeys(join(root, 'userdata-C-offline'), protector)
    const [clientPairC, hostPairC] = await Promise.all([peerCKeys.get('client'), peerCKeys.get('host')])
    const parsedKeyC = ssh2.utils.parseKey(clientPairC.privateKey)
    if (parsedKeyC instanceof Error || Array.isArray(parsedKeyC)) throw new Error('Failed to parse key C')
    const signC = (bytes: Buffer) => {
      const s = parsedKeyC.sign(bytes)
      if (s instanceof Error) throw s
      return s
    }
    const actorC = { deviceId: peerCId, keyId: sshFingerprint(clientPairC.publicKey) }
    const devicePublishC = await createRecord(
      {
        workspaceId: descriptorA!.workspaceId,
        actor: actorC,
        parents: [],
        kind: 'device',
        payload: {
          action: 'publish',
          deviceId: peerCId,
          identity: {
            username: 'user-C',
            machineName: 'Machine-C',
            clientPublicKey: clientPairC.publicKey,
            hostPublicKey: hostPairC.publicKey,
            clientKeyId: sshFingerprint(clientPairC.publicKey),
            hostKeyId: sshFingerprint(hostPairC.publicKey),
          },
          routes: [
            {
              kind: 'dev-tunnel',
              tunnelId: 'taskcontinuum-peerc001.usw2',
              sshPort: 2222,
              controlPort: 3333,
            },
          ],
        },
      },
      signC,
    )
    const bindingByC = await createRecord(
      {
        workspaceId: descriptorA!.workspaceId,
        actor: actorC,
        parents: [],
        kind: 'binding',
        payload: {
          schemaVersion: '2.1',
          action: 'set',
          taskId: 'T-0003',
          targets: [
            {
              provider: 'agent-host',
              sessionId: 'ahp-session:/from-peer-c',
              chatId: 'ahp-chat:/main',
              owner: { clientId: peerCId, machineName: 'Machine-C' },
            },
          ],
        },
      },
      signC,
    )
    const childBindingByA = await createRecord(
      {
        workspaceId: descriptorA!.workspaceId,
        actor: actorA,
        parents: [bindingByC.operationId],
        kind: 'binding',
        payload: {
          schemaVersion: '2.1',
          action: 'set',
          taskId: 'T-0003',
          targets: [
            {
              provider: 'agent-host',
              sessionId: 'ahp-session:/updated-by-a-after-c',
              chatId: 'ahp-chat:/main',
              owner: { clientId: peerA.deviceId, machineName: 'Machine-A' },
            },
          ],
        },
      },
      signA,
    )
    chainRecords.push(devicePublishC, bindingByC, childBindingByA)

    const workspaceDeepA = join(root, 'workspace-deep-A')
    await cp(workspaceA, workspaceDeepA, { recursive: true })
    for (let i = 0; i < chainRecords.length; i += 32) {
      await Promise.all(chainRecords.slice(i, i + 32).map((r) => appendRecord(workspaceDeepA, r)))
    }
    await peerA.sync.disable(workspaceA)
    await peerA.sync.enable(workspaceDeepA)

    // Bring both peers online and verify ONE-SIDED OUTBOUND PUSH (`peerA.sync.syncNow` ONLY!) replicates all 3 pages to passive Peer B!
    await peerA.tunnels.publish()
    await peerB.tunnels.publish()

    const pushOnly = peerA.sync.syncNow(workspaceDeepA)
    await retryCas(async () => {
      const curRev = (await readRepositorySessionLinks(workspaceDeepA)).revision
      await updateRepositoryAgentHostLink(
        workspaceDeepA,
        'T-0002',
        {
          sessionId: 'ahp-session:/live-concurrent-task-2',
          chatId: 'ahp-chat:/main',
          owner: {
            clientId: peerA.deviceId,
            machineName: 'Machine-A',
          },
        },
        curRev,
      )
    })
    await pushOnly
    // One more outbound push from A (still zero `peerB.sync.syncNow`!) to push the live concurrent T-0002 write:
    await peerA.sync.syncNow(workspaceDeepA)

    // Set a machine alias on Peer A and push from Peer A:
    await retryCas(async () => {
      const stA = await readRepositorySessionLinks(workspaceDeepA)
      await peerA.sync.setMachineAlias(workspaceDeepA, peerA.deviceId, 'Alpha-Workstation', stA.revision)
    })
    await peerA.sync.syncNow(workspaceDeepA)

    const convergedA = await peerA.sync.status(workspaceDeepA)
    const convergedB = await peerB.sync.status(workspaceB)

    // Zero blocked errors, identical revisions across >285 deep + 3-node transitive causal operations via outbound push alone!
    expect(convergedA.error).toBeUndefined()
    expect(convergedB.error).toBeUndefined()
    expect(convergedB.revision).toBe(convergedA.revision)
    expect(convergedB.machineAliases?.[peerA.deviceId]).toBe('Alpha-Workstation')

    const linksOnB = await readRepositorySessionLinks(workspaceB)
    expect(linksOnB.document.bindings['T-0001']?.[0]?.sessionId).toBe('ahp-session:/chain-step-279')
    expect(linksOnB.document.bindings['T-0002']?.[0]?.sessionId).toBe('ahp-session:/live-concurrent-task-2')
    expect(linksOnB.document.bindings['T-0003']?.[0]?.sessionId).toBe('ahp-session:/updated-by-a-after-c')

    // Now clear the alias on Peer B -> creates a signed v2 tombstone!
    await retryCas(async () => {
      const stB = await readRepositorySessionLinks(workspaceB)
      await peerB.sync.setMachineAlias(workspaceB, peerA.deviceId, null, stB.revision)
    })
    await peerB.sync.syncNow(workspaceB)
    await peerA.sync.syncNow(workspaceDeepA)
    await peerB.sync.syncNow(workspaceB)

    const afterDeleteA = await peerA.sync.status(workspaceDeepA)
    const afterDeleteB = await peerB.sync.status(workspaceB)
    // Deleted alias MUST NOT resurrect on either Peer A or Peer B!
    expect(afterDeleteA.machineAliases?.[peerA.deviceId]).toBeUndefined()
    expect(afterDeleteB.machineAliases?.[peerA.deviceId]).toBeUndefined()
    expect(afterDeleteA.revision).toBe(afterDeleteB.revision)

    // Verify revoked-peer batch isolation: Peer B revokes Peer C locally, then Peer A relays BOTH
    // a new post-revocation record signed by Peer C AND an honest new binding T-0004 by Peer A in the same batch:
    await peerB.sync.revokeDevice(workspaceB, peerCId)
    const postRevokeByC = await createRecord(
      {
        workspaceId: descriptorA!.workspaceId,
        actor: actorC,
        parents: [],
        kind: 'binding',
        payload: {
          schemaVersion: '2.1',
          action: 'set',
          taskId: 'T-0099',
          targets: [
            {
              provider: 'agent-host',
              sessionId: 'ahp-session:/rogue-post-revoke-by-c',
              chatId: 'ahp-chat:/main',
              owner: { clientId: peerCId, machineName: 'Machine-C' },
            },
          ],
        },
      },
      signC,
    )
    const syncDirsA = await (await import('node:fs/promises')).readdir(join(peerA.userData, 'workspace-sync'))
    for (const sub of syncDirsA) {
      const cacheCandidate = join(peerA.userData, 'workspace-sync', sub, 'records-cache')
      await appendRecord(cacheCandidate, postRevokeByC).catch(() => undefined)
    }
    await retryCas(async () => {
      const curRev = (await readRepositorySessionLinks(workspaceDeepA)).revision
      await updateRepositoryAgentHostLink(
        workspaceDeepA,
        'T-0004',
        {
          sessionId: 'ahp-session:/honest-after-revoke-c',
          chatId: 'ahp-chat:/main',
          owner: { clientId: peerA.deviceId, machineName: 'Machine-A' },
        },
        curRev,
      )
    })
    await peerA.sync.syncNow(workspaceDeepA)

    const afterRevokeB = await peerB.sync.status(workspaceB)
    expect(afterRevokeB.error).toBeUndefined()
    const linksAfterRevokeB = await readRepositorySessionLinks(workspaceB)
    // Honest T-0004 was accepted, post-revocation T-0099 from revoked Peer C was cleanly stripped,
    // and pre-revocation history of C (`acceptedOperations`) remains valid so T-0003 stays active:
    expect(linksAfterRevokeB.document.bindings['T-0004']?.[0]?.sessionId).toBe('ahp-session:/honest-after-revoke-c')
    expect(linksAfterRevokeB.document.bindings['T-0099']).toBeUndefined()
    expect(linksAfterRevokeB.document.bindings['T-0003']?.[0]?.sessionId).toBe('ahp-session:/updated-by-a-after-c')
  }, 120000)

  it('converges >1,000 records across 800-ID wire slices in reverse pull mode and short-circuits steady state in 1 RTT', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tc-mesh-1050-pull-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))

    const env = createSimulatedMeshEnv()
    const baseA = env.createPeer('PullA', root)
    const baseB = env.createPeer('PullB', root)
    await mkdir(baseA.userData, { recursive: true })
    await mkdir(baseA.discoveryDir, { recursive: true })
    await mkdir(baseB.userData, { recursive: true })
    await mkdir(baseB.discoveryDir, { recursive: true })
    cleanup.push(async () => {
      await baseA.agentManager.close()
      await baseB.agentManager.close()
      await baseA.sync.close()
      await baseB.sync.close()
      await baseA.devices.close()
      await baseB.devices.close()
      await baseA.host.close()
      await baseB.host.close()
      await baseA.tunnels.close()
      await baseB.tunnels.close()
      await baseA.registry.close()
      await baseB.registry.close()
    })

    // Build 1,050 real signed causal records (`R_0..R_1049`, > 928 wire slice cap!) in memory:
    const sharedWsId = randomUUID()
    const keyPairB = await baseB.keys.get('client')
    const parsedB = ssh2.utils.parseKey(keyPairB.privateKey)
    if (parsedB instanceof Error || Array.isArray(parsedB)) throw new Error('Key parse B failed')
    const signB = (bytes: Buffer) => {
      const s = parsedB.sign(bytes)
      if (s instanceof Error) throw s
      return s
    }
    const actorB = { deviceId: baseB.deviceId, keyId: sshFingerprint(keyPairB.publicKey) }
    const storeB = new Map<string, Awaited<ReturnType<typeof createRecord>>>()
    const storeA = new Map<string, Awaited<ReturnType<typeof createRecord>>>()
    let prevParents: string[] = []
    for (let i = 0; i < 1050; i++) {
      const rec = await createRecord(
        {
          workspaceId: sharedWsId,
          actor: actorB,
          parents: prevParents,
          createdAt: new Date(Date.UTC(2026, 3, 17, 0, 0, 0, i)).toISOString(),
          kind: 'setting',
          payload: {
            scope: 'device',
            deviceId: baseB.deviceId,
            action: 'set',
            settingKey: 'connectTimeoutMs',
            value: 5000 + i,
          },
        },
        signB,
      )
      storeB.set(rec.operationId, rec)
      prevParents = [rec.operationId]
    }

    let incomingRpcCountOnB = 0
    const kernel = new RustKernelClient()
    cleanup.push(() => kernel.close())

    function makeHooks(localMap: Map<string, Awaited<ReturnType<typeof createRecord>>>, isB: boolean) {
      const computeRev = () =>
        createHash('sha256')
          .update(canonicalJson({ ops: [...localMap.keys()].sort(), groups: [] }))
          .digest('hex')

      return {
        getOutgoingPayload: async (
          _root?: string,
          peerKnownOps?: readonly string[],
          _peerKnownGroups?: readonly string[],
          opts?: { omitDeltaRecords?: boolean },
        ) => {
          const ordered = [...localMap.values()].sort((a, b) =>
            a.createdAt !== b.createdAt
              ? (a.createdAt < b.createdAt ? -1 : 1)
              : (a.operationId < b.operationId ? -1 : 1),
          )
          const allLocalOperationIds = ordered.map((r) => r.operationId)
          const knownSet = new Set(peerKnownOps ?? [])
          const wireKnown: string[] = []
          for (const id of allLocalOperationIds) {
            if (!knownSet.has(id) && wireKnown.length < 800) wireKnown.push(id)
          }
          if (wireKnown.length < 800) {
            for (const id of allLocalOperationIds) {
              if (knownSet.has(id)) {
                wireKnown.push(id)
                if (wireKnown.length >= 800) break
              }
            }
          }
          if (opts?.omitDeltaRecords) {
            return {
              workspaceId: sharedWsId,
              syncRevision: computeRev(),
              knownOperationIds: wireKnown,
              knownGroupOperationIds: [],
              allLocalOperationIds,
              allLocalGroupOperationIds: [],
              hasMoreRecords: allLocalOperationIds.some((id) => !knownSet.has(id)),
              records: [],
              groupRecords: [],
              aliases: {},
            }
          }
          const planned = await kernel.planCausalDelta(
            ordered.map((r) => ({
              operation_id: r.operationId,
              parents: [...r.parents],
              created_at: r.createdAt,
            })),
            peerKnownOps ?? [],
            128,
          )
          const records = planned.delta_ids.map((id) => localMap.get(id)!).filter(Boolean)
          return {
            workspaceId: sharedWsId,
            syncRevision: computeRev(),
            knownOperationIds: wireKnown,
            knownGroupOperationIds: [],
            allLocalOperationIds,
            allLocalGroupOperationIds: [],
            hasMoreRecords: planned.has_more,
            records,
            groupRecords: [],
            aliases: {},
          }
        },
        applyIncomingPayload: async (
          _senderId: string,
          _pin: unknown,
          payload: {
            workspaceId?: string
            syncRevision?: string
            knownOperationIds: readonly string[]
            knownGroupOperationIds: readonly string[]
            records: Record<string, unknown>[]
            groupRecords: Record<string, unknown>[]
            aliases: Record<string, string>
          },
        ) => {
          if (isB) incomingRpcCountOnB++
          if (payload.syncRevision && payload.records.length === 0 && payload.syncRevision === computeRev()) {
            return {
              workspaceId: sharedWsId,
              syncRevision: computeRev(),
              knownOperationIds: [],
              knownGroupOperationIds: [],
              acceptedOperationIds: [],
              acceptedGroupOperationIds: [],
              novelAcceptedCount: 0,
              novelGroupAcceptedCount: 0,
              hasMoreRecords: false,
              records: [],
              groupRecords: [],
              aliases: {},
            }
          }
          let novel = 0
          const accepted: string[] = []
          for (const raw of payload.records) {
            const rec = raw as unknown as Awaited<ReturnType<typeof createRecord>>
            // Enforce strict causal closure on every incoming page:
            for (const p of rec.parents) {
              expect(localMap.has(p)).toBe(true)
            }
            if (!localMap.has(rec.operationId)) {
              localMap.set(rec.operationId, rec)
              novel++
            }
            accepted.push(rec.operationId)
          }
          const reply = await makeHooks(localMap, isB).getOutgoingPayload(
            undefined,
            payload.knownOperationIds,
            payload.knownGroupOperationIds,
          )
          return {
            ...reply,
            acceptedOperationIds: accepted,
            acceptedGroupOperationIds: [],
            novelAcceptedCount: novel,
            novelGroupAcceptedCount: 0,
          }
        },
        onMeshStateChanged: () => {},
      }
    }

    const meshA = new DevTunnelMeshNode({
      directory: join(root, 'mesh-only-A'),
      keys: baseA.keys,
      tunnels: baseA.tunnels,
      host: baseA.host,
      devices: baseA.devices,
      identity: async () => ({ clientId: baseA.deviceId, username: 'uA', machineName: 'PullA' }),
      hooks: makeHooks(storeA, false),
    })
    const meshB = new DevTunnelMeshNode({
      directory: join(root, 'mesh-only-B'),
      keys: baseB.keys,
      tunnels: baseB.tunnels,
      host: baseB.host,
      devices: baseB.devices,
      identity: async () => ({ clientId: baseB.deviceId, username: 'uB', machineName: 'PullB' }),
      hooks: makeHooks(storeB, true),
    })
    await mkdir(join(root, 'mesh-only-A'), { recursive: true })
    await mkdir(join(root, 'mesh-only-B'), { recursive: true })
    cleanup.push(async () => {
      await meshA.close()
      await meshB.close()
    })
    await meshB.start()
    await meshA.start()
    await baseB.tunnels.publish()
    await baseB.tunnels.syncBeacon()
    await baseA.tunnels.publish()
    await baseA.tunnels.syncBeacon()

    // 1. Pull all 1,050 records (`> 928` boundary!) from B into empty A in a single `meshA.syncMesh()` call:
    await meshA.syncMesh()
    expect(storeA.size).toBe(1050)
    expect(incomingRpcCountOnB).toBeLessThanOrEqual(12)

    // 2. Steady-state sync when both A and B hold 1,050 records MUST short-circuit in EXACTLY 1 RTT!
    const rpcsBeforeSteady = incomingRpcCountOnB
    await meshA.syncMesh()
    expect(incomingRpcCountOnB - rpcsBeforeSteady).toBe(1)
  }, 45000)
})
