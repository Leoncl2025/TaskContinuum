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
  })

  it('closes native-boundary races for pending edits after promotion, pending-to-turn ID dedup, and steering expectedTurnId', async () => {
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

    // 1. Native-boundary race on updatePendingMessage:
    // Owner pre-checks pass, then right before Native Host processes the final `chat/pendingMessageSet`,
    // Native Host promotes `queuedId` into a DIFFERENT `promotedTurnId`!
    const promotedTurnId = randomUUID()
    f.host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageSet' && dispatched.id === queuedId) {
        f.host.action({ type: 'chat/turnComplete', turnId: turnA, duration: 20 })
        f.host.action({
          type: 'chat/turnStarted',
          turnId: promotedTurnId,
          queuedMessageId: queuedId,
          startedAt: '2026-12-02T11:30:01.000Z',
          message: { text: 'Original queued text', origin: { kind: MessageKind.User } },
        })
      }
    })

    await expect(
      f.remoteConnection.updatePendingMessage(queuedId, { expectedKind: 'queued', text: 'Late edit after promotion' }, async () => {}),
    ).rejects.toMatchObject({ reason: 'staleState' })

    const hostStateAfterEditRace = f.host.snapshot(f.target.chatId).state as ChatState
    expect(hostStateAfterEditRace.queuedMessages ?? []).toEqual([])
    expect(f.ownerConnection.view.chat?.queuedMessages ?? []).toEqual([])
    expect(f.remoteConnection.view.chat?.queuedMessages ?? []).toEqual([])

    // 2. Retrying `setPendingMessage` with the already-promoted `queuedId` (even though `promotedTurnId !== queuedId`)
    // MUST also reject with `staleState` without dispatching to the Native Host!
    const dispatchesBeforeRetry = f.host.dispatches.length
    await expect(
      f.remoteConnection.setPendingMessage(queuedId, 'queued', 'Duplicate retry with promoted pending ID', undefined, async () => {}, f.caller),
    ).rejects.toMatchObject({ reason: 'staleState' })
    await expect(
      f.ownerConnection.setPendingMessage(queuedId, 'queued', 'Local retry with promoted pending ID', undefined, async () => {}),
    ).rejects.toMatchObject({ reason: 'staleState' })
    expect(f.host.dispatches).toHaveLength(dispatchesBeforeRetry)

    // 3. Native-boundary race on steering `expectedTurnId`:
    // While `promotedTurnId` is active at dispatch time, Native Host switches to `turnC` right before applying the steering action!
    const turnC = randomUUID()
    const lateSteerId = randomUUID()
    f.host.beforeNextChatDispatch((dispatched) => {
      if (dispatched.type === 'chat/pendingMessageSet' && dispatched.id === lateSteerId) {
        f.host.action({ type: 'chat/turnComplete', turnId: promotedTurnId, duration: 15 })
        f.host.action({
          type: 'chat/turnStarted',
          turnId: turnC,
          startedAt: '2026-12-02T11:30:02.000Z',
          message: { text: 'Unrelated turn C', origin: { kind: MessageKind.User } },
        })
      }
    })

    await expect(
      f.remoteConnection.setPendingMessage(
        lateSteerId,
        'steering',
        'Aimed strictly at promotedTurnId',
        undefined,
        async () => {},
        f.caller,
        undefined,
        undefined,
        undefined,
        promotedTurnId,
      ),
    ).rejects.toMatchObject({ reason: 'staleState' })

    const hostStateAfterSteerRace = f.host.snapshot(f.target.chatId).state as ChatState
    expect(hostStateAfterSteerRace.steeringMessage).toBeUndefined()
    expect(hostStateAfterSteerRace.queuedMessages ?? []).toEqual([])
    expect(f.ownerConnection.view.chat?.steeringMessage).toBeUndefined()
    expect(f.ownerConnection.view.chat?.queuedMessages ?? []).toEqual([])
    expect(f.remoteConnection.view.chat?.steeringMessage).toBeUndefined()
    expect(f.remoteConnection.view.chat?.queuedMessages ?? []).toEqual([])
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
})
