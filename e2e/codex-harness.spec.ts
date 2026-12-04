import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { WebSocketServer } from 'ws'
import type { WebSocket } from 'ws'
import { _electron as electron, expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from '@playwright/test'
import { enableAutomaticLinks, prepareAutomaticLinksRepository } from './immutable-workspace-fixture'

async function startCodexE2EDaemon(socketPath: string, workspaceCwd: string) {
  const httpServer = createServer()
  const wss = new WebSocketServer({ noServer: true })
  const sockets = new Set<WebSocket>()
  let reqSeq = 5000
  const pendingReplies = new Map<number, (result: unknown) => void>()

  const nowSec = Math.floor(Date.now() / 1000)
  const threads = new Map<string, Record<string, unknown>>([
    ['thr_e2e_existing', {
      id: 'thr_e2e_existing',
      name: 'Existing Codex Desktop Thread',
      preview: 'Initial Codex setup',
      cwd: workspaceCwd,
      createdAt: nowSec - 300,
      updatedAt: nowSec - 60,
      parentThreadId: null,
      turns: [],
    }],
  ])

  function broadcast(payload: Record<string, unknown>): void {
    const encoded = JSON.stringify(payload)
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) ws.send(encoded)
    }
  }

  function serverRequest<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    const id = ++reqSeq
    return new Promise<T>((resolveReply) => {
      pendingReplies.set(id, (res) => resolveReply(res as T))
      broadcast({ id, method, params })
    })
  }

  httpServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws)
      ws.on('close', () => sockets.delete(ws))
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>
        if (typeof msg.id === 'number' && !msg.method) {
          const waiter = pendingReplies.get(msg.id)
          if (waiter) {
            pendingReplies.delete(msg.id)
            waiter(msg.result)
          }
          return
        }
        if (typeof msg.method !== 'string' || msg.id === undefined) return
        const method = msg.method
        const params = (msg.params ?? {}) as Record<string, unknown>

        if (method === 'initialize') {
          ws.send(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-e2e/1.0' } }))
          return
        }
        if (method === 'model/list') {
          ws.send(JSON.stringify({
            id: msg.id,
            result: {
              data: [{
                id: 'gpt-5.3-codex',
                model: 'gpt-5.3-codex',
                displayName: 'GPT-5.3 Codex',
                hidden: false,
                supportedReasoningEfforts: ['medium', 'high', 'xhigh'],
                defaultReasoningEffort: 'high',
                serviceTiers: [],
                isDefault: true,
              }],
              nextCursor: null,
            },
          }))
          return
        }
        if (method === 'thread/list') {
          ws.send(JSON.stringify({ id: msg.id, result: { data: [...threads.values()], nextCursor: null } }))
          return
        }
        if (method === 'thread/read' || method === 'thread/resume') {
          const thread = threads.get(String(params.threadId))
          if (!thread) {
            ws.send(JSON.stringify({ id: msg.id, error: { code: -32004, message: 'Thread not found' } }))
            return
          }
          ws.send(JSON.stringify({ id: msg.id, result: { thread } }))
          return
        }
        if (method === 'thread/start') {
          const id = `thr_created_${randomUUID().slice(0, 8)}`
          const thread = {
            id,
            name: null,
            preview: '',
            cwd: String(params.cwd ?? workspaceCwd),
            createdAt: nowSec,
            updatedAt: nowSec,
            parentThreadId: null,
            turns: [],
          }
          threads.set(id, thread)
          ws.send(JSON.stringify({ id: msg.id, result: { thread } }))
          return
        }
        if (method === 'turn/start') {
          const threadId = String(params.threadId)
          const codexTurnId = `turn_e2e_${randomUUID().slice(0, 8)}`
          ws.send(JSON.stringify({ id: msg.id, result: { turn: { id: codexTurnId, status: 'inProgress', items: [] } } }))

          void (async () => {
            broadcast({ method: 'turn/started', params: { threadId, turn: { id: codexTurnId, status: 'inProgress', items: [] } } })

            // 1. Request command approval from the desktop UI!
            const cmdReply = await serverRequest<{ decision: string }>('item/commandExecution/requestApproval', {
              kind: 'command',
              threadId,
              turnId: codexTurnId,
              itemId: 'cmd_e2e_1',
              startedAtMs: Date.now(),
              environmentId: null,
              reason: 'Run test suite in sandbox',
              command: 'npm test -- parser',
              cwd: workspaceCwd,
            })

            broadcast({
              method: 'item/completed',
              params: {
                threadId,
                item: {
                  type: 'commandExecution',
                  id: 'cmd_e2e_1',
                  command: 'npm test -- parser',
                  cwd: workspaceCwd,
                  status: cmdReply.decision === 'decline' ? 'declined' : 'completed',
                  aggregatedOutput: 'PASS src/parser.test.ts\n',
                  exitCode: 0,
                  durationMs: 320,
                },
              },
            })

            // 2. Request structured user input!
            const askReply = await serverRequest<{ answers: Record<string, { answers: string[] }> }>('item/tool/requestUserInput', {
              threadId,
              turnId: codexTurnId,
              itemId: 'ask_e2e_1',
              isBlocking: true,
              autoResolutionMs: null,
              questions: [{
                id: 'strategy',
                header: 'Strategy',
                question: 'Choose parser error strategy',
                isOther: false,
                isSecret: false,
                options: [
                  { label: 'strict', description: 'Reject malformed tokens' },
                  { label: 'lenient', description: 'Recover best-effort' },
                ],
              }],
            })
            const chosenStrategy = askReply.answers?.strategy?.answers?.[0] ?? 'unknown'

            // 3. Emit a fileChange diff and final agentMessage!
            broadcast({
              method: 'item/completed',
              params: {
                threadId,
                item: {
                  type: 'fileChange',
                  id: 'fc_e2e_1',
                  status: 'completed',
                  changes: [{
                    path: 'src/parser.ts',
                    kind: 'update',
                    diff: `@@ -1,1 +1,2 @@\n-export const mode = 'legacy'\n+export const mode = '${chosenStrategy}'\n+export const verified = true`,
                  }],
                },
              },
            })
            broadcast({
              method: 'item/started',
              params: { threadId, item: { type: 'agentMessage', id: 'msg_e2e_1', text: '' } },
            })
            const replyText = `Implemented **${chosenStrategy}** parser mode after approval (${cmdReply.decision}).`
            broadcast({
              method: 'item/agentMessage/delta',
              params: { threadId, itemId: 'msg_e2e_1', delta: replyText },
            })
            broadcast({
              method: 'item/completed',
              params: { threadId, item: { type: 'agentMessage', id: 'msg_e2e_1', text: replyText } },
            })
            broadcast({
              method: 'turn/completed',
              params: { threadId, turn: { id: codexTurnId, status: 'completed', durationMs: 900 } },
            })
          })()
          return
        }

        ws.send(JSON.stringify({ id: msg.id, result: {} }))
      })
    })
  })

  httpServer.listen(socketPath)
  await once(httpServer, 'listening')

  return {
    close: async () => {
      for (const ws of sockets) ws.terminate()
      await new Promise<void>((r) => wss.close(() => r()))
      await new Promise<void>((r) => httpServer.close(() => r()))
    },
  }
}

test('runs standalone Codex harness in Electron without VS Code: discovers threads, creates Codex session, approves command, answers question, and renders file diffs', async () => {
  test.setTimeout(90_000)
  const root = await mkdtemp(join(tmpdir(), 'continuum-codex-e2e-'))
  const workspace = join(root, 'tasks')
  const emptyDiscovery = join(root, 'empty-vscode-discovery')
  const codexHome = join(root, 'codex-home')
  const profile = join(root, 'profile')
  await Promise.all([
    mkdir(join(workspace, '.agentdesk'), { recursive: true }),
    mkdir(join(workspace, 'tasks', 'T-0001-codex'), { recursive: true }),
    mkdir(emptyDiscovery, { recursive: true }),
    mkdir(join(codexHome, 'app-server-control'), { recursive: true, mode: 0o700 }),
    mkdir(profile, { recursive: true }),
  ])
  await writeFile(join(workspace, '.agentdesk/config.json'), JSON.stringify({ schemaVersion: '1.0', workspace: 'Codex E2E Workspace' }))
  await writeFile(join(workspace, 'tasks/T-0001-codex/task.json'), JSON.stringify({
    schemaVersion: '1.0',
    id: 'T-0001',
    title: 'Standalone Codex Harness E2E',
    type: 'feature',
    status: 'in-progress',
    priority: 'P1',
    relations: { level: 'task', parent: null },
  }))

  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\tc-codex-e2e-${randomUUID()}`
    : join(codexHome, 'app-server-control', 'app-server-control.sock')
  const daemon = await startCodexE2EDaemon(socketPath, workspace)
  let app: ElectronApplication | undefined
  const pageErrors: string[] = []

  try {
    const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
    delete environment.ELECTRON_RUN_AS_NODE
    delete environment.ELECTRON_RENDERER_URL
    environment.TASKCONTINUUM_WORKSPACE = workspace
    environment.TASKCONTINUUM_DATA_DIR = profile
    environment.TASKCONTINUUM_AGENT_HOST_DISCOVERY = emptyDiscovery
    environment.TASKCONTINUUM_CODEX_ENABLED = '1'
    environment.TASKCONTINUUM_CODEX_SOCKET = socketPath
    environment.CODEX_HOME = codexHome
    environment.TASKCONTINUUM_VSCODE_USER_DATA_DIR = join(root, 'no-legacy-sessions')

    const enrolled = await prepareAutomaticLinksRepository(workspace, join(root, 'immutable-fixture'))
    Object.assign(environment, enrolled.environment)

    app = await electron.launch({ args: [resolve('.')], cwd: resolve('.'), env: environment })
    const page: Page = await app.firstWindow()
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await expect(page.getByRole('heading', { level: 1, name: 'Standalone Codex Harness E2E' })).toBeVisible()
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
    await enableAutomaticLinks(app, page, profile)
    await expect.poll(() => page.evaluate(async () => (await window.remoteVSCode!.gitSync!.status()).state), { timeout: 25_000 }).toBe('idle')

    // 1. Open Agent Host sessions -> Link tab -> verify standalone Codex Desktop Thread appears with NO VS Code running!
    await page.getByRole('button', { name: 'Agent Host sessions', exact: true }).click()
    const sidebar = page.getByRole('complementary', { name: 'Agent Host sessions' })
    await sidebar.getByRole('tab', { name: 'Link', exact: true }).click()
    await expect(sidebar.getByRole('region', { name: 'Host session Existing Codex Desktop Thread' })).toBeVisible()

    // 2. Switch to Create tab -> This computer -> select Codex Harness (app-server) · Codex and create a brand-new Codex session!
    await sidebar.getByRole('tab', { name: 'Create', exact: true }).click()
    await sidebar.getByLabel('Execution location').selectOption('local')
    const hostPicker = sidebar.getByLabel('Exact Agent Host')
    await expect(hostPicker).toContainText('Codex Harness (app-server) · Codex')
    await hostPicker.selectOption('codex-app-server')
    await sidebar.getByRole('button', { name: 'Create and assign to T-0001' }).click()

    await expect(sidebar.getByRole('tab', { name: 'Current' })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByLabel('Chat header').getByText('Connected', { exact: true })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByLabel('Chat header')).toContainText('Codex @')

    // 3. Select GPT-5.3 Codex model and send prompt!
    const modelSelect = page.getByLabel('Agent Host model')
    await expect(modelSelect).toContainText('GPT-5.3 Codex')
    await modelSelect.selectOption('gpt-5.3-codex')

    const composer = page.getByRole('textbox', { name: 'Message Agent Host' })
    await expect(composer).toHaveAttribute('placeholder', 'Message Codex')
    await composer.fill('Implement strict parser error mode')
    await composer.press('Enter')

    // 4. Approve the live Codex command execution prompt right inside Task Continuum!
    const approveBtn = page.getByRole('button', { name: 'Approve', exact: true })
    await expect(approveBtn).toBeVisible({ timeout: 10_000 })
    await approveBtn.click()

    // 5. Answer the live Codex user-input question right inside Task Continuum!
    await expect(page.getByText('Choose parser error strategy')).toBeVisible({ timeout: 10_000 })
    await page.getByRole('button', { name: 'Submit', exact: true }).click()

    // 6. Verify final Codex response, Codex assistant header, and FileEdit diff card!
    await expect(page.getByText('Implemented strict parser mode after approval (accept).')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.message-assistant .turn-actor-name')).toHaveText('Codex')

    await page.getByLabel('Edit files, completed').click()
    await expect(page.getByText('+2')).toBeVisible()
    await expect(page.getByText('-1')).toBeVisible()
    await page.getByRole('button', { name: 'View diff', exact: true }).click()
    await expect(page.getByLabel('Diff for src/parser.ts')).toContainText("export const mode = 'strict'")

    expect(pageErrors).toEqual([])
  } finally {
    await app?.close().catch(() => undefined)
    await daemon.close()
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
})
