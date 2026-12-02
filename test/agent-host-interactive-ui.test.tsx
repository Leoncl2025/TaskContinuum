import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageKind } from '@microsoft/agent-host-protocol'
import type {
  ChatInputQuestionKind,
  ConfirmationOptionKind,
  PendingMessageKind,
  ResponsePartKind,
  ToolCallStatus,
} from '@microsoft/agent-host-protocol'
import type { AgentHostBridge, AgentHostView } from '../src/shared/agentHost'
import { AgentHostPanel } from '../src/renderer/components/AgentHostPanel'
import { fixtureTasks } from './task-fixture'

afterEach(() => {
  delete window.agentHost
  delete window.desktop
  delete window.remoteVSCode
})

function createInteractiveFixture() {
  const ownerId = crypto.randomUUID()
  const target = {
    sessionId: 'ahp-session:/interactive-session',
    chatId: 'ahp-chat:/interactive/main',
    owner: { clientId: ownerId, machineName: 'Run5' },
  }
  const listeners = new Set<Parameters<AgentHostBridge['onView']>[0]>()
  const view: AgentHostView = {
    target,
    state: 'connected',
    protocolVersion: '1.1.0',
    canSend: true,
    canSteer: false,
    canQueue: false,
    readOnly: false,
    terminals: {},
    sessionConfig: {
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
            type: 'boolean',
            title: 'Auto-approve tools',
            default: false,
            chatMutable: true,
          },
        },
      },
      values: { mode: 'interactive', autoApprove: false },
    },
    chat: {
      resource: target.chatId,
      title: 'Remote interactive chat',
      modifiedAt: '2026-12-02T12:00:00.000Z',
      status: 1,
      config: { values: { mode: 'interactive', autoApprove: false } },
      turns: [],
    },
  }
  let watchId = ''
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
    watch: vi.fn(async () => {
      watchId = crypto.randomUUID()
      for (const listener of listeners) listener({ id: watchId, view: structuredClone(view) })
      return watchId
    }),
    unwatch: vi.fn(async () => {}),
    loadHistory: vi.fn(async () => {}),
    terminal: vi.fn(async () => {}),
    releaseTerminal: vi.fn(async () => {}),
    onHistoryTransfer: vi.fn(() => () => {}),
    send: vi.fn(async () => {}),
    setPendingMessage: vi.fn(async () => {}),
    updatePendingMessage: vi.fn(async () => {}),
    removePendingMessage: vi.fn(async () => {}),
    confirmToolCall: vi.fn(async () => {}),
    completeInput: vi.fn(async () => {}),
    setChatConfig: vi.fn(async () => {}),
    resolveDelivery: vi.fn(async () => 'not-found' as const),
    cancel: vi.fn(async () => {}),
    onView: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  window.agentHost = bridge
  return {
    target,
    view,
    bridge,
    emit: () => {
      for (const listener of listeners) listener({ id: watchId, view: structuredClone(view) })
    },
  }
}

describe('AgentHostPanel steering, approvals, elicitations, and Autopilot UI', () => {
  it('steers with Ctrl+Enter, queues with Enter, deduplicates 1.1 steering mirror, and edits/toggles/removes pending items', async () => {
    const setup = createInteractiveFixture()
    const user = userEvent.setup()
    setup.view.canSend = false
    setup.view.canSteer = true
    setup.view.canQueue = true
    setup.view.chat!.activeTurn = {
      id: 'turn-active-1',
      startedAt: '2026-12-02T12:01:00.000Z',
      message: { text: 'Run full refactor', origin: { kind: MessageKind.User } },
      responseParts: [{ kind: 'markdown' as ResponsePartKind.Markdown, id: 'm1', content: 'Working...' }],
      usage: undefined,
    }

    render(<AgentHostPanel task={fixtureTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    await screen.findByText('Working...')

    const composer = screen.getByRole('textbox', { name: 'Message Agent Host' })
    await user.type(composer, 'Skip docs for now')
    await user.keyboard('{Control>}{Enter}{/Control}')
    expect(setup.bridge.setPendingMessage).toHaveBeenCalledWith(
      setup.target,
      expect.any(String),
      'steering',
      'Skip docs for now',
      undefined,
      undefined,
      'turn-active-1',
    )
    expect(composer).toHaveValue('')

    // Queue a second message with Enter while activeTurn is running.
    await user.type(composer, 'Run vitest after refactor{Enter}')
    expect(setup.bridge.setPendingMessage).toHaveBeenLastCalledWith(
      setup.target,
      expect.any(String),
      'queued',
      'Run vitest after refactor',
      undefined,
      undefined,
      undefined,
    )

    // Simulate AHP 1.1.0 mirroring steering into BOTH steeringMessage and queuedMessages: UI must render it only once!
    const steerEntry = {
      id: 'steer-1',
      kind: 'steering' as PendingMessageKind.Steering,
      message: { text: 'Skip docs for now', origin: { kind: MessageKind.User } },
    }
    const queueEntry = {
      id: 'queue-1',
      kind: 'queued' as PendingMessageKind.Queued,
      message: { text: 'Run vitest after refactor', origin: { kind: MessageKind.User } },
    }
    act(() => {
      setup.view.chat!.steeringMessage = steerEntry
      setup.view.chat!.queuedMessages = [steerEntry, queueEntry]
      setup.emit()
    })

    const region = screen.getByRole('region', { name: 'Pending session messages' })
    expect(within(region).getAllByText('Skip docs for now')).toHaveLength(1)
    expect(within(region).getByText('Run vitest after refactor')).toBeInTheDocument()

    // Edit the queued message in place and remove the steering message.
    const editButtons = within(region).getAllByRole('button', { name: 'Edit' })
    await user.click(editButtons[1])
    const editBox = within(region).getByRole('textbox', { name: 'Edit pending message' })
    await user.clear(editBox)
    await user.type(editBox, 'Run vitest and eslint')
    await user.click(within(region).getByRole('button', { name: 'Save' }))
    expect(setup.bridge.updatePendingMessage).toHaveBeenLastCalledWith(setup.target, 'queue-1', {
      expectedKind: 'queued',
      text: 'Run vitest and eslint',
    })

    await user.click(within(region).getByRole('button', { name: 'Remove steering message' }))
    expect(setup.bridge.removePendingMessage).toHaveBeenCalledExactlyOnceWith(setup.target, 'steer-1', 'steering')
  })

  it('completes tool confirmations with server options and answers multi-field input requests without leaving the chat', async () => {
    const setup = createInteractiveFixture()
    const user = userEvent.setup()
    setup.view.canSend = false
    setup.view.canSteer = true
    setup.view.canQueue = true
    setup.view.chat!.activeTurn = {
      id: 'turn-approval-1',
      startedAt: '2026-12-02T12:05:00.000Z',
      message: { text: 'Deploy staging', origin: { kind: MessageKind.User } },
      responseParts: [
        {
          kind: 'toolCall' as ResponsePartKind.ToolCall,
          toolCall: {
            toolCallId: 'tc-shell-1',
            toolName: 'powershell',
            displayName: 'Run deployment script',
            status: 'pending-confirmation' as ToolCallStatus.PendingConfirmation,
            confirmationTitle: 'Execute deployment command',
            invocationMessage: 'scripts/deploy.ps1 -Env staging',
            toolInput: 'scripts/deploy.ps1 -Env staging',
            editable: true,
            options: [
              { id: 'allow-once', label: 'Allow Once', kind: 'approve' as ConfirmationOptionKind.Approve },
              { id: 'allow-session', label: 'Allow in this Session', kind: 'approve' as ConfirmationOptionKind.Approve, group: 1 },
              { id: 'skip', label: 'Skip', kind: 'deny' as ConfirmationOptionKind.Deny, group: 2 },
            ],
          },
        },
        {
          kind: 'inputRequest' as ResponsePartKind.InputRequest,
          request: {
            id: 'ask-region-1',
            message: 'Confirm rollout parameters',
            questions: [
              {
                id: 'region',
                kind: 'single-select' as ChatInputQuestionKind.SingleSelect,
                title: 'Region',
                message: 'Target region',
                required: true,
                options: [
                  { id: 'wus2', label: 'West US 2', recommended: true },
                  { id: 'eus2', label: 'East US 2' },
                ],
              },
              {
                id: 'notes',
                kind: 'text' as ChatInputQuestionKind.Text,
                title: 'Release tag',
                message: 'Enter release tag',
                required: true,
              },
            ],
          },
        },
      ],
      usage: undefined,
    }

    render(<AgentHostPanel task={fixtureTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)
    const header = screen.getByLabelText('Chat header')
    await within(header).findByText('Input needed')

    // Edit parameters and click "Allow in this Session".
    const paramBox = screen.getByRole('textbox', { name: 'Parameters for Run deployment script' })
    await user.clear(paramBox)
    await user.type(paramBox, 'scripts/deploy.ps1 -Env staging -DryRun')
    await user.click(screen.getByRole('button', { name: 'Allow in this Session' }))
    expect(setup.bridge.confirmToolCall).toHaveBeenCalledExactlyOnceWith(setup.target, {
      stage: 'parameter',
      turnId: 'turn-approval-1',
      toolCallId: 'tc-shell-1',
      approved: true,
      selectedOptionId: 'allow-session',
      editedToolInput: 'scripts/deploy.ps1 -Env staging -DryRun',
    })

    // Submitting without required text shows validation alert first, then succeeds when filled.
    const inputCard = screen.getByRole('group', { name: 'Input required on Run5' })
    await user.click(within(inputCard).getByRole('button', { name: 'Submit' }))
    expect(within(inputCard).getByRole('alert')).toHaveTextContent('Release tag')
    expect(setup.bridge.completeInput).not.toHaveBeenCalled()

    await user.type(within(inputCard).getByRole('textbox', { name: 'Release tag' }), 'v0.2.6-rc1')
    await user.click(within(inputCard).getByRole('button', { name: 'Submit' }))
    expect(setup.bridge.completeInput).toHaveBeenCalledExactlyOnceWith(setup.target, {
      requestId: 'ask-region-1',
      response: 'accept',
      answers: {
        region: { state: 'submitted', value: { kind: 'selected', value: 'wus2' } },
        notes: { state: 'submitted', value: { kind: 'text', value: 'v0.2.6-rc1' } },
      },
    })
  })

  it('toggles single-chat Autopilot and extra chatMutable properties on AHP 1.1.0', async () => {
    const setup = createInteractiveFixture()
    const user = userEvent.setup()
    render(<AgentHostPanel task={fixtureTasks[1]} target={setup.target} onDetach={vi.fn()} onClose={vi.fn()} />)

    const autopilotSwitch = await screen.findByRole('switch', { name: 'Autopilot' })
    expect(autopilotSwitch).toHaveAttribute('aria-checked', 'false')

    await user.click(autopilotSwitch)
    expect(setup.bridge.setChatConfig).toHaveBeenCalledWith(setup.target, { mode: 'autopilot' })

    act(() => {
      setup.view.chat!.config = { values: { mode: 'autopilot', autoApprove: false } }
      setup.emit()
    })
    expect(screen.getByRole('switch', { name: 'Autopilot' })).toHaveAttribute('aria-checked', 'true')

    // Open extra per-chat config popover and toggle boolean autoApprove!
    await user.click(screen.getByRole('button', { name: 'Chat configuration' }))
    const dialog = screen.getByRole('dialog', { name: 'Chat configuration' })
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Auto-approve tools' }), '0')
    expect(setup.bridge.setChatConfig).toHaveBeenLastCalledWith(setup.target, { autoApprove: true })
  })
})
