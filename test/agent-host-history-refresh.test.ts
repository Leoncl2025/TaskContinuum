// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { ChatState, Snapshot } from '@microsoft/agent-host-protocol'
import type { AhpTransport } from '@microsoft/agent-host-protocol/client'
import { AgentHostConnection } from '../src/main/agentHostConnection'
import { connectLocalAgentHost } from '../src/main/agentHostTransport'
import { startAgentHostFixture } from './agent-host-fixture'

it.each([59_999, 60_000])('uses a 60-second deadline for a chat snapshot delayed by %i ms', async (delay) => {
  const directory = await mkdtemp(join(tmpdir(), 'continuum-history-deadline-'))
  const host = await startAgentHostFixture()
  const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
  let release!: () => void
  let received!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const snapshotReceived = new Promise<void>((resolve) => { received = resolve })
  const connection = new AgentHostConnection(target, directory, async (signal) => {
    const transport = await connectLocalAgentHost(host.endpoint, signal)
    return {
      send: (message) => transport.send(message),
      recv: async () => {
        const frame = await transport.recv()
        if (frame?.kind === 'text') {
          const message = JSON.parse(frame.text) as { result?: { snapshot?: Snapshot } }
          if (message.result?.snapshot?.resource === target.chatId) {
            received()
            await gate
          }
        }
        return frame
      },
      close: () => { release(); return transport.close() },
    }
  })
  try {
    host.historyText(2, 'Slow original history')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const result = connection.open().catch((error: unknown) => error)
    await snapshotReceived
    await vi.advanceTimersByTimeAsync(delay)
    release()
    if (delay < 60_000) {
      expect(await result).toBeUndefined()
      expect(connection.state).toBe('connected')
      expect(connection.view.chat?.turns).toHaveLength(2)
    } else {
      expect(await result).toHaveProperty('timeoutMs', 60_000)
      expect(connection.state).toBe('offline')
    }
    expect(host.dispatches).toEqual([])
    expect(host.methods).not.toContain('createSession')
  } finally {
    release()
    vi.useRealTimers()
    await connection.close()
    await host.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it.each(['reconnect', 'cached-restart'] as const)('keeps verified history visible until a fresh chat snapshot arrives during %s', async (mode) => {
  const directory = await mkdtemp(join(tmpdir(), 'continuum-history-refresh-'))
  const host = await startAgentHostFixture()
  const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
  let connection = new AgentHostConnection(target, directory, (signal) => connectLocalAgentHost(host.endpoint, signal))
  let unlisten: (() => void) | undefined
  try {
    host.historyText(2, 'Previously verified answer')
    await connection.open()
    expect(connection.view.chat?.turns).toHaveLength(2)
    if (mode === 'cached-restart') {
      await connection.close()
      const name = (await readdir(join(directory, 'agent-host'))).find((name) => name.endsWith('.cache.json'))!
      const file = join(directory, 'agent-host', name)
      const cached = JSON.parse(await readFile(file, 'utf8')) as { chat: Snapshot }
      cached.chat.fromSeq = 10000
      await writeFile(file, JSON.stringify(cached))
      connection = new AgentHostConnection(target, directory, (signal) => connectLocalAgentHost(host.endpoint, signal))
    } else {
      host.drop()
      await expect.poll(() => connection.state).toBe('offline')
    }
    host.historyText(0, '')
    const intermediate: (ChatState | undefined)[] = []
    unlisten = connection.listen((event) => {
      if (event.type === 'snapshot' && event.snapshot.resource === target.sessionId) intermediate.push(connection.view.chat)
    })

    await connection.open()
    expect(intermediate).toHaveLength(1)
    expect(intermediate[0]?.turns).toHaveLength(2)
    expect(intermediate[0]?.turns[0].responseParts).toContainEqual({ kind: 'markdown', id: 'answer-0', content: 'Previously verified answer' })
    expect(connection.view.chat?.turns).toEqual([])
    host.action({ type: 'chat/turnStarted', turnId: 'live-turn', startedAt: new Date().toISOString(),
      message: { text: 'New original request', origin: { kind: 'user' } } })
    host.action({ type: 'chat/responsePart', turnId: 'live-turn', part: { kind: 'markdown', id: 'live-answer', content: '' } })
    host.action({ type: 'chat/delta', turnId: 'live-turn', partId: 'live-answer', content: 'Incremental update' })
    await expect.poll(() => connection.view.chat?.activeTurn?.responseParts).toContainEqual({ kind: 'markdown', id: 'live-answer', content: 'Incremental update' })
    host.action({ type: 'chat/turnComplete', turnId: 'live-turn', duration: 1 })
    await expect.poll(() => connection.view.chat?.turns).toHaveLength(1)
    expect(host.dispatches).toEqual([])
    expect(host.methods).not.toContain('createSession')
  } finally {
    unlisten?.()
    await connection.close()
    await host.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('retains the last verified history when a reconnect returns an invalid chat snapshot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'continuum-invalid-history-refresh-'))
  const host = await startAgentHostFixture()
  const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-B' } }
  let corrupt = false
  const connection = new AgentHostConnection(target, directory, async (signal) => {
    const transport = await connectLocalAgentHost(host.endpoint, signal)
    const wrapped: AhpTransport = {
      send: (message) => transport.send(message),
      recv: async () => {
        const frame = await transport.recv()
        if (corrupt && frame?.kind === 'text') {
          const message = JSON.parse(frame.text) as { result?: { snapshot?: Snapshot } }
          const snapshot = message.result?.snapshot
          if (snapshot?.resource === target.chatId) {
            (snapshot.state as ChatState).resource = 'ahp-chat:/different-chat'
            return { kind: 'text', text: JSON.stringify(message) }
          }
        }
        return frame
      },
      close: () => transport.close(),
    }
    return wrapped
  })
  try {
    host.historyText(2, 'Last verified history')
    await connection.open()
    host.drop()
    await expect.poll(() => connection.state).toBe('offline')
    corrupt = true
    await expect(connection.open()).rejects.toThrow('invalid chat state')
    expect(connection.view.state).toBe('offline')
    expect(connection.view.chat?.turns).toHaveLength(2)
    expect(connection.view.error).toBeTruthy()
    expect(host.dispatches).toEqual([])
  } finally {
    await connection.close()
    await host.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('emits cached disk history immediately while a slow remote handshake is still connecting, consumes inline initialSubscriptions, pipelines models, and wakes from backoff', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'continuum-fast-connect-'))
  const host = await startAgentHostFixture()
  const target = { sessionId: host.sessionId, chatId: host.chatId, owner: { clientId: randomUUID(), machineName: 'Owner-Fast' } }

  // 1. Seed a verified .cache.json on disk by opening and closing once:
  host.historyText(2, 'Instant cached disk answer')
  const seed = new AgentHostConnection(target, directory, (signal) => connectLocalAgentHost(host.endpoint, signal))
  await seed.open()
  await seed.close()

  // 2. Reopen over a gated transport that stalls handshake AND chat snapshot:
  let releaseTransport!: () => void
  const transportGate = new Promise<void>((resolve) => { releaseTransport = resolve })
  let releaseChatSubscribe!: () => void
  const chatSubscribeGate = new Promise<void>((resolve) => { releaseChatSubscribe = resolve })
  const subscribedChannels: string[] = []
  let sawModelsBeforeChatFinished = false
  let chatSnapshotReleased = false

  const statesDuringConnect: { state: string; turns: number }[] = []
  const connection = new AgentHostConnection(target, directory, async (signal) => {
    await transportGate
    const raw = await connectLocalAgentHost(host.endpoint, signal)
    return {
      send: async (frame) => {
        const parsed = (typeof frame === 'string' ? JSON.parse(frame) : frame) as {
          method?: string
          params?: { channel?: string; initialSubscriptions?: string[] }
        }
        if (parsed.method === 'subscribe' && parsed.params?.channel) {
          subscribedChannels.push(parsed.params.channel)
        }
        return raw.send(frame)
      },
      recv: async () => {
        const frame = await raw.recv()
        if (frame?.kind === 'text') {
          const msg = JSON.parse(frame.text) as { id?: number; result?: { protocolVersion?: string; snapshots?: Snapshot[]; snapshot?: Snapshot } }
          // Simulate Gateway returning inline session snapshot in initialize response:
          if (msg.result?.protocolVersion && Array.isArray(msg.result.snapshots)) {
            msg.result.snapshots = [{
              resource: target.sessionId,
              fromSeq: 1,
              state: {
                provider: 'copilotcli',
                title: 'Original Host chat',
                status: 1,
                lifecycle: 'ready',
                activeClients: [],
                chats: [{ resource: target.chatId, title: 'Original Host chat', status: 1, modifiedAt: new Date().toISOString() }],
                defaultChat: target.chatId,
              },
            } as unknown as Snapshot]
            return { kind: 'text', text: JSON.stringify(msg) }
          }
          if (msg.result?.snapshot?.resource === 'ahp-root://') {
            if (!chatSnapshotReleased) sawModelsBeforeChatFinished = true
          }
          if (msg.result?.snapshot?.resource === target.chatId) {
            await chatSubscribeGate
            chatSnapshotReleased = true
          }
        }
        return frame
      },
      close: () => raw.close(),
    }
  })

  const unlisten = connection.listen((event) => {
    if (event.type === 'state') {
      statesDuringConnect.push({
        state: connection.view.state,
        turns: connection.view.chat?.turns.length ?? 0,
      })
    }
  })

  const releaseWatch = connection.retain()
  try {
    const openPromise = connection.open()
    const modelsPromise = connection.models()

    // P0-1: Before transportGate even opens, cached history is ALREADY emitted!
    await expect.poll(() => statesDuringConnect.some((s) => s.state === 'connecting' && s.turns === 2)).toBe(true)
    expect(connection.view.chat?.turns[0]?.responseParts).toContainEqual({
      kind: 'markdown',
      id: 'answer-0',
      content: 'Instant cached disk answer',
    })

    // Release transport handshake, keep chat snapshot held briefly so pipelined ahp-root:// overtakes it:
    releaseTransport()
    await expect.poll(() => subscribedChannels.includes('ahp-root://')).toBe(true)
    releaseChatSubscribe()

    await openPromise
    const models = await modelsPromise
    expect(connection.state).toBe('connected')
    expect(models.map((m) => m.id)).toContain('gpt-6')
    // P1-3a: Inline session snapshot skipped redundant subscribe(sessionId), and models pipelined concurrently with subscribe(chatId)!
    expect(subscribedChannels).not.toContain(target.sessionId)
    expect(sawModelsBeforeChatFinished).toBe(true)

    // P1-2: Simulate offline backoff and verify wake() interrupts long retry timer immediately:
    let failConnect = true
    const wakeDir = await mkdtemp(join(tmpdir(), 'continuum-wake-connect-'))
    const wakeConn = new AgentHostConnection(target, wakeDir, async (signal) => {
      if (failConnect) throw new Error('Simulated tunnel offline')
      return connectLocalAgentHost(host.endpoint, signal)
    })
    const releaseWakeWatch = wakeConn.retain()
    try {
      await expect(wakeConn.open()).rejects.toThrow('Simulated tunnel offline')
      expect(wakeConn.state).toBe('offline')
      // Flip network healthy and invoke wake() — reconnects immediately without waiting for exponential timer!
      failConnect = false
      wakeConn.wake()
      await expect.poll(() => wakeConn.state, { timeout: 3000 }).toBe('connected')
    } finally {
      releaseWakeWatch()
      await wakeConn.close()
      await rm(wakeDir, { recursive: true, force: true })
    }
  } finally {
    releaseWatch()
    releaseTransport()
    releaseChatSubscribe()
    unlisten()
    await connection.close()
    await host.close()
    await rm(directory, { recursive: true, force: true })
  }
})