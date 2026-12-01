// @vitest-environment node
import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import { z } from 'zod'
import { AhpClient } from '@microsoft/agent-host-protocol/client'
import type { ChatTurnStartedAction, ModelSelection } from '@microsoft/agent-host-protocol'
import { describe, expect, it, vi } from 'vitest'
import { connectAgentHostWebSocket, connectLocalAgentHost, discoverAgentHosts } from '../src/main/agentHostTransport'
import type { AgentHostEndpoint } from '../src/main/agentHostProtocol'
import { AgentHostConnection } from '../src/main/agentHostConnection'
import { attachAgentHostGateway } from '../src/main/agentHostGateway'
import { startAgentHostFixture } from './agent-host-fixture'
import { modelConfigFixture } from './agent-host-model-fixture'
import { agentHostModelInfoSchema, agentHostTargetSchema, requireAgentHostProtocolVersion } from '../src/main/agentHostProtocol'
import { queueDeliveryReceiptSchema } from '../src/main/agentHostDelivery'
import { agentHostKey, agentHostProtocolVersions } from '../src/shared/agentHost'

describe('AHP original chat connection', () => {
  it('rejects an older remote gateway rather than letting it discard the explicit model', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-old-gateway-'))
    const host = await startAgentHostFixture({ taskcontinuumCanSend: true })
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    try {
      await expect(connection.models()).rejects.toThrow('Update Task Continuum on the owner device')
      await expect(connection.send(randomUUID(), 'Keep my selection', undefined, async () => {}, undefined, { id: 'gpt-6' })).rejects.toThrow('Update Task Continuum on the owner device')
      expect(host.dispatches).toHaveLength(0)
    } finally { await connection.close(); await host.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('rejects a model-selection gateway without configuration support before dispatch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-old-config-'))
    const host = await startAgentHostFixture({ taskcontinuumCanSend: true, taskcontinuumModelSelection: true })
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    try {
      await expect(connection.models()).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ id: 'gpt-6' })]))
      await expect(connection.send(randomUUID(), 'Keep my config', undefined, async () => {}, undefined, { id: 'gpt-6', config: { thinkingLevel: 'max' } })).rejects.toThrow('Update Task Continuum on the owner device to configure remote models')
      expect(host.dispatches).toHaveLength(0)
      await connection.send(randomUUID(), 'Use defaults', undefined, async () => {}, undefined, { id: 'gpt-6' })
      expect(host.dispatches).toEqual([expect.objectContaining({ message: expect.objectContaining({ model: { id: 'gpt-6' } }) })])
    } finally { await connection.close(); await host.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('sends an explicit model instead of a stale owner selection and includes it in replay identity', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-model-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    const model = { id: 'gpt-6', config: { thinkingLevel: 'max', contextSize: 872000 } }
    try {
      host.draft('', { model: { id: 'owner-model' }, agent: { uri: 'file:///fixture/plan.agent.md' } })
      expect(await connection.models()).toEqual([{ id: 'owner-model', name: 'Owner model', provider: 'copilotcli' }, { id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli', configSchema: modelConfigFixture }])
      for (const id of ['disabled-model', 'private-model', 'missing-model']) {
        await expect(connection.send(randomUUID(), 'Do not silently fall back', undefined, async () => {}, undefined, { id })).rejects.toThrow('no longer available')
      }
      expect(host.dispatches).toHaveLength(0)
      const invalidConfigs: NonNullable<ModelSelection['config']>[] = [{ thinkingLevel: 'invalid' }, { contextSize: '872000' }, { unknown: true }]
      for (const config of invalidConfigs) {
        await expect(connection.send(randomUUID(), 'Reject invalid config', undefined, async () => {}, undefined, { id: 'gpt-6', config })).rejects.toThrow(/unsupported value|Unknown model option/)
      }
      const id = randomUUID()
      await connection.send(id, 'Explicit model', undefined, async () => {}, undefined, model)
      expect(connection.hasActiveWork).toBe(true)
      expect(host.dispatches).toEqual([expect.objectContaining({ message: expect.objectContaining({ model, agent: { uri: 'file:///fixture/plan.agent.md' } }) })])
      host.action({ type: 'chat/turnComplete', turnId: id, duration: 1 })
      await expect.poll(() => connection.view.chat?.activeTurn).toBeUndefined()
      expect(connection.hasActiveWork).toBe(false)
      await connection.send(id, 'Explicit model', undefined, async () => {}, undefined, model)
      await expect(connection.send(id, 'Explicit model', undefined, async () => {}, undefined, { id: 'owner-model' })).rejects.toThrow('different content')
      await expect(connection.send(id, 'Explicit model', undefined, async () => {}, undefined, { id: 'gpt-6', config: { thinkingLevel: 'low' } })).rejects.toThrow('different content')
      expect(host.dispatches).toHaveLength(1)
    } finally { await connection.close(); await host.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('retains and clears native model and agent selections without overwriting an owner draft', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-selection-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    const selection = { model: { id: 'owner-model', config: { reasoningEffort: 'high', contextSize: 128000 } }, agent: { uri: 'file:///fixture/plan.agent.md' } }
    try {
      host.draft('Unsaved owner prompt', selection)
      const original = host.snapshot(host.chatId)
      await connection.open()
      await expect(connection.send(randomUUID(), 'Do not replace the draft', undefined, async () => {})).rejects.toThrow('draft')
      expect(host.snapshot(host.chatId)).toEqual(original)
      expect(host.dispatches).toHaveLength(0)
      host.draft('', selection)
      const id = randomUUID()
      await connection.send(id, 'Use the owner selections', undefined, async () => {})
      expect(host.dispatches).toEqual([expect.objectContaining({ type: 'chat/turnStarted', turnId: id, message: expect.objectContaining({ text: 'Use the owner selections', ...selection }) })])
      host.action({ type: 'chat/turnComplete', turnId: id, duration: 1 })
      await expect.poll(() => connection.view.chat?.activeTurn).toBeUndefined()
      host.draft('')
      await connection.send(randomUUID(), 'Use the owner defaults', undefined, async () => {})
      const reset = host.dispatches[1] as ChatTurnStartedAction
      expect(reset.message.agent).toBeUndefined()
      expect(reset.message.model).toBeUndefined()
      expect(host.dispatches).toHaveLength(2)
    } finally { await connection.close(); await host.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('rechecks live state after authorization awaits and does not overwrite a newly started turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-race-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    let checks = 0
    try {
      await expect(connection.send(randomUUID(), 'Must not overlap', undefined, async () => {
        if (++checks !== 2) return
        host.action({ type: 'chat/turnStarted', turnId: 'owner-turn', startedAt: new Date().toISOString(), message: { text: 'Owner request', origin: { kind: 'user' } } })
        await expect.poll(() => connection.view.chat?.activeTurn?.id).toBe('owner-turn')
      })).rejects.toThrow('became busy')
      expect(host.dispatches).toHaveLength(0)
      expect(connection.view.pendingTurn).toBeUndefined()
    } finally { await connection.close(); await host.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('streams, deduplicates, recovers snapshots and refuses a native draft', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-client-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    const unlisten = connection.listen(() => {})
    const id = randomUUID()
    try {
      await connection.open()
      expect(connection.view.canSend).toBe(true)
      await connection.send(id, 'Continue original', undefined, async () => {})
      host.action({ type: 'chat/responsePart', turnId: id, part: { kind: 'markdown', id: 'answer', content: '' } })
      host.action({ type: 'chat/delta', turnId: id, partId: 'answer', content: 'Visible before completion' })
      await expect.poll(() => connection.view.chat?.activeTurn?.responseParts).toContainEqual({ kind: 'markdown', id: 'answer', content: 'Visible before completion' })
      await connection.send(id, 'Continue original', undefined, async () => {})
      expect(host.dispatches).toHaveLength(1)
      host.drop()
      await expect.poll(() => connection.view.state).toBe('offline')
      await connection.open()
      expect(connection.view.chat?.activeTurn?.id).toBe(id)
      expect(host.dispatches).toHaveLength(1)
      host.action({ type: 'chat/turnComplete', turnId: id, duration: 1 })
      await expect.poll(() => connection.view.chat?.activeTurn).toBeUndefined()
      host.draft('Draft in the owner editor')
      await expect(connection.send(randomUUID(), 'Must not overwrite', undefined, async () => {})).rejects.toThrow('draft')
      expect(host.dispatches).toHaveLength(1)
    } finally { unlisten(); await connection.close(); await host.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('persists unknown outcomes and never replays across restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-uncertain-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const first = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    const second = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    const id = randomUUID()
    try {
      host.loseNextSend()
      await expect(first.send(id, 'One attempt', undefined, async () => {})).rejects.toThrow('confirmation')
      await first.close()
      await second.open()
      expect(second.view.pendingTurn).toEqual({ id, state: 'uncertain' })
      await expect(second.send(id, 'One attempt', undefined, async () => {})).rejects.toThrow('not replayed')
      await expect(second.send(randomUUID(), 'Another attempt', undefined, async () => {})).rejects.toThrow('uncertain')
      expect(host.dispatches).toHaveLength(1)
    } finally { await first.close(); await second.close(); await host.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('reviews an uncertain turn without replay and allows an explicit durable abandon only after a fresh chat check', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-delivery-review-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    let offline = false
    const transport = (signal: AbortSignal) => offline ? Promise.reject(new Error('The owner is unavailable.')) : connectLocalAgentHost(host.endpoint, signal)
    const first = new AgentHostConnection(target, root, transport)
    const second = new AgentHostConnection(target, root, transport)
    const id = randomUUID()
    try {
      host.loseNextSend()
      await expect(first.send(id, 'An uncertain turn', undefined, async () => {})).rejects.toThrow('confirmation')
      await expect.poll(() => first.view.pendingTurn).toEqual({ id, state: 'uncertain' })
      expect(host.dispatches).toHaveLength(1)
      await expect(first.resolveDelivery(id, 'check', async () => { throw new Error('Access revoked.') })).rejects.toThrow('Access revoked.')
      offline = true
      await expect(first.resolveDelivery(id, 'check', async () => {})).rejects.toThrow('unavailable')
      expect(first.view.pendingTurn).toEqual({ id, state: 'uncertain' })
      offline = false
      expect(await first.resolveDelivery(id, 'check', async () => {})).toBe('not-found')
      expect(first.view.pendingTurn).toEqual({ id, state: 'uncertain' })
      let release!: () => void
      let entered!: () => void
      const blocked = new Promise<void>((resolve) => { release = resolve })
      const started = new Promise<void>((resolve) => { entered = resolve })
      const reviewing = first.resolveDelivery(id, 'check', async () => { entered(); await blocked })
      try {
        await started
        await expect(first.resolveDelivery(id, 'check', async () => {})).rejects.toThrow('already in progress')
        await expect(first.send(randomUUID(), 'No send during review', undefined, async () => {})).rejects.toThrow('review')
      } finally { release(); await reviewing }
      expect(host.dispatches).toHaveLength(1)
      let checks = 0
      await expect(first.resolveDelivery(id, 'abandon', async () => { if (++checks === 2) throw new Error('Access changed.') })).rejects.toThrow('Access changed.')
      expect(first.view.pendingTurn).toEqual({ id, state: 'uncertain' })
      expect(await first.resolveDelivery(id, 'abandon', async () => {})).toBe('abandoned')
      expect(first.view.pendingTurn).toBeUndefined()
      expect(host.dispatches).toHaveLength(1)
      await first.close()
      await second.open()
      expect(second.view.pendingTurn).toBeUndefined()
      expect(await second.resolveDelivery(id, 'check', async () => {})).toBe('abandoned')
      await expect(second.send(id, 'An uncertain turn', undefined, async () => {})).rejects.toThrow('not replayed')
      expect(host.dispatches).toHaveLength(1)
      await second.send(randomUUID(), 'A new explicit message', undefined, async () => {})
      expect(host.dispatches).toHaveLength(2)
    } finally { await first.close(); await second.close(); await host.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('confirms an uncertain turn when it appears in the original chat without abandoning or resending it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-delivery-confirm-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    const id = randomUUID()
    try {
      host.loseNextSend()
      await expect(connection.send(id, 'Delivered during a disconnect', undefined, async () => {})).rejects.toThrow('confirmation')
      host.action({ type: 'chat/turnStarted', turnId: id, startedAt: new Date().toISOString(), message: { text: 'Delivered during a disconnect', origin: { kind: 'user' } } })
      expect(await connection.resolveDelivery(id, 'check', async () => {})).toBe('confirmed')
      expect(connection.view.pendingTurn).toBeUndefined()
      expect(await connection.resolveDelivery(id, 'abandon', async () => {})).toBe('confirmed')
      expect(host.dispatches).toHaveLength(1)
    } finally { await connection.close(); await host.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('does not abandon an uncertain turn that appears after an initial not-found check', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-delivery-race-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    const id = randomUUID()
    try {
      host.loseNextSend()
      await expect(connection.send(id, 'Original', undefined, async () => {})).rejects.toThrow('confirmation')
      expect(await connection.resolveDelivery(id, 'check', async () => {})).toBe('not-found')
      host.action({ type: 'chat/turnStarted', turnId: id, startedAt: new Date().toISOString(), message: { text: 'Original', origin: { kind: 'user' } } })
      expect(await connection.resolveDelivery(id, 'abandon', async () => {})).toBe('confirmed')
      expect(connection.view.pendingTurn).toBeUndefined()
      expect(host.dispatches).toHaveLength(1)
    } finally { await connection.close(); await host.close(); await rm(root, { recursive: true, force: true }) }
  })
})

describe('Agent Host endpoints', () => {
  it.skipIf(!process.env.TASKCONTINUUM_VERIFY_AHP_HOST)('reads the selected installed Host model catalog without sending a prompt', async () => {
    const endpoints = await discoverAgentHosts([join(process.env.APPDATA!, 'Code', 'agent-host', 'local-endpoint', 'entries')])
    const endpoint = endpoints.find((item) => item.instanceId === process.env.TASKCONTINUUM_VERIFY_AHP_HOST)
    expect(endpoint).toBeDefined()
    const abort = new AbortController()
    const client = new AhpClient(await connectLocalAgentHost(endpoint!, abort.signal), { requestTimeoutMs: 5000 })
    client.connect()
    try {
      const initialized = await client.initialize({ clientId: randomUUID(), protocolVersions: [...agentHostProtocolVersions] })
      requireAgentHostProtocolVersion(initialized.protocolVersion)
      const { result, subscription } = await client.subscribe('ahp-root://')
      try {
        const root = result.snapshot?.state as import('@microsoft/agent-host-protocol').RootState
        for (const agent of root.agents) for (const model of agent.models) {
          expect(agentHostModelInfoSchema.parse(model).configSchema).toEqual(model.configSchema)
        }
        process.stdout.write(`${JSON.stringify({ modelPrompts: 0, agents: root.agents.map((agent) => ({ provider: agent.provider, models: agent.models.filter((model) => !process.env.TASKCONTINUUM_VERIFY_AHP_MODEL || model.id === process.env.TASKCONTINUUM_VERIFY_AHP_MODEL).map(({ id, name, provider, policyState, configSchema }) => ({ id, name, provider, policyState, configSchema })) })) })}\n`)
        expect(root.agents.some((agent) => agent.models.length)).toBe(true)
      } finally { await subscription.close() }
    } finally { await client.shutdown(); abort.abort() }
  })

  it.skipIf(process.env.TASKCONTINUUM_VERIFY_AHP_LOCAL !== '1')('initializes an already running installed editor Host without sending a prompt', async () => {
    const endpoints = (await discoverAgentHosts([join(process.env.APPDATA!, 'Code', 'agent-host', 'local-endpoint', 'entries')])).filter((endpoint) => endpoint.type === 'editor')
    expect(endpoints.length).toBeGreaterThan(0)
    let verified = 0
    const versions: { advertised: string; negotiated?: string; state: 'ok' | 'failed' }[] = []
    for (const endpoint of endpoints) {
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), 5000)
      let client: AhpClient | undefined
      try {
        client = new AhpClient(await connectLocalAgentHost(endpoint, abort.signal), { requestTimeoutMs: 3000 })
        client.connect()
        const result = await client.initialize({ clientId: randomUUID(), protocolVersions: [...agentHostProtocolVersions] })
        requireAgentHostProtocolVersion(result.protocolVersion)
        await client.ping()
        versions.push({ advertised: endpoint.protocolVersion, negotiated: result.protocolVersion, state: 'ok' })
        verified++
      } catch { versions.push({ advertised: endpoint.protocolVersion, state: 'failed' }) }
      finally { clearTimeout(timer); abort.abort(); await client?.shutdown() }
    }
    console.log(JSON.stringify({ installedEditorHostsVerified: verified, versions, modelPrompts: 0 }))
    expect(verified).toBeGreaterThan(0)
  }, 60000)

  it.each(['tcp', 'socket'] as const)('uses authenticated %s endpoints without exposing credentials', async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-transport-'))
    const server = createServer()
    const sockets = new WebSocketServer({ noServer: true })
    const token = randomUUID()
    server.on('upgrade', (request, socket, head) => {
      if (request.url !== `/?tkn=${token}`) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return }
      sockets.handleUpgrade(request, socket, head, (client) => sockets.emit('connection', client))
    })
    sockets.on('connection', (socket) => socket.on('message', (data) => {
      const message = JSON.parse(data.toString())
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: message.method === 'initialize' ? { protocolVersion: '0.9.0' } : {} }))
    }))
    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\continuum-ahp-${randomUUID()}` : join(root, 'host.sock')
    if (kind === 'tcp') server.listen(0, '127.0.0.1')
    else server.listen(pipe)
    await once(server, 'listening')
    const address = server.address()
    const endpoint: AgentHostEndpoint = { schemaVersion: 2, type: 'editor', pid: process.pid, instanceId: randomUUID(), connectionToken: token, protocolVersion: '0.9.0', endpoint: kind === 'tcp' ? { type: 'tcp', host: '127.0.0.1', port: (address as { port: number }).port } : { type: 'socket', path: pipe } }
    let client: AhpClient | undefined
    try {
      await writeFile(join(root, 'host.json'), JSON.stringify(endpoint))
      await writeFile(join(root, 'unsafe.json'), JSON.stringify({ ...endpoint, instanceId: randomUUID(), endpoint: { type: 'tcp', host: 'example.com', port: 80 } }))
      expect(await discoverAgentHosts([root])).toEqual([endpoint])
      await expect(connectLocalAgentHost({ ...endpoint, connectionToken: randomUUID() }, new AbortController().signal)).rejects.toThrow('rejected')
      const abort = new AbortController()
      client = new AhpClient(await connectLocalAgentHost(endpoint, abort.signal))
      client.connect()
      expect((await client.initialize({ clientId: randomUUID(), protocolVersions: ['0.9.0'] })).protocolVersion).toBe('0.9.0')
      await client.ping()
      abort.abort()
      await expect(client.ping()).rejects.toThrow()
    } finally {
      await client?.shutdown()
      for (const socket of sockets.clients) socket.terminate()
      sockets.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  })

  it('queues follow-up messages while a turn is active and removes cancelled queued items locally and through the gateway', async () => {
    const ownerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-queue-owner-'))
    const callerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-queue-caller-'))
    const host = await startAgentHostFixture(undefined, '1.0.0')
    const owner = { clientId: randomUUID(), machineName: 'Owner-B' }
    const callerActor = { clientId: randomUUID(), machineName: 'Caller-A', username: 'alice' }
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner }
    const ownerConnection = new AgentHostConnection(target, ownerDir, (signal) => connectLocalAgentHost(host.endpoint, signal), true)
    const gatewayServer = createServer()
    gatewayServer.listen(0, '127.0.0.1')
    await once(gatewayServer, 'listening')
    const gatewayPort = (gatewayServer.address() as { port: number }).port
    const token = randomUUID()
    const readOnlyToken = randomUUID()
    attachAgentHostGateway(gatewayServer, {
      port: () => gatewayPort,
      authorize: async (suppliedToken, requestedTarget, send) => {
        expect([token, readOnlyToken]).toContain(suppliedToken)
        const canSend = suppliedToken === token
        if (send && !canSend) throw new Error('Read-only access.')
        expect(requestedTarget).toEqual(target)
        return { canSend, actor: callerActor }
      },
      connection: async () => ownerConnection,
    })
    const encodedTarget = Buffer.from(JSON.stringify(target)).toString('base64url')
    const remoteConnection = new AgentHostConnection(
      target,
      callerDir,
      (signal) => connectAgentHostWebSocket(
        `ws://127.0.0.1:${gatewayPort}/device/agent-host?target=${encodedTarget}`,
        { headers: { Authorization: `Bearer ${token}` } },
        signal,
      ),
    )
    const readOnlyConnection = new AgentHostConnection(
      target,
      join(callerDir, 'readonly'),
      (signal) => connectAgentHostWebSocket(
        `ws://127.0.0.1:${gatewayPort}/device/agent-host?target=${encodedTarget}`,
        { headers: { Authorization: `Bearer ${readOnlyToken}` } },
        signal,
      ),
    )

    try {
      await ownerConnection.open()
      await remoteConnection.open()

      const activeTurnId = randomUUID()
      await ownerConnection.send(activeTurnId, 'Initial running request', undefined, async () => {}, owner, { id: 'gpt-6' })
      expect(ownerConnection.view.chat?.activeTurn?.id).toBe(activeTurnId)
      expect(ownerConnection.view.canSend).toBe(false)

      // Immediate send while busy still rejects so non-queue callers preserve strict busy semantics.
      await expect(remoteConnection.send(randomUUID(), 'Should not start immediate turn', undefined, async () => {}, callerActor, { id: 'gpt-6' }))
        .rejects.toThrow(/busy/)

      // Queue two messages (one remote via gateway with model config + display name, one local on owner).
      const firstQueuedId = randomUUID()
      const secondQueuedId = randomUUID()
      const model = { id: 'gpt-6', config: { thinkingLevel: 'max' } }
      await remoteConnection.queue(
        firstQueuedId,
        'Queued from remote caller',
        undefined,
        async () => {},
        { ...callerActor, displayName: 'Alice' },
        model,
      )
      await ownerConnection.queue(
        secondQueuedId,
        'Queued from local owner',
        undefined,
        async () => {},
        owner,
        { id: 'owner-model' },
      )

      await expect.poll(() => remoteConnection.view.chat?.queuedMessages?.map((item) => item.id)).toEqual([firstQueuedId, secondQueuedId])
      expect(ownerConnection.view.chat?.queuedMessages?.[0]?.message).toMatchObject({
        text: 'Queued from remote caller',
        model,
        _meta: { taskcontinuumActor: { ...callerActor, displayName: 'Alice' } },
      })

      // Remove the first queued message from the remote caller; second remains queued.
      await remoteConnection.removeQueued(firstQueuedId, async () => {})
      await expect.poll(() => ownerConnection.view.chat?.queuedMessages?.map((item) => item.id)).toEqual([secondQueuedId])
      await expect.poll(() => remoteConnection.view.chat?.queuedMessages?.map((item) => item.id)).toEqual([secondQueuedId])

      // Read-only callers cannot queue or remove queued messages.
      await readOnlyConnection.open()
      await expect(readOnlyConnection.queue(randomUUID(), 'Denied queue', undefined, async () => {}, callerActor, { id: 'gpt-6' })).rejects.toThrow(/read-only/)
      await expect(readOnlyConnection.removeQueued(secondQueuedId, async () => {})).rejects.toThrow(/read-only/)

      // Complete active turn and promote the remaining queued message via native queuedMessageId.
      host.action({ type: 'chat/turnComplete', turnId: activeTurnId, duration: 15 })
      const promotedTurnId = randomUUID()
      const queuedEntry = ownerConnection.view.chat!.queuedMessages![0]
      host.action({
        type: 'chat/turnStarted',
        turnId: promotedTurnId,
        startedAt: new Date().toISOString(),
        message: queuedEntry.message,
        queuedMessageId: secondQueuedId,
      })
      await expect.poll(() => remoteConnection.view.chat?.queuedMessages).toBeUndefined()
      await expect.poll(() => remoteConnection.view.chat?.activeTurn?.id).toBe(promotedTurnId)
    } finally {
      await readOnlyConnection.close()
      await remoteConnection.close()
      await ownerConnection.close()
      await new Promise<void>((resolve) => gatewayServer.close(() => resolve()))
      await host.close()
      await rm(ownerDir, { recursive: true, force: true })
      await rm(callerDir, { recursive: true, force: true })
    }
  })

  it('tracks lost queue confirmations durably across promotion to a new turnId and blocks duplicate replay', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-queue-uncertain-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    try {
      await connection.open()
      const activeTurnId = randomUUID()
      await connection.send(activeTurnId, 'Initial turn', undefined, async () => {}, undefined, { id: 'gpt-6' })

      // Case A: Host accepts the queued message, then connection drops before ack AND Host promotes it to a new turnId.
      const promotedQueueId = randomUUID()
      host.acceptAndLoseNextSend()
      await expect(
        connection.queue(promotedQueueId, 'Accepted and promoted while disconnected', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/confirmation|disconnected|closed/i)
      expect(connection.view.pendingTurn).toMatchObject({ id: promotedQueueId, state: 'uncertain' })

      // While disconnected, Host finishes the initial turn, promotes the queued item under a brand-new turnId, and completes it.
      const queuedOnHost = (host.snapshot(host.chatId).state as { queuedMessages?: { id: string; message: unknown }[] }).queuedMessages?.[0]
      expect(queuedOnHost?.id).toBe(promotedQueueId)
      host.action({ type: 'chat/turnComplete', turnId: activeTurnId, duration: 5 })
      const brandNewTurnId = randomUUID()
      host.action({
        type: 'chat/turnStarted',
        turnId: brandNewTurnId,
        startedAt: new Date().toISOString(),
        message: queuedOnHost!.message,
        queuedMessageId: promotedQueueId,
      })
      host.action({ type: 'chat/turnComplete', turnId: brandNewTurnId, duration: 5 })

      // Reconnect receives a fresh snapshot with NO queuedMessages and NO queuedMessageId on Turn — only _meta.taskcontinuumSubmissionId.
      await expect.poll(() => connection.view.state).toBe('offline')
      await connection.open()
      expect(connection.view.state).toBe('connected')
      expect(connection.view.pendingTurn).toBeUndefined()

      // Retrying with the same ID must NOT re-enqueue on the Host!
      const countBeforeRetry = host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length
      expect(countBeforeRetry).toBe(1)
      await connection.queue(promotedQueueId, 'Accepted and promoted while disconnected', undefined, async () => {}, undefined, { id: 'gpt-6' })
      const countAfterRetry = host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length
      expect(countAfterRetry).toBe(1)

      // Case B: Host drops BEFORE applying the queued message -> stays uncertain across reconnect and blocks new-UUID queue attempts until resolved.
      const secondActiveId = randomUUID()
      await connection.send(secondActiveId, 'Second active turn', undefined, async () => {}, undefined, { id: 'gpt-6' })
      const lostQueueId = randomUUID()
      host.loseNextSend()
      await expect(
        connection.queue(lostQueueId, 'Dropped before Host received it', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/confirmation/i)
      await expect.poll(() => connection.view.state).toBe('offline')
      await connection.open()
      expect(connection.view.pendingTurn).toMatchObject({ id: lostQueueId, state: 'uncertain' })
      await expect(
        connection.queue(lostQueueId, 'Dropped before Host received it', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/not replayed/i)
      await expect(
        connection.queue(randomUUID(), 'New UUID while uncertain', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/uncertain|not confirmed/i)
      expect(await connection.resolveDelivery(lostQueueId, 'check', async () => {})).toBe('not-found')
      expect(await connection.resolveDelivery(lostQueueId, 'abandon', async () => {})).toBe('abandoned')
      expect(connection.view.pendingTurn).toBeUndefined()
    } finally {
      await connection.close()
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps remote caller socket alive on owner busy rejection and blocks mixed-version gateways lacking queue capability', async () => {
    const ownerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-gw-busy-owner-'))
    const callerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-gw-busy-caller-'))
    const oldGatewayHost = await startAgentHostFixture({
      taskcontinuumCanSend: true,
      taskcontinuumModelSelection: true,
      taskcontinuumModelConfig: true,
    })
    const host = await startAgentHostFixture()
    const ownerClientId = randomUUID()
    const callerClientId = randomUUID()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: ownerClientId, machineName: 'Owner-Machine' } }
    const oldTarget = { sessionId: oldGatewayHost.sessionId, chatId: oldGatewayHost.chatId, owner: { clientId: randomUUID(), machineName: 'Old-Owner' } }

    const oldRemoteConnection = new AgentHostConnection(oldTarget, callerDir, (signal) => connectLocalAgentHost(oldGatewayHost.endpoint, signal))
    const ownerConnection = new AgentHostConnection(target, ownerDir, (signal) => connectLocalAgentHost(host.endpoint, signal), true)
    await ownerConnection.open()
    const gatewayServer = createServer()
    gatewayServer.listen(0, '127.0.0.1')
    await once(gatewayServer, 'listening')
    const gatewayPort = (gatewayServer.address() as { port: number }).port
    const token = randomUUID()
    attachAgentHostGateway(gatewayServer, {
      port: () => gatewayPort,
      authorize: async (suppliedToken, requestedTarget) => {
        expect(suppliedToken).toBe(token)
        expect(requestedTarget).toEqual(target)
        return {
          canSend: true,
          actor: { clientId: callerClientId, machineName: 'Remote-Caller', displayName: 'Bob' },
        }
      },
      connection: async () => ownerConnection,
    })
    const encodedTarget = Buffer.from(JSON.stringify(target)).toString('base64url')
    const remoteConnection = new AgentHostConnection(target, callerDir, (signal) =>
      connectAgentHostWebSocket(
        `ws://127.0.0.1:${gatewayPort}/device/agent-host?target=${encodedTarget}`,
        { headers: { Authorization: `Bearer ${token}` } },
        signal,
      ),
    )

    try {
      // Mixed-version gateway without taskcontinuumQueueDelivery fails fast without dispatching or dropping the socket.
      await oldRemoteConnection.open()
      expect(oldRemoteConnection.view.queueSupported).toBe(false)
      await expect(
        oldRemoteConnection.queue(randomUUID(), 'Unsupported queue', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/Update Task Continuum on the owner device to queue messages/i)
      await expect(
        oldRemoteConnection.removeQueued(randomUUID(), async () => {}),
      ).rejects.toThrow(/Update Task Continuum on the owner device to cancel queued messages/i)
      expect(oldGatewayHost.dispatches).toHaveLength(0)
      expect(oldRemoteConnection.view.state).toBe('connected')

      // Up-to-date gateway advertises queue capability and returns structured busy rejection without closing caller WebSocket.
      await remoteConnection.open()
      expect(remoteConnection.view.queueSupported).toBe(true)

      let releaseOwnerAuth!: () => void
      const holdOwnerAuth = new Promise<void>((resolve) => { releaseOwnerAuth = resolve })
      let ownerEnteredAuth!: () => void
      const waitForOwnerAuth = new Promise<void>((resolve) => { ownerEnteredAuth = resolve })

      const ownerSendPromise = ownerConnection.send(
        randomUUID(),
        'Owner active submission holding sending lock',
        undefined,
        async () => {
          ownerEnteredAuth()
          await holdOwnerAuth
        },
        undefined,
        { id: 'gpt-6' },
      )
      await waitForOwnerAuth

      // While ownerConnection.sending is true, remote caller attempts to queue: should get structured rejection, NOT a dropped WebSocket or uncertain pendingTurn.
      const rejectedQueueId = randomUUID()
      await expect(
        remoteConnection.queue(rejectedQueueId, 'Caller queue during owner busy', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/Another delivery or review is in progress/i)
      expect(remoteConnection.view.state).toBe('connected')
      expect(remoteConnection.view.pendingTurn).toBeUndefined()

      releaseOwnerAuth()
      await ownerSendPromise
      await expect.poll(() => remoteConnection.view.chat?.activeTurn).toBeDefined()

      // Immediately afterwards on the SAME uninterrupted socket, caller can queue cleanly!
      const freshQueueId = randomUUID()
      await remoteConnection.queue(freshQueueId, 'Caller queue after owner ready', undefined, async () => {}, undefined, { id: 'gpt-6' })
      await expect.poll(() => remoteConnection.view.chat?.queuedMessages?.map((item) => item.id)).toEqual([freshQueueId])
    } finally {
      await oldRemoteConnection.close()
      await remoteConnection.close()
      await ownerConnection.close()
      await new Promise<void>((resolve) => gatewayServer.close(() => resolve()))
      await oldGatewayHost.close()
      await host.close()
      await rm(ownerDir, { recursive: true, force: true })
      await rm(callerDir, { recursive: true, force: true })
    }
  })

  it('rejects removeQueued when the queued message has already been promoted to an active turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-remove-promoted-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const connection = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    try {
      await connection.open()
      const firstTurnId = randomUUID()
      await connection.send(firstTurnId, 'Turn 1', undefined, async () => {}, undefined, { id: 'gpt-6' })
      const queuedId = randomUUID()
      await connection.queue(queuedId, 'Promoted during cancel auth', undefined, async () => {}, undefined, { id: 'gpt-6' })
      const queuedMessage = connection.view.chat!.queuedMessages![0].message

      await expect(
        connection.removeQueued(queuedId, async () => {
          host.action({ type: 'chat/turnComplete', turnId: firstTurnId, duration: 5 })
          host.action({
            type: 'chat/turnStarted',
            turnId: randomUUID(),
            startedAt: new Date().toISOString(),
            message: queuedMessage,
            queuedMessageId: queuedId,
          })
          await expect.poll(() => connection.view.chat?.queuedMessages).toBeUndefined()
        }),
      ).rejects.toThrow(/already started as a turn/i)

      const removeDispatches = host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageRemoved')
      expect(removeDispatches).toHaveLength(0)

      // Also verify race where Host emits server-consumption pendingMessageRemoved (origin: undefined) BEFORE turnStarted!
      const secondQueuedId = randomUUID()
      await connection.queue(secondQueuedId, 'Consumed by Host before cancel lands', undefined, async () => {}, undefined, { id: 'gpt-6' })
      host.consumeOnNextRemove()
      await expect(connection.removeQueued(secondQueuedId, async () => {})).rejects.toThrow(/already started as a turn/i)

      // Wait for that promoted turn to become active, then verify Host-side withdrawal WITHOUT turnStarted reports NotFound (not AlreadyStarted)!
      await expect.poll(() => connection.view.chat?.activeTurn).toBeDefined()
      const withdrawnQueuedId = randomUUID()
      await connection.queue(withdrawnQueuedId, 'Withdrawn by Host automation without starting turn', undefined, async () => {}, undefined, { id: 'gpt-6' })
      host.withdrawOnNextRemove()
      await expect(connection.removeQueued(withdrawnQueuedId, async () => {})).rejects.toThrow(/no longer in the queue/i)

      // Verify sequence: origin:undefined removal (0ms) -> client cancel rejected (3ms) -> turnStarted (23ms) still reports AlreadyStarted!
      const rejectThenPromoteId = randomUUID()
      await connection.queue(rejectThenPromoteId, 'Consumed with rejection echo before turnStarted', undefined, async () => {}, undefined, { id: 'gpt-6' })
      host.consumeWithRejectOnNextRemove()
      await expect(connection.removeQueued(rejectThenPromoteId, async () => {})).rejects.toThrow(/already started as a turn/i)
    } finally {
      await connection.close()
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps .commands.json downgrade-compatible with strict v2 readers and does not consume send quota on cancelled queues', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-ledger-compat-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const fileStem = join(root, 'agent-host', createHash('sha256').update(agentHostKey(target)).digest('hex'))
    await mkdir(join(root, 'agent-host'), { recursive: true })

    // Exact strict v2 schema from fe19922 (main) — rejects any unknown fields or >1000 items.
    const fe19922CommandSchema = z.object({
      id: z.uuid(),
      hash: z.string().regex(/^[a-f0-9]{64}$/),
      state: z.enum(['pending', 'uncertain', 'confirmed', 'failed', 'abandoned']),
    }).strict()
    const fe19922LedgerSchema = z.object({
      schemaVersion: z.literal(2),
      target: agentHostTargetSchema,
      commands: z.array(fe19922CommandSchema).max(1000),
    }).strict()

    // Seed 999 confirmed immediate send records in .commands.json.
    const seedCommands = Array.from({ length: 999 }, (_, idx) => ({
      id: randomUUID(),
      hash: createHash('sha256').update(`seed-${idx}`).digest('hex'),
      state: 'confirmed' as const,
    }))
    await writeFile(`${fileStem}.commands.json`, JSON.stringify({ schemaVersion: 2, target, commands: seedCommands }))

    const connection = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    try {
      await connection.open()
      // Start an owner turn on the Host so we can queue & cancel without using slot #1000 yet.
      const hostTurnId = randomUUID()
      host.action({
        type: 'chat/turnStarted',
        turnId: hostTurnId,
        startedAt: new Date().toISOString(),
        message: { text: 'Running host turn', origin: { kind: 0 } },
      })
      await expect.poll(() => connection.view.chat?.activeTurn?.id).toBe(hostTurnId)

      // Queue and cancel multiple messages -> must NOT consume slot #1000 of send ledger!
      for (let i = 0; i < 3; i++) {
        const qId = randomUUID()
        await connection.queue(qId, `Queued and cancelled ${i}`, undefined, async () => {}, undefined, { id: 'gpt-6' })
        await connection.removeQueued(qId, async () => {})
      }
      host.action({ type: 'chat/turnComplete', turnId: hostTurnId, duration: 5 })
      await expect.poll(() => connection.view.chat?.activeTurn).toBeUndefined()

      // Verify .commands.json is still 999 entries and 100% readable by strict fe19922 reader.
      const parsedAfterCancel = fe19922LedgerSchema.parse(JSON.parse(await readFile(`${fileStem}.commands.json`, 'utf8')))
      expect(parsedAfterCancel.commands).toHaveLength(999)

      // Slot #1000 for immediate send() is still available and succeeds!
      const finalSendId = randomUUID()
      await connection.send(finalSendId, 'Immediate send #1000 still works', undefined, async () => {}, undefined, { id: 'gpt-6' })

      // Once .commands.json reaches all 1,000 send slots, queue() refuses up-front so an un-mirrorable uncertain record can never be created!
      await expect(
        connection.queue(randomUUID(), 'Cannot mirror at 1000 send slots', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/Delivery record limit reached/i)

      // Also verify an uncertain queue record on a fresh profile stays readable AND preserves uncertain block for fe19922!
      const uncertainRoot = await mkdtemp(join(tmpdir(), 'continuum-ahp-downgrade-uncertain-'))
      const uncertainStem = join(uncertainRoot, 'agent-host', createHash('sha256').update(agentHostKey(target)).digest('hex'))
      const uncertainConn = new AgentHostConnection(target, uncertainRoot, (signal) => connectLocalAgentHost(host.endpoint, signal))
      try {
        await uncertainConn.open()
        const uncertainQId = randomUUID()
        host.loseNextSend()
        await expect(
          uncertainConn.queue(uncertainQId, 'Uncertain across downgrade', undefined, async () => {}, undefined, { id: 'gpt-6' }),
        ).rejects.toThrow()
        await uncertainConn.close()
        const downgradeParsed = fe19922LedgerSchema.parse(JSON.parse(await readFile(`${uncertainStem}.commands.json`, 'utf8')))
        expect(downgradeParsed.commands).toEqual([
          expect.objectContaining({ id: uncertainQId, state: 'uncertain' }),
        ])
      } finally {
        await uncertainConn.close()
        await rm(uncertainRoot, { recursive: true, force: true })
      }
    } finally {
      await connection.close()
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('prevents re-enqueueing an already-executed queue ID even after .queue-commands.json capacity eviction and across paged history', async () => {
    const root = await mkdtemp(join(tmpdir(), 'continuum-ahp-queue-eviction-guard-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const fileStem = join(root, 'agent-host', createHash('sha256').update(agentHostKey(target)).digest('hex'))

    const firstConn = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
    try {
      await firstConn.open()
      const initialTurnId = randomUUID()
      await firstConn.send(initialTurnId, 'Initial turn', undefined, async () => {}, undefined, { id: 'gpt-6' })

      // Queue, promote to a brand-new turnId, and complete `executedQueueId`.
      const executedQueueId = randomUUID()
      await firstConn.queue(executedQueueId, 'Execute once and never replay', undefined, async () => {}, undefined, { id: 'gpt-6' })
      const queuedMsg = firstConn.view.chat!.queuedMessages![0].message
      host.action({ type: 'chat/turnComplete', turnId: initialTurnId, duration: 5 })
      const promotedTurnId = randomUUID()
      host.action({
        type: 'chat/turnStarted',
        turnId: promotedTurnId,
        startedAt: new Date().toISOString(),
        message: queuedMsg,
        queuedMessageId: executedQueueId,
      })
      host.action({ type: 'chat/turnComplete', turnId: promotedTurnId, duration: 5 })
      await expect.poll(() => firstConn.view.chat?.activeTurn).toBeUndefined()
      await firstConn.close()

      // Pad .queue-commands.json to 1,000 confirmed entries (with executedQueueId at index 0) AND page older history on the Host!
      const existingQueueLedger = JSON.parse(await readFile(`${fileStem}.queue-commands.json`, 'utf8')) as {
        schemaVersion: 1
        target: typeof target
        commands: { id: string; hash: string; state: string }[]
      }
      expect(existingQueueLedger.commands[0]?.id).toBe(executedQueueId)
      while (existingQueueLedger.commands.length < 1000) {
        existingQueueLedger.commands.push({
          id: randomUUID(),
          hash: createHash('sha256').update(`pad-${existingQueueLedger.commands.length}`).digest('hex'),
          state: 'confirmed',
        })
      }
      await writeFile(`${fileStem}.queue-commands.json`, JSON.stringify(existingQueueLedger))

      // Add newer turns and window Host history so `promotedTurnId` sits behind `turnsNextCursor` (paged older history)!
      for (let i = 0; i < 4; i++) {
        const tid = randomUUID()
        host.action({ type: 'chat/turnStarted', turnId: tid, startedAt: new Date().toISOString(), message: { text: `Later ${i}`, origin: { kind: 0 } } })
        host.action({ type: 'chat/turnComplete', turnId: tid, duration: 1 })
      }
      host.historyWindow(2, 5)

      const secondConn = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
      try {
        await secondConn.open()
        const activeId = randomUUID()
        await secondConn.send(activeId, 'Active turn during eviction', undefined, async () => {}, undefined, { id: 'gpt-6' })

        // Enqueue one new item -> triggers eviction of index 0 (`executedQueueId`) from .queue-commands.json!
        const triggerEvictId = randomUUID()
        await secondConn.queue(triggerEvictId, 'Triggers eviction of oldest confirmed queue entry', undefined, async () => {}, undefined, { id: 'gpt-6' })

        const countBefore = host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length
        // Retrying the evicted `executedQueueId` (same content!) MUST hit O(1) evictedIds without fetching pages or dispatching!
        const methodsBeforeRetry = host.methods.filter((m) => m === 'fetchTurns').length
        await expect(
          secondConn.queue(executedQueueId, 'Execute once and never replay', undefined, async () => {}, undefined, { id: 'gpt-6' }),
        ).rejects.toThrow(/already exists in the original chat/i)
        expect(host.methods.filter((m) => m === 'fetchTurns').length).toBe(methodsBeforeRetry)
        const countAfter = host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length
        expect(countAfter).toBe(countBefore)

        // Queueing a brand-new UUID on a 205-turn long session after v2 eviction must NOT trigger any fetchTurns calls!
        await secondConn.close()
        host.historyText(205, 'Historical message')
        host.historyWindow(5, 5)
        const longSessionConn = new AgentHostConnection(target, root, (signal) => connectLocalAgentHost(host.endpoint, signal))
        try {
          await longSessionConn.open()
          const fetchCountBefore = host.methods.filter((m) => m === 'fetchTurns').length
          const freshNewQueueId = randomUUID()
          await longSessionConn.queue(freshNewQueueId, 'Brand new UUID after eviction', undefined, async () => {}, undefined, { id: 'gpt-6' })
          expect(host.methods.filter((m) => m === 'fetchTurns').length).toBe(fetchCountBefore)
          expect(longSessionConn.view.chat?.turns).toHaveLength(5)
        } finally {
          await longSessionConn.close()
        }
      } finally {
        await secondConn.close()
      }
    } finally {
      await firstConn.close()
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('migrates legacy v1 1000-entry queue ledgers without re-enqueueing evicted IDs and returns structured duplicate receipts over the gateway', async () => {
    const ownerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-v1-migration-owner-'))
    const callerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-v1-migration-caller-'))
    const host = await startAgentHostFixture()
    const ownerClientId = randomUUID()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: ownerClientId, machineName: 'Owner-B' } }
    const ownerFileStem = join(ownerDir, 'agent-host', createHash('sha256').update(agentHostKey(target)).digest('hex'))
    await mkdir(join(ownerDir, 'agent-host'), { recursive: true })

    // Simulate BOTH a turn promoted with `_meta.taskcontinuumSubmissionId` AND a historical turn identified ONLY by `turnId` (no _meta),
    // PLUS a valid native non-UUID queued item on the Host!
    const legacyEvictedId = randomUUID()
    const legacyTurnOnlyId = randomUUID()
    const legacyPromotedTurnId = randomUUID()
    host.action({
      type: 'chat/turnStarted',
      turnId: legacyTurnOnlyId,
      startedAt: new Date().toISOString(),
      message: { text: 'Legacy turnId-only turn without _meta', origin: { kind: 0 } },
    })
    host.action({ type: 'chat/turnComplete', turnId: legacyTurnOnlyId, duration: 2 })
    host.action({
      type: 'chat/turnStarted',
      turnId: legacyPromotedTurnId,
      startedAt: new Date().toISOString(),
      message: { text: 'Legacy promoted turn', origin: { kind: 0 }, _meta: { taskcontinuumSubmissionId: legacyEvictedId } },
    })
    host.action({ type: 'chat/turnComplete', turnId: legacyPromotedTurnId, duration: 3 })
    for (let idx = 0; idx < 6; idx++) {
      const tid = randomUUID()
      host.action({ type: 'chat/turnStarted', turnId: tid, startedAt: new Date().toISOString(), message: { text: `Recent ${idx}`, origin: { kind: 0 } } })
      host.action({ type: 'chat/turnComplete', turnId: tid, duration: 1 })
    }
    host.historyWindow(2, 5)
    // Add a valid non-UUID PendingMessage.id on the Host before migration!
    host.action({
      type: 'chat/pendingMessageSet',
      kind: 'queued',
      id: 'native-non-uuid-queued-item',
      message: { text: 'Native non-UUID queued item', origin: { kind: 0 } },
    })

    // Write a legacy schemaVersion: 1 .queue-commands.json with 1,000 entries and NO `evicted` property (exact e8f9534 post-eviction file!).
    const v1Commands = Array.from({ length: 1000 }, (_, idx) => ({
      id: randomUUID(),
      hash: createHash('sha256').update(`legacy-${idx}`).digest('hex'),
      state: 'confirmed',
    }))
    await writeFile(`${ownerFileStem}.queue-commands.json`, JSON.stringify({ schemaVersion: 1, target, commands: v1Commands }))

    let currentOwner = new AgentHostConnection(target, ownerDir, (signal) => connectLocalAgentHost(host.endpoint, signal), true)
    const gatewayServer = createServer()
    gatewayServer.listen(0, '127.0.0.1')
    await once(gatewayServer, 'listening')
    const gatewayPort = (gatewayServer.address() as { port: number }).port
    const token = randomUUID()
    attachAgentHostGateway(gatewayServer, {
      port: () => gatewayPort,
      authorize: async (suppliedToken, requestedTarget) => {
        expect(suppliedToken).toBe(token)
        expect(requestedTarget).toEqual(target)
        return {
          canSend: true,
          actor: { clientId: randomUUID(), machineName: 'Caller-Device', displayName: 'Alice' },
        }
      },
      connection: async () => currentOwner,
    })
    const encodedTarget = Buffer.from(JSON.stringify(target)).toString('base64url')
    const remoteConnection = new AgentHostConnection(target, callerDir, (signal) =>
      connectAgentHostWebSocket(
        `ws://127.0.0.1:${gatewayPort}/device/agent-host?target=${encodedTarget}`,
        { headers: { Authorization: `Bearer ${token}` } },
        signal,
      ),
    )

    try {
      await currentOwner.open()

      // 1. Direct owner upgrade retry of `legacyTurnOnlyId` (identified ONLY by turnId without _meta, in Host older page!)
      //    must NOT dispatch a 2nd pendingMessageSet AND must not fail on the non-UUID native queued item!
      const beforeDispatches = host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length
      await expect(
        currentOwner.queue(legacyTurnOnlyId, 'Legacy turnId-only turn without _meta', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/already exists in the original chat/i)
      expect(host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length).toBe(beforeDispatches)

      // Host removes the non-UUID item -> normal immediate send() and close() succeed cleanly (evictedIds contains only valid UUIDs)!
      host.action({ type: 'chat/pendingMessageRemoved', kind: 'queued', id: 'native-non-uuid-queued-item' })
      await expect.poll(() => currentOwner.view.chat?.queuedMessages).toBeUndefined()
      const postMigrationSendId = randomUUID()
      await currentOwner.send(postMigrationSendId, 'Send after non-UUID migration', undefined, async () => {}, undefined, { id: 'gpt-6' })
      host.action({ type: 'chat/turnComplete', turnId: postMigrationSendId, duration: 1 })
      await expect.poll(() => currentOwner.view.chat?.activeTurn).toBeUndefined()
      await currentOwner.close()

      // Re-window Host history so `legacyTurnOnlyId` is once again behind turnsNextCursor, reopen a fresh Owner connection,
      // and verify `legacyTurnOnlyId` is STILL rejected in 0 fetchTurns and 0 pendingMessageSet dispatches!
      host.historyWindow(2, 5)
      currentOwner = new AgentHostConnection(target, ownerDir, (signal) => connectLocalAgentHost(host.endpoint, signal), true)
      await currentOwner.open()
      const activeId = randomUUID()
      await currentOwner.send(activeId, 'Owner active turn after reopen', undefined, async () => {}, undefined, { id: 'gpt-6' })
      const fetchesBeforeReopenRetry = host.methods.filter((m) => m === 'fetchTurns').length
      await expect(
        currentOwner.queue(legacyTurnOnlyId, 'Legacy turnId-only turn without _meta', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/already exists in the original chat/i)
      expect(host.methods.filter((m) => m === 'fetchTurns').length).toBe(fetchesBeforeReopenRetry)
      expect(host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length).toBe(beforeDispatches)

      // 2. Remote caller queueing `legacyEvictedId` receives capability-1-compatible `validation` receipt — NOT `-32602` and NOT `uncertain`!
      await remoteConnection.open()
      await expect(
        remoteConnection.queue(legacyEvictedId, 'Legacy promoted turn', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/parameters were rejected before dispatch/i)
      expect(remoteConnection.view.state).toBe('connected')
      expect(remoteConnection.view.pendingTurn).toBeUndefined()

      // Remote caller can immediately queue a brand-new UUID afterwards without being blocked!
      const freshRemoteQueueId = randomUUID()
      await remoteConnection.queue(freshRemoteQueueId, 'Fresh follow-up after duplicate rejection', undefined, async () => {}, undefined, { id: 'gpt-6' })
      await expect.poll(() => remoteConnection.view.chat?.queuedMessages?.map((item) => item.id)).toEqual([freshRemoteQueueId])

      // 3. Enforce the 8-page budget on Owner when ONLY the remote caller has a legacy v1 1,000-entry ledger and Owner has 205 turns (40 pages)!
      await remoteConnection.close()
      await currentOwner.close()
      const cleanOwnerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-clean-owner-205-'))
      const legacyCallerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-legacy-caller-205-'))
      const legacyCallerStem = join(legacyCallerDir, 'agent-host', createHash('sha256').update(agentHostKey(target)).digest('hex'))
      await mkdir(join(legacyCallerDir, 'agent-host'), { recursive: true })
      await writeFile(`${legacyCallerStem}.queue-commands.json`, JSON.stringify({ schemaVersion: 1, target, commands: v1Commands }))

      host.historyText(205, 'Long history turn')
      host.historyWindow(5, 5)
      currentOwner = new AgentHostConnection(target, cleanOwnerDir, (signal) => connectLocalAgentHost(host.endpoint, signal), true)
      const legacyCallerConn = new AgentHostConnection(target, legacyCallerDir, (signal) =>
        connectAgentHostWebSocket(
          `ws://127.0.0.1:${gatewayPort}/device/agent-host?target=${encodedTarget}`,
          { headers: { Authorization: `Bearer ${token}` } },
          signal,
        ),
      )
      try {
        await currentOwner.open()
        await legacyCallerConn.open()
        const fetchesBefore205 = host.methods.filter((m) => m === 'fetchTurns').length
        const dispatchesBefore205 = host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length
        await expect(
          legacyCallerConn.queue(randomUUID(), 'Caller v1 budget check on 205-turn owner', undefined, async () => {}, undefined, { id: 'gpt-6' }),
        ).rejects.toThrow(/not ready|budget/i)
        const fetchesUsed = host.methods.filter((m) => m === 'fetchTurns').length - fetchesBefore205
        expect(fetchesUsed).toBeLessThanOrEqual(8)
        expect(currentOwner.view.chat?.turns.length ?? 0).toBeLessThanOrEqual(45)
        expect(host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length).toBe(dispatchesBefore205)
        expect(legacyCallerConn.view.pendingTurn).toBeUndefined()
      } finally {
        await legacyCallerConn.close()
        await rm(cleanOwnerDir, { recursive: true, force: true })
        await rm(legacyCallerDir, { recursive: true, force: true })
      }

      // 4. Slow Native history pages (2.1s/page -> 8 pages would take 16.8s > 15s receipt deadline):
      //    Owner enforces its 8s time budget and returns deterministic `unavailable` so caller settles as `failed`, NEVER `uncertain`!
      const slowOwnerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-slow-owner-'))
      const slowCallerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-slow-caller-'))
      const slowCallerStem = join(slowCallerDir, 'agent-host', createHash('sha256').update(agentHostKey(target)).digest('hex'))
      await mkdir(join(slowCallerDir, 'agent-host'), { recursive: true })
      await writeFile(`${slowCallerStem}.queue-commands.json`, JSON.stringify({ schemaVersion: 1, target, commands: v1Commands }))

      host.historyText(60, 'Slow history turn')
      host.historyWindow(5, 5)
      host.setFetchTurnsDelay(2_100)
      currentOwner = new AgentHostConnection(target, slowOwnerDir, (signal) => connectLocalAgentHost(host.endpoint, signal), true)
      const slowCallerConn = new AgentHostConnection(target, slowCallerDir, (signal) =>
        connectAgentHostWebSocket(
          `ws://127.0.0.1:${gatewayPort}/device/agent-host?target=${encodedTarget}`,
          { headers: { Authorization: `Bearer ${token}` } },
          signal,
        ),
      )
      try {
        await currentOwner.open()
        await slowCallerConn.open()
        const dispatchesBeforeSlow = host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length
        await expect(
          slowCallerConn.queue(randomUUID(), 'Slow pages must not leave caller uncertain', undefined, async () => {}, undefined, { id: 'gpt-6' }),
        ).rejects.toThrow(/not ready|timed out|budget/i)
        expect(host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length).toBe(dispatchesBeforeSlow)
        expect(slowCallerConn.view.pendingTurn).toBeUndefined()
      } finally {
        host.setFetchTurnsDelay(0)
        await slowCallerConn.close()
        await rm(slowOwnerDir, { recursive: true, force: true })
        await rm(slowCallerDir, { recursive: true, force: true })
      }
    } finally {
      await remoteConnection.close()
      await currentOwner.close()
      await new Promise<void>((resolve) => gatewayServer.close(() => resolve()))
      await host.close()
      await rm(ownerDir, { recursive: true, force: true })
      await rm(callerDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('guards standard subscribe gateways with nativeHistoryCursor and normalizes legacy duplicate receipts on read', async () => {
    // Reader-side normalization for reverse rolling upgrades from preview builds that emitted `reason: "duplicate"`:
    const sampleId = randomUUID()
    expect(queueDeliveryReceiptSchema.parse({ status: 'rejected', id: sampleId, reason: 'duplicate' })).toEqual({
      status: 'rejected',
      id: sampleId,
      reason: 'validation',
    })

    // Standard `subscribe` gateway (queue capability 1, NO paged/chunked/bounded capability) with nativeHistoryCursor set (`hasMore: true`):
    const stdGatewayHost = await startAgentHostFixture({
      taskcontinuumCanSend: true,
      taskcontinuumModelSelection: true,
      taskcontinuumModelConfig: true,
      taskcontinuumQueueDelivery: 1,
    })
    const callerDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-std-sub-gw-'))
    const target = { sessionId: stdGatewayHost.sessionId, chatId: stdGatewayHost.chatId, owner: { clientId: randomUUID(), machineName: 'Std-Owner' } }
    const callerStem = join(callerDir, 'agent-host', createHash('sha256').update(agentHostKey(target)).digest('hex'))
    await mkdir(join(callerDir, 'agent-host'), { recursive: true })

    const oldCompletedId = randomUUID()
    stdGatewayHost.action({
      type: 'chat/turnStarted',
      turnId: oldCompletedId,
      startedAt: new Date().toISOString(),
      message: { text: 'Completed turn in native older page', origin: { kind: 0 } },
    })
    stdGatewayHost.action({ type: 'chat/turnComplete', turnId: oldCompletedId, duration: 2 })
    for (let i = 0; i < 4; i++) {
      const tid = randomUUID()
      stdGatewayHost.action({ type: 'chat/turnStarted', turnId: tid, startedAt: new Date().toISOString(), message: { text: `Recent ${i}`, origin: { kind: 0 } } })
      stdGatewayHost.action({ type: 'chat/turnComplete', turnId: tid, duration: 1 })
    }
    stdGatewayHost.historyWindow(2, 5)
    // Active turn so queueing is attempted:
    stdGatewayHost.action({
      type: 'chat/turnStarted',
      turnId: randomUUID(),
      startedAt: new Date().toISOString(),
      message: { text: 'Running turn', origin: { kind: 0 } },
    })

    const v1Commands = Array.from({ length: 1000 }, (_, idx) => ({
      id: randomUUID(),
      hash: createHash('sha256').update(`std-v1-${idx}`).digest('hex'),
      state: 'confirmed',
    }))
    await writeFile(`${callerStem}.queue-commands.json`, JSON.stringify({ schemaVersion: 1, target, commands: v1Commands }))

    const callerConn = new AgentHostConnection(target, callerDir, (signal) => connectLocalAgentHost(stdGatewayHost.endpoint, signal))
    try {
      await callerConn.open()
      expect(callerConn.view.history?.hasMore).toBe(true)

      // Must NOT falsely treat empty `historyPage.beforeTurnId` as complete when `nativeHistoryCursor` is present!
      await expect(
        callerConn.queue(oldCompletedId, 'Completed turn in native older page', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/Update Task Continuum on the owner device|load earlier messages/i)
      expect(stdGatewayHost.dispatches).toHaveLength(0)
      expect(callerConn.view.pendingTurn).toBeUndefined()
    } finally {
      await callerConn.close()
      await stdGatewayHost.close()
      await rm(callerDir, { recursive: true, force: true })
    }
  })

  it('rechecks the monotonic 8s deadline after the final page resolves and preserves uncertain state if late-rejection save fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'continuum-ahp-final-boundaries-'))
    const host = await startAgentHostFixture()
    const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
    const stem = join(dir, 'agent-host', createHash('sha256').update(agentHostKey(target)).digest('hex'))
    await mkdir(join(dir, 'agent-host'), { recursive: true })

    // 1. Final page resolves and clears cursor, but synchronous pause pushes monotonic clock past 8,000ms -> must still refuse dispatch!
    host.historyText(4, 'Short two-page history')
    host.historyWindow(2, 5)
    host.action({
      type: 'chat/turnStarted',
      turnId: randomUUID(),
      startedAt: new Date().toISOString(),
      message: { text: 'Active turn', origin: { kind: 0 } },
    })
    const v1Commands = Array.from({ length: 1000 }, (_, idx) => ({
      id: randomUUID(),
      hash: createHash('sha256').update(`b-${idx}`).digest('hex'),
      state: 'confirmed',
    }))
    await writeFile(`${stem}.queue-commands.json`, JSON.stringify({ schemaVersion: 1, target, commands: v1Commands }))

    const conn = new AgentHostConnection(target, dir, (signal) => connectLocalAgentHost(host.endpoint, signal))
    let simulatedClock = 1_000
    const origFetchNative = Reflect.get(conn, 'fetchNativeHistory') as (...args: unknown[]) => Promise<void>
    Reflect.set(conn, 'fetchNativeHistory', async (...args: unknown[]) => {
      await origFetchNative.apply(conn, args)
      simulatedClock += 8_500
    })
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => simulatedClock)
    try {
      await conn.open()
      const dispatchesBefore = host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length
      await expect(
        conn.queue(randomUUID(), 'Final page resolved after monotonic deadline', undefined, async () => {}, undefined, { id: 'gpt-6' }),
      ).rejects.toThrow(/timed out/i)
      expect(host.dispatches.filter((item) => (item as { type?: string }).type === 'chat/pendingMessageSet').length).toBe(dispatchesBefore)
    } finally {
      nowSpy.mockRestore()
      await conn.close()
    }

    // 2. Late negative gateway receipt where save() fails must rollback in-memory state to `uncertain` and surface explicit save error!
    const gwDir = await mkdtemp(join(tmpdir(), 'continuum-ahp-late-save-fail-'))
    const gwHost = await startAgentHostFixture({
      taskcontinuumCanSend: true,
      taskcontinuumModelSelection: true,
      taskcontinuumModelConfig: true,
      taskcontinuumQueueDelivery: 1,
    })
    const gwTarget = { sessionId: gwHost.sessionId, chatId: gwHost.chatId, owner: { clientId: randomUUID(), machineName: 'GW-Owner' } }
    const gwConn = new AgentHostConnection(gwTarget, gwDir, (signal) => connectLocalAgentHost(gwHost.endpoint, signal))
    try {
      await gwConn.open()
      let resolveLateReceipt!: (value: unknown) => void
      const latePromise = new Promise((resolve) => { resolveLateReceipt = resolve })
      Reflect.set(gwConn, 'requestExtension', () => latePromise)
      const origTimeout = AbortSignal.timeout
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => origTimeout(20))
      const lateQueueId = randomUUID()
      try {
        await expect(
          gwConn.queue(lateQueueId, 'Times out before late rejection arrives', undefined, async () => {}, undefined, { id: 'gpt-6' }),
        ).rejects.toThrow()
      } finally {
        timeoutSpy.mockRestore()
      }
      expect(gwConn.view.pendingTurn).toEqual({ id: lateQueueId, state: 'uncertain' })

      // Inject a persistence failure on the next save() and deliver the late negative receipt:
      const origSave = Reflect.get(gwConn, 'save') as () => Promise<void>
      Reflect.set(gwConn, 'save', async () => { throw new Error('Simulated disk full') })
      resolveLateReceipt({ status: 'rejected', id: lateQueueId, reason: 'busy' })
      await expect.poll(() => gwConn.view.error).toMatch(/Delivery confirmation could not be saved/i)
      // Must NOT silently clear pendingTurn when disk still holds `uncertain`!
      expect(gwConn.view.pendingTurn).toEqual({ id: lateQueueId, state: 'uncertain' })
      Reflect.set(gwConn, 'save', origSave)

      // 3. Also verify that if the FIRST post-timeout `uncertain` save() fails (e.g. EEXIST), the original save error is thrown,
      //    AND once storage recovers, a late `rejected/validation` receipt STILL settles to `failed` on disk and unblocks the next UUID!
      const gwDirFirstFail = await mkdtemp(join(tmpdir(), 'continuum-ahp-first-save-fail-'))
      const gwConnFirstFail = new AgentHostConnection(gwTarget, gwDirFirstFail, (signal) => connectLocalAgentHost(gwHost.endpoint, signal))
      try {
        await gwConnFirstFail.open()
        const realRequestExtension = Reflect.get(gwConnFirstFail, 'requestExtension') as (...args: unknown[]) => Promise<unknown>
        let resolveFirstFailLate!: (value: unknown) => void
        const firstFailLatePromise = new Promise((resolve) => { resolveFirstFailLate = resolve })
        let interceptSubmit = true
        Reflect.set(gwConnFirstFail, 'requestExtension', (...args: unknown[]) => {
          if (interceptSubmit) {
            interceptSubmit = false
            return firstFailLatePromise
          }
          return realRequestExtension.apply(gwConnFirstFail, args)
        })

        const realFirstConnSave = Reflect.get(gwConnFirstFail, 'save') as () => Promise<void>
        let saveCalls = 0
        Reflect.set(gwConnFirstFail, 'save', async () => {
          saveCalls += 1
          // Call #1 is `pending` before dispatch; Call #2 is the post-timeout `uncertain` save!
          if (saveCalls === 2) {
            const eexist = Object.assign(new Error('EEXIST: temporary lock contention'), { code: 'EEXIST' })
            throw eexist
          }
          return realFirstConnSave.apply(gwConnFirstFail)
        })

        const firstFailId = randomUUID()
        const shortTimeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => origTimeout(20))
        try {
          await expect(
            gwConnFirstFail.queue(firstFailId, 'Initial uncertain save fails with EEXIST', undefined, async () => {}, undefined, { id: 'gpt-6' }),
          ).rejects.toThrow(/EEXIST/)
        } finally {
          shortTimeoutSpy.mockRestore()
        }
        expect(gwConnFirstFail.view.pendingTurn).toEqual({ id: firstFailId, state: 'uncertain' })

        // Storage recovers (saveCalls >= 3 uses realFirstConnSave), and the late authoritative rejection arrives:
        resolveFirstFailLate({ status: 'rejected', id: firstFailId, reason: 'validation' })
        await expect.poll(() => gwConnFirstFail.view.pendingTurn).toBeUndefined()

        // Verify disk now holds `failed` (not stale `pending`) and a fresh UUID queues cleanly!
        Reflect.set(gwConnFirstFail, 'requestExtension', (
          _active: unknown,
          method: string,
          params: { action?: { id?: string; message?: unknown } },
        ) => {
          if (method === 'taskcontinuum/submitQueuedMessage' && params.action?.id) {
            gwHost.action({
              type: 'chat/pendingMessageSet',
              kind: 'queued',
              id: params.action.id,
              message: params.action.message,
            })
            return Promise.resolve({ status: 'confirmed', id: params.action.id })
          }
          return realRequestExtension.apply(gwConnFirstFail, [_active, method, params])
        })
        const nextFreshUuid = randomUUID()
        await gwConnFirstFail.queue(nextFreshUuid, 'Unblocked after late rejection settled', undefined, async () => {}, undefined, { id: 'gpt-6' })
        await expect.poll(() => gwConnFirstFail.view.chat?.queuedMessages?.map((m) => m.id)).toContain(nextFreshUuid)
      } finally {
        await gwConnFirstFail.close()
        await rm(gwDirFirstFail, { recursive: true, force: true })
      }
    } finally {
      await gwConn.close()
      await gwHost.close()
      await rm(gwDir, { recursive: true, force: true })
      await host.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})