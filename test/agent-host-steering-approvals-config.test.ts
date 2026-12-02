// @vitest-environment node
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AhpClient } from '@microsoft/agent-host-protocol/client'
import { MessageKind } from '@microsoft/agent-host-protocol'
import type {
  ChatInputQuestionKind,
  ChatToolCallCompleteAction,
  ConfirmationOptionKind,
  SessionActiveClientSetAction,
  SessionInputRequestKind,
  ToolCallContributorKind,
  ToolCallStatus,
} from '@microsoft/agent-host-protocol'
import { AgentHostConnection } from '../src/main/agentHostConnection'
import { attachAgentHostGateway } from '../src/main/agentHostGateway'
import { connectAgentHostWebSocket, connectLocalAgentHost } from '../src/main/agentHostTransport'
import { SessionCollaborationService } from '../src/main/sessionCollaborationService'
import { TaskContinuumAgentHostTools } from '../src/main/taskContinuumAgentHostTools'
import { formatCollaborationTargetRef } from '../src/shared/sessionCollaboration'
import type { AgentHostTarget } from '../src/shared/agentHost'
import { startAgentHostFixture } from './agent-host-fixture'

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function tempDir(prefix: string): Promise<string> {
  const dir = resolve('.runtime', `${prefix}-${randomUUID()}`)
  await mkdir(dir, { recursive: true })
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function setupGatewayFixture(protocolVersion = '1.1.0', nativeTools?: TaskContinuumAgentHostTools) {
  const root = await tempDir('ahp11-gateway')
  const host = await startAgentHostFixture(undefined, protocolVersion)
  cleanups.push(() => host.close())

  host.setSessionConfig({
    schema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          title: 'Execution mode',
          default: 'interactive',
          enum: ['interactive', 'plan', 'autopilot'],
          chatMutable: true,
        },
        autoApprove: {
          type: 'string',
          title: 'Approval policy',
          default: 'default',
          enum: ['default', 'assisted', 'autoApprove'],
          chatMutable: true,
        },
        availableApprovalModes: {
          type: 'array',
          title: 'Available approval modes',
          readOnly: true,
        },
        isolation: {
          type: 'string',
          title: 'Workspace isolation',
          default: 'folder',
          enum: ['folder', 'worktree'],
          sessionMutable: false,
        },
        shellInitScripts: {
          type: 'string',
          title: 'Internal shell init',
        },
      },
    },
    values: {
      mode: 'interactive',
      autoApprove: 'default',
      availableApprovalModes: ['default', 'assisted'],
      isolation: 'worktree',
      shellInitScripts: 'secret-shell-bootstrap',
    },
  })
  host.setChatConfig({
    values: {
      mode: 'interactive',
      autoApprove: 'default',
    },
  })

  const owner = { clientId: randomUUID(), machineName: 'Owner-Host', username: 'owner' }
  const caller = { clientId: randomUUID(), machineName: 'Caller-Studio', username: 'alice' }
  const target: AgentHostTarget = {
    sessionId: host.sessionId,
    chatId: host.chatId,
    owner: { clientId: owner.clientId, machineName: owner.machineName },
  }

  const ownerConnection = new AgentHostConnection(
    target,
    join(root, 'owner-cache'),
    (signal) => connectLocalAgentHost(host.endpoint, signal),
    true,
  )
  cleanups.push(() => ownerConnection.close())

  let canSend = true
  const token = 't'.repeat(43)
  const server = createServer()
  const gateway = attachAgentHostGateway(server, {
    port: () => (server.address() as { port: number } | null)?.port,
    nativeTools,
    authorize: async (suppliedToken, requestedTarget, requiresSend) => {
      if (suppliedToken !== token || requestedTarget.chatId !== target.chatId) throw new Error('Unauthorized.')
      if (requiresSend && !canSend) throw new Error('Send permission denied.')
      return { canSend, actor: caller, taskIds: ['T-0072'] }
    },
    connection: async () => {
      await ownerConnection.open()
      return ownerConnection
    },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  cleanups.push(async () => {
    gateway.close()
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  })

  const gatewayUrl = `ws://127.0.0.1:${port}/device/agent-host?target=${Buffer.from(JSON.stringify(target)).toString('base64url')}`
  const connectRemote = (signal: AbortSignal) => connectAgentHostWebSocket(
    gatewayUrl,
    { headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` } },
    signal,
  )
  const remoteConnection = new AgentHostConnection(target, join(root, 'remote-cache'), connectRemote)
  cleanups.push(() => remoteConnection.close())

  return {
    root,
    host,
    owner,
    caller,
    target,
    ownerConnection,
    remoteConnection,
    gatewayUrl,
    port,
    token,
    setCanSend: (next: boolean) => { canSend = next },
  }
}

describe('AHP 1.1 steering, queueing, remote approvals/elicitations, and per-chat config', () => {
  it('steers, queues, edits, removes, and preserves socket health on stale steering races through the remote gateway', async () => {
    const f = await setupGatewayFixture('1.1.0')
    await f.remoteConnection.open()
    expect(f.remoteConnection.view.protocolVersion).toBe('1.1.0')
    expect(f.remoteConnection.view.canSend).toBe(true)
    expect(f.remoteConnection.view.canSteer).toBe(false)

    // Start an active turn on the native host.
    const activeTurnId = randomUUID()
    f.host.action({
      type: 'chat/turnStarted',
      turnId: activeTurnId,
      startedAt: '2026-12-02T11:00:00.000Z',
      message: { text: 'Refactor gateway', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => {
      expect(f.remoteConnection.view.chat?.activeTurn?.id).toBe(activeTurnId)
      expect(f.remoteConnection.view.canSend).toBe(false)
      expect(f.remoteConnection.view.canSteer).toBe(true)
      expect(f.remoteConnection.view.canQueue).toBe(true)
    })

    // Steer with spoofed caller identity -> gateway overwrites taskcontinuumActor with authenticated caller!
    const steerId = randomUUID()
    await f.remoteConnection.setPendingMessage(
      steerId,
      'steering',
      'Focus only on src/main first',
      undefined,
      async () => {},
      { clientId: randomUUID(), machineName: 'Spoofed', username: 'mallory' },
    )
    await vi.waitFor(() => {
      expect(f.remoteConnection.view.chat?.queuedMessages).toMatchObject([
        { id: steerId, kind: 'steering', message: { text: 'Focus only on src/main first' } },
      ])
    })
    const dispatchedSteer = f.host.dispatches.at(-1) as { message: { _meta: { taskcontinuumActor: unknown } } }
    expect(dispatchedSteer.message._meta.taskcontinuumActor).toEqual(f.caller)

    // Queue a follow-up, then edit it in place, then remove the steering message.
    const queueId = randomUUID()
    await f.remoteConnection.setPendingMessage(queueId, 'queued', 'Run targeted tests afterwards', undefined, async () => {}, f.caller)
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.queuedMessages).toHaveLength(2))

    await f.remoteConnection.setPendingMessage(queueId, 'queued', 'Run targeted tests and lint afterwards', undefined, async () => {}, f.caller)
    await vi.waitFor(() => {
      expect(f.remoteConnection.view.chat?.queuedMessages?.find((m) => m.id === queueId)?.message.text)
        .toBe('Run targeted tests and lint afterwards')
    })

    await f.remoteConnection.removePendingMessage(steerId, 'steering', async () => {})
    await vi.waitFor(() => {
      expect(f.remoteConnection.view.chat?.queuedMessages).toMatchObject([{ id: queueId, kind: 'queued' }])
      expect(f.remoteConnection.view.chat?.steeringMessage).toBeUndefined()
    })

    // Finish the active turn and remove the queued item, then verify steering when idle rejects cleanly WITHOUT closing the gateway WebSocket!
    f.host.action({ type: 'chat/pendingMessageRemoved', kind: 'queued', id: queueId })
    f.host.action({ type: 'chat/turnComplete', turnId: activeTurnId, duration: 20 })
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.activeTurn).toBeUndefined())

    await expect(
      f.remoteConnection.setPendingMessage(randomUUID(), 'steering', 'Too late to steer', undefined, async () => {}, f.caller),
    ).rejects.toThrow(/No turn is currently running|changed/)
    expect(f.remoteConnection.view.state).toBe('connected')
  })

  it('preserves native tool relay when a remotely queued message starts its own turn', async () => {
    const relaySpy = vi.fn(async () => ({ result: { ok: true } }))
    const ownerTools = new TaskContinuumAgentHostTools(() => {
      throw new Error('Owner workspace must never execute caller tools.')
    })
    const f = await setupGatewayFixture('1.1.0', ownerTools)
    const callerSideConnection = new AgentHostConnection(
      f.target,
      join(f.root, 'caller-relay-cache'),
      (signal) => connectAgentHostWebSocket(
        f.gatewayUrl,
        { headers: { Host: `127.0.0.1:${f.port}`, Authorization: `Bearer ${f.token}` } },
        signal,
      ),
      false,
      relaySpy,
    )
    cleanups.push(() => callerSideConnection.close())

    await callerSideConnection.open()
    const registration = () => (f.host.dispatches as SessionActiveClientSetAction[]).find((a) => a.type === 'session/activeClientSet')
    await vi.waitFor(() => expect(registration()).toBeDefined())
    const clientId = registration()!.activeClient.clientId

    f.host.action({
      type: 'chat/turnStarted',
      turnId: 'busy-initial',
      startedAt: '2026-12-02T11:05:00.000Z',
      message: { text: 'Initial busy turn', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(callerSideConnection.view.chat?.activeTurn?.id).toBe('busy-initial'))

    const queuedId = randomUUID()
    await callerSideConnection.setPendingMessage(queuedId, 'queued', 'List sessions when my turn starts', undefined, async () => {}, f.caller)
    await vi.waitFor(() => expect(callerSideConnection.view.chat?.queuedMessages).toMatchObject([{ id: queuedId }]))

    // Host finishes busy-initial and consumes queuedId into a new turn!
    const consumedTurnId = randomUUID()
    f.host.action({ type: 'chat/turnComplete', turnId: 'busy-initial', duration: 10 })
    f.host.action({
      type: 'chat/turnStarted',
      turnId: consumedTurnId,
      queuedMessageId: queuedId,
      startedAt: '2026-12-02T11:05:01.000Z',
      message: { text: 'List sessions when my turn starts', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: f.caller } },
    })

    const toolCallId = randomUUID()
    f.host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        kind: 'toolClientExecution' as SessionInputRequestKind.ToolClientExecution,
        id: toolCallId,
        turnId: consumedTurnId,
        clientId,
        chat: f.target.chatId,
        toolCall: {
          status: 'running' as ToolCallStatus.Running,
          toolCallId,
          toolName: 'taskcontinuum_collaboration_list_sessions',
          displayName: 'List sessions',
          invocationMessage: 'Listing sessions',
          confirmed: 'not-needed' as never,
          contributor: { kind: 'client' as ToolCallContributorKind.Client, clientId },
          toolInput: '{}',
        },
      },
    })

    await vi.waitFor(() => {
      const done = (f.host.dispatches as ChatToolCallCompleteAction[]).find(
        (item) => item.type === 'chat/toolCallComplete' && item.toolCallId === toolCallId,
      )
      expect(done?.result).toMatchObject({ success: true, structuredContent: { result: { ok: true } } })
    })
    expect(relaySpy).toHaveBeenCalledOnce()
  })

  it('scopes inputNeeded to the authorized chat and completes tool confirmations and elicitations remotely', async () => {
    const f = await setupGatewayFixture('1.1.0')
    await f.remoteConnection.open()

    const turnId = randomUUID()
    f.host.action({
      type: 'chat/turnStarted',
      turnId,
      startedAt: '2026-12-02T11:10:00.000Z',
      message: { text: 'Deploy changes', origin: { kind: MessageKind.User } },
    })

    // Emit a sibling chat inputNeeded on the same session: must NEVER leak through the gateway!
    f.host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        id: 'private-sibling-req',
        chat: 'ahp-chat:/private-other',
        kind: 'chatInput' as SessionInputRequestKind.ChatInput,
        request: { id: 'secret-q', message: 'Secret sibling question' },
      },
    })

    // Emit a pending tool confirmation with options & editable input on target.chatId.
    f.host.action({
      type: 'chat/responsePart',
      turnId,
      part: {
        kind: 'toolCall',
        toolCall: {
          toolCallId: 'tool-confirm-1',
          toolName: 'powershell',
          displayName: 'Run PowerShell',
          status: 'pending-confirmation' as ToolCallStatus.PendingConfirmation,
          confirmationTitle: 'Run shell command',
          invocationMessage: 'npm test',
          toolInput: 'npm test',
          editable: true,
          options: [
            { id: 'allow-once', label: 'Allow Once', kind: 'approve' as ConfirmationOptionKind.Approve },
            { id: 'allow-session', label: 'Allow in this Session', kind: 'approve' as ConfirmationOptionKind.Approve, group: 1 },
            { id: 'skip', label: 'Skip', kind: 'deny' as ConfirmationOptionKind.Deny, group: 2 },
          ],
        },
      },
    })
    f.host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        id: 'session-tool-confirm-1',
        chat: f.target.chatId,
        kind: 'toolConfirmation' as SessionInputRequestKind.ToolConfirmation,
        turnId,
        toolCall: {
          toolCallId: 'tool-confirm-1',
          toolName: 'powershell',
          displayName: 'Run PowerShell',
          status: 'pending-confirmation' as ToolCallStatus.PendingConfirmation,
          invocationMessage: 'npm test',
        },
      },
    })

    await vi.waitFor(() => {
      expect(f.remoteConnection.view.inputNeeded).toEqual([
        expect.objectContaining({ id: 'session-tool-confirm-1', chat: f.target.chatId }),
      ])
    })

    // Invalid option kind mismatch is rejected cleanly without dropping the connection.
    await expect(f.remoteConnection.confirmToolCall({
      stage: 'parameter',
      turnId,
      toolCallId: 'tool-confirm-1',
      approved: true,
      selectedOptionId: 'skip',
    }, async () => {})).rejects.toThrow()
    expect(f.remoteConnection.view.state).toBe('connected')

    // Approve with 'allow-session' and edited parameter input!
    await f.remoteConnection.confirmToolCall({
      stage: 'parameter',
      turnId,
      toolCallId: 'tool-confirm-1',
      approved: true,
      selectedOptionId: 'allow-session',
      editedToolInput: 'npm run test -- --run',
    }, async () => {})

    await vi.waitFor(() => {
      const part = f.remoteConnection.view.chat?.activeTurn?.responseParts[0]
      expect(part).toMatchObject({
        kind: 'toolCall',
        toolCall: {
          status: 'running' as ToolCallStatus.Running,
          toolInput: 'npm run test -- --run',
          selectedOption: { id: 'allow-session' },
        },
      })
      expect(f.remoteConnection.view.inputNeeded).toBeUndefined()
    })

    // Emit an ask_user elicitation (chat/inputRequested) and answer it!
    f.host.action({
      type: 'chat/inputRequested',
      request: {
        id: 'req-env-1',
        message: 'Select target environment and port',
        questions: [
          {
            id: 'env',
            kind: 'single-select' as ChatInputQuestionKind.SingleSelect,
            title: 'Environment',
            message: 'Which environment?',
            required: true,
            options: [
              { id: 'staging', label: 'Staging', recommended: true },
              { id: 'prod', label: 'Production' },
            ],
          },
          {
            id: 'port',
            kind: 'integer' as ChatInputQuestionKind.Integer,
            title: 'Port',
            message: 'Port number',
            required: true,
          },
        ],
      },
    })
    await vi.waitFor(() => {
      expect(f.remoteConnection.view.chat?.activeTurn?.responseParts).toContainEqual(
        expect.objectContaining({ kind: 'inputRequest', request: expect.objectContaining({ id: 'req-env-1' }) }),
      )
    })

    // Missing required question 'port' is rejected locally/gateway-side.
    await expect(f.remoteConnection.completeInput({
      requestId: 'req-env-1',
      response: 'accept',
      answers: {
        env: { state: 'submitted', value: { kind: 'selected', value: 'staging' } } as never,
      },
    }, async () => {})).rejects.toThrow(/Port/)

    await f.remoteConnection.completeInput({
      requestId: 'req-env-1',
      response: 'accept',
      answers: {
        env: { state: 'submitted', value: { kind: 'selected', value: 'staging' } } as never,
        port: { state: 'submitted', value: { kind: 'number', value: 8080 } } as never,
      },
    }, async () => {})

    await vi.waitFor(() => {
      expect(f.remoteConnection.view.chat?.activeTurn?.responseParts).toContainEqual(
        expect.objectContaining({ kind: 'inputRequest', response: 'accept' }),
      )
    })
  })

  it('projects only chatMutable session config, toggles per-chat Autopilot, and blocks disallowed or read-only edits', async () => {
    const f = await setupGatewayFixture('1.1.0')
    await f.remoteConnection.open()

    // Internal/session-only keys (isolation, shellInitScripts) must never be exposed across the gateway.
    const sessionCfg = f.remoteConnection.view.sessionConfig!
    expect(Object.keys(sessionCfg.schema.properties).sort()).toEqual(['autoApprove', 'availableApprovalModes', 'mode'])
    expect(sessionCfg.values).not.toHaveProperty('shellInitScripts')
    expect(sessionCfg.values).not.toHaveProperty('isolation')

    // Toggle per-chat Autopilot mode!
    await f.remoteConnection.setChatConfig({ mode: 'autopilot' }, async () => {})
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.config?.values.mode).toBe('autopilot'))

    // 'autoApprove' is withheld by availableApprovalModes: ['default', 'assisted'] -> must reject!
    await expect(f.remoteConnection.setChatConfig({ autoApprove: 'autoApprove' }, async () => {})).rejects.toThrow(/does not allow/)
    await f.remoteConnection.setChatConfig({ autoApprove: 'assisted' }, async () => {})
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.config?.values.autoApprove).toBe('assisted'))

    // Revoking send permission rejects config changes while keeping read-only connection intact if only send was denied.
    f.setCanSend(false)
    await expect(f.remoteConnection.setChatConfig({ mode: 'interactive' }, async () => {})).rejects.toThrow()
  })

  it('allows older AHP 1.0.0 clients to connect to a 1.1.0 gateway while filtering 1.1.0-only actions', async () => {
    const f = await setupGatewayFixture('1.1.0')
    const abort = new AbortController()
    const legacyClient = new AhpClient(await connectAgentHostWebSocket(
      f.gatewayUrl,
      { headers: { Host: `127.0.0.1:${f.port}`, Authorization: `Bearer ${f.token}` } },
      abort.signal,
    ))
    cleanups.push(async () => { abort.abort(); await legacyClient.shutdown() })
    legacyClient.connect()
    const init = await legacyClient.initialize({
      clientId: randomUUID(),
      protocolVersions: ['1.0.0', '0.9.0'],
      initialSubscriptions: [f.target.chatId],
    })
    expect(init.protocolVersion).toBe('1.0.0')

    const seenActions: string[] = []
    const { subscription } = await legacyClient.subscribe(f.target.chatId)
    void (async () => {
      for await (const ev of subscription) {
        if (ev.type === 'action') seenActions.push(ev.params.action.type)
      }
    })()

    // Emit a 1.1.0-only action followed by a 1.0.0 action: only the 1.0.0 action reaches the 1.0.0 client!
    f.host.action({ type: 'chat/configChanged', config: { mode: 'autopilot' } })
    f.host.action({
      type: 'chat/turnStarted',
      turnId: randomUUID(),
      startedAt: '2026-12-02T11:20:00.000Z',
      message: { text: 'Visible to 1.0 client', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(seenActions).toContain('chat/turnStarted'))
    expect(seenActions).not.toContain('chat/configChanged')
  })

  it('supports delivery: "steer" in SessionCollaborationService when the target turn is active', async () => {
    const f = await setupGatewayFixture('1.1.0')
    await f.remoteConnection.open()
    const activeTurnId = randomUUID()
    f.host.action({
      type: 'chat/turnStarted',
      turnId: activeTurnId,
      startedAt: '2026-12-02T11:25:00.000Z',
      message: { text: 'Long running analysis', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.activeTurn?.id).toBe(activeTurnId))

    const workspaceRoot = await tempDir('collab-steer-ws')
    const service = new SessionCollaborationService({
      directory: join(f.root, 'collab-data'),
      identity: async () => f.caller,
      devices: { list: async () => [] },
      agentHosts: {
        hasConsent: async () => true,
        local: { list: async () => ({ sessions: [], warnings: [] }) },
        authorize: async () => {},
        connection: async () => f.remoteConnection,
      },
      readWorkspace: async () => ({ tasks: [{ id: 'T-0072', title: 'Steering task' }] }),
      readLinks: async () => ({
        document: { schemaVersion: '2.1', bindings: { 'T-0072': [{ ...f.target, provider: 'agent-host' }] } },
        revision: 'rev-1',
      }),
    })
    cleanups.push(() => service.close())

    const targetRef = formatCollaborationTargetRef('T-0072', f.target)
    const messageId = randomUUID()
    const receipt = await service.forWorkspace(workspaceRoot).sendMessage({
      targetRef,
      messageId,
      text: 'Skip benchmarks and focus on unit tests.',
      delivery: 'steer',
    })
    expect(receipt).toMatchObject({
      messageId,
      state: 'delivered',
      turnId: activeTurnId,
      turnStatus: 'in-progress',
    })
    await vi.waitFor(() => {
      expect(f.remoteConnection.view.chat?.queuedMessages).toMatchObject([
        {
          id: messageId,
          kind: 'steering',
          message: {
            text: 'Skip benchmarks and focus on unit tests.',
            _meta: { taskcontinuumCollaboration: { messageId, taskId: 'T-0072' } },
          },
        },
      ])
    })
  })
})
