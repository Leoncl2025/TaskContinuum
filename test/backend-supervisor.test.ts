// @vitest-environment node
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'

class MockUtilityProcess extends EventEmitter {
  readonly posted: unknown[] = []
  killed = false
  constructor(readonly pid: number) {
    super()
  }
  postMessage(msg: unknown): void {
    this.posted.push(msg)
  }
  kill(): boolean {
    if (!this.killed) {
      this.killed = true
      queueMicrotask(() => this.emit('exit', 0))
    }
    return true
  }
}

const mocks = vi.hoisted(() => ({
  forked: [] as MockUtilityProcess[],
  nextPid: 5000,
  autoReady: true,
  dialogShowMessageBox: vi.fn(),
  ipcHandle: vi.fn(),
  ipcRemoveHandler: vi.fn(),
  ipcOn: vi.fn(),
  ipcRemoveListener: vi.fn(),
}))

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => `Q:\\mock-${name}`,
    getAppPath: () => 'Q:\\TaskContinuum',
    getVersion: () => '0.2.10',
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'dpapi',
    encryptString: (v: string) => Buffer.from(v, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  },
  dialog: {
    showMessageBox: (...args: unknown[]) => mocks.dialogShowMessageBox(...args),
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  clipboard: { writeText: vi.fn() },
  Menu: { buildFromTemplate: vi.fn() },
  ipcMain: {
    handle: (...args: unknown[]) => mocks.ipcHandle(...args),
    removeHandler: (...args: unknown[]) => mocks.ipcRemoveHandler(...args),
    on: (...args: unknown[]) => mocks.ipcOn(...args),
    removeListener: (...args: unknown[]) => mocks.ipcRemoveListener(...args),
  },
  MessageChannelMain: class {
    port1 = {}
    port2 = {}
  },
  utilityProcess: {
    fork: () => {
      const proc = new MockUtilityProcess(mocks.nextPid++)
      mocks.forked.push(proc)
      if (mocks.autoReady) {
        queueMicrotask(() => {
          if (!proc.killed) proc.emit('message', { type: 'ready', pid: proc.pid })
        })
      }
      return proc
    },
  },
}))

import { BACKEND_STARTUP_TIMEOUT_MS, BackendSupervisor } from '../src/main/backendSupervisor'

beforeEach(() => {
  mocks.forked.length = 0
  mocks.nextPid = 5000
  mocks.autoReady = true
  mocks.dialogShowMessageBox.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

function mockWindow(id: number, destroyed = false): BrowserWindow {
  let isDead = destroyed
  return {
    id,
    isDestroyed: () => isDead,
    once: vi.fn(),
    webContents: {
      isDestroyed: () => isDead,
      send: vi.fn(),
      postMessage: vi.fn(),
    },
    destroyNow: () => { isDead = true },
  } as unknown as BrowserWindow
}

describe('BackendSupervisor process lifecycle and isolation', () => {
  it('drops stale platform-call dialog replies from a crashed utility generation and refuses closed target windows', async () => {
    const mainWin = mockWindow(1)
    const popoutWin = mockWindow(2) as BrowserWindow & { destroyNow(): void }
    const supervisor = new BackendSupervisor({
      requireTrustedWindow: () => mainWin,
      isMainWindow: (w) => w === mainWin,
      onWorkspaceRootChanged: () => {},
    })

    await supervisor.start()
    await supervisor.connectWindowPort(mainWin, true)
    await supervisor.connectWindowPort(popoutWin, false)
    const child1 = mocks.forked[0]

    let resolveDialog!: (value: { response: number; checkboxChecked: boolean }) => void
    mocks.dialogShowMessageBox.mockImplementationOnce(
      () => new Promise((resolve) => { resolveDialog = resolve }),
    )

    // Child #1 opens a confirmation dialog with id=1 on mainWin, then crashes before the user clicks!
    child1.emit('message', {
      type: 'platform-call',
      id: 1,
      method: 'showMessageBox',
      windowId: 1,
      args: [{ message: 'Confirm action?' }],
    })

    child1.emit('exit', 1)
    await vi.waitFor(() => expect(mocks.forked).toHaveLength(2))
    const child2 = mocks.forked[1]

    // Now the old dialog resolves: reply MUST NOT be delivered to replacement child #2!
    resolveDialog({ response: 1, checkboxChecked: false })
    await new Promise((r) => setTimeout(r, 20))
    expect(child2.posted.some((m) => (m as { type?: string }).type === 'platform-reply')).toBe(false)

    // And a dialog targeting closed popoutWin (windowId=2) rejects instead of falling back to mainWin!
    popoutWin.destroyNow()
    child2.emit('message', {
      type: 'platform-call',
      id: 1,
      method: 'showMessageBox',
      windowId: 2,
      args: [{ message: 'Popout dialog' }],
    })
    await vi.waitFor(() => {
      const reply = child2.posted.find((m) => (m as { type?: string }).type === 'platform-reply') as {
        ok: boolean
        error?: { message: string }
      } | undefined
      expect(reply?.ok).toBe(false)
      expect(reply?.error?.message).toContain('target window closed')
    })
    expect(mocks.dialogShowMessageBox).toHaveBeenCalledTimes(1)

    // Clean shutdown
    child2.postMessage = (msg: unknown) => {
      child2.posted.push(msg)
      const call = msg as { type?: string; id?: number; method?: string }
      if (call.type === 'main-call' && call.method === 'shutdown') {
        queueMicrotask(() => child2.emit('message', { type: 'main-reply', id: call.id, ok: true, value: undefined }))
      }
    }
    await supervisor.close()
  })

  it('deduplicates concurrent close() calls and enforces a bounded shutdown deadline when backend hangs', async () => {
    vi.useFakeTimers()
    const mainWin = mockWindow(1)

    // Case A: Concurrent close() calls share a single shutdown RPC and resolve cleanly without unexpected-exit errors.
    const supervisor1 = new BackendSupervisor({
      requireTrustedWindow: () => mainWin,
      isMainWindow: () => true,
      onWorkspaceRootChanged: () => {},
    })
    const start1 = supervisor1.start()
    await vi.advanceTimersByTimeAsync(0)
    await start1
    const childA = mocks.forked[0]
    let shutdownCalls = 0
    childA.postMessage = (msg: unknown) => {
      childA.posted.push(msg)
      const call = msg as { type?: string; id?: number; method?: string }
      if (call.type === 'main-call' && call.method === 'shutdown') {
        shutdownCalls++
        setTimeout(() => {
          childA.emit('message', { type: 'main-reply', id: call.id, ok: true, value: undefined })
        }, 50)
      }
    }
    const closeP1 = supervisor1.close()
    const closeP2 = supervisor1.close()
    await vi.advanceTimersByTimeAsync(100)
    await Promise.all([closeP1, closeP2])
    expect(shutdownCalls).toBe(1)

    // Case B: Hung backend that never replies to shutdown is killed after 5,000ms deadline instead of hanging forever!
    const supervisor2 = new BackendSupervisor({
      requireTrustedWindow: () => mainWin,
      isMainWindow: () => true,
      onWorkspaceRootChanged: () => {},
    })
    const start2 = supervisor2.start()
    await vi.advanceTimersByTimeAsync(0)
    await start2
    const childB = mocks.forked[1]
    // Override kill so it doesn't even emit 'exit' immediately, proving the exit timer also bounds completion!
    childB.kill = () => {
      childB.killed = true
      return true
    }

    const hungClose = supervisor2.close()
    const hungAssertion = expect(hungClose).rejects.toThrow('shutdown timed out')
    await vi.advanceTimersByTimeAsync(7_000)
    await hungAssertion
    expect(childB.killed).toBe(true)
  })

  it('allows cold-start initialization past 15s up to 60s, connects early windows once ready, and avoids caching failed getUserProfile', async () => {
    expect(BACKEND_STARTUP_TIMEOUT_MS).toBe(60_000)
    vi.useFakeTimers()
    mocks.autoReady = false
    const mainWin = mockWindow(1)
    const supervisor = new BackendSupervisor({
      requireTrustedWindow: () => mainWin,
      isMainWindow: (w) => w === mainWin,
      onWorkspaceRootChanged: () => {},
    })

    // Start backend in background and immediately send duplicate connectWindowPort calls before ready
    // (matching preload initial backend-port:request + early renderer mount RPC)
    const starting = supervisor.start()
    const connectingPort1 = supervisor.connectWindowPort(mainWin, true)
    const connectingPort2 = supervisor.connectWindowPort(mainWin, true)
    await vi.advanceTimersByTimeAsync(25_000)
    const child = mocks.forked[0]
    expect(child.killed).toBe(false)
    expect(mainWin.webContents.postMessage).not.toHaveBeenCalled()

    // Backend finishes cold-start at 25s -> deduplicated into a single MessagePort attachment
    child.emit('message', { type: 'ready', pid: child.pid })
    await Promise.all([starting, connectingPort1, connectingPort2])
    expect(mainWin.webContents.postMessage).toHaveBeenCalledOnce()

    // Transient getUserProfile failure must NOT cache undefined for 60s
    let failProfileOnce = true
    child.postMessage = (msg: unknown) => {
      child.posted.push(msg)
      const call = msg as { type?: string; id?: number; method?: string }
      if (call.type === 'main-call' && call.method === 'getUserProfile') {
        if (failProfileOnce) {
          failProfileOnce = false
          queueMicrotask(() => child.emit('message', {
            type: 'main-reply',
            id: call.id,
            ok: false,
            error: { name: 'Error', message: 'Transient failure' },
          }))
        } else {
          queueMicrotask(() => child.emit('message', {
            type: 'main-reply',
            id: call.id,
            ok: true,
            value: { alias: 'lianc', displayName: 'Liang Chen' },
          }))
        }
      } else if (call.type === 'main-call' && call.method === 'shutdown') {
        queueMicrotask(() => child.emit('message', { type: 'main-reply', id: call.id, ok: true, value: undefined }))
      }
    }
    expect(await supervisor.getUserProfile()).toBeUndefined()
    expect(await supervisor.getUserProfile()).toEqual({ alias: 'lianc', displayName: 'Liang Chen' })
    await supervisor.close()

    // Closing mid-startup kills the pending child immediately without waiting 60s
    const slowSupervisor = new BackendSupervisor({
      requireTrustedWindow: () => mainWin,
      isMainWindow: () => true,
      onWorkspaceRootChanged: () => {},
    })
    const pendingStart = slowSupervisor.start()
    pendingStart.catch(() => {})
    const slowChild = mocks.forked[1]
    expect(slowChild.killed).toBe(false)
    const fastClose = slowSupervisor.close()
    await vi.advanceTimersByTimeAsync(100)
    await fastClose
    expect(slowChild.killed).toBe(true)
  })
})
