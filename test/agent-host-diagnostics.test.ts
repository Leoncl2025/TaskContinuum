// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AhpClient } from '@microsoft/agent-host-protocol/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentHostConnection } from '../src/main/agentHostConnection'
import { AgentHostRegistry } from '../src/main/agentHostRegistry'
import { AGENT_HOST_TRACE_HEADER } from '../src/main/agentHostDiagnostics'
import { attachAgentHostGateway } from '../src/main/agentHostGateway'
import { connectAgentHostWebSocket, connectLocalAgentHost } from '../src/main/agentHostTransport'
import { FileTransferSource } from '../src/main/fileTransferSource'
import { ManagedDevTunnels } from '../src/main/devTunnel/manager'
import { DeviceSshKeys } from '../src/main/devTunnel/identity'
import { startAgentHostFixture } from './agent-host-fixture'
import { AGENT_HOST_LIMITS, AgentHostSizeLimitError } from '../src/main/agentHostLimits'
import {
  agentHostDiagnosticChannel, agentHostDiagnosticMethod, flushAgentHostDiagnostics,
  logAgentHostDiagnostic, startAgentHostDiagnostics, stopAgentHostDiagnostics, captureAgentHostDiagnostics,
  measureAgentHostDiagnostic, withAgentHostDiagnosticTrace,
} from '../src/main/agentHostDiagnostics'

afterEach(async () => { await stopAgentHostDiagnostics() })

describe('Agent Host diagnostic logs', () => {
  it.each(['message', 'cache', 'send-buffer'] as const)('exports %s size-limit metadata through nested transport errors without exposing history or paths', async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), 'continuum-ahp-size-log-'))
    try {
      await startAgentHostDiagnostics(directory)
      const limitBytes = kind === 'cache' ? AGENT_HOST_LIMITS.cacheBytes
        : kind === 'send-buffer' ? AGENT_HOST_LIMITS.responseBufferGlobalBytes : AGENT_HOST_LIMITS.messageBytes
      const cause = new AgentHostSizeLimitError(kind, limitBytes, limitBytes + 1)
      logAgentHostDiagnostic('connection.open', {
        status: 'error', step: 'chat',
        error: new Error('Private snapshot C:\\secret-history with bearer-token', { cause }),
      })
      logAgentHostDiagnostic('connection.cache', { status: 'ok', step: 'cache', bytes: AGENT_HOST_LIMITS.cacheBytes })
      const capture = await captureAgentHostDiagnostics(directory, {}, new AbortController().signal)
      const text = capture.jsonl.toString('utf8')
      for (const secret of ['secret-history', 'bearer-token', 'Private snapshot']) expect(text).not.toContain(secret)
      const records = text.trim().split('\n').map((line) => JSON.parse(line))
      expect(records).toContainEqual(expect.objectContaining({
        event: 'connection.open', errorKind: 'size-limit', limitKind: kind,
        limitBytes, bytes: limitBytes + 1,
      }))
      expect(records).toContainEqual(expect.objectContaining({ event: 'connection.cache', status: 'ok', bytes: AGENT_HOST_LIMITS.cacheBytes }))
    } finally { await stopAgentHostDiagnostics(); await rm(directory, { recursive: true, force: true }) }
  })

  it('keeps parallel latency spans correlated and exports only hashed scopes and safe phase metadata', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'continuum-ahp-auth-phase-'))
    const parents = [randomUUID(), randomUUID()]
    try {
      await startAgentHostDiagnostics(directory)
      await Promise.all(parents.map((parent) => withAgentHostDiagnosticTrace(parent, () =>
        measureAgentHostDiagnostic('authorization.acquire', { step: 'load', scope: 'C:\\private-workspace' }, async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 5))
          return measureAgentHostDiagnostic('authorization.store', { step: 'inputs', scope: 'C:\\private-workspace' }, async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 5))
            return 1
          })
        }))))
      await expect(measureAgentHostDiagnostic('configuration.transaction', { step: 'lock', scope: 'C:\\private-workspace' }, async () => {
        const error = new Error('private-token-and-file')
        error.name = 'RemoteConfigError'
        throw Object.assign(error, { code: 'store-busy' })
      })).rejects.toThrow('private-token')
      const capture = await captureAgentHostDiagnostics(directory, {}, new AbortController().signal)
      expect(capture.truncated).toBe(false)
      const text = capture.jsonl.toString('utf8')
      for (const secret of ['C:\\private-workspace', 'private-token-and-file']) expect(text).not.toContain(secret)
      const events = text.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
      for (const parentTraceId of parents) {
        const span = events.find((event) => event.event === 'authorization.acquire' && event.parentTraceId === parentTraceId && event.status === 'ok')
        expect(span).toMatchObject({ elapsedMs: expect.any(Number), scopeHash: expect.stringMatching(/^[a-f0-9]{16}$/) })
        expect(events).toContainEqual(expect.objectContaining({ event: 'authorization.store', status: 'ok', parentTraceId: span!.traceId }))
      }
      expect(events).toContainEqual(expect.objectContaining({ event: 'configuration.transaction', step: 'lock', status: 'error', errorKind: 'store-busy' }))
    } finally { await stopAgentHostDiagnostics(); await rm(directory, { recursive: true, force: true }) }
  })

  it('exports separate send-phase timings without messages, model IDs or raw errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'continuum-ahp-send-phase-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Private-owner' } }
    const connection = new AgentHostConnection(target, directory, (signal) => connectLocalAgentHost(host.endpoint, signal))
    const id = randomUUID()
    try {
      await startAgentHostDiagnostics(directory)
      await connection.models()
      await connection.send(id, 'secret message contents', undefined, async () => {}, undefined, { id: 'gpt-6' })
      const capture = await captureAgentHostDiagnostics(directory, {}, new AbortController().signal)
      const text = capture.jsonl.toString('utf8')
      expect(capture.truncated).toBe(false)
      for (const secret of ['secret message contents', 'gpt-6', id, host.chatId, host.sessionId]) expect(text).not.toContain(secret)
      const events = text.trim().split('\n').map((line) => JSON.parse(line) as { event: string; step: string; elapsedMs: number; status: string })
      const phases = events.filter((event) => event.event === 'connection.send.phase')
      expect(phases.map((event) => event.step)).toEqual(['load', 'authorization', 'models', 'snapshot', 'snapshot-apply', 'reconcile', 'validation', 'ledger', 'authorization', 'validation', 'dispatch', 'confirmation'])
      for (const event of phases) {
        expect(event.status).toBe('ok')
        expect(event.elapsedMs).toBeGreaterThanOrEqual(0)
      }
      host.action({ type: 'chat/turnComplete', turnId: id, duration: 1 })
      await expect.poll(() => connection.view.chat?.activeTurn).toBeUndefined()
      await expect(connection.send(randomUUID(), 'other secret', undefined, async () => { throw new Error('secret permission detail') })).rejects.toThrow()
      const failure = await captureAgentHostDiagnostics(directory, {}, new AbortController().signal)
      expect(failure.jsonl.toString()).not.toContain('secret permission detail')
      expect(failure.jsonl.toString()).toContain('"errorKind":"other"')
    } finally { await connection.close(); await host.close(); await stopAgentHostDiagnostics(); await rm(directory, { recursive: true, force: true }) }
  })

  it('records only allowlisted metadata and sanitizes error text and untrusted identifiers', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'continuum-ahp-diagnostics-'))
    const target = { sessionId: `copilotcli:/${randomUUID()}`, chatId: 'ahp-chat://private-chat', owner: { clientId: randomUUID(), machineName: 'private-machine' } }
    const traceId = randomUUID()
    try {
      await startAgentHostDiagnostics(directory)
      const failure = new Error('secret token, filesystem path, and prompt contents')
      failure.name = 'RpcTimeoutError'
      logAgentHostDiagnostic('gateway.request', {
        target, ownerId: target.owner.clientId, traceId, status: 'error', step: 'native',
        method: agentHostDiagnosticMethod('not-an-allowed-method'), channel: agentHostDiagnosticChannel(target.chatId, target),
        elapsedMs: 15000.3, queueMs: 12, error: failure,
        ...{ message: 'private message', authorization: 'Bearer private token', params: { text: 'private prompt' } },
      })
      logAgentHostDiagnostic('gateway.request', { target, traceId: 'not-a-uuid', status: 'error', channel: agentHostDiagnosticChannel('ahp-terminal:/private', target), error: new Error('secret') })
      await flushAgentHostDiagnostics()
      const text = await readFile(join(directory, 'agent-host-diagnostics', 'agent-host.jsonl'), 'utf8')
      for (const secret of [target.sessionId, target.chatId, target.owner.clientId, target.owner.machineName, 'secret', 'private message', 'Bearer', 'not-a-uuid']) {
        expect(text).not.toContain(secret)
      }
      const records = text.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(records).toContainEqual(expect.objectContaining({
        event: 'gateway.request', traceId, status: 'error', method: 'other', channel: 'chat', errorKind: 'timeout', elapsedMs: 15000, queueMs: 12,
      }))
      expect(records).toContainEqual(expect.objectContaining({ event: 'gateway.request', channel: 'terminal', errorKind: 'other' }))
      expect(records.find((record) => record.channel === 'terminal')).not.toHaveProperty('traceId')
      expect(records.find((record) => record.traceId === traceId)).toHaveProperty('targetHash', expect.stringMatching(/^[0-9a-f]{16}$/))
    } finally { await stopAgentHostDiagnostics(); await rm(directory, { recursive: true, force: true }) }
  })

  it('rotates bounded files and rejects a multiply linked destination', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'continuum-ahp-diagnostics-'))
    const output = join(directory, 'agent-host-diagnostics')
    try {
      await startAgentHostDiagnostics(directory, 768)
      for (let index = 0; index < 40; index++) logAgentHostDiagnostic('connection.heartbeat', { traceId: randomUUID(), status: 'ok', elapsedMs: index })
      await stopAgentHostDiagnostics()
      for (const name of ['agent-host.jsonl', 'agent-host.1.jsonl', 'agent-host.2.jsonl']) {
        const file = join(output, name)
        expect((await stat(file)).size).toBeLessThanOrEqual(768)
        for (const line of (await readFile(file, 'utf8')).trim().split('\n')) expect(JSON.parse(line)).toHaveProperty('schemaVersion', 1)
      }
      await rm(join(output, 'agent-host.jsonl'))
      const outside = join(directory, 'outside.jsonl')
      await writeFile(outside, '')
      await link(outside, join(output, 'agent-host.jsonl'))
      await expect(startAgentHostDiagnostics(directory)).rejects.toThrow('not a private regular file')
      expect((await readFile(outside, 'utf8'))).toBe('')
      await rm(join(output, 'agent-host.jsonl'))
      await writeFile(join(output, 'agent-host.1.jsonl'), 'x'.repeat(769))
      await expect(startAgentHostDiagnostics(directory, 768)).rejects.toThrow('exceeds the size limit')
    } finally { await stopAgentHostDiagnostics(); await rm(directory, { recursive: true, force: true }) }
  })

  it('does not create files when diagnostics have not been enabled', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'continuum-ahp-diagnostics-'))
    try {
      logAgentHostDiagnostic('connection.open', { status: 'begin', traceId: randomUUID() })
      await expect(stat(join(directory, 'agent-host-diagnostics'))).rejects.toMatchObject({ code: 'ENOENT' })
      await mkdir(join(directory, 'agent-host-diagnostics'))
      await expect(stat(join(directory, 'agent-host-diagnostics', 'agent-host.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('pinpoints a native root subscription timeout while the chat stays connected', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'continuum-ahp-diagnostics-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, directory, (signal) => connectLocalAgentHost(host.endpoint, signal))
    try {
      await startAgentHostDiagnostics(directory)
      await connection.open()
      host.stallRoot()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      const timedOut = expect(connection.models()).rejects.toThrow('Request "subscribe" timed out after 60000ms')
      await vi.advanceTimersByTimeAsync(60_000)
      await timedOut
      vi.useRealTimers()
      expect(connection.view.state).toBe('connected')
      expect(host.dispatches).toHaveLength(0)
      await flushAgentHostDiagnostics()
      const records = (await readFile(join(directory, 'agent-host-diagnostics', 'agent-host.jsonl'), 'utf8'))
        .trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
      const failure = records.find((record) => record.event === 'connection.models' && record.status === 'error')
      expect(failure).toMatchObject({ step: 'root', errorKind: 'timeout', timeoutMs: 60000, errorMethod: 'subscribe' })
      expect(failure?.elapsedMs).toBeGreaterThanOrEqual(60000)
      expect(records).toContainEqual(expect.objectContaining({ event: 'connection.subscribe', channel: 'chat', status: 'ok', traceId: failure?.traceId }))
    } finally {
      vi.useRealTimers()
      await connection.close()
      await host.close()
      await stopAgentHostDiagnostics()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps ping responsive while an owner model lookup is blocked', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'continuum-ahp-diagnostics-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, directory, (signal) => connectLocalAgentHost(host.endpoint, signal))
    const server = createServer()
    let port = 0
    const actor = { clientId: randomUUID(), machineName: 'Test client' }
    const gateway = attachAgentHostGateway(server, {
      port: () => port,
      authorize: async (token) => {
        if (token !== 'test-token') throw new Error('Denied.')
        return { canSend: true, actor }
      },
      connection: async () => connection,
    })
    let client: AhpClient | undefined
    const abort = new AbortController()
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    let entered!: () => void
    const upstreamStarted = new Promise<void>((resolve) => { entered = resolve })
    try {
      await startAgentHostDiagnostics(directory)
      await connection.open()
      const originalModels = connection.models.bind(connection)
      vi.spyOn(connection, 'models').mockImplementation(async (parentTraceId) => {
        entered()
        await blocked
        return originalModels(parentTraceId)
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      port = (server.address() as AddressInfo).port
      const traceId = randomUUID()
      const encoded = Buffer.from(JSON.stringify(target)).toString('base64url')
      client = new AhpClient(await connectAgentHostWebSocket(`ws://127.0.0.1:${port}/device/agent-host?target=${encoded}`, {
        headers: { Host: `127.0.0.1:${port}`, Authorization: 'Bearer test-token', [AGENT_HOST_TRACE_HEADER]: traceId },
      }, abort.signal), { requestTimeoutMs: 5000 })
      client.connect()
      await client.initialize({ clientId: randomUUID(), protocolVersions: ['0.9.0'] })
      const models = client.request('subscribe', { channel: 'ahp-root://' })
      await upstreamStarted
      const ping = client.ping()
      await new Promise<void>((resolve) => setTimeout(resolve, 60))
      await ping
      release()
      await models
      expect(host.dispatches).toHaveLength(0)
      await flushAgentHostDiagnostics()
      const records = (await readFile(join(directory, 'agent-host-diagnostics', 'agent-host.jsonl'), 'utf8'))
        .trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
      const responsivePing = records.find((record) => record.event === 'gateway.request' && record.method === 'ping' && record.status === 'ok')
      expect(responsivePing).toMatchObject({ traceId, channel: 'root', queueMs: expect.any(Number) })
      expect(responsivePing?.queueMs).toBeLessThan(500)
      expect(records).toContainEqual(expect.objectContaining({ event: 'gateway.models', traceId, status: 'ok', step: 'native' }))
      expect(records).toContainEqual(expect.objectContaining({ event: 'connection.models', parentTraceId: traceId, status: 'ok' }))
    } finally {
      release()
      await client?.shutdown()
      abort.abort()
      gateway.close()
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await connection.close()
      await host.close()
      await stopAgentHostDiagnostics()
      await rm(directory, { recursive: true, force: true })
    }
  }, 10000)

  it('exposes sanitized Copilot session mode & autoApprove over Gateway, syncs updates live, and blocks read-only peers', async () => {
    const ownerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-cfg-owner-'))
    const remoteDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-cfg-remote-'))
    const host = await startAgentHostFixture()
    host.setSessionConfig({
      schema: {
        type: 'object',
        properties: {
          isolation: { type: 'string', title: 'Isolation', enum: ['folder', 'worktree'], sessionMutable: false },
          mode: { type: 'string', title: 'Agent Mode', enum: ['interactive', 'plan', 'autopilot'], default: 'interactive', sessionMutable: true },
          autoApprove: { type: 'string', title: 'Approvals', enum: ['default', 'assisted', 'autoApprove'], default: 'default', sessionMutable: true },
          availableApprovalModes: { type: 'array', title: 'Available Permissions', readOnly: true, items: { type: 'string', title: 'Mode' } },
          sensitiveEditLocations: { type: 'array', title: 'Sensitive', readOnly: true },
        },
      },
      values: {
        isolation: 'folder',
        mode: 'interactive',
        autoApprove: 'default',
        availableApprovalModes: ['default', 'assisted', 'autoApprove'],
        sensitiveEditLocations: [{ path: 'C:/private/secret-folder', isDirectory: true }],
      },
    })
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-Host' } }
    const ownerConn = new AgentHostConnection(target, ownerDir, (signal) => connectLocalAgentHost(host.endpoint, signal))
    const server = createServer()
    let port = 0
    let allowSend = true
    const actor = { clientId: randomUUID(), machineName: 'Remote-Client' }
    const gateway = attachAgentHostGateway(server, {
      port: () => port,
      authorize: async (token, _target, requireSend) => {
        if (token !== 'test-token') throw new Error('Denied.')
        if (requireSend && !allowSend) throw new Error('Read-only peer.')
        return { canSend: allowSend, actor }
      },
      connection: async () => ownerConn,
    })
    let remoteConn: AgentHostConnection | undefined
    try {
      await ownerConn.open()
      expect(ownerConn.view.sessionConfig?.mode?.currentValue).toBe('interactive')
      expect(ownerConn.view.sessionConfig?.autoApprove?.currentValue).toBe('default')

      // Gateway snapshot strips sensitiveEditLocations and isolation while keeping mode + autoApprove
      const sanitizedSessionSnapshot = JSON.stringify(ownerConn.snapshot(target.sessionId))
      expect(sanitizedSessionSnapshot).not.toContain('C:/private/secret-folder')
      expect(sanitizedSessionSnapshot).not.toContain('sensitiveEditLocations')

      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      port = (server.address() as AddressInfo).port
      const encoded = Buffer.from(JSON.stringify(target)).toString('base64url')
      remoteConn = new AgentHostConnection(
        target,
        remoteDir,
        (signal) => connectAgentHostWebSocket(`ws://127.0.0.1:${port}/device/agent-host?target=${encoded}`, {
          headers: { Host: `127.0.0.1:${port}`, Authorization: 'Bearer test-token' },
        }, signal),
        false,
      )
      await remoteConn.open()
      expect(remoteConn.view.sessionConfig?.mode?.currentValue).toBe('interactive')
      expect(remoteConn.view.sessionConfig?.autoApprove?.options.map((o) => o.label)).toEqual(['Manual', 'Assisted', 'Allow all'])

      // Remote peer switches Copilot to Autopilot + Allow all; both owner and remote views update live!
      await remoteConn.setSessionConfig({ mode: 'autopilot', autoApprove: 'autoApprove' }, async () => {})
      await vi.waitFor(() => {
        expect(ownerConn.view.sessionConfig?.mode?.currentValue).toBe('autopilot')
        expect(ownerConn.view.sessionConfig?.autoApprove?.currentValue).toBe('autoApprove')
        expect(remoteConn!.view.sessionConfig?.mode?.currentValue).toBe('autopilot')
        expect(remoteConn!.view.sessionConfig?.autoApprove?.currentValue).toBe('autoApprove')
      })

      // Revoking write access blocks remote config mutations
      allowSend = false
      await expect(remoteConn.setSessionConfig({ mode: 'interactive' }, async () => {})).rejects.toThrow()
    } finally {
      await remoteConn?.close()
      gateway.close()
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await ownerConn.close()
      await host.close()
      await rm(ownerDir, { recursive: true, force: true })
      await rm(remoteDir, { recursive: true, force: true })
    }
  }, 15000)

  it('closes AgentHostRegistry, FileTransferSource, and ManagedDevTunnels cleanly during active work or oversized caches without throwing shutdown errors', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'continuum-shutdown-clean-'))
    const discoveryDir = join(directory, 'discovery')
    const sourceRoot = join(directory, 'workspace')
    await mkdir(discoveryDir, { recursive: true })
    await mkdir(sourceRoot, { recursive: true })
    const sampleFile = join(sourceRoot, 'notes.txt')
    await writeFile(sampleFile, 'hello shutdown test', 'utf8')

    const host = await startAgentHostFixture(undefined, '1.0.0')
    await writeFile(join(discoveryDir, 'host.json'), JSON.stringify(host.endpoint))
    const owner = { clientId: randomUUID(), machineName: 'Shutdown-Host' }
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner }
    const registry = new AgentHostRegistry(join(directory, 'profile'), [discoveryDir], async () => owner)

    const fileSource = new FileTransferSource(join(directory, 'files'), '0.2.6')
    const keys = new DeviceSshKeys(join(directory, 'keys'), {
      available: () => true,
      encrypt: (v) => Buffer.from(v, 'utf8'),
      decrypt: (b) => b.toString('utf8'),
    })
    let releaseCloudThrow = false
    const tunnels = new ManagedDevTunnels(
      join(directory, 'tunnels'),
      keys,
      {
        status: async () => ({ installed: true, account: 'user@example.com', accountId: 'acct-1' }),
        create: async () => 'tun-shutdown.usw2',
        inspect: async () => ({ tunnelId: 'tun-shutdown.usw2', ports: [] }),
        token: async () => 'tok',
      } as never,
      {
        host: async () => ({
          connected: () => true,
          close: async () => {
            releaseCloudThrow = true
            throw new Error('Relay WebSocket already closing.')
          },
        }),
        connect: async () => { throw new Error('unused') },
      },
    )

    try {
      // 1. Oversized cache error or connection close error inside AgentHostRegistry does not fail registry.close()
      const conn = await registry.connection(target)
      await conn.open()
      const origClose = conn.close.bind(conn)
      vi.spyOn(conn, 'close').mockImplementationOnce(async () => {
        await origClose()
        throw new AgentHostSizeLimitError('cache', AGENT_HOST_LIMITS.cacheBytes, AGENT_HOST_LIMITS.cacheBytes + 1)
      })
      await expect(registry.close()).resolves.toBeUndefined()

      // 2. Aborting an in-flight FileTransferSource.prepare during close() resolves cleanly
      let unblockAuth!: () => void
      const authGate = new Promise<void>((resolve) => { unblockAuth = resolve })
      const inFlightPrepare = fileSource.prepare(
        `local:${sourceRoot}`,
        { transferId: randomUUID(), selection: { kind: 'files', paths: [sampleFile] } },
        () => authGate,
        new AbortController().signal,
      )
      const closePromise = fileSource.close()
      unblockAuth()
      await expect(inFlightPrepare).rejects.toThrow()
      await expect(closePromise).resolves.toBeUndefined()

      // 3. ManagedDevTunnels.close() swallows relay disposal rejections cleanly
      await tunnels.publish()
      await expect(tunnels.close()).resolves.toBeUndefined()
      expect(releaseCloudThrow).toBe(true)
    } finally {
      await fileSource.close().catch(() => undefined)
      await tunnels.close().catch(() => undefined)
      await registry.close().catch(() => undefined)
      await host.close()
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }, 20000)
})
