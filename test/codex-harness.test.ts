// @vitest-environment node
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import type { WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CODEX_LOCAL_HOST_ID } from '../src/shared/agentHost'
import { AgentHostConnection } from '../src/main/agentHostConnection'
import { attachAgentHostGateway } from '../src/main/agentHostGateway'
import { AgentHostManager } from '../src/main/agentHostManager'
import { AgentHostRegistry } from '../src/main/agentHostRegistry'
import { connectAgentHostWebSocket } from '../src/main/agentHostTransport'
import { CodexAhpHost } from '../src/main/codex/codexAhpHost'
import { TaskContinuumAgentHostTools } from '../src/main/taskContinuumAgentHostTools'
import type { VSCodeDeviceClient } from '../src/main/vscodeDeviceClient'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

interface MockCodexThread {
  id: string
  name: string | null
  preview: string
  cwd: string
  createdAt: number
  updatedAt: number
  parentThreadId: string | null
  turns: Array<Record<string, unknown>>
  dynamicTools?: unknown[]
  config?: Record<string, unknown>
}

async function startMockCodexDaemon(socketPath: string) {
  const wss = new WebSocketServer({ noServer: true })
  const clients = new Set<WebSocket>()
  const receivedRequests: Array<{ method: string; params: Record<string, unknown> }> = []
  let initializedNotified = false
  let nextServerReqId = 9000
  const pendingServerReplies = new Map<number, (result: unknown) => void>()

  const threads = new Map<string, MockCodexThread>()
  const httpBridge = createServer()

  httpBridge.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.add(ws)
      ws.on('close', () => clients.delete(ws))
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>
        if (typeof msg.id === 'number' && !msg.method) {
          const waiter = pendingServerReplies.get(msg.id)
          if (waiter) {
            pendingServerReplies.delete(msg.id)
            waiter(msg.result)
          }
          return
        }
        if (msg.method === 'initialized') {
          initializedNotified = true
          return
        }
        if (typeof msg.method === 'string' && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
          const method = msg.method
          const params = (msg.params ?? {}) as Record<string, unknown>
          receivedRequests.push({ method, params })
          let result: unknown = {}

          if (method === 'initialize') {
            result = { userAgent: 'codex-mock/0.163.0' }
          } else if (method === 'model/list') {
            result = {
              data: [{
                id: 'gpt-5.3-codex',
                model: 'gpt-5.3-codex',
                displayName: 'GPT-5.3 Codex',
                description: 'Codex frontier coding model',
                hidden: false,
                supportedReasoningEfforts: [
                  { reasoningEffort: 'low', description: 'Fast' },
                  { reasoningEffort: 'high', description: 'Deep' },
                  { reasoningEffort: 'xhigh', description: 'Maximum' },
                ],
                defaultReasoningEffort: 'high',
                serviceTiers: [{ id: 'fast', displayName: 'Fast' }],
                defaultServiceTier: 'default',
                isDefault: true,
              }],
              nextCursor: null,
            }
          } else if (method === 'thread/list') {
            result = {
              data: [...threads.values()],
              nextCursor: null,
            }
          } else if (method === 'thread/read') {
            const thread = threads.get(String(params.threadId))
            if (!thread) {
              ws.send(JSON.stringify({ id: msg.id, error: { code: -32004, message: 'Thread not found' } }))
              return
            }
            result = { thread }
          } else if (method === 'thread/start') {
            const id = `thr_${randomUUID()}`
            const nowSec = Math.floor(Date.now() / 1000)
            const created: MockCodexThread = {
              id,
              name: null,
              preview: '',
              cwd: String(params.cwd ?? process.cwd()),
              createdAt: nowSec,
              updatedAt: nowSec,
              parentThreadId: null,
              turns: [],
              dynamicTools: Array.isArray(params.dynamicTools) ? params.dynamicTools : undefined,
              config: params.config as Record<string, unknown> | undefined,
            }
            threads.set(id, created)
            result = { thread: created }
          } else if (method === 'thread/resume') {
            const thread = threads.get(String(params.threadId))
            if (!thread) {
              ws.send(JSON.stringify({ id: msg.id, error: { code: -32004, message: 'Thread not found' } }))
              return
            }
            if (params.config && typeof params.config === 'object') {
              thread.config = params.config as Record<string, unknown>
            }
            result = { thread: { ...thread, turns: params.excludeTurns ? [] : thread.turns } }
          } else if (method === 'thread/name/set') {
            const thread = threads.get(String(params.threadId))
            if (thread) thread.name = String(params.name)
            result = {}
          } else if (method === 'turn/start') {
            const threadId = String(params.threadId)
            const codexTurnId = `turn_${randomUUID()}`
            const thread = threads.get(threadId)
            if (thread) {
              const inputArr = Array.isArray(params.input) ? params.input as Array<Record<string, unknown>> : []
              const firstText = inputArr.find((i) => i.type === 'text')?.text
              if (typeof firstText === 'string' && !thread.preview) thread.preview = firstText
            }
            result = { turn: { id: codexTurnId, status: 'inProgress', items: [] } }
            ws.send(JSON.stringify({ id: msg.id, result }))
            setImmediate(() => {
              broadcast({ method: 'turn/started', params: { threadId, turn: { id: codexTurnId, status: 'inProgress', items: [] } } })
            })
            return
          } else if (method === 'turn/steer') {
            result = { turnId: params.expectedTurnId }
          } else if (method === 'turn/interrupt') {
            result = {}
          }

          ws.send(JSON.stringify({ id: msg.id, result }))
        }
      })
    })
  })

  httpBridge.listen(socketPath)
  await once(httpBridge, 'listening')

  function broadcast(payload: Record<string, unknown>): void {
    const encoded = JSON.stringify(payload)
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.send(encoded)
    }
  }

  function sendServerRequest<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    const id = ++nextServerReqId
    return new Promise<T>((resolve) => {
      pendingServerReplies.set(id, (res) => resolve(res as T))
      broadcast({ id, method, params })
    })
  }

  return {
    threads,
    receivedRequests,
    get initializedNotified() { return initializedNotified },
    broadcast,
    sendServerRequest,
    close: async () => {
      for (const ws of clients) ws.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => httpBridge.close(() => resolve()))
    },
  }
}

describe('Path B native Codex app-server harness', () => {
  it('discovers standalone Codex threads without VS Code, hydrates history, creates new sessions with dynamic collaboration tools, and handles approvals, user input, file diffs, steering, and remote gateway actions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tc-codex-harness-'))
    const codexHome = join(root, 'codex-home')
    const controlDir = join(codexHome, 'app-server-control')
    const workspace = join(root, 'workspace')
    const profile = join(root, 'profile')
    await Promise.all([
      mkdir(controlDir, { recursive: true, mode: 0o700 }),
      mkdir(workspace, { recursive: true }),
      mkdir(profile, { recursive: true }),
    ])

    const pipeOrSock = process.platform === 'win32'
      ? `\\\\.\\pipe\\tc-codex-test-${randomUUID()}`
      : join(controlDir, 'app-server-control.sock')

    const daemon = await startMockCodexDaemon(pipeOrSock)
    cleanups.push(async () => {
      await daemon.close()
      await rm(root, { recursive: true, force: true })
    })

    // Seed an existing standalone Codex CLI thread and a child subagent thread (which should be filtered from top-level list).
    const nowSec = Math.floor(Date.now() / 1000)
    daemon.threads.set('thr_existing_1', {
      id: 'thr_existing_1',
      name: 'Standalone Codex CLI session',
      preview: 'Fix parser edge case',
      cwd: workspace,
      createdAt: nowSec - 120,
      updatedAt: nowSec - 30,
      parentThreadId: null,
      turns: [{
        id: 'codex_hist_turn_1',
        status: 'completed',
        startedAt: nowSec - 100,
        durationMs: 2400,
        error: null,
        items: [
          { type: 'userMessage', id: 'u1', clientId: null, content: [{ type: 'text', text: 'Inspect and patch parser.ts', text_elements: [] }] },
          { type: 'reasoning', id: 'r1', summary: ['Checked tokenizer bounds'], content: [] },
          { type: 'commandExecution', id: 'cmd_hist_1', command: 'npm test', cwd: workspace, status: 'completed', aggregatedOutput: 'PASS parser.test.ts\n', exitCode: 0, durationMs: 800 },
          { type: 'fileChange', id: 'fc_hist_1', status: 'completed', changes: [{ path: 'src/parser.ts', kind: 'update', diff: '@@ -1,2 +1,3 @@\n-const a = 1\n+const a = 2\n+const b = 3' }] },
          { type: 'agentMessage', id: 'a1', text: 'Updated `src/parser.ts` and verified tests.' },
        ],
      }],
    })
    daemon.threads.set('thr_subagent_child', {
      id: 'thr_subagent_child',
      name: 'Subagent worker',
      preview: 'Helper task',
      cwd: workspace,
      createdAt: nowSec - 60,
      updatedAt: nowSec - 10,
      parentThreadId: 'thr_existing_1',
      turns: [],
    })

    const owner = { clientId: randomUUID(), machineName: 'Codex-Workstation' }
    const codexHost = new CodexAhpHost({
      stateDirectory: profile,
      discovery: {
        env: {
          ...process.env,
          CODEX_HOME: codexHome,
          TASKCONTINUUM_CODEX_SOCKET: pipeOrSock,
        },
      },
    })
    // Empty VS Code discovery directory — simulates a machine with ONLY Codex open and NO VS Code running!
    const emptyVsCodeDiscovery = join(root, 'no-vscode-hosts')
    await mkdir(emptyVsCodeDiscovery, { recursive: true })
    const registry = new AgentHostRegistry(profile, [emptyVsCodeDiscovery], async () => owner, codexHost)
    const devices = {
      agentHostSessions: vi.fn(async () => ({ sessions: [], warnings: [] })),
      agentHostTransport: vi.fn(),
    }
    const manager = new AgentHostManager(profile, registry, devices as unknown as VSCodeDeviceClient, async () => owner)
    await manager.allow(workspace)
    cleanups.push(async () => { await manager.close(); await registry.close() })

    // 1. Standalone session discovery (no VS Code!)
    const listed = await registry.list()
    expect(listed.warnings).toEqual([])
    expect(listed.sessions).toHaveLength(1)
    expect(listed.sessions[0]).toMatchObject({
      sessionId: 'codex:/thr_existing_1',
      chatId: 'ahp-chat:/codex/thr_existing_1',
      provider: 'codex',
      title: 'Standalone Codex CLI session',
      canSend: true,
    })
    expect(daemon.initializedNotified).toBe(true)

    // Hydrate historical Codex session and verify reasoning, terminal output, and fileEdit diff counts!
    const existingTarget = {
      sessionId: listed.sessions[0].sessionId,
      chatId: listed.sessions[0].chatId,
      owner,
    }
    const existingConn = await registry.connection(existingTarget)
    await existingConn.open()
    expect(existingConn.view.provider).toBe('codex')
    expect(existingConn.view.chat?.turns).toHaveLength(1)
    const histTurn = existingConn.view.chat!.turns[0]
    expect(histTurn.message.text).toBe('Inspect and patch parser.ts')
    expect(histTurn.responseParts.map((p) => p.kind)).toEqual(['reasoning', 'toolCall', 'toolCall', 'markdown'])
    const fileTool = histTurn.responseParts[2]
    expect(fileTool.kind).toBe('toolCall')
    if (fileTool.kind === 'toolCall' && 'content' in fileTool.toolCall) {
      expect(fileTool.toolCall.content?.[0]).toMatchObject({
        type: 'fileEdit',
        diff: { added: 2, removed: 1 },
      })
    }

    // 2. Local Codex session creation via LocalAgentHostCreationService
    const hosts = await manager.localCreations.hosts(workspace, async () => {})
    expect(hosts).toContainEqual(expect.objectContaining({
      hostId: CODEX_LOCAL_HOST_ID,
      available: true,
      provider: 'codex',
    }))

    const createReq = { operationId: randomUUID(), hostId: CODEX_LOCAL_HOST_ID, provider: 'codex' as const }
    await manager.localCreations.create(workspace, createReq, async () => {})
    await expect.poll(async () => (await manager.localCreations.status(workspace, createReq.operationId, async () => {})).state, { timeout: 10_000 }).toBe('ready')
    const createdOp = await manager.localCreations.status(workspace, createReq.operationId, async () => {})
    expect(createdOp.session).toMatchObject({
      provider: 'codex',
      title: 'New Codex chat',
      canSend: true,
    })
    expect(createdOp.session!.sessionId.startsWith('codex:/')).toBe(true)

    const createdTarget = {
      sessionId: createdOp.session!.sessionId,
      chatId: createdOp.session!.chatId,
      owner,
    }
    const localConn = await manager.connection(workspace, createdTarget)
    await localConn.open()

    // Attach native TaskContinuum collaboration tools BEFORE Turn 1 and verify Codex receives them in thread/start dynamicTools!
    const collabListSpy = vi.fn(async () => ({ sessions: [], hasMore: false }))
    const nativeTools = new TaskContinuumAgentHostTools(() => ({
      collaboration: {
        listSessions: collabListSpy,
        readContext: vi.fn(),
        sendMessage: vi.fn(),
        messageStatus: vi.fn(),
      } as never,
    }))
    const detachTools = nativeTools.attach(workspace, localConn, async () => {})
    cleanups.push(async () => { detachTools() })
    await expect.poll(() => {
      return localConn.nativeToolChannel()?.state.activeClients?.length ?? 0
    }, { timeout: 5_000 }).toBe(1)

    // Verify models catalog from Codex app-server!
    const models = await localConn.models()
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      id: 'gpt-5.3-codex',
      name: 'GPT-5.3 Codex',
      provider: 'codex',
    })
    expect(models[0].configSchema?.properties).toHaveProperty('reasoningEffort')
    expect(models[0].configSchema?.properties).toHaveProperty('mode')
    expect(models[0].configSchema?.properties).toHaveProperty('permissionsPreset')
    expect(models[0].configSchema?.properties).toHaveProperty('serviceTier')

    // Also attach a remote AgentHostGateway over HTTP/WebSocket to verify remote approval, input, and steering!
    const gatewayHttp = createServer()
    const gateway = attachAgentHostGateway(gatewayHttp, {
      port: () => (gatewayHttp.address() as { port: number }).port,
      authorize: async (token) => {
        if (token !== 'secret-peer-token') throw new Error('Unauthorized')
        return {
          canSend: true,
          actor: { clientId: randomUUID(), machineName: 'Remote-Peer', username: 'leon', displayName: 'Leon' },
        }
      },
      connection: async () => localConn,
      nativeTools,
    })
    await new Promise<void>((resolve) => gatewayHttp.listen(0, '127.0.0.1', () => resolve()))
    const gatewayPort = (gatewayHttp.address() as { port: number }).port
    const encodedTarget = Buffer.from(JSON.stringify(createdTarget), 'utf8').toString('base64url')
    const remoteConn = new AgentHostConnection(
      createdTarget,
      join(root, 'remote-profile'),
      (signal) => connectAgentHostWebSocket(
        `ws://127.0.0.1:${gatewayPort}/device/agent-host?target=${encodedTarget}`,
        { headers: { Authorization: 'Bearer secret-peer-token' } },
        signal,
      ),
      false,
      (request, verify) => nativeTools.executeForCaller(workspace, createdTarget, request, verify),
    )
    cleanups.push(async () => {
      await remoteConn.close()
      await gateway.close()
      await new Promise<void>((resolve) => gatewayHttp.close(() => resolve()))
    })
    await remoteConn.open()

    // 3. Start a turn from the remote peer with Codex model options!
    const turnId = randomUUID()
    await remoteConn.send(
      turnId,
      'Build and test the new parser module',
      undefined,
      async () => {},
      { clientId: owner.clientId, machineName: owner.machineName, displayName: 'Leon' },
      {
        id: 'gpt-5.3-codex',
        config: { reasoningEffort: 'xhigh', mode: 'interactive', permissionsPreset: 'default', serviceTier: 'fast' },
      },
    )

    const threadStartCall = daemon.receivedRequests.find((r) => r.method === 'thread/start')
    expect(threadStartCall).toBeDefined()
    expect(threadStartCall!.params).toMatchObject({
      cwd: workspace,
      model: 'gpt-5.3-codex',
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
    })
    expect((threadStartCall!.params.dynamicTools as Array<{ name: string }>).map((t) => t.name))
      .toContain('taskcontinuum_collaboration_list_sessions')

    const createdThreadId = String((daemon.receivedRequests.find((r) => r.method === 'turn/start')!.params).threadId)

    // Verify list() deduplicates the created session (keeps codex:/<clientUuid>, never duplicates thr_<id>)!
    const listedAfterCreate = await registry.list()
    expect(listedAfterCreate.sessions.map((s) => s.sessionId).sort()).toEqual([
      createdTarget.sessionId,
      'codex:/thr_existing_1',
    ].sort())

    // 4. Test Dynamic Client Tool invocation (`item/tool/call`) mid-turn!
    const dynamicToolReply = await daemon.sendServerRequest<{ contentItems: Array<{ text: string }>; success: boolean }>(
      'item/tool/call',
      {
        threadId: createdThreadId,
        turnId: 'codex_turn_live',
        callId: 'dyn_call_1',
        tool: 'taskcontinuum_collaboration_list_sessions',
        arguments: { limit: 5 },
      },
    )
    expect(dynamicToolReply.success).toBe(true)
    expect(collabListSpy).toHaveBeenCalledOnce()

    // 5. Test Interactive Command Execution Approval (`item/commandExecution/requestApproval`) over Remote Gateway!
    const cmdApprovalPromise = daemon.sendServerRequest<{ decision: string }>(
      'item/commandExecution/requestApproval',
      {
        kind: 'command',
        threadId: createdThreadId,
        turnId: 'codex_turn_live',
        itemId: 'cmd_live_1',
        startedAtMs: Date.now(),
        environmentId: null,
        reason: 'Needs network to fetch fixtures',
        command: 'curl -s https://example.com/fixtures.json',
        cwd: workspace,
      },
    )

    await expect.poll(() => {
      const part = remoteConn.view.chat?.activeTurn?.responseParts.find(
        (p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'cmd_live_1',
      )
      return part?.kind === 'toolCall' ? part.toolCall.status : undefined
    }, { timeout: 5_000 }).toBe('pending-confirmation')

    await remoteConn.confirmToolCall({
      turnId,
      toolCallId: 'cmd_live_1',
      approved: true,
      selectedOptionId: 'acceptForSession',
    }, async () => {})

    expect(await cmdApprovalPromise).toEqual({ decision: 'acceptForSession' })

    // A second identical command in the same session auto-approves immediately!
    const repeatedApproval = await daemon.sendServerRequest<{ decision: string }>(
      'item/commandExecution/requestApproval',
      {
        kind: 'command',
        threadId: createdThreadId,
        turnId: 'codex_turn_live',
        itemId: 'cmd_live_2',
        startedAtMs: Date.now(),
        environmentId: null,
        command: 'curl -s https://example.com/fixtures.json',
        cwd: workspace,
      },
    )
    expect(repeatedApproval).toEqual({ decision: 'acceptForSession' })

    // 6. Test Interactive User Input (`item/tool/requestUserInput`) over Remote Gateway!
    const userInputPromise = daemon.sendServerRequest<{ answers: Record<string, { answers: string[] }> }>(
      'item/tool/requestUserInput',
      {
        threadId: createdThreadId,
        turnId: 'codex_turn_live',
        itemId: 'ask_1',
        isBlocking: true,
        autoResolutionMs: null,
        questions: [{
          id: 'target_env',
          header: 'Target environment',
          question: 'Which environment should we target?',
          isOther: true,
          isSecret: false,
          options: [
            { label: 'staging', description: 'Staging cluster' },
            { label: 'production', description: 'Production cluster' },
          ],
        }],
      },
    )

    await expect.poll(() => {
      const part = remoteConn.view.chat?.activeTurn?.responseParts.find((p) => p.kind === 'inputRequest')
      return part?.kind === 'inputRequest' ? part.request.id : undefined
    }, { timeout: 5_000 }).toBe('ask_1')

    await remoteConn.respondToInput({
      requestId: 'ask_1',
      response: 'accept',
      answers: {
        target_env: {
          state: 'submitted',
          value: { kind: 'selected', value: 'staging' },
        },
      },
    }, async () => {})

    expect(await userInputPromise).toEqual({
      answers: { target_env: { answers: ['staging'] } },
    })

    // 7. Test Live Mid-Turn Steering (`steer` -> `turn/steer`) over Remote Gateway!
    await remoteConn.steer(randomUUID(), 'Also add a unit test for empty input', undefined, async () => {})
    await expect.poll(() => daemon.receivedRequests.some((r) => r.method === 'turn/steer'), { timeout: 5_000 }).toBe(true)
    const steerCall = daemon.receivedRequests.find((r) => r.method === 'turn/steer')!
    expect(steerCall.params).toMatchObject({
      threadId: createdThreadId,
      input: [{ type: 'text', text: 'Also add a unit test for empty input', text_elements: [] }],
    })

    // Stream final assistant output and complete the turn!
    daemon.broadcast({
      method: 'item/started',
      params: { threadId: createdThreadId, item: { type: 'agentMessage', id: 'msg_final', text: '' } },
    })
    daemon.broadcast({
      method: 'item/agentMessage/delta',
      params: { threadId: createdThreadId, itemId: 'msg_final', delta: 'Parser module and empty-input test are ready.' },
    })
    daemon.broadcast({
      method: 'item/completed',
      params: { threadId: createdThreadId, item: { type: 'agentMessage', id: 'msg_final', text: 'Parser module and empty-input test are ready.' } },
    })
    daemon.broadcast({
      method: 'turn/completed',
      params: { threadId: createdThreadId, turn: { id: 'codex_turn_live', status: 'completed', durationMs: 1250 } },
    })

    await expect.poll(() => remoteConn.view.chat?.turns.length, { timeout: 5_000 }).toBe(1)
    expect(remoteConn.view.chat?.activeTurn).toBeUndefined()
    expect(remoteConn.view.chat?.turns[0].id).toBe(turnId)

    // 8. Test Rename (`session/titleChanged` -> `thread/name/set`)!
    await remoteConn.rename('Parser Refactor Thread', async () => {})
    await expect.poll(() => daemon.threads.get(createdThreadId)?.name, { timeout: 5_000 }).toBe('Parser Refactor Thread')
  }, 25_000)

  it('spawns codex app-server over stdio when no daemon socket is running and recovers cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tc-codex-stdio-'))
    const codexHome = join(root, 'codex-home')
    const workspace = join(root, 'workspace')
    const profile = join(root, 'profile')
    const fakeBinDir = join(root, 'bin')
    await Promise.all([
      mkdir(codexHome, { recursive: true }),
      mkdir(workspace, { recursive: true }),
      mkdir(profile, { recursive: true }),
      mkdir(fakeBinDir, { recursive: true }),
    ])

    const scriptPath = join(fakeBinDir, 'mock-codex-stdio.mjs')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(scriptPath, `
      import readline from 'node:readline'
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
      rl.on('line', (line) => {
        if (!line.trim()) return
        const msg = JSON.parse(line)
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'stdio-codex/1.0' } }) + '\\n')
        } else if (msg.method === 'model/list') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ id: 'gpt-5.3-codex', model: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', hidden: false, supportedReasoningEfforts: ['medium', 'high'], defaultReasoningEffort: 'high', serviceTiers: [] }], nextCursor: null } }) + '\\n')
        } else if (msg.method === 'thread/list') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ id: 'stdio_thr_1', name: 'Stdio Codex session', preview: 'Hello from stdio', cwd: ${JSON.stringify(workspace)}, createdAt: 1700000000, updatedAt: 1700000100, parentThreadId: null, turns: [] }], nextCursor: null } }) + '\\n')
        } else if (msg.id !== undefined) {
          process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n')
        }
      })
    `, { mode: 0o700 })

    const codexHost = new CodexAhpHost({
      stateDirectory: profile,
      discovery: {
        env: {
          ...process.env,
          CODEX_HOME: codexHome,
          TASKCONTINUUM_CODEX_PATH: process.execPath,
        },
      },
      createAppServerClient: async (target) => {
        return CodexAppServerClient.connect({
          ...target,
          kind: 'stdio',
          executablePath: process.execPath,
          args: [scriptPath],
        })
      },
    })
    const { CodexAppServerClient } = await import('../src/main/codex/codexAppServerClient')
    const owner = { clientId: randomUUID(), machineName: 'Stdio-Machine' }
    const registry = new AgentHostRegistry(profile, [], async () => owner, codexHost)
    cleanups.push(async () => {
      await registry.close()
      await rm(root, { recursive: true, force: true })
    })

    const listResult = await registry.list()
    expect(listResult.warnings).toEqual([])
    expect(listResult.sessions).toHaveLength(1)
    expect(listResult.sessions[0]).toMatchObject({
      sessionId: 'codex:/stdio_thr_1',
      provider: 'codex',
      title: 'Stdio Codex session',
    })
  }, 15_000)
})
