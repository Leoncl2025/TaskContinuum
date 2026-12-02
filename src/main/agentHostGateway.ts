import type { Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import { z } from 'zod'
import type { ActionEnvelope, SessionState, Snapshot } from '@microsoft/agent-host-protocol'
import { AhpErrorCodes, isActionKnownToVersion } from '@microsoft/agent-host-protocol'
import type { AgentHostProtocolVersion, AgentHostTarget, AgentHostToolConfirmation } from '../shared/agentHost'
import { agentHostProtocolVersions } from '../shared/agentHost'
import { chatContentSchema, chatSubmissionSchema, MAX_CHAT_TEXT_LENGTH } from '../shared/chatAttachments'
import type { ChatImageAttachment } from '../shared/chatAttachments'
import { chatConfigPatchSchema, projectChatSessionConfigPatch } from '../shared/agentHostChatConfig'
import { COLLABORATION_LIMITS, CollaborationError, RELAYED_COLLABORATION_SOURCE_KEY, taskContinuumCollaborationMetaSchema, taskContinuumCollaborationSendMetaSchema } from '../shared/sessionCollaboration'
import type { RelayedCollaborationSource, TaskContinuumCollaborationMeta } from '../shared/sessionCollaboration'
import {
  AgentHostProtocolError,
  agentHostAdvertisedVersionSchema,
  agentHostInputCompletionSchema,
  agentHostModelSelectionSchema,
  agentHostPendingIdSchema,
  agentHostPendingKindSchema,
  agentHostPendingUpdateSchema,
  agentHostTargetSchema,
  agentHostTerminalIdSchema,
  agentHostTurnIdRefSchema,
  chatInputAnswerSchema,
  negotiateGatewayProtocolVersion,
} from './agentHostProtocol'
import { AGENT_HOST_TRACE_HEADER, agentHostDiagnosticChannel, agentHostDiagnosticMethod, logAgentHostDiagnostic, withAgentHostDiagnosticTrace } from './agentHostDiagnostics'
import type { AgentHostDiagnosticDetails } from './agentHostDiagnostics'
import type { AgentHostConnection } from './agentHostConnection'
import { isAgentHostTurnBoundary } from './agentHostConnection'
import { AgentHostGatewayScheduler, GATEWAY_LIMITS } from './agentHostGatewayScheduler'
import { abortable } from './shared/abortable'
import { AGENT_HOST_LIMIT_HEADER, AGENT_HOST_LIMIT_RPC_CODE, AGENT_HOST_LIMITS, AgentHostSizeLimitError, agentHostSizeLimit } from './agentHostLimits'
import {
  AgentHostInteractiveActionRejectedError,
  AgentHostTurnNotDispatchedError,
  DISPATCH_ACTION_RPC_METHOD,
  INTERACTIVE_ACTIONS_CAPABILITY,
  PENDING_RELAY_TOKEN_CAPABILITY,
  SUBMIT_TURN_METHOD,
  TURN_DELIVERY_CAPABILITY,
} from './agentHostDelivery'
import type { InteractiveRejectionReason } from './agentHostDelivery'
import {
  AGENT_HOST_SNAPSHOT_SUPERSEDED_RPC_CODE, AgentHostSnapshotStore, AgentHostSnapshotSupersededError,
  SNAPSHOT_TRANSFER_METHODS, historyContainsTurnRequestSchema, snapshotChunkRequestSchema, snapshotPrepareRequestSchema, snapshotTransferLookupSchema,
} from './agentHostSnapshotTransfer'
import type { SnapshotChunkRequest, SnapshotPrepareRequest, SnapshotTransferLimits, SnapshotTransferLookup } from './agentHostSnapshotTransfer'
import type { DesktopOperations } from './desktopOperations'
import { DesktopOperationUnavailableError } from './desktopOperations'
import {
  PENDING_RELAY_RELEASED_METHOD, TOOL_RELAY_CAPABILITY, TOOL_RELAY_LIMITS, TOOL_RELAY_METHOD,
  pendingRelayTokenClientSchema, toolRelayCapabilitySchema, toolRelayResponseSchema,
} from './taskContinuumToolRelay'
import type { RelayToolToCaller, ToolRelayResult } from './taskContinuumToolRelay'
import type { TaskContinuumAgentHostTools } from './taskContinuumAgentHostTools'

export interface AgentHostAccess {
  canSend: boolean
  actor: { clientId: string; machineName: string; username?: string; displayName?: string }
  taskIds?: readonly string[]
  canReferenceSource?(source: RelayedCollaborationSource): boolean
  current?(): boolean
}
export interface AgentHostGatewayOptions {
  port(): number | undefined
  authorize(token: string, target: AgentHostTarget, send: boolean): Promise<AgentHostAccess>
  connection(target: AgentHostTarget): Promise<AgentHostConnection>
  operations?: DesktopOperations
  nativeTools?: TaskContinuumAgentHostTools
  snapshotLimits?: Partial<SnapshotTransferLimits>
}
const rpcSchema = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.number().int().nonnegative(), z.string().max(128)]).optional(), method: z.string().max(100), params: z.record(z.string(), z.unknown()) }).strict()
const subscribeSchema = z.object({ channel: z.string().max(512), delivery: z.unknown().optional(), view: z.unknown().optional() }).strict()
const initializeSchema = z.object({ channel: z.literal('ahp-root://'), clientId: z.string().min(1).max(128), protocolVersions: z.array(agentHostAdvertisedVersionSchema).min(1).max(10), initialSubscriptions: z.array(z.string().max(512)).max(18).optional(), locale: z.string().max(100).optional(), clientInfo: z.unknown().optional() }).strict()
const reconnectSchema = z.object({ channel: z.literal('ahp-root://'), clientId: z.string().min(1).max(128), lastSeenServerSeq: z.number().int().nonnegative(), subscriptions: z.array(z.string().max(512)).max(18) }).strict()
const submitTurnSchema = z.object({ channel: z.string().max(512), action: z.record(z.string(), z.unknown()) }).strict()
const interactiveActionRpcSchema = z.union([
  z.object({
    version: z.literal(2).optional(),
    channel: z.string().max(512),
    action: z.record(z.string(), z.unknown()),
    expectedTurnId: agentHostTurnIdRefSchema.optional(),
    relayToken: z.uuid().optional(),
  }).strict(),
  z.object({
    version: z.literal(2).optional(),
    channel: z.string().max(512),
    relayToken: z.uuid().optional(),
    updatePending: z.object({
      id: agentHostPendingIdSchema,
      expectedKind: agentHostPendingKindSchema,
      nextKind: agentHostPendingKindSchema.optional(),
      text: z.string().trim().min(1).max(MAX_CHAT_TEXT_LENGTH).refine((text) => !text.includes('\0'), 'Invalid message.').optional(),
      expectedTurnId: agentHostTurnIdRefSchema.optional(),
    }).strict(),
  }).strict(),
])
const dispatchSchema = submitTurnSchema.extend({ clientSeq: z.number().int().nonnegative() })
const gatewayMessageSchema = z.object({
  text: z.string().max(MAX_CHAT_TEXT_LENGTH),
  origin: z.object({ kind: z.literal('user') }).strict(),
  attachments: z.array(z.object({
    type: z.literal('embeddedResource'),
    label: z.string().max(200),
    displayKind: z.literal('image'),
    contentType: z.string(),
    data: z.string(),
    _meta: z.object({ taskcontinuumImageId: z.uuid() }).strict(),
  }).strict()).max(4).optional(),
  agent: z.unknown().optional(),
  model: z.unknown().optional(),
  _meta: z.unknown().optional(),
}).strict()

function isUrgentGatewayAction(envelope: ActionEnvelope): boolean {
  const type = envelope.action.type
  return type === 'chat/inputRequested'
    || type === 'chat/inputCompleted'
    || type === 'chat/toolCallReady'
    || type === 'chat/toolCallConfirmed'
    || type === 'chat/toolCallResultConfirmed'
    || type === 'chat/pendingMessageSet'
    || type === 'chat/pendingMessageRemoved'
    || type === 'chat/queuedMessagesReordered'
    || type === 'chat/configChanged'
    || type === 'session/inputNeededSet'
    || type === 'session/inputNeededRemoved'
}

class TerminalUnavailableError extends Error {}

export function attachAgentHostGateway(server: Server, options: AgentHostGatewayOptions) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: AGENT_HOST_LIMITS.requestBytes, perMessageDeflate: false })
  const checks = new Set<() => void>()
  const scheduler = new AgentHostGatewayScheduler()
  const snapshotStore = new AgentHostSnapshotStore(options.snapshotLimits)
  const negotiatedClientVersions = new Map<string, {
    protocolVersion: AgentHostProtocolVersion
    relaySupported: boolean
    relayTokens: boolean
  }>()
  let bufferedEventBytes = 0
  let bufferedResponseBytes = 0
  let terminalLeases = 0
  let pendingUpgrades = 0
  let activeRequests = 0
  let relayedCalls = 0
  const upgrades = new Set<AbortController>()
  const runOperation = <T>(action: () => Promise<T>): Promise<T> => options.operations ? options.operations.runAsync(action) : action()
  server.on('upgrade', (request, socket, head) => {
    const suppliedTrace = z.uuid().safeParse(request.headers[AGENT_HOST_TRACE_HEADER])
    const traceId = suppliedTrace.success ? suppliedTrace.data : randomUUID()
    const started = performance.now()
    let target: AgentHostTarget | undefined
    let authorizedToken: string | undefined
    let step: NonNullable<AgentHostDiagnosticDetails['step']> = 'validation'
    let stepStarted = started
    const advance = (next: NonNullable<AgentHostDiagnosticDetails['step']>) => {
      logAgentHostDiagnostic('gateway.upgrade', { target, traceId, status: 'ok', step, elapsedMs: performance.now() - stepStarted })
      step = next
      stepStarted = performance.now()
    }
    logAgentHostDiagnostic('gateway.upgrade', { traceId, status: 'begin', step })
    void runOperation(async () => {
      if (request.headers.origin || request.headers.host !== `127.0.0.1:${options.port()}` || (request.url?.length ?? 0) > 4096 || sockets.clients.size + pendingUpgrades >= 128) throw new Error('Denied.')
      pendingUpgrades++
      const abort = new AbortController()
      const abandoned = () => abort.abort(new DOMException('The connection handshake was abandoned.', 'AbortError'))
      const timeout = setTimeout(() => abort.abort(new DOMException('The connection handshake timed out.', 'TimeoutError')), GATEWAY_LIMITS.queueWaitMs)
      timeout.unref()
      upgrades.add(abort)
      socket.once('close', abandoned)
      socket.once('end', abandoned)
      socket.once('error', abandoned)
      // Observe a peer's FIN while authorization is pending, before WebSocket takes over.
      socket.resume()
      let releaseConnection: (() => void) | undefined
      let handedOff = false
      try {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1')
        if (url.pathname !== '/device/agent-host' || [...url.searchParams.keys()].join() !== 'target') throw new Error('Denied.')
        const selectedTarget = agentHostTargetSchema.parse(JSON.parse(Buffer.from(url.searchParams.get('target')!, 'base64url').toString('utf8')))
        target = selectedTarget
        const token = request.headers.authorization?.replace(/^Bearer /, '') ?? ''
        advance('authorization')
        await abortable(withAgentHostDiagnosticTrace(traceId, () => options.authorize(token, selectedTarget, false)), abort.signal)
        authorizedToken = token
        abort.signal.throwIfAborted()
        advance('native')
        const connection = await abortable(options.connection(selectedTarget), abort.signal)
        releaseConnection = connection.retain?.() ?? (() => {})
        socket.once('close', releaseConnection)
        abort.signal.throwIfAborted()
        await abortable(connection.open(), abort.signal)
        abort.signal.throwIfAborted()
        advance('authorization')
        const access = await abortable(withAgentHostDiagnosticTrace(traceId, () => options.authorize(token, selectedTarget, false)), abort.signal)
        if (socket.destroyed) {
          logAgentHostDiagnostic('gateway.upgrade', { target: selectedTarget, traceId, status: 'closed', step, reason: 'client-closed', elapsedMs: performance.now() - started })
          return
        }
        advance('websocket')
        handedOff = true
        const releaseOwnerConnection = releaseConnection
        sockets.handleUpgrade(request, socket, head, (client) => serve(client, connection, token, selectedTarget, access, traceId, releaseOwnerConnection))
        logAgentHostDiagnostic('gateway.upgrade', { target: selectedTarget, traceId, status: 'ok', step, elapsedMs: performance.now() - started })
      } catch (error) {
        const limit = agentHostSizeLimit(error)
        if (!limit || authorizedToken === undefined || !target) throw error
        logAgentHostDiagnostic('gateway.upgrade', { target, traceId, status: 'error', step, elapsedMs: performance.now() - started, error: limit })
        await abortable(options.authorize(authorizedToken, target, false), abort.signal)
        abort.signal.throwIfAborted()
        if (!socket.destroyed) socket.end(`HTTP/1.1 413 Payload Too Large\r\n${AGENT_HOST_LIMIT_HEADER}: ${JSON.stringify(limit.toData())}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
      } finally {
        if (!handedOff) releaseConnection?.()
        clearTimeout(timeout)
        socket.off('close', abandoned)
        socket.off('end', abandoned)
        socket.off('error', abandoned)
        upgrades.delete(abort)
        pendingUpgrades--
      }
    }).catch((error: unknown) => {
      logAgentHostDiagnostic('gateway.upgrade', { target, traceId, status: 'error', step, elapsedMs: performance.now() - started, error })
      if (!socket.destroyed) socket.end(error instanceof DesktopOperationUnavailableError
        ? 'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
        : 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    })
  })

  function serve(socket: WebSocket, connection: AgentHostConnection, token: string, target: AgentHostTarget, initialAccess: AgentHostAccess, traceId: string, releaseConnection: () => void): void {
    const subscribed = new Set<string>()
    const pagedSubscriptions = new Set<string>()
    const retained = new Set<string>()
    const pendingSubscriptions = new Map<string, { events: ActionEnvelope[] }>()
    const delivered = new Map<string, number>()
    const cancellations = new Map<string, number>()
    const unsubscribeBarriers = new Map<string, Promise<void>>()
    let initialized = false
    let initialization: Promise<void> | undefined
    let resolveInitialization: (() => void) | undefined
    let rejectInitialization: ((error: Error) => void) | undefined
    let closed = false
    let queue: ActionEnvelope[] = []
    let pendingRelayReleases: { id: string; serverSeq: number; relayToken?: string }[] = []
    let queueBytes = 0
    let queuedEvents = 0
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    let flushing = false
    let urgent = false
    let pendingRequests = 0
    let responseBytes = 0
    let closeReason: AgentHostDiagnosticDetails['reason']
    let detachTools: (() => void) | undefined
    let clientSupportsRelayTokens = false
    let currentVersionKey: string | undefined
    let nextToolRequestId = 0
    let clientProtocolVersion: AgentHostProtocolVersion = negotiateGatewayProtocolVersion(
      connection.handshake.protocolVersion,
      agentHostProtocolVersions,
    )
    const forwardedInputIds = new Set<string>()
    const toolReplies = new Map<number, (result: ToolRelayResult | Error) => void>()
    let access = initialAccess
    const authorize = async (send: boolean) => {
      if (closed || socket.readyState !== WebSocket.OPEN) throw new Error('Access changed.')
      if (!access.current?.()) access = await withAgentHostDiagnosticTrace(traceId, () => options.authorize(token, target, send))
      if (closed || socket.readyState !== WebSocket.OPEN || access.canSend !== initialAccess.canSend) throw new Error('Access changed.')
      if (send && !access.canSend) throw new Error('Send access is not authorized.')
      return access
    }
    const fail = (reason: NonNullable<AgentHostDiagnosticDetails['reason']>, limit?: AgentHostSizeLimitError) => {
      if (!closed) {
        closeReason = reason
        scheduler.cancel(socket)
        if (limit) logAgentHostDiagnostic('gateway.socket', { target, traceId, status: 'error', step: 'response', error: limit })
        socket.close(limit ? 1009 : 1008, limit ? JSON.stringify(limit.toData()) : 'Session access or connection changed. No execution replay.')
      }
    }
    const send = (message: unknown): boolean => {
      if (closed || socket.readyState !== WebSocket.OPEN) return false
      const text = JSON.stringify(message)
      const bytes = Buffer.byteLength(text)
      if (bytes > AGENT_HOST_LIMITS.messageBytes) throw new AgentHostSizeLimitError('message', AGENT_HOST_LIMITS.messageBytes, bytes)
      if (responseBytes + bytes > AGENT_HOST_LIMITS.responseBufferBytes) {
        fail('backpressure', new AgentHostSizeLimitError('send-buffer', AGENT_HOST_LIMITS.responseBufferBytes, responseBytes + bytes))
        return false
      }
      if (bufferedResponseBytes + bytes > AGENT_HOST_LIMITS.responseBufferGlobalBytes) {
        fail('backpressure', new AgentHostSizeLimitError('send-buffer', AGENT_HOST_LIMITS.responseBufferGlobalBytes, bufferedResponseBytes + bytes))
        return false
      }
      responseBytes += bytes
      bufferedResponseBytes += bytes
      let finished = false
      const complete = (error?: Error) => {
        if (finished) return
        finished = true
        responseBytes -= bytes
        bufferedResponseBytes -= bytes
        if (error) { logAgentHostDiagnostic('gateway.socket', { target, traceId, status: 'error', step: 'transport', error }); fail('transport-closed') }
      }
      try { socket.send(text, complete) }
      catch (error) { complete(error instanceof Error ? error : new Error('Agent Host response failed.')); return false }
      return true
    }
    const relayTool: RelayToolToCaller = async (request, verify) => {
      const authorizeCaller = async () => {
        try { await authorize(true) }
        catch { throw new CollaborationError('ACCESS_DENIED', 'The original device no longer has send access to this chat.') }
        verify()
      }
      await authorizeCaller()
      if (request.channel !== target.chatId || !detachTools || Buffer.byteLength(JSON.stringify(request)) > COLLABORATION_LIMITS.maxToolRequestBytes) {
        throw new CollaborationError('INVALID_REQUEST', '')
      }
      if (toolReplies.size >= TOOL_RELAY_LIMITS.perSocket || relayedCalls >= TOOL_RELAY_LIMITS.global) throw new CollaborationError('BUSY', '')
      const id = --nextToolRequestId
      relayedCalls++
      const reply = await new Promise<ToolRelayResult>((resolve, reject) => {
        const finish = (result: ToolRelayResult | Error) => {
          if (!toolReplies.delete(id)) return
          clearTimeout(timer)
          relayedCalls--
          if (result instanceof Error) reject(result)
          else resolve(result)
        }
        const timer = setTimeout(() => finish(new CollaborationError('UNAVAILABLE', 'The caller did not confirm the tool result. No tool call was replayed.')), TOOL_RELAY_LIMITS.timeoutMs)
        timer.unref()
        toolReplies.set(id, finish)
        try {
          if (!send({ jsonrpc: '2.0', id, method: TOOL_RELAY_METHOD, params: request })) {
            finish(new CollaborationError('UNAVAILABLE', 'The original TaskContinuum connection closed.'))
          }
        } catch (error) {
          finish(error instanceof Error ? error : new Error('The caller tool request could not be sent.'))
        }
      })
      await authorizeCaller()
      return reply
    }
    const discard = (events: ActionEnvelope[]): void => {
      for (const envelope of events) {
        const bytes = Buffer.byteLength(JSON.stringify(envelope))
        queuedEvents--
        queueBytes -= bytes
        bufferedEventBytes -= bytes
      }
    }
    const releaseTerminal = (resource: string): void => {
      if (retained.delete(resource)) { terminalLeases--; connection.releaseTerminal(resource) }
    }
    const cancelSubscription = (resource: string): void => {
      subscribed.delete(resource)
      pagedSubscriptions.delete(resource)
      delivered.delete(resource)
      const pending = pendingSubscriptions.get(resource)
      if (pending) { pendingSubscriptions.delete(resource); discard(pending.events) }
      const obsolete = queue.filter((envelope) => envelope.channel === resource)
      discard(obsolete)
      queue = queue.filter((envelope) => envelope.channel !== resource)
      if (resource === target.chatId) pendingRelayReleases = []
      snapshotStore.releaseOwner(socket, resource)
      releaseTerminal(resource)
    }
    async function flush(): Promise<void> {
      clearTimeout(flushTimer)
      flushTimer = undefined
      if (flushing || closed) return
      flushing = true
      urgent = false
      try {
        await authorize(false)
        const batch = queue
        queue = []
        discard(batch)
        const releases = subscribed.has(target.chatId) ? pendingRelayReleases : []
        if (subscribed.has(target.chatId)) pendingRelayReleases = []
        for (const envelope of batch) if (subscribed.has(envelope.channel) && connection.allowedChannel(envelope.channel) && isActionKnownToVersion(envelope.action, clientProtocolVersion) && envelope.serverSeq > (delivered.get(envelope.channel) ?? -1)) {
          if (send({ jsonrpc: '2.0', method: 'action', params: envelope })) delivered.set(envelope.channel, envelope.serverSeq)
        }
        if (detachTools) {
          for (const release of releases) {
            send({
              jsonrpc: '2.0',
              id: --nextToolRequestId,
              method: PENDING_RELAY_RELEASED_METHOD,
              params: {
                channel: target.chatId,
                id: release.id,
                serverSeq: release.serverSeq,
                ...((clientSupportsRelayTokens || release.relayToken !== undefined) && release.relayToken ? { relayToken: release.relayToken } : {}),
              },
            })
          }
        }
      } catch (error) {
        logAgentHostDiagnostic('gateway.socket', { target, traceId, status: 'error', step: 'authorization', error })
        const limit = agentHostSizeLimit(error)
        fail(limit ? 'backpressure' : 'access-changed', limit)
      }
      finally {
        flushing = false
        if ((queue.length || (subscribed.has(target.chatId) && pendingRelayReleases.length)) && !closed) {
          flushTimer = setTimeout(() => { void flush() }, urgent ? 0 : 25)
        }
      }
    }
    const projectSessionEnvelope = (envelope: ActionEnvelope): ActionEnvelope | undefined => {
      const action = envelope.action
      if (action.type === 'session/titleChanged') return envelope
      if (action.type === 'session/inputNeededSet') {
        if (action.request.chat !== target.chatId || action.request.kind === 'toolClientExecution') return undefined
        forwardedInputIds.add(action.request.id)
        return envelope
      }
      if (action.type === 'session/inputNeededRemoved') {
        if (!forwardedInputIds.delete(action.id)) return undefined
        return envelope
      }
      if (action.type === 'session/configChanged') {
        try {
          const state = connection.snapshot(target.sessionId).state as SessionState
          const projected = projectChatSessionConfigPatch(state.config?.schema, action.config)
          if (!projected) return undefined
          return { ...envelope, action: { ...action, config: projected } }
        } catch { return undefined }
      }
      return undefined
    }
    const unlisten = connection.listen((event) => {
      if (event.type === 'state') { if (connection.state !== 'connected') fail('owner-offline', connection.sizeLimitError); return }
      if (event.type === 'pending-relay-released') {
        const matchesThisConnection = event.targetRelay === relayTool
          || (event.targetClientKey !== undefined && currentVersionKey === event.targetClientKey)
        if (!matchesThisConnection || !detachTools || (!pendingSubscriptions.has(target.chatId) && !subscribed.has(target.chatId))) return
        if (pendingRelayReleases.length < 1024) {
          pendingRelayReleases.push({
            id: event.id,
            serverSeq: event.serverSeq,
            ...(event.relayToken ? { relayToken: event.relayToken } : {}),
          })
        }
        urgent = true
        if (!flushing) void flush()
        return
      }
      if (event.type !== 'action') return
      const baseForwarded = event.envelope.channel === target.sessionId
        ? projectSessionEnvelope(event.envelope)
        : event.envelope
      if (!baseForwarded || baseForwarded.rejectionReason !== undefined || !isActionKnownToVersion(baseForwarded.action, clientProtocolVersion)) return
      const forwarded = event.editProbeRemoval && detachTools
        ? ({ ...baseForwarded, _meta: { taskcontinuumEditProbe: true } } as ActionEnvelope)
        : baseForwarded
      const resource = forwarded.channel
      if (pagedSubscriptions.has(resource) && forwarded.action.type === 'chat/turnsLoaded') return
      const pending = pendingSubscriptions.get(resource)
      if (!pending && !subscribed.has(resource)) return
      const bytes = Buffer.byteLength(JSON.stringify(forwarded))
      if (queuedEvents >= 1024 || queueBytes + bytes > 16 * 1024 * 1024 || bufferedEventBytes + bytes > 32 * 1024 * 1024) { fail('backpressure'); return }
      queuedEvents++
      queueBytes += bytes
      bufferedEventBytes += bytes
      if (pending) pending.events.push(forwarded)
      else {
        queue.push(forwarded)
        urgent ||= isAgentHostTurnBoundary({ type: 'action', envelope: forwarded }) || isUrgentGatewayAction(forwarded)
        if (urgent && !flushing) void flush()
        else if (!flushTimer && !flushing) flushTimer = setTimeout(() => { void flush() }, 25)
      }
    })
    let checking = false
    const revalidate = () => {
      if (checking || closed) return
      checking = true
      const started = performance.now()
      void authorize(false).then(() => {
        if (performance.now() - started > 1000) logAgentHostDiagnostic('gateway.socket', { target, traceId, status: 'ok', step: 'authorization', elapsedMs: performance.now() - started })
      }).catch((error: unknown) => {
        logAgentHostDiagnostic('gateway.socket', { target, traceId, status: 'error', step: 'authorization', elapsedMs: performance.now() - started, error })
        fail('access-changed')
      }).finally(() => { checking = false })
    }
    checks.add(revalidate)
    const heartbeat = setInterval(revalidate, 2000)
    heartbeat.unref()
    socket.on('error', (error: Error) => {
      logAgentHostDiagnostic('gateway.socket', { target, traceId, status: 'error', step: 'transport', error })
      fail('transport-closed')
    })
    socket.on('close', (code) => {
      logAgentHostDiagnostic('gateway.socket', { target, traceId, status: 'closed', reason: closeReason ?? 'client-closed', closeCode: code, pending: pendingRequests })
      closed = true
      scheduler.cancel(socket)
      snapshotStore.disconnectOwner(socket)
      checks.delete(revalidate)
      clearInterval(heartbeat)
      clearTimeout(flushTimer)
      discard(queue)
      queue = []
      pendingRelayReleases = []
      for (const pending of pendingSubscriptions.values()) discard(pending.events)
      pendingSubscriptions.clear()
      for (const resource of [...retained]) releaseTerminal(resource)
      rejectInitialization?.(new Error('Agent Host connection closed.'))
      for (const finish of toolReplies.values()) finish(new CollaborationError('UNAVAILABLE', 'The original TaskContinuum connection closed.'))
      if (detachTools) connection.closeToolRelay(relayTool)
      detachTools?.()
      detachTools = undefined
      unlisten()
      releaseConnection()
    })
    socket.on('message', (data, binary) => {
      if (closed || binary) { if (binary) fail('invalid-frame'); return }
      const received = performance.now()
      const raw = data.toString()
      let parsed: unknown
      try { parsed = JSON.parse(raw) }
      catch { fail('invalid-frame'); return }
      const hint = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
      // Reverse RPC IDs are negative and only resolve calls pending on this socket.
      if (typeof hint.id === 'number' && hint.id < 0 && !Object.hasOwn(hint, 'method')) {
        const finish = toolReplies.get(hint.id)
        if (finish) {
          const response = Buffer.byteLength(raw) <= TOOL_RELAY_LIMITS.responseBytes && toolRelayResponseSchema.safeParse(parsed)
          finish(response && response.success && 'result' in response.data
            ? response.data.result
            : new CollaborationError('UNAVAILABLE', 'The caller could not return a valid TaskContinuum tool result.'))
        }
        return
      }
      const params = hint.params !== null && typeof hint.params === 'object' && !Array.isArray(hint.params) ? hint.params as Record<string, unknown> : {}
      const hintedMethod = typeof hint.method === 'string' ? hint.method : ''
      const resource = typeof params.channel === 'string' ? params.channel : undefined
      let id: string | number | undefined
      let method = agentHostDiagnosticMethod(hintedMethod)
      let channel = agentHostDiagnosticChannel(resource, target)
      const terminal = hintedMethod === 'subscribe' && resource !== undefined && agentHostTerminalIdSchema.safeParse(resource).success
      const activeTerminal = terminal && connection.isActiveTerminal(resource)
      const earlierHistory = hintedMethod === 'fetchTurns' || hintedMethod === SNAPSHOT_TRANSFER_METHODS.containsTurn
        || hintedMethod === SNAPSHOT_TRANSFER_METHODS.prepare && params.history !== null && typeof params.history === 'object' && 'before' in params.history
      const lane = hintedMethod === 'ping' || hintedMethod === 'unsubscribe' || hintedMethod === SNAPSHOT_TRANSFER_METHODS.release ? 'control'
        : hintedMethod === 'dispatchAction' || hintedMethod === SUBMIT_TURN_METHOD || hintedMethod === DISPATCH_ACTION_RPC_METHOD ? 'execution'
          : terminal && !activeTerminal || earlierHistory ? 'history' : 'interactive'
      const isInitialization = hintedMethod === 'initialize' || hintedMethod === 'reconnect'
      let initializer = false
      if (isInitialization && !initialization) {
        initialization = new Promise<void>((resolve, reject) => { resolveInitialization = resolve; rejectInitialization = reject })
        void initialization.catch(() => {})
        initializer = true
      }
      let generation = resource ? cancellations.get(resource) ?? 0 : 0
      const precedingUnsubscribe = resource ? unsubscribeBarriers.get(resource) : undefined
      let completeUnsubscribe: (() => void) | undefined
      let unsubscribeBarrier: Promise<void> | undefined
      if (hintedMethod === 'unsubscribe' && resource) {
        generation++
        cancellations.set(resource, generation)
        unsubscribeBarrier = new Promise<void>((resolve) => { completeUnsubscribe = resolve })
        unsubscribeBarriers.set(resource, unsubscribeBarrier)
      }
      const finishUnsubscribe = () => {
        completeUnsubscribe?.()
        completeUnsubscribe = undefined
        if (resource && unsubscribeBarrier && unsubscribeBarriers.get(resource) === unsubscribeBarrier) unsubscribeBarriers.delete(resource)
      }
      pendingRequests++
      activeRequests++
      logAgentHostDiagnostic('gateway.request', { target, traceId, status: 'begin', step: 'queue', method, channel, pending: pendingRequests })
      const queued = scheduler.enqueue({
        owner: socket, lane, activeTerminal, bytes: Buffer.byteLength(raw),
        drop: (expired) => {
          pendingRequests--
          activeRequests--
          finishUnsubscribe()
          if (initializer) rejectInitialization?.(new Error('Agent Host initialization was interrupted.'))
          if (expired) {
            logAgentHostDiagnostic('gateway.request', { target, traceId, status: 'error', step: 'queue', method, channel, elapsedMs: performance.now() - received, pending: pendingRequests })
            fail('queue-limit')
          }
        },
        error: (error) => {
          logAgentHostDiagnostic('gateway.socket', { target, traceId, status: 'error', step: 'response', error })
          fail('transport-closed')
        },
        run: async (queueMs) => runOperation(async () => {
          let step: NonNullable<AgentHostDiagnosticDetails['step']> = 'authorization'
          let authMs = 0
          let authorized = false
          const ready: { resource: string; pending: { events: ActionEnvelope[] }; snapshot: Snapshot }[] = []
          let staged: { resource: string; pending: { events: ActionEnvelope[] } } | undefined
          let newlyRetained: string | undefined
          const requestAuthorization = async (send: boolean) => {
            const started = performance.now()
            try { return await authorize(send) }
            finally { authMs += performance.now() - started }
          }
          try {
            await requestAuthorization(false)
            authorized = true
            step = 'validation'
            const request = rpcSchema.parse(parsed)
            id = request.id
            method = agentHostDiagnosticMethod(request.method)
            channel = agentHostDiagnosticChannel(request.params.channel, target)
            if (!initializer && request.method !== 'ping') {
              if (initialization) await initialization
              if (!initialized) throw new Error('Initialize first.')
            }
            if (precedingUnsubscribe) await precedingUnsubscribe
            const subscriptionSensitive = request.method === 'subscribe'
              || request.method === SNAPSHOT_TRANSFER_METHODS.prepare
              || request.method === SNAPSHOT_TRANSFER_METHODS.activate
            if (subscriptionSensitive && resource && (cancellations.get(resource) ?? 0) !== generation) throw new Error('Subscription was cancelled.')
            let result: unknown
            let pendingSnapshotOp:
              | { kind: 'prepare'; params: SnapshotPrepareRequest }
              | { kind: 'chunk'; params: SnapshotChunkRequest }
              | { kind: 'activate'; params: SnapshotTransferLookup }
              | { kind: 'release'; params: SnapshotTransferLookup }
              | undefined
            if (isInitialization) {
              if (!initializer || initialized) throw new Error('Already initialized.')
              let resources: string[]
              let relaySupported = false
              if (request.method === 'initialize') {
                const params = initializeSchema.parse(request.params)
                clientProtocolVersion = negotiateGatewayProtocolVersion(connection.handshake.protocolVersion, params.protocolVersions)
                relaySupported = toolRelayCapabilitySchema.safeParse(params.clientInfo).success
                clientSupportsRelayTokens = pendingRelayTokenClientSchema.safeParse(params.clientInfo).success
                const versionKey = `${initialAccess.actor.clientId}:${params.clientId}`
                currentVersionKey = versionKey
                negotiatedClientVersions.delete(versionKey)
                if (negotiatedClientVersions.size >= 512) {
                  negotiatedClientVersions.delete(negotiatedClientVersions.keys().next().value!)
                }
                negotiatedClientVersions.set(versionKey, {
                  protocolVersion: clientProtocolVersion,
                  relaySupported,
                  relayTokens: clientSupportsRelayTokens,
                })
                resources = params.initialSubscriptions ?? []
              } else {
                const params = reconnectSchema.parse(request.params)
                const versionKey = `${initialAccess.actor.clientId}:${params.clientId}`
                currentVersionKey = versionKey
                const remembered = negotiatedClientVersions.get(versionKey)
                const upstream = connection.handshake.protocolVersion
                clientProtocolVersion = remembered?.protocolVersion
                  ?? (upstream.startsWith('1.') ? '1.0.0' : negotiateGatewayProtocolVersion(upstream, agentHostProtocolVersions))
                relaySupported = remembered?.relaySupported ?? false
                clientSupportsRelayTokens = remembered?.relayTokens ?? false
                resources = params.subscriptions
              }
              if (resources.length > 2 || new Set(resources).size !== resources.length || resources.some((item) => item !== target.sessionId && item !== target.chatId)) throw new Error('Channel not authorized.')
              for (const item of resources) {
                const snapshot = connection.snapshot(item)
                if (item === target.sessionId) {
                  for (const req of (snapshot.state as SessionState).inputNeeded ?? []) forwardedInputIds.add(req.id)
                }
                const pending = { events: [] as ActionEnvelope[] }
                pendingSubscriptions.set(item, pending)
                staged = { resource: item, pending }
                ready.push({ resource: item, pending, snapshot })
              }
              if (relaySupported && initialAccess.canSend && options.nativeTools && connection.nativeToolChannel()) {
                const attachment = options.nativeTools.attachRemote(connection, async () => { await authorize(true) })
                detachTools = attachment.close
                // Publish before the first turn if possible; a slow Host must still allow ordinary chat.
                if (attachment.published) {
                  try { await abortable(attachment.published, AbortSignal.timeout(1000)) }
                  catch (error) { logAgentHostDiagnostic('connection.tools', { target, traceId, status: 'scheduled', step: 'dispatch', error }) }
                }
              }
              result = request.method === 'initialize'
                ? { ...connection.handshake, protocolVersion: clientProtocolVersion, snapshots: ready.map((item) => item.snapshot), _meta: { ...TURN_DELIVERY_CAPABILITY, ...INTERACTIVE_ACTIONS_CAPABILITY, ...PENDING_RELAY_TOKEN_CAPABILITY, taskcontinuumCanSend: initialAccess.canSend, taskcontinuumModelSelection: true, taskcontinuumModelConfig: true, taskcontinuumStreamedSendValidation: true, taskcontinuumChunkedChatSnapshot: snapshotStore.capability, taskcontinuumPagedChatHistory: { version: 1 }, taskcontinuumChatSnapshotCache: { version: 1 }, taskcontinuumCollaboration: { version: 1, nativeSource: true, ...(detachTools ? TOOL_RELAY_CAPABILITY : {}) } } }
                : { type: 'snapshot', snapshots: ready.map((item) => item.snapshot) }
            } else if (request.method === 'ping') {
              z.object({ channel: z.literal('ahp-root://') }).strict().parse(request.params)
              result = {}
            } else if (request.method === 'subscribe') {
              const { channel: selected } = subscribeSchema.parse(request.params)
              if (selected === 'ahp-root://') {
                step = 'native'
                const upstreamStarted = performance.now()
                logAgentHostDiagnostic('gateway.models', { target, traceId, status: 'begin', step, queueMs })
                let models: Awaited<ReturnType<AgentHostConnection['models']>>
                try {
                  models = await connection.models(traceId)
                  logAgentHostDiagnostic('gateway.models', { target, traceId, status: 'ok', step, elapsedMs: performance.now() - upstreamStarted, count: models.length })
                } catch (error) {
                  logAgentHostDiagnostic('gateway.models', { target, traceId, status: 'error', step, elapsedMs: performance.now() - upstreamStarted, error })
                  throw error
                }
                const session = connection.snapshot(target.sessionId)
                const provider = (session.state as SessionState).provider
                result = { snapshot: { resource: selected, fromSeq: session.fromSeq, state: { agents: [{ provider, displayName: provider, description: '', models }] } } }
              } else {
                if (!connection.allowedChannel(selected) || pendingSubscriptions.has(selected)) throw new Error('Channel not authorized or subscription in progress.')
                if (subscribed.has(selected)) result = { snapshot: connection.snapshot(selected) }
                else {
                  const isTerminal = agentHostTerminalIdSchema.safeParse(selected).success
                  let snapshot = isTerminal ? undefined : connection.snapshot(selected)
                  if (isTerminal && !retained.has(selected)) {
                    if (retained.size >= 32 || terminalLeases >= 128) throw new Error('Terminal subscription limit reached.')
                    connection.retainTerminal(selected)
                    retained.add(selected)
                    terminalLeases++
                    newlyRetained = selected
                  }
                  const pending = { events: [] as ActionEnvelope[] }
                  pendingSubscriptions.set(selected, pending)
                  staged = { resource: selected, pending }
                  if (isTerminal) {
                    step = 'native'
                    try { snapshot = await connection.terminal(selected, true) }
                    catch (error) { throw new TerminalUnavailableError('Terminal output is unavailable.', { cause: error }) }
                  }
                  if (!snapshot) throw new Error('Agent Host did not return the requested snapshot.')
                  result = { snapshot }
                  ready.push({ resource: selected, pending, snapshot })
                }
              }
            } else if (request.method === 'unsubscribe') {
              const { channel: selected } = z.object({ channel: z.string().max(512) }).strict().parse(request.params)
              if (selected !== 'ahp-root://' && !connection.allowedChannel(selected) && !subscribed.has(selected) && !retained.has(selected) && !pendingSubscriptions.has(selected)) throw new Error('Channel not authorized.')
              cancelSubscription(selected)
              result = {}
            } else if (request.method === 'dispatchAction' || request.method === SUBMIT_TURN_METHOD || request.method === DISPATCH_ACTION_RPC_METHOD) {
              const acknowledgeDelivery = request.method === SUBMIT_TURN_METHOD
              const interactiveRpc = request.method === DISPATCH_ACTION_RPC_METHOD
              const rawAction = typeof request.params.action === 'object' && request.params.action !== null
                ? request.params.action as Record<string, unknown>
                : undefined
              const candidateTurnId = acknowledgeDelivery && id !== undefined && request.params.channel === target.chatId && rawAction?.type === 'chat/turnStarted'
                ? z.uuid().safeParse(rawAction.turnId).data
                : undefined
              let enteredNativeSend = false
              const parseMessageEnvelope = (
                message: z.infer<typeof gatewayMessageSchema>,
                expectedMessageId: string,
                access: AgentHostAccess,
              ) => {
                const images = message.attachments?.map((image) => ({
                  id: image._meta.taskcontinuumImageId,
                  name: image.label,
                  mimeType: image.contentType,
                  data: image.data,
                })) as ChatImageAttachment[] | undefined
                const model = agentHostModelSelectionSchema.optional().parse(message.model)
                const parsedSenderDisplay = z.object({
                  taskcontinuumActor: z.object({
                    displayName: z.string().trim().min(1).max(80).optional(),
                  }).loose().optional(),
                }).loose().safeParse(message._meta)
                const senderDisplay = parsedSenderDisplay.success ? parsedSenderDisplay.data.taskcontinuumActor?.displayName : undefined
                const effectiveActor = senderDisplay
                  ? { ...access.actor, displayName: senderDisplay }
                  : access.actor
                let collaboration: TaskContinuumCollaborationMeta | undefined
                if (message._meta && typeof message._meta === 'object' && !Array.isArray(message._meta) && Object.prototype.hasOwnProperty.call(message._meta, 'taskcontinuumCollaboration')) {
                  const meta = message._meta as Record<string, unknown>
                  const parsedCollab = taskContinuumCollaborationMetaSchema.parse(meta.taskcontinuumCollaboration)
                  if (parsedCollab.messageId !== expectedMessageId) throw new Error('Collaboration messageId does not match the message ID.')
                  if (access.taskIds && !access.taskIds.includes(parsedCollab.taskId)) {
                    step = 'authorization'
                    throw new Error('The target chat is not linked to that task on its owner.')
                  }
                  if (parsedCollab.sourceTarget && parsedCollab.sourceTarget.owner.clientId !== access.actor.clientId) {
                    step = 'authorization'
                    throw new Error('Collaboration source target must belong to the authenticated sender device.')
                  }
                  const { relayedSourceTarget, ...authenticated } = taskContinuumCollaborationSendMetaSchema.parse({
                    ...parsedCollab,
                    senderDevice: {
                      clientId: access.actor.clientId,
                      machineName: access.actor.machineName,
                      ...(access.actor.username ? { username: access.actor.username } : {}),
                    },
                    relayedSourceTarget: meta[RELAYED_COLLABORATION_SOURCE_KEY],
                  })
                  // An unlinked reference should not block an otherwise authorized message.
                  collaboration = {
                    ...authenticated,
                    ...(relayedSourceTarget && access.canReferenceSource?.(relayedSourceTarget) ? { relayedSourceTarget } : {}),
                  }
                }
                return { images, model, effectiveActor, collaboration }
              }
              const authorizeCollaboration = async (collaboration: TaskContinuumCollaborationMeta | undefined) => {
                const rechecked = await requestAuthorization(true)
                if (collaboration && rechecked.taskIds && !rechecked.taskIds.includes(collaboration.taskId)) {
                  throw new Error('The target chat is no longer linked to that task on its owner.')
                }
                if (collaboration?.relayedSourceTarget && !rechecked.canReferenceSource?.(collaboration.relayedSourceTarget)) {
                  throw new Error('The referenced source chat is no longer linked in the authorized workspace.')
                }
              }
              let interactiveRpcVersion: 2 | undefined
              try {
                if (interactiveRpc && id === undefined) throw new Error('Interactive action RPC requires a request ID.')
                step = 'authorization'
                const access = await requestAuthorization(true)
                step = 'validation'
                if (interactiveRpc) {
                  const rpcParams = interactiveActionRpcSchema.parse(request.params)
                  interactiveRpcVersion = rpcParams.version
                  if (rpcParams.relayToken) {
                    clientSupportsRelayTokens = true
                    if (currentVersionKey) {
                      const remembered = negotiatedClientVersions.get(currentVersionKey)
                      if (remembered && !remembered.relayTokens) {
                        negotiatedClientVersions.set(currentVersionKey, { ...remembered, relayTokens: true })
                      }
                    }
                  }
                  if (rpcParams.channel !== target.chatId) {
                    throw new Error('Only the selected chat can receive interactive actions.')
                  }
                  if ('updatePending' in rpcParams) {
                    const { id: pendingId, ...restUpdate } = rpcParams.updatePending
                    const parsedUpdate = agentHostPendingUpdateSchema.parse(restUpdate)
                    step = 'native'
                    await connection.updatePendingMessage(
                      pendingId,
                      parsedUpdate,
                      async () => { await requestAuthorization(true) },
                      {
                        relay: detachTools ? relayTool : undefined,
                        ...(currentVersionKey ? { clientKey: currentVersionKey } : {}),
                        ...(rpcParams.relayToken ? { relayToken: rpcParams.relayToken } : {}),
                      },
                      access.actor,
                    )
                    result = { status: 'accepted' }
                  } else {
                    if (rpcParams.action.type === 'chat/turnStarted') {
                      throw new Error('Turn starts must use the dedicated turn submission method.')
                    }
                    if (rpcParams.action.type === 'chat/pendingMessageSet') {
                      const action = z.object({
                        type: z.literal('chat/pendingMessageSet'),
                        kind: agentHostPendingKindSchema,
                        id: agentHostPendingIdSchema,
                        message: gatewayMessageSchema,
                      }).strict().parse(rpcParams.action)
                      const { images, model, effectiveActor, collaboration } = parseMessageEnvelope(action.message, action.id, access)
                      const content = chatContentSchema.parse({ text: action.message.text, ...(images?.length ? { images } : {}) })
                      step = 'native'
                      await connection.setPendingMessage(
                        action.id,
                        action.kind,
                        content.text,
                        content.images,
                        () => authorizeCollaboration(collaboration),
                        effectiveActor,
                        model,
                        collaboration,
                        {
                          relay: detachTools ? relayTool : undefined,
                          ...(currentVersionKey ? { clientKey: currentVersionKey } : {}),
                          ...(rpcParams.relayToken ? { relayToken: rpcParams.relayToken } : {}),
                        },
                        rpcParams.expectedTurnId,
                      )
                    } else if (rpcParams.expectedTurnId !== undefined) {
                      throw new Error('expectedTurnId is only valid for pending message submissions.')
                    } else if (rpcParams.action.type === 'chat/pendingMessageRemoved') {
                      const action = z.object({
                        type: z.literal('chat/pendingMessageRemoved'),
                        kind: agentHostPendingKindSchema,
                        id: agentHostPendingIdSchema,
                      }).strict().parse(rpcParams.action)
                      step = 'native'
                      await connection.removePendingMessage(action.id, action.kind, async () => { await requestAuthorization(true) })
                    } else if (rpcParams.action.type === 'chat/toolCallConfirmed') {
                      const action = z.union([
                        z.object({
                          type: z.literal('chat/toolCallConfirmed'),
                          turnId: z.string().trim().min(1).max(200),
                          toolCallId: z.string().trim().min(1).max(512),
                          approved: z.literal(true),
                          confirmed: z.literal('user-action'),
                          selectedOptionId: z.string().trim().min(1).max(512).optional(),
                          editedToolInput: z.string().max(MAX_CHAT_TEXT_LENGTH * 4).optional(),
                        }).strict(),
                        z.object({
                          type: z.literal('chat/toolCallConfirmed'),
                          turnId: z.string().trim().min(1).max(200),
                          toolCallId: z.string().trim().min(1).max(512),
                          approved: z.literal(false),
                          reason: z.enum(['denied', 'skipped']),
                          selectedOptionId: z.string().trim().min(1).max(512).optional(),
                          reasonMessage: z.string().trim().min(1).max(2000).optional(),
                        }).strict(),
                      ]).parse(rpcParams.action)
                      const confirmation: AgentHostToolConfirmation = action.approved
                        ? {
                            stage: 'parameter',
                            turnId: action.turnId,
                            toolCallId: action.toolCallId,
                            approved: true,
                            ...(action.selectedOptionId ? { selectedOptionId: action.selectedOptionId } : {}),
                            ...(action.editedToolInput !== undefined ? { editedToolInput: action.editedToolInput } : {}),
                          }
                        : {
                            stage: 'parameter',
                            turnId: action.turnId,
                            toolCallId: action.toolCallId,
                            approved: false,
                            reason: action.reason,
                            ...(action.selectedOptionId ? { selectedOptionId: action.selectedOptionId } : {}),
                            ...(action.reasonMessage ? { reasonMessage: action.reasonMessage } : {}),
                          }
                      step = 'native'
                      await connection.confirmToolCall(confirmation, async () => { await requestAuthorization(true) })
                    } else if (rpcParams.action.type === 'chat/toolCallResultConfirmed') {
                      const action = z.object({
                        type: z.literal('chat/toolCallResultConfirmed'),
                        turnId: z.string().trim().min(1).max(200),
                        toolCallId: z.string().trim().min(1).max(512),
                        approved: z.boolean(),
                      }).strict().parse(rpcParams.action)
                      step = 'native'
                      await connection.confirmToolCall({
                        stage: 'result',
                        turnId: action.turnId,
                        toolCallId: action.toolCallId,
                        approved: action.approved,
                      }, async () => { await requestAuthorization(true) })
                    } else if (rpcParams.action.type === 'chat/inputCompleted') {
                      const action = z.object({
                        type: z.literal('chat/inputCompleted'),
                        requestId: z.string().trim().min(1).max(512),
                        response: z.enum(['accept', 'decline', 'cancel']),
                        answers: z.record(z.string().min(1).max(256), chatInputAnswerSchema)
                          .refine((answers) => Object.keys(answers).length <= 64, 'Too many input answers.')
                          .optional(),
                      }).strict().parse(rpcParams.action)
                      step = 'native'
                      await connection.completeInput(agentHostInputCompletionSchema.parse({
                        requestId: action.requestId,
                        response: action.response,
                        ...(action.answers ? { answers: action.answers } : {}),
                      }), async () => { await requestAuthorization(true) })
                    } else if (rpcParams.action.type === 'chat/configChanged') {
                      const action = z.object({
                        type: z.literal('chat/configChanged'),
                        config: chatConfigPatchSchema,
                        replace: z.literal(false).optional(),
                      }).strict().parse(rpcParams.action)
                      step = 'native'
                      await connection.setChatConfig(action.config, async () => { await requestAuthorization(true) })
                    } else {
                      throw new Error('This action is not available through the session gateway.')
                    }
                    result = { status: 'accepted' }
                  }
                } else {
                  const params = (acknowledgeDelivery ? submitTurnSchema : dispatchSchema).parse(request.params)
                  if (acknowledgeDelivery && (id === undefined || params.action.type !== 'chat/turnStarted')) {
                    throw new Error('Turn submission requires a request ID and a turn-start action.')
                  }
                  if (params.channel === target.sessionId && params.action.type === 'session/titleChanged') {
                    const action = z.object({ type: z.literal('session/titleChanged'), title: z.string().trim().min(1).max(200) }).strict().parse(params.action)
                    step = 'native'
                    await connection.rename(action.title, async () => { await requestAuthorization(true) })
                  } else {
                    if (params.channel !== target.chatId) throw new Error('Only the selected chat can receive input.')
                    if (params.action.type === 'chat/turnStarted') {
                      const action = z.object({ type: z.literal('chat/turnStarted'), turnId: z.uuid(), startedAt: z.iso.datetime(), message: gatewayMessageSchema }).strict().parse(params.action)
                      const { images, model, effectiveActor, collaboration } = parseMessageEnvelope(action.message, action.turnId, access)
                      const command = chatSubmissionSchema.parse({ id: action.turnId, text: action.message.text, ...(images?.length ? { images } : {}) })
                      step = 'native'
                      enteredNativeSend = true
                      await connection.send(command.id, command.text, command.images, () => authorizeCollaboration(collaboration), effectiveActor, model, collaboration, { relay: detachTools ? relayTool : undefined, acknowledgeDelivery })
                      if (acknowledgeDelivery) result = { status: 'confirmed', turnId: command.id }
                    } else if (params.action.type === 'chat/turnCancelled') {
                      const action = z.object({ type: z.literal('chat/turnCancelled'), turnId: z.string().min(1).max(200), duration: z.number().nonnegative() }).strict().parse(params.action)
                      step = 'native'
                      await connection.cancel(action.turnId, async () => { await requestAuthorization(true) })
                    } else if (params.action.type === 'chat/pendingMessageSet') {
                      const action = z.object({
                        type: z.literal('chat/pendingMessageSet'),
                        kind: agentHostPendingKindSchema,
                        id: agentHostPendingIdSchema,
                        message: gatewayMessageSchema,
                      }).strict().parse(params.action)
                      const { images, model, effectiveActor, collaboration } = parseMessageEnvelope(action.message, action.id, access)
                      const content = chatContentSchema.parse({ text: action.message.text, ...(images?.length ? { images } : {}) })
                      step = 'native'
                      await connection.setPendingMessage(
                        action.id,
                        action.kind,
                        content.text,
                        content.images,
                        () => authorizeCollaboration(collaboration),
                        effectiveActor,
                        model,
                        collaboration,
                        { relay: detachTools ? relayTool : undefined },
                      )
                    } else if (params.action.type === 'chat/pendingMessageRemoved') {
                      const action = z.object({
                        type: z.literal('chat/pendingMessageRemoved'),
                        kind: agentHostPendingKindSchema,
                        id: agentHostPendingIdSchema,
                      }).strict().parse(params.action)
                      step = 'native'
                      await connection.removePendingMessage(action.id, action.kind, async () => { await requestAuthorization(true) })
                    } else if (params.action.type === 'chat/toolCallConfirmed') {
                      const action = z.union([
                        z.object({
                          type: z.literal('chat/toolCallConfirmed'),
                          turnId: z.string().trim().min(1).max(200),
                          toolCallId: z.string().trim().min(1).max(512),
                          approved: z.literal(true),
                          confirmed: z.literal('user-action'),
                          selectedOptionId: z.string().trim().min(1).max(512).optional(),
                          editedToolInput: z.string().max(MAX_CHAT_TEXT_LENGTH * 4).optional(),
                        }).strict(),
                        z.object({
                          type: z.literal('chat/toolCallConfirmed'),
                          turnId: z.string().trim().min(1).max(200),
                          toolCallId: z.string().trim().min(1).max(512),
                          approved: z.literal(false),
                          reason: z.enum(['denied', 'skipped']),
                          selectedOptionId: z.string().trim().min(1).max(512).optional(),
                          reasonMessage: z.string().trim().min(1).max(2000).optional(),
                        }).strict(),
                      ]).parse(params.action)
                      const confirmation: AgentHostToolConfirmation = action.approved
                        ? {
                            stage: 'parameter',
                            turnId: action.turnId,
                            toolCallId: action.toolCallId,
                            approved: true,
                            ...(action.selectedOptionId ? { selectedOptionId: action.selectedOptionId } : {}),
                            ...(action.editedToolInput !== undefined ? { editedToolInput: action.editedToolInput } : {}),
                          }
                        : {
                            stage: 'parameter',
                            turnId: action.turnId,
                            toolCallId: action.toolCallId,
                            approved: false,
                            reason: action.reason,
                            ...(action.selectedOptionId ? { selectedOptionId: action.selectedOptionId } : {}),
                            ...(action.reasonMessage ? { reasonMessage: action.reasonMessage } : {}),
                          }
                      step = 'native'
                      await connection.confirmToolCall(confirmation, async () => { await requestAuthorization(true) })
                    } else if (params.action.type === 'chat/toolCallResultConfirmed') {
                      const action = z.object({
                        type: z.literal('chat/toolCallResultConfirmed'),
                        turnId: z.string().trim().min(1).max(200),
                        toolCallId: z.string().trim().min(1).max(512),
                        approved: z.boolean(),
                      }).strict().parse(params.action)
                      step = 'native'
                      await connection.confirmToolCall({
                        stage: 'result',
                        turnId: action.turnId,
                        toolCallId: action.toolCallId,
                        approved: action.approved,
                      }, async () => { await requestAuthorization(true) })
                    } else if (params.action.type === 'chat/inputCompleted') {
                      const action = z.object({
                        type: z.literal('chat/inputCompleted'),
                        requestId: z.string().trim().min(1).max(512),
                        response: z.enum(['accept', 'decline', 'cancel']),
                        answers: z.record(z.string().min(1).max(256), chatInputAnswerSchema)
                          .refine((answers) => Object.keys(answers).length <= 64, 'Too many input answers.')
                          .optional(),
                      }).strict().parse(params.action)
                      step = 'native'
                      await connection.completeInput(agentHostInputCompletionSchema.parse({
                        requestId: action.requestId,
                        response: action.response,
                        ...(action.answers ? { answers: action.answers } : {}),
                      }), async () => { await requestAuthorization(true) })
                    } else if (params.action.type === 'chat/configChanged') {
                      const action = z.object({
                        type: z.literal('chat/configChanged'),
                        config: chatConfigPatchSchema,
                        replace: z.literal(false).optional(),
                      }).strict().parse(params.action)
                      step = 'native'
                      await connection.setChatConfig(action.config, async () => { await requestAuthorization(true) })
                    } else throw new Error('This action is not available through the session gateway.')
                  }
                  result ??= {}
                }
              } catch (error) {
                if (interactiveRpc && id !== undefined && !agentHostSizeLimit(error)) {
                  await requestAuthorization(false)
                  const message = error instanceof Error ? error.message : ''
                  const reason: InteractiveRejectionReason = error instanceof AgentHostInteractiveActionRejectedError
                    ? error.reason
                    : step === 'authorization' || message === 'Access changed.' || message === 'Send access is not authorized.' || message.includes('no longer linked') || message.includes('Send permission denied')
                      ? 'authorization'
                      : step === 'validation' || message.includes('does not allow') || message.includes('not mutable') || message.includes('does not offer') || message.includes('requires a ') || message.includes('Unknown input question')
                        ? 'validation'
                        : message.includes('AHP 1.1.0')
                          ? 'unsupported'
                          : /model/i.test(message)
                            ? 'models'
                            : 'staleState'
                  if (reason === 'unconfirmed' && interactiveRpcVersion !== 2) {
                    throw error
                  }
                  result = { status: 'rejected', reason }
                } else if (!acknowledgeDelivery || !candidateTurnId || agentHostSizeLimit(error)) {
                  throw error
                } else if (!enteredNativeSend) {
                  result = { status: 'rejected', turnId: candidateTurnId, reason: step === 'authorization' ? 'authorization' : 'validation' }
                } else if (error instanceof AgentHostTurnNotDispatchedError) {
                  result = { status: 'rejected', turnId: candidateTurnId, reason: error.reason }
                } else {
                  throw error
                }
              }
            } else if (request.method === SNAPSHOT_TRANSFER_METHODS.prepare) {
              const params = snapshotPrepareRequestSchema.parse(request.params)
              if (params.channel !== target.chatId || params.subscribe && pendingSubscriptions.has(params.channel)) {
                throw new Error('Channel not authorized or subscription in progress.')
              }
              if (params.history?.before) {
                step = 'native'
                await connection.ensureEarlierHistory(params.history.before.epoch, params.history.before.turnId)
              }
              pendingSnapshotOp = { kind: 'prepare', params }
            } else if (request.method === SNAPSHOT_TRANSFER_METHODS.chunk) {
              const params = snapshotChunkRequestSchema.parse(request.params)
              if (params.channel !== target.chatId) throw new Error('Channel not authorized.')
              pendingSnapshotOp = { kind: 'chunk', params }
            } else if (request.method === SNAPSHOT_TRANSFER_METHODS.activate) {
              const params = snapshotTransferLookupSchema.parse(request.params)
              if (params.channel !== target.chatId || pendingSubscriptions.has(params.channel)) {
                throw new Error('Channel not authorized or subscription in progress.')
              }
              pendingSnapshotOp = { kind: 'activate', params }
            } else if (request.method === SNAPSHOT_TRANSFER_METHODS.release) {
              const params = snapshotTransferLookupSchema.parse(request.params)
              if (params.channel !== target.chatId) throw new Error('Channel not authorized.')
              pendingSnapshotOp = { kind: 'release', params }
            } else if (request.method === SNAPSHOT_TRANSFER_METHODS.containsTurn) {
              const params = historyContainsTurnRequestSchema.parse(request.params)
              if (params.channel !== target.chatId) throw new Error('Channel not authorized.')
              step = 'native'
              const found = await connection.containsTurn(params.turnId)
              result = { found, epoch: connection.historyEpoch }
            } else if (request.method === 'fetchTurns') {
              const params = z.object({ channel: z.literal(target.chatId), cursor: z.string().min(1).max(8192).optional() }).strict().parse(request.params)
              step = 'native'
              await connection.fetchHistory(params.cursor)
              result = {}
            } else throw new Error('This command is not available through the session gateway.')
            step = 'authorization'
            await requestAuthorization(false)
            if (subscriptionSensitive && resource && (cancellations.get(resource) ?? 0) !== generation) {
              throw new Error('Subscription was cancelled.')
            }
            for (const item of ready) {
              if (pendingSubscriptions.get(item.resource) !== item.pending || !connection.allowedChannel(item.resource)
                || request.method === 'subscribe' && (cancellations.get(item.resource) ?? 0) !== generation) throw new Error('Subscription was cancelled or channel access changed.')
              item.snapshot = connection.snapshot(item.resource)
            }
            if (ready.length && request.method === 'subscribe') result = { snapshot: ready[0].snapshot }
            if (ready.length && request.method === 'initialize') result = { ...result as object, snapshots: ready.map((item) => item.snapshot) }
            if (ready.length && request.method === 'reconnect') result = { type: 'snapshot', snapshots: ready.map((item) => item.snapshot) }
            let activatedSnapshot: { resource: string; fromSeq: number; tailEvents: ActionEnvelope[]; paged: boolean } | undefined
            if (pendingSnapshotOp?.kind === 'prepare') {
              const prepared = snapshotStore.prepare(target, connection, pendingSnapshotOp.params, socket)
              result = prepared
              if (prepared.mode !== 'chunked' && pendingSnapshotOp.params.subscribe) {
                activatedSnapshot = { resource: pendingSnapshotOp.params.channel, fromSeq: prepared.mode === 'cached' ? prepared.fromSeq : prepared.snapshot.fromSeq, tailEvents: [], paged: prepared.history !== undefined }
              }
            } else if (pendingSnapshotOp?.kind === 'chunk') {
              result = snapshotStore.chunk(target, connection, pendingSnapshotOp.params, socket)
            } else if (pendingSnapshotOp?.kind === 'activate') {
              if (pendingSubscriptions.has(pendingSnapshotOp.params.channel)) throw new Error('Subscription in progress.')
              const activated = snapshotStore.activate(target, connection, pendingSnapshotOp.params, socket)
              result = { fromSeq: activated.fromSeq }
              activatedSnapshot = { resource: pendingSnapshotOp.params.channel, fromSeq: activated.fromSeq, tailEvents: activated.tailEvents, paged: activated.history !== undefined }
            } else if (pendingSnapshotOp?.kind === 'release') {
              snapshotStore.release(target, connection, pendingSnapshotOp.params, socket)
              result = {}
            }
            step = 'response'
            if (id !== undefined && !send({ jsonrpc: '2.0', id, result })) throw new Error('Agent Host connection closed before replying.')
            if (activatedSnapshot) {
              subscribed.add(activatedSnapshot.resource)
              if (activatedSnapshot.paged) pagedSubscriptions.add(activatedSnapshot.resource)
              else pagedSubscriptions.delete(activatedSnapshot.resource)
              delivered.set(activatedSnapshot.resource, activatedSnapshot.fromSeq)
              for (const envelope of activatedSnapshot.tailEvents) {
                if (connection.allowedChannel(activatedSnapshot.resource) && envelope.rejectionReason === undefined && isActionKnownToVersion(envelope.action, clientProtocolVersion) && envelope.serverSeq > (delivered.get(activatedSnapshot.resource) ?? -1)) {
                  if (send({ jsonrpc: '2.0', method: 'action', params: envelope })) delivered.set(activatedSnapshot.resource, envelope.serverSeq)
                }
              }
            }
            for (const item of ready) {
              pendingSubscriptions.delete(item.resource)
              subscribed.add(item.resource)
              pagedSubscriptions.delete(item.resource)
              delivered.set(item.resource, item.snapshot.fromSeq)
              const events = item.pending.events
              discard(events)
              for (const envelope of events) if (connection.allowedChannel(item.resource) && envelope.rejectionReason === undefined && isActionKnownToVersion(envelope.action, clientProtocolVersion) && envelope.serverSeq > (delivered.get(item.resource) ?? -1)) {
                if (send({ jsonrpc: '2.0', method: 'action', params: envelope })) delivered.set(item.resource, envelope.serverSeq)
              }
            }
            if (initializer) { initialized = true; resolveInitialization?.() }
            logAgentHostDiagnostic('gateway.request', { target, traceId, status: 'ok', step, method, channel, queueMs, authMs, elapsedMs: performance.now() - received, pending: pendingRequests })
          } catch (error) {
            for (const item of ready) if (pendingSubscriptions.get(item.resource) === item.pending) cancelSubscription(item.resource)
            if (staged && pendingSubscriptions.get(staged.resource) === staged.pending) cancelSubscription(staged.resource)
            if (newlyRetained) releaseTerminal(newlyRetained)
            if (initializer) {
              detachTools?.()
              detachTools = undefined
              rejectInitialization?.(error instanceof Error ? error : new Error('Agent Host initialization failed.'))
            }
            logAgentHostDiagnostic('gateway.request', { target, traceId, status: 'error', step, method, channel, queueMs, authMs, elapsedMs: performance.now() - received, pending: pendingRequests, error })
            if (!closed && authorized) {
              try { await requestAuthorization(false) }
              catch (failure) {
                logAgentHostDiagnostic('gateway.socket', { target, traceId, status: 'error', step: 'authorization', error: failure })
                fail('access-changed')
                return
              }
              const limit = agentHostSizeLimit(error)
              if (id !== undefined) send({ jsonrpc: '2.0', id, error: limit
                ? { code: AGENT_HOST_LIMIT_RPC_CODE, message: limit.message, data: limit.toData() }
                : error instanceof AgentHostSnapshotSupersededError
                ? { code: AGENT_HOST_SNAPSHOT_SUPERSEDED_RPC_CODE, message: error.message, data: error.toData() }
                : error instanceof TerminalUnavailableError
                ? { code: -32000, message: 'Terminal output is unavailable from the owner Host. Retry manually.' }
                : error instanceof AgentHostProtocolError ? { code: AhpErrorCodes.UnsupportedProtocolVersion, message: error.message }
                : { code: -32602, message: 'Command, channel, or session access is not authorized.' } })
              else fail('invalid-frame')
            } else if (!closed) fail('access-changed')
          }
        }).finally(() => {
          finishUnsubscribe()
          pendingRequests--
          activeRequests--
        }),
      })
      if (!queued) { pendingRequests--; activeRequests--; finishUnsubscribe(); if (initializer) rejectInitialization?.(new Error('Agent Host gateway is busy.')); fail('queue-limit') }
    })
  }

  return {
    hasActiveWork: () => pendingUpgrades > 0 || activeRequests > 0 || relayedCalls > 0,
    revalidate: () => { for (const check of checks) check() },
    close: () => {
      snapshotStore.close()
      for (const abort of upgrades) abort.abort(new DOMException('The session gateway closed.', 'AbortError'))
      for (const socket of sockets.clients) socket.terminate()
      sockets.close()
      checks.clear()
    },
  }
}