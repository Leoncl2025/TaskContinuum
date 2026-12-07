// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentHostConnection } from '../src/main/agentHostConnection'
import { connectLocalAgentHost } from '../src/main/agentHostTransport'
import { newSshKeyPair, openSessionSshBridge, startSessionSshHost } from '../src/main/devTunnel/sessionSsh'
import { deterministicGroupUuid, reconcileGroupHistorySnapshot } from '../src/main/groupSessionHistorySync'
import { GroupSessionService } from '../src/main/groupSessionService'
import { canonicalPolicyRoot } from '../src/main/linkedSessionPolicy'
import { createGroupSessionConfigRecord, resolveGroupSessionConfigs } from '../src/main/remoteConfig/groupSessionRecords'
import { SessionCollaborationService } from '../src/main/sessionCollaborationService'
import * as storageModule from '../src/main/shared/storage'
import { VSCodeDeviceClient } from '../src/main/vscodeDeviceClient'
import { VSCodeDeviceHost } from '../src/main/vscodeDeviceHost'
import { deviceInvitationSchema } from '../src/main/vscodeDeviceProtocol'
import type { DeviceInvitation } from '../src/main/vscodeDeviceProtocol'
import type { WorkspaceTaskMetadata } from '../src/main/workspaceReader'
import { agentHostKey } from '../src/shared/agentHost'
import type { AgentHostTarget } from '../src/shared/agentHost'
import {
  extractGroupMentions,
  formatGroupSingleTrackEnvelope,
  GROUP_SESSION_LIMITS,
  parseGroupSingleTrackEnvelope,
} from '../src/shared/groupSessions'
import type { GroupSessionMessage } from '../src/shared/groupSessions'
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
    agentHosts,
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

  it('rehydrates full Group Session history (prompts, screenshots, listened status, and agent replies) on a second machine from member AHP turns even when the sending machine is offline', async () => {
    const f = await createMultiSessionGroupFixture()
    const computerA = f.createService()
    const validPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jMpoAAAAASUVORK5CYII='

    const room = await computerA.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: '发版Session Group+Codex',
      participants: [
        { handle: 'dev', taskId: 'T-0002', target: f.devTarget, label: 'Dev Session' },
        { handle: 'test', taskId: 'T-0003', target: f.testTarget, label: 'Test Session' },
      ],
    })

    // 1. Computer A sends a room broadcast with an image + text; @dev replies, @test stays silent ([NO_REPLY])
    const sent1 = await computerA.sendMessage(f.workspaceRoot, {
      groupId: room.id,
      messageId: randomUUID(),
      text: '看看最新截图效果如何？',
      images: [{ id: randomUUID(), name: 'ui-preview.png', mimeType: 'image/png', data: validPng }],
      senderDisplayName: 'Liang Chen',
    })
    const devTurn1 = sent1.messages[0].deliveries.find((d) => d.handle === 'dev')!.turnId!
    const testTurn1 = sent1.messages[0].deliveries.find((d) => d.handle === 'test')!.turnId!

    f.hostTest.action({
      type: 'chat/responsePart',
      turnId: testTurn1,
      part: { id: 'silent', kind: 'markdown', content: '[NO_REPLY]' },
    })
    f.hostTest.action({ type: 'chat/turnComplete', turnId: testTurn1, duration: 15 })

    f.hostDev.action({
      type: 'chat/responsePart',
      turnId: devTurn1,
      part: { id: 'r1', kind: 'markdown', content: 'UI 布局已经统一对齐了。' },
    })
    f.hostDev.action({ type: 'chat/turnComplete', turnId: devTurn1, duration: 40 })

    await vi.waitFor(async () => {
      const stateA = (await computerA.get(f.workspaceRoot, room.id))!
      expect(stateA.messages).toHaveLength(2)
    })

    // 2. Computer A sends a targeted follow-up to @test, and @test replies without mentioning anyone
    const sent2 = await computerA.sendMessage(f.workspaceRoot, {
      groupId: room.id,
      messageId: randomUUID(),
      text: '@test 帮忙做一下回归检查',
      senderDisplayName: 'Liang Chen',
    })
    const testTurn2 = sent2.messages[2].deliveries.find((d) => d.handle === 'test')!.turnId!
    f.hostTest.action({
      type: 'chat/responsePart',
      turnId: testTurn2,
      part: { id: 'r2', kind: 'markdown', content: '回归检查全部通过，可以合入。' },
    })
    f.hostTest.action({ type: 'chat/turnComplete', turnId: testTurn2, duration: 50 })

    await vi.waitFor(async () => {
      const stateA = (await computerA.get(f.workspaceRoot, room.id))!
      expect(stateA.messages).toHaveLength(4)
    })

    // 3. Spin up Computer B with a completely separate, empty profile directory (Computer A offline: no peerMessages!)
    const dataDirB = join(f.workspaceRoot, '..', 'profile-computer-b')
    await mkdir(dataDirB, { recursive: true })
    const connectionsB = new Map<string, AgentHostConnection>()
    const endpointByKey = new Map([
      [agentHostKey(f.devTarget), f.hostDev.endpoint],
      [agentHostKey(f.testTarget), f.hostTest.endpoint],
      [agentHostKey(f.buildTarget), f.hostBuild.endpoint],
    ])
    const agentHostsB = {
      authorize: vi.fn(async () => {}),
      connection: async (_wsRoot: string, target: AgentHostTarget) => {
        const key = agentHostKey(target)
        let conn = connectionsB.get(key)
        if (!conn) {
          conn = new AgentHostConnection(
            target,
            join(dataDirB, `conn-${connectionsB.size}`),
            (signal) => connectLocalAgentHost(endpointByKey.get(key)!, signal),
            true,
          )
          connectionsB.set(key, conn)
          cleanups.push(() => conn!.close())
        }
        return conn
      },
    }
    const collabB = new SessionCollaborationService({
      directory: dataDirB,
      agentHosts: {
        ...agentHostsB,
        hasConsent: async () => true,
        local: { list: async () => ({ sessions: [], warnings: [] }) },
      },
      devices: { list: async () => [] },
      identity: async () => ({ clientId: randomUUID(), machineName: 'Laptop-B', username: 'liang', displayName: 'Liang Chen' }),
    })
    cleanups.push(() => collabB.close())

    const computerB = new GroupSessionService({
      directory: dataDirB,
      collaboration: collabB,
      agentHosts: agentHostsB,
      identity: async () => ({ clientId: randomUUID(), machineName: 'Laptop-B', username: 'liang', displayName: 'Liang Chen' }),
    })
    cleanups.push(() => computerB.close())

    // Computer B receives ONLY the Git-synced group config (0 local messages initially)
    await computerB.applySyncedConfigs(f.workspaceRoot, {
      active: {
        [room.id]: {
          groupId: room.id,
          taskId: room.taskId,
          title: room.title,
          createdAt: room.createdAt,
          updatedAt: room.updatedAt,
          participants: room.participants.map((p) => ({
            handle: p.handle,
            taskId: p.taskId,
            target: p.target,
            labelSnapshot: p.labelSnapshot,
          })),
        },
      },
      deleted: new Set(),
      heads: {},
      records: [],
    })

    const recovered = (await computerB.syncHistory(f.workspaceRoot, room.id))!
    expect(recovered.messages).toHaveLength(4)
    expect(recovered.messages[0]).toMatchObject({
      seq: 1,
      sender: { kind: 'user', displayName: 'Liang Chen' },
      text: '看看最新截图效果如何？',
    })
    expect(recovered.messages[0].images).toHaveLength(1)
    expect(recovered.messages[0].images?.[0]).toMatchObject({
      name: 'ui-preview.png',
      data: validPng,
    })
    expect(recovered.messages[0].deliveries.find((d) => d.handle === 'dev')?.state).toBe('replied')
    expect(recovered.messages[0].deliveries.find((d) => d.handle === 'test')?.state).toBe('listened')

    expect(recovered.messages[1]).toMatchObject({
      seq: 2,
      sender: { kind: 'session', handle: 'dev' },
      text: 'UI 布局已经统一对齐了。',
    })
    expect(recovered.messages[2]).toMatchObject({
      seq: 3,
      sender: { kind: 'user', displayName: 'Liang Chen' },
      text: '@test 帮忙做一下回归检查',
    })
    expect(recovered.messages[3]).toMatchObject({
      seq: 4,
      sender: { kind: 'session', handle: 'test' },
      text: '回归检查全部通过，可以合入。',
    })

    // Syncing chat history must NOT enqueue spurious Git config mutations
    const pendingGitMutations = await computerB.collectConfigMutationsForSync(f.workspaceRoot, new Set([room.id]))
    expect(pendingGitMutations).toHaveLength(0)
  })

  it('syncs canonical Group Session messages over paired VSCodeDeviceHost <-> VSCodeDeviceClient tunnel and upgrades Layer 1 entries without duplicates', async () => {
    const f = await createMultiSessionGroupFixture()
    const protector = {
      available: () => true,
      encrypt: (value: string) => Buffer.from(value),
      decrypt: (value: Buffer) => value.toString(),
    }

    const computerA = f.createService()
    const room = await computerA.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: 'Cross-Device Tunnel Room',
      participants: [
        { handle: 'dev', taskId: 'T-0002', target: f.devTarget, label: 'Dev Session' },
      ],
    })
    const msgIdA = randomUUID()
    const sentA = await computerA.sendMessage(f.workspaceRoot, {
      groupId: room.id,
      messageId: msgIdA,
      text: '@dev deploy canary',
      senderDisplayName: 'Liang Chen',
    })
    const turnId = sentA.messages[0].deliveries[0].turnId!
    f.hostDev.action({
      type: 'chat/responsePart',
      turnId,
      part: { id: 'p1', kind: 'markdown', content: 'Canary deployed successfully.' },
    })
    f.hostDev.action({ type: 'chat/turnComplete', turnId, duration: 25 })
    await vi.waitFor(async () => {
      expect((await computerA.get(f.workspaceRoot, room.id))!.messages).toHaveLength(2)
    })

    // Set up Computer A's VSCodeDeviceHost serving readMessagesForPeer over an authenticated SSH bridge
    const hostDirA = join(f.workspaceRoot, '..', 'device-host-a')
    const clientDirB = join(f.workspaceRoot, '..', 'device-client-b')
    const dataDirB = join(f.workspaceRoot, '..', 'group-data-b')
    await Promise.all([
      mkdir(hostDirA, { recursive: true }),
      mkdir(clientDirB, { recursive: true }),
      mkdir(dataDirB, { recursive: true }),
    ])

    const deviceHostA = new VSCodeDeviceHost(hostDirA, protector)
    cleanups.push(() => deviceHostA.close())
    deviceHostA.setGroupSessionReader((wsRoot, groupId) => computerA.readMessagesForPeer(wsRoot, groupId))

    const clientKeyB = newSshKeyPair()
    const participantB = { clientId: randomUUID(), username: 'liang', machineName: 'Desktop-B' }
    const pair = await deviceHostA.pair(participantB, clientKeyB.publicKey)
    await deviceHostA.setWorkspace(pair.id, f.workspaceRoot, true)
    const hostPort = await deviceHostA.start()
    const ssh = await startSessionSshHost(newSshKeyPair())
    cleanups.push(() => ssh.close())
    ssh.allow(pair.id, clientKeyB.publicKey, hostPort, pair.expiresAt)

    const invitation = deviceInvitationSchema.parse({
      schemaVersion: 2,
      provider: 'vscode-copilot-device',
      id: pair.id,
      ownerId: await deviceHostA.ownerId(),
      ownerClientId: f.devTarget.owner.clientId,
      machineName: f.devTarget.owner.machineName,
      participant: participantB,
      token: pair.token,
      expiresAt: pair.expiresAt,
      port: hostPort,
      devTunnel: {
        kind: 'dev-tunnel',
        tunnelId: `taskcontinuum-${'b'.repeat(32)}.jpe1`,
        sshPort: ssh.port,
        hostPublicKey: ssh.publicKey,
        clientPublicKey: clientKeyB.publicKey,
      },
    })

    const deviceClientB = new VSCodeDeviceClient(
      clientDirB,
      protector,
      (inv: DeviceInvitation, signal: AbortSignal) => openSessionSshBridge(createConnection(ssh.port, '127.0.0.1'), {
        key: clientKeyB,
        hostPublicKey: inv.devTunnel.hostPublicKey,
        grantId: inv.id,
        targetPort: inv.port,
        signal,
      }),
      async () => {},
    )
    cleanups.push(() => deviceClientB.close())
    await deviceClientB.import(f.workspaceRoot, invitation, true)

    let peerTunnelOnline = false
    const collabB = new SessionCollaborationService({
      directory: dataDirB,
      agentHosts: f.agentHosts,
      devices: { list: async () => [] },
      identity: async () => participantB,
    })
    cleanups.push(() => collabB.close())

    const computerB = new GroupSessionService({
      directory: dataDirB,
      collaboration: collabB,
      agentHosts: f.agentHosts,
      identity: async () => participantB,
      peerMessages: async (wsRoot, groupId) => peerTunnelOnline
        ? deviceClientB.fetchGroupSessionMessages(wsRoot, groupId)
        : [],
    })
    cleanups.push(() => computerB.close())

    await computerB.applySyncedConfigs(f.workspaceRoot, {
      active: {
        [room.id]: {
          groupId: room.id,
          taskId: room.taskId,
          title: room.title,
          createdAt: room.createdAt,
          updatedAt: room.updatedAt,
          participants: room.participants.map((p) => ({
            handle: p.handle,
            taskId: p.taskId,
            target: p.target,
            labelSnapshot: p.labelSnapshot,
          })),
        },
      },
      deleted: new Set(),
      heads: {},
      records: [],
    })

    // First sync with peer tunnel offline -> Layer 1 hydrates 2 messages from @dev's AHP turns
    const layer1Only = (await computerB.syncHistory(f.workspaceRoot, room.id))!
    expect(layer1Only.messages).toHaveLength(2)

    // Now peer tunnel comes online -> Layer 2 syncs Computer A's canonical messages and upgrades the prompt UUID in-place without duplicating!
    peerTunnelOnline = true
    const upgraded = (await computerB.syncHistory(f.workspaceRoot, room.id))!
    expect(upgraded.messages).toHaveLength(2)
    expect(upgraded.messages[0].id).toBe(msgIdA)
    expect(upgraded.messages[0].sender).toMatchObject({
      kind: 'user',
      displayName: 'Liang Chen',
      machineName: 'Studio-Local',
    })
    expect(upgraded.messages[1].text).toBe('Canary deployed successfully.')
  })

  it('broadcasts simultaneously to 6+ members without hitting a 4-slot BUSY ceiling and enforces strict <= 12,000-char envelope bounds', async () => {
    const f = await createMultiSessionGroupFixture()
    const extraHosts = await Promise.all([
      startAgentHostFixture(undefined, '1.0.0'),
      startAgentHostFixture(undefined, '1.0.0'),
      startAgentHostFixture(undefined, '1.0.0'),
    ])
    for (const h of extraHosts) cleanups.push(() => h.close())

    const allHosts = [f.hostDev, f.hostTest, f.hostBuild, ...extraHosts]
    const allTargets: AgentHostTarget[] = allHosts.map((h) => ({
      sessionId: h.sessionId,
      chatId: h.chatId,
      owner: { clientId: f.owner.clientId, machineName: f.owner.machineName },
    }))
    const endpointMap = new Map(allTargets.map((t, idx) => [agentHostKey(t), allHosts[idx].endpoint]))
    const conns = new Map<string, AgentHostConnection>()
    const sixAgentHosts = {
      authorize: async () => {},
      connection: async (_wsRoot: string, target: AgentHostTarget) => {
        const k = agentHostKey(target)
        let c = conns.get(k)
        if (!c) {
          c = new AgentHostConnection(target, join(f.dataDir, `six-${conns.size}`), (s) => connectLocalAgentHost(endpointMap.get(k)!, s), true)
          conns.set(k, c)
          cleanups.push(() => c!.close())
        }
        return c
      },
      hasConsent: async () => true,
      local: { list: async () => ({ sessions: [], warnings: [] }) },
    }
    const linksSnapshot: SessionLinksSnapshot = {
      document: {
        schemaVersion: '2.1',
        bindings: {
          'T-0002': allTargets.map((t) => ({ ...t, provider: 'agent-host' as const })),
        },
      },
      revision: 'b'.repeat(64),
      localOwner: { clientId: f.owner.clientId, machineName: f.owner.machineName },
    }
    const collab = new SessionCollaborationService({
      directory: join(f.dataDir, 'six-collab'),
      agentHosts: sixAgentHosts,
      devices: { list: async () => [] },
      identity: async () => f.owner,
      readLinks: async () => structuredClone(linksSnapshot),
      readWorkspace: async () => ({ tasks: [{ id: 'T-0002', title: 'Release', parentId: undefined }] }),
    })
    cleanups.push(() => collab.close())
    const svc = new GroupSessionService({
      directory: join(f.dataDir, 'six-group'),
      collaboration: collab,
      agentHosts: sixAgentHosts,
      identity: async () => f.owner,
      readLinks: async () => structuredClone(linksSnapshot),
      readWorkspace: async () => ({ tasks: [{ id: 'T-0002', title: 'Release', parentId: undefined }] }),
    })
    cleanups.push(() => svc.close())

    const room = await svc.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: '6-Member Broadcast Room',
      participants: allTargets.map((target, idx) => ({
        handle: `m${idx + 1}`,
        taskId: 'T-0002',
        target,
        label: `Member ${idx + 1}`,
      })),
    })

    // Send a broadcast to all 6 members simultaneously -> ALL 6 must deliver cleanly without #5/#6 failing BUSY!
    const sent = await svc.sendMessage(f.workspaceRoot, {
      groupId: room.id,
      messageId: randomUUID(),
      text: 'hello all six sessions',
    })
    expect(sent.messages[0].deliveries).toHaveLength(6)
    expect(sent.messages[0].deliveries.every((d) => d.state === 'delivered')).toBe(true)

    // Verify envelope budget: 10 prior context messages of 1,200 chars + a 1,500-char current message stays <= 12,000 chars!
    const hugeEnvelope = formatGroupSingleTrackEnvelope({
      group: room,
      recipient: room.participants[0],
      unreadContext: Array.from({ length: 10 }, (_, idx) => ({
        seq: idx + 1,
        sender: { kind: 'user' as const, displayName: 'Leon' },
        text: 'x'.repeat(1_200),
      })),
      currentMessage: {
        seq: 11,
        sender: { kind: 'user', displayName: 'Leon' },
        text: 'y'.repeat(1_500),
      },
      replyOptional: true,
    })
    expect(hugeEnvelope.length).toBeLessThanOrEqual(12_000)
  })

  it('prevents Retry from sending to a replaced @handle session and avoids duplicate execution when an uncertain turn already completed', async () => {
    const f = await createMultiSessionGroupFixture()
    const svc1 = f.createService()
    const room = await svc1.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: 'Safe Retry Room',
      participants: [{ handle: 'dev', taskId: 'T-0002', target: f.devTarget, label: 'Dev Session' }],
    })

    // Simulate a delivery that actually completed on hostDev while local group record crashed in 'dispatching' state
    const existingDeliveryId = randomUUID()
    const envelopeText = formatGroupSingleTrackEnvelope({
      group: room,
      recipient: room.participants[0],
      unreadContext: [],
      currentMessage: { seq: 1, sender: { kind: 'user', displayName: 'Leon' }, text: '@dev run migration' },
    })
    f.hostDev.action({
      type: 'chat/turnStarted',
      turnId: existingDeliveryId,
      startedAt: new Date().toISOString(),
      message: { text: envelopeText, origin: { kind: 'user' as never } },
    })
    f.hostDev.action({
      type: 'chat/responsePart',
      turnId: existingDeliveryId,
      part: { id: 'done', kind: 'markdown', content: 'Migration completed once.' },
    })
    f.hostDev.action({ type: 'chat/turnComplete', turnId: existingDeliveryId, duration: 10 })
    await svc1.close()

    const hash = (await import('node:crypto')).createHash('sha256').update(f.canonicalWorkspace).digest('hex')
    const storageFile = join(f.dataDir, 'group-sessions', `${hash}.json`)
    const msgId = randomUUID()
    const now = new Date().toISOString()
    await writeFile(storageFile, JSON.stringify({
      schemaVersion: 1,
      groups: [{
        ...room,
        nextSeq: 2,
        messages: [{
          id: msgId,
          seq: 1,
          createdAt: now,
          sender: { kind: 'user', displayName: 'Leon' },
          text: '@dev run migration',
          mentions: ['dev'],
          hop: 0,
          deliveries: [{
            handle: 'dev',
            taskId: 'T-0002',
            target: f.devTarget,
            messageId: existingDeliveryId,
            state: 'dispatching',
            updatedAt: now,
          }],
        }],
      }],
    }, null, 2))

    const svc2 = f.createService()
    const recovered = (await svc2.get(f.workspaceRoot, room.id))!
    expect(recovered.messages[0].deliveries[0].state).toBe('uncertain')

    const dispatchesBeforeRetry = f.hostDev.dispatches.length
    const afterRetry = await svc2.resumeDelivery(f.workspaceRoot, {
      groupId: room.id,
      messageId: msgId,
      handle: 'dev',
    })
    // Adopts the already-completed turn and mirrors its reply WITHOUT dispatching a duplicate turn!
    expect(f.hostDev.dispatches.length).toBe(dispatchesBeforeRetry)
    expect(afterRetry.messages[0].deliveries[0].state).toBe('replied')
    expect(afterRetry.messages).toHaveLength(2)
    expect(afterRetry.messages[1].text).toBe('Migration completed once.')

    // Now test replaced @handle protection on a genuinely failed delivery
    const failedMsgId = randomUUID()
    await svc2.close()
    await writeFile(storageFile, JSON.stringify({
      schemaVersion: 1,
      groups: [{
        ...room,
        nextSeq: 2,
        messages: [{
          id: failedMsgId,
          seq: 1,
          createdAt: now,
          sender: { kind: 'user', displayName: 'Leon' },
          text: '@dev check old session',
          mentions: ['dev'],
          hop: 0,
          deliveries: [{
            handle: 'dev',
            taskId: 'T-0002',
            target: f.devTarget,
            messageId: randomUUID(),
            state: 'failed',
            reason: 'Offline',
            updatedAt: now,
          }],
        }],
      }],
    }, null, 2))

    const svc3 = f.createService()
    // Replace @dev with buildTarget under the SAME handle '@dev'
    await svc3.updateParticipants(f.workspaceRoot, {
      groupId: room.id,
      participants: [{ handle: 'dev', taskId: 'T-0002', target: f.buildTarget, label: 'Build Session' }],
    })
    await expect(svc3.resumeDelivery(f.workspaceRoot, {
      groupId: room.id,
      messageId: failedMsgId,
      handle: 'dev',
    })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(f.hostBuild.dispatches).toHaveLength(0)
  })

  it('enforces tombstone-wins over offline renames, ignores stale config pulls, and rolls back memory on disk write failure', async () => {
    const f = await createMultiSessionGroupFixture()
    const svc = f.createService()
    const room = await svc.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: 'Original Title',
      participants: [{ handle: 'dev', taskId: 'T-0002', target: f.devTarget, label: 'Dev' }],
    })
    await svc.acknowledgeConfigMutations(
      f.workspaceRoot,
      (await svc.collectConfigMutationsForSync(f.workspaceRoot, new Set([room.id]))).map((m) => m.mutationId),
    )

    // 1. Stale config pull with older updatedAt does NOT overwrite newer local rename
    const renamed = await svc.rename(f.workspaceRoot, { groupId: room.id, title: 'Newer Local Title' })
    await svc.acknowledgeConfigMutations(
      f.workspaceRoot,
      (await svc.collectConfigMutationsForSync(f.workspaceRoot, new Set([room.id]))).map((m) => m.mutationId),
    )
    const staleChanged = await svc.applySyncedConfigs(f.workspaceRoot, {
      active: {
        [room.id]: {
          groupId: room.id,
          taskId: room.taskId,
          title: 'Stale Old Title',
          createdAt: room.createdAt,
          updatedAt: new Date(Date.parse(renamed.updatedAt) - 60_000).toISOString(),
          participants: room.participants.map((p) => ({
            handle: p.handle,
            taskId: p.taskId,
            target: p.target,
            labelSnapshot: p.labelSnapshot,
          })),
        },
      },
      deleted: new Set(),
      heads: {},
      records: [],
    })
    expect(staleChanged).toBe(false)
    expect((await svc.get(f.workspaceRoot, room.id))?.title).toBe('Newer Local Title')

    // 2. Disk write failure during delete rolls back both state.groups and state.pendingConfigMutations!
    const writeSpy = vi.spyOn(storageModule, 'writeTextAtomic').mockRejectedValueOnce(new Error('ENOSPC: disk full'))
    await expect(svc.delete(f.workspaceRoot, room.id)).rejects.toThrow('ENOSPC')
    writeSpy.mockRestore()
    expect(await svc.get(f.workspaceRoot, room.id)).not.toBeNull()
    expect(await svc.collectConfigMutationsForSync(f.workspaceRoot, new Set([room.id]))).toHaveLength(0)

    // 3. Tombstone-wins in resolveGroupSessionConfigs: concurrent offline rename (later timestamp!) never resurrects a deleted room
    const keyPair = newSshKeyPair()
    const ssh2 = await import('ssh2')
    const parsedKey = ssh2.default.utils.parseKey(keyPair.privateKey)
    if (parsedKey instanceof Error || Array.isArray(parsedKey)) throw new Error('Bad key')
    const sign = (bytes: Buffer) => {
      const sig = parsedKey.sign(bytes)
      if (sig instanceof Error) throw sig
      return sig
    }
    const { sshFingerprint } = await import('../src/main/devTunnel/protocol')
    const wsId = randomUUID()
    const actor = { deviceId: f.owner.clientId, keyId: sshFingerprint(keyPair.publicKey) }
    const deleteRec = await createGroupSessionConfigRecord({
      workspaceId: wsId,
      actor,
      actorPublicKey: keyPair.publicKey,
      createdAt: '2026-12-06T10:00:00.000Z',
      payload: { action: 'delete', groupId: room.id },
    }, sign)
    const laterOfflineRenameRec = await createGroupSessionConfigRecord({
      workspaceId: wsId,
      actor,
      actorPublicKey: keyPair.publicKey,
      createdAt: '2026-12-06T10:05:00.000Z',
      payload: {
        action: 'set',
        groupId: room.id,
        taskId: room.taskId,
        title: 'Offline Resurrection Attempt',
        groupCreatedAt: room.createdAt,
        groupUpdatedAt: '2026-12-06T10:05:00.000Z',
        participants: [{ handle: 'dev', taskId: 'T-0002', target: f.devTarget, labelSnapshot: 'Dev' }],
      },
    }, sign)

    const resolved = await resolveGroupSessionConfigs([deleteRec, laterOfflineRenameRec], {
      workspaceId: wsId,
      trustedKey: () => keyPair.publicKey,
    })
    expect(resolved.deleted.has(room.id)).toBe(true)
    expect(resolved.active[room.id]).toBeUndefined()
  })

  it('verifies earlier Native history pages on uncertain Retry without re-sending, and preserves original delivery ID when host is unreachable', async () => {
    const f = await createMultiSessionGroupFixture()
    const svc1 = f.createService()
    const room = await svc1.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: 'Paged History Retry Room',
      participants: [{ handle: 'dev', taskId: 'T-0002', target: f.devTarget, label: 'Dev Session' }],
    })
    await svc1.close()

    // 1. Place the completed delivery turn on an EARLIER Native history page (pushed out of page 1 by later turns)
    const olderDeliveryId = randomUUID()
    const msgId = randomUUID()
    const envelopeText = formatGroupSingleTrackEnvelope({
      group: room,
      recipient: room.participants[0],
      unreadContext: [],
      currentMessage: { id: msgId, seq: 1, sender: { kind: 'user', displayName: 'Leon' }, text: '@dev execute once' },
    })
    f.hostDev.action({
      type: 'chat/turnStarted',
      turnId: olderDeliveryId,
      startedAt: '2026-12-06T10:00:00.000Z',
      message: { text: envelopeText, origin: { kind: 'user' as never } },
    })
    f.hostDev.action({
      type: 'chat/responsePart',
      turnId: olderDeliveryId,
      part: { id: 'older-ans', kind: 'markdown', content: 'Executed on older page.' },
    })
    f.hostDev.action({ type: 'chat/turnComplete', turnId: olderDeliveryId, duration: 15 })

    // Add 3 unrelated turns and window page 1 down to ONLY the last 1 turn so olderDeliveryId is ONLY on an older page!
    for (let i = 0; i < 3; i++) {
      const fillerId = randomUUID()
      f.hostDev.action({
        type: 'chat/turnStarted',
        turnId: fillerId,
        startedAt: `2026-12-06T10:0${i + 1}:00.000Z`,
        message: { text: `Unrelated 1-on-1 turn ${i}`, origin: { kind: 'user' as never } },
      })
      f.hostDev.action({ type: 'chat/turnComplete', turnId: fillerId, duration: 5 })
    }
    f.hostDev.historyWindow(1, 5)

    const hash = (await import('node:crypto')).createHash('sha256').update(f.canonicalWorkspace).digest('hex')
    const storageFile = join(f.dataDir, 'group-sessions', `${hash}.json`)
    const now = new Date().toISOString()
    await writeFile(storageFile, JSON.stringify({
      schemaVersion: 1,
      groups: [{
        ...room,
        nextSeq: 2,
        messages: [{
          id: msgId,
          seq: 1,
          createdAt: now,
          sender: { kind: 'user', displayName: 'Leon' },
          text: '@dev execute once',
          mentions: ['dev'],
          hop: 0,
          deliveries: [{
            handle: 'dev',
            taskId: 'T-0002',
            target: f.devTarget,
            messageId: olderDeliveryId,
            state: 'dispatching',
            updatedAt: now,
          }],
        }],
      }],
    }, null, 2))

    // Use a fresh profile/connection pool so page 1 genuinely lacks olderDeliveryId until containsTurn fetches earlier pages!
    const freshDataDir = join(f.workspaceRoot, '..', 'paged-retry-profile')
    await mkdir(join(freshDataDir, 'group-sessions'), { recursive: true })
    await writeFile(join(freshDataDir, 'group-sessions', `${hash}.json`), await (await import('node:fs/promises')).readFile(storageFile, 'utf8'))

    let allowConnect = true
    const freshConns = new Map<string, AgentHostConnection>()
    const freshAgentHosts = {
      authorize: async () => {},
      connection: async (_wsRoot: string, target: AgentHostTarget) => {
        if (!allowConnect) throw new Error('Host temporarily unreachable')
        const k = agentHostKey(target)
        let c = freshConns.get(k)
        if (!c) {
          c = new AgentHostConnection(target, join(freshDataDir, `conn-${freshConns.size}`), (s) => connectLocalAgentHost(f.hostDev.endpoint, s), true)
          freshConns.set(k, c)
          cleanups.push(() => c!.close())
        }
        return c
      },
      hasConsent: async () => true,
      local: { list: async () => ({ sessions: [], warnings: [] }) },
    }
    const freshCollab = new SessionCollaborationService({
      directory: freshDataDir,
      agentHosts: freshAgentHosts,
      devices: { list: async () => [] },
      identity: async () => f.owner,
    })
    cleanups.push(() => freshCollab.close())
    const svc2 = new GroupSessionService({
      directory: freshDataDir,
      collaboration: freshCollab,
      agentHosts: freshAgentHosts,
      identity: async () => f.owner,
    })
    cleanups.push(() => svc2.close())

    // Case A: While host is unreachable, Retry on an uncertain delivery MUST refuse to mint a new UUID or re-send!
    allowConnect = false
    await expect(svc2.resumeDelivery(f.workspaceRoot, {
      groupId: room.id,
      messageId: msgId,
      handle: 'dev',
    })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect((await svc2.get(f.workspaceRoot, room.id))!.messages[0].deliveries[0].messageId).toBe(olderDeliveryId)
    expect(f.hostDev.dispatches).toHaveLength(0)

    // Case B: Once host is reachable, Retry pages back through Native history, finds olderDeliveryId, adopts reply, and sends 0 turns!
    allowConnect = true
    const adopted = await svc2.resumeDelivery(f.workspaceRoot, {
      groupId: room.id,
      messageId: msgId,
      handle: 'dev',
    })
    expect(f.hostDev.dispatches).toHaveLength(0)
    expect(adopted.messages[0].deliveries[0].state).toBe('replied')
    expect(adopted.messages[0].deliveries[0].messageId).toBe(olderDeliveryId)
    expect(adopted.messages[1].text).toBe('Executed on older page.')
  })

  it('converges remote group rename even after local chat activity advances updatedAt, and caps seed queue at 512', async () => {
    const f = await createMultiSessionGroupFixture()
    let currentTime = Date.parse('2026-12-06T12:00:00.000Z')
    const svc = new GroupSessionService({
      directory: join(f.dataDir, 'config-vs-chat'),
      collaboration: new SessionCollaborationService({
        directory: join(f.dataDir, 'config-vs-chat-collab'),
        agentHosts: f.agentHosts,
        devices: { list: async () => [] },
        identity: async () => f.owner,
        readLinks: async () => ({
          document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ ...f.devTarget, provider: 'agent-host' }] } },
          revision: 'c'.repeat(64),
          localOwner: { clientId: f.owner.clientId, machineName: f.owner.machineName },
        }),
        readWorkspace: async () => ({ tasks: [{ id: 'T-0002', title: 'Auth API', parentId: undefined }] }),
      }),
      agentHosts: f.agentHosts,
      identity: async () => f.owner,
      readLinks: async () => ({
        document: { schemaVersion: '2.1', bindings: { 'T-0002': [{ ...f.devTarget, provider: 'agent-host' }] } },
        revision: 'c'.repeat(64),
        localOwner: { clientId: f.owner.clientId, machineName: f.owner.machineName },
      }),
      readWorkspace: async () => ({ tasks: [{ id: 'T-0002', title: 'Auth API', parentId: undefined }] }),
      now: () => currentTime,
    })
    cleanups.push(() => svc.close())

    const room = await svc.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: 'Initial Title',
      participants: [{ handle: 'dev', taskId: 'T-0002', target: f.devTarget, label: 'Dev' }],
    })
    const initialMuts = await svc.collectConfigMutationsForSync(f.workspaceRoot, new Set([room.id]))
    await svc.acknowledgeConfigMutations(f.workspaceRoot, initialMuts.map((m) => m.mutationId))

    // Device A renamed at T0 + 10s, while local Device B sent a chat message at T0 + 60s (advancing group.updatedAt > rename time!)
    const remoteRenameTime = new Date(currentTime + 10_000).toISOString()
    currentTime += 60_000
    await svc.sendMessage(f.workspaceRoot, {
      groupId: room.id,
      messageId: randomUUID(),
      text: '@dev local message before git pull',
    })

    const applied = await svc.applySyncedConfigs(f.workspaceRoot, {
      active: {
        [room.id]: {
          groupId: room.id,
          taskId: room.taskId,
          title: 'Remote Winner Title',
          createdAt: room.createdAt,
          updatedAt: remoteRenameTime,
          participants: room.participants.map((p) => ({
            handle: p.handle,
            taskId: p.taskId,
            target: p.target,
            labelSnapshot: p.labelSnapshot,
          })),
        },
      },
      deleted: new Set(),
      heads: {},
      records: [],
    })
    expect(applied).toBe(true)
    const converged = (await svc.get(f.workspaceRoot, room.id))!
    expect(converged.title).toBe('Remote Winner Title')
    expect(converged.messages).toHaveLength(1)

    // P3 counterexample: 512 existing pending mutations + 1 unseeded group must NOT produce an unreadable 513-item file on restart!
    await svc.close()
    const hash = (await import('node:crypto')).createHash('sha256').update(f.canonicalWorkspace).digest('hex')
    const storageFile = join(f.dataDir, 'config-vs-chat', 'group-sessions', `${hash}.json`)
    const fullQueue = Array.from({ length: 512 }, () => ({
      mutationId: randomUUID(),
      queuedAt: new Date(currentTime).toISOString(),
      action: 'delete' as const,
      groupId: `room:${randomUUID()}` as const,
    }))
    await writeFile(storageFile, JSON.stringify({
      schemaVersion: 1,
      groups: [converged],
      pendingConfigMutations: fullQueue,
    }, null, 2))

    const svcReopened1 = new GroupSessionService({
      directory: join(f.dataDir, 'config-vs-chat'),
      collaboration: f.createService()['deps'].collaboration,
      agentHosts: f.agentHosts,
      identity: async () => f.owner,
    })
    cleanups.push(() => svcReopened1.close())
    const collected = await svcReopened1.collectConfigMutationsForSync(f.workspaceRoot, new Set())
    expect(collected.length).toBeLessThanOrEqual(512)
    await svcReopened1.close()

    const svcReopened2 = new GroupSessionService({
      directory: join(f.dataDir, 'config-vs-chat'),
      collaboration: f.createService()['deps'].collaboration,
      agentHosts: f.agentHosts,
      identity: async () => f.owner,
    })
    cleanups.push(() => svcReopened2.close())
    expect((await svcReopened2.get(f.workspaceRoot, room.id))?.title).toBe('Remote Winner Title')
  })

  it('preserves two distinct offline seq=1 messages by ID during Native rehydration, never truncates 10,000-char 16-member messages, and transfers 3 MiB PNGs over peer sync', async () => {
    const f = await createMultiSessionGroupFixture()

    // 1. P2 #4: 16 participants with 200-char labels + 10,000-char input -> 0 chars truncated and total envelope <= 12,000!
    const sixteenMembers = Array.from({ length: 16 }, (_, idx) => ({
      handle: `member-handle-${String(idx + 1).padStart(2, '0')}`,
      taskId: 'T-0002',
      target: f.devTarget,
      labelSnapshot: `Very Long Descriptive Session Label ${idx + 1} `.repeat(6).slice(0, 200),
      lastDeliveredSeq: 0,
    }))
    const tenKBody = `${'A'.repeat(9_990)}END_MARKER`
    expect(tenKBody).toHaveLength(10_000)
    const maxEnvelope = formatGroupSingleTrackEnvelope({
      group: {
        id: `room:${randomUUID()}`,
        taskId: 'T-0002',
        title: 'X'.repeat(80),
        participants: sixteenMembers,
      },
      recipient: sixteenMembers[0],
      unreadContext: [],
      currentMessage: {
        id: randomUUID(),
        seq: 1,
        sender: { kind: 'user', displayName: 'Leon' },
        text: tenKBody,
      },
      replyOptional: true,
    })
    expect(maxEnvelope.length).toBeLessThanOrEqual(12_000)
    const parsedMax = parseGroupSingleTrackEnvelope(maxEnvelope)!
    expect(parsedMax.currentMessageText).toBe(tenKBody)
    expect(parsedMax.currentMessageText.endsWith('END_MARKER')).toBe(true)

    // 2. P2 #3: Desktop A and Desktop B both send distinct messages at local seq = 1 into Native hostDev;
    //    Desktop C (without peer sync) recovers BOTH messages by stable ID and stays idempotent across repeated syncs!
    const groupId = `room:${randomUUID()}` as const
    const msgIdDesktopA = randomUUID()
    const msgIdDesktopB = randomUUID()
    const participantDev = {
      handle: 'dev',
      taskId: 'T-0002',
      target: f.devTarget,
      labelSnapshot: 'Dev Session',
      lastDeliveredSeq: 0,
    }
    const envDesktopA = formatGroupSingleTrackEnvelope({
      group: { id: groupId, taskId: 'T-0002', title: 'Dual Seq=1 Room', participants: [participantDev] },
      recipient: participantDev,
      unreadContext: [],
      currentMessage: { id: msgIdDesktopA, seq: 1, sender: { kind: 'user', displayName: 'Leon' }, text: 'Message from Desktop A' },
    })
    const envDesktopB = formatGroupSingleTrackEnvelope({
      group: { id: groupId, taskId: 'T-0002', title: 'Dual Seq=1 Room', participants: [participantDev] },
      recipient: participantDev,
      unreadContext: [],
      currentMessage: { id: msgIdDesktopB, seq: 1, sender: { kind: 'user', displayName: 'Leon' }, text: 'Message from Desktop B' },
    })
    const turnA = randomUUID()
    const turnB = randomUUID()
    f.hostDev.action({
      type: 'chat/turnStarted',
      turnId: turnA,
      startedAt: '2026-12-06T11:00:00.000Z',
      message: { text: envDesktopA, origin: { kind: 'user' as never } },
    })
    f.hostDev.action({ type: 'chat/turnComplete', turnId: turnA, duration: 5 })
    f.hostDev.action({
      type: 'chat/turnStarted',
      turnId: turnB,
      startedAt: '2026-12-06T11:00:10.000Z',
      message: { text: envDesktopB, origin: { kind: 'user' as never } },
    })
    f.hostDev.action({ type: 'chat/turnComplete', turnId: turnB, duration: 5 })

    const desktopCDir = join(f.workspaceRoot, '..', 'desktop-c-dual-seq')
    await mkdir(desktopCDir, { recursive: true })
    const desktopC = new GroupSessionService({
      directory: desktopCDir,
      collaboration: f.createService()['deps'].collaboration,
      agentHosts: f.agentHosts,
      identity: async () => f.owner,
    })
    cleanups.push(() => desktopC.close())
    await desktopC.applySyncedConfigs(f.workspaceRoot, {
      active: {
        [groupId]: {
          groupId,
          taskId: 'T-0002',
          title: 'Dual Seq=1 Room',
          createdAt: '2026-12-06T10:59:00.000Z',
          updatedAt: '2026-12-06T10:59:00.000Z',
          participants: [{ handle: 'dev', taskId: 'T-0002', target: f.devTarget, labelSnapshot: 'Dev Session' }],
        },
      },
      deleted: new Set(),
      heads: {},
      records: [],
    })

    const pass1 = (await desktopC.syncHistory(f.workspaceRoot, groupId))!
    expect(pass1.messages.map((m) => ({ id: m.id, text: m.text }))).toEqual([
      { id: msgIdDesktopA, text: 'Message from Desktop A' },
      { id: msgIdDesktopB, text: 'Message from Desktop B' },
    ])
    // Second and third sync passes are strictly idempotent (no duplicate insertions or seq drift!)
    const pass2 = (await desktopC.syncHistory(f.workspaceRoot, groupId))!
    expect(pass2.messages).toHaveLength(2)
    expect(pass2.nextSeq).toBe(pass1.nextSeq)

    // 3. P2 #5: ~3 MiB PNG transferred over authenticated VSCodeDeviceHost <-> VSCodeDeviceClient without stripping attachment!
    const threeMiBPngBase64 = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.alloc(3 * 1024 * 1024, 0x5a),
    ]).toString('base64')
    const protector = {
      available: () => true,
      encrypt: (value: string) => Buffer.from(value),
      decrypt: (value: Buffer) => value.toString(),
    }
    const imgRoomId = `room:${randomUUID()}` as const
    const imgId = randomUUID()
    const imgMsgId = randomUUID()
    const sourceMessage = {
      id: imgMsgId,
      seq: 1,
      createdAt: '2026-12-06T11:10:00.000Z',
      sender: { kind: 'user' as const, displayName: 'Leon' },
      text: '',
      images: [{ id: imgId, name: 'large-3mb-capture.png', mimeType: 'image/png' as const, data: threeMiBPngBase64 }],
      mentions: ['dev'],
      hop: 0,
      deliveries: [],
    }

    const hostDir = join(f.workspaceRoot, '..', 'large-img-host')
    const clientDir = join(f.workspaceRoot, '..', 'large-img-client')
    await Promise.all([mkdir(hostDir, { recursive: true }), mkdir(clientDir, { recursive: true })])
    const deviceHost = new VSCodeDeviceHost(hostDir, protector)
    cleanups.push(() => deviceHost.close())
    deviceHost.setGroupSessionReader(async (_ws, requestedId) => requestedId === imgRoomId ? [sourceMessage] : undefined)

    const clientKey = newSshKeyPair()
    const peerInfo = { clientId: randomUUID(), username: 'leon', machineName: 'Peer-Desktop' }
    const pair = await deviceHost.pair(peerInfo, clientKey.publicKey)
    await deviceHost.setWorkspace(pair.id, f.workspaceRoot, true)
    const hostPort = await deviceHost.start()
    const ssh = await startSessionSshHost(newSshKeyPair())
    cleanups.push(() => ssh.close())
    ssh.allow(pair.id, clientKey.publicKey, hostPort, pair.expiresAt)

    const invitation = deviceInvitationSchema.parse({
      schemaVersion: 2,
      provider: 'vscode-copilot-device',
      id: pair.id,
      ownerId: await deviceHost.ownerId(),
      ownerClientId: f.devTarget.owner.clientId,
      machineName: f.devTarget.owner.machineName,
      participant: peerInfo,
      token: pair.token,
      expiresAt: pair.expiresAt,
      port: hostPort,
      devTunnel: {
        kind: 'dev-tunnel',
        tunnelId: `taskcontinuum-${'c'.repeat(32)}.jpe1`,
        sshPort: ssh.port,
        hostPublicKey: ssh.publicKey,
        clientPublicKey: clientKey.publicKey,
      },
    })
    const deviceClient = new VSCodeDeviceClient(
      clientDir,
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
    await deviceClient.import(f.workspaceRoot, invitation, true)

    const batches = await deviceClient.fetchGroupSessionMessages(f.workspaceRoot, imgRoomId)
    expect(batches).toHaveLength(1)
    expect(batches[0]).toHaveLength(1)
    expect(batches[0][0].images).toHaveLength(1)
    expect(batches[0][0].images?.[0].name).toBe('large-3mb-capture.png')
    expect(batches[0][0].images?.[0].data).toBe(threeMiBPngBase64)
  })

  it('loads earlier Gateway history pages on Retry so cancelled turns become failed (never replied), preserves identical-text replies & legacy prompts, honors causal DAG over 1s clock skew, paginates by afterMessageId across evictions, and keeps delete tombstones on >512 recovery', async () => {
    const f = await createMultiSessionGroupFixture()

    // ── 1. Gateway paged Retry: older page has a CANCELLED turn; containsTurn returns true BEFORE loadHistory loads page 2 ──
    const cancelledTurnId = randomUUID()
    const roomId = `room:${randomUUID()}` as const
    const msgId = randomUUID()
    let olderPageLoaded = false
    const gatewayStyleConn = {
      retain: () => () => {},
      open: async () => {},
      containsTurn: async (id: string) => id === cancelledTurnId,
      loadHistory: async () => { olderPageLoaded = true },
      get view() {
        return {
          chat: {
            resource: f.devTarget.chatId,
            title: 'Dev',
            modifiedAt: '2026-12-06T12:00:00.000Z',
            status: 1,
            turns: olderPageLoaded
              ? [{
                  id: cancelledTurnId,
                  state: 'cancelled' as never,
                  startedAt: '2026-12-06T11:55:00.000Z',
                  message: { text: 'prior prompt', origin: { kind: 'user' as never } },
                  responseParts: [],
                  usage: undefined,
                }]
              : [],
          },
          history: {
            hasMore: !olderPageLoaded,
            loadedTurns: olderPageLoaded ? 1 : 0,
            loading: false,
          },
        }
      },
    } as unknown as AgentHostConnection

    const retryDir = join(f.workspaceRoot, '..', 'gateway-cancelled-retry')
    const hash = (await import('node:crypto')).createHash('sha256').update(f.canonicalWorkspace).digest('hex')
    await mkdir(join(retryDir, 'group-sessions'), { recursive: true })
    await writeFile(join(retryDir, 'group-sessions', `${hash}.json`), JSON.stringify({
      schemaVersion: 1,
      groups: [{
        id: roomId,
        taskId: 'T-0002',
        title: 'Gateway Retry Room',
        createdAt: '2026-12-06T11:50:00.000Z',
        updatedAt: '2026-12-06T11:55:00.000Z',
        nextSeq: 2,
        participants: [{ handle: 'dev', taskId: 'T-0002', target: f.devTarget, labelSnapshot: 'Dev', lastDeliveredSeq: 1 }],
        messages: [{
          id: msgId,
          seq: 1,
          createdAt: '2026-12-06T11:55:00.000Z',
          sender: { kind: 'user', displayName: 'Leon' },
          text: '@dev check deployment',
          mentions: ['dev'],
          hop: 0,
          deliveries: [{
            handle: 'dev',
            taskId: 'T-0002',
            target: f.devTarget,
            messageId: cancelledTurnId,
            state: 'dispatching',
            updatedAt: '2026-12-06T11:55:00.000Z',
          }],
        }],
      }],
      // ── 5. P3 counterexample: 1 delete tombstone + 512 set mutations (513 total) -> delete tombstone MUST survive compaction! ──
      pendingConfigMutations: [
        {
          mutationId: randomUUID(),
          queuedAt: '2026-12-06T11:00:00.000Z',
          action: 'delete',
          groupId: 'room:11111111-2222-4333-8444-555555555555',
        },
        ...Array.from({ length: 512 }, (_, idx) => ({
          mutationId: randomUUID(),
          queuedAt: '2026-12-06T11:01:00.000Z',
          action: 'set' as const,
          config: {
            groupId: `room:00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
            taskId: 'T-0002',
            title: `Group ${idx + 1}`,
            createdAt: '2026-12-06T11:01:00.000Z',
            updatedAt: '2026-12-06T11:01:00.000Z',
            participants: [{ handle: 'dev', taskId: 'T-0002', target: f.devTarget, labelSnapshot: 'Dev' }],
          },
        })),
      ],
    }, null, 2))

    const gwSvc = new GroupSessionService({
      directory: retryDir,
      collaboration: f.createService()['deps'].collaboration,
      agentHosts: {
        authorize: async () => {},
        connection: async () => gatewayStyleConn,
      },
      identity: async () => f.owner,
    })
    cleanups.push(() => gwSvc.close())

    const compactedMuts = await gwSvc.collectConfigMutationsForSync(f.workspaceRoot, new Set([roomId]))
    expect(compactedMuts.length).toBeLessThanOrEqual(512)
    expect(compactedMuts.some((m) => m.action === 'delete' && m.groupId === 'room:11111111-2222-4333-8444-555555555555')).toBe(true)

    const resolvedCancelled = await gwSvc.resumeDelivery(f.workspaceRoot, {
      groupId: roomId,
      messageId: msgId,
      handle: 'dev',
    })
    expect(olderPageLoaded).toBe(true)
    expect(resolvedCancelled.messages[0].deliveries[0].state).toBe('failed')
    expect(resolvedCancelled.messages[0].deliveries[0].reason).toContain('cancelled')
    expect(f.hostDev.dispatches).toHaveLength(0)

    // ── 2. Identical-text agent replies ("Looks good." twice) & legacy identical-text prompts ("Check status" at seq 1 & seq 3) ──
    const dupTextRoomId = `room:${randomUUID()}` as const
    const legacyEnv1 = `[TaskContinuum Group Session · Status Room | ${dupTextRoomId} | task:T-0002 | seq:1 | to:@dev]\nParticipants: @dev (Dev — You)\nCurrent message (#1 from Leon (User)):\nCheck status\n\n---\nReply instructions (Group Session ${dupTextRoomId}): Reply normally.`
    const legacyEnv2 = `[TaskContinuum Group Session · Status Room | ${dupTextRoomId} | task:T-0002 | seq:3 | to:@dev]\nParticipants: @dev (Dev — You)\nCurrent message (#3 from Leon (User)):\nCheck status\n\n---\nReply instructions (Group Session ${dupTextRoomId}): Reply normally.`
    const tLegacy1 = randomUUID()
    const tLegacy2 = randomUUID()
    f.hostTest.action({
      type: 'chat/turnStarted',
      turnId: tLegacy1,
      startedAt: '2026-12-06T12:10:00.000Z',
      message: { text: legacyEnv1, origin: { kind: 'user' as never } },
    })
    f.hostTest.action({
      type: 'chat/responsePart',
      turnId: tLegacy1,
      part: { id: 'lg-1', kind: 'markdown', content: 'Looks good.' },
    })
    f.hostTest.action({ type: 'chat/turnComplete', turnId: tLegacy1, duration: 5 })

    f.hostTest.action({
      type: 'chat/turnStarted',
      turnId: tLegacy2,
      startedAt: '2026-12-06T12:12:00.000Z',
      message: { text: legacyEnv2, origin: { kind: 'user' as never } },
    })
    f.hostTest.action({
      type: 'chat/responsePart',
      turnId: tLegacy2,
      part: { id: 'lg-2', kind: 'markdown', content: 'Looks good.' },
    })
    f.hostTest.action({ type: 'chat/turnComplete', turnId: tLegacy2, duration: 5 })

    await gwSvc.close()
    const dupRehydrateDir = join(f.workspaceRoot, '..', 'dup-text-rehydrate')
    await mkdir(dupRehydrateDir, { recursive: true })
    const dupSvc = new GroupSessionService({
      directory: dupRehydrateDir,
      collaboration: f.createService()['deps'].collaboration,
      agentHosts: f.agentHosts,
      identity: async () => f.owner,
    })
    cleanups.push(() => dupSvc.close())
    await dupSvc.applySyncedConfigs(f.workspaceRoot, {
      active: {
        [dupTextRoomId]: {
          groupId: dupTextRoomId,
          taskId: 'T-0003',
          title: 'Status Room',
          createdAt: '2026-12-06T12:09:00.000Z',
          updatedAt: '2026-12-06T12:09:00.000Z',
          participants: [{ handle: 'dev', taskId: 'T-0003', target: f.testTarget, labelSnapshot: 'Dev' }],
        },
      },
      deleted: new Set(),
      heads: {},
      records: [],
    })
    const rehydratedDup = (await dupSvc.syncHistory(f.workspaceRoot, dupTextRoomId))!
    expect(rehydratedDup.messages.map((m) => `${m.sender.kind}:${m.text}`)).toEqual([
      'user:Check status',
      'session:Looks good.',
      'user:Check status',
      'session:Looks good.',
    ])

    // ── 3. Causal DAG convergence despite 1s slower clock + same-content head frontier advancement ──
    const keyPair = newSshKeyPair()
    const ssh2 = await import('ssh2')
    const parsedKey = ssh2.default.utils.parseKey(keyPair.privateKey)
    if (parsedKey instanceof Error || Array.isArray(parsedKey)) throw new Error('Bad key')
    const sign = (bytes: Buffer) => {
      const sig = parsedKey.sign(bytes)
      if (sig instanceof Error) throw sig
      return sig
    }
    const { sshFingerprint } = await import('../src/main/devTunnel/protocol')
    const wsId = randomUUID()
    const actor = { deviceId: f.owner.clientId, keyId: sshFingerprint(keyPair.publicKey) }
    const causalRoomId = `room:${randomUUID()}` as const
    const trust = { workspaceId: wsId, trustedKey: () => keyPair.publicKey }

    const opA = await createGroupSessionConfigRecord({
      workspaceId: wsId,
      actor,
      actorPublicKey: keyPair.publicKey,
      createdAt: '2026-12-06T12:30:05.000Z',
      payload: {
        action: 'set',
        groupId: causalRoomId,
        taskId: 'T-0003',
        title: 'Title A',
        groupCreatedAt: '2026-12-06T12:30:00.000Z',
        groupUpdatedAt: '2026-12-06T12:30:05.000Z',
        participants: [{ handle: 'dev', taskId: 'T-0003', target: f.testTarget, labelSnapshot: 'Dev' }],
      },
    }, sign)
    // opB inherits opA via parents, EVEN THOUGH B's wall-clock is 1 second behind A!
    const opB = await createGroupSessionConfigRecord({
      workspaceId: wsId,
      actor,
      actorPublicKey: keyPair.publicKey,
      parents: [opA.operationId],
      createdAt: '2026-12-06T12:30:04.000Z',
      payload: {
        action: 'set',
        groupId: causalRoomId,
        taskId: 'T-0003',
        title: 'Title B From Slower Clock',
        groupCreatedAt: '2026-12-06T12:30:00.000Z',
        groupUpdatedAt: '2026-12-06T12:30:04.000Z',
        participants: [{ handle: 'dev', taskId: 'T-0003', target: f.testTarget, labelSnapshot: 'Dev' }],
      },
    }, sign)
    const opMid = await createGroupSessionConfigRecord({
      workspaceId: wsId,
      actor,
      actorPublicKey: keyPair.publicKey,
      parents: [opB.operationId],
      createdAt: '2026-12-06T12:30:06.000Z',
      payload: {
        action: 'set',
        groupId: causalRoomId,
        taskId: 'T-0003',
        title: 'Intermediate Title',
        groupCreatedAt: '2026-12-06T12:30:00.000Z',
        groupUpdatedAt: '2026-12-06T12:30:06.000Z',
        participants: [{ handle: 'dev', taskId: 'T-0003', target: f.testTarget, labelSnapshot: 'Dev' }],
      },
    }, sign)
    // opC reverts back to the SAME content ('Title B From Slower Clock'), inheriting opMid!
    const opC = await createGroupSessionConfigRecord({
      workspaceId: wsId,
      actor,
      actorPublicKey: keyPair.publicKey,
      parents: [opMid.operationId],
      createdAt: '2026-12-06T12:30:07.000Z',
      payload: {
        action: 'set',
        groupId: causalRoomId,
        taskId: 'T-0003',
        title: 'Title B From Slower Clock',
        groupCreatedAt: '2026-12-06T12:30:00.000Z',
        groupUpdatedAt: '2026-12-06T12:30:07.000Z',
        participants: [{ handle: 'dev', taskId: 'T-0003', target: f.testTarget, labelSnapshot: 'Dev' }],
      },
    }, sign)

    await dupSvc.applySyncedConfigs(f.workspaceRoot, await resolveGroupSessionConfigs([opA], trust))
    expect((await dupSvc.get(f.workspaceRoot, causalRoomId))?.title).toBe('Title A')

    // Apply opB (1s slower clock than opA, but causal child of opA) -> MUST converge to 'Title B From Slower Clock'!
    await dupSvc.applySyncedConfigs(f.workspaceRoot, await resolveGroupSessionConfigs([opA, opB], trust))
    expect((await dupSvc.get(f.workspaceRoot, causalRoomId))?.title).toBe('Title B From Slower Clock')

    // Apply opC (same content as opB, advancing frontier to [opC]) -> subsequent stale [opA, opB, opMid] snapshot MUST be ignored!
    await dupSvc.applySyncedConfigs(f.workspaceRoot, await resolveGroupSessionConfigs([opA, opB, opMid, opC], trust))
    await dupSvc.applySyncedConfigs(f.workspaceRoot, await resolveGroupSessionConfigs([opA, opB, opMid], trust))
    expect((await dupSvc.get(f.workspaceRoot, causalRoomId))?.title).toBe('Title B From Slower Clock')

    // ── 4. afterMessageId pagination across ring-buffer eviction between pages (never skips message #2!) ──
    const protector = {
      available: () => true,
      encrypt: (value: string) => Buffer.from(value),
      decrypt: (value: Buffer) => value.toString(),
    }
    const pagedRoomId = `room:${randomUUID()}` as const
    const fiftyKbPng = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(45_000, 0x33)]).toString('base64')
    const serverMessages: GroupSessionMessage[] = [1, 2, 3].map((n) => ({
      id: randomUUID(),
      seq: n,
      createdAt: `2026-12-06T12:40:0${n}.000Z`,
      sender: { kind: 'user' as const, displayName: 'Leon' },
      text: `${n}:${'P'.repeat(10_000)}`,
      images: [{ id: randomUUID(), name: 'p.png', mimeType: 'image/png', data: fiftyKbPng }],
      mentions: ['dev'],
      hop: 0,
      deliveries: [],
    }))
    const expectedSecondId = serverMessages[1].id
    let readCalls = 0
    const pagedHostDir = join(f.workspaceRoot, '..', 'paged-evict-host')
    const pagedClientDir = join(f.workspaceRoot, '..', 'paged-evict-client')
    await Promise.all([mkdir(pagedHostDir, { recursive: true }), mkdir(pagedClientDir, { recursive: true })])
    const pagedHost = new VSCodeDeviceHost(pagedHostDir, protector)
    cleanups.push(() => pagedHost.close())
    pagedHost.setGroupSessionReader(async (_ws, id) => {
      if (id !== pagedRoomId) return undefined
      readCalls++
      if (readCalls === 2) {
        // Evict message #1 and append message #4 right before page 2 arrives!
        serverMessages.shift()
        serverMessages.push({
          id: randomUUID(),
          seq: 4,
          createdAt: '2026-12-06T12:40:04.000Z',
          sender: { kind: 'user', displayName: 'Leon' },
          text: `4:${'P'.repeat(10_000)}`,
          images: [{ id: randomUUID(), name: 'p.png', mimeType: 'image/png', data: fiftyKbPng }],
          mentions: ['dev'],
          hop: 0,
          deliveries: [],
        })
      }
      return serverMessages
    })

    const clientKey = newSshKeyPair()
    const peerInfo = { clientId: randomUUID(), username: 'leon', machineName: 'Pager-Client' }
    const pair = await pagedHost.pair(peerInfo, clientKey.publicKey)
    await pagedHost.setWorkspace(pair.id, f.workspaceRoot, true)
    const hostPort = await pagedHost.start()
    const ssh = await startSessionSshHost(newSshKeyPair())
    cleanups.push(() => ssh.close())
    ssh.allow(pair.id, clientKey.publicKey, hostPort, pair.expiresAt)

    const invitation = deviceInvitationSchema.parse({
      schemaVersion: 2,
      provider: 'vscode-copilot-device',
      id: pair.id,
      ownerId: await pagedHost.ownerId(),
      ownerClientId: f.devTarget.owner.clientId,
      machineName: f.devTarget.owner.machineName,
      participant: peerInfo,
      token: pair.token,
      expiresAt: pair.expiresAt,
      port: hostPort,
      devTunnel: {
        kind: 'dev-tunnel',
        tunnelId: `taskcontinuum-${'d'.repeat(32)}.jpe1`,
        sshPort: ssh.port,
        hostPublicKey: ssh.publicKey,
        clientPublicKey: clientKey.publicKey,
      },
    })
    const pagedClient = new VSCodeDeviceClient(
      pagedClientDir,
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
    cleanups.push(() => pagedClient.close())
    await pagedClient.import(f.workspaceRoot, invitation, true)

    const pagedBatches = await pagedClient.fetchGroupSessionMessages(f.workspaceRoot, pagedRoomId, 65_536)
    expect(readCalls).toBeGreaterThanOrEqual(2)
    const receivedIds = pagedBatches[0].map((m) => m.id)
    // Message #2 (expectedSecondId) MUST NOT be skipped even though Message #1 was evicted before page 2!
    expect(receivedIds).toContain(expectedSecondId)
    expect(pagedBatches[0].map((m) => m.seq)).toEqual([1, 2, 3, 4])

    // Rolling-upgrade check: legacy `{ groupId }`-only request omits `nextAfterMessageId` and stays < 4 MiB!
    const { deviceRequest } = await import('../src/main/vscodeDeviceHttp')
    const legacyResp = await deviceRequest(
      hostPort,
      hostPort,
      pair.token,
      '/device/group-sessions/messages',
      { groupId: pagedRoomId },
      AbortSignal.timeout(5_000),
    ) as Record<string, unknown>
    expect('nextAfterMessageId' in legacyResp).toBe(false)
    expect(Buffer.byteLength(JSON.stringify(legacyResp), 'utf8')).toBeLessThan(4 * 1024 * 1024)
  })

  it('prevents multi-line Unread group context phantom duplicates & seq drift, orders concurrent/skewed messages causally & chronologically, deduplicates explicit posts, and self-heals polluted histories on startup', async () => {
    const f = await createMultiSessionGroupFixture()
    const service = f.createService()
    const room = await service.create(f.workspaceRoot, {
      taskId: 'T-0002',
      title: '迭代',
      participants: [
        { handle: 'dev', taskId: 'T-0002', target: f.devTarget, label: 'Local Perf Agents' },
        { handle: 'test', taskId: 'T-0003', target: f.testTarget, label: 'QA Runner' },
        { handle: 'build', taskId: 'T-0002', target: f.buildTarget, label: 'Build Worker' },
      ],
    })

    // ── 1. Multi-turn 1-on-1 with @dev producing 30-line replies, followed by delayed wakeup of @test & @build (plus legacy multi-line context envelope) ──
    const q1 = await service.sendMessage(f.workspaceRoot, {
      groupId: room.id,
      messageId: randomUUID(),
      text: '@dev 你清楚这个项目的背景和目标吗？',
      senderDisplayName: 'Liang Chen',
    })
    const devTurn1 = q1.messages[0].deliveries[0].turnId!
    const multiLineReply1 = [
      '清楚。我核对了本会话记录、任务目录以及关联的线上/线下分析会话，当前项目的背景如下：',
      '',
      ...Array.from({ length: 28 }, (_, i) => `- 详细分析条目 ${i + 1}：Ruby SSR 导航性能优化与门禁指标说明（避免上下文膨胀）。`),
    ].join('\n')
    f.hostDev.action({
      type: 'chat/responsePart',
      turnId: devTurn1,
      part: { id: 'ml-1', kind: 'markdown', content: multiLineReply1 },
    })
    f.hostDev.action({ type: 'chat/turnComplete', turnId: devTurn1, duration: 30 })

    await vi.waitFor(async () => {
      expect((await service.get(f.workspaceRoot, room.id))?.messages).toHaveLength(2)
    })

    const q2 = await service.sendMessage(f.workspaceRoot, {
      groupId: room.id,
      messageId: randomUUID(),
      text: '@dev 你把项目背景告诉大家，你清楚各个组每个成员的角色吗？',
      senderDisplayName: 'Liang Chen',
    })
    const devTurn2 = q2.messages[2].deliveries[0].turnId!
    const multiLineReply2 = [
      '清楚！下面先把项目背景同步给全体成员，@test @build 请准备预检：',
      '',
      '### 一、全员同步项目目标',
      '- 目标仓库与 SSR 首屏指标基线',
      '- 严禁并发跑多套构建与测试',
    ].join('\n')
    f.hostDev.action({
      type: 'chat/responsePart',
      turnId: devTurn2,
      part: { id: 'ml-2', kind: 'markdown', content: multiLineReply2 },
    })
    f.hostDev.action({ type: 'chat/turnComplete', turnId: devTurn2, duration: 30 })

    await vi.waitFor(async () => {
      expect((await service.get(f.workspaceRoot, room.id))?.messages).toHaveLength(4)
      expect(f.hostTest.dispatches).toHaveLength(1)
      expect(f.hostBuild.dispatches).toHaveLength(1)
    })

    // Also inject a legacy-formatted envelope (without `id:`/`at:` metadata and with raw multi-line Unread group context) on @build
    const legacyWakeupTurn = randomUUID()
    const legacyWakeupEnv = [
      `[TaskContinuum Group Session · 迭代 | ${room.id} | task:T-0002 | seq:4 | id:${q2.messages[2].id} | to:@build]`,
      'Participants: @dev (Local Perf Agents), @test (QA Runner), @build (Build Worker — You)',
      'Unread group context (3 messages):',
      `- [#1 Liang Chen (User)]: @dev 你清楚这个项目的背景和目标吗？`,
      `- [#2 @dev (Local Perf Agents)]: ${multiLineReply1.slice(0, 800)}`,
      `- [#3 Liang Chen (User)]: @dev 你把项目背景告诉大家，你清楚各个组每个成员的角色吗？`,
      `Current message (#4 from @dev (Local Perf Agents)):`,
      multiLineReply2,
      '',
      '---',
      `Reply instructions (Group Session ${room.id}): Reply normally.`,
    ].join('\n')
    f.hostBuild.action({
      type: 'chat/turnStarted',
      turnId: legacyWakeupTurn,
      startedAt: '2026-12-07T11:06:17.365Z',
      message: { text: legacyWakeupEnv, origin: { kind: 'user' as never } },
    })
    f.hostBuild.action({
      type: 'chat/responsePart',
      turnId: legacyWakeupTurn,
      part: { id: 'b-silent', kind: 'markdown', content: '[NO_REPLY]' },
    })
    f.hostBuild.action({ type: 'chat/turnComplete', turnId: legacyWakeupTurn, duration: 10 })

    // Run syncHistory 3 consecutive times -> zero phantom duplicates, zero seq drift, machine badge preserved!
    const sync1 = (await service.syncHistory(f.workspaceRoot, room.id))!
    const sync2 = (await service.syncHistory(f.workspaceRoot, room.id))!
    const sync3 = (await service.syncHistory(f.workspaceRoot, room.id))!
    expect(sync1.messages).toHaveLength(4)
    expect(sync2.messages).toHaveLength(4)
    expect(sync3.messages).toHaveLength(4)
    expect(sync3.nextSeq).toBe(5)
    expect(sync3.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4])
    expect(sync3.messages[2].sender).toMatchObject({ kind: 'user', displayName: 'Liang Chen', machineName: 'Studio-Local' })

    // ── 2. Startup self-healing (`loadState`) of an already-polluted room JSON with drifted `context:*` phantoms above real 18:43 messages ──
    const pollutedRoomId = `room:${randomUUID()}` as const
    const realReply1Id = randomUUID()
    const realPrompt2Id = randomUUID()
    const realReply2Id = randomUUID()
    const phantomUserKey = `seq:8:user:liang chen:@dev 你把项目背景告诉大家，你清楚各个组每个成员的角色吗？`
    const phantomAgentKey = `seq:7:session:dev:清楚。我核对了本会话记录、任务目录以及关联的线上/线下分析会话，当前项目的背景如下：`
    const pollutedDir = join(f.workspaceRoot, '..', 'polluted-self-heal')
    const wsHash = (await import('node:crypto')).createHash('sha256').update(f.canonicalWorkspace).digest('hex')
    await mkdir(join(pollutedDir, 'group-sessions'), { recursive: true })
    await writeFile(join(pollutedDir, 'group-sessions', `${wsHash}.json`), JSON.stringify({
      schemaVersion: 1,
      groups: [{
        id: pollutedRoomId,
        taskId: 'T-0002',
        title: '迭代-Polluted',
        createdAt: '2026-12-07T08:38:00.000Z',
        updatedAt: '2026-12-07T11:06:17.365Z',
        nextSeq: 13,
        participants: [
          { handle: 'dev', taskId: 'T-0002', target: f.devTarget, labelSnapshot: 'Local Perf Agents', lastDeliveredSeq: 11 },
          { handle: 'test', taskId: 'T-0003', target: f.testTarget, labelSnapshot: 'QA Runner', lastDeliveredSeq: 0 },
        ],
        messages: [
          {
            id: realReply1Id,
            seq: 7,
            createdAt: '2026-12-07T10:42:38.459Z',
            sender: { kind: 'session', handle: 'dev', label: 'Local Perf Agents', taskId: 'T-0002', target: f.devTarget, sourceTurnId: randomUUID() },
            text: multiLineReply1,
            mentions: [],
            hop: 1,
            deliveries: [],
          },
          // Drifted phantom user message stamped 19:01:57 placed ABOVE real 18:43:33 prompt!
          {
            id: deterministicGroupUuid(`${pollutedRoomId}:context:${phantomUserKey}`),
            seq: 8,
            createdAt: '2026-12-07T11:01:57.635Z',
            sender: { kind: 'user', displayName: 'Liang Chen' },
            text: '@dev 你把项目背景告诉大家，你清楚各个组每个成员的角色吗？',
            mentions: ['dev'],
            hop: 0,
            deliveries: [],
          },
          // Drifted phantom single-line excerpt of #7 stamped 19:01:57 (whose seq shifted from 7 to 9!)
          {
            id: deterministicGroupUuid(`${pollutedRoomId}:context:${phantomAgentKey}`),
            seq: 9,
            createdAt: '2026-12-07T11:01:57.635Z',
            sender: { kind: 'session', handle: 'dev', label: 'Local Perf Agents', taskId: 'T-0002', target: f.devTarget },
            text: '清楚。我核对了本会话记录、任务目录以及关联的线上/线下分析会话，当前项目的背景如下：',
            mentions: [],
            hop: 1,
            deliveries: [],
          },
          {
            id: realPrompt2Id,
            seq: 10,
            createdAt: '2026-12-07T10:43:33.293Z',
            sender: { kind: 'user', displayName: 'Liang Chen', machineName: 'lianc-studio', clientId: randomUUID() },
            text: '@dev 你把项目背景告诉大家，你清楚各个组每个成员的角色吗？',
            mentions: ['dev'],
            hop: 0,
            deliveries: [{
              handle: 'dev',
              taskId: 'T-0002',
              target: f.devTarget,
              messageId: randomUUID(),
              turnId: randomUUID(),
              state: 'replied',
              updatedAt: '2026-12-07T10:46:29.859Z',
            }],
          },
          {
            id: realReply2Id,
            seq: 11,
            createdAt: '2026-12-07T10:46:29.859Z',
            sender: { kind: 'session', handle: 'dev', label: 'Local Perf Agents', taskId: 'T-0002', target: f.devTarget, sourceTurnId: randomUUID() },
            text: multiLineReply2,
            mentions: [],
            hop: 1,
            deliveries: [],
          },
        ],
      }],
    }, null, 2))

    const healedSvc = new GroupSessionService({
      directory: pollutedDir,
      collaboration: service['deps'].collaboration,
      agentHosts: f.agentHosts,
      identity: async () => f.owner,
    })
    cleanups.push(() => healedSvc.close())

    const healed = (await healedSvc.get(f.workspaceRoot, pollutedRoomId))!
    expect(healed.messages.map((m) => ({ id: m.id, seq: m.seq, createdAt: m.createdAt }))).toEqual([
      { id: realReply1Id, seq: 1, createdAt: '2026-12-07T10:42:38.459Z' },
      { id: realPrompt2Id, seq: 2, createdAt: '2026-12-07T10:43:33.293Z' },
      { id: realReply2Id, seq: 3, createdAt: '2026-12-07T10:46:29.859Z' },
    ])
    expect(healed.nextSeq).toBe(4)
    expect(healed.participants.find((p) => p.handle === 'dev')?.lastDeliveredSeq).toBe(3)
    expect(healed.participants.find((p) => p.handle === 'test')?.lastDeliveredSeq).toBe(0)

    // ── 3. Cross-device concurrent seq=8 collision + 3s client-host clock skew + verified context recovery + explicitPost dedup ──
    const orderRoomId = `room:${randomUUID()}` as const
    const promptA8Id = randomUUID()
    const replyA9TurnId = randomUUID()
    const replyA9Id = randomUUID()
    const promptA10Id = randomUUID()
    const promptB8Id = randomUUID()
    const skewedPromptId = randomUUID()
    const skewedTurnId = randomUUID()
    const skewedReplyId = randomUUID()
    const offlineVerifiedId = randomUUID()
    const explicitPostTurnId = randomUUID()
    const explicitPostedMsgId = randomUUID()

    const orderRecord = {
      id: orderRoomId,
      taskId: 'T-0002',
      title: 'Chrono + Causal Room',
      createdAt: '2026-12-07T10:00:00.000Z',
      updatedAt: '2026-12-07T10:00:00.000Z',
      nextSeq: 11,
      participants: [
        { handle: 'dev', taskId: 'T-0002', target: f.devTarget, labelSnapshot: 'Dev', lastDeliveredSeq: 0 },
        { handle: 'test', taskId: 'T-0003', target: f.testTarget, labelSnapshot: 'Test', lastDeliveredSeq: 0 },
      ],
      messages: [
        // Skewed prompt (18:43:35) vs skewed host reply (18:43:32) -> prompt MUST stay before its causal reply!
        {
          id: skewedReplyId,
          seq: 2,
          createdAt: '2026-12-07T10:43:32.000Z',
          sender: { kind: 'session' as const, handle: 'dev', label: 'Dev', taskId: 'T-0002', target: f.devTarget, sourceTurnId: skewedTurnId },
          text: 'Answer from 3s slower host clock',
          mentions: [],
          hop: 1,
          deliveries: [],
        },
        {
          id: skewedPromptId,
          seq: 1,
          createdAt: '2026-12-07T10:43:35.000Z',
          sender: { kind: 'user' as const, displayName: 'Liang Chen' },
          text: 'Question from faster client clock',
          mentions: ['dev'],
          hop: 0,
          deliveries: [{ handle: 'dev', taskId: 'T-0002', target: f.devTarget, messageId: skewedTurnId, turnId: skewedTurnId, state: 'replied' as const, updatedAt: '2026-12-07T10:43:35.000Z' }],
        },
        {
          id: promptA8Id,
          seq: 8,
          createdAt: '2026-12-07T10:45:00.000Z',
          sender: { kind: 'user' as const, displayName: 'Liang Chen', machineName: 'Device-A' },
          text: '@dev A8 at 18:45',
          mentions: ['dev'],
          hop: 0,
          deliveries: [{ handle: 'dev', taskId: 'T-0002', target: f.devTarget, messageId: replyA9TurnId, turnId: replyA9TurnId, state: 'replied' as const, updatedAt: '2026-12-07T10:46:00.000Z' }],
        },
        {
          id: replyA9Id,
          seq: 9,
          createdAt: '2026-12-07T10:46:00.000Z',
          sender: { kind: 'session' as const, handle: 'dev', label: 'Dev', taskId: 'T-0002', target: f.devTarget, sourceTurnId: replyA9TurnId },
          text: 'Reply A9 at 18:46',
          mentions: [],
          hop: 1,
          deliveries: [],
        },
        {
          id: promptA10Id,
          seq: 10,
          createdAt: '2026-12-07T10:49:00.000Z',
          sender: { kind: 'user' as const, displayName: 'Liang Chen', machineName: 'Device-A' },
          text: '@dev A10 at 18:49',
          mentions: ['dev'],
          hop: 0,
          deliveries: [],
        },
        // Explicit post already recorded from `taskcontinuum_group_post` (even without sourceTurnId yet)
        {
          id: explicitPostedMsgId,
          seq: 11,
          createdAt: '2026-12-07T11:05:10.000Z',
          sender: { kind: 'session' as const, handle: 'test', label: 'Test', taskId: 'T-0003', target: f.testTarget },
          text: 'Clean conclusion posted via taskcontinuum_group_post.',
          mentions: [],
          hop: 1,
          deliveries: [],
        },
      ],
    }

    // Peer Device-B concurrently minted `seq: 8` at 19:01 (later than A9 18:46 and A10 18:49!)
    const peerBatchB: GroupSessionMessage[] = [{
      id: promptB8Id,
      seq: 8,
      createdAt: '2026-12-07T11:01:00.000Z',
      sender: { kind: 'user', displayName: 'Liang Chen', machineName: 'Device-B' },
      text: '@test B8 at 19:01',
      mentions: ['test'],
      hop: 0,
      deliveries: [{ handle: 'test', taskId: 'T-0003', target: f.testTarget, messageId: explicitPostTurnId, turnId: explicitPostTurnId, state: 'replied', updatedAt: '2026-12-07T11:05:15.000Z' }],
    }]

    // Member @test has a turn carrying:
    //  (a) a verified `Unread group context` item (`id` + `at` at 10:40:00Z, before everything!) from an offline session, AND
    //  (b) a completed `taskcontinuum_group_post` tool call + verbose intermediate markdown that MUST NOT duplicate `explicitPostedMsgId`!
    const envWithVerifiedCtx = formatGroupSingleTrackEnvelope({
      group: orderRecord,
      recipient: orderRecord.participants[1],
      unreadContext: [{
        id: offlineVerifiedId,
        seq: 1,
        createdAt: '2026-12-07T10:40:00.000Z',
        sender: { kind: 'user', displayName: 'Liang Chen' },
        text: 'Offline prompt recovered with original timestamp\nand second line',
      }],
      currentMessage: {
        id: promptB8Id,
        seq: 8,
        sender: { kind: 'user', displayName: 'Liang Chen' },
        text: '@test B8 at 19:01',
      },
    })

    reconcileGroupHistorySnapshot(
      orderRecord,
      [peerBatchB],
      [{
        participant: orderRecord.participants[1],
        turns: [{
          id: explicitPostTurnId,
          state: 'complete' as never,
          startedAt: '2026-12-07T11:01:01.000Z',
          duration: 15_000,
          message: { text: envWithVerifiedCtx, origin: { kind: 'user' as never } },
          responseParts: [
            { id: 'pre', kind: 'markdown' as never, content: 'Let me run a bunch of tools first...' },
            {
              id: 'tc',
              kind: 'toolCall' as never,
              toolCall: {
                toolCallId: 'call-1',
                toolName: 'taskcontinuum_group_post',
                displayName: 'Post message to group session',
                status: 'completed',
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    result: {
                      groupId: orderRoomId,
                      messageId: explicitPostedMsgId,
                      seq: 11,
                      notifiedHandles: [],
                    },
                  }),
                }],
              } as never,
            },
          ],
          usage: undefined,
        }],
      }],
      '2026-12-07T11:10:00.000Z',
    )

    expect(orderRecord.messages.map((m) => m.id)).toEqual([
      offlineVerifiedId,   // 10:40:00Z (preserved original timestamp, NOT 11:01:01Z!)
      skewedPromptId,      // 10:43:35Z (causal parent before 10:43:32Z skewed reply!)
      skewedReplyId,       // 10:43:32Z
      promptA8Id,          // 10:45:00Z
      replyA9Id,           // 10:46:00Z
      promptA10Id,         // 10:49:00Z
      promptB8Id,          // 11:01:00Z (placed AFTER A9 & A10 despite colliding seq=8!)
      explicitPostedMsgId, // 11:05:10Z (single explicit post, NO duplicate auto-reply!)
    ])
    expect(orderRecord.messages[0].createdAt).toBe('2026-12-07T10:40:00.000Z')
    expect(orderRecord.messages.at(-1)?.sender).toMatchObject({ kind: 'session', handle: 'test', sourceTurnId: explicitPostTurnId })
  })
})
