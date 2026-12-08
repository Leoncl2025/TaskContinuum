// @vitest-environment node
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { MessageKind } from '@microsoft/agent-host-protocol'
import type { ChatState, ResponsePartKind, RootState, SessionState, Snapshot, TurnState } from '@microsoft/agent-host-protocol'
import { AgentHostManager } from '../src/main/agentHostManager'
import { AgentHostRegistry } from '../src/main/agentHostRegistry'
import { CodexAhpHost } from '../src/main/codex/codexAhpHost'
import { newSshKeyPair, openSessionSshBridge, startSessionSshHost } from '../src/main/devTunnel/sessionSsh'
import { recordLocalLink } from '../src/main/linkedSessionPolicy'
import { readRepositorySessionLinks, registerRepositorySessionLinksBackend, updateRepositoryAgentHostLink } from '../src/main/repositorySessionLinks'
import { sessionLinksDocumentSchema } from '../src/main/sessionLinkSchema'
import { VSCodeDeviceClient } from '../src/main/vscodeDeviceClient'
import { VSCodeDeviceHost } from '../src/main/vscodeDeviceHost'
import { deviceInvitationSchema } from '../src/main/vscodeDeviceProtocol'
import type { DeviceInvitation } from '../src/main/vscodeDeviceProtocol'
import { makeConfig, makeTask } from './taskDocuments/fixtures'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function startForkCapableCopilotHost() {
  const server = createServer()
  const wss = new WebSocketServer({ server })
  const hostId = randomUUID()
  const baseSessionId = `ahp-session:/${randomUUID()}`
  const defaultChatId = `ahp-chat://default/${Buffer.from(baseSessionId, 'utf8').toString('base64url')}`
  const nestedChatId = `ahp-chat://${randomUUID()}/${Buffer.from(baseSessionId, 'utf8').toString('base64url')}`

  const sessions = new Map<string, SessionState>()
  const chats = new Map<string, ChatState>()
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []

  const now = new Date().toISOString()
  chats.set(defaultChatId, {
    resource: defaultChatId,
    title: 'Guide',
    status: 1,
    modifiedAt: now,
    turns: [{
      id: 'turn-completed-1',
      state: 'complete' as TurnState,
      startedAt: now,
      message: { text: 'Explain project setup', origin: { kind: MessageKind.User } },
      responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'p1', content: 'Project setup verified.' }],
      usage: undefined,
    }],
  })
  chats.set(nestedChatId, {
    resource: nestedChatId,
    title: '了解 agentproxy 和 web-performance-optimizer 模板',
    status: 1,
    modifiedAt: now,
    movable: true,
    turns: [{
      id: 'turn-nested-1',
      state: 'complete' as TurnState,
      startedAt: now,
      message: { text: 'Check optimizer template', origin: { kind: MessageKind.User } },
      responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'np1', content: 'Template ready.' }],
      usage: undefined,
    }],
  })
  sessions.set(baseSessionId, {
    provider: 'copilotcli',
    title: 'Guide',
    status: 1,
    lifecycle: 'ready' as SessionState['lifecycle'],
    activeClients: [],
    defaultChat: defaultChatId,
    chats: [
      { resource: defaultChatId, title: 'Guide', status: 1, modifiedAt: now },
      { resource: nestedChatId, title: '了解 agentproxy 和 web-performance-optimizer 模板', status: 1, modifiedAt: now, movable: true },
    ],
  })

  const rootState: RootState = {
    agents: [{
      provider: 'copilotcli',
      displayName: 'Copilot',
      description: '',
      models: [{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli' }],
      capabilities: { multipleChats: { fork: true, sideChat: true } },
    }],
  }

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id?: number | string; method: string; params?: Record<string, unknown> }
      const params = msg.params ?? {}
      calls.push({ method: msg.method, params })

      if (msg.method === 'initialize') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '1.0.0', serverSeq: 1, snapshots: [] } }))
        return
      }
      if (msg.method === 'listSessions') {
        const items = [...sessions.entries()].map(([resource, state]) => ({
          resource,
          ...state,
          createdAt: now,
          modifiedAt: now,
        }))
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { items } }))
        return
      }
      if (msg.method === 'subscribe') {
        const channel = String(params.channel)
        const state = channel === 'ahp-root://' ? rootState : sessions.get(channel) ?? chats.get(channel)
        if (!state) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32004, message: `Not found: ${channel}` } }))
          return
        }
        const snapshot: Snapshot = { resource: channel, fromSeq: 1, state: structuredClone(state) }
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { snapshot } }))
        return
      }
      if (msg.method === 'unsubscribe') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
        return
      }
      if (msg.method === 'createChat') {
        const sessionUri = String(params.channel)
        const newChatUri = String(params.chat)
        const source = params.source as { kind?: string; chat?: string; turnId?: string } | undefined
        // Real VS Code rejects opaque `ahp-chat:/<uuid>` in a session whose defaultChat is shaped `ahp-chat://...`
        const parentSession = sessions.get(sessionUri)
        if (!parentSession) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32004, message: 'Session not found' } }))
          return
        }
        if (parentSession.defaultChat?.startsWith('ahp-chat://') && !newChatUri.startsWith('ahp-chat://')) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Opaque chat URI is not allowed in a session with a shaped default chat' } }))
          return
        }
        const srcChat = source?.chat ? chats.get(source.chat) : undefined
        const copiedTurns = srcChat ? structuredClone(srcChat.turns) : []
        const title = typeof params.title === 'string' && params.title ? params.title : 'Forked chat'
        chats.set(newChatUri, {
          resource: newChatUri,
          title,
          status: 1,
          modifiedAt: new Date().toISOString(),
          movable: true,
          turns: copiedTurns,
        })
        parentSession.chats.push({
          resource: newChatUri,
          title,
          status: 1,
          modifiedAt: new Date().toISOString(),
          movable: true,
        })
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: null }))
        return
      }
      if (msg.method === 'moveChat') {
        const chatUri = String(params.channel)
        const dest = params.destination as { kind?: string } | undefined
        const chatState = chats.get(chatUri)
        if (!chatState || dest?.kind !== 'newSession' || chatState.movable === false) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Chat is not movable to newSession' } }))
          return
        }
        let sourceProvider = 'copilotcli'
        for (const sess of sessions.values()) {
          const idx = sess.chats.findIndex((c) => c.resource === chatUri)
          if (idx >= 0) {
            sourceProvider = sess.provider
            sess.chats.splice(idx, 1)
            break
          }
        }
        chatState.movable = false
        const allocatedSessionId = `ahp-session:/${randomUUID()}`
        sessions.set(allocatedSessionId, {
          provider: sourceProvider,
          title: chatState.title,
          status: 1,
          lifecycle: 'ready' as SessionState['lifecycle'],
          activeClients: [],
          defaultChat: chatUri,
          chats: [{ resource: chatUri, title: chatState.title, status: 1, modifiedAt: chatState.modifiedAt, movable: false }],
        })
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { session: allocatedSessionId } }))
        return
      }
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
    })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  cleanups.push(async () => {
    for (const c of wss.clients) c.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  return {
    endpoint: {
      schemaVersion: 2 as const,
      type: 'editor' as const,
      pid: process.pid,
      instanceId: hostId,
      connectionToken: 't'.repeat(24),
      protocolVersion: '1.0.0',
      endpoint: { type: 'tcp' as const, host: '127.0.0.1' as const, port },
    },
    baseSessionId,
    defaultChatId,
    nestedChatId,
    calls,
    chats,
  }
}

describe('Zero-breaking-change Copilot & Codex session fork and sub-chat promotion', () => {
  it('forks Copilot AHP sessions via createChat(fork)+moveChat(newSession), promotes existing nested sub-chats, and preserves v2.1 binding compatibility', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tc-fork-ahp-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const discoveryDir = join(root, 'discovery')
    const hostProfile = join(root, 'host-profile')
    const clientProfile = join(root, 'client-profile')
    const workspaceRoot = join(root, 'workspace')
    await Promise.all([
      mkdir(discoveryDir, { recursive: true }),
      mkdir(hostProfile, { recursive: true }),
      mkdir(clientProfile, { recursive: true }),
      mkdir(join(workspaceRoot, '.agentdesk'), { recursive: true }),
      mkdir(join(workspaceRoot, 'tasks', 'T-0089-ssr'), { recursive: true }),
      mkdir(join(workspaceRoot, 'tasks', 'T-0090-other'), { recursive: true }),
    ])
    await writeFile(join(workspaceRoot, '.agentdesk', 'config.json'), JSON.stringify(makeConfig()))
    await writeFile(join(workspaceRoot, 'tasks', 'T-0089-ssr', 'task.json'), JSON.stringify(makeTask({ id: 'T-0089' })))
    await writeFile(join(workspaceRoot, 'tasks', 'T-0090-other', 'task.json'), JSON.stringify(makeTask({ id: 'T-0090' })))

    const copilot = await startForkCapableCopilotHost()
    await writeFile(join(discoveryDir, 'host.json'), JSON.stringify(copilot.endpoint))

    const hostOwner = { clientId: randomUUID(), machineName: 'Edge-worker-in' }
    const registry = new AgentHostRegistry(hostProfile, [discoveryDir], async () => hostOwner)
    cleanups.push(() => registry.close())

    // 1. Listing marks nested sub-chat as movable while default chat is not movable
    const listed = await registry.list()
    expect(listed.sessions.find((s) => s.chatId === copilot.defaultChatId)?.movable).toBeUndefined()
    expect(listed.sessions.find((s) => s.chatId === copilot.nestedChatId)?.movable).toBe(true)

    // 2. Set up in-memory v2.1 repository bindings backend (simulating shared Git bindings)
    let storedDoc = sessionLinksDocumentSchema.parse({
      schemaVersion: '2.1',
      bindings: {},
    })
    let revCounter = 1
    let currentRev = '1'.repeat(64)
    const unregisterBackend = await registerRepositorySessionLinksBackend(workspaceRoot, {
      read: async () => ({ document: structuredClone(storedDoc), revision: currentRev, localOwner: hostOwner }),
      update: async (_expectedRev, transform, beforeWrite) => {
        await beforeWrite?.()
        storedDoc = sessionLinksDocumentSchema.parse(await transform(structuredClone(storedDoc)))
        revCounter++
        currentRev = String(revCounter).padStart(64, '0')
        return { document: structuredClone(storedDoc), revision: currentRev, localOwner: hostOwner }
      },
    })
    cleanups.push(unregisterBackend)

    // Bind `Guide` (baseSessionId + defaultChatId) to T-0089
    const guideTarget = { sessionId: copilot.baseSessionId, chatId: copilot.defaultChatId, owner: hostOwner }
    const snap1 = await updateRepositoryAgentHostLink(workspaceRoot, 'T-0089', guideTarget, currentRev)
    await recordLocalLink(hostProfile, workspaceRoot, 'T-0089', snap1.document.bindings['T-0089'][0], hostOwner)

    // 3. Promote the nested sub-chat (`了解 agentproxy...`) via moveChat(newSession) and bind to T-0090 -> ZERO v2.1 conflict!
    const promoted = await registry.promoteChat({
      sessionId: copilot.baseSessionId,
      chatId: copilot.nestedChatId,
      owner: hostOwner,
    })
    expect(promoted.sessionId).not.toBe(copilot.baseSessionId)
    expect(promoted.chatId).toBe(copilot.nestedChatId)
    const snap2 = await updateRepositoryAgentHostLink(
      workspaceRoot,
      'T-0090',
      { sessionId: promoted.sessionId, chatId: promoted.chatId, owner: promoted.owner },
      snap1.revision,
    )
    // Strict v2.1 schema validates cleanly (old <= v0.2.8 peers accept both bindings with zero duplicate-session block!)
    expect(() => sessionLinksDocumentSchema.parse(snap2.document)).not.toThrow()

    // 4. Test remote paired fork (`/device/agent-host/fork`) over SSH bridge: read-only peer is denied (403), send-enabled peer forks & auto-binds!
    const protector = {
      available: () => true,
      encrypt: (v: string) => Buffer.from(v),
      decrypt: (b: Buffer) => b.toString('utf8'),
    }
    const deviceHost = new VSCodeDeviceHost(hostProfile, protector)
    cleanups.push(() => deviceHost.close())
    deviceHost.setAgentHostAccess(registry, async (wsRoot) => {
      const { document } = await readRepositorySessionLinks(wsRoot)
      return Object.values(document.bindings).flat().map((l) => ({ sessionId: l.sessionId, chatId: l.chatId, owner: l.owner }))
    })

    const clientKey = newSshKeyPair()
    const clientIdentity = { clientId: randomUUID(), username: 'lianc', machineName: 'lianc-studio' }
    const pair = await deviceHost.pair(clientIdentity, clientKey.publicKey)
    await deviceHost.setWorkspace(pair.id, workspaceRoot, false) // read-only initially!
    const hostPort = await deviceHost.start()
    const ssh = await startSessionSshHost(newSshKeyPair())
    cleanups.push(() => ssh.close())
    ssh.allow(pair.id, clientKey.publicKey, hostPort, pair.expiresAt)

    const invitation = deviceInvitationSchema.parse({
      schemaVersion: 2,
      provider: 'vscode-copilot-device',
      id: pair.id,
      ownerId: await deviceHost.ownerId(),
      ownerClientId: hostOwner.clientId,
      machineName: hostOwner.machineName,
      participant: clientIdentity,
      token: pair.token,
      expiresAt: pair.expiresAt,
      port: hostPort,
      devTunnel: {
        kind: 'dev-tunnel',
        tunnelId: `taskcontinuum-${'f'.repeat(32)}.jpe1`,
        sshPort: ssh.port,
        hostPublicKey: ssh.publicKey,
        clientPublicKey: clientKey.publicKey,
      },
    })
    const deviceClient = new VSCodeDeviceClient(
      clientProfile,
      protector,
      (inv: DeviceInvitation, signal: AbortSignal) => openSessionSshBridge(createConnection(ssh.port, '127.0.0.1'), {
        key: clientKey,
        hostPublicKey: inv.devTunnel.hostPublicKey,
        grantId: inv.id,
        targetPort: inv.port,
        signal,
      }),
      async () => {},
    )
    cleanups.push(() => deviceClient.close())
    await deviceClient.import(workspaceRoot, invitation, true)

    const clientManager = new AgentHostManager(
      clientProfile,
      new AgentHostRegistry(clientProfile, [], async () => ({ clientId: clientIdentity.clientId, machineName: clientIdentity.machineName })),
      deviceClient,
      async () => ({ clientId: clientIdentity.clientId, machineName: clientIdentity.machineName }),
    )
    cleanups.push(() => clientManager.close())

    // Read-only peer cannot fork on the remote Host
    await expect(clientManager.forkSession(workspaceRoot, guideTarget, 'T-0090', 'Guide (Fork)')).rejects.toThrow('send permission')

    // Enable send permission -> remote fork creates shaped chat, promotes via moveChat(newSession), and binds on remote Host!
    await deviceHost.setWorkspace(pair.id, workspaceRoot, true)
    const remoteForked = await clientManager.forkSession(workspaceRoot, guideTarget, 'T-0090', 'Guide (Fork)')
    expect(remoteForked.sessionId).not.toBe(copilot.baseSessionId)
    expect(remoteForked.title).toBe('Guide (Fork)')
    expect(remoteForked.owner).toEqual(hostOwner)
    expect(copilot.chats.get(remoteForked.chatId)?.turns).toHaveLength(1)
    // Immediate verifyLink succeeds without waiting for external Git sync
    await expect(clientManager.verifyLink(workspaceRoot, {
      sessionId: remoteForked.sessionId,
      chatId: remoteForked.chatId,
      owner: remoteForked.owner,
    })).resolves.toEqual({
      sessionId: remoteForked.sessionId,
      chatId: remoteForked.chatId,
      owner: hostOwner,
    })
    expect(() => sessionLinksDocumentSchema.parse(storedDoc)).not.toThrow()
  })

  it('forks Codex sessions into independent top-level threads via thread/fork', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tc-fork-codex-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const profile = join(root, 'profile')
    const codexHome = join(root, 'codex-home')
    const workspace = join(root, 'workspace')
    await Promise.all([
      mkdir(profile, { recursive: true }),
      mkdir(codexHome, { recursive: true }),
      mkdir(workspace, { recursive: true }),
    ])

    const server = createServer()
    const wss = new WebSocketServer({ server })
    const threads = new Map<string, Record<string, unknown>>([
      ['thr_orig_1', {
        id: 'thr_orig_1',
        name: 'Codex SSR Investigation',
        preview: 'Analyze SSR bundle',
        cwd: workspace,
        createdAt: 1700000000,
        updatedAt: 1700000100,
        parentThreadId: null,
        turns: [{
          id: 'cturn_1',
          status: 'completed',
          items: [
            { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Analyze SSR bundle' }] },
            { id: 'a1', type: 'agentMessage', text: 'SSR bundle has 3 sync chunks.' },
          ],
        }],
      }],
    ])

    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { id?: number; method?: string; params?: Record<string, unknown> }
        if (!msg.method || msg.id === undefined) return
        const params = msg.params ?? {}
        if (msg.method === 'initialize') {
          ws.send(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-mock/1.0' } }))
        } else if (msg.method === 'thread/list') {
          ws.send(JSON.stringify({ id: msg.id, result: { data: [...threads.values()], nextCursor: null } }))
        } else if (msg.method === 'thread/resume' || msg.method === 'thread/read') {
          const t = threads.get(String(params.threadId))
          ws.send(JSON.stringify({ id: msg.id, result: { thread: t } }))
        } else if (msg.method === 'thread/fork') {
          const orig = threads.get(String(params.threadId))!
          const forkedId = `thr_fork_${randomUUID()}`
          const forkedThread = {
            ...structuredClone(orig),
            id: forkedId,
            parentThreadId: null,
          }
          threads.set(forkedId, forkedThread)
          ws.send(JSON.stringify({ id: msg.id, result: { thread: forkedThread } }))
        } else if (msg.method === 'thread/name/set') {
          const t = threads.get(String(params.threadId))
          if (t) t.name = String(params.name)
          ws.send(JSON.stringify({ id: msg.id, result: {} }))
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }))
        }
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    cleanups.push(async () => {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    const emptyVsCodeDir = join(root, 'empty-vscode')
    await mkdir(emptyVsCodeDir, { recursive: true })
    const codexHost = new CodexAhpHost({
      stateDirectory: profile,
      discovery: {
        env: {
          ...process.env,
          CODEX_HOME: codexHome,
          TASKCONTINUUM_CODEX_WS_URL: `ws://127.0.0.1:${port}`,
        },
      },
    })
    const owner = { clientId: randomUUID(), machineName: 'DJEK5' }
    const registry = new AgentHostRegistry(profile, [emptyVsCodeDir], async () => owner, codexHost)
    cleanups.push(() => registry.close())

    const forked = await registry.forkSession(
      { sessionId: 'codex:/thr_orig_1', chatId: 'ahp-chat:/codex/thr_orig_1', owner },
      'Codex SSR Investigation (Fork)',
    )
    expect(forked.sessionId).toMatch(/^codex:\/thr_fork_/)
    expect(forked.provider).toBe('codex')
    expect(forked.title).toBe('Codex SSR Investigation (Fork)')

    const conn = await registry.connection({ sessionId: forked.sessionId, chatId: forked.chatId, owner })
    const rel = conn.retain()
    try {
      await conn.open()
      expect(conn.view.chat?.turns).toHaveLength(1)
      expect(conn.view.chat?.turns[0].message.text).toBe('Analyze SSR bundle')
    } finally {
      rel()
    }
  })
})
