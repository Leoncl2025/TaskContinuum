import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageKind } from '@microsoft/agent-host-protocol'
import { agentHostKey } from '../src/shared/agentHost'
import type { AgentHostBridge, AgentHostView } from '../src/shared/agentHost'
import { formatGroupSingleTrackEnvelope } from '../src/shared/groupSessions'
import type { GroupSessionBridge, GroupSessionId, GroupSessionRecord } from '../src/shared/groupSessions'
import { sessionBindingKey } from '../src/renderer/chat/sessionBindings'
import type { SessionBinding, SessionBindings } from '../src/renderer/chat/sessionBindings'
import { buildSessionTree, moveSessionNode, treeSessionKeys, ungroupSessions } from '../src/renderer/chat/sessionGroups'
import type { SessionGroupLayout } from '../src/renderer/chat/sessionGroups'
import { useWorkbenchSelection } from '../src/renderer/chat/useWorkbenchSelection'
import { AgentHostPanel } from '../src/renderer/components/AgentHostPanel'
import { AgentHostSessionsSidebar } from '../src/renderer/components/AgentHostSessionsSidebar'
import { GroupSessionDialog } from '../src/renderer/components/GroupSessionDialog'
import { GroupSessionPanel } from '../src/renderer/components/GroupSessionPanel'
import { PaneWorkspaceGrid } from '../src/renderer/components/PaneWorkspaceGrid'
import { SessionContextMenu } from '../src/renderer/components/SessionContextMenu'
import { TaskSidebar } from '../src/renderer/components/TaskSidebar'
import { createInitialPaneTree } from '../src/renderer/paneTree'
import { fixtureTasks } from './task-fixture'

afterEach(() => {
  delete window.agentHost
  delete window.groupSessions
  delete window.desktop
  delete window.remoteVSCode
})

function createMockBindings(): {
  owner: { clientId: string; machineName: string }
  devBinding: SessionBinding
  testBinding: SessionBinding
  bindings: SessionBindings
} {
  const owner = { clientId: crypto.randomUUID(), machineName: 'DJEK5' }
  const devBinding: SessionBinding = {
    id: 'ahp-session:/dev-session',
    title: 'Dev Backend Session',
    owner,
    agentHost: { sessionId: 'ahp-session:/dev-session', chatId: 'ahp-chat:/dev-main', owner },
  }
  const testBinding: SessionBinding = {
    id: 'codex:/test-session',
    title: 'QA Test Session',
    owner,
    agentHost: { sessionId: 'codex:/test-session', chatId: 'ahp-chat:/codex/test-main', owner },
  }
  return {
    owner,
    devBinding,
    testBinding,
    bindings: {
      'T-0002': [devBinding, testBinding],
    },
  }
}

function installMinimalAgentHostBridge(viewsByChatId?: Map<string, AgentHostView>) {
  const bridge: AgentHostBridge = {
    list: vi.fn(async () => ({ sessions: [], warnings: [] })),
    localCreationHosts: vi.fn(async () => []),
    localCreations: vi.fn(async () => []),
    createLocal: vi.fn(async () => { throw new Error('unused') }),
    localCreationStatus: vi.fn(async () => { throw new Error('unused') }),
    creationWorkers: vi.fn(async () => []),
    creations: vi.fn(async () => []),
    create: vi.fn(async () => { throw new Error('unused') }),
    creationStatus: vi.fn(async () => { throw new Error('unused') }),
    bindCreation: vi.fn(async () => { throw new Error('unused') }),
    abandonCreation: vi.fn(async () => { throw new Error('unused') }),
    models: vi.fn(async () => [{ id: 'gpt-6', name: 'GPT-6', provider: 'copilotcli' }]),
    watch: vi.fn(async (target) => {
      const watchId = crypto.randomUUID()
      const view = viewsByChatId?.get(target.chatId)
      if (view) {
        queueMicrotask(() => {
          for (const listener of listeners) listener({ id: watchId, view: structuredClone(view) })
        })
      }
      return watchId
    }),
    unwatch: vi.fn(async () => {}),
    loadHistory: vi.fn(async () => {}),
    terminal: vi.fn(async () => {}),
    releaseTerminal: vi.fn(async () => {}),
    onHistoryTransfer: vi.fn(() => () => {}),
    send: vi.fn(async () => {}),
    resolveDelivery: vi.fn(async () => 'not-found' as const),
    cancel: vi.fn(async () => {}),
    onView: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const listeners = new Set<Parameters<AgentHostBridge['onView']>[0]>()
  window.agentHost = bridge
  return bridge
}

describe('Group Sessions UI: right-click creation, visual distinction, and single-track envelope', () => {
  it('opens New Group Session... via right-click on session rows and task rows, pre-selecting the right-clicked session', async () => {
    const user = userEvent.setup()
    installMinimalAgentHostBridge()
    const { devBinding, testBinding, bindings } = createMockBindings()
    const onCreate = vi.fn(async (req: { taskId: string; title?: string; participants: { handle?: string }[] }): Promise<GroupSessionRecord> => ({
      id: `room:${crypto.randomUUID()}`,
      taskId: req.taskId,
      title: req.title ?? 'Dev + Test Sync',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nextSeq: 1,
      participants: [
        { handle: 'dev-backend-session', taskId: 'T-0002', target: devBinding.agentHost, labelSnapshot: devBinding.title, lastDeliveredSeq: 0 },
        { handle: 'qa-test-session', taskId: 'T-0002', target: testBinding.agentHost, labelSnapshot: testBinding.title, lastDeliveredSeq: 0 },
      ],
      messages: [],
    }))

    function Harness() {
      const [menuTarget, setMenuTarget] = useState<{ x: number; y: number; taskId: string; binding?: SessionBinding } | null>(null)
      const [dialogSeed, setDialogSeed] = useState<{ taskId: string; seedBinding?: SessionBinding } | null>(null)
      return (
        <>
          <TaskSidebar
            tasks={fixtureTasks}
            selectedId="T-0002"
            query=""
            onQuery={() => {}}
            onSelect={() => {}}
            onTaskContextMenu={(taskId, anchor) => setMenuTarget({ x: anchor.x, y: anchor.y, taskId })}
            onCreate={() => {}}
            onCreateTask={() => {}}
            onClose={() => {}}
          />
          <AgentHostSessionsSidebar
            taskId="T-0002"
            taskTitle="UI based on Electron"
            taskReady={true}
            bindings={bindings}
            activeKey={sessionBindingKey(devBinding)}
            onCreateGroupSession={(seed) => setDialogSeed({ taskId: 'T-0002', seedBinding: seed })}
            onSessionContextMenu={(binding, anchor) => setMenuTarget({ x: anchor.x, y: anchor.y, taskId: 'T-0002', binding })}
            onLink={async () => {}}
            onDevices={() => {}}
            onClose={() => {}}
          />
          {menuTarget && (
            <SessionContextMenu
              target={{ ...menuTarget, groupId: 'root' }}
              theme="dark"
              splitActive={false}
              splitOrientation="horizontal"
              canSwap={false}
              onCreateGroupSession={() => setDialogSeed({ taskId: menuTarget.taskId, seedBinding: menuTarget.binding })}
              onClose={() => setMenuTarget(null)}
            />
          )}
          {dialogSeed && (
            <GroupSessionDialog
              state={{ mode: 'create', taskId: dialogSeed.taskId, seedBinding: dialogSeed.seedBinding }}
              tasks={fixtureTasks}
              bindings={bindings}
              cachedTitles={{}}
              onCreate={onCreate}
              onUpdateParticipants={vi.fn()}
              onClose={() => setDialogSeed(null)}
            />
          )}
        </>
      )
    }

    render(<Harness />)

    // 1. Right-clicking a task row in TaskSidebar offers "New Group Session..."
    const taskRow = screen.getByRole('button', { name: 'T-0002 UI based on Electron' })
    fireEvent.contextMenu(taskRow.closest('.tree-row')!)
    expect(screen.getByRole('menuitem', { name: /New Group Session\.\.\./i })).toBeInTheDocument()
    await user.keyboard('{Escape}')

    // 2. Right-clicking Dev Backend Session in AgentHostSessionsSidebar offers "New Group Session..." and pre-checks it!
    const devRow = screen.getByRole('button', { name: 'Open Dev Backend Session' })
    fireEvent.contextMenu(devRow.closest('.session-tree-row')!)
    const menuItem = screen.getByRole('menuitem', { name: /New Group Session\.\.\./i })
    await user.click(menuItem)

    const dialog = screen.getByRole('dialog', { name: 'New Group Session' })
    expect(within(dialog).getByText(/SINGLE-TRACK ENVELOPE/i)).toBeInTheDocument()
    expect(within(dialog).getByText(/Copilot · DJEK5/)).toBeInTheDocument()
    expect(within(dialog).getByText(/Codex · DJEK5/)).toBeInTheDocument()
    expect(dialog.querySelector('.codicon-codex')).not.toBeNull()
    const checkboxes = within(dialog).getAllByRole('checkbox')
    expect(checkboxes[0]).toBeChecked()
    expect(checkboxes[1]).not.toBeChecked()

    // Check second session, customize title, and create
    await user.click(checkboxes[1])
    await user.type(within(dialog).getByLabelText('Group session name'), 'Release War Room')
    await user.click(within(dialog).getByRole('button', { name: /Create Group Session/i }))

    expect(onCreate).toHaveBeenCalledOnce()
    expect(onCreate.mock.calls[0][0]).toMatchObject({
      taskId: 'T-0002',
      title: 'Release War Room',
    })
    expect(onCreate.mock.calls[0][0].participants).toHaveLength(2)
  })

  it('visually distinguishes Group Sessions in sidebar and PaneWorkspaceGrid, supports @mention routing, and links envelopes back to the room', async () => {
    const user = userEvent.setup()
    const { devBinding, testBinding, bindings } = createMockBindings()
    const groupId: GroupSessionId = `room:${crypto.randomUUID()}`

    const initialGroup: GroupSessionRecord = {
      id: groupId,
      taskId: 'T-0002',
      title: 'API Contract Room',
      createdAt: '2026-12-03T13:00:00.000Z',
      updatedAt: '2026-12-03T13:05:00.000Z',
      nextSeq: 2,
      participants: [
        { handle: 'dev', taskId: 'T-0002', target: devBinding.agentHost, labelSnapshot: devBinding.title, lastDeliveredSeq: 1 },
        { handle: 'test', taskId: 'T-0002', target: testBinding.agentHost, labelSnapshot: testBinding.title, lastDeliveredSeq: 0 },
      ],
      messages: [{
        id: crypto.randomUUID(),
        seq: 1,
        createdAt: '2026-12-03T13:01:00.000Z',
        sender: { kind: 'session', handle: 'dev', label: devBinding.title, taskId: 'T-0002', target: devBinding.agentHost },
        text: 'Updated `/login` response status. @test ready for verification.',
        mentions: ['test'],
        hop: 1,
        deliveries: [{
          handle: 'test',
          taskId: 'T-0002',
          target: testBinding.agentHost,
          messageId: crypto.randomUUID(),
          state: 'replied',
          updatedAt: '2026-12-03T13:02:00.000Z',
        }],
      }],
    }

    // Prepare Dev Session's 1-on-1 chat view containing a Single-Track Envelope turn from API Contract Room
    const envelopeText = formatGroupSingleTrackEnvelope({
      group: initialGroup,
      recipient: initialGroup.participants[0],
      unreadContext: [],
      currentMessage: {
        seq: 1,
        sender: { kind: 'user', displayName: 'Leon' },
        text: '@dev check `/login` contract',
      },
    })
    const devChatView: AgentHostView = {
      target: devBinding.agentHost,
      state: 'connected',
      protocolVersion: '1.0.0',
      canSend: true,
      readOnly: false,
      terminals: {},
      chat: {
        resource: devBinding.agentHost.chatId,
        title: devBinding.title,
        modifiedAt: '2026-12-03T13:02:00.000Z',
        status: 1,
        turns: [{
          id: crypto.randomUUID(),
          state: 'complete' as never,
          startedAt: '2026-12-03T13:00:30.000Z',
          message: {
            text: envelopeText,
            origin: { kind: MessageKind.User },
          },
          responseParts: [{ id: 'ans', kind: 'markdown' as never, content: 'Updated `/login` response status.' }],
          usage: undefined,
        }],
      },
    }
    installMinimalAgentHostBridge(new Map([[devBinding.agentHost.chatId, devChatView]]))

    const onSendGroupMessage = vi.fn(async (req): Promise<GroupSessionRecord> => ({
      ...initialGroup,
      nextSeq: initialGroup.nextSeq + 1,
      messages: [
        ...initialGroup.messages,
        {
          id: req.messageId,
          seq: initialGroup.nextSeq,
          createdAt: new Date().toISOString(),
          sender: { kind: 'user', displayName: 'Leon' },
          text: req.text,
          mentions: ['test'],
          hop: 0,
          deliveries: [],
        },
      ],
    }))
    const mockGroupBridge: GroupSessionBridge = {
      list: vi.fn(async () => [initialGroup]),
      get: vi.fn(async () => initialGroup),
      create: vi.fn(),
      rename: vi.fn(),
      updateParticipants: vi.fn(),
      delete: vi.fn(),
      sendMessage: onSendGroupMessage,
      resumeDelivery: vi.fn(),
      onChanged: () => () => {},
    }
    window.groupSessions = mockGroupBridge

    const folderId = `grp:${crypto.randomUUID()}`
    const initialSessionLayout: SessionGroupLayout = {
      order: [folderId],
      groups: [{
        id: folderId,
        title: 'Group session+codex',
        collapsed: false,
        memberKeys: [groupId, sessionBindingKey(devBinding), sessionBindingKey(testBinding)],
      }],
    }

    function GridAndSidebarHarness() {
      const [tree, setTree] = useState(() => createInitialPaneTree(['T-0002'], 'T-0002', { 'T-0002': groupId }))
      const [groupState, setGroupState] = useState(initialGroup)
      const [layout, setLayout] = useState(initialSessionLayout)
      const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null)
      return (
        <div>
          <div data-testid="unified-titlebar-slot" ref={setHeaderSlot} />
          <AgentHostSessionsSidebar
            taskId="T-0002"
            taskTitle="UI based on Electron"
            taskReady={true}
            bindings={bindings}
            groupSessions={[groupState]}
            sessionLayout={layout}
            sortMode="manual"
            activeKey={tree.root.kind === 'group' ? tree.root.sessions['T-0002'] ?? undefined : undefined}
            onSelect={(b) => setTree((cur) => createInitialPaneTree(['T-0002'], 'T-0002', { 'T-0002': sessionBindingKey(b) }, cur.activeGroupId))}
            onSelectGroupSession={(g) => setTree((cur) => createInitialPaneTree(['T-0002'], 'T-0002', { 'T-0002': g.id }, cur.activeGroupId))}
            onLayoutChange={(next) => setLayout(next)}
            onLink={async () => {}}
            onDevices={() => {}}
            onClose={() => {}}
          />
          <PaneWorkspaceGrid
            tree={tree}
            onTreeChange={setTree}
            tasks={fixtureTasks}
            bindings={bindings}
            groupSessionsByTask={{ 'T-0002': [groupState] }}
            orderedBindingsForTask={(id) => bindings[id] ?? []}
            theme="dark"
            unifiedHeaderTarget={headerSlot}
            cachedTitles={{}}
            onSendGroupMessage={async (req) => {
              const updated = await onSendGroupMessage(req)
              setGroupState(updated)
              return updated
            }}
            onResumeGroupDelivery={vi.fn(async () => groupState)}
          />
        </div>
      )
    }

    render(<GridAndSidebarHarness />)
    const titlebarSlot = screen.getByTestId('unified-titlebar-slot')

    // 1. Unified session tree: NO separate GROUP SESSIONS / INDIVIDUAL SESSIONS headers;
    //    the Group Session lives directly inside the organizational folder "Group session+codex" alongside Copilot & Codex sessions!
    expect(screen.queryByText('GROUP SESSIONS')).not.toBeInTheDocument()
    expect(screen.queryByText('INDIVIDUAL SESSIONS')).not.toBeInTheDocument()
    const unifiedTree = screen.getByRole('tree', { name: 'Sessions for T-0002' })
    const folderItem = within(unifiedTree).getByRole('treeitem', { name: 'Group session+codex' })
    expect(within(folderItem).getByText('3')).toBeInTheDocument()
    const roomItem = within(folderItem).getByRole('treeitem', { name: 'API Contract Room' })
    expect(roomItem.querySelector('.codicon-organization')).not.toBeNull()
    expect(within(roomItem).queryByText('Group')).not.toBeInTheDocument()
    expect(within(roomItem).getByText('2 sessions')).toBeInTheDocument()

    // 2. Unified titlebar slot contains ONLY the active Group Session header (with organization icon, no neon GROUP pill)
    expect(titlebarSlot.querySelectorAll('.ahp-chat-header')).toHaveLength(1)
    expect(titlebarSlot.querySelector('.codicon-organization')).not.toBeNull()
    expect(within(titlebarSlot).getByText('API Contract Room')).toBeInTheDocument()

    // 3. GroupSessionPanel uses scrollable `.chat-log` and personal-chat `.message-assistant` / `.send-button` layout
    const groupPanel = screen.getByRole('complementary', { name: 'Group session API Contract Room' })
    expect(groupPanel).toHaveAttribute('data-session-kind', 'group')
    expect(groupPanel.querySelector('.chat-log')).not.toBeNull()
    expect(groupPanel.querySelector('.message.message-assistant')).not.toBeNull()
    expect(within(groupPanel).getByText('All listen · optional reply')).toBeInTheDocument()

    // Clicking @test mention chip in composer routing bar updates live routing preview to ONLY @test!
    const routingBar = within(groupPanel).getByLabelText('Insert @mention')
    await user.click(within(routingBar).getByRole('button', { name: '@test' }))
    expect(within(groupPanel).getByText('To @test')).toBeInTheDocument()
    await user.type(within(groupPanel).getByRole('textbox', { name: 'Message group API Contract Room' }), 'run smoke check{Enter}')
    expect(onSendGroupMessage).toHaveBeenCalledOnce()
    expect(onSendGroupMessage.mock.calls[0][0].text).toBe('@test run smoke check')

    // 4. Clicking "Open session" on @dev's reply jumps directly to Dev Session's 1-on-1 AgentHostPanel,
    //    and the unified titlebar slot cleanly unmounts GroupSessionPanel's portal so ONLY 1 header is rendered!
    await user.click(within(groupPanel).getByRole('button', { name: /Open session/i }))
    const singlePanel = await screen.findByRole('complementary', { name: 'Agent Host task chat' })
    expect(titlebarSlot.querySelectorAll('.ahp-chat-header')).toHaveLength(1)
    expect(within(titlebarSlot).queryByText('API Contract Room')).not.toBeInTheDocument()

    // 5. Inside Dev Session's 1-on-1 chat, the single-track envelope turn shows Group provenance + jumps back to the room on click!
    expect(await within(singlePanel).findByText('Group · API Contract Room')).toBeInTheDocument()
    expect(within(singlePanel).getByText('@dev check `/login` contract')).toBeInTheDocument()
    const jumpBackBtn = within(singlePanel).getByRole('button', { name: /Open group: API Contract Room/i })
    await user.click(jumpBackBtn)

    expect(await screen.findByRole('complementary', { name: 'Group session API Contract Room' })).toBeVisible()
    expect(titlebarSlot.querySelectorAll('.ahp-chat-header')).toHaveLength(1)
    expect(within(titlebarSlot).getByText('API Contract Room')).toBeInTheDocument()
  })

  it('renders clean single-track group envelope context inside standalone AgentHostPanel', async () => {
    const { devBinding } = createMockBindings()
    const groupId: GroupSessionId = `room:${crypto.randomUUID()}`
    const envelopeText = formatGroupSingleTrackEnvelope({
      group: {
        id: groupId,
        taskId: 'T-0002',
        title: 'Incident War Room',
        participants: [{ handle: 'dev', taskId: 'T-0002', target: devBinding.agentHost, labelSnapshot: 'Dev', lastDeliveredSeq: 0 }],
      },
      recipient: { handle: 'dev', labelSnapshot: 'Dev' },
      unreadContext: [{ seq: 1, sender: { kind: 'user', displayName: 'Leon' }, text: 'Service latency spiked' }],
      currentMessage: { seq: 2, sender: { kind: 'user', displayName: 'Leon' }, text: '@dev inspect gateway queue' },
    })
    const view: AgentHostView = {
      target: devBinding.agentHost,
      state: 'connected',
      protocolVersion: '1.0.0',
      canSend: true,
      readOnly: false,
      terminals: {},
      chat: {
        resource: devBinding.agentHost.chatId,
        title: 'Dev',
        modifiedAt: new Date().toISOString(),
        status: 1,
        turns: [{
          id: crypto.randomUUID(),
          state: 'complete' as never,
          startedAt: new Date().toISOString(),
          message: { text: envelopeText, origin: { kind: MessageKind.User } },
          responseParts: [{ id: 'r1', kind: 'markdown' as never, content: 'Queue checked.' }],
          usage: undefined,
        }],
      },
    }
    installMinimalAgentHostBridge(new Map([[devBinding.agentHost.chatId, view]]))
    const onSelectGroupSession = vi.fn()

    render(
      <AgentHostPanel
        task={fixtureTasks[1]}
        target={devBinding.agentHost}
        onSelectGroupSession={onSelectGroupSession}
        onDetach={() => {}}
        onClose={() => {}}
      />,
    )

    expect(await screen.findByText('Group · Incident War Room')).toBeInTheDocument()
    expect(screen.getByText('@dev inspect gateway queue')).toBeInTheDocument()
    expect(screen.getByText('Single-track room context')).toBeInTheDocument()
  })

  it('organizes Group Sessions and individual Copilot/Codex sessions into unified SessionGroups and persists across reloads', () => {
    window.localStorage.clear()
    const { devBinding, testBinding } = createMockBindings()
    const devKey = sessionBindingKey(devBinding)
    const testKey = sessionBindingKey(testBinding)
    const roomId: GroupSessionId = `room:${crypto.randomUUID()}`
    const roomRecord: GroupSessionRecord = {
      id: roomId,
      taskId: 'T-0002',
      title: 'Groupchat1',
      createdAt: '2026-04-18T10:00:00.000Z',
      updatedAt: '2026-04-18T10:05:00.000Z',
      nextSeq: 1,
      participants: [
        { handle: 'dev', taskId: 'T-0002', target: devBinding.agentHost, labelSnapshot: 'Dev Backend Session', lastDeliveredSeq: 0 },
        { handle: 'test', taskId: 'T-0002', target: testBinding.agentHost, labelSnapshot: 'QA Test Session', lastDeliveredSeq: 0 },
      ],
      messages: [],
    }

    // 1. Initial unified tree puts both individual sessions and the Group Session as flat peers
    const baseTree = buildSessionTree(
      [devBinding, testBinding],
      { mode: 'manual', titles: {}, timestamps: {} },
      undefined,
      [roomRecord],
    )
    expect(baseTree.entries.map((entry) => entry.kind)).toEqual(['session', 'session', 'room'])
    expect(treeSessionKeys(baseTree.entries)).toEqual([devKey, testKey, roomId])

    // 2. Dragging the Group Session onto an individual session creates an organizational SessionGroup (grp:...)!
    const folderId = `grp:${crypto.randomUUID()}`
    const groupedLayout = moveSessionNode(baseTree.manual, roomId, { key: devKey, position: 'group' }, folderId)!
    expect(groupedLayout).toBeDefined()
    expect(groupedLayout.groups).toHaveLength(1)
    const createdFolder = groupedLayout.groups[0]
    expect(createdFolder.memberKeys).toEqual([devKey, roomId])

    // 3. Rebuilding the tree renders the folder containing both the individual session and the Group Session
    const groupedTree = buildSessionTree(
      [devBinding, testBinding],
      { mode: 'manual', titles: {}, timestamps: {} },
      groupedLayout,
      [roomRecord],
    )
    expect(groupedTree.entries).toHaveLength(2)
    expect(groupedTree.entries[0].kind).toBe('group')
    if (groupedTree.entries[0].kind === 'group') {
      expect(groupedTree.entries[0].members.map((member) => member.kind)).toEqual(['session', 'room'])
      expect(groupedTree.entries[0].members.map((member) => member.key)).toEqual([devKey, roomId])
    }

    // 4. Persisting via useWorkbenchSelection keeps room:<uuid> inside sessionGroups and sessionOrders across reloads!
    const workspaceRoot = 'Q:/src/github/TaskContinuum'
    const firstMount = renderHook(() => useWorkbenchSelection(workspaceRoot))
    act(() => {
      firstMount.result.current.setSessionLayout('T-0002', groupedTree.manual, true)
    })
    firstMount.unmount()

    const reloaded = renderHook(() => useWorkbenchSelection(workspaceRoot))
    expect(reloaded.result.current.sessionOrders['T-0002']).toEqual([devKey, roomId, testKey])
    expect(reloaded.result.current.sessionGroups['T-0002']?.groups[0]?.memberKeys).toEqual([devKey, roomId])

    // 5. Ungrouping cleanly restores both individual and Group Session nodes as flat top-level items
    const ungroupedLayout = ungroupSessions(groupedTree.manual, createdFolder.id)
    expect(ungroupedLayout.groups).toHaveLength(0)
    expect(ungroupedLayout.order).toEqual([devKey, roomId, testKey])
    reloaded.unmount()
  })

  it('hides the attach-image toolbar icon in GroupSessionPanel while preserving paste/drop image attachment, image-only send, and message thumbnails', async () => {
    const user = userEvent.setup()
    const { devBinding, testBinding } = createMockBindings()
    const groupId: GroupSessionId = `room:${crypto.randomUUID()}`
    const validPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jMpoAAAAASUVORK5CYII='
    const pngBytes = Uint8Array.from(atob(validPngBase64), (ch) => ch.charCodeAt(0))
    const pngFile = new File([pngBytes], 'ui-mockup.png', { type: 'image/png' })

    const initialGroup: GroupSessionRecord = {
      id: groupId,
      taskId: 'T-0002',
      title: 'Design Sync',
      createdAt: '2026-04-18T10:00:00.000Z',
      updatedAt: '2026-04-18T10:00:00.000Z',
      nextSeq: 1,
      participants: [
        { handle: 'dev', taskId: 'T-0002', target: devBinding.agentHost, labelSnapshot: 'Dev', lastDeliveredSeq: 0 },
        { handle: 'test', taskId: 'T-0002', target: testBinding.agentHost, labelSnapshot: 'Test', lastDeliveredSeq: 0 },
      ],
      messages: [],
    }

    const onSendMessage = vi.fn(async (req) => ({
      ...initialGroup,
      nextSeq: 2,
      messages: [{
        id: req.messageId,
        seq: 1,
        createdAt: '2026-04-18T10:01:00.000Z',
        sender: { kind: 'user' as const, displayName: 'Leon' },
        text: req.text,
        images: req.images,
        mentions: ['dev', 'test'],
        hop: 0,
        deliveries: [],
      }],
    }))

    function ImageGroupHarness() {
      const [groupState, setGroupState] = useState(initialGroup)
      return (
        <GroupSessionPanel
          task={fixtureTasks[1]}
          group={groupState}
          onSendMessage={async (req) => {
            const next = await onSendMessage(req)
            setGroupState(next)
            return next
          }}
          onResumeDelivery={vi.fn(async () => groupState)}
          onClose={() => {}}
        />
      )
    }

    render(<ImageGroupHarness />)

    // No Attach images icon button is rendered in GroupSessionPanel composer
    expect(screen.queryByRole('button', { name: 'Attach images' })).not.toBeInTheDocument()
    const sendBtn = screen.getByRole('button', { name: 'Send to Design Sync' })
    expect(sendBtn).toBeDisabled()

    // Pasting or dropping an image onto the composer attaches it cleanly!
    const composer = screen.getByRole('textbox', { name: 'Message group Design Sync' })
    fireEvent.drop(composer, {
      dataTransfer: {
        types: ['Files'],
        files: [pngFile],
      },
    })
    expect(await screen.findByRole('button', { name: 'Preview ui-mockup.png' })).toBeInTheDocument()

    // Image-only send (with empty draft text) is enabled!
    expect(sendBtn).toBeEnabled()
    await user.click(sendBtn)

    expect(onSendMessage).toHaveBeenCalledOnce()
    expect(onSendMessage.mock.calls[0][0].text).toBe('')
    expect(onSendMessage.mock.calls[0][0].images).toHaveLength(1)
    expect(onSendMessage.mock.calls[0][0].images?.[0]).toMatchObject({
      name: 'ui-mockup.png',
      mimeType: 'image/png',
      data: validPngBase64,
    })

    // Sent image renders inside the message bubble in the chat log
    const log = screen.getByRole('log', { name: 'Messages in Design Sync' })
    expect(await within(log).findByRole('button', { name: 'Preview ui-mockup.png' })).toBeInTheDocument()

    // Non-icon local file picker remains accessible via Group chat details ("choose image files…") and hidden file input!
    await user.click(screen.getByRole('button', { name: 'Group chat details' }))
    expect(screen.getByRole('button', { name: 'choose image files…' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'choose image files…' }))
    const secondFile = new File([pngBytes], 'picked-via-dialog.png', { type: 'image/png' })
    await user.upload(screen.getByLabelText('Image files'), secondFile)
    expect(await screen.findByRole('button', { name: 'Preview picked-via-dialog.png' })).toBeInTheDocument()
  })

  it('automatically syncs room history on open when another desktop views a Group Session and refreshes on F5', async () => {
    const { devBinding } = createMockBindings()
    const groupId: GroupSessionId = `room:${crypto.randomUUID()}`
    const emptyGroup: GroupSessionRecord = {
      id: groupId,
      taskId: 'T-0002',
      title: '发版Session Group+Codex',
      createdAt: '2026-04-18T10:00:00.000Z',
      updatedAt: '2026-04-18T10:00:00.000Z',
      nextSeq: 1,
      participants: [
        { handle: 'dev', taskId: 'T-0002', target: devBinding.agentHost, labelSnapshot: 'Dev', lastDeliveredSeq: 0 },
      ],
      messages: [],
    }
    const hydratedGroup: GroupSessionRecord = {
      ...emptyGroup,
      nextSeq: 3,
      updatedAt: '2026-04-18T10:05:00.000Z',
      messages: [
        {
          id: crypto.randomUUID(),
          seq: 1,
          createdAt: '2026-04-18T10:02:00.000Z',
          sender: { kind: 'user', displayName: 'Liang Chen', machineName: 'Desktop-A' },
          text: '新的功能，新建group sessions 并把config git push 上去',
          mentions: ['dev'],
          hop: 0,
          deliveries: [{
            handle: 'dev',
            taskId: 'T-0002',
            target: devBinding.agentHost,
            messageId: crypto.randomUUID(),
            state: 'replied',
            updatedAt: '2026-04-18T10:03:00.000Z',
          }],
        },
        {
          id: crypto.randomUUID(),
          seq: 2,
          createdAt: '2026-04-18T10:03:00.000Z',
          sender: {
            kind: 'session',
            handle: 'dev',
            label: 'Dev',
            taskId: 'T-0002',
            target: devBinding.agentHost,
          },
          text: '已完成异步非阻塞 Git Push 同步。',
          mentions: [],
          hop: 1,
          deliveries: [],
        },
      ],
    }

    let resolveSync!: (value: GroupSessionRecord) => void
    const onSyncHistory = vi.fn<(id: GroupSessionId) => Promise<GroupSessionRecord>>(
      () => new Promise<GroupSessionRecord>((resolve) => {
        resolveSync = resolve
      }),
    )

    function CrossDeviceHistoryHarness() {
      const [groupState, setGroupState] = useState(emptyGroup)
      return (
        <GroupSessionPanel
          task={fixtureTasks[1]}
          group={groupState}
          onSyncHistory={async (id) => {
            const synced = await onSyncHistory(id)
            setGroupState(synced)
            return synced
          }}
          onSendMessage={vi.fn(async () => groupState)}
          onResumeDelivery={vi.fn(async () => groupState)}
          onClose={() => {}}
        />
      )
    }

    render(<CrossDeviceHistoryHarness />)

    // Immediately calls syncHistory on mount and displays syncing status instead of "No messages yet"
    expect(onSyncHistory).toHaveBeenCalledTimes(1)
    expect(onSyncHistory).toHaveBeenCalledWith(groupId)
    expect(screen.getByText('Syncing room history from connected sessions…')).toBeInTheDocument()

    await act(async () => {
      resolveSync(hydratedGroup)
    })

    expect(await screen.findByText('新的功能，新建group sessions 并把config git push 上去')).toBeInTheDocument()
    expect(screen.getByText('已完成异步非阻塞 Git Push 同步。')).toBeInTheDocument()

    // Pressing F5 triggers a fresh history sync
    onSyncHistory.mockImplementationOnce(async () => hydratedGroup)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5' }))
    })
    expect(onSyncHistory).toHaveBeenCalledTimes(2)
  })

  it('wraps agent session replies in Teams-style light bubbles only inside GroupSessionPanel, leaving 1-on-1 AgentHostPanel flat', async () => {
    const { devBinding, testBinding } = createMockBindings()
    const groupId: GroupSessionId = `room:${crypto.randomUUID()}`
    const groupRecord: GroupSessionRecord = {
      id: groupId,
      taskId: 'T-0002',
      title: '发版Session Group+Codex',
      createdAt: '2026-12-07T05:50:00.000Z',
      updatedAt: '2026-12-07T05:54:00.000Z',
      nextSeq: 3,
      participants: [
        { handle: 'code-review', taskId: 'T-0002', target: devBinding.agentHost, labelSnapshot: 'code review', lastDeliveredSeq: 2 },
        { handle: 'wiki', taskId: 'T-0002', target: testBinding.agentHost, labelSnapshot: 'Wiki', lastDeliveredSeq: 2 },
      ],
      messages: [
        {
          id: crypto.randomUUID(),
          seq: 1,
          createdAt: '2026-12-07T05:52:25.272Z',
          sender: { kind: 'session', handle: 'code-review', label: 'code review', taskId: 'T-0002', target: devBinding.agentHost },
          text: '**群聊分支目前停在 `e0d7e44`，已核对远端。**',
          mentions: [],
          hop: 1,
          deliveries: [],
        },
        {
          id: crypto.randomUUID(),
          seq: 2,
          createdAt: '2026-12-07T05:53:10.000Z',
          sender: { kind: 'session', handle: 'wiki', label: 'Wiki', taskId: 'T-0002', target: testBinding.agentHost },
          text: '**Wiki / 文档侧现状：** 安装指南已就绪。',
          mentions: [],
          hop: 1,
          deliveries: [],
        },
      ],
    }

    const oneOnOneView: AgentHostView = {
      target: devBinding.agentHost,
      state: 'connected',
      protocolVersion: '1.0.0',
      canSend: true,
      readOnly: false,
      terminals: {},
      chat: {
        resource: devBinding.agentHost.chatId,
        title: 'code review',
        modifiedAt: '2026-12-07T05:54:00.000Z',
        status: 1,
        turns: [{
          id: crypto.randomUUID(),
          state: 'complete' as never,
          startedAt: '2026-12-07T05:52:00.000Z',
          message: { text: '现状', origin: { kind: MessageKind.User } },
          responseParts: [{ id: 'ans-1', kind: 'markdown' as never, content: '1-on-1 flat reply.' }],
          usage: undefined,
        }],
      },
    }
    installMinimalAgentHostBridge(new Map([[devBinding.agentHost.chatId, oneOnOneView]]))

    const { unmount } = render(
      <GroupSessionPanel
        task={fixtureTasks[1]}
        group={groupRecord}
        onSendMessage={vi.fn(async () => groupRecord)}
        onResumeDelivery={vi.fn(async () => groupRecord)}
        onClose={() => {}}
      />,
    )

    const groupPanel = screen.getByRole('complementary', { name: 'Group session 发版Session Group+Codex' })
    const agentCards = groupPanel.querySelectorAll('.message.group-message-assistant')
    expect(agentCards).toHaveLength(2)
    for (const card of agentCards) {
      expect(card.querySelector('.group-assistant-avatar')).not.toBeNull()
      expect(card.querySelector('.group-assistant-header .group-assistant-time')).not.toBeNull()
      expect(card.querySelector('.group-assistant-bubble .message-markdown')).not.toBeNull()
    }
    unmount()

    render(
      <AgentHostPanel
        task={fixtureTasks[1]}
        target={devBinding.agentHost}
        onDetach={() => {}}
        onClose={() => {}}
      />,
    )
    expect(await screen.findByText('1-on-1 flat reply.')).toBeInTheDocument()
    const singlePanel = screen.getByRole('complementary', { name: 'Agent Host task chat' })
    expect(singlePanel.querySelector('.group-message-assistant')).toBeNull()
    expect(singlePanel.querySelector('.group-assistant-bubble')).toBeNull()
  })

  it('atomically swaps a single titlebar-chat-host when switching between open task tabs without stacking headers', async () => {
    const user = userEvent.setup()
    installMinimalAgentHostBridge()
    const { owner, devBinding, testBinding } = createMockBindings()
    const multiTaskBindings: SessionBindings = {
      'T-0001': [devBinding],
      'T-0002': [testBinding],
    }
    const observedHeaderCounts: number[] = []

    function TaskSwitchHarness() {
      const [tree, setTree] = useState(() =>
        createInitialPaneTree(['T-0001', 'T-0002'], 'T-0001', {
          'T-0001': sessionBindingKey(devBinding),
          'T-0002': sessionBindingKey(testBinding),
        }),
      )
      const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null)
      return (
        <div>
          <div
            data-testid="task-switch-titlebar"
            ref={(el) => {
              setHeaderSlot(el)
              if (el && !el.dataset.observing) {
                el.dataset.observing = '1'
                const observer = new MutationObserver(() => {
                  observedHeaderCounts.push(el.querySelectorAll('.ahp-chat-header').length)
                })
                observer.observe(el, { childList: true, subtree: true })
              }
            }}
          />
          <PaneWorkspaceGrid
            tree={tree}
            onTreeChange={setTree}
            tasks={fixtureTasks}
            bindings={multiTaskBindings}
            orderedBindingsForTask={(id) => multiTaskBindings[id] ?? []}
            theme="light"
            unifiedHeaderTarget={headerSlot}
            cachedTitles={{
              [agentHostKey(devBinding.agentHost)]: devBinding.title,
              [agentHostKey({ ...testBinding.agentHost, owner })]: testBinding.title,
            }}
          />
        </div>
      )
    }

    render(<TaskSwitchHarness />)
    const titlebar = screen.getByTestId('task-switch-titlebar')
    expect(titlebar.querySelectorAll('.titlebar-chat-host')).toHaveLength(1)
    expect(titlebar.querySelectorAll('.ahp-chat-header')).toHaveLength(1)
    expect(within(titlebar).getByText('Dev Backend Session')).toBeInTheDocument()

    const tabs = screen.getByRole('tablist', { name: 'Open tasks' })
    const tab1 = within(tabs).getByRole('tab', { name: fixtureTasks[0].title })
    const tab2 = within(tabs).getByRole('tab', { name: fixtureTasks[1].title })

    // Switch Task 1 -> Task 2 -> Task 1 -> Task 2; at no mutation step may 2 headers coexist in titlebar!
    await user.click(tab2)
    expect(titlebar.querySelectorAll('.titlebar-chat-host')).toHaveLength(1)
    expect(titlebar.querySelectorAll('.ahp-chat-header')).toHaveLength(1)
    expect(within(titlebar).getByText('QA Test Session')).toBeInTheDocument()
    expect(within(titlebar).queryByText('Dev Backend Session')).not.toBeInTheDocument()

    await user.click(tab1)
    expect(titlebar.querySelectorAll('.titlebar-chat-host')).toHaveLength(1)
    expect(titlebar.querySelectorAll('.ahp-chat-header')).toHaveLength(1)
    expect(within(titlebar).getByText('Dev Backend Session')).toBeInTheDocument()
    expect(within(titlebar).queryByText('QA Test Session')).not.toBeInTheDocument()

    await user.click(tab2)
    expect(titlebar.querySelectorAll('.titlebar-chat-header')).toHaveLength(0)
    expect(titlebar.querySelectorAll('.ahp-chat-header')).toHaveLength(1)
    expect(within(titlebar).getByText('QA Test Session')).toBeInTheDocument()
    expect(Math.max(0, ...observedHeaderCounts)).toBeLessThanOrEqual(1)
  })

  it('offers non-blocking Fork Session -> target task in SessionContextMenu and enables independent Link for movable sub-chats', async () => {
    const user = userEvent.setup()
    const { owner, devBinding, bindings } = createMockBindings()
    const bridge = installMinimalAgentHostBridge()

    // 1. Right-click SessionContextMenu shows Fork Session with target task submenu and closes immediately on selection without blocking UI
    const onForkSession = vi.fn()
    const onClose = vi.fn()
    render(
      <SessionContextMenu
        target={{
          x: 100,
          y: 100,
          groupId: 'g1',
          taskId: 'T-0002',
          binding: devBinding,
        }}
        theme="dark"
        splitActive={false}
        splitOrientation="horizontal"
        canSwap={false}
        forkTasks={fixtureTasks}
        onForkSession={onForkSession}
        onClose={onClose}
      />,
    )

    const forkMenuItem = screen.getByRole('menuitem', { name: 'Fork Session' })
    fireEvent.mouseEnter(forkMenuItem.parentElement!)
    const submenu = await screen.findByRole('menu', { name: 'Fork session to task' })
    const otherTaskBtn = within(submenu).getByRole('menuitem', { name: new RegExp(fixtureTasks[0].id) })
    await user.click(otherTaskBtn)

    expect(onClose).toHaveBeenCalledOnce()
    expect(onForkSession).toHaveBeenCalledExactlyOnceWith(fixtureTasks[0].id)

    // 2. AgentHostSessionsSidebar distinguishes exact bound chat (`Linked to T-0002`) vs movable sibling sub-chat (`Sub-chat in T-0002 · Link as independent session`)
    bridge.list = vi.fn(async () => ({
      sessions: [
        {
          sessionId: devBinding.id,
          chatId: devBinding.agentHost.chatId,
          owner,
          title: 'Guide',
          provider: 'copilotcli',
          updatedAt: new Date().toISOString(),
          canSend: true,
        },
        {
          sessionId: devBinding.id,
          chatId: 'ahp-chat://sub-chat-1/parent',
          owner,
          title: '了解 agentproxy 模板',
          provider: 'copilotcli',
          updatedAt: new Date().toISOString(),
          canSend: true,
          movable: true,
        },
      ],
      warnings: [],
    }))
    bridge.promoteChat = vi.fn(async (target) => ({
      sessionId: 'ahp-session:/promoted-new-uuid',
      chatId: target.chatId,
      owner,
      title: '了解 agentproxy 模板',
      provider: 'copilotcli',
      updatedAt: new Date().toISOString(),
      canSend: true,
    }))

    const onLink = vi.fn(async () => {})
    render(
      <AgentHostSessionsSidebar
        taskId="T-0001"
        taskTitle="Another Task"
        taskReady={true}
        bindings={bindings}
        initialView="link"
        onLink={onLink}
        onCreated={async () => {}}
        onDevices={() => {}}
        onClose={() => {}}
      />,
    )

    const mainSection = await screen.findByLabelText('Host session Guide')
    expect(within(mainSection).getByText('Linked to T-0002')).toBeInTheDocument()
    expect(within(mainSection).getByRole('button', { name: 'Link Guide to T-0001' })).toBeDisabled()

    const subSection = await screen.findByLabelText('Host session 了解 agentproxy 模板')
    expect(within(subSection).getByText('Sub-chat in T-0002 · Link as independent session')).toBeInTheDocument()
    const subLinkBtn = within(subSection).getByRole('button', { name: 'Link 了解 agentproxy 模板 to T-0001' })
    expect(subLinkBtn).toBeEnabled()
    await user.click(subLinkBtn)
    expect(onLink).toHaveBeenCalledOnce()
  })
})
