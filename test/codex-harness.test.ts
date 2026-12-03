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
  let lastCodexTurnId = ''
  let rejectNextSteer = false
  let rejectNextInterrupt = false
  let delayNextThreadStartMs = 0
  let delayNextTurnStartMs = 0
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
            const threadDelay = delayNextThreadStartMs
            delayNextThreadStartMs = 0
            if (threadDelay > 0) {
              setTimeout(() => {
                ws.send(JSON.stringify({ id: msg.id, result: { thread: created } }))
              }, threadDelay)
              return
            }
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
            lastCodexTurnId = codexTurnId
            const thread = threads.get(threadId)
            if (thread) {
              const inputArr = Array.isArray(params.input) ? params.input as Array<Record<string, unknown>> : []
              const firstText = inputArr.find((i) => i.type === 'text')?.text
              if (typeof firstText === 'string' && !thread.preview) thread.preview = firstText
            }
            const delayMs = delayNextTurnStartMs
            delayNextTurnStartMs = 0
            const replyTurnStart = () => {
              result = { turn: { id: codexTurnId, status: 'inProgress', items: [] } }
              ws.send(JSON.stringify({ id: msg.id, result }))
              setImmediate(() => {
                broadcast({ method: 'turn/started', params: { threadId, turn: { id: codexTurnId, status: 'inProgress', items: [] } } })
              })
            }
            if (delayMs > 0) setTimeout(replyTurnStart, delayMs)
            else replyTurnStart()
            return
          } else if (method === 'turn/steer') {
            if (rejectNextSteer) {
              rejectNextSteer = false
              ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'Active turn already finished before steer.' } }))
              return
            }
            result = { turnId: params.expectedTurnId }
          } else if (method === 'turn/interrupt') {
            if (rejectNextInterrupt) {
              rejectNextInterrupt = false
              ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'Interrupt rejected by upstream Codex runtime.' } }))
              return
            }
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

  function sendServerRequestWithId<T = unknown>(method: string, params: Record<string, unknown>): { id: number; promise: Promise<T> } {
    const id = ++nextServerReqId
    const promise = new Promise<T>((resolve) => {
      pendingServerReplies.set(id, (res) => resolve(res as T))
      broadcast({ id, method, params })
    })
    return { id, promise }
  }

  return {
    threads,
    receivedRequests,
    get initializedNotified() { return initializedNotified },
    get lastCodexTurnId() { return lastCodexTurnId },
    setRejectNextSteer(v: boolean) { rejectNextSteer = v },
    setRejectNextInterrupt(v: boolean) { rejectNextInterrupt = v },
    setDelayNextThreadStartMs(ms: number) { delayNextThreadStartMs = ms },
    setDelayNextTurnStartMs(ms: number) { delayNextTurnStartMs = ms },
    broadcast,
    sendServerRequest,
    sendServerRequestWithId,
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
    expect(models[0].configSchema?.properties.permissionsPreset.enum).toEqual(['default', 'auto-review', 'read-only'])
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
    const liveCodexTurnId = daemon.lastCodexTurnId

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
        turnId: liveCodexTurnId,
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
        turnId: liveCodexTurnId,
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

    // Replaying a stale confirmation on the already-resolved toolCall rejects cleanly both locally and remotely!
    await expect(localConn.confirmToolCall({
      turnId,
      toolCallId: 'cmd_live_1',
      approved: false,
    }, async () => {})).rejects.toThrow(/no longer pending/)
    await expect(remoteConn.confirmToolCall({
      turnId,
      toolCallId: 'cmd_live_1',
      approved: false,
    }, async () => {})).rejects.toThrow(/no longer available/)

    // External resolution via `serverRequest/resolved` settles pending approvals cleanly without leaking active work!
    const { id: extReqId } = daemon.sendServerRequestWithId<{ decision: string }>(
      'item/commandExecution/requestApproval',
      {
        kind: 'command',
        threadId: createdThreadId,
        turnId: liveCodexTurnId,
        itemId: 'cmd_live_ext',
        startedAtMs: Date.now(),
        environmentId: null,
        command: 'curl -s https://example.com/ fixtures.json',
        cwd: workspace,
      },
    )
    await expect.poll(() => {
      const part = remoteConn.view.chat?.activeTurn?.responseParts.find(
        (p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'cmd_live_ext',
      )
      return part?.kind === 'toolCall' ? part.toolCall.status : undefined
    }, { timeout: 5_000 }).toBe('pending-confirmation')
    daemon.broadcast({ method: 'serverRequest/resolved', params: { threadId: createdThreadId, requestId: extReqId } })
    await expect.poll(() => {
      const part = remoteConn.view.chat?.activeTurn?.responseParts.find(
        (p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'cmd_live_ext',
      )
      return part?.kind === 'toolCall' ? part.toolCall.status : undefined
    }, { timeout: 5_000 }).not.toBe('pending-confirmation')

    // 6. Test Interactive User Input (`item/tool/requestUserInput`) + secret redaction over Remote Gateway!
    const userInputPromise = daemon.sendServerRequest<{ answers: Record<string, { answers: string[] }> }>(
      'item/tool/requestUserInput',
      {
        threadId: createdThreadId,
        turnId: liveCodexTurnId,
        itemId: 'ask_1',
        isBlocking: true,
        autoResolutionMs: null,
        questions: [
          {
            id: 'target_env',
            header: 'Target environment',
            question: 'Which environment should we target?',
            isOther: true,
            isSecret: false,
            options: [
              { label: 'staging', description: 'Staging cluster' },
              { label: 'production', description: 'Production cluster' },
            ],
          },
          {
            id: 'deploy_token',
            header: 'Deploy token',
            question: 'Enter deploy API secret',
            isOther: false,
            isSecret: true,
          },
          {
            id: 'secret_preset',
            header: 'Secret profile',
            question: 'Select secret profile key',
            isOther: false,
            isSecret: true,
            options: [
              { label: 'vault-key-alpha', description: 'Primary vault' },
              { label: 'vault-key-beta', description: 'Backup vault' },
            ],
          },
        ],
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
        deploy_token: {
          state: 'submitted',
          value: { kind: 'text', value: 'super-secret-token-999' },
        },
        secret_preset: {
          state: 'submitted',
          value: { kind: 'selected', value: 'vault-key-alpha' },
        },
      },
    }, async () => {})

    // Raw secrets (both free text and select options) reach codex app-server, while ChatState omits secret answer entries completely!
    expect(await userInputPromise).toEqual({
      answers: {
        target_env: { answers: ['staging'] },
        deploy_token: { answers: ['super-secret-token-999'] },
        secret_preset: { answers: ['vault-key-alpha'] },
      },
    })
    await expect.poll(() => {
      const part = remoteConn.view.chat?.activeTurn?.responseParts.find((p) => p.kind === 'inputRequest')
      return part?.kind === 'inputRequest' ? part.response : undefined
    }, { timeout: 5_000 }).toBe('accept')
    const inputPartAfterSubmit = remoteConn.view.chat?.activeTurn?.responseParts.find((p) => p.kind === 'inputRequest')
    if (inputPartAfterSubmit?.kind === 'inputRequest') {
      expect(Object.keys(inputPartAfterSubmit.request.answers ?? {})).toEqual(['target_env'])
    }
    expect(JSON.stringify(localConn.view.chat)).not.toContain('super-secret-token-999')
    expect(JSON.stringify(remoteConn.view.chat)).not.toContain('super-secret-token-999')
    expect(JSON.stringify(localConn.view.chat?.activeTurn?.responseParts.find((p) => p.kind === 'inputRequest')?.request.answers ?? {})).not.toContain('vault-key-alpha')
    expect(JSON.stringify(remoteConn.view.chat?.activeTurn?.responseParts.find((p) => p.kind === 'inputRequest')?.request.answers ?? {})).not.toContain('vault-key-alpha')

    // Also verify MCP elicitation writeOnly secret redaction across enum/number/boolean!
    const mcpElicitPromise = daemon.sendServerRequest<{ action: string; content: Record<string, unknown> }>(
      'mcpServer/elicitation/request',
      {
        threadId: createdThreadId,
        turnId: liveCodexTurnId,
        message: 'Provide MCP credentials',
        requestedSchema: {
          type: 'object',
          required: ['pin', 'tier'],
          properties: {
            pin: { type: 'integer', title: 'PIN', writeOnly: true },
            tier: { type: 'string', title: 'Secret Tier', enum: ['gold-secret', 'silver-secret'], writeOnly: true },
            publicNote: { type: 'string', title: 'Public Note' },
          },
        },
      },
    )
    let elicitReqId = ''
    await expect.poll(() => {
      const parts = remoteConn.view.chat?.activeTurn?.responseParts ?? []
      const elicitPart = parts.find((p) => p.kind === 'inputRequest' && p.request.id.startsWith('elicit-'))
      if (elicitPart?.kind === 'inputRequest') elicitReqId = elicitPart.request.id
      return elicitReqId
    }, { timeout: 5_000 }).toMatch(/^elicit-/)
    await remoteConn.respondToInput({
      requestId: elicitReqId,
      response: 'accept',
      answers: {
        pin: { state: 'submitted', value: { kind: 'number', value: 842199 } },
        tier: { state: 'submitted', value: { kind: 'selected', value: 'gold-secret' } },
        publicNote: { state: 'submitted', value: { kind: 'text', value: 'visible-note' } },
      },
    }, async () => {})
    expect(await mcpElicitPromise).toEqual({
      action: 'accept',
      content: { pin: 842199, tier: 'gold-secret', publicNote: 'visible-note' },
    })
    await expect.poll(() => {
      const p = remoteConn.view.chat?.activeTurn?.responseParts.find((x) => x.kind === 'inputRequest' && x.request.id === elicitReqId)
      return p?.kind === 'inputRequest' ? p.response : undefined
    }, { timeout: 5_000 }).toBe('accept')
    expect(JSON.stringify(localConn.view.chat)).not.toContain('842199')
    expect(JSON.stringify(remoteConn.view.chat)).not.toContain('842199')
    const elicitSavedAnswers = (remoteConn.view.chat?.activeTurn?.responseParts.find((x) => x.kind === 'inputRequest' && x.request.id === elicitReqId) as { request?: { answers?: Record<string, unknown> } } | undefined)?.request?.answers
    expect(Object.keys(elicitSavedAnswers ?? {})).toEqual(['publicNote'])

    // 7. Test Live Mid-Turn Steering (`steer` -> `turn/steer`) + rejection propagation (locally & over Remote Gateway)!
    daemon.setRejectNextSteer(true)
    await expect(
      localConn.steer(randomUUID(), 'Rejected local steer draft', undefined, async () => {}),
    ).rejects.toThrow(/Active turn already finished before steer/)
    expect(localConn.view.chat?.steeringMessage).toBeUndefined()

    daemon.setRejectNextSteer(true)
    await expect(
      remoteConn.steer(randomUUID(), 'Rejected remote steer draft', undefined, async () => {}),
    ).rejects.toThrow(/no longer available/)
    expect(remoteConn.view.chat?.steeringMessage).toBeUndefined()

    await remoteConn.steer(randomUUID(), 'Also add a unit test for empty input', undefined, async () => {})
    await expect.poll(() => daemon.receivedRequests.filter((r) => r.method === 'turn/steer').length, { timeout: 5_000 }).toBe(3)
    const steerCall = daemon.receivedRequests.filter((r) => r.method === 'turn/steer').at(-1)!
    expect(steerCall.params).toMatchObject({
      threadId: createdThreadId,
      input: [{ type: 'text', text: 'Also add a unit test for empty input', text_elements: [] }],
    })

    // Stream final assistant output and complete the turn!
    daemon.broadcast({
      method: 'item/started',
      params: { threadId: createdThreadId, turnId: liveCodexTurnId, item: { type: 'agentMessage', id: 'msg_final', text: '' } },
    })
    daemon.broadcast({
      method: 'item/agentMessage/delta',
      params: { threadId: createdThreadId, turnId: liveCodexTurnId, itemId: 'msg_final', delta: 'Parser module and empty-input test are ready.' },
    })
    daemon.broadcast({
      method: 'item/completed',
      params: { threadId: createdThreadId, turnId: liveCodexTurnId, item: { type: 'agentMessage', id: 'msg_final', text: 'Parser module and empty-input test are ready.' } },
    })
    daemon.broadcast({
      method: 'turn/completed',
      params: { threadId: createdThreadId, turn: { id: liveCodexTurnId, status: 'completed', durationMs: 1250 } },
    })

    await expect.poll(() => remoteConn.view.chat?.turns.length, { timeout: 5_000 }).toBe(1)
    expect(remoteConn.view.chat?.activeTurn).toBeUndefined()
    expect(remoteConn.view.chat?.turns[0].id).toBe(turnId)
    expect(codexHost.hasActiveWork).toBe(false)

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

  it('persists unmaterialized sessions across restarts, cancels in-flight turns while ignoring stale completions, falls back from stale socket to stdio, and preserves backward compatibility', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tc-codex-edge-cases-'))
    const codexHome = join(root, 'codex-home')
    const controlDir = join(codexHome, 'app-server-control')
    const workspace = join(root, 'workspace')
    const profile = join(root, 'profile')
    const binWithSpaces = join(root, 'bin with spaces')
    await Promise.all([
      mkdir(controlDir, { recursive: true, mode: 0o700 }),
      mkdir(workspace, { recursive: true }),
      mkdir(profile, { recursive: true }),
      mkdir(binWithSpaces, { recursive: true }),
    ])

    const pipeOrSock = process.platform === 'win32'
      ? `\\\\.\\pipe\\tc-codex-edge-${randomUUID()}`
      : join(controlDir, 'app-server-control.sock')

    const daemon = await startMockCodexDaemon(pipeOrSock)
    cleanups.push(async () => {
      await daemon.close()
      await rm(root, { recursive: true, force: true })
    })

    const owner = { clientId: randomUUID(), machineName: 'Edge-Machine' }

    // A. Create a Codex session WITHOUT sending Turn 1, then restart CodexAhpHost over the same profile!
    const host1 = new CodexAhpHost({
      stateDirectory: profile,
      discovery: { env: { ...process.env, CODEX_HOME: codexHome, TASKCONTINUUM_CODEX_SOCKET: pipeOrSock } },
    })
    const registry1 = new AgentHostRegistry(profile, [], async () => owner, host1)
    const devicesStub = {
      agentHostSessions: vi.fn(async () => ({ sessions: [], warnings: [] })),
      agentHostTransport: vi.fn(),
    } as unknown as VSCodeDeviceClient
    const manager1 = new AgentHostManager(profile, registry1, devicesStub, async () => owner)
    await manager1.allow(workspace)

    const createReq = { operationId: randomUUID(), hostId: CODEX_LOCAL_HOST_ID, provider: 'codex' as const }
    await manager1.localCreations.create(workspace, createReq, async () => {})
    await expect.poll(async () => (await manager1.localCreations.status(workspace, createReq.operationId, async () => {})).state, { timeout: 10_000 }).toBe('ready')
    const createdOp = await manager1.localCreations.status(workspace, createReq.operationId, async () => {})
    const unmaterializedTarget = {
      sessionId: createdOp.session!.sessionId,
      chatId: createdOp.session!.chatId,
      owner,
    }
    await manager1.close()
    await registry1.close()

    // Restart with a fresh CodexAhpHost + AgentHostRegistry + AgentHostManager!
    const host2 = new CodexAhpHost({
      stateDirectory: profile,
      discovery: { env: { ...process.env, CODEX_HOME: codexHome, TASKCONTINUUM_CODEX_SOCKET: pipeOrSock } },
    })
    const registry2 = new AgentHostRegistry(profile, [], async () => owner, host2)
    const manager2 = new AgentHostManager(profile, registry2, devicesStub, async () => owner)
    await manager2.allow(workspace)
    cleanups.push(async () => { await manager2.close(); await registry2.close() })

    const listedAfterRestart = await registry2.list()
    expect(listedAfterRestart.warnings).toEqual([])
    expect(listedAfterRestart.sessions.some((s) => s.sessionId === unmaterializedTarget.sessionId)).toBe(true)

    const conn = await manager2.connection(workspace, unmaterializedTarget)
    await conn.open()

    // B. Cancel Turn A while `turn/start` is still in-flight, then start Turn B and verify Turn A's late `turn/completed` does NOT end Turn B!
    daemon.setDelayNextTurnStartMs(300)
    const turnA = randomUUID()
    await conn.send(turnA, 'Slow Turn A', undefined, async () => {})
    expect(conn.view.chat?.activeTurn?.id).toBe(turnA)
    await expect.poll(() => daemon.receivedRequests.some((r) => r.method === 'turn/start'), { timeout: 5_000 }).toBe(true)
    await conn.cancel(turnA, async () => {})
    await expect.poll(() => conn.view.chat?.activeTurn, { timeout: 5_000 }).toBeUndefined()

    // Wait for delayed turn/start to resolve and trigger automatic turn/interrupt!
    await expect.poll(() => daemon.receivedRequests.some((r) => r.method === 'turn/interrupt'), { timeout: 5_000 }).toBe(true)
    const cancelledCodexTurnA = daemon.lastCodexTurnId

    // Now start Turn B!
    const turnB = randomUUID()
    await conn.send(turnB, 'Active Turn B', undefined, async () => {})
    await expect.poll(() => daemon.lastCodexTurnId !== cancelledCodexTurnA, { timeout: 5_000 }).toBe(true)
    const activeCodexTurnB = daemon.lastCodexTurnId
    const threadId = String((daemon.receivedRequests.find((r) => r.method === 'turn/start')!.params).threadId)

    // Emit late stale notifications from cancelled Turn A — Turn B MUST stay active and untouched!
    daemon.broadcast({
      method: 'item/started',
      params: { threadId, turnId: cancelledCodexTurnA, item: { type: 'agentMessage', id: 'stale_msg', text: 'SHOULD_BE_IGNORED' } },
    })
    daemon.broadcast({
      method: 'turn/completed',
      params: { threadId, turn: { id: cancelledCodexTurnA, status: 'interrupted', durationMs: 300 } },
    })

    expect(conn.view.chat?.activeTurn?.id).toBe(turnB)
    expect(JSON.stringify(conn.view.chat?.activeTurn)).not.toContain('SHOULD_BE_IGNORED')

    // Now complete Turn B cleanly!
    daemon.broadcast({
      method: 'item/started',
      params: { threadId, turnId: activeCodexTurnB, item: { type: 'agentMessage', id: 'b_msg', text: 'Turn B complete' } },
    })
    daemon.broadcast({
      method: 'item/completed',
      params: { threadId, turnId: activeCodexTurnB, item: { type: 'agentMessage', id: 'b_msg', text: 'Turn B complete' } },
    })
    daemon.broadcast({
      method: 'turn/completed',
      params: { threadId, turn: { id: activeCodexTurnB, status: 'completed', durationMs: 120 } },
    })
    await expect.poll(() => conn.view.chat?.activeTurn, { timeout: 5_000 }).toBeUndefined()
    expect(conn.view.chat?.turns.map((t) => t.id)).toEqual([turnA, turnB])

    // C. Auto-discovery fallback from stale socket to stdio + Windows .cmd path with spaces + stdin EOF safety!
    const { writeFile } = await import('node:fs/promises')
    const staleHome = join(root, 'stale-codex-home')
    const staleControlDir = join(staleHome, 'app-server-control')
    await mkdir(staleControlDir, { recursive: true })
    await writeFile(join(staleControlDir, 'app-server-control.sock'), 'stale')

    const stdioScript = join(binWithSpaces, 'stdio-server.mjs')
    await writeFile(stdioScript, `
      import readline from 'node:readline'
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
      rl.on('line', (line) => {
        if (!line.trim()) return
        const msg = JSON.parse(line)
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'fallback-stdio/1.0' } }) + '\\n')
        } else if (msg.method === 'thread/list') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ id: 'thr_fallback_1', name: 'Recovered via stdio', preview: 'ok', cwd: ${JSON.stringify(workspace)}, createdAt: 1700000000, updatedAt: 1700000050, parentThreadId: null, turns: [] }], nextCursor: null } }) + '\\n')
        } else if (msg.id !== undefined) {
          process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n')
        }
      })
    `, { mode: 0o700 })

    let wrapperPath: string
    if (process.platform === 'win32') {
      wrapperPath = join(binWithSpaces, 'codex.cmd')
      await writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${stdioScript}" %*\r\n`)
    } else {
      wrapperPath = join(binWithSpaces, 'codex')
      await writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${stdioScript}" "$@"\n`, { mode: 0o755 })
    }

    const fallbackHost = new CodexAhpHost({
      stateDirectory: join(root, 'fallback-profile'),
      discovery: {
        env: {
          ...process.env,
          CODEX_HOME: staleHome,
          PATH: `${binWithSpaces}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`,
        },
      },
    })
    const fallbackRegistry = new AgentHostRegistry(join(root, 'fallback-profile'), [], async () => owner, fallbackHost)
    cleanups.push(async () => { await fallbackRegistry.close() })

    const fallbackListed = await fallbackRegistry.list()
    expect(fallbackListed.sessions).toHaveLength(1)
    expect(fallbackListed.sessions[0].title).toBe('Recovered via stdio')

    // D. Immediate child exit on stdio rejects cleanly without unhandled stdin EPIPE/EOF!
    const exitImmediatelyScript = join(binWithSpaces, 'exit-now.mjs')
    await writeFile(exitImmediatelyScript, 'process.exit(0)\n', { mode: 0o700 })
    const { CodexAppServerClient } = await import('../src/main/codex/codexAppServerClient')
    await expect(
      CodexAppServerClient.connect({
        kind: 'stdio',
        executablePath: process.execPath,
        args: [exitImmediatelyScript],
        codexHome: staleHome,
      }),
    ).rejects.toThrow()

    // E. Slow Codex availability/discovery never stalls registry.list() past its isolated timeout budget!
    const hungHost = new CodexAhpHost({
      stateDirectory: join(root, 'hung-profile'),
      discovery: {
        env: { ...process.env, CODEX_HOME: staleHome, TASKCONTINUUM_CODEX_PATH: wrapperPath },
      },
      createAppServerClient: () => new Promise(() => {}),
    })
    const hungRegistry = new AgentHostRegistry(join(root, 'hung-profile'), [], async () => owner, hungHost, 1500)
    cleanups.push(async () => { await hungRegistry.close() })
    const t0 = performance.now()
    const hungListed = await hungRegistry.list()
    const elapsed = performance.now() - t0
    expect(elapsed).toBeLessThan(2800)
    expect(hungListed.warnings.length).toBeGreaterThan(0)

    // E2. Windows Store MSIX OpenAI.Codex package + managed CODEX_HOME/packages discovery + warning when sessions exist without binary!
    const { discoverCodexLaunchTargets } = await import('../src/main/codex/codexDiscovery')
    const msixRoot = join(root, 'WindowsApps', 'OpenAI.Codex_26.901.2854.0_x64__2p2nqsd0c76g0')
    await mkdir(join(msixRoot, 'app', 'resources'), { recursive: true })
    const msixCodexExe = join(msixRoot, 'app', 'resources', 'codex.exe')
    await writeFile(msixCodexExe, 'stub')
    const msixTargets = await discoverCodexLaunchTargets({
      platform: 'win32',
      arch: 'x64',
      env: { CODEX_HOME: join(root, 'empty-codex-home'), PATH: '' },
      lookupWindowsPackageRoots: async () => [msixRoot],
    })
    expect(msixTargets).toEqual([{ kind: 'stdio', codexHome: join(root, 'empty-codex-home'), executablePath: msixCodexExe }])

    const managedHome = join(root, 'managed-codex-home')
    const managedBin = join(managedHome, 'packages', 'app-server-daemon', 'current', 'bin', 'codex.exe')
    await mkdir(join(managedHome, 'packages', 'app-server-daemon', 'current', 'bin'), { recursive: true })
    await writeFile(managedBin, 'stub')
    const managedTargets = await discoverCodexLaunchTargets({
      platform: 'win32',
      arch: 'x64',
      env: { CODEX_HOME: managedHome, PATH: '' },
      lookupWindowsPackageRoots: async () => [],
    })
    expect(managedTargets).toEqual([{ kind: 'stdio', codexHome: managedHome, executablePath: managedBin }])

    // Versioned %LOCALAPPDATA%\Programs\Codex\<version>\codex.exe and %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe discovery!
    const fakeLocalAppData = join(root, 'LocalAppData')
    const versionedExeOlder = join(fakeLocalAppData, 'Programs', 'Codex', '0.163.0', 'codex.exe')
    const versionedExeNewer = join(fakeLocalAppData, 'Programs', 'Codex', '0.173.0', 'codex.exe')
    await mkdir(join(fakeLocalAppData, 'Programs', 'Codex', '0.163.0'), { recursive: true })
    await mkdir(join(fakeLocalAppData, 'Programs', 'Codex', '0.173.0'), { recursive: true })
    await writeFile(versionedExeOlder, 'stub')
    await writeFile(versionedExeNewer, 'stub')
    const versionedTargets = await discoverCodexLaunchTargets({
      platform: 'win32',
      arch: 'x64',
      env: { CODEX_HOME: join(root, 'empty-codex-home'), PATH: '', LOCALAPPDATA: fakeLocalAppData },
      lookupWindowsPackageRoots: async () => [],
    })
    expect(versionedTargets).toEqual([{ kind: 'stdio', codexHome: join(root, 'empty-codex-home'), executablePath: versionedExeNewer }])

    const fakeLocalAppDataHashOnly = join(root, 'LocalAppDataHash')
    const hashExe = join(fakeLocalAppDataHashOnly, 'OpenAI', 'Codex', 'bin', 'a1b2c3d4', 'codex.exe')
    await mkdir(join(fakeLocalAppDataHashOnly, 'OpenAI', 'Codex', 'bin', 'a1b2c3d4'), { recursive: true })
    await writeFile(hashExe, 'stub')
    const hashTargets = await discoverCodexLaunchTargets({
      platform: 'win32',
      arch: 'x64',
      env: { CODEX_HOME: join(root, 'empty-codex-home'), PATH: '', LOCALAPPDATA: fakeLocalAppDataHashOnly },
      lookupWindowsPackageRoots: async () => [],
    })
    expect(hashTargets).toEqual([{ kind: 'stdio', codexHome: join(root, 'empty-codex-home'), executablePath: hashExe }])

    // Verify thread/list passes modelProviders: [] so sessions across all model_provider configs (openai, agent-maestro, etc.) are returned!
    const threadListReq = daemon.receivedRequests.find((r) => r.method === 'thread/list')
    expect(threadListReq?.params.modelProviders).toEqual([])

    const orphanCodexHome = join(root, 'orphan-codex-home')
    await mkdir(join(orphanCodexHome, 'sessions', '2026'), { recursive: true })
    const orphanHost = new CodexAhpHost({
      stateDirectory: join(root, 'orphan-profile'),
      discovery: {
        platform: 'win32',
        arch: 'x64',
        env: { CODEX_HOME: orphanCodexHome, PATH: '' },
        lookupWindowsPackageRoots: async () => [],
      },
    })
    const orphanRegistry = new AgentHostRegistry(join(root, 'orphan-profile'), [], async () => owner, orphanHost)
    cleanups.push(async () => { await orphanRegistry.close() })
    const orphanListed = await orphanRegistry.list()
    expect(orphanListed.sessions).toEqual([])
    expect(orphanListed.warnings).toContainEqual(expect.stringContaining('could not locate the codex executable'))

    // F. Backward compatibility: VSCodeDeviceHost filters out Codex sessions/hosts & strips provider fields when X-TaskContinuum-Agent-Providers header is omitted by an older client, and old gateways without taskcontinuumInteractiveActions fail fast on interactive actions!
    const { VSCodeDeviceHost } = await import('../src/main/vscodeDeviceHost')
    const { newSshKeyPair } = await import('../src/main/devTunnel/sessionSsh')
    const { request: httpRequest } = await import('node:http')
    const protector = {
      available: () => true,
      encrypt: (text: string) => Buffer.from(text, 'utf8'),
      decrypt: (bytes: Buffer) => bytes.toString('utf8'),
    }
    const deviceHostDir = join(root, 'device-host-profile')
    await mkdir(deviceHostDir, { recursive: true })
    const deviceHost = new VSCodeDeviceHost(deviceHostDir, protector)
    const copilotTarget = {
      sessionId: `copilotcli:/${randomUUID()}`,
      chatId: `ahp-chat:/copilotcli/${randomUUID()}`,
      owner,
    }
    let legacyStallCodexDescribe = true
    deviceHost.setAgentHostAccess(
      {
        ...registry2,
        creationOwner: () => registry2.creationOwner(),
        creationHosts: async () => [
          { hostId: randomUUID(), name: 'Agent Host copilot', available: true },
          { hostId: CODEX_LOCAL_HOST_ID, name: 'Codex Harness (app-server)', available: true, provider: 'codex' as const, providers: ['codex' as const] },
        ],
        describe: async (t: typeof copilotTarget) => {
          if (t.sessionId.startsWith('codex:/')) {
            await new Promise((r) => setTimeout(r, legacyStallCodexDescribe ? 4000 : 5))
          }
          return {
            sessionId: t.sessionId,
            chatId: t.chatId,
            owner: t.owner,
            title: t.sessionId.startsWith('codex:/') ? 'Codex Chat' : 'Copilot Chat',
            provider: (t.sessionId.startsWith('codex:/') ? 'codex' : 'copilotcli') as 'codex' | 'copilotcli',
            updatedAt: new Date().toISOString(),
            canSend: true,
          }
        },
        prepareCreation: (hId: string, sId: string, r: string, sig: AbortSignal, tr?: string) => registry2.prepareCreation(hId, sId, r, sig, tr),
        connection: (t: typeof copilotTarget) => registry2.connection(t),
      } as unknown as AgentHostRegistry,
      async () => [copilotTarget, unmaterializedTarget],
    )
    let sshKey: ReturnType<typeof newSshKeyPair> | undefined
    for (let i = 0; i < 8; i++) {
      try { sshKey = newSshKeyPair(); break } catch { /* retry noncanonical ed25519 */ }
    }
    const paired = await deviceHost.pair(
      { clientId: randomUUID(), machineName: 'Old-Client', username: 'leon' },
      sshKey!.publicKey,
    )
    await mkdir(join(workspace, '.todoplus'), { recursive: true })
    await writeFile(join(workspace, '.todoplus', 'config.json'), JSON.stringify({ name: 'TestRepo' }))
    await deviceHost.setWorkspace(paired.id, workspace, true)
    const dhPort = await deviceHost.start()
    cleanups.push(async () => { await deviceHost.close() })

    const postDeviceJson = (path: string, bodyObj: unknown, extraHeaders: Record<string, string> = {}) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const req = httpRequest({
          hostname: '127.0.0.1',
          port: dhPort,
          path,
          method: 'POST',
          headers: {
            Host: `127.0.0.1:${dhPort}`,
            Authorization: `Bearer ${paired.token}`,
            'Content-Type': 'application/json',
            ...extraHeaders,
          },
        }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>))
        })
        req.on('error', reject)
        req.end(JSON.stringify(bodyObj))
      })

    // Old client (no X-TaskContinuum-Agent-Providers header): receives ONLY copilotcli sessions WITHOUT stalling on 4s Codex describe()!
    const legacyT0 = performance.now()
    const legacySessionsRes = await postDeviceJson('/device/agent-host/sessions', {})
    expect(performance.now() - legacyT0).toBeLessThan(800)
    expect((legacySessionsRes.sessions as Array<{ provider: string }>).map((s) => s.provider)).toEqual(['copilotcli'])
    legacyStallCodexDescribe = false

    const legacyWorkersRes = await postDeviceJson('/device/agent-host/workers', { taskId: 'T-0001' })
    const legacyHosts = legacyWorkersRes.hosts as Array<Record<string, unknown>>
    expect(legacyHosts).toHaveLength(1)
    expect(legacyHosts[0]).not.toHaveProperty('provider')
    expect(legacyHosts[0]).not.toHaveProperty('providers')

    // New client (with X-TaskContinuum-Agent-Providers: copilotcli,codex): receives BOTH copilotcli and codex!
    const modernSessionsRes = await postDeviceJson('/device/agent-host/sessions', {}, { 'X-TaskContinuum-Agent-Providers': 'copilotcli,codex' })
    expect((modernSessionsRes.sessions as Array<{ provider: string }>).map((s) => s.provider).sort()).toEqual(['codex', 'copilotcli'])

    const modernWorkersRes = await postDeviceJson('/device/agent-host/workers', { taskId: 'T-0001' }, { 'X-TaskContinuum-Agent-Providers': 'copilotcli,codex' })
    expect((modernWorkersRes.hosts as Array<Record<string, unknown>>)).toHaveLength(2)

    // G. Stop during thread/start (never sends turn/start), rejected turn/interrupt propagation, CodexSessionStore 4 MiB byte cap + legacy full-access migration, and plain AHP 1.0 copilotcli gateway steering rejection!
    const workspace2 = join(root, 'workspace-2')
    await mkdir(workspace2, { recursive: true })
    await manager2.allow(workspace2)
    const createStopBeforeTurnReq = { operationId: randomUUID(), hostId: CODEX_LOCAL_HOST_ID, provider: 'codex' as const }
    await manager2.localCreations.create(workspace2, createStopBeforeTurnReq, async () => {})
    await expect.poll(async () => (await manager2.localCreations.status(workspace2, createStopBeforeTurnReq.operationId, async () => {})).state, { timeout: 5_000 }).toBe('ready')
    const stopBeforeTurnOp = await manager2.localCreations.status(workspace2, createStopBeforeTurnReq.operationId, async () => {})
    const stopBeforeTurnConn = await manager2.connection(workspace2, {
      sessionId: stopBeforeTurnOp.session!.sessionId,
      chatId: stopBeforeTurnOp.session!.chatId,
      owner,
    })
    await stopBeforeTurnConn.open()
    const turnStartsBefore = daemon.receivedRequests.filter((r) => r.method === 'turn/start').length
    daemon.setDelayNextThreadStartMs(250)
    const earlyCancelledTurn = randomUUID()
    await stopBeforeTurnConn.send(earlyCancelledTurn, 'Stop during thread/start', undefined, async () => {})
    await stopBeforeTurnConn.cancel(earlyCancelledTurn, async () => {})
    await new Promise((r) => setTimeout(r, 350))
    expect(daemon.receivedRequests.filter((r) => r.method === 'turn/start').length).toBe(turnStartsBefore)

    // Rejected turn/interrupt on an already-bound turn rejects cancel() and keeps the turn active!
    const interruptRejectTurn = randomUUID()
    await stopBeforeTurnConn.send(interruptRejectTurn, 'Active turn refusing interrupt', undefined, async () => {})
    await expect.poll(() => daemon.receivedRequests.filter((r) => r.method === 'turn/start').length, { timeout: 5_000 }).toBe(turnStartsBefore + 1)
    daemon.setRejectNextInterrupt(true)
    await expect(stopBeforeTurnConn.cancel(interruptRejectTurn, async () => {})).rejects.toThrow(/Interrupt rejected/)
    expect(stopBeforeTurnConn.view.chat?.activeTurn?.id).toBe(interruptRejectTurn)
    // Subsequent valid cancel succeeds!
    await stopBeforeTurnConn.cancel(interruptRejectTurn, async () => {})
    await expect.poll(() => stopBeforeTurnConn.view.chat?.activeTurn, { timeout: 5_000 }).toBeUndefined()

    // Cross-turn steering guard: steering bound to Turn 1 rejects when Turn 1 finishes and Turn 2 is now active!
    const steerTurn1 = randomUUID()
    await stopBeforeTurnConn.send(steerTurn1, 'Steer race Turn 1', undefined, async () => {})
    await expect.poll(() => daemon.receivedRequests.filter((r) => r.method === 'turn/start').length, { timeout: 5_000 }).toBe(turnStartsBefore + 2)
    const steerCodexTurn1 = daemon.lastCodexTurnId
    const ws2ThreadId = String((daemon.receivedRequests.filter((r) => r.method === 'turn/start').at(-1)!.params).threadId)
    daemon.broadcast({ method: 'turn/completed', params: { threadId: ws2ThreadId, turn: { id: steerCodexTurn1, status: 'completed', durationMs: 50 } } })
    await expect.poll(() => stopBeforeTurnConn.view.chat?.activeTurn, { timeout: 5_000 }).toBeUndefined()

    const steerTurn2 = randomUUID()
    await stopBeforeTurnConn.send(steerTurn2, 'Steer race Turn 2', undefined, async () => {})
    await expect.poll(() => daemon.receivedRequests.filter((r) => r.method === 'turn/start').length, { timeout: 5_000 }).toBe(turnStartsBefore + 3)
    const steersCountBefore = daemon.receivedRequests.filter((r) => r.method === 'turn/steer').length
    await expect(
      stopBeforeTurnConn.steer(randomUUID(), 'Should NOT hit Turn 2', undefined, async () => {}, undefined, steerTurn1),
    ).rejects.toThrow(/No active turn/)
    expect(daemon.receivedRequests.filter((r) => r.method === 'turn/steer').length).toBe(steersCountBefore)
    await stopBeforeTurnConn.cancel(steerTurn2, async () => {})
    await expect.poll(() => stopBeforeTurnConn.view.chat?.activeTurn, { timeout: 5_000 }).toBeUndefined()

    // Deferred turn/interrupt rejected while turn/start is in flight: cancel() rejects and keeps turn active + hasActiveWork === true!
    const deferredRejectTurn = randomUUID()
    daemon.setDelayNextTurnStartMs(200)
    daemon.setRejectNextInterrupt(true)
    await stopBeforeTurnConn.send(deferredRejectTurn, 'Deferred interrupt reject turn', undefined, async () => {})
    await expect.poll(() => daemon.receivedRequests.filter((r) => r.method === 'turn/start').length, { timeout: 5_000 }).toBe(turnStartsBefore + 4)
    await expect(stopBeforeTurnConn.cancel(deferredRejectTurn, async () => {})).rejects.toThrow(/Interrupt rejected/)
    expect(stopBeforeTurnConn.view.chat?.activeTurn?.id).toBe(deferredRejectTurn)
    expect(host2.hasActiveWork).toBe(true)
    await stopBeforeTurnConn.cancel(deferredRejectTurn, async () => {})
    await expect.poll(() => stopBeforeTurnConn.view.chat?.activeTurn, { timeout: 5_000 }).toBeUndefined()

    // CodexSessionStore: legacy full-access migration + 4 MiB byte cap preserving ALL sessionId -> threadId links!
    const { CodexSessionStore } = await import('../src/main/codex/codexSessionStore')
    const { stat } = await import('node:fs/promises')
    const storeDir = join(root, 'bounded-store')
    await mkdir(storeDir, { recursive: true })
    await writeFile(join(storeDir, 'codex-harness-sessions.json'), JSON.stringify({
      schemaVersion: 1,
      sessions: [{
        sessionId: 'codex:/legacy_1',
        threadId: 'thr_legacy_1',
        cwd: workspace,
        createdAt: new Date().toISOString(),
        permissionsPreset: 'full-access',
      }],
    }))
    const migratedStore = new CodexSessionStore(storeDir)
    await migratedStore.load()
    expect(migratedStore.getBySessionId('codex:/legacy_1')?.permissionsPreset).toBe('default')

    // Push large entries exceeding 4 MiB raw if unbounded and verify file stays <= 4 MiB AND preserves ALL sessionId -> threadId identities!
    const bigTurnMap: Record<string, string> = {}
    for (let i = 0; i < 400; i++) {
      bigTurnMap[`codex_turn_${'x'.repeat(120)}_${i}`] = `host_turn_${'y'.repeat(120)}_${i}`
    }
    for (let s = 0; s < 45; s++) {
      await migratedStore.upsert({
        sessionId: `codex:/bulk_${s}`,
        threadId: `thr_bulk_${s}`,
        cwd: workspace,
        createdAt: new Date().toISOString(),
        title: 'T'.repeat(1500),
        turnMap: bigTurnMap,
      })
    }
    const storeFileStat = await stat(join(storeDir, 'codex-harness-sessions.json'))
    expect(storeFileStat.size).toBeLessThanOrEqual(4 * 1024 * 1024)
    const reloadedStore = new CodexSessionStore(storeDir)
    await reloadedStore.load()
    expect(reloadedStore.getBySessionId('codex:/legacy_1')?.threadId).toBe('thr_legacy_1')
    expect(reloadedStore.getBySessionId('codex:/bulk_0')?.threadId).toBe('thr_bulk_0')
    expect(reloadedStore.getBySessionId('codex:/bulk_44')?.threadId).toBe('thr_bulk_44')

    // Plain AHP 1.0 copilotcli Host rejecting dispatchAction (rejectionReason) through AgentHostGateway rejects remoteConn.steer!
    const { startAgentHostFixture } = await import('./agent-host-fixture')
    const ahpFixture = await startAgentHostFixture(undefined, '1.0.0')
    cleanups.push(async () => { await ahpFixture.close() })
    const ahpDiscovery = join(root, 'ahp-copilot-discovery')
    await mkdir(ahpDiscovery, { recursive: true })
    await writeFile(join(ahpDiscovery, 'host.json'), JSON.stringify(ahpFixture.endpoint))
    const ahpRegistry = new AgentHostRegistry(join(root, 'ahp-reg-profile'), [ahpDiscovery], async () => owner)
    cleanups.push(async () => { await ahpRegistry.close() })
    const ahpTarget = { owner, sessionId: ahpFixture.sessionId, chatId: ahpFixture.chatId }
    const ahpOwnerConn = await ahpRegistry.connection(ahpTarget)
    await ahpOwnerConn.open()
    // Seed an active turn on the plain AHP 1.0 copilotcli host, then configure the host to reject steering!
    const copilotActiveTurn = randomUUID()
    ahpFixture.action({
      type: 'chat/turnStarted',
      turnId: copilotActiveTurn,
      startedAt: new Date().toISOString(),
      message: { text: 'Running copilot turn', origin: { kind: 'user' } },
    })
    await expect.poll(() => ahpOwnerConn.view.chat?.activeTurn?.id, { timeout: 5_000 }).toBe(copilotActiveTurn)
    ahpFixture.setRejectNextChatDispatch('Provider rejected steering')

    const ahpGwHttp = createServer()
    const ahpGw = attachAgentHostGateway(ahpGwHttp, {
      port: () => (ahpGwHttp.address() as { port: number }).port,
      authorize: async () => ({
        canSend: true,
        actor: { clientId: randomUUID(), machineName: 'Remote-Caller', username: 'leon' },
      }),
      connection: async () => ahpOwnerConn,
    })
    await new Promise<void>((r) => ahpGwHttp.listen(0, '127.0.0.1', () => r()))
    const ahpGwPort = (ahpGwHttp.address() as { port: number }).port
    const ahpRemoteConn = new AgentHostConnection(
      ahpTarget,
      join(root, 'ahp-remote-profile'),
      (sig) => connectAgentHostWebSocket(
        `ws://127.0.0.1:${ahpGwPort}/device/agent-host?target=${Buffer.from(JSON.stringify(ahpTarget), 'utf8').toString('base64url')}`,
        { headers: { Authorization: 'Bearer tok' } },
        sig,
      ),
    )
    cleanups.push(async () => {
      await ahpRemoteConn.close()
      ahpGw.close()
      await new Promise<void>((r) => ahpGwHttp.close(() => r()))
    })
    await ahpRemoteConn.open()
    await expect(
      ahpRemoteConn.steer(randomUUID(), 'Steer rejected by copilotcli host', undefined, async () => {}),
    ).rejects.toThrow(/no longer available/)

    // Opposite origin-less tool confirmation arriving right before explicit rejection must NOT be mistaken for confirmation!
    ahpFixture.action({
      type: 'chat/toolCallStart',
      turnId: copilotActiveTurn,
      toolCallId: 'tc_race_1',
      toolName: 'bash',
      displayName: 'Run command',
    })
    ahpFixture.action({
      type: 'chat/toolCallReady',
      turnId: copilotActiveTurn,
      toolCallId: 'tc_race_1',
      confirmationTitle: 'Approve bash',
      invocationMessage: 'echo hi',
      options: [
        { id: 'accept', label: 'Approve', kind: 'approve' },
        { id: 'decline', label: 'Deny', kind: 'deny' },
      ],
    })
    await expect.poll(() => {
      const part = ahpRemoteConn.view.chat?.activeTurn?.responseParts.find(
        (p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'tc_race_1',
      )
      return part?.kind === 'toolCall' ? part.toolCall.status : undefined
    }, { timeout: 5_000 }).toBe('pending-confirmation')

    ahpFixture.setRejectNextChatDispatch('Already denied by another actor', () => {
      ahpFixture.action({
        type: 'chat/toolCallConfirmed',
        turnId: copilotActiveTurn,
        toolCallId: 'tc_race_1',
        approved: false,
        reason: 'denied',
      })
    })
    await expect(
      ahpRemoteConn.confirmToolCall({ turnId: copilotActiveTurn, toolCallId: 'tc_race_1', approved: true }, async () => {}),
    ).rejects.toThrow(/no longer available/)

    // Pre-spawn command approval followed by item/started streams live outputDelta to terminal, and permissions approval marks completed!
    const liveStreamTurn = randomUUID()
    await stopBeforeTurnConn.send(liveStreamTurn, 'Test live terminal after pre-spawn approval', undefined, async () => {})
    await expect.poll(() => daemon.receivedRequests.filter((r) => r.method === 'turn/start').length, { timeout: 5_000 }).toBe(turnStartsBefore + 5)
    const liveStreamCodexTurn = daemon.lastCodexTurnId

    const preSpawnCmdPromise = daemon.sendServerRequest<{ decision: string }>('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId: ws2ThreadId,
      turnId: liveStreamCodexTurn,
      itemId: 'cmd_prespawn_1',
      command: 'echo streaming-ok',
      cwd: workspace2,
    })
    await expect.poll(() => {
      const part = stopBeforeTurnConn.view.chat?.activeTurn?.responseParts.find(
        (p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'cmd_prespawn_1',
      )
      return part?.kind === 'toolCall' ? part.toolCall.status : undefined
    }, { timeout: 5_000 }).toBe('pending-confirmation')
    await stopBeforeTurnConn.confirmToolCall({ turnId: liveStreamTurn, toolCallId: 'cmd_prespawn_1', approved: true, selectedOptionId: 'accept' }, async () => {})
    expect(await preSpawnCmdPromise).toEqual({ decision: 'accept' })

    // Now Codex emits item/started + outputDelta for cmd_prespawn_1!
    daemon.broadcast({
      method: 'item/started',
      params: { threadId: ws2ThreadId, turnId: liveStreamCodexTurn, item: { type: 'commandExecution', id: 'cmd_prespawn_1', command: 'echo streaming-ok', cwd: workspace2 } },
    })
    daemon.broadcast({
      method: 'item/commandExecution/outputDelta',
      params: { threadId: ws2ThreadId, turnId: liveStreamCodexTurn, itemId: 'cmd_prespawn_1', delta: 'streaming-ok\n' },
    })
    let termResId = ''
    await expect.poll(() => {
      const part = stopBeforeTurnConn.view.chat?.activeTurn?.responseParts.find(
        (p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'cmd_prespawn_1',
      )
      const content = part?.kind === 'toolCall' && 'content' in part.toolCall ? part.toolCall.content : undefined
      const termItem = content?.find((c) => c.type === 'terminal')
      if (termItem?.type === 'terminal') termResId = termItem.resource
      return termResId
    }, { timeout: 5_000 }).toMatch(/^ahp-terminal:/)
    const termSnap = await stopBeforeTurnConn.terminal(termResId, false)
    expect(JSON.stringify(termSnap.state)).toContain('streaming-ok')

    // Permissions approval completes cleanly (never stranded running -> cancelled on endTurn)!
    const permPromise = daemon.sendServerRequest<{ permissions: Record<string, unknown>; scope: string }>('item/permissions/requestApproval', {
      threadId: ws2ThreadId,
      turnId: liveStreamCodexTurn,
      itemId: 'perm_req_1',
      reason: 'Allow network',
      permissions: { network: true },
    })
    await expect.poll(() => {
      const part = stopBeforeTurnConn.view.chat?.activeTurn?.responseParts.find(
        (p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'perm_req_1',
      )
      return part?.kind === 'toolCall' ? part.toolCall.status : undefined
    }, { timeout: 5_000 }).toBe('pending-confirmation')
    await stopBeforeTurnConn.confirmToolCall({ turnId: liveStreamTurn, toolCallId: 'perm_req_1', approved: true, selectedOptionId: 'turn' }, async () => {})
    expect(await permPromise).toEqual({ permissions: { network: true }, scope: 'turn' })

    daemon.broadcast({
      method: 'item/completed',
      params: { threadId: ws2ThreadId, turnId: liveStreamCodexTurn, item: { type: 'commandExecution', id: 'cmd_prespawn_1', command: 'echo streaming-ok', cwd: workspace2, status: 'completed', exitCode: 0 } },
    })
    daemon.broadcast({ method: 'turn/completed', params: { threadId: ws2ThreadId, turn: { id: liveStreamCodexTurn, status: 'completed', durationMs: 80 } } })
    await expect.poll(() => stopBeforeTurnConn.view.chat?.activeTurn, { timeout: 5_000 }).toBeUndefined()
    const finishedTurn = stopBeforeTurnConn.view.chat!.turns.at(-1)!
    const finishedPermPart = finishedTurn.responseParts.find((p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'perm_req_1')
    expect(finishedPermPart?.kind === 'toolCall' ? finishedPermPart.toolCall.status : undefined).toBe('completed')

    // Also verify item/started BEFORE requestApproval preserves terminalResource across approval, AND serverRequest/resolved completes permissions tool calls!
    const postStartTurn = randomUUID()
    await stopBeforeTurnConn.send(postStartTurn, 'Test item/started before approval', undefined, async () => {})
    await expect.poll(() => daemon.receivedRequests.filter((r) => r.method === 'turn/start').length, { timeout: 5_000 }).toBe(turnStartsBefore + 6)
    const postStartCodexTurn = daemon.lastCodexTurnId
    daemon.broadcast({
      method: 'item/started',
      params: { threadId: ws2ThreadId, turnId: postStartCodexTurn, item: { type: 'commandExecution', id: 'cmd_poststart_1', command: 'echo after-start', cwd: workspace2 } },
    })
    const postStartApproval = daemon.sendServerRequest<{ decision: string }>('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId: ws2ThreadId,
      turnId: postStartCodexTurn,
      itemId: 'cmd_poststart_1',
      command: 'echo after-start',
      cwd: workspace2,
    })
    await expect.poll(() => {
      const part = stopBeforeTurnConn.view.chat?.activeTurn?.responseParts.find(
        (p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'cmd_poststart_1',
      )
      return part?.kind === 'toolCall' ? part.toolCall.status : undefined
    }, { timeout: 5_000 }).toBe('pending-confirmation')
    await stopBeforeTurnConn.confirmToolCall({ turnId: postStartTurn, toolCallId: 'cmd_poststart_1', approved: true, selectedOptionId: 'accept' }, async () => {})
    expect(await postStartApproval).toEqual({ decision: 'accept' })
    await expect.poll(() => {
      const part = stopBeforeTurnConn.view.chat?.activeTurn?.responseParts.find(
        (p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'cmd_poststart_1',
      )
      const content = part?.kind === 'toolCall' && 'content' in part.toolCall ? part.toolCall.content : undefined
      return content?.some((c) => c.type === 'terminal') ?? false
    }, { timeout: 5_000 }).toBe(true)

    const { id: extPermReqId } = daemon.sendServerRequestWithId('item/permissions/requestApproval', {
      threadId: ws2ThreadId,
      turnId: postStartCodexTurn,
      itemId: 'perm_ext_1',
      reason: 'External permission resolve',
      permissions: { network: true },
    })
    await expect.poll(() => {
      const part = stopBeforeTurnConn.view.chat?.activeTurn?.responseParts.find(
        (p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'perm_ext_1',
      )
      return part?.kind === 'toolCall' ? part.toolCall.status : undefined
    }, { timeout: 5_000 }).toBe('pending-confirmation')
    daemon.broadcast({ method: 'serverRequest/resolved', params: { threadId: ws2ThreadId, requestId: extPermReqId } })
    daemon.broadcast({
      method: 'item/completed',
      params: { threadId: ws2ThreadId, turnId: postStartCodexTurn, item: { type: 'commandExecution', id: 'cmd_poststart_1', command: 'echo after-start', cwd: workspace2, status: 'completed', exitCode: 0 } },
    })
    daemon.broadcast({ method: 'turn/completed', params: { threadId: ws2ThreadId, turn: { id: postStartCodexTurn, status: 'completed', durationMs: 60 } } })
    await expect.poll(() => stopBeforeTurnConn.view.chat?.activeTurn, { timeout: 5_000 }).toBeUndefined()
    const extPermFinishedPart = stopBeforeTurnConn.view.chat!.turns.at(-1)!.responseParts.find((p) => p.kind === 'toolCall' && p.toolCall.toolCallId === 'perm_ext_1')
    expect(extPermFinishedPart?.kind === 'toolCall' ? extPermFinishedPart.toolCall.status : undefined).toBe('completed')

    // Mixed-version compatibility: v1 gateway (taskcontinuumInteractiveActions === 1) forwarding origin-stamped owner envelopes still handles remote cancel() via dispatchAction fallback!
    const v1GatewayFixture = await startAgentHostFixture({
      taskcontinuumCanSend: true,
      taskcontinuumInteractiveActions: 1,
    }, '1.0.0')
    cleanups.push(async () => { await v1GatewayFixture.close() })
    const v1Target = { owner, sessionId: v1GatewayFixture.sessionId, chatId: v1GatewayFixture.chatId }
    const v1Turn = randomUUID()
    v1GatewayFixture.action({
      type: 'chat/turnStarted',
      turnId: v1Turn,
      startedAt: new Date().toISOString(),
      message: { text: 'Running on v1 gateway', origin: { kind: 'user' } },
    })
    v1GatewayFixture.setStampDifferentOriginOnNextDispatch(true)
    const v1Endpoint = v1GatewayFixture.endpoint.endpoint
    if (v1Endpoint.type !== 'tcp') throw new Error('Expected tcp endpoint')
    const v1Conn = new AgentHostConnection(
      v1Target,
      join(root, 'v1-gw-profile'),
      (sig) => connectAgentHostWebSocket(`ws://${v1Endpoint.host}:${v1Endpoint.port}/?tkn=${v1GatewayFixture.endpoint.connectionToken}`, {}, sig),
    )
    cleanups.push(async () => { await v1Conn.close() })
    await v1Conn.open()
    await expect.poll(() => v1Conn.view.chat?.activeTurn?.id, { timeout: 5_000 }).toBe(v1Turn)
    await v1Conn.cancel(v1Turn, async () => {})
    await expect.poll(() => v1Conn.view.chat?.activeTurn, { timeout: 5_000 }).toBeUndefined()
  }, 45_000)

  it('supports bidirectional collaboration between GHC (copilotcli) and Codex (codex) sessions even without an open UI panel', async () => {
    const { SessionCollaborationService } = await import('../src/main/sessionCollaborationService')
    const { startAgentHostFixture } = await import('./agent-host-fixture')
    const { canonicalPolicyRoot } = await import('../src/main/linkedSessionPolicy')

    const root = await mkdtemp(join(tmpdir(), 'tc-ghc-codex-collab-'))
    const codexHome = join(root, 'codex-home')
    const controlDir = join(codexHome, 'app-server-control')
    const workspace = join(root, 'workspace')
    const profile = join(root, 'profile')
    const vsDiscovery = join(root, 'vscode-discovery')
    await Promise.all([
      mkdir(controlDir, { recursive: true, mode: 0o700 }),
      mkdir(workspace, { recursive: true }),
      mkdir(profile, { recursive: true }),
      mkdir(vsDiscovery, { recursive: true }),
    ])

    const pipeOrSock = process.platform === 'win32'
      ? `\\\\.\\pipe\\tc-collab-codex-${randomUUID()}`
      : join(controlDir, 'app-server-control.sock')
    const daemon = await startMockCodexDaemon(pipeOrSock)
    const ghcFixture = await startAgentHostFixture(undefined, '1.0.0')
    cleanups.push(async () => {
      await ghcFixture.close()
      await daemon.close()
      await rm(root, { recursive: true, force: true })
    })
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(vsDiscovery, 'ghc.json'), JSON.stringify(ghcFixture.endpoint))

    const owner = { clientId: randomUUID(), machineName: 'Collab-Workstation', username: 'leon' }
    const codexHost = new CodexAhpHost({
      stateDirectory: profile,
      discovery: { env: { ...process.env, CODEX_HOME: codexHome, TASKCONTINUUM_CODEX_SOCKET: pipeOrSock } },
    })
    const registry = new AgentHostRegistry(profile, [vsDiscovery], async () => ({ clientId: owner.clientId, machineName: owner.machineName }), codexHost)
    const devicesStub = {
      list: async () => [],
      agentHostSessions: vi.fn(async () => ({ sessions: [], warnings: [] })),
      agentHostTransport: vi.fn(),
    } as unknown as VSCodeDeviceClient
    const manager = new AgentHostManager(profile, registry, devicesStub, async () => ({ clientId: owner.clientId, machineName: owner.machineName }))
    await manager.allow(workspace)
    cleanups.push(async () => { await manager.close(); await registry.close() })

    // Create a new Codex session via TC (without opening an AgentHostPanel watch!)
    const createReq = { operationId: randomUUID(), hostId: CODEX_LOCAL_HOST_ID, provider: 'codex' as const }
    await manager.localCreations.create(workspace, createReq, async () => {})
    await expect.poll(async () => (await manager.localCreations.status(workspace, createReq.operationId, async () => {})).state, { timeout: 5_000 }).toBe('ready')
    const createdOp = await manager.localCreations.status(workspace, createReq.operationId, async () => {})

    const codexTarget = {
      sessionId: createdOp.session!.sessionId,
      chatId: createdOp.session!.chatId,
      owner: { clientId: owner.clientId, machineName: owner.machineName },
    }
    const ghcTarget = {
      sessionId: ghcFixture.sessionId,
      chatId: ghcFixture.chatId,
      owner: { clientId: owner.clientId, machineName: owner.machineName },
    }
    const canonicalWs = await canonicalPolicyRoot(workspace)

    const collab = new SessionCollaborationService({
      directory: profile,
      identity: async () => owner,
      devices: { list: async () => [] },
      agentHosts: {
        hasConsent: async () => true,
        authorize: async () => {},
        connection: (_r, target) => registry.connection(target),
        local: registry,
      },
      readWorkspace: async () => ({ tasks: [{ id: 'T-0072', title: 'GHC <-> Codex Collaboration' }] }),
      readLinks: async (r) => ({
        document: {
          schemaVersion: '2.1' as const,
          bindings: r === canonicalWs ? {
            'T-0072': [
              { ...ghcTarget, provider: 'agent-host' as const },
              { ...codexTarget, provider: 'agent-host' as const },
            ],
          } : ({} as Record<string, Array<typeof ghcTarget & { provider: 'agent-host' }>>),
        },
        revision: 'rev-collab-1',
        localOwner: { clientId: owner.clientId, machineName: owner.machineName },
      }),
    })
    const nativeTools = new TaskContinuumAgentHostTools((r, target, beforeAccept) => ({
      collaboration: collab.forWorkspace(r, { target, beforeAccept }),
    }))
    collab.setNativeTools(nativeTools)
    cleanups.push(async () => { await collab.close() })

    // 1. GHC -> Codex: GHC lists sessions on T-0072, sees Codex session, and sends a collaboration message!
    const ghcApi = collab.forWorkspace(workspace, { target: ghcTarget, beforeAccept: async () => {} })
    const listed = await ghcApi.listSessions({ taskId: 'T-0072' })
    expect(listed.sessions.map((s) => s.sessionId).sort()).toEqual([ghcTarget.sessionId, codexTarget.sessionId].sort())
    const codexEntry = listed.sessions.find((s) => s.sessionId === codexTarget.sessionId)!
    const ghcEntry = listed.sessions.find((s) => s.sessionId === ghcTarget.sessionId)!

    const msgToCodexId = randomUUID()
    const sendToCodexStatus = await ghcApi.sendMessage({
      targetRef: codexEntry.targetRef,
      messageId: msgToCodexId,
      text: 'Hi Codex, please inspect parser.ts and reply back to me!',
    })
    expect(sendToCodexStatus.state).toBe('delivered')

    // Verify Codex received thread/start WITH dynamicTools attached automatically even though no UI panel was open!
    await expect.poll(() => daemon.receivedRequests.some((r) => r.method === 'turn/start'), { timeout: 5_000 }).toBe(true)
    const threadStart = daemon.receivedRequests.find((r) => r.method === 'thread/start')!
    expect((threadStart.params.dynamicTools as Array<{ name: string }>).map((t) => t.name))
      .toContain('taskcontinuum_collaboration_send_message')

    // 2. Codex -> GHC: During its turn, Codex calls `item/tool/call` (`taskcontinuum_collaboration_send_message`) back to GHC!
    const codexThreadId = String((daemon.receivedRequests.find((r) => r.method === 'turn/start')!.params).threadId)
    const codexLiveTurnId = daemon.lastCodexTurnId
    const msgToGhcId = randomUUID()
    const toolReply = await daemon.sendServerRequest<{ contentItems: Array<{ text: string }>; success: boolean }>('item/tool/call', {
      threadId: codexThreadId,
      turnId: codexLiveTurnId,
      callId: 'codex_collab_send_1',
      tool: 'taskcontinuum_collaboration_send_message',
      arguments: {
        targetRef: ghcEntry.targetRef,
        messageId: msgToGhcId,
        text: 'Hello GHC! Parser review finished on Codex side.',
      },
    })
    expect(toolReply.success).toBe(true)

    // Verify GHC received the turn with collaboration provenance pointing to the Codex session!
    const ghcTurnDispatch = ghcFixture.dispatches.find(
      (d) => (d as { type?: string; turnId?: string }).type === 'chat/turnStarted'
        && (d as { turnId?: string }).turnId === msgToGhcId,
    ) as { message?: { text?: string; _meta?: { taskcontinuumCollaboration?: { sourceTarget?: { sessionId?: string } } } } } | undefined
    expect(ghcTurnDispatch?.message?.text).toBe('Hello GHC! Parser review finished on Codex side.')
    expect(ghcTurnDispatch?.message?._meta?.taskcontinuumCollaboration?.sourceTarget?.sessionId).toBe(codexTarget.sessionId)
  }, 25_000)
})
