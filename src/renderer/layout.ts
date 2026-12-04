export type SplitOrientation = 'horizontal' | 'vertical'
export type SplitDirection = 'up' | 'down' | 'left' | 'right'

export interface LayoutPreferences {
  sidebar: boolean
  chat: boolean
  details: boolean
  theme: 'dark' | 'light'
  sidebarWidth: number
  detailsWidth: number
  splitRatio: number
  splitOrientation: SplitOrientation
}

export type LayoutPanel = 'sidebar' | 'details'
export const panelLimits = { sidebar: { min: 220, max: 600 }, details: { min: 320, max: 960 } }
export const splitRatioLimits = { min: 0.25, max: 0.75 }
const key = 'taskcontinuum:layout:v3'
const v2Key = 'taskcontinuum:layout:v2'
const legacyKey = 'taskcontinuum:layout:v1'
export const defaultLayout: LayoutPreferences = {
  sidebar: true,
  chat: true,
  details: false,
  theme: 'light',
  sidebarWidth: 258,
  detailsWidth: 380,
  splitRatio: 0.5,
  splitOrientation: 'horizontal',
}

export function clampSplitRatio(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return defaultLayout.splitRatio
  const clamped = Math.min(splitRatioLimits.max, Math.max(splitRatioLimits.min, value))
  return Math.round(clamped * 1000) / 1000
}

function panelWidth(value: unknown, panel: LayoutPanel): number {
  const { min, max } = panelLimits[panel]
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : defaultLayout[`${panel}Width`]
}

export function panelSizes(layout: LayoutPreferences, viewportWidth: number) {
  const available = Math.max(0, Math.floor(viewportWidth - 48 - 400))
  const detailsDocked = layout.details && layout.chat
  let sidebarWidth = panelWidth(layout.sidebarWidth, 'sidebar')
  let detailsWidth = panelWidth(layout.detailsWidth, 'details')
  const minimum = (layout.sidebar ? panelLimits.sidebar.min : 0) + (detailsDocked ? panelLimits.details.min : 0)
  const sidebarExtra = layout.sidebar ? sidebarWidth - panelLimits.sidebar.min : 0
  const detailsExtra = detailsDocked ? detailsWidth - panelLimits.details.min : 0
  const totalExtra = sidebarExtra + detailsExtra
  if (totalExtra > 0 && minimum + totalExtra > available) {
    const extra = Math.max(0, available - minimum)
    const sidebarShare = Math.floor(extra * sidebarExtra / totalExtra)
    if (layout.sidebar) sidebarWidth = panelLimits.sidebar.min + sidebarShare
    if (detailsDocked) detailsWidth = panelLimits.details.min + extra - sidebarShare
  }
  return {
    sidebar: { width: sidebarWidth, min: panelLimits.sidebar.min, max: Math.max(panelLimits.sidebar.min, Math.min(panelLimits.sidebar.max, available - (detailsDocked ? detailsWidth : 0))) },
    details: { width: detailsWidth, min: panelLimits.details.min, max: Math.max(panelLimits.details.min, Math.min(panelLimits.details.max, available - (layout.sidebar ? sidebarWidth : 0))) },
  }
}

export function resizePanel(layout: LayoutPreferences, panel: LayoutPanel, width: number, viewportWidth: number): LayoutPreferences {
  const sizes = panelSizes(layout, viewportWidth)
  return { ...layout, sidebarWidth: sizes.sidebar.width, detailsWidth: sizes.details.width,
    [`${panel}Width`]: Math.max(sizes[panel].min, Math.min(sizes[panel].max, panelWidth(width, panel))) }
}

export function subscribeViewport(onChange: () => void): () => void {
  window.addEventListener('resize', onChange)
  return () => window.removeEventListener('resize', onChange)
}

export function viewportWidth(): number { return window.innerWidth }

export function readLayout(): LayoutPreferences {
  try {
    const stored = localStorage.getItem(key)
    const storedV2 = stored === null ? localStorage.getItem(v2Key) : null
    const value: unknown = JSON.parse(stored ?? storedV2 ?? localStorage.getItem(legacyKey) ?? 'null')
    if (!value || typeof value !== 'object') return { ...defaultLayout }
    const saved = value as Record<string, unknown>
    const details = stored !== null
      ? (typeof saved.details === 'boolean' ? saved.details : defaultLayout.details)
      : saved.chat === false
        ? saved.details !== false
        : defaultLayout.details
    return {
      sidebar: typeof saved.sidebar === 'boolean' ? saved.sidebar : true,
      chat: !details || typeof saved.chat !== 'boolean' || saved.chat,
      details,
      theme: saved.theme === 'dark' || saved.theme === 'light' ? saved.theme : defaultLayout.theme,
      sidebarWidth: panelWidth(saved.sidebarWidth, 'sidebar'),
      detailsWidth: panelWidth(stored === null && storedV2 === null ? saved.chatWidth : saved.detailsWidth, 'details'),
      splitRatio: clampSplitRatio(saved.splitRatio),
      splitOrientation: saved.splitOrientation === 'vertical' ? 'vertical' : 'horizontal',
    }
  } catch {
    return { ...defaultLayout }
  }
}

export function saveLayout(value: LayoutPreferences): void {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* Preferences are optional in restricted environments. */ }
}

export function subscribeCompact(onChange: () => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => {}
  const query = window.matchMedia('(max-width: 1000px)')
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

export function isCompact(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 1000px)').matches
}