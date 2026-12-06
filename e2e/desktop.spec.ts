import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { fixtureTasks } from '../test/task-fixture'

let app: ElectronApplication
let page: Page
let environment: Record<string, string>
let fixtureFolder: string
let runtime: string
const errors: string[] = []
const externalRequests: string[] = []
const manifest: { version: string } = JSON.parse(readFileSync(resolve('package.json'), 'utf8'))

async function zoomKey(key: string, shift = false, keypad = false): Promise<void> {
  await app.evaluate(({ BrowserWindow }, input) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.focus()
    window.webContents.focus()
    const modifiers: ('meta' | 'control' | 'shift' | 'iskeypad')[] = [process.platform === 'darwin' ? 'meta' : 'control']
    if (input.shift) modifiers.push('shift')
    if (input.keypad) modifiers.push('iskeypad')
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: input.key, modifiers })
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: input.key, modifiers })
  }, { key, shift, keypad })
}

async function captureZoom(file: string): Promise<void> {
  await app.evaluate(async ({ BrowserWindow }, output) => {
    const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage()
    const filesystem = process.getBuiltinModule('fs') as typeof import('node:fs')
    filesystem.writeFileSync(output, image.toPNG())
  }, resolve('artifacts', file))
}

async function launch(): Promise<void> {
  app = await electron.launch({ args: [resolve('.')], cwd: resolve('.'), env: environment })
  page = await app.firstWindow()
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('request', (request) => { if (/^(https?|wss?):/.test(request.url())) externalRequests.push(request.url()) })
  await expect(page.getByRole('heading', { level: 1, name: 'Create your task repository' })).toBeVisible()
  await expect(page.locator('.workbench')).toHaveAttribute('aria-busy', 'false')
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(true)
}

async function openFixture(): Promise<void> {
  await app.evaluate(({ dialog }, root) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] })
  }, fixtureFolder)
  await page.getByRole('button', { name: 'Open workspace folder', exact: true }).click()
  await expect(page.getByRole('button', { name: 'T-0002 UI based on Electron', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'T-0002 UI based on Electron', exact: true }).click()
}

test.beforeAll(async () => {
  environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  delete environment.ELECTRON_RUN_AS_NODE
  delete environment.ELECTRON_RENDERER_URL
  delete environment.TASKCONTINUUM_WORKSPACE
  runtime = await mkdtemp(join(tmpdir(), 'continuum-desktop-e2e-'))
  environment.TASKCONTINUUM_DATA_DIR = join(runtime, 'profile')
  fixtureFolder = join(runtime, 'planning-fixture')
  mkdirSync(join(fixtureFolder, '.agentdesk'), { recursive: true })
  writeFileSync(join(fixtureFolder, '.agentdesk', 'config.json'), JSON.stringify({ schemaVersion: '1.0', workspace: 'Desktop test workspace' }))
  for (const task of fixtureTasks) {
    const directory = join(fixtureFolder, 'tasks', task.id)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'task.json'), JSON.stringify({ schemaVersion: '1.0', id: task.id, title: task.title, type: task.kind, status: task.status, priority: task.priority, owner: task.owner, summary: task.summary, relations: { level: task.kind === 'epic' ? 'epic' : 'task', parent: task.parentId ?? null } }))
    writeFileSync(join(directory, 'RequirementAnalysis.md'), `# What success looks like\n\n${task.goal}\n`)
    writeFileSync(join(directory, 'Plan.md'), `# A path forward\n\n${task.plan.map((item, index) => `${index + 1}. ${item}`).join('\n')}\n`)
    writeFileSync(join(directory, 'Checklist.md'), `# Acceptance checklist\n\n${task.checklist.map((item) => `- [${item.done ? 'x' : ' '}] \`${item.id}\` ${item.title}`).join('\n')}\n`)
  }
  mkdirSync(resolve('artifacts'), { recursive: true })
  await launch()
})

test.beforeEach(async () => {
  await zoomKey('0')
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setSize(1440, 940) })
  await page.evaluate(async () => { await window.workspace!.closeWorkspace(); localStorage.clear() })
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Create your task repository' })).toBeVisible()
  await expect(page.locator('.workbench')).toHaveAttribute('aria-busy', 'false')
})

test.afterEach(() => {
  expect(errors).toEqual([])
  expect(externalRequests).toEqual([])
})

test.afterAll(async () => {
  try { await app?.close() }
  finally { if (runtime) await rm(runtime, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) }
})

test('launches the production workbench with a sandboxed renderer', async () => {
  expect(page.url()).toBe('taskcontinuum://app/index.html')
  const info = await page.evaluate(() => window.desktop!.getInfo())
  expect(info.version).toBe(manifest.version)
  expect(info.security).toEqual({ contextIsolated: true, sandboxed: true })
  const surface = await page.evaluate(() => ({
    require: typeof Reflect.get(window, 'require'),
    process: typeof Reflect.get(window, 'process'),
    bridge: Object.keys(window.desktop ?? {}).sort(),
    retiredBridges: ['copilot', 'vscodeChat', 'sharedSessions'].filter((name) => Reflect.has(window, name)),
  }))
  expect(surface).toEqual({ require: 'undefined', process: 'undefined', bridge: ['close', 'copyText', 'getFullScreen', 'getInfo', 'links', 'minimize', 'onFullScreenChanged', 'toggleFullScreen', 'toggleMaximize', 'windows'], retiredBridges: [] })
  await expect(page.getByRole('complementary', { name: 'Task explorer' })).toBeVisible()
  await expect(page.getByRole('complementary', { name: 'Task chat' })).toBeVisible()
  await expect(page.getByRole('complementary', { name: 'Task chat' })).toContainText('Create your task repository')
  await expect(page.getByRole('contentinfo')).toHaveCount(0)
  await expect(page.getByRole('tab')).toHaveCount(0)
  await expect(page.getByText(/Local demo workspace|Demo data|LOCAL DEMO/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Create task repository', exact: true })).toBeVisible()
  await expect(page.getByRole('complementary', { name: 'Task chat' }).getByRole('textbox')).toHaveCount(0)
  await page.screenshot({ path: resolve('artifacts/workbench-dark.png') })
})

test('filters explicitly opened tasks and keeps real documents read-only', async () => {
  await openFixture()
  await page.getByRole('textbox', { name: 'Filter tasks' }).fill('backend')
  await page.getByRole('button', { name: 'T-0003 Backend service', exact: true }).click()
  await page.keyboard.press('Control+Alt+d')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Backend service')
  await page.getByRole('tab', { name: /^Checklist/ }).click()
  await expect(page.getByRole('checkbox', { name: /Review the Session Host contract/ })).toBeDisabled()
  await expect(page.getByRole('progressbar')).toHaveAttribute('value', '0')
  await page.getByRole('tab', { name: 'Plan', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'A path forward' })).toBeVisible()
})

test('supports native dialogs, keyboard shortcuts, and light appearance', async () => {
  await openFixture()
  await page.keyboard.press('Control+b')
  await expect(page.getByRole('complementary', { name: 'Task explorer' })).toBeHidden()
  await page.keyboard.press('Control+Alt+b')
  await expect(page.getByRole('complementary', { name: 'Task chat' })).toBeHidden()
  await page.keyboard.press('Control+b')
  await page.keyboard.press('Control+Alt+b')
  await page.keyboard.press('Control+p')
  await expect(page.getByRole('dialog', { name: 'Quick open' })).toBeVisible()
  await page.getByRole('textbox', { name: 'Find a task' }).fill('T-0004')
  await page.getByRole('dialog').getByRole('button', { name: /Technical design/ }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Technical design')
  const taskTabs = page.getByRole('tablist', { name: 'Open tasks' })
  const titles = await taskTabs.getByRole('tab').allTextContents()
  await page.keyboard.press('Control+PageUp')
  await expect(taskTabs.getByRole('tab', { name: 'UI based on Electron', exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Control+PageDown')
  await expect(taskTabs.getByRole('tab', { name: 'Technical design', exact: true })).toBeFocused()
  await page.keyboard.press('Control+PageDown')
  await expect(taskTabs.getByRole('tab').first()).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(titles[0])
  await page.keyboard.press('Control+PageUp')
  await expect(taskTabs.getByRole('tab', { name: 'Technical design', exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.keyboard.press('Control+PageUp')
  await expect(taskTabs.getByRole('tab', { name: 'Technical design', exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('radio', { name: 'Light', exact: true }).check()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(page.locator('.workbench')).toHaveAttribute('data-theme', 'light')
  await page.screenshot({ path: resolve('artifacts/workbench-light.png') })
})

test('keeps chat centered while resizing Explorer and Details and restoring their widths', async () => {
  await page.getByRole('button', { name: 'Toggle task details', exact: true }).click()
  const sidebar = page.getByRole('complementary', { name: 'Task explorer' })
  const chat = page.getByRole('complementary', { name: 'Task chat' })
  const details = page.getByRole('complementary', { name: 'Task details' })
  const sidebarSash = page.getByRole('separator', { name: 'Resize Explorer' })
  const detailsSash = page.getByRole('separator', { name: 'Resize task details' })
  const width = (panel: 'sidebar' | 'details' | 'chat') => ({ sidebar, details, chat }[panel]).evaluate((element) => element.getBoundingClientRect().width)
  const drag = async (panel: 'sidebar' | 'details', delta: number, release = true) => {
    const sash = panel === 'sidebar' ? sidebarSash : detailsSash
    const bounds = (await sash.boundingBox())!
    const position = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
    await page.mouse.move(position.x, position.y)
    await page.mouse.down()
    await page.mouse.move(position.x + delta, position.y, { steps: 8 })
    if (release) await page.mouse.up()
  }
  const sidebarBounds = (await sidebar.boundingBox())!
  const chatBounds = (await chat.boundingBox())!
  const detailsBounds = (await details.boundingBox())!
  expect(chatBounds.x).toBeGreaterThanOrEqual(sidebarBounds.x + sidebarBounds.width)
  expect(detailsBounds.x).toBeGreaterThanOrEqual(chatBounds.x + chatBounds.width)
  expect(chatBounds.width).toBeGreaterThan(detailsBounds.width)
  await expect(sidebarSash).toHaveAttribute('aria-valuenow', '258')
  await expect(detailsSash).toHaveAttribute('aria-valuenow', '380')
  const filter = page.getByRole('textbox', { name: 'Filter tasks' })
  await filter.fill('backend')
  await drag('sidebar', 80)
  await expect(sidebarSash).toHaveAttribute('aria-valuenow', '338')
  expect(await width('details')).toBe(380)
  await drag('details', -120)
  await expect(detailsSash).toHaveAttribute('aria-valuenow', '500')
  expect(await width('sidebar')).toBe(338)
  expect(await width('details')).toBe(500)
  await expect(filter).toHaveValue('backend')
  await drag('sidebar', 60, false)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(sidebarSash).toHaveAttribute('data-dragging', 'false')
  await expect(sidebarSash).toHaveAttribute('aria-valuenow', '338')
  await page.keyboard.press('Control+b')
  await expect(sidebarSash).toBeHidden()
  await page.keyboard.press('Control+b')
  expect(await width('sidebar')).toBe(338)
  await page.screenshot({ path: resolve('artifacts/workbench-resizable-panels.png') })
  await page.reload()
  await expect(sidebarSash).toHaveAttribute('aria-valuenow', '338')
  await expect(detailsSash).toHaveAttribute('aria-valuenow', '500')
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setSize(1001, 820) })
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1001)
  await expect(page.locator('.workbench')).toHaveAttribute('data-compact', 'false')
  expect(await width('chat')).toBeGreaterThanOrEqual(400)
  expect(await width('sidebar')).toBeGreaterThanOrEqual(220)
  expect(await width('details')).toBeGreaterThanOrEqual(320)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('taskcontinuum:layout:v3')!))).toMatchObject({ sidebarWidth: 338, detailsWidth: 500 })
  await page.screenshot({ path: resolve('artifacts/workbench-resizable-constrained.png') })
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setSize(1440, 940) })
  await expect(sidebarSash).toHaveAttribute('aria-valuenow', '338')
  await expect(detailsSash).toHaveAttribute('aria-valuenow', '500')
  await drag('details', -2000)
  expect(await width('details')).toBe(654)
  expect(await width('sidebar')).toBe(338)
  await detailsSash.press('Home')
  expect(await width('details')).toBe(320)
  await sidebarSash.dblclick()
  await detailsSash.dblclick()
  expect(await width('sidebar')).toBe(258)
  expect(await width('details')).toBe(380)
  const chatWidth = await width('chat')
  await page.getByRole('button', { name: 'Hide task details' }).click()
  await expect(details).toBeHidden()
  await expect(detailsSash).toBeHidden()
  expect(await width('chat')).toBe(chatWidth + 380)
  await page.keyboard.press('Control+Alt+d')
  await expect(detailsSash).toHaveAttribute('aria-valuenow', '380')
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(380, 600); window.setSize(420, 760) })
  await expect(page.locator('.workbench')).toHaveAttribute('data-compact', 'true')
  await expect(page.getByRole('separator')).toHaveCount(0)
  if (!await chat.isVisible()) await page.getByRole('button', { name: 'Toggle chat panel' }).click()
  await expect(chat).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Workspace panes' })).toBeVisible()
  await expect(details).toBeHidden()
  expect(await chat.evaluate((element) => element.getBoundingClientRect().right <= innerWidth)).toBe(true)
  await expect(chat.getByRole('button', { name: 'Hide chat panel' })).toBeInViewport()
  await page.screenshot({ path: resolve('artifacts/workbench-resizable-compact.png') })
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setSize(1440, 940) })
  await expect(detailsSash).toHaveAttribute('aria-valuenow', '380')
})

test('zooms the whole desktop with VS Code keys and restores its level after restart', async () => {
  const level = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomLevel())
  const factor = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())
  const quickOpen = page.getByRole('dialog', { name: 'Quick open' })
  const input = quickOpen.getByRole('textbox', { name: 'Find a task' })
  const initialWidth = await page.evaluate(() => innerWidth)
  const initialRatio = await page.evaluate(() => devicePixelRatio)
  const contentId = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.id)
  const preferences = await page.evaluate(() => localStorage.getItem('taskcontinuum:layout:v2'))
  await page.keyboard.press('Control+p')
  await expect(quickOpen).toBeVisible()
  await input.fill('Keep this task search + - 0')
  await zoomKey('=')
  await expect.poll(level).toBe(1)
  expect(await factor()).toBeCloseTo(1.2)
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeCloseTo(initialWidth / 1.2, 0)
  expect(await page.evaluate(() => devicePixelRatio)).toBeCloseTo(initialRatio * 1.2)
  await expect(input).toHaveValue('Keep this task search + - 0')
  await expect(input).toBeFocused()
  expect(await quickOpen.evaluate((element) => element.getBoundingClientRect().right <= innerWidth + 1)).toBe(true)
  await expect(quickOpen.getByRole('button', { name: 'Close Quick open', exact: true })).toBeInViewport()
  await captureZoom('workbench-zoom-120.png')
  await zoomKey('+', true)
  await expect.poll(level).toBe(2)
  await expect(page.locator('.workbench')).toHaveAttribute('data-compact', 'true')
  await expect(input).toBeVisible()
  await expect(input).toHaveValue('Keep this task search + - 0')
  await captureZoom('workbench-zoom-144.png')
  await zoomKey('-')
  await expect.poll(level).toBe(1)
  await zoomKey('0')
  await expect.poll(level).toBe(0)
  await expect(input).toHaveValue('Keep this task search + - 0')
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.id)).toBe(contentId)
  expect(await page.evaluate(() => localStorage.getItem('taskcontinuum:layout:v2'))).toBe(preferences)
  await page.keyboard.press('Escape')
  await expect(quickOpen).toBeHidden()
  await expect(page.getByRole('button', { name: 'Close window', exact: true })).toBeInViewport()
  await page.getByRole('button', { name: 'Preferences', exact: true }).click()
  await zoomKey('+', false, true)
  await expect.poll(level).toBe(1)
  await expect(page.getByRole('dialog', { name: 'Preferences' })).toBeVisible()
  await zoomKey('-', false, true)
  await expect.poll(level).toBe(0)
  await page.keyboard.press('Escape')
  for (let count = 0; count < 10; count++) await zoomKey('-')
  await expect.poll(level).toBe(-8)
  await zoomKey('0', false, true)
  await expect.poll(level).toBe(0)
  for (let count = 0; count < 10; count++) await zoomKey('=')
  await expect.poll(level).toBe(8)
  await zoomKey('0')
  await expect.poll(level).toBe(0)
  await zoomKey('-')
  await expect.poll(level).toBe(-1)
  await page.reload()
  await expect.poll(level).toBe(-1)
  await app.close()
  await launch()
  await expect.poll(level).toBe(-1)
  expect(await factor()).toBeCloseTo(1 / 1.2)
  await zoomKey('0')
  await expect.poll(level).toBe(0)
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(380, 600); window.setSize(420, 760) })
  await expect(page.locator('.workbench')).toHaveAttribute('data-compact', 'true')
  await page.getByRole('button', { name: 'Toggle chat panel' }).click()
  const narrowQuickOpen = page.getByRole('dialog', { name: 'Quick open' })
  const narrowInput = narrowQuickOpen.getByRole('textbox', { name: 'Find a task' })
  await page.keyboard.press('Control+p')
  await expect(narrowQuickOpen).toBeVisible()
  await narrowInput.fill('T-0003')
  await zoomKey('-')
  await expect.poll(level).toBe(-1)
  await expect(narrowInput).toHaveValue('T-0003')
  await expect(narrowInput).toBeFocused()
  await expect(narrowInput).toBeInViewport()
  expect(await narrowQuickOpen.evaluate((element) => element.scrollWidth <= element.clientWidth && element.getBoundingClientRect().right <= innerWidth + 1)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(narrowQuickOpen).toBeHidden()
  await expect(page.getByRole('button', { name: 'Close window', exact: true })).toBeInViewport()
  expect(await page.getByRole('complementary', { name: 'Task chat' }).evaluate((element) => element.getBoundingClientRect().right <= innerWidth + 1)).toBe(true)
  await captureZoom('workbench-zoom-narrow.png')
  await zoomKey('0')
  await expect.poll(level).toBe(0)
})

test('keeps the compact desktop usable without horizontal document overflow', async () => {
  await openFixture()
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setSize(940, 700) })
  await expect(page.locator('.workbench')).toHaveAttribute('data-compact', 'true')
  const chat = page.getByRole('complementary', { name: 'Task chat' })
  await expect(chat).toBeVisible()
  await expect(page.getByRole('complementary', { name: 'Task details' })).toBeHidden()
  await page.getByRole('button', { name: 'Tasks', exact: true }).click()
  await page.getByRole('button', { name: 'T-0003 Backend service', exact: true }).click()
  await expect(chat).toBeVisible()
  await expect(chat).toContainText('No Agent Host chat is linked to T-0003.')
  await page.getByRole('button', { name: 'Toggle task details' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Backend service')
  await expect(chat).toBeHidden()
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
  expect(fits).toBe(true)
  await page.screenshot({ path: resolve('artifacts/workbench-compact.png') })
  await page.getByRole('button', { name: 'Toggle chat panel' }).click()
  await expect(chat).toBeVisible()
  await expect(chat).toContainText('No Agent Host chat is linked to T-0003.')
  await expect(chat.getByRole('textbox')).toHaveCount(0)
  await expect(chat.getByRole('button', { name: 'Hide chat panel' })).toBeInViewport()
})

test('denies popup windows', async () => {
  await page.evaluate(() => { window.open('about:blank') })
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
  expect(page.url()).toBe('taskcontinuum://app/index.html')
})