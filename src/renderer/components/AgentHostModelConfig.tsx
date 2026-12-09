import { memo, useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { ConfigSchema } from '@microsoft/agent-host-protocol'
import type { AgentHostSessionConfigPatch, AgentHostSessionConfigView } from '../../shared/agentHost'
import { isHostInternalModelConfigKey, modelConfigValueLabel } from '../../shared/agentHostModelConfig'
import type { ModelConfig } from '../../shared/agentHostModelConfig'
import { Icon, IconButton } from './Primitives'

type ModelConfigProps = { schema?: ConfigSchema; config: ModelConfig; disabled: boolean; onChange(config: ModelConfig): void }

const MAX_SEGMENTED_TRACK_OPTIONS = 7

export interface SegmentedTrackItem<T = unknown> {
  readonly value: T
  readonly label: string
  readonly description?: string
  readonly icon?: string
}

export function SegmentedOptionTrack<T>({
  label,
  items,
  selectedIndex,
  disabled = false,
  onSelect,
}: {
  readonly label: string
  readonly items: readonly SegmentedTrackItem<T>[]
  readonly selectedIndex: number
  readonly disabled?: boolean
  readonly onSelect: (value: T, index: number) => void
}) {
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([])

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (disabled || items.length === 0) return
    let delta = 0
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') delta = 1
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') delta = -1
    if (delta === 0) return
    event.preventDefault()
    const base = selectedIndex >= 0 ? selectedIndex : (delta > 0 ? -1 : 0)
    const nextIndex = (base + delta + items.length) % items.length
    buttonRefs.current[nextIndex]?.focus()
    onSelect(items[nextIndex].value, nextIndex)
  }

  const focusableIndex = selectedIndex >= 0 ? selectedIndex : 0

  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      className="ahp-segmented-track"
      onKeyDown={handleKeyDown}
    >
      {items.map((item, index) => {
        const checked = index === selectedIndex
        return (
          <button
            key={index}
            ref={(el) => { buttonRefs.current[index] = el }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={index === focusableIndex ? 0 : -1}
            disabled={disabled}
            className={`ahp-segment-btn${checked ? ' is-active' : ''}`}
            title={item.description ? `${item.label} — ${item.description}` : item.label}
            onClick={() => onSelect(item.value, index)}
          >
            {item.icon && <Icon name={item.icon} />}
            <span>{item.label}</span>
          </button>
        )
      })}
    </div>
  )
}

export const AgentHostModelOptions = memo(function AgentHostModelOptions({ schema, config, disabled, onChange }: ModelConfigProps) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const properties = Object.entries(schema?.properties ?? {}).filter(([key]) => !isHostInternalModelConfigKey(key))
  const visibleConfigCount = Object.keys(config).filter((key) => !isHostInternalModelConfigKey(key)).length
  const summary = properties.flatMap(([key, property]) => {
    const value = Object.hasOwn(config, key) ? config[key] : property.default
    return value === undefined || typeof value === 'object' && value !== null ? [] : [modelConfigValueLabel(property, value)]
  }).join(' · ') || 'Model options'
  useEffect(() => {
    if (!open) return
    popup.current?.focus()
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])
  if (!properties.length && !visibleConfigCount) return null
  function close() {
    setOpen(false)
    trigger.current?.focus()
  }
  return <div className="ahp-model-options" ref={root} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
  }} onKeyDown={(event) => {
    if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); close() }
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault()
  }}>
    <button ref={trigger} type="button" className="ahp-options-trigger" aria-label="Model options" title={summary}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
      <span>{summary}</span><Icon name="chevron-down" />
    </button>
    {open && <div ref={popup} id={id} className="ahp-options-popup" role="dialog" aria-label="Model options" tabIndex={-1}>
      <header><strong>Model options</strong><IconButton icon="close" label="Close model options" onClick={close} /></header>
      <AgentHostModelConfig schema={schema} config={config} disabled={disabled} onChange={onChange} />
    </div>}
  </div>
})

export function AgentHostModelConfig({ schema, config, disabled, onChange }: ModelConfigProps) {
  function update(key: string, value: ModelConfig[string] | undefined): void {
    const next = { ...config }
    if (value === undefined) delete next[key]
    onChange(value === undefined ? next : { ...next, [key]: value })
  }
  const properties = Object.entries(schema?.properties ?? {}).filter(([key]) => !isHostInternalModelConfigKey(key))
  const visibleConfigKeys = Object.keys(config).filter((key) => !isHostInternalModelConfigKey(key))
  if (!properties.length && !visibleConfigKeys.length) return <p className="message-notice">The Host advertises no configuration options for this model.</p>
  return <fieldset className="ahp-model-config" disabled={disabled}>
    <legend>Model options</legend>
    {properties.map(([key, property]) => {
      const hasValue = Object.hasOwn(config, key)
      const value = hasValue ? config[key] : undefined
      const defaultLabel = property.default === undefined ? 'Default (Host)' : `Default (${modelConfigValueLabel(property, property.default)})`
      const choices = property.enum ?? (property.type === 'boolean' ? [true, false] : undefined)
      const unsupported = !choices && property.type !== 'string' && property.type !== 'number'
      const selectedIndex = choices?.findIndex((choice) => choice === value) ?? -1
      const defaultIndex = property.default !== undefined && choices ? choices.findIndex((choice) => choice === property.default) : -1
      const useSegmented = Boolean(choices && choices.length > 0 && choices.length <= MAX_SEGMENTED_TRACK_OPTIONS)
      const effectiveSegmentedIndex = hasValue ? selectedIndex : defaultIndex
      const activeDesc = choices && effectiveSegmentedIndex >= 0 ? property.enumDescriptions?.[effectiveSegmentedIndex] : undefined
      return <div className="ahp-model-option" key={key}>
        {useSegmented && choices ? <>
          <div className="ahp-model-option-heading" title={property.description}>
            <span>{property.title}</span>
            {hasValue && selectedIndex < 0 && <span className="ahp-segmented-stale" role="status">{String(value)} (unavailable)</span>}
          </div>
          <SegmentedOptionTrack
            label={property.title}
            items={choices.map((choice, index) => ({
              value: choice,
              label: modelConfigValueLabel(property, choice),
              description: property.enumDescriptions?.[index] ?? (index === defaultIndex && !hasValue ? 'Default' : undefined),
            }))}
            selectedIndex={effectiveSegmentedIndex}
            disabled={disabled || Boolean(property.readOnly)}
            onSelect={(choice) => update(key, choice)}
          />
          {activeDesc && <span className="ahp-segment-caption">{activeDesc}</span>}
        </> : choices ? <label title={property.description}>{property.title}<select aria-label={property.title} value={!hasValue ? '' : selectedIndex < 0 ? 'unavailable' : String(selectedIndex)} disabled={property.readOnly} onChange={(event) => update(key, event.target.value === '' ? undefined : choices[Number(event.target.value)])}>
          <option value="">{defaultLabel}</option>
          {hasValue && selectedIndex < 0 && <option value="unavailable" disabled>{String(value)} (unavailable)</option>}
          {choices.map((choice, index) => <option key={index} value={String(index)} title={property.enumDescriptions?.[index]}>{modelConfigValueLabel(property, choice)}</option>)}
        </select></label> : unsupported ? <p className="message-notice">{property.title}: {defaultLabel}. {property.type} options cannot be sent as model configuration.</p> : <>
          <label title={property.description}>{property.title}<input aria-label={property.title} type={property.type === 'number' ? 'number' : 'text'} step={property.type === 'number' ? 'any' : undefined} maxLength={property.type === 'string' ? 2000 : undefined} disabled={!hasValue || property.readOnly} value={value === undefined || value === null || typeof value === 'number' && !Number.isFinite(value) ? '' : String(value)} onChange={(event) => update(key, property.type === 'number' ? event.target.value === '' ? NaN : Number(event.target.value) : event.target.value)} /></label>
          <label className="ahp-model-default"><input type="checkbox" checked={!hasValue} disabled={property.readOnly} onChange={(event) => update(key, event.target.checked ? undefined : property.type === 'number' ? typeof property.default === 'number' ? property.default : 0 : typeof property.default === 'string' ? property.default : '')} />{defaultLabel}</label>
        </>}
        {property.readOnly && <span className="muted">Read only</span>}
      </div>
    })}
    <button type="button" className="text-button" disabled={!visibleConfigKeys.length} onClick={() => onChange({})}>Reset model options to defaults</button>
  </fieldset>
}

export const AgentHostSessionConfigOptions = memo(function AgentHostSessionConfigOptions({
  sessionConfig,
  disabled,
  onChange,
}: {
  readonly sessionConfig?: AgentHostSessionConfigView
  readonly disabled: boolean
  readonly onChange: (patch: AgentHostSessionConfigPatch) => void
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)

  const modeProp = sessionConfig?.mode
  const approveProp = sessionConfig?.autoApprove

  useEffect(() => {
    if (!open) return
    popup.current?.focus()
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])

  if (!modeProp && !approveProp) return null

  const activeModeOpt = modeProp?.options.find((opt) => opt.value === modeProp.currentValue)
  const activeApproveOpt = approveProp?.options.find((opt) => opt.value === approveProp.currentValue)
  const summaryParts = [
    activeModeOpt?.label ?? (modeProp ? String(modeProp.currentValue) : undefined),
    activeApproveOpt?.label ?? (approveProp ? String(approveProp.currentValue) : undefined),
  ].filter((part): part is string => Boolean(part))
  const summary = summaryParts.join(' · ') || 'Mode & permissions'
  const triggerIcon = activeModeOpt?.icon
    ?? (modeProp?.currentValue === 'autopilot' ? 'rocket' : modeProp?.currentValue === 'plan' ? 'tasklist' : 'comment-discussion')
  const isElevated = modeProp?.currentValue === 'autopilot'
    || approveProp?.currentValue === 'autoApprove'
    || approveProp?.currentValue === true

  function close() {
    setOpen(false)
    trigger.current?.focus()
  }

  const modeIndex = modeProp ? modeProp.options.findIndex((opt) => opt.value === modeProp.currentValue) : -1
  const approveIndex = approveProp ? approveProp.options.findIndex((opt) => opt.value === approveProp.currentValue) : -1

  return (
    <div
      className="ahp-model-options ahp-session-config"
      ref={root}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="ahp-options-trigger ahp-session-config-trigger"
        data-elevated={isElevated || undefined}
        aria-label="Agent mode and permissions"
        title={summary}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((current) => !current)}
      >
        <Icon name={triggerIcon} />
        <span>{summary}</span>
        <Icon name="chevron-down" />
      </button>
      {open && (
        <div
          ref={popup}
          id={id}
          className="ahp-options-popup ahp-session-config-popup"
          role="dialog"
          aria-label="Agent mode and permissions"
          tabIndex={-1}
        >
          <header>
            <strong>Mode & permissions</strong>
            <IconButton icon="close" label="Close mode and permissions" onClick={close} />
          </header>
          <fieldset className="ahp-model-config" disabled={disabled}>
            <legend>Mode & permissions</legend>
            {modeProp && (
              <div className="ahp-model-option">
                <div className="ahp-model-option-heading" title={modeProp.description}>
                  <span>{modeProp.title}</span>
                </div>
                <SegmentedOptionTrack
                  label={modeProp.title}
                  items={modeProp.options}
                  selectedIndex={modeIndex}
                  disabled={disabled}
                  onSelect={(nextMode) => {
                    if (typeof nextMode === 'string' && nextMode !== modeProp.currentValue) {
                      onChange({ mode: nextMode })
                    }
                  }}
                />
                {activeModeOpt?.description && <span className="ahp-segment-caption">{activeModeOpt.description}</span>}
              </div>
            )}
            {approveProp && (
              <div className="ahp-model-option">
                <div className="ahp-model-option-heading" title={approveProp.description}>
                  <span>{approveProp.title}</span>
                </div>
                <SegmentedOptionTrack
                  label={approveProp.title}
                  items={approveProp.options}
                  selectedIndex={approveIndex}
                  disabled={disabled}
                  onSelect={(nextApprove) => {
                    if (nextApprove !== approveProp.currentValue) {
                      onChange({ autoApprove: nextApprove })
                    }
                  }}
                />
                {activeApproveOpt?.description && <span className="ahp-segment-caption">{activeApproveOpt.description}</span>}
              </div>
            )}
          </fieldset>
        </div>
      )}
    </div>
  )
})
