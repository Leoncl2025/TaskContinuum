// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentHostRegistry } from '../src/main/agentHostRegistry'
import type { AgentHostEndpoint } from '../src/main/agentHostProtocol'
import { agentHostProtocolDescription } from '../src/shared/agentHost'

const mocks = vi.hoisted(() => ({
  discover: vi.fn(),
  connect: vi.fn(),
  client: vi.fn(),
}))
vi.mock('../src/main/agentHostTransport', () => ({
  discoverAgentHosts: mocks.discover,
  connectLocalAgentHost: mocks.connect,
}))
vi.mock('@microsoft/agent-host-protocol/client', () => ({ AhpClient: mocks.client }))

const hostWarning = `A local Agent Host could not be read. Check that it is running and supports ${agentHostProtocolDescription}.`
const skipWarning = 'Some local Agent Host sessions could not be read and were skipped.'
const cleanupWarning = 'Some local Agent Host session subscriptions could not be released.'
const privateError = 'Could not restore C:\\private\\missing-project: internal RPC failure'
const owner = { clientId: '11111111-1111-4111-8111-111111111111', machineName: 'Test-owner' }
const endpoint: AgentHostEndpoint = {
  schemaVersion: 2, type: 'standalone', pid: 1, instanceId: 'fixture-host',
  connectionToken: 'test-only-connection-token', protocolVersion: '0.9.0',
  endpoint: { type: 'tcp', host: '127.0.0.1', port: 12345 },
}
const item = (id: string, provider = 'copilotcli') => ({
  resource: `copilotcli:/${id}`, title: `${id} session`, provider,
})
const older = item('older'), brokenOne = item('broken-one'), brokenTwo = item('broken-two'), newer = item('newer')
const chat = (id: string) => ({ resource: `ahp-chat:/${id}`, title: `${id} chat`, modifiedAt: '2026-09-20T00:00:00Z' })
const snapshot = (resource: string, chats: unknown[]) => ({ snapshot: { resource, state: { provider: 'copilotcli', chats } } })
type Page = { items: ReturnType<typeof item>[]; nextCursor?: string }

function fixture(
  pages: Page[] = [{ items: [older, brokenOne, brokenTwo], nextCursor: 'page-two' }, { items: [newer] }],
  snapshots = new Map<string, unknown>([
    [older.resource, snapshot(older.resource, [chat('older')])],
    [newer.resource, snapshot(newer.resource, [chat('newer')])],
  ]),
) {
  const client = {
    connect: vi.fn(),
    initialize: vi.fn(async () => ({ protocolVersion: '0.9.0', serverSeq: 0, snapshots: [] })),
    request: vi.fn(async (method: string, params: { channel: string; cursor?: string }) => {
      if (method === 'listSessions') return pages[params.cursor ? 1 : 0]
      if (method === 'subscribe' && snapshots.has(params.channel)) return snapshots.get(params.channel)
      throw new Error(privateError)
    }),
    unsubscribe: vi.fn<(resource: string) => Promise<void>>(async () => {}),
    shutdown: vi.fn(async () => {}),
  }
  mocks.client.mockImplementation(function () { return client })
  const registry = new AgentHostRegistry('unused-profile', ['unused-discovery'], async () => owner)
  return { registry, client, snapshots }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.discover.mockResolvedValue([endpoint])
  mocks.connect.mockResolvedValue({})
})

describe('AgentHostRegistry session listing', () => {
  it('skips two unrestorable sessions without losing later entries or pagination', async () => {
    const { registry, client } = fixture()
    const result = await registry.list()
    expect(result.sessions.map((session) => session.sessionId)).toEqual([older.resource, newer.resource])
    expect(result.sessions.map((session) => session.title)).toEqual(['older chat', 'newer chat'])
    expect(result.warnings).toEqual([skipWarning])
    expect(JSON.stringify(result)).not.toContain(privateError)
    expect(JSON.stringify(result)).not.toContain('C:\\private')
    expect(client.request.mock.calls.filter(([method]) => method === 'subscribe').map(([, params]) => params.channel))
      .toEqual([older.resource, brokenOne.resource, brokenTwo.resource, newer.resource])
    expect(client.request.mock.calls.filter(([method]) => method === 'listSessions')).toEqual([
      ['listSessions', { channel: 'ahp-root://', limit: 100 }],
      ['listSessions', { channel: 'ahp-root://', limit: 100, cursor: 'page-two' }],
    ])
    expect(client.unsubscribe.mock.calls).toEqual([[older.resource], [newer.resource]])
    expect(client.shutdown).toHaveBeenCalledOnce()
    expect(mocks.connect.mock.calls[0][1].aborted).toBe(true)
  })

  it.each([
    ['missing snapshot', {}],
    ['wrong resource', snapshot(newer.resource, [chat('partial')])],
    ['wrong provider', { snapshot: { resource: brokenOne.resource, state: { provider: 'other-provider', chats: [chat('partial')] } } }],
    ['invalid chats', { snapshot: { resource: brokenOne.resource, state: { provider: 'copilotcli', chats: {} } } }],
    ['invalid later chat', snapshot(brokenOne.resource, [chat('partial'), { ...chat('invalid'), resource: 'not-an-ahp-chat' }])],
  ])('discards the entire item and unsubscribes after a %s', async (_label, invalid) => {
    const { registry, client, snapshots } = fixture([{ items: [older, brokenOne, newer] }])
    snapshots.set(brokenOne.resource, invalid)
    const result = await registry.list()
    expect(result.sessions.map((session) => session.sessionId)).toEqual([older.resource, newer.resource])
    expect(result.sessions.some((session) => session.chatId === 'ahp-chat:/partial')).toBe(false)
    expect(result.warnings).toEqual([skipWarning])
    expect(client.unsubscribe.mock.calls).toEqual([[older.resource], [brokenOne.resource], [newer.resource]])
  })

  it('retains valid chats and continues pages when unsubscribe fails', async () => {
    const { registry, client } = fixture([{ items: [older], nextCursor: 'page-two' }, { items: [newer] }])
    client.unsubscribe.mockRejectedValue(new Error(privateError))
    const result = await registry.list()
    expect(result.sessions.map((session) => session.sessionId)).toEqual([older.resource, newer.resource])
    expect(result.warnings).toEqual([cleanupWarning])
    expect(result.warnings).not.toContain(hostWarning)
    expect(JSON.stringify(result)).not.toContain(privateError)
    expect(client.unsubscribe.mock.calls).toEqual([[older.resource], [newer.resource]])
    expect(client.shutdown).toHaveBeenCalledOnce()
  })

  it('still cleans up rejected snapshots without letting cleanup errors stop enumeration', async () => {
    const { registry, client, snapshots } = fixture([{ items: [brokenOne, newer] }])
    snapshots.set(brokenOne.resource, snapshot(brokenOne.resource, [chat('partial'), null]))
    client.unsubscribe.mockRejectedValueOnce(new Error(privateError))
    const result = await registry.list()
    expect(result.sessions.map((session) => session.sessionId)).toEqual([newer.resource])
    expect(result.warnings).toEqual([skipWarning, cleanupWarning])
    expect(client.unsubscribe.mock.calls).toEqual([[brokenOne.resource], [newer.resource]])
  })

  it('deduplicates the skip warning across local Hosts', async () => {
    mocks.discover.mockResolvedValue([endpoint, { ...endpoint, instanceId: 'second-fixture-host' }])
    const { registry } = fixture([{ items: [brokenOne, brokenTwo] }])
    expect(await registry.list()).toEqual({ sessions: [], warnings: [skipWarning] })
  })

  it('retains the provider filter, hidden-chat filtering and read-only conversion', async () => {
    const unsupported = item('unsupported', 'another-provider')
    const createdItem = { ...newer, createdAt: '2026-09-19T08:30:00Z' }
    const { registry, client, snapshots } = fixture([{ items: [unsupported, createdItem] }])
    snapshots.set(newer.resource, snapshot(newer.resource, [
      { resource: 'invalid-hidden-id', interactivity: 'hidden' },
      { ...chat('newer'), title: '', interactivity: 'read-only' },
    ]))
    const result = await registry.list()
    expect(result.sessions).toEqual([{
      sessionId: newer.resource, chatId: 'ahp-chat:/newer', owner, provider: 'copilotcli',
      title: newer.title, updatedAt: '2026-09-20T00:00:00Z', createdAt: '2026-09-19T08:30:00Z', canSend: false,
    }])
    expect(result.warnings).toEqual([])
    expect(client.request.mock.calls.filter(([method]) => method === 'subscribe').map(([, params]) => params.channel)).toEqual([newer.resource])
  })

  it('preserves the global chat limit while staging a multi-chat item', async () => {
    const { registry, client, snapshots } = fixture([{ items: [older, newer], nextCursor: 'page-two' }, { items: [brokenOne] }])
    snapshots.set(older.resource, snapshot(older.resource, Array.from({ length: 999 }, (_, index) => chat(`older-${index}`))))
    snapshots.set(newer.resource, snapshot(newer.resource, [chat('newer-first'), chat('newer-second')]))
    const result = await registry.list()
    expect(result.sessions).toHaveLength(1000)
    expect(result.sessions.at(-1)?.chatId).toBe('ahp-chat:/newer-first')
    expect(result.warnings).toEqual([])
    expect(client.request.mock.calls.filter(([method]) => method === 'listSessions')).toHaveLength(1)
    expect(client.unsubscribe.mock.calls).toEqual([[older.resource], [newer.resource]])
  })

  it.each(['connection', 'initialize', 'listSessions'])('keeps a %s failure at Host scope', async (stage) => {
    const { registry, client } = fixture()
    if (stage === 'connection') mocks.connect.mockRejectedValueOnce(new Error(privateError))
    else if (stage === 'initialize') client.initialize.mockRejectedValueOnce(new Error(privateError))
    else client.request.mockRejectedValueOnce(new Error(privateError))
    expect(await registry.list()).toEqual({ sessions: [], warnings: [hostWarning] })
    expect(client.unsubscribe).not.toHaveBeenCalled()
    expect(client.shutdown).toHaveBeenCalledTimes(stage === 'connection' ? 0 : 1)
  })

  it('keeps successful earlier items when a later catalog page fails at Host scope', async () => {
    const { registry, client } = fixture()
    client.request.mockImplementation(async (method, params) => {
      if (method === 'subscribe') return snapshot(older.resource, [chat('older')])
      if (!params.cursor) return { items: [older], nextCursor: 'page-two' }
      throw new Error(privateError)
    })
    const result = await registry.list()
    expect(result.sessions.map((session) => session.sessionId)).toEqual([older.resource])
    expect(result.warnings).toEqual([hostWarning])
    expect(client.shutdown).toHaveBeenCalledOnce()
  })

  it('reads AHP 1.0 SessionSummary.chats directly from listSessions without per-session subscribe RPCs', async () => {
    const summaryItems = [
      {
        resource: 'copilotcli:/fast-1',
        title: 'Fast summary session',
        provider: 'copilotcli',
        createdAt: '2026-11-18T09:00:00Z',
        modifiedAt: '2026-11-20T12:30:00Z',
        chats: [
          { resource: 'ahp-chat:/fast-1/hidden', title: 'Hidden', interactivity: 'hidden' },
          { resource: 'ahp-chat:/fast-1/main', title: 'Review latest PR', interactivity: 'full' },
        ],
      },
      {
        resource: 'copilotcli:/fast-corrupt',
        title: 'Corrupt summary',
        provider: 'copilotcli',
        modifiedAt: '2026-11-20T12:00:00Z',
        chats: [{ resource: 'not-valid-chat', title: 'Bad' }],
      },
    ]
    const { registry, client } = fixture([{ items: summaryItems as unknown as ReturnType<typeof item>[] }])
    const result = await registry.list()
    expect(result.sessions).toEqual([{
      sessionId: 'copilotcli:/fast-1',
      chatId: 'ahp-chat:/fast-1/main',
      owner,
      title: 'Review latest PR',
      provider: 'copilotcli',
      createdAt: '2026-11-18T09:00:00Z',
      updatedAt: '2026-11-20T12:30:00Z',
      canSend: true,
    }])
    expect(result.warnings).toEqual([skipWarning])
    // Zero per-session subscribe or unsubscribe round-trips!
    expect(client.request.mock.calls.filter(([method]) => method === 'subscribe')).toEqual([])
    expect(client.unsubscribe).not.toHaveBeenCalled()
  })

  it('disposes a single-chat Copilot session via disposeSession, preserves hidden/visible sibling chats via disposeChat, and enforces beforeCommit authorization', async () => {
    const { registry, client, snapshots } = fixture()
    snapshots.set('copilotcli:/single', snapshot('copilotcli:/single', [chat('only')]))
    snapshots.set('ahp-chat:/only', { snapshot: { resource: 'ahp-chat:/only', state: {} } })
    snapshots.set('copilotcli:/multi', snapshot('copilotcli:/multi', [chat('first'), chat('second')]))
    snapshots.set('ahp-chat:/second', { snapshot: { resource: 'ahp-chat:/second', state: {} } })
    snapshots.set('copilotcli:/with-hidden', snapshot('copilotcli:/with-hidden', [
      chat('visible-target'),
      { ...chat('hidden-sibling'), interactivity: 'hidden' },
    ]))
    snapshots.set('ahp-chat:/visible-target', { snapshot: { resource: 'ahp-chat:/visible-target', state: {} } })

    const disposedSessions: string[] = []
    const disposedChats: string[] = []
    client.request.mockImplementation(async (method: string, params: { channel: string }) => {
      if (method === 'listSessions') return { items: [item('single'), item('multi'), item('with-hidden')] }
      if (method === 'subscribe' && snapshots.has(params.channel)) return snapshots.get(params.channel)
      if (method === 'disposeSession') {
        disposedSessions.push(params.channel)
        return {}
      }
      if (method === 'disposeChat') {
        disposedChats.push(params.channel)
        return {}
      }
      throw new Error(`Unexpected method ${method}`)
    })

    await registry.disposeSession({ sessionId: 'copilotcli:/single', chatId: 'ahp-chat:/only', owner })
    expect(disposedSessions).toEqual(['copilotcli:/single'])
    expect(disposedChats).toEqual([])

    // Multi-chat visible sibling -> disposeChat only
    await registry.disposeSession({ sessionId: 'copilotcli:/multi', chatId: 'ahp-chat:/second', owner })
    expect(disposedSessions).toEqual(['copilotcli:/single'])
    expect(disposedChats).toEqual(['ahp-chat:/second'])

    // Visible chat + hidden sibling chat -> MUST NOT wipe whole session, uses disposeChat!
    await registry.disposeSession({ sessionId: 'copilotcli:/with-hidden', chatId: 'ahp-chat:/visible-target', owner })
    expect(disposedSessions).toEqual(['copilotcli:/single'])
    expect(disposedChats).toEqual(['ahp-chat:/second', 'ahp-chat:/visible-target'])

    // Revoked beforeCommit check after discovery blocks native disposal!
    let checkCalls = 0
    await expect(
      registry.disposeSession(
        { sessionId: 'copilotcli:/single', chatId: 'ahp-chat:/only', owner },
        undefined,
        async () => {
          checkCalls++
          if (checkCalls >= 2) throw new Error('Authorization revoked mid-flight')
        },
      ),
    ).rejects.toThrow('Authorization revoked mid-flight')
    expect(disposedSessions).toEqual(['copilotcli:/single'])
  })

  it('connects directly on a single local host without a throwaway probe client, reuses cached multi-host endpoints, and falls back when stale', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'continuum-registry-fast-'))
    try {
      const target = { sessionId: older.resource, chatId: 'ahp-chat:/older', owner }
      let createdClients = 0
      const neverEnding = () => ({ next: () => new Promise<IteratorResult<never>>(() => {}) })
      const makeClient = (shouldFailTarget = false) => ({
        connectionState: { status: 'open' as const },
        connect: vi.fn(),
        initialize: vi.fn(async () => ({ protocolVersion: '0.9.0', serverSeq: 1, snapshots: [] })),
        stateChanges: () => ({ [Symbol.asyncIterator]: neverEnding }),
        attachSubscription: vi.fn(() => ({ [Symbol.asyncIterator]: neverEnding, close: vi.fn() })),
        subscribe: vi.fn(async (resource: string) => {
          if (shouldFailTarget) throw new Error('Stale endpoint')
          const result = resource === older.resource
            ? { snapshot: { resource: older.resource, fromSeq: 1, state: { provider: 'copilotcli', chats: [chat('older')] } } }
            : { snapshot: { resource: 'ahp-chat:/older', fromSeq: 1, state: { resource: 'ahp-chat:/older', title: 'older chat', status: 1, modifiedAt: '2026-09-20T00:00:00Z', turns: [] } } }
          return { result, subscription: { [Symbol.asyncIterator]: neverEnding, close: vi.fn() } }
        }),
        request: vi.fn(async (method: string, params: { channel: string }) => {
          if (shouldFailTarget) throw new Error('Stale endpoint')
          if (method === 'initialize') return { protocolVersion: '0.9.0', serverSeq: 1, snapshots: [] }
          if (method === 'listSessions') return { items: [{ ...older, chats: [chat('older')] }] }
          if (method === 'subscribe' && params.channel === older.resource) return snapshot(older.resource, [chat('older')])
          if (method === 'subscribe' && params.channel === 'ahp-chat:/older') {
            return { snapshot: { resource: 'ahp-chat:/older', fromSeq: 1, state: { resource: 'ahp-chat:/older', title: 'older chat', status: 1, modifiedAt: '2026-09-20T00:00:00Z', turns: [] } } }
          }
          throw new Error(`Unexpected ${method}:${params.channel}`)
        }),
        onAction: vi.fn(() => ({ dispose: vi.fn() })),
        onNotification: vi.fn(() => ({ dispose: vi.fn() })),
        onDidClose: vi.fn(() => ({ dispose: vi.fn() })),
        unsubscribe: vi.fn(async () => {}),
        shutdown: vi.fn(async () => {}),
      })

      mocks.client.mockImplementation(function () {
        createdClients++
        return makeClient(false)
      })

      // 1. Single local host: connection() + open() connects AgentHostConnection directly (1 AhpClient total, 0 probe clients)!
      const singleRegistry = new AgentHostRegistry(dir, ['unused'], async () => owner)
      const conn1 = await singleRegistry.connection(target)
      await conn1.open()
      expect(conn1.state).toBe('connected')
      expect(createdClients).toBe(1)
      await singleRegistry.close()

      // 2. Multi-host with stale cached instanceId falls back cleanly to resolving the second live host:
      const secondEndpoint: AgentHostEndpoint = { ...endpoint, instanceId: 'second-live-host' }
      mocks.discover.mockResolvedValue([endpoint, secondEndpoint])
      let connectAttempt = 0
      mocks.connect.mockImplementation(async (ep: AgentHostEndpoint) => ({ instanceId: ep.instanceId }))
      mocks.client.mockImplementation(function () {
        const idx = ++connectAttempt
        // First list() populates cache on 'fixture-host' (idx 1 succeeds, idx 2 empty);
        // then 'fixture-host' becomes stale (idx 3 probe fails), fallback probe on 'second-live-host' (idx 4 succeeds), final open on 'second-live-host' (idx 5 succeeds)!
        return {
          ...makeClient(idx === 3),
          request: vi.fn(async (method: string, params: { channel: string }) => {
            if (idx === 2 && method === 'listSessions') return { items: [] }
            return makeClient(idx === 3).request(method, params)
          }),
        }
      })

      const multiRegistry = new AgentHostRegistry(dir, ['unused'], async () => owner)
      await multiRegistry.list()
      const conn2 = await multiRegistry.connection(target)
      await conn2.open()
      expect(conn2.state).toBe('connected')
      await multiRegistry.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
