import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageKind } from '@microsoft/agent-host-protocol'
import type { AgentHostBridge, AgentHostView } from '../src/shared/agentHost'
import { formatGroupSingleTrackEnvelope } from '../src/shared/groupSessions'
import type { GroupSessionBridge, GroupSessionId, GroupSessionRecord } from '../src/shared/groupSessions'
import { sessionBindingKey } from '../src/renderer/chat/sessionBindings'
import type { SessionBinding, SessionBindings } from '../src/renderer/chat/sessionBindings'
import { AgentHostPanel } from '../src/renderer/components/AgentHostPanel'
import { AgentHostSessionsSidebar } from '../src/renderer/components/AgentHostSessionsSidebar'
import { GroupSessionDialog } from '../src/renderer/components/GroupSessionDialog'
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

    function GridAndSidebarHarness() {
      const [tree, setTree] = useState(() => createInitialPaneTree(['T-0002'], 'T-0002', { 'T-0002': groupId }))
      const [groupState, setGroupState] = useState(initialGroup)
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
            activeKey={tree.root.kind === 'group' ? tree.root.sessions['T-0002'] ?? undefined : undefined}
            onSelect={(b) => setTree((cur) => createInitialPaneTree(['T-0002'], 'T-0002', { 'T-0002': sessionBindingKey(b) }, cur.activeGroupId))}
            onSelectGroupSession={(g) => setTree((cur) => createInitialPaneTree(['T-0002'], 'T-0002', { 'T-0002': g.id }, cur.activeGroupId))}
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

    // 1. Sidebar distinctly renders GROUP SESSIONS vs INDIVIDUAL SESSIONS
    const groupSection = screen.getByRole('region', { name: 'Group sessions for T-0002' })
    expect(within(groupSection).getByText('GROUP · 2')).toBeInTheDocument()
    expect(within(groupSection).getByText('@dev · @test')).toBeInTheDocument()
    expect(screen.getByText('INDIVIDUAL SESSIONS')).toBeInTheDocument()

    // 2. Unified titlebar slot contains ONLY the active Group Session header (no stacked headers)
    expect(titlebarSlot.querySelectorAll('.ahp-chat-header')).toHaveLength(1)
    expect(within(titlebarSlot).getByText('GROUP')).toBeInTheDocument()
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
    expect(within(titlebarSlot).queryByText('GROUP')).not.toBeInTheDocument()

    // 5. Inside Dev Session's 1-on-1 chat, the single-track envelope turn shows Group provenance + jumps back to the room on click!
    expect(await within(singlePanel).findByText('Group · API Contract Room')).toBeInTheDocument()
    expect(within(singlePanel).getByText('@dev check `/login` contract')).toBeInTheDocument()
    const jumpBackBtn = within(singlePanel).getByRole('button', { name: /Open group: API Contract Room/i })
    await user.click(jumpBackBtn)

    expect(await screen.findByRole('complementary', { name: 'Group session API Contract Room' })).toBeVisible()
    expect(titlebarSlot.querySelectorAll('.ahp-chat-header')).toHaveLength(1)
    expect(within(titlebarSlot).getByText('GROUP')).toBeInTheDocument()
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
})
