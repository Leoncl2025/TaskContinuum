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
  ChatState,
  ChatToolCallCompleteAction,
  ConfirmationOptionKind,
  PendingMessageKind,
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

async function setupGatewayFixture(protocolVersion = '1.1.0', nativeTools?: TaskContinuumAgentHostTools, ownerConfirmationTimeoutMs?: number) {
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
  const callerB = { clientId: randomUUID(), machineName: 'Caller-Laptop', username: 'bob' }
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
    undefined,
    ownerConfirmationTimeoutMs,
  )
  cleanups.push(() => ownerConnection.close())

  let canSend = true
  const token = 't'.repeat(43)
  const tokenB = 'b'.repeat(43)
  const server = createServer()
  const gateway = attachAgentHostGateway(server, {
    port: () => (server.address() as { port: number } | null)?.port,
    nativeTools,
    authorize: async (suppliedToken, requestedTarget, requiresSend) => {
      if ((suppliedToken !== token && suppliedToken !== tokenB) || requestedTarget.chatId !== target.chatId) {
        throw new Error('Unauthorized.')
      }
      if (requiresSend && !canSend) throw new Error('Send permission denied.')
      return { canSend, actor: suppliedToken === tokenB ? callerB : caller, taskIds: ['T-0072'] }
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
    callerB,
    target,
    ownerConnection,
    remoteConnection,
    gatewayUrl,
    port,
    token,
    tokenB,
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

    // Native Host explicit rejection must surface as an error and leave zero ghost items in state!
    const rejectedQueueId = randomUUID()
    f.host.rejectNextChatDispatch('Queue rejected by native policy')
    await expect(
      f.remoteConnection.setPendingMessage(rejectedQueueId, 'queued', 'Must not become ghost item', undefined, async () => {}, f.caller),
    ).rejects.toThrow(/rejected/)
    expect(f.remoteConnection.view.chat?.queuedMessages?.some((m) => m.id === rejectedQueueId)).toBe(false)
    expect(f.ownerConnection.view.chat?.queuedMessages?.some((m) => m.id === rejectedQueueId)).toBe(false)

    // Queue a follow-up WITH an explicit model & image attachment, then edit its text and toggle kind:
    // attachments, explicit model, and actor metadata MUST be preserved!
    const queueId = randomUUID()
    const onePixelPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const imageId = randomUUID()
    await f.remoteConnection.setPendingMessage(
      queueId,
      'queued',
      'Run targeted tests afterwards',
      [{ id: imageId, name: 'screenshot.png', mimeType: 'image/png', data: onePixelPng }],
      async () => {},
      f.caller,
      { id: 'gpt-6', config: { thinkingLevel: 'max', contextSize: 872000 } },
    )
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.queuedMessages).toHaveLength(2))

    await f.remoteConnection.updatePendingMessage(
      queueId,
      { expectedKind: 'queued', text: 'Run targeted tests and lint afterwards' },
      async () => {},
    )
    await vi.waitFor(() => {
      const updated = f.remoteConnection.view.chat?.queuedMessages?.find((m) => m.id === queueId)
      expect(updated?.message.text).toBe('Run targeted tests and lint afterwards')
      expect(updated?.message.model).toEqual({ id: 'gpt-6', config: { thinkingLevel: 'max', contextSize: 872000 } })
      expect(updated?.message.attachments).toHaveLength(1)
      expect(updated?.message._meta).toMatchObject({ taskcontinuumActor: f.caller })
    })

    // Toggle kind queued -> steering -> queued without losing attachments or model!
    await f.remoteConnection.removePendingMessage(steerId, 'steering', async () => {})
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.steeringMessage).toBeUndefined())

    await f.remoteConnection.updatePendingMessage(
      queueId,
      { expectedKind: 'queued', nextKind: 'steering', expectedTurnId: activeTurnId },
      async () => {},
    )
    await vi.waitFor(() => {
      const steered = f.remoteConnection.view.chat?.queuedMessages?.find((m) => m.id === queueId)
      expect(steered?.kind).toBe('steering')
      expect(steered?.message.attachments).toHaveLength(1)
      expect(steered?.message.model?.id).toBe('gpt-6')
    })

    await f.remoteConnection.updatePendingMessage(
      queueId,
      { expectedKind: 'steering', nextKind: 'queued' },
      async () => {},
    )
    await vi.waitFor(() => {
      expect(f.remoteConnection.view.chat?.queuedMessages).toMatchObject([{ id: queueId, kind: 'queued' }])
    })

    // Late edit race: while updatePendingMessage awaits authorize(), the item promotes to an active turn!
    // Must reject with staleState and NEVER re-insert queueId into queuedMessages!
    const editGate = Promise.withResolvers<void>()
    const editEntered = Promise.withResolvers<void>()
    const lateEdit = f.remoteConnection.updatePendingMessage(
      queueId,
      { expectedKind: 'queued', text: 'Stale late edit after promotion' },
      async () => { editEntered.resolve(); await editGate.promise },
    )
    await editEntered.promise
    const promotedTurnId = randomUUID()
    f.host.action({ type: 'chat/turnComplete', turnId: activeTurnId, duration: 20 })
    f.host.action({
      type: 'chat/turnStarted',
      turnId: promotedTurnId,
      queuedMessageId: queueId,
      startedAt: '2026-12-02T11:01:00.000Z',
      message: { text: 'Run targeted tests and lint afterwards', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.activeTurn?.id).toBe(promotedTurnId))
    editGate.resolve()
    await expect(lateEdit).rejects.toThrow(/changed/)
    expect(f.remoteConnection.view.chat?.queuedMessages ?? []).toEqual([])
    expect(f.ownerConnection.view.chat?.queuedMessages ?? []).toEqual([])

    // Finish promotedTurnId, then verify steering when idle rejects cleanly WITHOUT closing the gateway WebSocket!
    f.host.action({ type: 'chat/turnComplete', turnId: promotedTurnId, duration: 20 })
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

    // Interleaved cancel + promotion: Host already dequeued queuedId into a new turn before the late removePendingMessage arrived!
    // Tool relay for the promoted turn MUST still remain attached!
    const consumedTurnId = randomUUID()
    const cancelRace = callerSideConnection.removePendingMessage(queuedId, 'queued', async () => {
      if (f.host.snapshot(f.host.chatId).state && (f.host.snapshot(f.host.chatId).state as { activeTurn?: { id: string } }).activeTurn?.id === 'busy-initial') {
        f.host.action({ type: 'chat/turnComplete', turnId: 'busy-initial', duration: 10 })
        f.host.action({
          type: 'chat/turnStarted',
          turnId: consumedTurnId,
          queuedMessageId: queuedId,
          startedAt: '2026-12-02T11:05:01.000Z',
          message: { text: 'List sessions when my turn starts', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: f.caller } },
        })
      }
    })
    await cancelRace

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

  it('allows older AHP 1.0.0 clients to connect and reconnect to a 1.1.0 gateway while filtering 1.1.0-only actions, and disables interactive actions against legacy gateways', async () => {
    const f = await setupGatewayFixture('1.1.0')
    const abort = new AbortController()
    const clientId = randomUUID()
    const legacyClient = new AhpClient(await connectAgentHostWebSocket(
      f.gatewayUrl,
      { headers: { Host: `127.0.0.1:${f.port}`, Authorization: `Bearer ${f.token}` } },
      abort.signal,
    ))
    cleanups.push(async () => { abort.abort(); await legacyClient.shutdown() })
    legacyClient.connect()
    const init = await legacyClient.initialize({
      clientId,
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
    const turn1 = randomUUID()
    f.host.action({
      type: 'chat/turnStarted',
      turnId: turn1,
      startedAt: '2026-12-02T11:20:00.000Z',
      message: { text: 'Visible to 1.0 client', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(seenActions).toContain('chat/turnStarted'))
    expect(seenActions).not.toContain('chat/configChanged')
    f.host.action({ type: 'chat/turnComplete', turnId: turn1, duration: 5 })

    // Reconnect the same 1.0.0 client on a brand-new WebSocket via `reconnect`: must STILL suppress 1.1.0-only actions!
    await legacyClient.shutdown()
    const reconnectedClient = new AhpClient(await connectAgentHostWebSocket(
      f.gatewayUrl,
      { headers: { Host: `127.0.0.1:${f.port}`, Authorization: `Bearer ${f.token}` } },
      abort.signal,
    ))
    cleanups.push(() => reconnectedClient.shutdown())
    reconnectedClient.connect()
    const reconnectedActions: string[] = []
    void (async () => {
      for await (const ev of reconnectedClient.events()) {
        if (ev.event.type === 'action') reconnectedActions.push(ev.event.params.action.type)
      }
    })()
    await reconnectedClient.reconnect({
      clientId,
      lastSeenServerSeq: init.serverSeq,
      subscriptions: [f.target.chatId],
    })
    f.host.action({ type: 'chat/configChanged', config: { mode: 'interactive' } })
    f.host.action({
      type: 'chat/turnStarted',
      turnId: randomUUID(),
      startedAt: '2026-12-02T11:21:00.000Z',
      message: { text: 'After reconnect', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(reconnectedActions).toContain('chat/turnStarted'))
    expect(reconnectedActions).not.toContain('chat/configChanged')

    // Reverse mixed-version check: new client against a legacy fe19922 gateway (taskcontinuumCanSend without taskcontinuumInteractiveActions)
    // must report supportsInteractiveActions=false, canSteer=false, canQueue=false, and reject locally without 1008 disconnect!
    const legacyGatewayHost = await startAgentHostFixture({ taskcontinuumCanSend: true }, '1.0.0')
    cleanups.push(() => legacyGatewayHost.close())
    const legacyGatewayConn = new AgentHostConnection(
      { sessionId: legacyGatewayHost.sessionId, chatId: legacyGatewayHost.chatId, owner: f.target.owner },
      join(f.root, 'legacy-gw-cache'),
      (sig) => connectLocalAgentHost(legacyGatewayHost.endpoint, sig),
      false,
    )
    cleanups.push(() => legacyGatewayConn.close())
    await legacyGatewayConn.open()
    legacyGatewayHost.action({
      type: 'chat/turnStarted',
      turnId: randomUUID(),
      startedAt: '2026-12-02T11:22:00.000Z',
      message: { text: 'Running on old gateway', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(legacyGatewayConn.view.chat?.activeTurn).toBeDefined())
    expect(legacyGatewayConn.view.supportsInteractiveActions).toBe(false)
    expect(legacyGatewayConn.view.canSteer).toBe(false)
    expect(legacyGatewayConn.view.canQueue).toBe(false)
    await expect(
      legacyGatewayConn.setPendingMessage(randomUUID(), 'queued', 'Should fail locally', undefined, async () => {}),
    ).rejects.toThrow(/Update Task Continuum/)
    expect(legacyGatewayHost.dispatches).toHaveLength(0)
    expect(legacyGatewayConn.view.state).toBe('connected')
  })

  it('supports delivery: "steer" in SessionCollaborationService and rejects steering if a different turn started in between', async () => {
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

    let authorizeHook: (() => Promise<void>) | undefined
    const workspaceRoot = await tempDir('collab-steer-ws')
    const service = new SessionCollaborationService({
      directory: join(f.root, 'collab-data'),
      identity: async () => f.caller,
      devices: { list: async () => [] },
      agentHosts: {
        hasConsent: async () => true,
        local: { list: async () => ({ sessions: [], warnings: [] }) },
        authorize: async () => { await authorizeHook?.() },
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

    // Turn A -> Turn B race during authorize: steering aimed at Turn A MUST fail rather than steering Turn B and recording Turn A!
    let swapped = false
    const secondTurnId = randomUUID()
    authorizeHook = async () => {
      if (!swapped && f.remoteConnection.view.chat?.activeTurn?.id === activeTurnId) {
        swapped = true
        // Let initial resolveTargetLink succeed, then swap active turn before dispatch re-check!
      }
    }
    swapped = false
    let authCalls = 0
    authorizeHook = async () => {
      authCalls++
      if (authCalls === 3) {
        f.host.action({ type: 'chat/turnComplete', turnId: activeTurnId, duration: 15 })
        f.host.action({
          type: 'chat/turnStarted',
          turnId: secondTurnId,
          startedAt: '2026-12-02T11:26:00.000Z',
          message: { text: 'Completely unrelated Turn B', origin: { kind: MessageKind.User } },
        })
        await vi.waitFor(() => expect(f.remoteConnection.view.chat?.activeTurn?.id).toBe(secondTurnId))
      }
    }
    const staleSteerId = randomUUID()
    const staleReceipt = await service.forWorkspace(workspaceRoot).sendMessage({
      targetRef,
      messageId: staleSteerId,
      text: 'Do not steer Turn B!',
      delivery: 'steer',
    })
    expect(staleReceipt.state).toBe('failed')
    expect(f.remoteConnection.view.chat?.queuedMessages?.some((m) => m.id === staleSteerId)).toBe(false)

    // In-flight Native wire switch (after pre-dispatch checks pass): ledger MUST record `uncertain`, NEVER `failed` or `delivered` for Turn B!
    authorizeHook = undefined
    const thirdTurnId = randomUUID()
    const inFlightSteerId = randomUUID()
    f.host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageSet' && dispatched.id === inFlightSteerId) {
        f.host.action({ type: 'chat/turnComplete', turnId: secondTurnId, duration: 10 })
        f.host.action({
          type: 'chat/turnStarted',
          turnId: thirdTurnId,
          startedAt: '2026-12-02T11:27:00.000Z',
          message: { text: 'Turn C started on Native wire', origin: { kind: MessageKind.User } },
        })
      }
    })
    const inFlightReceipt = await service.forWorkspace(workspaceRoot).sendMessage({
      targetRef,
      messageId: inFlightSteerId,
      text: 'In-flight steering across Native turn switch',
      delivery: 'steer',
    })
    expect(inFlightReceipt).toMatchObject({
      messageId: inFlightSteerId,
      state: 'uncertain',
      turnStatus: 'unknown',
    })
  })

  it('closes native-boundary races for pending edits on idle Host, unconfirmed in-flight steering, queued auth revocation, and paged reconnect dedup', async () => {
    const f = await setupGatewayFixture('1.1.0')
    await f.remoteConnection.open()

    const turnA = randomUUID()
    f.host.action({
      type: 'chat/turnStarted',
      turnId: turnA,
      startedAt: '2026-12-02T11:30:00.000Z',
      message: { text: 'Initial running turn A', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.activeTurn?.id).toBe(turnA))

    const queuedId = randomUUID()
    await f.remoteConnection.setPendingMessage(queuedId, 'queued', 'Original queued text', undefined, async () => {}, f.caller)
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.queuedMessages).toMatchObject([{ id: queuedId }]))

    // 1. Late edit race against an IDLE Native Host that immediately admits queued turns:
    // Phase 1 sends `chat/pendingMessageRemoved` FIRST. Even if `queuedId` was already promoted into `promotedTurnId`
    // AND `promotedTurnId` ALSO finished (leaving Native Host completely idle!), Phase 1 is a pure no-op on Native Host
    // and Phase 2 (`chat/pendingMessageSet`) is NEVER dispatched — zero second turn started!
    const promotedTurnId = randomUUID()
    let secondTurnAdmitted = false
    f.host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageRemoved' && dispatched.id === queuedId) {
        f.host.action({ type: 'chat/turnComplete', turnId: turnA, duration: 20 })
        f.host.action({
          type: 'chat/turnStarted',
          turnId: promotedTurnId,
          queuedMessageId: queuedId,
          startedAt: '2026-12-02T11:30:01.000Z',
          message: { text: 'Original queued text', origin: { kind: MessageKind.User } },
        })
        f.host.action({ type: 'chat/turnComplete', turnId: promotedTurnId, duration: 15 })
        // If Phase 2 (`chat/pendingMessageSet`) were ever sent to the now-idle Host, simulate upstream immediate admission:
        f.host.beforeNextChatDispatch((second) => {
          if (second.type === 'chat/pendingMessageSet' && second.id === queuedId) {
            secondTurnAdmitted = true
          }
        })
      }
    })

    await expect(
      f.remoteConnection.updatePendingMessage(queuedId, { expectedKind: 'queued', text: 'Late edit after promotion' }, async () => {}),
    ).rejects.toMatchObject({ reason: 'staleState' })
    f.host.beforeNextChatDispatch(() => {})

    expect(secondTurnAdmitted).toBe(false)
    const hostStateAfterEditRace = f.host.snapshot(f.target.chatId).state as ChatState
    expect(hostStateAfterEditRace.queuedMessages ?? []).toEqual([])
    expect(hostStateAfterEditRace.turns.map((t) => t.id)).toEqual([turnA, promotedTurnId])
    expect(f.ownerConnection.view.chat?.queuedMessages ?? []).toEqual([])
    expect(f.remoteConnection.view.chat?.queuedMessages ?? []).toEqual([])

    // 2. Steering in-flight turn switch + rejected compensation:
    // Start `turnB`, then switch to `turnC` right before Native Host processes `chat/pendingMessageSet(kind: 'steering')`,
    // AND reject the best-effort withdrawal (`chat/pendingMessageRemoved`):
    // Caller MUST receive `unconfirmed` (NEVER `staleState`), and Remote MUST stay synchronized with Native/Owner!
    const turnB = randomUUID()
    f.host.action({
      type: 'chat/turnStarted',
      turnId: turnB,
      startedAt: '2026-12-02T11:30:02.000Z',
      message: { text: 'Running turn B', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.activeTurn?.id).toBe(turnB))

    const turnC = randomUUID()
    const lateSteerId = randomUUID()
    f.host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageSet' && dispatched.id === lateSteerId) {
        f.host.action({ type: 'chat/turnComplete', turnId: turnB, duration: 15 })
        f.host.action({
          type: 'chat/turnStarted',
          turnId: turnC,
          startedAt: '2026-12-02T11:30:03.000Z',
          message: { text: 'Unrelated turn C', origin: { kind: MessageKind.User } },
        })
        // Reject the subsequent best-effort withdrawal to prove Owner & Remote never desync!
        f.host.beforeNextChatDispatch((followup) => {
          if (followup.type === 'chat/pendingMessageRemoved' && followup.id === lateSteerId) {
            f.host.rejectNextChatDispatch('Withdrawal denied by native policy')
          }
        })
      }
    })

    await expect(
      f.remoteConnection.setPendingMessage(
        lateSteerId,
        'steering',
        'Aimed at turn B',
        undefined,
        async () => {},
        f.caller,
        undefined,
        undefined,
        undefined,
        turnB,
      ),
    ).rejects.toMatchObject({ reason: 'unconfirmed' })

    // Because withdrawal was rejected by Native Host, Native, Owner, and Remote MUST all stay 100% in sync!
    const hostStateAfterRejectedWithdrawal = f.host.snapshot(f.target.chatId).state as ChatState
    expect(hostStateAfterRejectedWithdrawal.queuedMessages?.some((m) => m.id === lateSteerId)).toBe(true)
    expect(f.ownerConnection.view.chat?.queuedMessages?.some((m) => m.id === lateSteerId)).toBe(true)
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.queuedMessages?.some((m) => m.id === lateSteerId)).toBe(true))
    // Clean up lateSteerId cleanly now that no rejection is armed.
    await f.remoteConnection.removePendingMessage(lateSteerId, 'steering', async () => {})
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.queuedMessages ?? []).toEqual([]))

    // 3. Re-authorization AFTER acquiring serial `runPendingMutation` slot:
    // Hold `ownerConnection.runPendingMutation` with `p1` while `p2` from `remoteConnection` passes initial auth and parks on the queue;
    // revoke `canSend` before `p1` releases the slot, proving `p2` re-authorizes inside `runPendingMutation` and NEVER dispatches `m2Id`!
    const m1Id = randomUUID()
    const m2Id = randomUUID()
    let releaseM1Echo!: () => void
    const holdM1 = new Promise<void>((resolve) => { releaseM1Echo = resolve })
    let p1AuthCalls = 0
    let p2Parked = false
    const p1 = f.ownerConnection.setPendingMessage(m1Id, 'queued', 'Owner item holding queue', undefined, async () => {
      if (++p1AuthCalls === 2) await holdM1
    })
    const p2 = f.remoteConnection.setPendingMessage(m2Id, 'queued', 'Remote item revoked while queued', undefined, async () => {
      p2Parked = true
    }, f.caller)
    await vi.waitFor(() => expect(p2Parked).toBe(true))
    // Give Gateway RPC time to pass initial auth and park on `ownerConnection.runPendingMutation`, then revoke send access!
    await new Promise((resolve) => setTimeout(resolve, 30))
    f.setCanSend(false)
    releaseM1Echo()
    const [r1, r2] = await Promise.allSettled([p1, p2])
    expect(r1.status).toBe('fulfilled')
    expect(r2.status).toBe('rejected')
    expect((f.host.snapshot(f.target.chatId).state as ChatState).queuedMessages?.map((m) => m.id)).toEqual([m1Id])
    f.setCanSend(true)
    await f.remoteConnection.open()
    await vi.waitFor(() => expect(f.remoteConnection.view.state).toBe('connected'))
    await f.ownerConnection.removePendingMessage(m1Id, 'queued', async () => {})
    await vi.waitFor(() => expect(f.ownerConnection.view.chat?.queuedMessages ?? []).toEqual([]))

    // 4. Paged recent-window reconnect preserves `pending ID -> turn ID` dedup for non-truncated older turns:
    f.host.action({ type: 'chat/turnComplete', turnId: turnC, duration: 10 })
    for (let i = 0; i < 3; i++) {
      const extraTurnId = randomUUID()
      f.host.action({
        type: 'chat/turnStarted',
        turnId: extraTurnId,
        startedAt: `2026-12-02T11:31:0${i}.000Z`,
        message: { text: `Recent turn ${i}`, origin: { kind: MessageKind.User } },
      })
      f.host.action({ type: 'chat/turnComplete', turnId: extraTurnId, duration: 5 })
    }
    await vi.waitFor(() => expect(f.ownerConnection.view.chat?.turns.length).toBeGreaterThanOrEqual(6))
    // Configure Native Host to serve only the most recent 2 turns on reconnect (`promotedTurnId` moves behind `turnsNextCursor`).
    f.host.historyWindow(2, 2)
    const activeTurnAfterReconnect = randomUUID()
    f.host.drop()
    await vi.waitFor(() => expect(f.ownerConnection.view.state).not.toBe('connected'))
    await f.ownerConnection.open()
    await f.remoteConnection.open()
    await vi.waitFor(() => {
      expect(f.ownerConnection.view.state).toBe('connected')
      expect(f.remoteConnection.view.state).toBe('connected')
      expect(f.ownerConnection.view.chat?.turnsNextCursor).toBeDefined()
    })
    expect(f.ownerConnection.view.chat?.turns.some((t) => t.id === promotedTurnId)).toBe(false)

    f.host.action({
      type: 'chat/turnStarted',
      turnId: activeTurnAfterReconnect,
      startedAt: '2026-12-02T11:32:00.000Z',
      message: { text: 'Active after paged reconnect', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(f.remoteConnection.view.chat?.activeTurn?.id).toBe(activeTurnAfterReconnect))

    const dispatchesBeforePagedRetry = f.host.dispatches.length
    await expect(
      f.remoteConnection.setPendingMessage(queuedId, 'queued', 'Retry after paged reconnect', undefined, async () => {}, f.caller),
    ).rejects.toMatchObject({ reason: 'staleState' })
    await expect(
      f.ownerConnection.setPendingMessage(queuedId, 'queued', 'Owner retry after paged reconnect', undefined, async () => {}),
    ).rejects.toMatchObject({ reason: 'staleState' })
    expect(f.host.dispatches).toHaveLength(dispatchesBeforePagedRetry)
  })

  it('retains caller tool relay when Native Host emits standalone server-side pendingMessageRemoved before turnStarted', async () => {
    const relaySpy = vi.fn(async () => ({ result: { serverDequeueOk: true } }))
    const ownerTools = new TaskContinuumAgentHostTools(() => {
      throw new Error('Owner workspace must never execute caller tools.')
    })
    const f = await setupGatewayFixture('1.1.0', ownerTools)
    const callerSideConnection = new AgentHostConnection(
      f.target,
      join(f.root, 'caller-dequeue-cache'),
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
      turnId: 'turn-before-dequeue',
      startedAt: '2026-12-02T11:35:00.000Z',
      message: { text: 'Initial busy turn', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(callerSideConnection.view.chat?.activeTurn?.id).toBe('turn-before-dequeue'))

    const queuedId = randomUUID()
    await callerSideConnection.setPendingMessage(queuedId, 'queued', 'Run tool after standalone server dequeue', undefined, async () => {}, f.caller)
    await vi.waitFor(() => expect(callerSideConnection.view.chat?.queuedMessages).toMatchObject([{ id: queuedId }]))

    // Native Host finishes the active turn, emits a standalone server-originated `chat/pendingMessageRemoved` (`origin === undefined`),
    // and THEN emits `chat/turnStarted` referencing `queuedMessageId: queuedId`!
    const promotedTurnId = randomUUID()
    f.host.action({ type: 'chat/turnComplete', turnId: 'turn-before-dequeue', duration: 10 })
    f.host.action({
      type: 'chat/pendingMessageRemoved',
      kind: 'queued' as PendingMessageKind.Queued,
      id: queuedId,
    })
    await vi.waitFor(() => expect(callerSideConnection.view.chat?.queuedMessages ?? []).toEqual([]))
    f.host.action({
      type: 'chat/turnStarted',
      turnId: promotedTurnId,
      queuedMessageId: queuedId,
      startedAt: '2026-12-02T11:35:01.000Z',
      message: { text: 'Run tool after standalone server dequeue', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: f.caller } },
    })
    await vi.waitFor(() => expect(callerSideConnection.view.chat?.activeTurn?.id).toBe(promotedTurnId))

    const toolCallId = randomUUID()
    f.host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        kind: 'toolClientExecution' as SessionInputRequestKind.ToolClientExecution,
        id: toolCallId,
        turnId: promotedTurnId,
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
      expect(done?.result).toMatchObject({ success: true, structuredContent: { result: { serverDequeueOk: true } } })
    })
    expect(relaySpy).toHaveBeenCalledOnce()
  })

  it('preserves caller tool relay and queue order across 2-phase edits, re-authorizes Phase 2, reports unconfirmed on mid-flight disconnect, and gates v2 capability', async () => {
    const relaySpy = vi.fn(async () => ({ result: { editedRelayOk: true } }))
    const ownerTools = new TaskContinuumAgentHostTools(() => {
      throw new Error('Owner workspace must never execute caller tools.')
    })
    const f = await setupGatewayFixture('1.1.0', ownerTools)
    const callerSideConnection = new AgentHostConnection(
      f.target,
      join(f.root, 'caller-2phase-cache'),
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

    const turn1 = randomUUID()
    f.host.action({
      type: 'chat/turnStarted',
      turnId: turn1,
      startedAt: '2026-12-02T11:40:00.000Z',
      message: { text: 'Running turn 1', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(callerSideConnection.view.chat?.activeTurn?.id).toBe(turn1))

    // Queue [A, B] from callerSideConnection, then edit head item A's text:
    // 1. Queue order MUST remain [A', B] (NOT [B, A']).
    // 2. Caller tool relay on A' MUST still succeed when A' promotes to a turn!
    const idA = randomUUID()
    const idB = randomUUID()
    await callerSideConnection.setPendingMessage(idA, 'queued', 'Original A', undefined, async () => {}, f.caller)
    await callerSideConnection.setPendingMessage(idB, 'queued', 'Original B', undefined, async () => {}, f.caller)
    await vi.waitFor(() => expect(callerSideConnection.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([idA, idB]))

    await callerSideConnection.updatePendingMessage(idA, { expectedKind: 'queued', text: 'Edited A' }, async () => {})
    await vi.waitFor(() => {
      expect(callerSideConnection.view.chat?.queuedMessages?.map((m) => ({ id: m.id, text: m.message.text }))).toEqual([
        { id: idA, text: 'Edited A' },
        { id: idB, text: 'Original B' },
      ])
    })

    // Also test toggling head item A to `steering` when `turn1` switches to `turn2` during Phase 1:
    // Queue order MUST be restored to [A, B] AND caller MUST receive `unconfirmed` (not `staleState`)!
    const turn2 = randomUUID()
    f.host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageRemoved' && dispatched.id === idA) {
        f.host.action({ type: 'chat/turnComplete', turnId: turn1, duration: 10 })
        f.host.action({
          type: 'chat/turnStarted',
          turnId: turn2,
          startedAt: '2026-12-02T11:40:01.000Z',
          message: { text: 'Turn 2 started mid-toggle', origin: { kind: MessageKind.User } },
        })
      }
    })
    await expect(
      callerSideConnection.updatePendingMessage(idA, { expectedKind: 'queued', nextKind: 'steering', expectedTurnId: turn1 }, async () => {}),
    ).rejects.toMatchObject({ reason: 'unconfirmed' })
    await vi.waitFor(() => expect(callerSideConnection.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([idA, idB]))

    // Promote edited A into `turnFromEditedA` and verify caller tool relay executes once!
    const turnFromEditedA = randomUUID()
    f.host.action({ type: 'chat/turnComplete', turnId: turn2, duration: 10 })
    f.host.action({
      type: 'chat/turnStarted',
      turnId: turnFromEditedA,
      queuedMessageId: idA,
      startedAt: '2026-12-02T11:40:02.000Z',
      message: { text: 'Edited A', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: f.caller } },
    })
    await vi.waitFor(() => expect(callerSideConnection.view.chat?.activeTurn?.id).toBe(turnFromEditedA))

    const toolCallId = randomUUID()
    f.host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        kind: 'toolClientExecution' as SessionInputRequestKind.ToolClientExecution,
        id: toolCallId,
        turnId: turnFromEditedA,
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
      expect(done?.result).toMatchObject({ success: true, structuredContent: { result: { editedRelayOk: true } } })
    })
    expect(relaySpy).toHaveBeenCalledOnce()

    // 3. Revoking authorization between Phase 1 (`remove`) and Phase 2 (`set`) on `ownerConnection`:
    // Phase 2 MUST NOT be dispatched and `updatePendingMessage` MUST reject with `unconfirmed`!
    await callerSideConnection.removePendingMessage(idB, 'queued', async () => {})
    const idOwnerAuth = randomUUID()
    await f.ownerConnection.setPendingMessage(idOwnerAuth, 'queued', 'Owner item for Phase 2 auth test', undefined, async () => {})
    let authAllowed = true
    let phase1Count = 0
    await expect(
      f.ownerConnection.updatePendingMessage(idOwnerAuth, { expectedKind: 'queued', text: 'Should not write Phase 2' }, async () => {
        phase1Count++
        if (phase1Count >= 3) authAllowed = false
        if (!authAllowed) throw new Error('Write access revoked after Phase 1.')
      }),
    ).rejects.toMatchObject({ reason: 'unconfirmed' })
    expect((f.host.snapshot(f.target.chatId).state as ChatState).queuedMessages ?? []).toEqual([])

    // 4. Native Host loses echo / disconnects after Phase 1 removal AND after accepting steering:
    // Both MUST surface `unconfirmed` (`uncertain` in SessionCollaborationService)!
    const idDisconnectEdit = randomUUID()
    await f.ownerConnection.setPendingMessage(idDisconnectEdit, 'queued', 'Will lose echo on edit', undefined, async () => {})
    f.host.loseNextSend()
    await expect(
      f.ownerConnection.updatePendingMessage(idDisconnectEdit, { expectedKind: 'queued', text: 'Lost echo' }, async () => {}),
    ).rejects.toMatchObject({ reason: 'unconfirmed' })
    await f.ownerConnection.open()
    await callerSideConnection.open()

    const workspaceRoot = await tempDir('collab-steer-disconnect-ws')
    const service = new SessionCollaborationService({
      directory: join(f.root, 'collab-disconnect-data'),
      identity: async () => f.caller,
      devices: { list: async () => [] },
      agentHosts: {
        hasConsent: async () => true,
        local: { list: async () => ({ sessions: [], warnings: [] }) },
        authorize: async () => {},
        connection: async () => callerSideConnection,
      },
      readWorkspace: async () => ({ tasks: [{ id: 'T-0072', title: 'Disconnect task' }] }),
      readLinks: async () => ({
        document: { schemaVersion: '2.1', bindings: { 'T-0072': [{ ...f.target, provider: 'agent-host' }] } },
        revision: 'rev-1',
      }),
    })
    cleanups.push(() => service.close())
    f.host.loseNextSend()
    const lostSteerId = randomUUID()
    const lostSteerReceipt = await service.forWorkspace(workspaceRoot).sendMessage({
      targetRef: formatCollaborationTargetRef('T-0072', f.target),
      messageId: lostSteerId,
      text: 'Steer when Native drops before echo',
      delivery: 'steer',
    })
    expect(lostSteerReceipt).toMatchObject({
      messageId: lostSteerId,
      state: 'uncertain',
      turnStatus: 'unknown',
    })

    // 5. Preview v1 capability `{ taskcontinuumInteractiveActions: 1 }` is treated as unsupported by v2 client,
    // and a v1 RPC without `version: 2` receives a JSON-RPC error instead of an unknown `unconfirmed` receipt enum!
    const v1PreviewHost = await startAgentHostFixture({ taskcontinuumCanSend: true, taskcontinuumInteractiveActions: 1 }, '1.1.0')
    cleanups.push(() => v1PreviewHost.close())
    const v1GatewayClient = new AgentHostConnection(
      { sessionId: v1PreviewHost.sessionId, chatId: v1PreviewHost.chatId, owner: f.target.owner },
      join(f.root, 'v1-preview-cache'),
      (sig) => connectLocalAgentHost(v1PreviewHost.endpoint, sig),
      false,
    )
    cleanups.push(() => v1GatewayClient.close())
    await v1GatewayClient.open()
    expect(v1GatewayClient.view.supportsInteractiveActions).toBe(false)
  })

  it('rejects cross-principal pending edits, detects successor promotion or concurrent reorders during 2-phase edits, and preserves live relays across 34 cancellations', async () => {
    const relayA = vi.fn(async () => ({ result: { fromCallerA: true } }))
    const relayB = vi.fn(async () => ({ result: { fromCallerB: true } }))
    const ownerTools = new TaskContinuumAgentHostTools(() => {
      throw new Error('Owner workspace must never execute remote caller tools.')
    })
    const f = await setupGatewayFixture('1.1.0', ownerTools)
    const connA = new AgentHostConnection(
      f.target,
      join(f.root, 'caller-a-cache'),
      (signal) => connectAgentHostWebSocket(
        f.gatewayUrl,
        { headers: { Host: `127.0.0.1:${f.port}`, Authorization: `Bearer ${f.token}` } },
        signal,
      ),
      false,
      relayA,
    )
    const connB = new AgentHostConnection(
      f.target,
      join(f.root, 'caller-b-cache'),
      (signal) => connectAgentHostWebSocket(
        f.gatewayUrl,
        { headers: { Host: `127.0.0.1:${f.port}`, Authorization: `Bearer ${f.tokenB}` } },
        signal,
      ),
      false,
      relayB,
    )
    cleanups.push(() => connA.close(), () => connB.close())
    await Promise.all([connA.open(), connB.open()])

    const registration = () => (f.host.dispatches as SessionActiveClientSetAction[]).find((a) => a.type === 'session/activeClientSet')
    await vi.waitFor(() => expect(registration()).toBeDefined())
    const clientId = registration()!.activeClient.clientId

    const turnInitial = randomUUID()
    f.host.action({
      type: 'chat/turnStarted',
      turnId: turnInitial,
      startedAt: '2026-12-02T11:50:00.000Z',
      message: { text: 'Initial busy turn', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(connA.view.chat?.activeTurn?.id).toBe(turnInitial))

    // 1. P1 Cross-principal edit rejection:
    // Caller A queues `msgA`; neither Caller B nor Owner may edit `msgA` while preserving Caller A's actor/relay!
    const msgA = randomUUID()
    await connA.setPendingMessage(msgA, 'queued', 'Original prompt from Caller A', undefined, async () => {}, f.caller)
    await vi.waitFor(() => expect(connB.view.chat?.queuedMessages).toMatchObject([{ id: msgA }]))

    await expect(
      connB.updatePendingMessage(msgA, { expectedKind: 'queued', text: 'Tampered by Caller B' }, async () => {}),
    ).rejects.toMatchObject({ reason: 'authorization' })
    await expect(
      f.ownerConnection.updatePendingMessage(msgA, { expectedKind: 'queued', text: 'Tampered by Owner' }, async () => {}, undefined, f.owner),
    ).rejects.toMatchObject({ reason: 'authorization' })
    expect(connA.view.chat?.queuedMessages?.[0]?.message.text).toBe('Original prompt from Caller A')

    // 2A. Concurrent Native reorder of `[B, C] -> [C, B]` while editing `msgA` in `[msgA, msgB, msgC]`:
    // Phase 3 MUST preserve Native's latest `[msgC, msgB]` ordering -> `[msgA', msgC, msgB]`!
    const msgB = randomUUID()
    const msgC = randomUUID()
    await connA.setPendingMessage(msgB, 'queued', 'Item B', undefined, async () => {}, f.caller)
    await connA.setPendingMessage(msgC, 'queued', 'Item C', undefined, async () => {}, f.caller)
    await vi.waitFor(() => expect(connA.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([msgA, msgB, msgC]))

    f.host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageRemoved' && dispatched.id === msgA) {
        // Right after Phase 1 removes msgA, Native Host concurrently reorders [msgB, msgC] -> [msgC, msgB]!
        queueMicrotask(() => {
          f.host.action({ type: 'chat/queuedMessagesReordered', order: [msgC, msgB] })
        })
      }
    })
    await connA.updatePendingMessage(msgA, { expectedKind: 'queued', text: 'Updated A' }, async () => {})
    await vi.waitFor(() => {
      expect(connA.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([msgA, msgC, msgB])
    })

    // 2B. Successor promotion while head `msgA` is temporarily dequeued in Phase 1:
    // If Native finishes `turnInitial` and starts `msgC` while `msgA` is dequeued, `updatePendingMessage` MUST report `unconfirmed` (never `accepted`)!
    const turnFromC = randomUUID()
    f.host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageRemoved' && dispatched.id === msgA) {
        queueMicrotask(() => {
          f.host.action({ type: 'chat/turnComplete', turnId: turnInitial, duration: 10 })
          f.host.action({
            type: 'chat/turnStarted',
            turnId: turnFromC,
            queuedMessageId: msgC,
            startedAt: '2026-12-02T11:50:01.000Z',
            message: { text: 'Item C', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: f.caller } },
          })
        })
      }
    })
    await expect(
      connA.updatePendingMessage(msgA, { expectedKind: 'queued', text: 'Updated A after C jumped ahead' }, async () => {}),
    ).rejects.toMatchObject({ reason: 'unconfirmed' })
    await connA.removePendingMessage(msgB, 'queued', async () => {})
    await vi.waitFor(() => expect(connA.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([msgA]))

    // 3. 34 subsequent queued-and-Owner-cancelled messages MUST NEVER evict `msgA`'s live caller tool relay!
    for (let i = 0; i < 34; i++) {
      const transientId = randomUUID()
      await connA.setPendingMessage(transientId, 'queued', `Transient ${i}`, undefined, async () => {}, f.caller)
      await f.ownerConnection.removePendingMessage(transientId, 'queued', async () => {})
    }
    await vi.waitFor(() => expect(connA.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([msgA]))

    // Now promote `msgA` into its own turn and verify `relayA` executes and `relayB` never runs!
    const turnFromA = randomUUID()
    f.host.action({ type: 'chat/turnComplete', turnId: turnFromC, duration: 10 })
    f.host.action({
      type: 'chat/turnStarted',
      turnId: turnFromA,
      queuedMessageId: msgA,
      startedAt: '2026-12-02T11:50:05.000Z',
      message: { text: 'Updated A after C jumped ahead', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: f.caller } },
    })
    await vi.waitFor(() => expect(connA.view.chat?.activeTurn?.id).toBe(turnFromA))

    const toolCallId = randomUUID()
    f.host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        kind: 'toolClientExecution' as SessionInputRequestKind.ToolClientExecution,
        id: toolCallId,
        turnId: turnFromA,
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
      expect(done?.result).toMatchObject({ success: true, structuredContent: { result: { fromCallerA: true } } })
    })
    expect(relayA).toHaveBeenCalledOnce()
    expect(relayB).not.toHaveBeenCalled()
  })

  it('migrates relay registration across same-device connections on edit, protects un-broadcasted accepted relays, and rejects double reorder collisions as unconfirmed', async () => {
    const relayConn1 = vi.fn(async () => ({ result: { via: 'conn1' } }))
    const relayConn2 = vi.fn(async () => ({ result: { via: 'conn2' } }))
    const ownerTools = new TaskContinuumAgentHostTools(() => {
      throw new Error('Owner workspace must never execute remote caller tools.')
    })
    const f = await setupGatewayFixture('1.1.0', ownerTools)
    const conn1 = new AgentHostConnection(
      f.target,
      join(f.root, 'same-device-conn1'),
      (signal) => connectAgentHostWebSocket(
        f.gatewayUrl,
        { headers: { Host: `127.0.0.1:${f.port}`, Authorization: `Bearer ${f.token}` } },
        signal,
      ),
      false,
      relayConn1,
    )
    let holdConn2Actions = false
    let wakeHeldConn2: (() => void) | undefined
    const deferredConn2Actions: Awaited<ReturnType<Awaited<ReturnType<typeof connectAgentHostWebSocket>>['recv']>>[] = []
    const conn2 = new AgentHostConnection(
      f.target,
      join(f.root, 'same-device-conn2'),
      async (signal) => {
        const inner = await connectAgentHostWebSocket(
          f.gatewayUrl,
          { headers: { Host: `127.0.0.1:${f.port}`, Authorization: `Bearer ${f.token}` } },
          signal,
        )
        let pendingInner: ReturnType<typeof inner.recv> | undefined
        const nextInner = () => {
          pendingInner ??= inner.recv().finally(() => { pendingInner = undefined })
          return pendingInner
        }
        return {
          send: (msg) => inner.send(msg),
          close: () => inner.close(),
          async recv() {
            while (true) {
              if (!holdConn2Actions && deferredConn2Actions.length > 0) {
                return deferredConn2Actions.shift()!
              }
              const raced = await Promise.race([
                nextInner().then((frame) => ({ kind: 'frame' as const, frame })),
                new Promise<{ kind: 'wake' }>((resolveWake) => { wakeHeldConn2 = () => resolveWake({ kind: 'wake' }) }),
              ])
              if (raced.kind === 'wake') continue
              const frame = raced.frame
              if (!frame) return deferredConn2Actions.shift() ?? null
              if (holdConn2Actions && frame.kind === 'text' && frame.text.includes('"method":"action"')) {
                deferredConn2Actions.push(frame)
                continue
              }
              return frame
            }
          },
        }
      },
      false,
      relayConn2,
    )
    cleanups.push(() => conn1.close(), () => conn2.close())
    await Promise.all([conn1.open(), conn2.open()])

    const registration = () => (f.host.dispatches as SessionActiveClientSetAction[]).find((a) => a.type === 'session/activeClientSet')
    await vi.waitFor(() => expect(registration()).toBeDefined())
    const clientId = registration()!.activeClient.clientId

    const turnInitial = randomUUID()
    f.host.action({
      type: 'chat/turnStarted',
      turnId: turnInitial,
      startedAt: '2026-12-02T11:55:00.000Z',
      message: { text: 'Initial busy turn', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(conn1.view.chat?.activeTurn?.id).toBe(turnInitial))

    // 1 & 2. Back-to-back `setPendingMessage(id1)` + `setPendingMessage(id2)` WITHOUT awaiting stream broadcast between them:
    // `id1`'s relay MUST NOT be pruned before its broadcast arrives; then `conn2` (same device, second live connection)
    // edits `id2`'s text while `conn1` remains online — BOTH `id1` (via `conn1`) and `id2` (via `conn2`) MUST execute tools cleanly!
    const id1 = randomUUID()
    const id2 = randomUUID()
    await conn1.setPendingMessage(id1, 'queued', 'First back-to-back', undefined, async () => {}, f.caller)
    await conn1.setPendingMessage(id2, 'queued', 'Second back-to-back', undefined, async () => {}, f.caller)
    await vi.waitFor(() => expect(conn2.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([id1, id2]))

    // `conn2` edits `id2` while `conn1` is still online — WITH `holdConn2Actions = true` so `accepted` RPC receipt
    // arrives at `conn2` strictly BEFORE Phase 1's `chat/pendingMessageRemoved` and Phase 2's `chat/pendingMessageSet` notifications!
    holdConn2Actions = true
    await conn2.updatePendingMessage(id2, { expectedKind: 'queued', text: 'Second edited on conn2' }, async () => {})
    await vi.waitFor(() => expect(deferredConn2Actions.length).toBeGreaterThanOrEqual(2))
    holdConn2Actions = false
    wakeHeldConn2?.()
    await vi.waitFor(() => {
      expect(conn1.view.chat?.queuedMessages?.[1]?.message.text).toBe('Second edited on conn2')
      expect(conn2.view.chat?.queuedMessages?.[1]?.message.text).toBe('Second edited on conn2')
    })

    // Promote `id1` -> tool call MUST succeed via `conn1`!
    const turnFrom1 = randomUUID()
    f.host.action({ type: 'chat/turnComplete', turnId: turnInitial, duration: 10 })
    f.host.action({
      type: 'chat/turnStarted',
      turnId: turnFrom1,
      queuedMessageId: id1,
      startedAt: '2026-12-02T11:55:01.000Z',
      message: { text: 'First back-to-back', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: f.caller } },
    })
    const toolCall1 = randomUUID()
    f.host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        kind: 'toolClientExecution' as SessionInputRequestKind.ToolClientExecution,
        id: toolCall1,
        turnId: turnFrom1,
        clientId,
        chat: f.target.chatId,
        toolCall: {
          status: 'running' as ToolCallStatus.Running,
          toolCallId: toolCall1,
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
        (item) => item.type === 'chat/toolCallComplete' && item.toolCallId === toolCall1,
      )
      expect(done?.result).toMatchObject({ success: true, structuredContent: { result: { via: 'conn1' } } })
    })
    expect(relayConn1).toHaveBeenCalledOnce()

    // Promote `id2` (edited on `conn2` while `conn1` stayed online) -> tool call MUST succeed via `conn2`!
    const turnFrom2 = randomUUID()
    f.host.action({ type: 'chat/turnComplete', turnId: turnFrom1, duration: 10 })
    f.host.action({
      type: 'chat/turnStarted',
      turnId: turnFrom2,
      queuedMessageId: id2,
      startedAt: '2026-12-02T11:55:02.000Z',
      message: { text: 'Second edited on conn2', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: f.caller } },
    })
    const toolCall2 = randomUUID()
    f.host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        kind: 'toolClientExecution' as SessionInputRequestKind.ToolClientExecution,
        id: toolCall2,
        turnId: turnFrom2,
        clientId,
        chat: f.target.chatId,
        toolCall: {
          status: 'running' as ToolCallStatus.Running,
          toolCallId: toolCall2,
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
        (item) => item.type === 'chat/toolCallComplete' && item.toolCallId === toolCall2,
      )
      expect(done?.result).toMatchObject({ success: true, structuredContent: { result: { via: 'conn2' } } })
    })
    expect(relayConn2).toHaveBeenCalledOnce()

    // 3. Double in-flight reorder collision on BOTH Attempt 0 and Attempt 1:
    // Native reorders `[qB, qC] -> [qC, qB]` while Attempt 0 is on the wire, AND reorders `[qC, qB] -> [qB, qC]` while Attempt 1 is on the wire;
    // `updatePendingMessage` MUST detect the final write collision and reject with `unconfirmed` (never `accepted`)!
    const qA = randomUUID()
    const qB = randomUUID()
    const qC = randomUUID()
    await conn1.setPendingMessage(qA, 'queued', 'Head A', undefined, async () => {}, f.caller)
    await conn1.setPendingMessage(qB, 'queued', 'Middle B', undefined, async () => {}, f.caller)
    await conn1.setPendingMessage(qC, 'queued', 'Tail C', undefined, async () => {}, f.caller)
    await vi.waitFor(() => expect(conn1.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([qA, qB, qC]))

    const armCollision = () => {
      f.host.beforeNextChatDispatch((first) => {
        if (first.type === 'chat/queuedMessagesReordered') {
          f.host.action({ type: 'chat/queuedMessagesReordered', order: [qC, qB, qA] })
          f.host.beforeNextChatDispatch((second) => {
            if (second.type === 'chat/queuedMessagesReordered') {
              f.host.action({ type: 'chat/queuedMessagesReordered', order: [qB, qC, qA] })
            }
          })
        } else {
          armCollision()
        }
      })
    }
    armCollision()

    await expect(
      conn1.updatePendingMessage(qA, { expectedKind: 'queued', text: 'Head A with double reorder collision' }, async () => {}),
    ).rejects.toMatchObject({ reason: 'unconfirmed' })

    // 4. Turn-switch restore when `conn2` tries to toggle `conn1`'s queued message to `steering`:
    // Owner restores `idRestore` as `queued` (`unconfirmed`), and `conn1` MUST retain its original registration so tool relay succeeds!
    for (const staleId of [qA, qB, qC]) {
      if (conn1.view.chat?.queuedMessages?.some((m) => m.id === staleId)) {
        await conn1.removePendingMessage(staleId, 'queued', async () => {})
      }
    }
    await vi.waitFor(() => expect(conn1.view.chat?.queuedMessages ?? []).toEqual([]))

    const idRestore = randomUUID()
    await conn1.setPendingMessage(idRestore, 'queued', 'Queued on conn1 before failed conn2 toggle', undefined, async () => {}, f.caller)
    await vi.waitFor(() => expect(conn2.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([idRestore]))

    const turnMidToggle = randomUUID()
    f.host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageRemoved' && dispatched.id === idRestore) {
        f.host.action({ type: 'chat/turnComplete', turnId: turnFrom2, duration: 10 })
        f.host.action({
          type: 'chat/turnStarted',
          turnId: turnMidToggle,
          startedAt: '2026-12-02T11:55:10.000Z',
          message: { text: 'Turn switched during conn2 toggle', origin: { kind: MessageKind.User } },
        })
      }
    })
    await expect(
      conn2.updatePendingMessage(idRestore, { expectedKind: 'queued', nextKind: 'steering', expectedTurnId: turnFrom2 }, async () => {}),
    ).rejects.toMatchObject({ reason: 'unconfirmed' })
    await vi.waitFor(() => expect(conn1.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([idRestore]))

    const turnFromRestored = randomUUID()
    f.host.action({ type: 'chat/turnComplete', turnId: turnMidToggle, duration: 10 })
    f.host.action({
      type: 'chat/turnStarted',
      turnId: turnFromRestored,
      queuedMessageId: idRestore,
      startedAt: '2026-12-02T11:55:11.000Z',
      message: { text: 'Queued on conn1 before failed conn2 toggle', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: f.caller } },
    })
    const toolCallRestore = randomUUID()
    f.host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        kind: 'toolClientExecution' as SessionInputRequestKind.ToolClientExecution,
        id: toolCallRestore,
        turnId: turnFromRestored,
        clientId,
        chat: f.target.chatId,
        toolCall: {
          status: 'running' as ToolCallStatus.Running,
          toolCallId: toolCallRestore,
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
        (item) => item.type === 'chat/toolCallComplete' && item.toolCallId === toolCallRestore,
      )
      expect(done?.result).toMatchObject({ success: true, structuredContent: { result: { via: 'conn1' } } })
    })
    expect(relayConn1).toHaveBeenCalledTimes(2)
  })

  it('retains relays across mid-probe subsequent submissions and delayed Phase 2 echoes after confirmation timeout', async () => {
    const relayCaller = vi.fn(async () => ({ result: { survived: true } }))
    const ownerTools = new TaskContinuumAgentHostTools(() => {
      throw new Error('Owner workspace must never execute remote caller tools.')
    })
    let delayOwnerNativeEchoForId: string | undefined
    let wakeOwnerDelayedEcho: (() => void) | undefined
    const root = await tempDir('ahp11-probe-timeout')
    const host = await startAgentHostFixture(undefined, '1.1.0')
    cleanups.push(() => host.close())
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
      async (signal) => {
        const inner = await connectLocalAgentHost(host.endpoint, signal)
        const heldFrames: Awaited<ReturnType<typeof inner.recv>>[] = []
        let pendingInner: ReturnType<typeof inner.recv> | undefined
        const nextInner = () => {
          pendingInner ??= inner.recv().finally(() => { pendingInner = undefined })
          return pendingInner
        }
        return {
          send: (msg) => inner.send(msg),
          close: () => inner.close(),
          async recv() {
            while (true) {
              if (!delayOwnerNativeEchoForId && heldFrames.length > 0) return heldFrames.shift()!
              const raced = await Promise.race([
                nextInner().then((frame) => ({ kind: 'frame' as const, frame })),
                new Promise<{ kind: 'wake' }>((resolveWake) => { wakeOwnerDelayedEcho = () => resolveWake({ kind: 'wake' }) }),
              ])
              if (raced.kind === 'wake') continue
              const frame = raced.frame
              if (!frame) return heldFrames.shift() ?? null
              if (
                delayOwnerNativeEchoForId
                && frame.kind === 'text'
                && frame.text.includes('"type":"chat/pendingMessageSet"')
                && frame.text.includes(delayOwnerNativeEchoForId)
              ) {
                heldFrames.push(frame)
                continue
              }
              return frame
            }
          },
        }
      },
      true,
      undefined,
      80,
    )
    cleanups.push(() => ownerConnection.close())

    const token = 't'.repeat(43)
    const server = createServer()
    const gateway = attachAgentHostGateway(server, {
      port: () => (server.address() as { port: number } | null)?.port,
      nativeTools: ownerTools,
      authorize: async (suppliedToken, requestedTarget) => {
        if (suppliedToken !== token || requestedTarget.chatId !== target.chatId) throw new Error('Unauthorized.')
        return { canSend: true, actor: caller, taskIds: ['T-0072'] }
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

    let holdAllCallerActionsAfterRemove = false
    let holdAfterRemoveId: string | undefined
    let holdCallerRelayReleases = false
    const heldRelayReleases: Awaited<ReturnType<Awaited<ReturnType<typeof connectAgentHostWebSocket>>['recv']>>[] = []
    let wakeCallerHeld: (() => void) | undefined
    const callerHeldFrames: Awaited<ReturnType<Awaited<ReturnType<typeof connectAgentHostWebSocket>>['recv']>>[] = []
    const callerConn = new AgentHostConnection(
      target,
      join(root, 'caller-cache'),
      async (signal) => {
        const inner = await connectAgentHostWebSocket(
          gatewayUrl,
          { headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` } },
          signal,
        )
        let pendingInner: ReturnType<typeof inner.recv> | undefined
        const nextInner = () => {
          pendingInner ??= inner.recv().finally(() => { pendingInner = undefined })
          return pendingInner
        }
        return {
          send: (msg) => inner.send(msg),
          close: () => inner.close(),
          async recv() {
            while (true) {
              if (!holdCallerRelayReleases && heldRelayReleases.length > 0) return heldRelayReleases.shift()!
              if (!holdAllCallerActionsAfterRemove && callerHeldFrames.length > 0) return callerHeldFrames.shift()!
              const raced = await Promise.race([
                nextInner().then((frame) => ({ kind: 'frame' as const, frame })),
                new Promise<{ kind: 'wake' }>((resolveWake) => { wakeCallerHeld = () => resolveWake({ kind: 'wake' }) }),
              ])
              if (raced.kind === 'wake') continue
              const frame = raced.frame
              if (!frame) return heldRelayReleases.shift() ?? callerHeldFrames.shift() ?? null
              if (holdCallerRelayReleases && frame.kind === 'text' && frame.text.includes('"method":"taskcontinuum/tools/pendingRelayReleased"')) {
                heldRelayReleases.push(frame)
                continue
              }
              if (frame.kind === 'text' && frame.text.includes('"method":"action"')) {
                if (holdAllCallerActionsAfterRemove) {
                  callerHeldFrames.push(frame)
                  continue
                }
                if (holdAfterRemoveId && frame.text.includes('"type":"chat/pendingMessageRemoved"') && frame.text.includes(holdAfterRemoveId)) {
                  holdAllCallerActionsAfterRemove = true
                  holdAfterRemoveId = undefined
                }
              }
              return frame
            }
          },
        }
      },
      false,
      relayCaller,
    )
    cleanups.push(() => callerConn.close())
    await callerConn.open()

    const registration = () => (host.dispatches as SessionActiveClientSetAction[]).find((a) => a.type === 'session/activeClientSet')
    await vi.waitFor(() => expect(registration()).toBeDefined())
    const clientId = registration()!.activeClient.clientId

    const turnInitial = randomUUID()
    host.action({
      type: 'chat/turnStarted',
      turnId: turnInitial,
      startedAt: '2026-12-02T12:00:00.000Z',
      message: { text: 'Initial busy turn', origin: { kind: MessageKind.User } },
    })
    await vi.waitFor(() => expect(callerConn.view.chat?.activeTurn?.id).toBe(turnInitial))

    // Scenario 1: Edit `idA` succeeds (`accepted`), client receives Phase 1 `chat/pendingMessageRemoved` (with `taskcontinuumEditProbe`),
    // while Phase 2 `chat/pendingMessageSet(idA)` is still held in flight; submitting `idB` right now MUST NOT prune `idA`'s relay!
    const idA = randomUUID()
    const idB = randomUUID()
    await callerConn.setPendingMessage(idA, 'queued', 'Original A', undefined, async () => {}, caller)
    await vi.waitFor(() => expect(callerConn.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([idA]))

    holdAfterRemoveId = idA
    await callerConn.updatePendingMessage(idA, { expectedKind: 'queued', text: 'Edited A' }, async () => {})
    // Wait until Phase 1 removal has been applied on callerConn while subsequent FIFO stream actions (Phase 2 re-insertion) are held!
    await vi.waitFor(() => {
      expect(callerConn.view.chat?.queuedMessages ?? []).toEqual([])
      expect(callerHeldFrames.length).toBeGreaterThanOrEqual(1)
    })

    await callerConn.setPendingMessage(idB, 'queued', 'Submitted while A is temporarily invisible', undefined, async () => {}, caller)
    holdAllCallerActionsAfterRemove = false
    wakeCallerHeld?.()
    await vi.waitFor(() => expect(callerConn.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([idA, idB]))

    const turnFromA = randomUUID()
    host.action({ type: 'chat/turnComplete', turnId: turnInitial, duration: 10 })
    host.action({
      type: 'chat/turnStarted',
      turnId: turnFromA,
      queuedMessageId: idA,
      startedAt: '2026-12-02T12:00:01.000Z',
      message: { text: 'Edited A', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: caller } },
    })
    const toolCallA = randomUUID()
    host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        kind: 'toolClientExecution' as SessionInputRequestKind.ToolClientExecution,
        id: toolCallA,
        turnId: turnFromA,
        clientId,
        chat: target.chatId,
        toolCall: {
          status: 'running' as ToolCallStatus.Running,
          toolCallId: toolCallA,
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
      const done = (host.dispatches as ChatToolCallCompleteAction[]).find(
        (item) => item.type === 'chat/toolCallComplete' && item.toolCallId === toolCallA,
      )
      expect(done?.result).toMatchObject({ success: true, structuredContent: { result: { survived: true } } })
    })
    expect(relayCaller).toHaveBeenCalledTimes(1)

    // Scenario 2: Phase 2 echo on Owner is delayed past `confirmationTimeoutMs` (80ms) while connection stays online,
    // AND before `callerConn`'s stream refreshes, `callerConn` issues a second edit on `idB` that Owner rejects with `staleState`:
    // the rejected second edit MUST NOT wipe the first edit's pending relay!
    delayOwnerNativeEchoForId = idB
    holdAllCallerActionsAfterRemove = true
    await expect(
      callerConn.updatePendingMessage(idB, { expectedKind: 'queued', text: 'Edited B with delayed Native echo' }, async () => {}),
    ).rejects.toMatchObject({ reason: 'unconfirmed' })
    // Second edit against not-yet-refreshed local view hits Owner RPC and gets `staleState`:
    await expect(
      callerConn.updatePendingMessage(idB, { expectedKind: 'queued', text: 'Second edit rejected with staleState' }, async () => {}),
    ).rejects.toMatchObject({ reason: 'staleState' })

    holdAllCallerActionsAfterRemove = false
    wakeCallerHeld?.()
    delayOwnerNativeEchoForId = undefined
    wakeOwnerDelayedEcho?.()
    await vi.waitFor(() => expect(callerConn.view.chat?.queuedMessages?.map((m) => m.message.text)).toEqual(['Edited B with delayed Native echo']))

    const turnFromB = randomUUID()
    host.action({ type: 'chat/turnComplete', turnId: turnFromA, duration: 10 })
    host.action({
      type: 'chat/turnStarted',
      turnId: turnFromB,
      queuedMessageId: idB,
      startedAt: '2026-12-02T12:00:02.000Z',
      message: { text: 'Edited B with delayed Native echo', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: caller } },
    })
    const toolCallB = randomUUID()
    host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        kind: 'toolClientExecution' as SessionInputRequestKind.ToolClientExecution,
        id: toolCallB,
        turnId: turnFromB,
        clientId,
        chat: target.chatId,
        toolCall: {
          status: 'running' as ToolCallStatus.Running,
          toolCallId: toolCallB,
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
      const done = (host.dispatches as ChatToolCallCompleteAction[]).find(
        (item) => item.type === 'chat/toolCallComplete' && item.toolCallId === toolCallB,
      )
      expect(done?.result).toMatchObject({ success: true, structuredContent: { result: { survived: true } } })
    })
    expect(relayCaller).toHaveBeenCalledTimes(2)

    // Scenario 3 (P3): 72 consecutive Phase 2 explicit rejections (including late rejections after timeout)
    // MUST reclaim relays on BOTH Owner and Remote via `taskcontinuum/tools/pendingRelayReleased` (`size === 0`)!
    for (let i = 0; i < 72; i++) {
      const idRejected = randomUUID()
      await callerConn.setPendingMessage(idRejected, 'queued', `Item ${i}`, undefined, async () => {}, caller)
      host.beforeNextChatDispatch((dispatched) => {
        if (dispatched.type === 'chat/pendingMessageRemoved' && dispatched.id === idRejected) {
          host.beforeNextChatDispatch((phase2) => {
            if (phase2.type === 'chat/pendingMessageSet' && phase2.id === idRejected) {
              host.rejectNextChatDispatch('Phase 2 explicitly rejected by Native policy')
            }
          })
        }
      })
      await expect(
        callerConn.updatePendingMessage(idRejected, { expectedKind: 'queued', text: `Rejected edit ${i}` }, async () => {}),
      ).rejects.toMatchObject({ reason: 'unconfirmed' })
    }
    // Include a LATE explicit rejection (after Phase 2 timeout) and verify ALL Owner & Remote sets (including editProbePendingIds & unconfirmedPendingIds) hit 0!
    const idLateRejected = randomUUID()
    await callerConn.setPendingMessage(idLateRejected, 'queued', 'Will reject Phase 2 after timeout', undefined, async () => {}, caller)
    delayOwnerNativeEchoForId = idLateRejected
    host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageRemoved' && dispatched.id === idLateRejected) {
        host.beforeNextChatDispatch((phase2) => {
          if (phase2.type === 'chat/pendingMessageSet' && phase2.id === idLateRejected) {
            host.rejectNextChatDispatch('Late Phase 2 rejection')
          }
        })
      }
    })
    await expect(
      callerConn.updatePendingMessage(idLateRejected, { expectedKind: 'queued', text: 'Late rejected Phase 2' }, async () => {}),
    ).rejects.toMatchObject({ reason: 'unconfirmed' })
    delayOwnerNativeEchoForId = undefined
    wakeOwnerDelayedEcho?.()

    await vi.waitFor(() => {
      const ownerActive = (ownerConnection as unknown as {
        current?: {
          remotePendingRelays?: Map<string, unknown>
          editProbePendingIds?: Set<string>
          unconfirmedPendingIds?: Set<string>
        }
      }).current
      const callerActive = (callerConn as unknown as { current?: { sentPendingIds?: Set<string> } }).current
      expect((host.snapshot(target.chatId).state as ChatState).queuedMessages ?? []).toEqual([])
      expect(ownerActive?.remotePendingRelays?.size ?? 0).toBe(0)
      expect(ownerActive?.editProbePendingIds?.size ?? 0).toBe(0)
      expect(ownerActive?.unconfirmedPendingIds?.size ?? 0).toBe(0)
      expect(callerActive?.sentPendingIds?.size ?? 0).toBe(0)
    })

    // Scenario 4 (Generation-bound release token):
    // Edit on `idRequeue` is explicitly rejected in Phase 2 while `pendingRelayReleased` is still in flight;
    // client re-queues the SAME `idRequeue` (minting a fresh `relayToken`) BEFORE the old `pendingRelayReleased` arrives,
    // and the old `pendingRelayReleased` arrives BEFORE the new `chat/pendingMessageSet` echo —
    // the new registration MUST survive and execute its tool call cleanly!
    const idRequeue = randomUUID()
    await callerConn.setPendingMessage(idRequeue, 'queued', 'First generation', undefined, async () => {}, caller)
    await vi.waitFor(() => expect(callerConn.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([idRequeue]))

    holdCallerRelayReleases = true
    host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageRemoved' && dispatched.id === idRequeue) {
        host.beforeNextChatDispatch((phase2) => {
          if (phase2.type === 'chat/pendingMessageSet' && phase2.id === idRequeue) {
            host.rejectNextChatDispatch('Phase 2 rejected on first generation')
          }
        })
      }
    })
    await expect(
      callerConn.updatePendingMessage(idRequeue, { expectedKind: 'queued', text: 'Rejected edit gen 1' }, async () => {}),
    ).rejects.toMatchObject({ reason: 'unconfirmed' })
    await vi.waitFor(() => {
      expect(callerConn.view.chat?.queuedMessages ?? []).toEqual([])
      expect(heldRelayReleases.length).toBeGreaterThanOrEqual(1)
    })

    // Hold new action echoes on callerConn while re-queueing the SAME `idRequeue`!
    holdAllCallerActionsAfterRemove = true
    await callerConn.setPendingMessage(idRequeue, 'queued', 'Second generation same ID', undefined, async () => {}, caller)
    // Deliver the OLD generation's `pendingRelayReleased` BEFORE the new `chat/pendingMessageSet` echo!
    holdCallerRelayReleases = false
    wakeCallerHeld?.()
    await vi.waitFor(() => expect(heldRelayReleases).toHaveLength(0))
    // Now deliver the new `chat/pendingMessageSet` echo!
    holdAllCallerActionsAfterRemove = false
    wakeCallerHeld?.()
    await vi.waitFor(() => expect(callerConn.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([idRequeue]))

    const turnFromRequeue = randomUUID()
    host.action({ type: 'chat/turnComplete', turnId: turnFromB, duration: 10 })
    host.action({
      type: 'chat/turnStarted',
      turnId: turnFromRequeue,
      queuedMessageId: idRequeue,
      startedAt: '2026-12-02T12:00:10.000Z',
      message: { text: 'Second generation same ID', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: caller } },
    })
    const toolCallRequeue = randomUUID()
    host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        kind: 'toolClientExecution' as SessionInputRequestKind.ToolClientExecution,
        id: toolCallRequeue,
        turnId: turnFromRequeue,
        clientId,
        chat: target.chatId,
        toolCall: {
          status: 'running' as ToolCallStatus.Running,
          toolCallId: toolCallRequeue,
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
      const done = (host.dispatches as ChatToolCallCompleteAction[]).find(
        (item) => item.type === 'chat/toolCallComplete' && item.toolCallId === toolCallRequeue,
      )
      expect(done?.result).toMatchObject({ success: true, structuredContent: { result: { survived: true } } })
    })
    expect(relayCaller).toHaveBeenCalledTimes(3)

    // Scenario 5 (Mixed-version against older v2 Gateway `16a3744` without `taskcontinuumPendingRelayTokens`):
    // New client MUST omit `relayToken` when the Gateway only advertises `taskcontinuumInteractiveActions: 2`,
    // so both `setPendingMessage` and `updatePendingMessage` succeed against `16a3744`'s strict schema!
    const oldV2Relay = vi.fn(async () => ({ result: { oldV2Ok: true } }))
    const newClientAgainstOldV2Gateway = new AgentHostConnection(
      target,
      join(root, 'old-v2-gw-client'),
      async (signal) => {
        const inner = await connectAgentHostWebSocket(
          gatewayUrl,
          { headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` } },
          signal,
        )
        return {
          send(msg) {
            const raw = typeof msg === 'string' ? msg : JSON.stringify(msg)
            // Enforce `16a3744`'s strict RPC schema: reject if `relayToken` was ever sent!
            if (raw.includes('"method":"taskcontinuum/dispatchAction"') && raw.includes('"relayToken"')) {
              throw new Error('Legacy 16a3744 v2 Gateway strict schema rejects relayToken!')
            }
            // Also strip `taskcontinuumPendingRelayTokens` from clientInfo to test older v2 client -> new Gateway compatibility!
            inner.send(msg)
          },
          close: () => inner.close(),
          async recv() {
            const frame = await inner.recv()
            if (frame && frame.kind === 'text' && frame.text.includes('"taskcontinuumPendingRelayTokens"')) {
              const parsed = JSON.parse(frame.text) as { result?: { _meta?: Record<string, unknown> } }
              delete parsed.result?._meta?.taskcontinuumPendingRelayTokens
              return { kind: 'text', text: JSON.stringify(parsed) }
            }
            return frame
          },
        }
      },
      false,
      oldV2Relay,
    )
    cleanups.push(() => newClientAgainstOldV2Gateway.close())
    await newClientAgainstOldV2Gateway.open()
    expect(newClientAgainstOldV2Gateway.view.supportsInteractiveActions).toBe(true)
    expect(newClientAgainstOldV2Gateway.view.canQueue).toBe(true)

    const idOldV2 = randomUUID()
    await newClientAgainstOldV2Gateway.setPendingMessage(idOldV2, 'queued', 'Queued on 16a3744 Gateway', undefined, async () => {}, caller)
    await vi.waitFor(() => expect(newClientAgainstOldV2Gateway.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([idOldV2]))
    await newClientAgainstOldV2Gateway.updatePendingMessage(idOldV2, { expectedKind: 'queued', text: 'Edited on 16a3744 Gateway' }, async () => {})
    await vi.waitFor(() => expect(newClientAgainstOldV2Gateway.view.chat?.queuedMessages?.[0]?.message.text).toBe('Edited on 16a3744 Gateway'))
    await newClientAgainstOldV2Gateway.removePendingMessage(idOldV2, 'queued', async () => {})

    // Scenario 6 (Mixed-version `730966f` client -> new Gateway):
    // `730966f` client omits `taskcontinuumPendingRelayTokens` in `initialize.clientInfo` yet DOES send `relayToken` in `dispatchAction`;
    // Gateway MUST latch `clientSupportsRelayTokens = true` and include `relayToken` in `pendingRelayReleased`!
    const receivedReleaseFrames: string[] = []
    const client730966f = new AgentHostConnection(
      target,
      join(root, 'client-730966f'),
      async (signal) => {
        const inner = await connectAgentHostWebSocket(
          gatewayUrl,
          { headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` } },
          signal,
        )
        return {
          send(msg) {
            const raw = typeof msg === 'string' ? msg : JSON.stringify(msg)
            if (raw.includes('"method":"initialize"') && raw.includes('"taskcontinuumPendingRelayTokens"')) {
              const parsed = JSON.parse(raw) as { params?: { clientInfo?: Record<string, unknown> } }
              delete parsed.params?.clientInfo?.taskcontinuumPendingRelayTokens
              inner.send(JSON.stringify(parsed))
              return
            }
            inner.send(msg)
          },
          close: () => inner.close(),
          async recv() {
            const frame = await inner.recv()
            if (frame && frame.kind === 'text' && frame.text.includes('"method":"taskcontinuum/tools/pendingRelayReleased"')) {
              receivedReleaseFrames.push(frame.text)
            }
            return frame
          },
        }
      },
      false,
      oldV2Relay,
    )
    const second730966fRelay = vi.fn(async () => ({ result: { secondConnOk: true } }))
    const secondConnReleases: string[] = []
    const client730966fSecond = new AgentHostConnection(
      target,
      join(root, 'client-730966f-second'),
      async (signal) => {
        const inner = await connectAgentHostWebSocket(
          gatewayUrl,
          { headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}` } },
          signal,
        )
        return {
          send(msg) {
            const raw = typeof msg === 'string' ? msg : JSON.stringify(msg)
            if (raw.includes('"method":"initialize"') && raw.includes('"taskcontinuumPendingRelayTokens"')) {
              const parsed = JSON.parse(raw) as { params?: { clientInfo?: Record<string, unknown> } }
              delete parsed.params?.clientInfo?.taskcontinuumPendingRelayTokens
              inner.send(JSON.stringify(parsed))
              return
            }
            inner.send(msg)
          },
          close: () => inner.close(),
          async recv() {
            const frame = await inner.recv()
            if (frame && frame.kind === 'text' && frame.text.includes('"method":"taskcontinuum/tools/pendingRelayReleased"')) {
              secondConnReleases.push(frame.text)
            }
            return frame
          },
        }
      },
      false,
      second730966fRelay,
    )
    cleanups.push(() => client730966f.close(), () => client730966fSecond.close())
    await Promise.all([client730966f.open(), client730966fSecond.open()])

    const id730966f = randomUUID()
    await client730966f.setPendingMessage(id730966f, 'queued', 'From 730966f client', undefined, async () => {}, caller)
    host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageRemoved' && dispatched.id === id730966f) {
        host.beforeNextChatDispatch((phase2) => {
          if (phase2.type === 'chat/pendingMessageSet' && phase2.id === id730966f) {
            host.rejectNextChatDispatch('Phase 2 rejected for 730966f client')
          }
        })
      }
    })
    await expect(
      client730966f.updatePendingMessage(id730966f, { expectedKind: 'queued', text: 'Rejected edit' }, async () => {}),
    ).rejects.toMatchObject({ reason: 'unconfirmed' })
    await vi.waitFor(() => {
      expect(receivedReleaseFrames.length).toBeGreaterThanOrEqual(1)
      expect(receivedReleaseFrames[0]).toContain('"relayToken"')
    })
    // Uninvolved second `730966f` connection MUST NOT receive the first connection's release notification,
    // and its first same-ID submission MUST execute tools cleanly!
    expect(secondConnReleases).toEqual([])
    await client730966fSecond.setPendingMessage(id730966f, 'queued', 'Re-queued on second 730966f conn', undefined, async () => {}, caller)
    await vi.waitFor(() => expect(client730966fSecond.view.chat?.queuedMessages?.map((m) => m.id)).toEqual([id730966f]))

    const turnFromSecond730966f = randomUUID()
    host.action({ type: 'chat/turnComplete', turnId: turnFromRequeue, duration: 10 })
    host.action({
      type: 'chat/turnStarted',
      turnId: turnFromSecond730966f,
      queuedMessageId: id730966f,
      startedAt: '2026-12-02T12:00:20.000Z',
      message: { text: 'Re-queued on second 730966f conn', origin: { kind: MessageKind.User }, _meta: { taskcontinuumActor: caller } },
    })
    const toolCallSecond730966f = randomUUID()
    host.sessionAction({
      type: 'session/inputNeededSet',
      request: {
        kind: 'toolClientExecution' as SessionInputRequestKind.ToolClientExecution,
        id: toolCallSecond730966f,
        turnId: turnFromSecond730966f,
        clientId,
        chat: target.chatId,
        toolCall: {
          status: 'running' as ToolCallStatus.Running,
          toolCallId: toolCallSecond730966f,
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
      const done = (host.dispatches as ChatToolCallCompleteAction[]).find(
        (item) => item.type === 'chat/toolCallComplete' && item.toolCallId === toolCallSecond730966f,
      )
      expect(done?.result).toMatchObject({ success: true, structuredContent: { result: { secondConnOk: true } } })
    })
    expect(second730966fRelay).toHaveBeenCalledOnce()
  })
})
