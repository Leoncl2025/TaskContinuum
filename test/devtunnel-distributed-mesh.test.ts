// @vitest-environment node
import { createConnection } from 'node:net'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootstrapManagedDevTunnelExecutable } from '../src/main/devTunnel/bootstrap'
import { DevTunnelCli } from '../src/main/devTunnel/cli'
import type { TunnelCloud } from '../src/main/devTunnel/cloud'
import { DeviceSshKeys } from '../src/main/devTunnel/identity'
import { ManagedDevTunnels } from '../src/main/devTunnel/manager'
import { WorkspaceSyncService } from '../src/main/remoteConfig/service'
import { VSCodeDeviceHost } from '../src/main/vscodeDeviceHost'
import { VSCodeDeviceClient } from '../src/main/vscodeDeviceClient'
import { AgentHostRegistry } from '../src/main/agentHostRegistry'
import { AgentHostManager } from '../src/main/agentHostManager'
import { updateRepositoryAgentHostLink, readRepositorySessionLinks } from '../src/main/repositorySessionLinks'
import { startAgentHostFixture } from './agent-host-fixture'

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn().catch(() => undefined)
  }
})

function streamResponse(status: number, body: Buffer, headers: Record<string, string> = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(body))
      controller.close()
    },
  })
  return new Response(status >= 300 && status < 400 ? null : stream, {
    status,
    headers,
  })
}

describe('silent in-app Dev Tunnel CLI bootstrap (Option A)', () => {
  it('follows official aka.ms redirect, deduplicates concurrent downloads, verifies Microsoft signature, and atomically installs into userData/bin', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-dt-bootstrap-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const binDir = join(dir, 'bin')

    // Valid PE header ('MZ' + payload)
    const fakeExe = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00]), Buffer.alloc(64 * 1024, 0xab)])
    let fetchCalls = 0
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      fetchCalls++
      const url = String(input)
      if (url === 'https://aka.ms/TunnelsCliDownload/win-x64') {
        return streamResponse(301, Buffer.alloc(0), {
          location: 'https://tunnelsassetsprod.blob.core.windows.net/cli/devtunnel.exe',
        })
      }
      if (url === 'https://tunnelsassetsprod.blob.core.windows.net/cli/devtunnel.exe') {
        await new Promise((r) => setTimeout(r, 25))
        return streamResponse(200, fakeExe, { 'content-length': String(fakeExe.length) })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }) as unknown as typeof fetch

    const verifiedPaths: string[] = []
    const verifySignature = vi.fn(async (candidatePath: string) => {
      verifiedPaths.push(candidatePath)
      // Candidate on Windows must preserve .exe extension so WinVerifyTrust PE SIP recognizes it!
      expect(candidatePath.endsWith('.exe')).toBe(true)
    })

    const sig = AbortSignal.timeout(10000)
    const [pathA, pathB] = await Promise.all([
      bootstrapManagedDevTunnelExecutable(binDir, sig, {
        platform: 'win32',
        arch: 'x64',
        fetchImpl: mockFetch,
        minBytes: 1024,
        verifySignature,
      }),
      bootstrapManagedDevTunnelExecutable(binDir, sig, {
        platform: 'win32',
        arch: 'x64',
        fetchImpl: mockFetch,
        minBytes: 1024,
        verifySignature,
      }),
    ])

    expect(pathA).toBe(join(binDir, 'devtunnel.exe'))
    expect(pathB).toBe(pathA)
    // Singleflight: redirect + binary download = 2 HTTP requests total, 1 signature check!
    expect(fetchCalls).toBe(2)
    expect(verifySignature).toHaveBeenCalledOnce()
    expect(await readFile(pathA)).toEqual(fakeExe)
    // Staging files are completely cleaned up:
    expect(await readdir(binDir)).toEqual(['devtunnel.exe'])

    // Subsequent call hits local managed binary in 0 network requests:
    const pathC = await bootstrapManagedDevTunnelExecutable(binDir, sig, {
      platform: 'win32',
      arch: 'x64',
      fetchImpl: mockFetch,
      minBytes: 1024,
      verifySignature,
    })
    expect(pathC).toBe(pathA)
    expect(fetchCalls).toBe(2)
  })

  it('rejects untrusted redirect hosts (e.g. Bing fallback), non-PE payloads, and invalid Authenticode signatures while cleaning staging files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-dt-bootstrap-reject-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const binDir = join(dir, 'bin')
    const sig = AbortSignal.timeout(10000)

    // 1. Untrusted redirect host (aka.ms -> www.bing.com):
    const bingRedirectFetch = vi.fn(async () =>
      streamResponse(302, Buffer.alloc(0), { location: 'https://www.bing.com/?ref=aka' }),
    ) as unknown as typeof fetch

    await expect(
      bootstrapManagedDevTunnelExecutable(binDir, sig, {
        platform: 'win32',
        fetchImpl: bingRedirectFetch,
        minBytes: 16,
        verifySignature: async () => {},
      }),
    ).rejects.toThrow('untrusted host')

    // 2. HTML payload instead of MZ executable:
    const htmlFetch = vi.fn(async () =>
      streamResponse(200, Buffer.from('<html>not an exe</html>'.repeat(200))),
    ) as unknown as typeof fetch

    await expect(
      bootstrapManagedDevTunnelExecutable(binDir, sig, {
        platform: 'win32',
        fetchImpl: htmlFetch,
        minBytes: 16,
        verifySignature: async () => {},
      }),
    ).rejects.toThrow('not a valid Windows executable')

    // 3. Valid MZ header but fails Microsoft Corporation Authenticode check:
    const badSigExe = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00]), Buffer.alloc(4096, 0x11)])
    const badSigFetch = vi.fn(async () => streamResponse(200, badSigExe)) as unknown as typeof fetch

    await expect(
      bootstrapManagedDevTunnelExecutable(binDir, sig, {
        platform: 'win32',
        fetchImpl: badSigFetch,
        minBytes: 16,
        verifySignature: async () => {
          throw new Error('The downloaded Dev Tunnel CLI did not pass Microsoft Corporation signature verification.')
        },
      }),
    ).rejects.toThrow('Microsoft Corporation signature verification')

    // Zero leftover staging or devtunnel.exe files!
    expect(await readdir(binDir)).toEqual([])
  })
})

describe('distributed Gitless Dev Tunnel interconnect and mutual SSH auth', () => {
  it('auto-discovers same-account peers, completes mutual Ed25519 SSH auth, stores session configs locally without Git, streams remote Agent Host chats across independent folders, and enforces revocation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tc-gitless-mesh-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))

    const protector = {
      available: () => true,
      encrypt: (v: string) => Buffer.from(v, 'utf8'),
      decrypt: (b: Buffer) => b.toString('utf8'),
    }

    // Simulated Microsoft Dev Tunnel control plane + data plane for one Microsoft Entra account (ZERO Git!)
    const cloudRegistry = new Map<string, {
      tunnelId: string
      accountId: string
      accessControl: unknown[]
      description?: string
      labels: Set<string>
      hostPort?: number
      online: boolean
    }>()

    function createSimulatedPeerStack(name: string, accountId = 'tenant-msft:user-lianc') {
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
            close: async () => { entry.online = false },
            connected: () => entry.online,
          }
        },
        connect: async (id, port) => {
          const entry = cloudRegistry.get(id)
          if (!entry || entry.accountId !== accountId || !entry.online || entry.hostPort !== port) {
            throw new Error('Tunnel offline or port mismatch')
          }
          const stream = createConnection({ host: '127.0.0.1', port: entry.hostPort })
          return {
            stream,
            close: async () => { stream.destroy() },
            connected: () => !stream.destroyed,
          }
        },
      }

      return { cli, cloud }
    }

    async function createPlainLocalWorkspace(folder: string, workspaceName: string, sharedWorkspaceId?: string) {
      await mkdir(join(folder, '.taskcontinuum'), { recursive: true })
      await mkdir(join(folder, 'tasks', 'T-0001-first'), { recursive: true })
      await writeFile(
        join(folder, '.taskcontinuum', 'config.json'),
        JSON.stringify({ schemaVersion: '1.0', workspace: workspaceName, paths: { tasks: 'tasks' } }, null, 2),
      )
      if (sharedWorkspaceId) {
        await writeFile(
          join(folder, '.taskcontinuum', 'workspace.json'),
          JSON.stringify({
            schemaVersion: 1,
            kind: 'taskcontinuum-workspace',
            workspaceId: sharedWorkspaceId,
            remoteConfigFormat: 'immutable-operations-v1',
          }, null, 2),
        )
      }
      await writeFile(
        join(folder, 'tasks', 'T-0001-first', 'task.json'),
        JSON.stringify({
          schemaVersion: '1.0',
          id: 'T-0001',
          title: `Task in ${workspaceName}`,
          type: 'feature',
          status: 'in_progress',
          priority: 'P1',
          relations: { level: 'task', parent: null },
        }, null, 2),
      )
    }

    // Start a real native Agent Host on Machine B (DevBox):
    const nativeHostB = await startAgentHostFixture()
    cleanup.push(() => nativeHostB.close())
    nativeHostB.historyText(1, 'Hello from DevBox B without Git!')

    const discoveryDirB = join(root, 'discovery-B')
    await mkdir(discoveryDirB, { recursive: true })
    await writeFile(join(discoveryDirB, 'host-b.json'), JSON.stringify(nativeHostB.endpoint))

    const discoveryDirA = join(root, 'discovery-A-empty')
    await mkdir(discoveryDirA, { recursive: true })

    async function bootMachine(label: 'Laptop-A' | 'DevBox-B', discoveryDir: string) {
      const userData = join(root, `userdata-${label}`)
      await mkdir(userData, { recursive: true })
      const identity = { clientId: randomUUID(), username: 'lianc', machineName: label }
      const keys = new DeviceSshKeys(userData, protector)
      const stack = createSimulatedPeerStack(label)
      const tunnels = new ManagedDevTunnels(userData, keys, stack.cli, stack.cloud)
      const host = new VSCodeDeviceHost(userData, protector)
      const registry = new AgentHostRegistry(userData, [discoveryDir], async () => ({
        clientId: identity.clientId,
        machineName: identity.machineName,
      }))
      const syncHolder: { current?: WorkspaceSyncService } = {}
      const devices = new VSCodeDeviceClient(
        userData,
        protector,
        (inv, signal) => tunnels.connect(inv.devTunnel, inv.id, inv.port, signal),
        async (inv) => {
          const clientKey = await keys.get('client')
          if (inv.participant.clientId !== identity.clientId || inv.devTunnel.clientPublicKey !== clientKey.publicKey) {
            throw new Error('Recipient mismatch')
          }
        },
        (wsRoot, owner, signal) => syncHolder.current!.whenOwnerConnected(wsRoot, owner, signal),
      )
      const agentHosts = new AgentHostManager(userData, registry, devices, async () => ({
        clientId: identity.clientId,
        machineName: identity.machineName,
      }))
      host.setAgentHostAccess(
        registry,
        async (wsRoot) => {
          await syncHolder.current!.requireReadyRoot(wsRoot)
          const lease = await agentHosts.access.acquire(wsRoot)
          return lease.targets.filter((t) => t.owner.clientId === lease.owner.clientId)
        },
        undefined,
        async (wsRoot) => {
          const access = await agentHosts.access.acquire(wsRoot)
          return { ...access, current: () => syncHolder.current!.sessionAccessReady(wsRoot) && access.current() }
        },
      )
      const syncService = new WorkspaceSyncService({
        directory: userData,
        keys,
        tunnels,
        host,
        devices,
        identity: async () => identity,
        onChange: () => {},
      })
      syncHolder.current = syncService
      cleanup.push(async () => {
        await agentHosts.close()
        await syncService.close()
        await devices.close()
        await host.close()
        await tunnels.close()
        await registry.close()
      })
      await syncService.restore()
      return { userData, identity, keys, tunnels, host, registry, devices, agentHosts, syncService }
    }

    // Boot DevBox-B and Laptop-A with COMPLETELY INDEPENDENT plain non-Git local folders!
    const machineB = await bootMachine('DevBox-B', discoveryDirB)
    const machineA = await bootMachine('Laptop-A', discoveryDirA)

    const folderB = join(root, 'plain-folder-on-B')
    const folderA = join(root, 'plain-folder-on-A')
    await createPlainLocalWorkspace(folderB, 'DevBox Local Tasks')
    await createPlainLocalWorkspace(folderA, 'Laptop Local Tasks')

    await machineB.syncService.openSafely(folderB)
    await machineB.tunnels.publish()
    await machineB.syncService.syncNow(folderB)

    await machineA.syncService.openSafely(folderA)
    await machineA.syncService.syncNow(folderA)

    // 1. Both TCs automatically discovered and linked over Dev Tunnel + Mutual Ed25519 SSH without any Git repo!
    const statusA = await machineA.syncService.status(folderA)
    expect(statusA.error).toBeUndefined()
    expect(statusA.peers).toContainEqual(
      expect.objectContaining({
        deviceId: machineB.identity.clientId,
        machineName: 'DevBox-B',
        state: 'linked',
      }),
    )

    // 2. Laptop-A directly discovers DevBox-B's native Agent Host sessions without pre-linking on DevBox-B!
    const discoveredSessions = await machineA.agentHosts.list(folderA)
    const remoteSession = discoveredSessions.sessions.find((s) => s.owner.clientId === machineB.identity.clientId)
    expect(remoteSession).toBeDefined()
    expect(remoteSession?.sessionId).toBe(nativeHostB.sessionId)
    expect(remoteSession?.chatId).toBe(nativeHostB.chatId)

    // 3. Laptop-A binds that remote session in Laptop-A's own distributed store (0 pending, 0 Git calls!) and streams the chat!
    const beforeLinksA = await readRepositorySessionLinks(folderA)
    const targetOnB = {
      sessionId: remoteSession!.sessionId,
      chatId: remoteSession!.chatId,
      owner: remoteSession!.owner,
    }
    await updateRepositoryAgentHostLink(folderA, 'T-0001', targetOnB, beforeLinksA.revision)
    await machineA.syncService.syncNow(folderA)

    const afterStatusA = await machineA.syncService.status(folderA)
    expect(afterStatusA.pending).toBe(0)

    const remoteConn = await machineA.agentHosts.connection(folderA, targetOnB)
    await remoteConn.open()
    expect(remoteConn.state).toBe('connected')
    expect(remoteConn.view.chat?.turns[0]?.responseParts).toContainEqual({
      kind: 'markdown',
      id: 'answer-0',
      content: 'Hello from DevBox B without Git!',
    })

    // 4. Machine alias set on Laptop-A syncs peer-to-peer to DevBox-B over Dev Tunnel mesh!
    await machineA.syncService.setMachineAlias(folderA, machineB.identity.clientId, '主力远程工作站', (await machineA.syncService.status(folderA)).revision)
    await machineA.syncService.syncNow(folderA)
    const statusB = await machineB.syncService.status(folderB)
    expect(statusB.machineAliases?.[machineB.identity.clientId]).toBe('主力远程工作站')

    // 5. Revoking Laptop-A on DevBox-B immediately severs access and blocks automatic re-admission!
    await machineB.syncService.syncNow(folderB)
    await machineB.syncService.revokeDevice(folderB, machineA.identity.clientId)
    await expect.poll(() => remoteConn.state, { timeout: 5000 }).toBe('offline')
    await expect(
      remoteConn.open(),
    ).rejects.toThrow()
  }, 30_000)
})
