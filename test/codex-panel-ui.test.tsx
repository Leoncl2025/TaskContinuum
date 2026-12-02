import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentHostBridge, AgentHostTarget, AgentHostView } from '../src/shared/agentHost'
import type { TaskRecord } from '../src/shared/tasks'
import { AgentHostPanel } from '../src/renderer/components/AgentHostPanel'

const taskFixture: TaskRecord = {
  id: 'T-0099',
  title: 'Support Codex Harness',
  kind: 'feature',
  status: 'in-progress',
  priority: 'P1',
  owner: 'leon',
  summary: 'Support Codex app-server harness',
  goal: 'Full interactive Codex support',
  nextAction: 'Verify UI',
  requirements: [],
  plan: [],
  checklist: [],
}

const codexTarget: AgentHostTarget = {
  sessionId: 'codex:/thr_ui_test_1',
  chatId: 'ahp-chat:/codex/thr_ui_test_1',
  owner: { clientId: '2d7c4cbe-16de-43ed-81dc-36a1bc7301a2', machineName: 'Runner3' },
}

describe('AgentHostPanel Codex harness interactive UI', () => {
  let emitView: ((event: { id: string; view: AgentHostView }) => void) | undefined
  let bridge: AgentHostBridge

  beforeEach(() => {
    localStorage.clear()
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '')
    })
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute('open')
    })

    bridge = {
      list: vi.fn(async () => ({ sessions: [], warnings: [] })),
      localCreationHosts: vi.fn(async () => []),
      localCreations: vi.fn(async () => []),
      createLocal: vi.fn(),
      localCreationStatus: vi.fn(),
      creationWorkers: vi.fn(async () => []),
      creations: vi.fn(async () => []),
      create: vi.fn(),
      creationStatus: vi.fn(),
      bindCreation: vi.fn(),
      abandonCreation: vi.fn(),
      models: vi.fn(async () => [{
        id: 'gpt-5.3-codex',
        name: 'GPT-5.3 Codex',
        provider: 'codex',
        configSchema: {
          type: 'object' as const,
          properties: {
            reasoningEffort: { type: 'string' as const, title: 'Reasoning effort', enum: ['low', 'high', 'xhigh'], default: 'high' },
            mode: { type: 'string' as const, title: 'Mode', enum: ['interactive', 'plan'], enumLabels: ['Agent', 'Plan'], default: 'interactive' },
          },
        },
      }]),
      watch: vi.fn(async () => 'watch-codex-1'),
      unwatch: vi.fn(async () => {}),
      loadHistory: vi.fn(async () => {}),
      terminal: vi.fn(async () => {}),
      releaseTerminal: vi.fn(async () => {}),
      send: vi.fn(async () => {}),
      steer: vi.fn(async () => {}),
      confirmToolCall: vi.fn(async () => {}),
      respondToInput: vi.fn(async () => {}),
      resolveDelivery: vi.fn(async () => 'confirmed' as const),
      cancel: vi.fn(async () => {}),
      rename: vi.fn(async () => {}),
      onView: vi.fn((listener) => {
        emitView = listener
        return () => { emitView = undefined }
      }),
      onHistoryTransfer: vi.fn(() => () => {}),
    }
    Reflect.set(window, 'agentHost', bridge)
  })

  afterEach(() => {
    cleanup()
    Reflect.deleteProperty(window, 'agentHost')
  })

  it('renders Codex branding, interactive tool approval buttons, structured user input questions, fileEdit diff viewer, and live turn steering', async () => {
    render(
      <AgentHostPanel
        task={taskFixture}
        target={codexTarget}
        onDetach={() => {}}
        onClose={() => {}}
      />,
    )

    await waitFor(() => expect(bridge.watch).toHaveBeenCalledWith(codexTarget))

    emitView?.({
      id: 'watch-codex-1',
      view: {
        target: codexTarget,
        state: 'connected',
        provider: 'codex',
        protocolVersion: '1.0.0',
        canSend: false,
        readOnly: false,
        terminals: {},
        chat: {
          resource: codexTarget.chatId,
          title: 'Refactor auth middleware',
          status: 24 as never,
          modifiedAt: '2026-12-02T12:00:00.000Z',
          turns: [{
            id: 'turn-completed-1',
            startedAt: '2026-12-02T11:58:00.000Z',
            duration: 1800,
            state: 'complete' as never,
            usage: undefined,
            message: {
              text: 'Update auth.ts',
              origin: { kind: 'user' as never },
              model: { id: 'gpt-5.3-codex', config: { reasoningEffort: 'xhigh', mode: 'plan' } },
            },
            responseParts: [{
              kind: 'toolCall' as never,
              toolCall: {
                status: 'completed' as never,
                toolCallId: 'fc-1',
                toolName: 'fileChange',
                displayName: 'Edit files',
                invocationMessage: 'Edit auth.ts',
                pastTenseMessage: 'Edited auth.ts',
                confirmed: 'not-needed' as never,
                success: true,
                content: [{
                  type: 'fileEdit' as never,
                  after: { uri: 'file:///C:/repo/src/auth.ts', content: { uri: 'file:///C:/repo/src/auth.ts' } },
                  diff: { added: 3, removed: 1 },
                  _meta: {
                    path: 'src/auth.ts',
                    kind: 'update',
                    patch: '@@ -10,2 +10,4 @@\n-return false\n+if (!token) return false\n+return verify(token)\n+// ok',
                  },
                } as never],
              },
            }],
          }],
          activeTurn: {
            id: 'turn-active-2',
            startedAt: '2026-12-02T12:00:00.000Z',
            usage: undefined,
            message: { text: 'Deploy to staging', origin: { kind: 'user' as never } },
            responseParts: [
              {
                kind: 'toolCall' as never,
                toolCall: {
                  status: 'pending-confirmation' as never,
                  toolCallId: 'cmd-approve-1',
                  toolName: 'commandExecution',
                  displayName: 'Run command',
                  confirmationTitle: 'Allow deployment script',
                  invocationMessage: '`./scripts/deploy.sh staging`',
                  options: [
                    { id: 'accept', label: 'Approve', kind: 'approve' as never },
                    { id: 'acceptForSession', label: 'Approve for session', kind: 'approve' as never },
                    { id: 'decline', label: 'Deny', kind: 'deny' as never },
                  ],
                },
              },
              {
                kind: 'inputRequest' as never,
                request: {
                  id: 'req-region-1',
                  message: 'Choose deployment region:',
                  questions: [{
                    id: 'region',
                    title: 'Region',
                    message: 'Select cloud region',
                    required: true,
                    kind: 'single-select' as never,
                    allowFreeformInput: true,
                    options: [
                      { id: 'us-east', label: 'US East', recommended: true },
                      { id: 'eu-west', label: 'EU West' },
                    ],
                  }],
                },
              },
            ],
          },
        },
      },
    })

    // 1. Verify Codex branding in header, assistant turn, and composer placeholder!
    expect(await screen.findByText('Codex @ Runner3')).toBeTruthy()
    expect(screen.getAllByText('Codex').length).toBeGreaterThanOrEqual(1)
    const composer = screen.getByRole('textbox', { name: 'Message Agent Host' })
    expect(composer.getAttribute('placeholder')).toBe('Message Codex')

    // 2. Verify FileEdit diff card and expandable unified patch!
    fireEvent.click(screen.getByLabelText('Edit files, completed'))
    expect(await screen.findByText('+3')).toBeTruthy()
    expect(screen.getByText('-1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'View diff' }))
    expect(await screen.findByLabelText('Diff for src/auth.ts')).toBeTruthy()

    // 3. Verify interactive Tool Approval card!
    fireEvent.click(screen.getByRole('button', { name: 'Approve for session' }))
    await waitFor(() => {
      expect(bridge.confirmToolCall).toHaveBeenCalledWith(codexTarget, {
        turnId: 'turn-active-2',
        toolCallId: 'cmd-approve-1',
        approved: true,
        resultConfirmation: undefined,
        selectedOptionId: 'acceptForSession',
      })
    })

    // 4. Verify interactive Input Request card!
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
    await waitFor(() => {
      expect(bridge.respondToInput).toHaveBeenCalledWith(codexTarget, {
        requestId: 'req-region-1',
        response: 'accept',
        answers: {
          region: {
            state: 'submitted',
            value: { kind: 'selected', value: 'us-east' },
          },
        },
      })
    })

    // 5. Verify live mid-turn Steer button!
    fireEvent.change(composer, { target: { value: 'Skip smoke test if already green' } })
    const steerBtn = await screen.findByRole('button', { name: 'Steer active response' })
    fireEvent.click(steerBtn)
    await waitFor(() => {
      expect(bridge.steer).toHaveBeenCalledWith(
        codexTarget,
        expect.any(String),
        'Skip smoke test if already green',
        undefined,
        'turn-active-2',
      )
    })
    expect((composer as HTMLTextAreaElement).value).toBe('')
  })

  it('validates empty required number questions, preserves steer draft when steering fails, and re-renders updated fileEdit diffs', async () => {
    vi.mocked(bridge.steer!).mockRejectedValueOnce(new Error('Active turn finished before steer could apply.'))

    render(
      <AgentHostPanel
        task={taskFixture}
        target={codexTarget}
        onDetach={() => {}}
        onClose={() => {}}
      />,
    )

    await waitFor(() => expect(bridge.watch).toHaveBeenCalledWith(codexTarget))

    const baseTurn = {
      id: 'turn-diff-1',
      startedAt: '2026-12-02T11:58:00.000Z',
      duration: 1800,
      state: 'complete' as never,
      usage: undefined,
      message: { text: 'Edit config.ts', origin: { kind: 'user' as never } },
      responseParts: [{
        kind: 'toolCall' as never,
        toolCall: {
          status: 'completed' as never,
          toolCallId: 'fc-diff-1',
          toolName: 'fileChange',
          displayName: 'Edit files',
          invocationMessage: 'Edit config.ts',
          pastTenseMessage: 'Edited config.ts',
          confirmed: 'not-needed' as never,
          success: true,
          content: [{
            type: 'fileEdit' as never,
            after: { uri: 'file:///C:/repo/src/config.ts', content: { uri: 'file:///C:/repo/src/config.ts' } },
            diff: { added: 2, removed: 1 },
            _meta: { path: 'src/config.ts', kind: 'update', patch: '@@ -1 +1,2 @@\n-a\n+b\n+c' },
          } as never],
        },
      }],
    }

    emitView?.({
      id: 'watch-codex-1',
      view: {
        target: codexTarget,
        state: 'connected',
        provider: 'codex',
        protocolVersion: '1.0.0',
        canSend: false,
        readOnly: false,
        terminals: {},
        chat: {
          resource: codexTarget.chatId,
          title: 'Validation check',
          status: 24 as never,
          modifiedAt: '2026-12-02T12:00:00.000Z',
          turns: [baseTurn],
          activeTurn: {
            id: 'turn-active-num',
            startedAt: '2026-12-02T12:01:00.000Z',
            usage: undefined,
            message: { text: 'Configure retries', origin: { kind: 'user' as never } },
            responseParts: [{
              kind: 'inputRequest' as never,
              request: {
                id: 'req-num-1',
                message: 'Specify retry count:',
                questions: [{
                  id: 'retries',
                  title: 'Max retries',
                  message: 'How many retries?',
                  required: true,
                  kind: 'number' as never,
                }],
              },
            }],
          },
        },
      },
    })

    // 1. Clicking Submit with an empty required number field rejects instead of sending 0!
    fireEvent.click(await screen.findByRole('button', { name: 'Submit' }))
    expect(await screen.findByText('Enter a valid number for: Max retries')).toBeTruthy()
    expect(bridge.respondToInput).not.toHaveBeenCalled()

    // 2. Rejected steer preserves the user's draft text and displays the error!
    const composer = screen.getByRole('textbox', { name: 'Message Agent Host' }) as HTMLTextAreaElement
    fireEvent.change(composer, { target: { value: 'Keep my draft on error' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Steer active response' }))
    expect(await screen.findByText('Active turn finished before steer could apply.')).toBeTruthy()
    expect(composer.value).toBe('Keep my draft on error')

    // 3. Re-emitting the completed turn with updated fileEdit diff counts updates the UI!
    fireEvent.click(screen.getByLabelText('Edit files, completed'))
    expect(await screen.findByText('+2')).toBeTruthy()

    emitView?.({
      id: 'watch-codex-1',
      view: {
        target: codexTarget,
        state: 'connected',
        provider: 'codex',
        protocolVersion: '1.0.0',
        canSend: true,
        readOnly: false,
        terminals: {},
        chat: {
          resource: codexTarget.chatId,
          title: 'Validation check',
          status: 1 as never,
          modifiedAt: '2026-12-02T12:02:00.000Z',
          turns: [{
            ...baseTurn,
            responseParts: [{
              kind: 'toolCall' as never,
              toolCall: {
                status: 'completed' as never,
                toolCallId: 'fc-diff-1',
                toolName: 'fileChange',
                displayName: 'Edit files',
                invocationMessage: 'Edit config.ts',
                pastTenseMessage: 'Edited config.ts',
                confirmed: 'not-needed' as never,
                success: true,
                content: [{
                  type: 'fileEdit' as never,
                  after: { uri: 'file:///C:/repo/src/config.ts', content: { uri: 'file:///C:/repo/src/config.ts' } },
                  diff: { added: 9, removed: 4 },
                  _meta: { path: 'src/config.ts', kind: 'update', patch: '@@ -1,4 +1,9 @@\n+updated' },
                } as never],
              },
            }],
          }],
        },
      },
    })

    expect(await screen.findByText('+9')).toBeTruthy()
    expect(screen.getByText('-4')).toBeTruthy()
  })
})
