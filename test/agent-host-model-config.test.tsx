import { useState } from 'react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { ConfigSchema } from '@microsoft/agent-host-protocol'
import { AgentHostModelConfig, AgentHostModelOptions, AgentHostSessionConfigOptions } from '../src/renderer/components/AgentHostModelConfig'
import { formatRequestedModelSummary } from '../src/renderer/chat/turnModelSummary'
import type { AgentHostSessionConfigView } from '../src/shared/agentHost'
import { agentHostModelConfigSchema, modelConfigErrors, sanitizeInheritedModelSelection } from '../src/shared/agentHostModelConfig'
import type { ModelConfig } from '../src/shared/agentHostModelConfig'
import { modelConfigFixture } from './agent-host-model-fixture'

describe('Host model configuration', () => {
  it('keeps options collapsed, summarizes defaults and segmented track overrides, and supports keyboard and outside dismissal', async () => {
    const changed = vi.fn()
    function Harness() {
      const [config, setConfig] = useState<ModelConfig>({})
      return <><AgentHostModelOptions schema={modelConfigFixture} config={config} disabled={false} onChange={(value) => { setConfig(value); changed(value) }} /><button>Outside</button></>
    }
    const user = userEvent.setup()
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: 'Model options' })
    expect(trigger).toHaveTextContent('Medium · 272K')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    trigger.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('dialog', { name: 'Model options' })).toHaveFocus()
    const contextTrack = screen.getByRole('radiogroup', { name: 'Context Size' })
    await user.click(within(contextTrack).getByRole('radio', { name: '872K' }))
    expect(changed).toHaveBeenLastCalledWith({ contextSize: 872000 })
    expect(trigger).toHaveTextContent('Medium · 872K')
    // Arrow key slides across the segmented track
    await user.keyboard('{ArrowLeft}')
    expect(changed).toHaveBeenLastCalledWith({ contextSize: 272000 })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    await user.click(trigger)
    await user.click(screen.getByRole('button', { name: 'Outside' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.click(trigger)
    await user.click(screen.getByRole('button', { name: 'Reset model options to defaults' }))
    expect(trigger).toHaveTextContent('Medium · 272K')
    await user.click(screen.getByRole('button', { name: 'Close model options' }))
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await user.click(trigger)
    await user.tab()
    expect(screen.getByRole('button', { name: 'Close model options' })).toHaveFocus()
    await user.tab({ shift: true })
    expect(trigger).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('hides absent options and internal vscode.* keys while allowing inspecting locked options and resetting stale overrides', async () => {
    const changed = vi.fn()
    const user = userEvent.setup()
    const { rerender } = render(<AgentHostModelOptions config={{}} disabled={false} onChange={changed} />)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()

    // Internal vscode.* duplicate keys do not render duplicate Effort Level tracks or summary items
    const schemaWithInternal: ConfigSchema = {
      type: 'object',
      properties: {
        ...modelConfigFixture.properties,
        'vscode.thinkingLevel': { type: 'string', title: 'Thinking Level', enum: ['low', 'medium', 'high'], enumLabels: ['Low', 'Medium', 'High'], default: 'high' },
      },
    }
    rerender(<AgentHostModelOptions schema={schemaWithInternal} config={{ thinkingLevel: 'max' }} disabled onChange={changed} />)
    expect(screen.getByRole('button', { name: 'Model options' })).toHaveTextContent('Max · 272K')
    await user.click(screen.getByRole('button', { name: 'Model options' }))
    expect(screen.getAllByRole('radiogroup', { name: 'Thinking Level' })).toHaveLength(1)
    expect(within(screen.getByRole('radiogroup', { name: 'Thinking Level' })).getByRole('radio', { name: 'Max' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Reset model options to defaults' })).toBeDisabled()
    rerender(<AgentHostModelOptions config={{ thinkingLevel: 'max' }} disabled={false} onChange={changed} />)
    await user.click(screen.getByRole('button', { name: 'Reset model options to defaults' }))
    expect(changed).toHaveBeenCalledExactlyOnceWith({})
  })

  it('renders Copilot Agent mode and Permissions as segmented tracks', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    const sessionConfig: AgentHostSessionConfigView = {
      mode: {
        key: 'mode',
        title: 'Agent mode',
        channel: 'session',
        currentValue: 'interactive',
        options: [
          { value: 'interactive', label: 'Interactive', description: 'Step-by-step collaboration', icon: 'comment-discussion' },
          { value: 'plan', label: 'Plan', description: 'Plan first, execute when ready', icon: 'tasklist' },
          { value: 'autopilot', label: 'Autopilot', description: 'Works autonomously within permissions', icon: 'rocket' },
        ],
      },
      autoApprove: {
        key: 'autoApprove',
        title: 'Permissions',
        channel: 'session',
        currentValue: 'default',
        options: [
          { value: 'default', label: 'Manual', description: 'Asks when approval settings don’t apply', icon: 'key' },
          { value: 'assisted', label: 'Assisted', description: 'Evaluates risk before running tools', icon: 'sparkle' },
          { value: 'autoApprove', label: 'Allow all', description: 'Runs tool calls without asking', icon: 'warning' },
        ],
      },
    }
    render(<AgentHostSessionConfigOptions sessionConfig={sessionConfig} disabled={false} onChange={onChange} />)
    const trigger = screen.getByRole('button', { name: 'Agent mode and permissions' })
    expect(trigger).toHaveTextContent('Interactive · Manual')
    await user.click(trigger)
    await user.click(within(screen.getByRole('radiogroup', { name: 'Agent mode' })).getByRole('radio', { name: 'Autopilot' }))
    expect(onChange).toHaveBeenLastCalledWith({ mode: 'autopilot' })
    await user.click(within(screen.getByRole('radiogroup', { name: 'Permissions' })).getByRole('radio', { name: 'Allow all' }))
    expect(onChange).toHaveBeenLastCalledWith({ autoApprove: 'autoApprove' })
  })

  it('does not submit a chat when confirming a free-form option with Enter', async () => {
    const submitted = vi.fn()
    const user = userEvent.setup()
    render(<form onSubmit={(event) => { event.preventDefault(); submitted() }}>
      <AgentHostModelOptions schema={{ type: 'object', properties: { budget: { type: 'number', title: 'Budget' } } }} config={{ budget: 42 }} disabled={false} onChange={vi.fn()} />
      <button type="submit">Send</button>
    </form>)
    await user.click(screen.getByRole('button', { name: 'Model options' }))
    await user.click(screen.getByRole('spinbutton', { name: 'Budget' }))
    await user.keyboard('{Enter}')
    expect(submitted).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('preserves schema metadata and validates defaults, required options, types, and enum membership', () => {
    expect(agentHostModelConfigSchema.parse(modelConfigFixture)).toEqual(modelConfigFixture)
    expect(modelConfigErrors(modelConfigFixture, {})).toEqual([])
    expect(modelConfigErrors(modelConfigFixture, { thinkingLevel: 'max', contextSize: 872000 })).toEqual([])
    expect(modelConfigErrors(modelConfigFixture, { contextSize: '872000' })).toEqual([expect.stringContaining('unsupported value')])
    expect(modelConfigErrors(modelConfigFixture, { thinkingLevel: 'ultra' })).toHaveLength(1)
    expect(modelConfigErrors(undefined, { thinkingLevel: 'max' })).toEqual(['Unknown model option: thinkingLevel.'])
    const schema: ConfigSchema = { type: 'object', required: ['count', 'text'], properties: { count: { type: 'number', title: 'Count', default: 0 }, text: { type: 'string', title: 'Text' }, fixed: { type: 'boolean', title: 'Fixed', readOnly: true, default: false } } }
    expect(modelConfigErrors(schema, {})).toEqual(['Text requires an explicit value.'])
    expect(modelConfigErrors(schema, { text: '' })).toEqual([])
    expect(modelConfigErrors(schema, { text: '', count: NaN })).toHaveLength(1)
    expect(modelConfigErrors(schema, { text: '', fixed: false })).toEqual(['Fixed is read-only. Reset it to Default.'])
    expect(modelConfigErrors(schema, { text: '', constructor: 'not a property' })).toEqual(['Unknown model option: constructor.'])
  })

  it('round-trips boolean and null enums, free text and numbers, and reset without coercion', async () => {
    const changed = vi.fn()
    const schema: ConfigSchema = { type: 'object', properties: {
      flag: { type: 'boolean', title: 'Feature flag', default: false },
      mode: { type: 'string', title: 'Mode', enum: [null, 'default'], enumLabels: ['None', 'Literal default'] },
      text: { type: 'string', title: 'Instructions' },
      number: { type: 'number', title: 'Budget' },
      locked: { type: 'string', title: 'Locked', enum: ['fixed'], default: 'fixed', readOnly: true },
    } }
    function Harness() {
      const [config, setConfig] = useState<ModelConfig>({})
      return <AgentHostModelConfig schema={schema} config={config} disabled={false} onChange={(value) => { setConfig(value); changed(value) }} />
    }
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(within(screen.getByRole('radiogroup', { name: 'Feature flag' })).getByRole('radio', { name: 'false' }))
    await user.click(within(screen.getByRole('radiogroup', { name: 'Mode' })).getByRole('radio', { name: 'None' }))
    expect(changed).toHaveBeenLastCalledWith({ flag: false, mode: null })
    await user.click(within(screen.getByRole('radiogroup', { name: 'Mode' })).getByRole('radio', { name: 'Literal default' }))
    const defaults = screen.getAllByRole('checkbox')
    await user.click(defaults[0])
    await user.type(screen.getByRole('textbox', { name: 'Instructions' }), 'custom')
    await user.click(defaults[1])
    const budget = screen.getByRole('spinbutton', { name: 'Budget' })
    await user.clear(budget)
    await user.type(budget, '42')
    expect(changed).toHaveBeenLastCalledWith({ flag: false, mode: 'default', text: 'custom', number: 42 })
    expect(within(screen.getByRole('radiogroup', { name: 'Locked' })).getByRole('radio', { name: 'fixed' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Reset model options to defaults' }))
    expect(changed).toHaveBeenLastCalledWith({})
  })

  it('displays unsupported structured options rather than silently offering invalid values', () => {
    const schema: ConfigSchema = { type: 'object', properties: { structured: { type: 'object', title: 'Structured option', default: { enabled: true } } } }
    expect(agentHostModelConfigSchema.parse(schema)).toEqual(schema)
    render(<AgentHostModelConfig schema={schema} config={{}} disabled={false} onChange={vi.fn()} />)
    expect(screen.getByText(/object options cannot be sent/)).toBeInTheDocument()
  })

  it('allows clearing stale overrides when a refreshed model no longer advertises a schema', async () => {
    const changed = vi.fn()
    render(<AgentHostModelConfig config={{ thinkingLevel: 'max' }} disabled={false} onChange={changed} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Reset model options to defaults' }))
    expect(changed).toHaveBeenCalledExactlyOnceWith({})
  })

  it('strips VS Code internal provenance, unknown, and readOnly keys from inherited model selections and summaries', () => {
    const nativeTurnModel = {
      id: 'gpt-6.1-sol',
      config: {
        contextSize: 922000,
        'vscode.modelConfiguration.thinkingLevel.source': 'explicit',
        'vscode.modelConfiguration.contextSize.source': 'explicit',
        reasoningEffort: 'xhigh',
        lockedFlag: 'managed',
        obsoleteKey: 'drop-me',
      },
    }
    const schema: ConfigSchema = {
      type: 'object',
      properties: {
        thinkingLevel: { type: 'string', title: 'Thinking Level', enum: ['low', 'medium', 'high', 'xhigh'] },
        contextSize: { type: 'number', title: 'Context Size', enum: [272000, 922000], enumLabels: ['272K', '922K'] },
        reasoningEffort: { type: 'string', title: 'Reasoning Effort', enum: ['low', 'medium', 'high', 'xhigh'], enumLabels: ['Low', 'Medium', 'High', 'XHigh'] },
        lockedFlag: { type: 'string', title: 'Locked Flag', readOnly: true },
      },
    }
    expect(sanitizeInheritedModelSelection(nativeTurnModel)).toEqual({
      id: 'gpt-6.1-sol',
      config: {
        contextSize: 922000,
        reasoningEffort: 'xhigh',
        lockedFlag: 'managed',
        obsoleteKey: 'drop-me',
      },
    })
    expect(sanitizeInheritedModelSelection(nativeTurnModel, schema)).toEqual({
      id: 'gpt-6.1-sol',
      config: {
        contextSize: 922000,
        reasoningEffort: 'xhigh',
      },
    })
    const summary = formatRequestedModelSummary(nativeTurnModel, [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', provider: 'copilotcli', configSchema: schema }])
    expect(summary?.optionsLabel).not.toContain('Explicit')
    expect(summary?.tooltip).not.toContain('vscode.modelConfiguration')
  })
})
