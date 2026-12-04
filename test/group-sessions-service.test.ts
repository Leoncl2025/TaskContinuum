// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentHostConnection } from '../src/main/agentHostConnection'
import { connectLocalAgentHost } from '../src/main/agentHostTransport'
import { GroupSessionService } from '../src/main/groupSessionService'
import { canonicalPolicyRoot } from '../src/main/linkedSessionPolicy'
import { SessionCollaborationService } from '../src/main/sessionCollaborationService'
import type { WorkspaceTaskMetadata } from '../src/main/workspaceReader'
import { agentHostKey } from '../src/shared/agentHost'
import type { AgentHostTarget } from '../src/shared/agentHost'
import {
  extractGroupMentions,
  formatGroupSingleTrackEnvelope,
  GROUP_SESSION_LIMITS,
  parseGroupSingleTrackEnvelope,
} from '../src/shared/groupSessions'
import type { SessionLinksSnapshot } from '../src/shared/sessionBindings'
import { startAgentHostFixture } from './agent-host-fixture'

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function createMultiSessionGroupFixture() {
  const root = resolve('.runtime', `group-sessions-${randomUUID()}`)
  const dataDir = join(root, 'profile')
  const workspaceRoot = join(root, 'workspace')
  await mkdir(dataDir, { recursive: true })
  await mkdir(workspaceRoot, { recursive: true })
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const canonicalWorkspace = await canonicalPolicyRoot(workspaceRoot)

  const hostDev = await startAgentHostFixture(undefined, '1.0.0')
  cleanups.push(() => hostDev.close())
  const hostTest = await startAgentHostFixture(undefined, '1.0.0')
  cleanups.push(() => hostTest.close())
  const hostBuild = await startAgentHostFixture(undefined, '1.0.0')
  cleanups.push(() => hostBuild.close())

  const owner = { clientId: randomUUID(), machineName: 'Studio-Local', username: 'leon', displayName: 'Leon' }
  const devTarget: AgentHostTarget = {
    sessionId: hostDev.sessionId,
    chatId: hostDev.chatId,
    owner: { clientId: owner.clientId, machineName: owner.machineName },
  }
  const testTarget: AgentHostTarget = {
    sessionId: hostTest.sessionId,
    chatId: hostTest.chatId,
    owner: { clientId: owner.clientId, machineName: owner.machineName },
  }
  const buildTarget: AgentHostTarget = {
    sessionId: hostBuild.sessionId,
    chatId: hostBuild.chatId,
    owner: { clientId: owner.clientId, machineName: owner.machineName },
  }

  const endpointByKey = new Map([
    [agentHostKey(devTarget), hostDev.endpoint],
    [agentHostKey(testTarget), hostTest.endpoint],
    [agentHostKey(buildTarget), hostBuild.endpoint],
  ])
  const connections = new Map<string, AgentHostConnection>()
  const getConnection = async (_wsRoot: string, target: AgentHostTarget): Promise<AgentHostConnection> => {
    const key = agentHostKey(target)
    let conn = connections.get(key)
    if (!conn) {
      const endpoint = endpointByKey.get(key)
      if (!endpoint) throw new Error(`Unknown fixture target ${key}`)
      conn = new AgentHostConnection(target, join(dataDir, `conn-${connections.size}`), (signal) => connectLocalAgentHost(endpoint, signal), true)
      connections.set(key, conn)
      cleanups.push(() => conn!.close())
    }
    return conn
  }

  const tasks: WorkspaceTaskMetadata[] = [
    { id: 'T-0002', title: 'Auth API', parentId: undefined },
    { id: 'T-0003', title: 'Integration Tests', parentId: undefined },
  ]
  const linksSnapshot: SessionLinksSnapshot = {
    document: {
      schemaVersion: '2.1',
      bindings: {
        'T-0002': [
          { ...devTarget, provider: 'agent-host' },
          { ...buildTarget, provider: 'agent-host' },
        ],
        'T-0003': [
          { ...testTarget, provider: 'agent-host' },
        ],
      },
    },
    revision: 'a'.repeat(64),
    localOwner: { clientId: owner.clientId, machineName: owner.machineName },
  }

  const agentHosts = {
    authorize: vi.fn(async (wsRoot: string, target: AgentHostTarget) => {
      if (await canonicalPolicyRoot(wsRoot) !== canonicalWorkspace) throw new Error('Wrong workspace')
      if (!endpointByKey.has(agentHostKey(target))) throw new Error('Unauthorized target')
    }),
    connection: getConnection,
    hasConsent: async () => true,
    local: {
      list: async () => ({
        sessions: [
          { ...devTarget, title: 'Dev Session', provider: 'copilotcli', updatedAt: new Date().toISOString(), canSend: true },
          { ...testTarget, title: 'Test Session', provider: 'copilotcli', updatedAt: new Date().toISOString(), canSend: true },
          { ...buildTarget, title: 'Build Session', provider: 'copilotcli', updatedAt: new Date().toISOString(), canSend: true },
        ],
        warnings: [],
      }),
    },
  }

  const collaboration = new SessionCollaborationService({
    directory: dataDir,
    agentHosts,
    devices: { list: async () => [] },
    identity: async () => owner,
    readLinks: async () => structuredClone(linksSnapshot),
    readWorkspace: async () => ({ tasks }),
  })
  cleanups.push(() => collaboration.close())

  const onChange = vi.fn()
  const createService = () => {
    const svc = new GroupSessionService({
      directory: dataDir,
      collaboration,
      agentHosts,
      identity: async () => owner,
      readLinks: async () => structuredClone(linksSnapshot),
      readWorkspace: async () => ({ tasks }),
      onChange,
    })
    cleanups.push(() => svc.close())
    return svc
  }

  return {
    dataDir,
    workspaceRoot,
    canonicalWorkspace,
    owner,
    hostDev,
    hostTest,
    hostBuild,
    devTarget,
    testTarget,
    buildTarget,
    onChange,
    createService,
  }
}

describe('Single-Track Envelope Group Sessions service', () => {
  it('formats and parses single-track envelopes round-trip and extracts @mentions without matching emails', () => {
    const groupId = `room:${randomUUID()}` as const
    const owner = { clientId: randomUUID(), machineName: 'Host-1' }
    const participants = [
      { handle: 'dev', labelSnapshot: 'Dev API', taskId: 'T-0002', target: { sessionId: 'ahp-session:/1', chatId: 'ahp-chat:/1', owner }, lastDeliveredSeq: 0 },
      { handle: 'test', labelSnapshot: 'QA Suite', taskId: 'T-0003', target: { sessionId: 'ahp-session:/2', chatId: 'ahp-chat:/2', owner }, lastDeliveredSeq: 0 },
    ]

    // Email user@dev.com must NOT trigger @dev; explicit @dev MUST trigger @dev
    expect(extractGroupMentions('Contact support@dev.com for details', participants, { allowImplicitAll: false })).toEqual({
      mentionedAll: false,
      explicit: false,
      handles: [],
    })
    expect(extractGroupMentions('Hey @dev, check support@test.com', participants, { allowImplicitAll: false })).toEqual({
      mentionedAll: false,
      explicit: true,
      handles: ['dev'],
    })
    expect(extractGroupMentions('Status update without mention', participants, { allowImplicitAll: true })).toEqual({
      mentionedAll: true,
      explicit: false,
      handles: ['dev', 'test'],
    })

    const envelope = formatGroupSingleTrackEnvelope({
      group: { id: groupId, taskId: 'T-0002', title: 'Auth Sync Room', participants },
      recipient: participants[0],
      unreadContext: [
        { seq: 1, sender: { kind: 'user', displayName: 'Leon' }, text: 'Initial triage started' },
      ],
      currentMessage: {
        seq: 2,
        sender: { kind: 'session', handle: 'test', label: 'QA Suite', taskId: 'T-0003', target: participants[1].target },
        text: '@dev token header is X-Auth-Token, please verify!',
      },
    })

    const parsed = parseGroupSingleTrackEnvelope(envelope)
    expect(parsed).toMatchObject({
      groupId,
      groupTitle: 'Auth Sync Room',
      taskId: 'T-0002',
      seq: 2,
      recipientHandle: 'dev',
      senderLabel: '@test (QA Suite)',
      currentMessageText: '@dev token header is X-Auth-Token, please verify!',
    })
    expect(parsed?.unreadContextBlock).toContain('[#1 Leon (User)]: Initial triage started')
  })

  it('delivers single-track envelopes with per-member unread delta cursors, mirrors turn replies, relays @mentions, and keeps private turns private', async () => {
    const f = await createMultiSessionGroupFixture()
    const service = f.createService()

    const room = await service.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: 'Dev + Test + Build Room',
      participants: [
        { handle: 'dev', taskId: 'T-0002', target: f.devTarget, label: 'Dev Session' },
        { handle: 'test', taskId: 'T-0003', target: f.testTarget, label: 'Test Session' },
        { handle: 'build', taskId: 'T-0002', target: f.buildTarget, label: 'Build Session' },
      ],
    })
    expect(room.id).toMatch(/^room:/)
    expect(room.participants.map((p) => p.handle)).toEqual(['dev', 'test', 'build'])

    // 1. Human targets ONLY @dev -> @dev receives envelope #1, @test and @build receive nothing!
    const afterFirst = await service.sendMessage(f.workspaceRoot, {
      groupId: room.id,
      messageId: randomUUID(),
      text: '@dev check which header authMiddleware reads',
    })
    expect(afterFirst.messages).toHaveLength(1)
    expect(afterFirst.messages[0].mentions).toEqual(['dev'])
    expect(afterFirst.messages[0].deliveries).toHaveLength(1)
    expect(afterFirst.messages[0].deliveries[0]).toMatchObject({ handle: 'dev', state: 'delivered' })
    expect(f.hostDev.dispatches).toHaveLength(1)
    expect(f.hostTest.dispatches).toHaveLength(0)
    expect(f.hostBuild.dispatches).toHaveLength(0)

    // 2. Meanwhile, a PRIVATE 1-on-1 turn finishes on Test Session -> MUST NOT leak into the group room!
    const privateTurnId = randomUUID()
    f.hostTest.action({
      type: 'chat/turnStarted',
      turnId: privateTurnId,
      startedAt: new Date().toISOString(),
      message: { text: 'Private note only for test session', origin: { kind: 'user' } },
    })
    f.hostTest.action({
      type: 'chat/responsePart',
      turnId: privateTurnId,
      part: { id: 'p1', kind: 'markdown', content: 'Secret private response — never post to room!' },
    })
    f.hostTest.action({ type: 'chat/turnComplete', turnId: privateTurnId, duration: 5 })

    // 3. Now @dev completes its group envelope turn and mentions @test in its markdown response!
    const devTurnId = afterFirst.messages[0].deliveries[0].turnId!
    f.hostDev.action({
      type: 'chat/responsePart',
      turnId: devTurnId,
      part: { id: 'r1', kind: 'markdown', content: 'Middleware was reading Authorization; switched to `X-Auth-Token`. @test please verify login!' },
    })
    f.hostDev.action({ type: 'chat/turnComplete', turnId: devTurnId, duration: 12 })

    // Wait for @dev's reply to mirror into the room AND automatically relay to @test (with msg #1 in unread context!)
    await vi.waitFor(async () => {
      const latest = await service.get(f.workspaceRoot, room.id)
      expect(latest?.messages).toHaveLength(2)
      expect(latest?.messages[1].sender).toMatchObject({ kind: 'session', handle: 'dev' })
      expect(latest?.messages[1].mentions).toEqual(['test'])
      expect(latest?.messages[1].deliveries[0]?.state).toBe('delivered')
    })

    // Verify private turn from hostTest never leaked into the group transcript
    const afterDevReply = (await service.get(f.workspaceRoot, room.id))!
    expect(afterDevReply.messages.some((m) => m.text.includes('Secret private response'))).toBe(false)
    expect(f.hostBuild.dispatches).toHaveLength(0)

    // Verify @test's single-track envelope includes msg #1 in Unread group context because @test wasn't sent msg #1 earlier!
    expect(f.hostTest.dispatches).toHaveLength(1)
    const testTurnDispatch = f.hostTest.dispatches[0] as { message: { text: string } }
    const parsedForTest = parseGroupSingleTrackEnvelope(testTurnDispatch.message.text)
    expect(parsedForTest).toBeDefined()
    expect(parsedForTest?.seq).toBe(2)
    expect(parsedForTest?.unreadContextBlock).toContain('@dev check which header authMiddleware reads')
    expect(parsedForTest?.currentMessageText).toContain('@test please verify login!')
  })

  it('deduplicates explicit taskcontinuum_group_post tool calls against turn completion and enforces MAX_AGENT_HOPS loop protection', async () => {
    const f = await createMultiSessionGroupFixture()
    const service = f.createService()

    const room = await service.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: 'Loop Guard Room',
      participants: [
        { handle: 'dev', taskId: 'T-0002', target: f.devTarget, label: 'Dev Session' },
        { handle: 'test', taskId: 'T-0003', target: f.testTarget, label: 'Test Session' },
      ],
    })

    // Human starts turn on @dev
    const afterHuman = await service.sendMessage(f.workspaceRoot, {
      groupId: room.id,
      messageId: randomUUID(),
      text: '@dev start ping-pong check',
    })
    const devTurnId = afterHuman.messages[0].deliveries[0].turnId!

    // @dev explicitly calls postToGroup during devTurnId
    const devTools = service.forWorkspaceTools(f.workspaceRoot, {
      target: f.devTarget,
      turnId: devTurnId,
      beforeAccept: async () => {},
    })
    const explicitPost = await devTools.postToGroup({
      groupId: room.id,
      messageId: randomUUID(),
      text: 'Explicit tool update from dev! @test hop 1',
    })
    expect(explicitPost.seq).toBe(2)
    expect(explicitPost.notifiedHandles).toEqual(['test'])

    // Now devTurnId finishes with markdown too — must NOT double-post!
    f.hostDev.action({
      type: 'chat/responsePart',
      turnId: devTurnId,
      part: { id: 'm1', kind: 'markdown', content: 'Done posting to room.' },
    })
    f.hostDev.action({ type: 'chat/turnComplete', turnId: devTurnId, duration: 5 })

    await new Promise((r) => setTimeout(r, 80))
    const checkNoDup = (await service.get(f.workspaceRoot, room.id))!
    expect(checkNoDup.messages).toHaveLength(2)

    // Bounce back and forth until hop reaches GROUP_SESSION_LIMITS.maxAgentHops (4)
    // Current msg #2 is hop=1 (@dev -> @test). Let's bounce hop=2 (@test -> @dev), hop=3 (@dev -> @test), hop=4 (@test -> @dev => PAUSED!)
    await vi.waitFor(async () => {
      const g = (await service.get(f.workspaceRoot, room.id))!
      expect(g.messages[1].deliveries[0].state).toBe('delivered')
    })
    const hop1Turn = (await service.get(f.workspaceRoot, room.id))!.messages[1].deliveries[0].turnId!
    f.hostTest.action({ type: 'chat/responsePart', turnId: hop1Turn, part: { id: 'p', kind: 'markdown', content: '@dev hop 2' } })
    f.hostTest.action({ type: 'chat/turnComplete', turnId: hop1Turn, duration: 2 })

    await vi.waitFor(async () => {
      const g = (await service.get(f.workspaceRoot, room.id))!
      expect(g.messages).toHaveLength(3)
      expect(g.messages[2].hop).toBe(2)
      expect(g.messages[2].deliveries[0].state).toBe('delivered')
    })
    const hop2Turn = (await service.get(f.workspaceRoot, room.id))!.messages[2].deliveries[0].turnId!
    f.hostDev.action({ type: 'chat/responsePart', turnId: hop2Turn, part: { id: 'p', kind: 'markdown', content: '@test hop 3' } })
    f.hostDev.action({ type: 'chat/turnComplete', turnId: hop2Turn, duration: 2 })

    await vi.waitFor(async () => {
      const g = (await service.get(f.workspaceRoot, room.id))!
      expect(g.messages).toHaveLength(4)
      expect(g.messages[3].hop).toBe(3)
      expect(g.messages[3].deliveries[0].state).toBe('delivered')
    })
    const hop3Turn = (await service.get(f.workspaceRoot, room.id))!.messages[3].deliveries[0].turnId!
    const devDispatchesBeforePause = f.hostDev.dispatches.length
    f.hostTest.action({ type: 'chat/responsePart', turnId: hop3Turn, part: { id: 'p', kind: 'markdown', content: '@dev hop 4 should pause' } })
    f.hostTest.action({ type: 'chat/turnComplete', turnId: hop3Turn, duration: 2 })

    await vi.waitFor(async () => {
      const g = (await service.get(f.workspaceRoot, room.id))!
      expect(g.messages).toHaveLength(5)
      expect(g.messages[4].hop).toBe(GROUP_SESSION_LIMITS.maxAgentHops)
      expect(g.messages[4].deliveries[0].state).toBe('paused')
    })
    expect(f.hostDev.dispatches.length).toBe(devDispatchesBeforePause)

    // Operator manually clicks Deliver (`resumeDelivery`) -> resets hop budget and delivers cleanly!
    const pausedMsg = (await service.get(f.workspaceRoot, room.id))!.messages[4]
    const resumed = await service.resumeDelivery(f.workspaceRoot, {
      groupId: room.id,
      messageId: pausedMsg.id,
      handle: 'dev',
    })
    expect(resumed.messages[4].hop).toBe(0)
    expect(resumed.messages[4].deliveries[0].state).toBe('delivered')
    expect(f.hostDev.dispatches.length).toBe(devDispatchesBeforePause + 1)
  })

  it('recovers interrupted queued/dispatching deliveries safely on restart without replaying execution', async () => {
    const f = await createMultiSessionGroupFixture()
    const service1 = f.createService()
    const room = await service1.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: 'Restart Safety Room',
      participants: [{ handle: 'dev', taskId: 'T-0002', target: f.devTarget, label: 'Dev Session' }],
    })
    await service1.close()

    // Simulate interrupted on-disk state with one queued and one dispatching delivery
    const hash = (await import('node:crypto')).createHash('sha256').update(f.canonicalWorkspace).digest('hex')
    const storageFile = join(f.dataDir, 'group-sessions', `${hash}.json`)
    const now = new Date().toISOString()
    await writeFile(storageFile, JSON.stringify({
      schemaVersion: 1,
      groups: [{
        ...room,
        nextSeq: 2,
        messages: [{
          id: randomUUID(),
          seq: 1,
          createdAt: now,
          sender: { kind: 'user', displayName: 'Leon' },
          text: '@dev interrupted turn',
          mentions: ['dev'],
          hop: 0,
          deliveries: [{
            handle: 'dev',
            taskId: 'T-0002',
            target: f.devTarget,
            messageId: randomUUID(),
            state: 'queued',
            updatedAt: now,
          }],
        }],
      }],
    }, null, 2))

    const service2 = f.createService()
    const loaded = (await service2.get(f.workspaceRoot, room.id))!
    expect(loaded.messages[0].deliveries[0].state).toBe('blocked')
    expect(loaded.messages[0].deliveries[0].reason).toContain('restart')
    expect(f.hostDev.dispatches).toHaveLength(0)
  })

  it('lets all sessions listen to unmentioned broadcasts while allowing silent [NO_REPLY] acknowledgement without posting spam', async () => {
    const f = await createMultiSessionGroupFixture()
    const service = f.createService()

    const room = await service.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: 'Runner4 Check Room',
      participants: [
        { handle: 'runner4-session', taskId: 'T-0002', target: f.devTarget, label: 'Runner4 Session' },
        { handle: 'run5-session', taskId: 'T-0003', target: f.testTarget, label: 'Run5 Session' },
      ],
    })

    // Human sends an unmentioned question -> BOTH sessions receive it in listen-optional mode
    const afterBroadcast = await service.sendMessage(f.workspaceRoot, {
      groupId: room.id,
      messageId: randomUUID(),
      text: '谁运行在runner4上?',
    })
    expect(f.hostDev.dispatches).toHaveLength(1)
    expect(f.hostTest.dispatches).toHaveLength(1)

    const devEnvelope = (f.hostDev.dispatches[0] as { message: { text: string } }).message.text
    const testEnvelope = (f.hostTest.dispatches[0] as { message: { text: string } }).message.text
    expect(devEnvelope).toContain('Unmentioned room broadcast — every member session hears this message, and replying is OPTIONAL')
    expect(testEnvelope).toContain('[NO_REPLY]')

    // Run5 Session hears the message, realizes it's on Run5, and finishes Autopilot turn with `**Task completed:**\n\n[NO_REPLY]`
    const run5TurnId = afterBroadcast.messages[0].deliveries.find((d) => d.handle === 'run5-session')!.turnId!
    f.hostTest.action({
      type: 'chat/responsePart',
      turnId: run5TurnId,
      part: { id: 'silent-ack', kind: 'markdown', content: '**Task completed:**\n\n[NO_REPLY]' },
    })
    f.hostTest.action({ type: 'chat/turnComplete', turnId: run5TurnId, duration: 2 })

    // Runner4 Session actively answers (also with Autopilot `Task completed:` prefix stripped cleanly)
    const runner4TurnId = afterBroadcast.messages[0].deliveries.find((d) => d.handle === 'runner4-session')!.turnId!
    f.hostDev.action({
      type: 'chat/responsePart',
      turnId: runner4TurnId,
      part: { id: 'ans', kind: 'markdown', content: '**Task completed:**\n\n是我运行在 Runner4 上。' },
    })
    f.hostDev.action({ type: 'chat/turnComplete', turnId: runner4TurnId, duration: 4 })

    await vi.waitFor(async () => {
      const latest = (await service.get(f.workspaceRoot, room.id))!
      const dRunner4 = latest.messages[0].deliveries.find((d) => d.handle === 'runner4-session')
      const dRun5 = latest.messages[0].deliveries.find((d) => d.handle === 'run5-session')
      expect(dRunner4?.state).toBe('replied')
      expect(dRun5?.state).toBe('listened')
      // Only Runner4's answer appears in the room; Run5's silent [NO_REPLY] is NOT posted!
      expect(latest.messages).toHaveLength(2)
      expect(latest.messages[1].sender).toMatchObject({ kind: 'session', handle: 'runner4-session' })
      expect(latest.messages[1].text).toBe('是我运行在 Runner4 上。')
    })
  })

  it('delivers image-only and text+image messages in Group Sessions with native AHP image attachments to every target member', async () => {
    const f = await createMultiSessionGroupFixture()
    const service = f.createService()
    const validPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jMpoAAAAASUVORK5CYII='

    const room = await service.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: 'UI Screenshot Review',
      participants: [
        { handle: 'dev', taskId: 'T-0002', target: f.devTarget, label: 'Dev Session' },
        { handle: 'test', taskId: 'T-0003', target: f.testTarget, label: 'Test Session' },
      ],
    })

    const imageId = randomUUID()
    const updated = await service.sendMessage(f.workspaceRoot, {
      groupId: room.id,
      messageId: randomUUID(),
      text: '',
      images: [{ id: imageId, name: 'bug-screenshot.png', mimeType: 'image/png', data: validPng }],
    })

    expect(updated.messages).toHaveLength(1)
    expect(updated.messages[0].text).toBe('')
    expect(updated.messages[0].images).toHaveLength(1)
    expect(updated.messages[0].images?.[0].name).toBe('bug-screenshot.png')

    // Both member sessions receive the single-track envelope AND the native embedded image attachment!
    expect(f.hostDev.dispatches).toHaveLength(1)
    expect(f.hostTest.dispatches).toHaveLength(1)
    const devDispatch = f.hostDev.dispatches[0] as { message: { text: string; attachments?: Array<{ label?: string; data?: string }> } }
    expect(devDispatch.message.text).toContain('[Attached 1 image: bug-screenshot.png]')
    expect(devDispatch.message.attachments).toHaveLength(1)
    expect(devDispatch.message.attachments?.[0]).toMatchObject({
      label: 'bug-screenshot.png',
      data: validPng,
    })
  })
})
