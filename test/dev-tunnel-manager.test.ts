// @vitest-environment node
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnection } from 'node:net'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { ManagedDevTunnels } from '../src/main/devTunnel/manager'
import { DeviceSshKeys } from '../src/main/devTunnel/identity'
import { DevTunnelCli } from '../src/main/devTunnel/cli'
import { SdkTunnelCloud } from '../src/main/devTunnel/cloud'
import type { TunnelCloud } from '../src/main/devTunnel/cloud'
import { ConnectionStatus, TunnelRelayTunnelHost } from '@microsoft/dev-tunnels-connections'
import { TunnelManagementHttpClient } from '@microsoft/dev-tunnels-management'

describe('managed Dev Tunnel lifecycle', () => {
  it('recovers an enabled publication, restores grants after restart, and honors explicit stop', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-auto-recovery-'))
    const protector = { available: () => true, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString() }
    const cli = new DevTunnelCli(async (args) => args[0] === 'user' ? { status: 'Logged in', provider: 'microsoft', username: 'owner@example.test', tenantId: 'tenant', objectId: 'owner' } : { tunnel: { tunnelId: `taskcontinuum-${'e'.repeat(32)}.jpe1`, accessControl: [], hostConnections: 0 } })
    let online = false
    const cloud: TunnelCloud = { host: vi.fn(async () => { online = true; return { close: async () => { online = false }, connected: () => online } }), connect: vi.fn() }
    let manager = new ManagedDevTunnels(root, new DeviceSshKeys(root, protector), cli, cloud)
    const restore = vi.fn(async () => {})
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      await manager.startRecovery(restore)
      expect(cloud.host).not.toHaveBeenCalled()
      await manager.publish()
      online = false
      await vi.advanceTimersByTimeAsync(5000)
      await vi.waitFor(() => expect(cloud.host).toHaveBeenCalledTimes(2))
      await vi.waitFor(async () => expect((await manager.status()).state).toBe('hosting'))
      await manager.close()
      manager = new ManagedDevTunnels(root, new DeviceSshKeys(root, protector), cli, cloud)
      await manager.startRecovery(restore)
      await vi.waitFor(async () => expect((await manager.status()).state).toBe('hosting'))
      expect(restore).toHaveBeenCalledTimes(3)
      await manager.stop()
      await vi.advanceTimersByTimeAsync(120000)
      expect(cloud.host).toHaveBeenCalledTimes(3)
      expect(JSON.parse(await readFile(join(root, 'dev-tunnel-publication.json'), 'utf8')).enabled).toBe(false)
    } finally { await manager.close(); vi.useRealTimers(); await rm(root, { recursive: true, force: true }) }
  })

  it.runIf(process.env.TASKCONTINUUM_LIVE_DEV_TUNNEL === '1')('carries a synthetic Bridge through the actual private Dev Tunnel service and SSH', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-live-tunnel-'))
    const protector = { available: () => true, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString() }
    const cli = new DevTunnelCli()
    const ownerRoot = join(root, 'owner')
    const owner = new ManagedDevTunnels(ownerRoot, new DeviceSshKeys(ownerRoot, protector), cli)
    const client = new ManagedDevTunnels(join(root, 'client'), new DeviceSshKeys(join(root, 'client'), protector), cli)
    const http = createServer((_request, response) => response.end('TASKCONTINUUM_PRIVATE_SSH_OK'))
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('No synthetic listener')
    async function removePublication(): Promise<void> {
      let content: string
      try { content = await readFile(join(ownerRoot, 'dev-tunnel-publication.json'), 'utf8') } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      }
      const published = JSON.parse(content) as { tunnelId: string }
      await cli.remove(published.tunnelId, AbortSignal.timeout(20000))
    }
    try {
      await owner.publish()
      expect((await owner.status()).state).toBe('hosting')
      const grant = { id: randomUUID(), expiresAt: new Date(Date.now() + 60000).toISOString() }
      const route = owner.authorize(grant, (await client.keys.get('client')).publicKey, address.port)
      const connection = await client.connect(route, grant.id, address.port, new AbortController().signal)
      expect(await (await fetch(`http://127.0.0.1:${connection.port}`, { signal: AbortSignal.timeout(10000) })).text()).toBe('TASKCONTINUUM_PRIVATE_SSH_OK')
      connection.close()
      owner.revoke(grant.id)
    } finally {
      await client.close()
      await owner.close()
      try { await removePublication() } finally {
        http.closeAllConnections()
        await new Promise<void>((resolve) => http.close(() => resolve()))
        await rm(root, { recursive: true, force: true })
      }
    }
  }, 120000)

  it('publishes privately, pairs a client, carries real SSH and closes only the transport', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-managed-tunnel-'))
    const protector = { available: () => true, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString() }
    const run = vi.fn(async (args: string[]) => args[0] === 'user' ? { status: 'Logged in', provider: 'microsoft', username: 'owner@example.test', tenantId: 'tenant', objectId: 'owner' } : { tunnel: { tunnelId: `taskcontinuum-${'a'.repeat(32)}.jpe1`, accessControl: [], hostConnections: 0 } })
    const cli = new DevTunnelCli(run)
    let sshPort = 0
    let online = false
    const cloud: TunnelCloud = {
      host: vi.fn(async (_id, port) => { sshPort = port; online = true; return { close: async () => { online = false }, connected: () => online } }),
      connect: vi.fn(async () => { const stream = createConnection(sshPort, '127.0.0.1'); return { stream, close: async () => { stream.destroy() }, connected: () => !stream.destroyed } }),
    }
    const owner = new ManagedDevTunnels(join(root, 'owner'), new DeviceSshKeys(join(root, 'owner'), protector), cli, cloud)
    const client = new ManagedDevTunnels(join(root, 'client'), new DeviceSshKeys(join(root, 'client'), protector), cli, cloud)
    const http = createServer((_request, response) => response.end('Exact original'))
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    try {
      expect((await owner.status(true)).state).toBe('idle')
      expect(cloud.host).not.toHaveBeenCalled()
      await owner.publish()
      expect(await owner.status()).toMatchObject({ state: 'hosting', installed: true, account: 'owner@example.test' })
      await owner.cancel()
      expect((await owner.status()).state).toBe('hosting')
      await expect(owner.login()).rejects.toThrow('Stop this publication')
      const grant = { id: randomUUID(), expiresAt: new Date(Date.now() + 60000).toISOString() }
      const route = owner.authorize(grant, (await client.keys.get('client')).publicKey, address.port)
      const tunnel = await client.connect(route, grant.id, address.port, new AbortController().signal)
      expect(await (await fetch(`http://127.0.0.1:${tunnel.port}`)).text()).toBe('Exact original')
      tunnel.close()
      online = false
      await owner.publish()
      const recovered = await client.connect(route, grant.id, address.port, new AbortController().signal)
      expect(await (await fetch(`http://127.0.0.1:${recovered.port}`)).text()).toBe('Exact original')
      recovered.close()
      expect(await (await fetch(`http://127.0.0.1:${address.port}`)).text()).toBe('Exact original')
      owner.revoke(grant.id)
      await expect(client.connect(route, grant.id, address.port, new AbortController().signal)).rejects.toThrow('SSH')
      await owner.stop()
      expect((await owner.status()).state).toBe('idle')
      const before = await readFile(join(root, 'owner', 'dev-tunnel-publication.json'), 'utf8')
      await owner.publish()
      expect(JSON.parse(await readFile(join(root, 'owner', 'dev-tunnel-publication.json'), 'utf8'))).toEqual({ ...JSON.parse(before), enabled: true })
      expect(run.mock.calls.filter(([args]) => args[0] === 'create')).toHaveLength(1)
      expect(JSON.stringify(await owner.status())).not.toMatch(/PRIVATE KEY|encryptedPrivateKey|token/)
      const previousKey = (await owner.keys.get('host')).publicKey
      await owner.reset()
      expect(await owner.status()).toEqual({ state: 'idle', installed: true, account: 'owner@example.test' })
      await expect(readFile(join(root, 'owner', 'dev-tunnel-publication.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await owner.publish()
      const createdNames = run.mock.calls.filter(([args]) => args[0] === 'create').map(([args]) => args[1])
      expect(createdNames).toHaveLength(2)
      expect(createdNames[0]).not.toBe(createdNames[1])
      expect((await owner.keys.get('host')).publicKey).toBe(previousKey)
    } finally { await client.close(); await owner.close(); http.closeAllConnections(); await new Promise<void>((resolve) => http.close(() => resolve())); await rm(root, { recursive: true, force: true }) }
  })
  it('refreshes a completed external sign-in without hiding unrelated publication failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-login-recovery-'))
    const protector = { available: () => true, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString() }
    let signedIn = false
    const cli = new DevTunnelCli(async (args) => {
      if (args[0] === 'user' && args[1] === 'login') throw new Error('Sign-in did not complete')
      if (args[0] === 'user') return signedIn ? { status: 'Logged in', provider: 'microsoft', username: 'owner@example.test', tenantId: 'tenant', objectId: 'owner' } : { status: 'Not logged in' }
      return { tunnel: { tunnelId: `taskcontinuum-${'d'.repeat(32)}.jpe1`, accessControl: [], hostConnections: 0 } }
    })
    const cloud: TunnelCloud = { host: vi.fn(async () => { throw new Error('Publication denied') }), connect: vi.fn() }
    const manager = new ManagedDevTunnels(root, new DeviceSshKeys(root, protector), cli, cloud)
    try {
      await expect(manager.login()).rejects.toThrow('Sign-in did not complete')
      expect(await manager.status(true)).toMatchObject({ state: 'offline', error: 'Sign-in did not complete' })
      signedIn = true
      const recovered = await manager.status(true)
      expect(recovered).toMatchObject({ installed: true, account: 'owner@example.test', state: 'idle' })
      expect(recovered.error).toBeUndefined()
      expect(cloud.host).not.toHaveBeenCalled()
      await expect(manager.publish()).rejects.toThrow('Publication denied')
      expect(await manager.status(true)).toMatchObject({ account: 'owner@example.test', state: 'offline', error: 'Publication denied' })
    } finally { await manager.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('cancels pending browser sign-in and publication without leaving an SSH listener', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-cancel-tunnel-'))
    const protector = { available: () => true, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString() }
    const login = { status: 'Logged in', provider: 'microsoft', username: 'owner@example.test', tenantId: 'tenant', objectId: 'owner' }
    const cli = new DevTunnelCli(async (args, signal) => {
      if (args[0] === 'user' && args[1] === 'login') return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Sign-in canceled')), { once: true }))
      return args[0] === 'user' ? login : { tunnel: { tunnelId: `taskcontinuum-${'c'.repeat(32)}.jpe1`, accessControl: [], hostConnections: 0 } }
    })
    let sshPort = 0
    const cloud: TunnelCloud = {
      host: vi.fn(async (_id, port, signal) => {
        sshPort = port
        return new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Publication canceled')), { once: true }))
      }),
      connect: vi.fn(),
    }
    const manager = new ManagedDevTunnels(root, new DeviceSshKeys(root, protector), cli, cloud)
    try {
      const signingIn = expect(manager.login()).rejects.toThrow('Sign-in canceled')
      await manager.cancel()
      await signingIn
      expect((await manager.status()).state).toBe('idle')
      const publishing = expect(manager.publish()).rejects.toThrow('Publication canceled')
      await vi.waitFor(() => expect(cloud.host).toHaveBeenCalledOnce())
      await manager.cancel()
      await publishing
      expect((await manager.status()).state).toBe('idle')
      expect(await new Promise<boolean>((resolve) => {
        const socket = createConnection(sshPort, '127.0.0.1')
        socket.once('connect', () => { socket.destroy(); resolve(true) })
        socket.once('error', () => resolve(false))
      })).toBe(false)
      expect(cloud.connect).not.toHaveBeenCalled()
    } finally { await manager.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('transitions installed from false to true on refresh even when signed in with a non-Microsoft provider, and clears stale errors after sign-out/sign-in', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-install-refresh-'))
    const protector = { available: () => true, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString() }
    let mode: 'wrong-provider' | 'signed-out' = 'wrong-provider'
    const cli = new DevTunnelCli(async () => mode === 'wrong-provider'
      ? { status: 'Logged in', provider: 'github', username: 'octocat' }
      : { status: 'Signed out' })
    const manager = new ManagedDevTunnels(root, new DeviceSshKeys(root, protector), cli, { host: vi.fn(), connect: vi.fn() })
    try {
      // Initially cached state starts with installed: false before probing
      expect((await manager.status(false)).installed).toBe(false)
      // Refresh probes CLI -> sees wrong provider error, STILL marks installed: true!
      const afterInstall = await manager.status(true)
      expect(afterInstall.installed).toBe(true)
      expect(afterInstall.error).toContain('Microsoft account')
      // User logs out of GitHub -> Refresh clears stale error while keeping installed: true!
      mode = 'signed-out'
      const afterLogout = await manager.status(true)
      expect(afterLogout).toMatchObject({ installed: true, state: 'idle' })
      expect(afterLogout.error).toBeUndefined()
    } finally {
      await manager.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rotates a persisted sshPort on EADDRINUSE or EACCES and preserves previousSshPorts across transient cloud failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-sshport-recovery-'))
    const protector = { available: () => true, encrypt: (value: string) => Buffer.from(value), decrypt: (value: Buffer) => value.toString() }
    const tunnelId = `taskcontinuum-${'f'.repeat(32)}.jpe1`
    const cli = new DevTunnelCli(async (args) => args[0] === 'user'
      ? { status: 'Logged in', provider: 'microsoft', username: 'owner@example.test', tenantId: 'tenant', objectId: 'owner' }
      : { tunnel: { tunnelId, accessControl: [], hostConnections: 0 } })
    let online = false
    let failNextCloud = false
    const cloud: TunnelCloud = {
      host: vi.fn(async () => {
        if (failNextCloud) {
          failNextCloud = false
          throw new Error('Transient relay failure')
        }
        online = true
        return { close: async () => { online = false }, connected: () => online }
      }),
      connect: vi.fn(),
    }
    const keys = new DeviceSshKeys(root, protector)
    let manager = new ManagedDevTunnels(root, keys, cli, cloud)
    const blocker = createServer()
    try {
      await manager.publish()
      const firstPort = manager.publicEndpoint()!.sshPort
      await manager.close()

      // Occupy the previously persisted sshPort (EADDRINUSE) and inject one transient cloud failure
      await new Promise<void>((resolve) => blocker.listen(firstPort, '127.0.0.1', resolve))
      failNextCloud = true
      manager = new ManagedDevTunnels(root, keys, cli, cloud)
      let publishedEndpointDuringCallback: ReturnType<ManagedDevTunnels['publicEndpoint']>
      let releaseRestoreGrants!: () => void
      const restoreGrantsGate = new Promise<void>((resolve) => { releaseRestoreGrants = resolve })
      let holdRestoreGrants = false
      const onPublished = vi.fn(() => { publishedEndpointDuringCallback = manager.publicEndpoint() })
      await manager.startRecovery(async () => {
        if (holdRestoreGrants) await restoreGrantsGate
      }, onPublished)
      // Wait for initial startRecovery background attempt to fail
      await vi.waitFor(async () => expect((await manager.status()).state).toBe('offline'))
      expect(onPublished).not.toHaveBeenCalled()

      const midFailurePub = JSON.parse(await readFile(join(root, 'dev-tunnel-publication.json'), 'utf8'))
      expect(midFailurePub.sshPort).not.toBe(firstPort)
      expect(midFailurePub.previousSshPorts).toEqual([firstPort])

      // Hold inside restoreGrants() (after cloudHost.connected() === true, before state === 'hosting')
      // and verify a concurrent publish() waits until publicEndpoint() is actually live
      holdRestoreGrants = true
      const firstPublish = manager.publish()
      await vi.waitFor(() => expect(online).toBe(true))
      expect(manager.publicEndpoint()).toBeUndefined()
      let secondResolved = false
      const secondPublish = manager.publish().then(() => {
        secondResolved = true
        expect(manager.publicEndpoint()).toBeDefined()
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(secondResolved).toBe(false)
      releaseRestoreGrants()
      await Promise.all([firstPublish, secondPublish])
      const secondPort = manager.publicEndpoint()!.sshPort
      expect(secondPort).not.toBe(firstPort)
      expect(onPublished).toHaveBeenCalledOnce()
      expect(publishedEndpointDuringCallback).toMatchObject({ tunnelId, sshPort: secondPort })
      expect(cloud.host).toHaveBeenLastCalledWith(tunnelId, secondPort, expect.any(AbortSignal), { replacePorts: [firstPort] })
      const settledPub = JSON.parse(await readFile(join(root, 'dev-tunnel-publication.json'), 'utf8'))
      expect(settledPub).toEqual({ tunnelId, sshPort: secondPort, accountId: 'tenant:owner', enabled: true })
    } finally {
      await manager.close()
      await new Promise<void>((resolve) => { if (blocker.listening) blocker.close(() => resolve()); else resolve() })
      await rm(root, { recursive: true, force: true })
    }
  })

  it('SdkTunnelCloud.host deletes only replaced app-owned ports and still rejects foreign ports', async () => {
    const tunnelId = `taskcontinuum-${'9'.repeat(32)}.jpe1`
    const cli = {
      token: vi.fn(async () => 'token'),
      inspect: vi.fn(),
    } as unknown as DevTunnelCli
    const portsState = [{ portNumber: 50089 }]
    const getTunnel = vi.spyOn(TunnelManagementHttpClient.prototype, 'getTunnel').mockImplementation(async () => ({
      tunnelId: `taskcontinuum-${'9'.repeat(32)}`,
      clusterId: 'jpe1',
      accessControl: { entries: [] },
      ports: portsState.map((item) => ({ ...item, accessControl: { entries: [] } })),
      endpoints: [],
    }))
    const deletePort = vi.spyOn(TunnelManagementHttpClient.prototype, 'deleteTunnelPort').mockImplementation(async (_tunnel, portNumber) => {
      const idx = portsState.findIndex((item) => item.portNumber === portNumber)
      if (idx >= 0) portsState.splice(idx, 1)
      return true
    })
    const upsertPort = vi.spyOn(TunnelManagementHttpClient.prototype, 'createOrUpdateTunnelPort').mockImplementation(async (_tunnel, tunnelPort) => {
      if (!portsState.some((item) => item.portNumber === tunnelPort.portNumber)) portsState.push({ portNumber: tunnelPort.portNumber! })
      return tunnelPort
    })
    const connectHost = vi.spyOn(TunnelRelayTunnelHost.prototype, 'connect').mockResolvedValue(undefined)
    const statusSpy = vi.spyOn(TunnelRelayTunnelHost.prototype, 'connectionStatus', 'get').mockReturnValue(ConnectionStatus.Connected)
    const disposeHost = vi.spyOn(TunnelRelayTunnelHost.prototype, 'dispose').mockResolvedValue(undefined)
    try {
      const sdk = new SdkTunnelCloud(cli)
      // Without replacePorts, a leftover port is rejected as unexpected
      await expect(sdk.host(tunnelId, 58200, new AbortController().signal)).rejects.toThrow('This app-owned tunnel contains other ports.')
      expect(deletePort).not.toHaveBeenCalled()

      // With replacePorts: [50089], old port is deleted and 58200 is registered
      const conn = await sdk.host(tunnelId, 58200, new AbortController().signal, { replacePorts: [50089] })
      expect(deletePort).toHaveBeenCalledOnce()
      expect(deletePort.mock.calls[0]?.[1]).toBe(50089)
      expect(upsertPort).toHaveBeenCalledOnce()
      expect(portsState).toEqual([{ portNumber: 58200 }])
      await conn.close()

      // Foreign port not in replacePorts is still rejected
      portsState.push({ portNumber: 9999 })
      await expect(sdk.host(tunnelId, 58200, new AbortController().signal, { replacePorts: [50089] })).rejects.toThrow('This app-owned tunnel contains other ports.')
    } finally {
      getTunnel.mockRestore()
      deletePort.mockRestore()
      upsertPort.mockRestore()
      connectHost.mockRestore()
      statusSpy.mockRestore()
      disposeHost.mockRestore()
    }
  })
})