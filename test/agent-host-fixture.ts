import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { chatReducer, sessionReducer, terminalReducer, MessageKind } from '@microsoft/agent-host-protocol'
import type { ActionEnvelope, ChatState, Message, RootState, SessionState, Snapshot, TerminalState } from '@microsoft/agent-host-protocol'
import type { AgentHostEndpoint } from '../src/main/agentHostProtocol'
import { modelConfigFixture } from './agent-host-model-fixture'
import { AGENT_HOST_LIMITS } from '../src/main/agentHostLimits'
import { connectAgentHostWebSocket } from '../src/main/agentHostTransport'

export async function startAgentHostTransportFixture() {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', maxPayload: AGENT_HOST_LIMITS.requestBytes })
  await once(server, 'listening')
  const connected = new Promise<{ socket: WebSocket; stream: Socket }>((resolve) => {
    server.once('connection', (socket, request) => resolve({ socket, stream: request.socket }))
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port.')
  const transport = await connectAgentHostWebSocket(`ws://127.0.0.1:${address.port}`, {}, new AbortController().signal)
  const { socket, stream } = await connected
  const close = async () => {
    await transport.close()
    for (const peer of server.clients) peer.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return { transport, socket, stream, close }
}

export async function startAgentHostFixture(initializeMeta?: Record<string, unknown>, protocolVersion = '0.9.0') {
  const server = createServer()
  const sockets = new WebSocketServer({ server })
  const hostId = randomUUID()
  const sessionId = `copilotcli:/${randomUUID()}`
  const chatId = `ahp-chat://default/${Buffer.from(sessionId).toString('base64url')}`
  let sequence = 1
  let chat: ChatState = { resource: chatId, title: 'Original Host chat', status: 1, modifiedAt: new Date().toISOString(), turns: [] }
  let olderTurns: ChatState['turns'] = []
  let historyPageSize = 5
  let session: SessionState = { provider: 'copilotcli', title: chat.title, status: 1, lifecycle: 'ready' as SessionState['lifecycle'], activeClients: [], chats: [{ resource: chatId, title: chat.title, status: 1, modifiedAt: chat.modifiedAt }, { resource: 'ahp-chat:/private-other', title: 'Unshared sibling title', status: 1, modifiedAt: chat.modifiedAt }], defaultChat: chatId }
  const subscriptions = new Map<import('ws').WebSocket, Set<string>>()
  const identities = new Map<WebSocket, string>()
  const dispatches: unknown[] = []
  const dispatchChannels: { channel: string; type: string }[] = []
  const methods: string[] = []
  const initializations: string[][] = []
  let loseNextSend = false
  let acceptAndLoseNextSend = false
  let consumeOnNextRemove = false
  let consumeWithRejectOnNextRemove = false
  let withdrawOnNextRemove = false
  let rejectNextChatDispatch: string | undefined
  let beforeNextChatDispatch: (() => void) | undefined
  let stampDifferentOriginOnNextDispatch = false
  let stallRoot = false
  let fetchTurnsDelayMs = 0
  let modelQueries = 0
  let failModels = false
  const terminals = new Map<string, TerminalState>()
  const failedTerminals = new Set<string>()
  const terminalSubscriptions = new Map<string, number>()
  const terminalDelays = new Map<string, Promise<void>>()
  const root: RootState = { agents: [
    { provider: 'copilotcli', displayName: 'Copilot', description: '', models: [{ id: 'owner-model', name: 'Owner model', provider: 'copilotcli' }, { id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli', configSchema: modelConfigFixture }, { id: 'disabled-model', name: 'Disabled', provider: 'copilotcli', policyState: 'disabled' as RootState['agents'][number]['models'][number]['policyState'] }] },
    { provider: 'private-provider', displayName: 'Private provider', description: '', models: [{ id: 'private-model', name: 'Private model', provider: 'private-provider' }] },
  ], activeSessions: 123, _meta: { privateMetadata: 'not shared' } }
  const snapshot = (resource: string): Snapshot => ({ resource, fromSeq: sequence, state: structuredClone(resource === 'ahp-root://' ? root : resource === chatId ? chat : terminals.get(resource) ?? session) })
  function addTerminal(resource: string, text = 'Full terminal output'): void {
    terminals.set(resource, { title: 'Terminal output', content: [{ type: 'unclassified', value: text }], lifecycle: { status: 'running' },
      claim: { kind: 'session', session: sessionId, chat: chatId } } as TerminalState)
  }
  function historyTerminals(count: number, fail = false, toolStatus: 'completed' | 'running' = 'completed'): string[] {
    const resources = Array.from({ length: count }, () => `ahp-terminal:/history-${randomUUID()}`)
    for (const [index, resource] of resources.entries()) {
      addTerminal(resource, `Full historical output ${index}`)
      if (fail) failedTerminals.add(resource)
    }
    chat = { ...chat, turns: [...chat.turns, ...resources.map((resource, index) => ({
      id: `history-${index}`, message: { text: 'Previous command', origin: { kind: MessageKind.User } }, state: 'complete',
      responseParts: [{ kind: 'toolCall', toolCall: { toolCallId: `tool-${index}`, toolName: 'terminal', displayName: 'Previous command',
        status: toolStatus, content: [{ type: 'terminal', resource, title: 'Terminal output', result: { preview: `Preview ${index}` } }] } }],
      usage: undefined,
    } as ChatState['turns'][number]))] }
    return resources
  }
  function terminalAction(resource: string, data: string): void {
    const state = terminals.get(resource)
    if (!state) throw new Error('Unknown fixture terminal.')
    const action = { type: 'terminal/data', data } as Parameters<typeof terminalReducer>[1]
    terminals.set(resource, terminalReducer(state, action))
    const envelope = { channel: resource, serverSeq: ++sequence, origin: undefined, action } as ActionEnvelope
    for (const [socket, subscribed] of subscriptions) if (subscribed.has(resource) && socket.readyState === socket.OPEN) socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'action', params: envelope }))
  }
  function action(value: Record<string, unknown>, origin?: ActionEnvelope['origin']) {
    const envelope = { channel: chatId, serverSeq: ++sequence, origin, action: value } as unknown as ActionEnvelope
    chat = chatReducer(chat, envelope.action as Parameters<typeof chatReducer>[1])
    for (const [socket, subscribed] of subscriptions) if (subscribed.has(chatId) && socket.readyState === socket.OPEN) socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'action', params: envelope }))
  }
  function sessionAction(value: Record<string, unknown>, origin?: ActionEnvelope['origin']) {
    const action = value as unknown as Parameters<typeof sessionReducer>[1]
    session = sessionReducer(session, action)
    const envelope: ActionEnvelope = { channel: sessionId, serverSeq: ++sequence, origin, action }
    for (const [socket, subscribed] of subscriptions) if (subscribed.has(sessionId) && socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'action', params: envelope }))
    }
  }
  sockets.on('connection', (socket) => {
    subscriptions.set(socket, new Set())
    socket.on('close', () => {
      subscriptions.delete(socket)
      const clientId = identities.get(socket)
      identities.delete(socket)
      if (clientId && session.activeClients.some((client) => client.clientId === clientId)) sessionAction({ type: 'session/activeClientRemoved', clientId })
    })
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString())
      methods.push(message.method)
      let result: unknown = {}
      if (message.method === 'initialize') {
        identities.set(socket, message.params.clientId)
        initializations.push([...message.params.protocolVersions])
        result = { protocolVersion, serverSeq: sequence, snapshots: [], ...(initializeMeta ? { _meta: initializeMeta } : {}) }
      }
      else if (message.method === 'listSessions') result = { items: [{ resource: sessionId, ...session, createdAt: chat.modifiedAt, modifiedAt: chat.modifiedAt }] }
      else if (message.method === 'subscribe') {
        if (message.params.channel === 'ahp-root://') {
          modelQueries++
          if (failModels) {
            socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Fixture model catalog failure.' } }))
            return
          }
        }
        if (stallRoot && message.params.channel === 'ahp-root://') return
        if (typeof message.params.channel === 'string' && message.params.channel.startsWith('ahp-terminal:/')) {
          const resource = message.params.channel
          terminalSubscriptions.set(resource, (terminalSubscriptions.get(resource) ?? 0) + 1)
          if (!terminals.has(resource) || failedTerminals.has(resource)) {
            socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'Unspecified native terminal failure.' } }))
            return
          }
        }
        subscriptions.get(socket)!.add(message.params.channel)
        result = { snapshot: snapshot(message.params.channel) }
      }
      else if (message.method === 'unsubscribe') subscriptions.get(socket)!.delete(message.params.channel)
      else if (message.method === 'fetchTurns') {
        if (message.params.channel !== chatId || message.params.cursor !== chat.turnsNextCursor || !chat.turnsNextCursor) {
          socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Invalid fixture history cursor.' } }))
          return
        }
        const respondFetch = () => {
          const turns = olderTurns.slice(-historyPageSize)
          olderTurns = olderTurns.slice(0, -turns.length)
          action({ type: 'chat/turnsLoaded', turns, ...(olderTurns.length ? { turnsNextCursor: `fixture-before-${olderTurns.length}` } : {}) })
          if (message.id !== undefined && socket.readyState === socket.OPEN) {
            socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }))
          }
        }
        if (fetchTurnsDelayMs > 0) {
          setTimeout(respondFetch, fetchTurnsDelayMs).unref()
          return
        }
        const turns = olderTurns.slice(-historyPageSize)
        olderTurns = olderTurns.slice(0, -turns.length)
        action({ type: 'chat/turnsLoaded', turns, ...(olderTurns.length ? { turnsNextCursor: `fixture-before-${olderTurns.length}` } : {}) })
      }
      else if (message.method === 'dispatchAction') {
        dispatches.push(message.params.action)
        const { channel, clientSeq, action: dispatched } = message.params
        dispatchChannels.push({ channel, type: dispatched.type })
        if (loseNextSend) { loseNextSend = false; socket.terminate(); return }
        if (acceptAndLoseNextSend) {
          acceptAndLoseNextSend = false
          ++sequence
          chat = chatReducer(chat, dispatched as Parameters<typeof chatReducer>[1])
          socket.terminate()
          return
        }
        if (withdrawOnNextRemove && dispatched.type === 'chat/pendingMessageRemoved') {
          withdrawOnNextRemove = false
          // Server withdraws the queued message without starting any turn (origin: undefined).
          action({ type: 'chat/pendingMessageRemoved', kind: 'queued', id: dispatched.id })
          return
        }
        if ((consumeOnNextRemove || consumeWithRejectOnNextRemove) && dispatched.type === 'chat/pendingMessageRemoved') {
          const sendReject = consumeWithRejectOnNextRemove
          consumeOnNextRemove = false
          consumeWithRejectOnNextRemove = false
          const queuedEntry = chat.queuedMessages?.find((item) => item.id === dispatched.id)
          if (chat.activeTurn) {
            action({ type: 'chat/turnComplete', turnId: chat.activeTurn.id, duration: 5 })
          }
          // Server consumes the queued message first (origin: undefined), optionally rejects the client cancel at 3ms, then starts the turn at 23ms.
          action({ type: 'chat/pendingMessageRemoved', kind: 'queued', id: dispatched.id })
          if (sendReject) {
            const rejectOrigin = { clientId: identities.get(socket)!, clientSeq }
            setTimeout(() => {
              const rejectEnvelope = {
                channel: chatId,
                serverSeq: ++sequence,
                origin: rejectOrigin,
                action: dispatched,
                rejectionReason: 'Queued message is no longer pending.',
              }
              for (const [peer, subscribed] of subscriptions) {
                if (subscribed.has(chatId) && peer.readyState === peer.OPEN) {
                  peer.send(JSON.stringify({ jsonrpc: '2.0', method: 'action', params: rejectEnvelope }))
                }
              }
            }, 3).unref()
          }
          if (queuedEntry) {
            setTimeout(() => {
              action({
                type: 'chat/turnStarted',
                turnId: randomUUID(),
                startedAt: new Date().toISOString(),
                message: queuedEntry.message,
                queuedMessageId: dispatched.id,
              })
            }, 23).unref()
          }
          return
        }
        const dispatchOrigin = { clientId: identities.get(socket)!, clientSeq }
        if (channel === sessionId && (dispatched.type === 'session/activeClientSet' || dispatched.type === 'session/activeClientRemoved' || dispatched.type === 'session/configChanged' || dispatched.type === 'session/titleChanged')) {
          sessionAction(dispatched, dispatchOrigin)
        } else if (dispatched.type === 'chat/toolCallComplete') {
          if (channel === chatId) action(dispatched, dispatchOrigin)
          const pending = session.inputNeeded?.find((request) => request.kind === 'toolClientExecution'
            && request.chat === channel && request.toolCall.toolCallId === dispatched.toolCallId)
          if (pending) sessionAction({ type: 'session/inputNeededRemoved', id: pending.id })
        } else if (rejectNextChatDispatch !== undefined && channel === chatId) {
          const hook = beforeNextChatDispatch
          beforeNextChatDispatch = undefined
          hook?.()
          const reason = rejectNextChatDispatch
          rejectNextChatDispatch = undefined
          const envelope = {
            channel: chatId,
            serverSeq: ++sequence,
            origin: identities.get(socket) ? { clientId: identities.get(socket)!, clientSeq } : undefined,
            rejectionReason: reason,
            action: dispatched,
          } as unknown as ActionEnvelope
          for (const [peerSocket, subscribed] of subscriptions) {
            if (subscribed.has(chatId) && peerSocket.readyState === peerSocket.OPEN) {
              peerSocket.send(JSON.stringify({ jsonrpc: '2.0', method: 'action', params: envelope }))
            }
          }
        } else if (stampDifferentOriginOnNextDispatch && channel === chatId) {
          stampDifferentOriginOnNextDispatch = false
          const envelope = {
            channel: chatId,
            serverSeq: ++sequence,
            origin: { clientId: `owner-conn-${randomUUID()}`, clientSeq: 99 },
            action: dispatched,
          } as unknown as ActionEnvelope
          chat = chatReducer(chat, envelope.action as Parameters<typeof chatReducer>[1])
          for (const [peerSocket, subscribed] of subscriptions) {
            if (subscribed.has(chatId) && peerSocket.readyState === peerSocket.OPEN) {
              peerSocket.send(JSON.stringify({ jsonrpc: '2.0', method: 'action', params: envelope }))
            }
          }
        } else action(dispatched, dispatchOrigin)
      }
      const delayed = message.method === 'subscribe' ? terminalDelays.get(message.params.channel) : undefined
      if (delayed) {
        void delayed.then(() => { if (message.id !== undefined && socket.readyState === socket.OPEN) socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result })) })
        return
      }
      if (message.id !== undefined) socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const endpoint: AgentHostEndpoint = { schemaVersion: 2, type: 'standalone', pid: process.pid, instanceId: hostId, connectionToken: randomUUID(), protocolVersion, endpoint: { type: 'tcp', host: '127.0.0.1', port: (server.address() as { port: number }).port } }
  const holdSnapshot = (resource: string) => {
    let release!: () => void
    terminalDelays.set(resource, new Promise<void>((resolve) => { release = resolve }))
    return () => { terminalDelays.delete(resource); release() }
  }
  return { endpoint, hostId, sessionId, chatId, dispatches, dispatchChannels, methods, initializations, action, sessionAction, snapshot, addTerminal, historyTerminals, terminalAction,
    setRejectNextChatDispatch: (reason?: string, beforeReject?: () => void) => {
      rejectNextChatDispatch = reason
      beforeNextChatDispatch = beforeReject
    },
    setStampDifferentOriginOnNextDispatch: (enabled: boolean) => {
      stampDifferentOriginOnNextDispatch = enabled
    },
    setWorkingDirectories: (directories: string[]) => { session.workingDirectories = [...directories] },
    setSessionConfig: (config: SessionState['config']) => { session = { ...session, config } },
    getSessionState: () => structuredClone(session),
    historyBytes: (bytes: number, responseId = 3, metadataPadding = false) => {
      const metadata = { largeHistory: '' }
      chat = { ...chat, _meta: metadataPadding ? metadata : undefined, turns: Array.from({ length: 32 }, (_, index) => ({
        id: `large-history-${index}`, state: 'complete', message: { text: `Original question ${index}`, origin: { kind: MessageKind.User } },
        responseParts: [{ kind: 'markdown', id: `large-answer-${index}`, content: `Original answer ${index}` }], usage: undefined,
      } as ChatState['turns'][number])) }
      const part = chat.turns[0].responseParts[0]
      if (part.kind !== 'markdown') throw new Error('Invalid history fixture.')
      const size = () => Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: responseId, result: { snapshot: snapshot(chatId) } }))
      const padding = bytes - size()
      if (padding < 0) throw new Error('Requested history size is too small.')
      if (metadataPadding) metadata.largeHistory = 'x'.repeat(padding)
      else part.content += 'x'.repeat(padding)
      return size()
    },
    historyText: (count: number, text: string, ids?: readonly string[]) => {
      chat = { ...chat, turns: Array.from({ length: count }, (_, index) => ({
        id: ids?.[index] ?? `history-${index}`, state: 'complete', message: { text: `Question ${index}`, origin: { kind: MessageKind.User } },
        responseParts: [{ kind: 'markdown', id: `answer-${index}`, content: text }], usage: undefined,
      } as ChatState['turns'][number])) }
    },
    historyWindow: (count: number, pageSize = 5) => {
      if (count < 1 || pageSize < 1) throw new Error('Fixture history windows and pages must contain at least one turn.')
      historyPageSize = pageSize
      olderTurns = chat.turns.slice(0, Math.max(0, chat.turns.length - count))
      chat = { ...chat, turns: chat.turns.slice(-count), turnsNextCursor: olderTurns.length ? `fixture-before-${olderTurns.length}` : undefined }
    },
    modelQueries: () => modelQueries,
    failModels: (value: boolean) => { failModels = value },
    setModels: (models: RootState['agents'][number]['models']) => { root.agents[0].models = structuredClone(models) },
    failTerminal: (resource: string) => { failedTerminals.add(resource) },
    restoreTerminal: (resource: string) => { failedTerminals.delete(resource) },
    holdTerminal: holdSnapshot,
    holdModels: () => holdSnapshot('ahp-root://'),
    moveTerminalToOtherChat: (resource: string) => {
      const state = terminals.get(resource)
      if (!state) throw new Error('Unknown fixture terminal.')
      terminals.set(resource, { ...state, claim: { kind: 'session', session: sessionId, chat: 'ahp-chat:/private-other' } } as TerminalState)
    },
    terminalSubscriptions: (resource: string) => terminalSubscriptions.get(resource) ?? 0,
    setFetchTurnsDelay: (ms: number) => { fetchTurnsDelayMs = ms },
    drop: () => { for (const socket of sockets.clients) socket.terminate() }, loseNextSend: () => { loseNextSend = true }, acceptAndLoseNextSend: () => { acceptAndLoseNextSend = true }, consumeOnNextRemove: () => { consumeOnNextRemove = true }, consumeWithRejectOnNextRemove: () => { consumeWithRejectOnNextRemove = true }, withdrawOnNextRemove: () => { withdrawOnNextRemove = true }, stallRoot: () => { stallRoot = true }, draft: (text: string, selection: Pick<Message, 'model' | 'agent'> = {}) => { chat = { ...chat, draft: { ...selection, text, origin: { kind: MessageKind.User } } } }, close: async () => { for (const socket of sockets.clients) socket.terminate(); sockets.close(); await new Promise<void>((resolve) => server.close(() => resolve())) } }
}