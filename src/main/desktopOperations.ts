import type { IpcMainInvokeEvent } from 'electron'

export class DesktopOperationUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DesktopOperationUnavailableError'
  }
}

export class DesktopOperations {
  private active = 0
  private draining = false
  private installing = false
  private restartRequired = false
  private readonly idleWaiters = new Set<() => void>()

  private assertAvailable(): void {
    if (this.restartRequired) throw new DesktopOperationUnavailableError('Application services have stopped. Close and reopen Task Continuum before continuing.')
    if (this.installing || this.draining) throw new DesktopOperationUnavailableError('An application update is preparing to restart. Wait for it to finish before starting another operation.')
  }

  private releaseActive(): void {
    this.active--
    if (this.active === 0 && this.idleWaiters.size > 0) {
      for (const notify of [...this.idleWaiters]) {
        notify()
      }
    }
  }

  run(action: () => unknown): unknown {
    this.assertAvailable()
    this.active++
    let asynchronous = false
    try {
      const result = action()
      if (result instanceof Promise) {
        asynchronous = true
        return result.finally(() => { this.releaseActive() })
      }
      return result
    } finally {
      if (!asynchronous) this.releaseActive()
    }
  }

  async runAsync<T>(action: () => Promise<T>): Promise<T> {
    this.assertAvailable()
    this.active++
    try { return await action() } finally { this.releaseActive() }
  }

  runRead(action: () => unknown): unknown {
    this.assertAvailable()
    return action()
  }

  async runReadAsync<T>(action: () => Promise<T>): Promise<T> {
    this.assertAvailable()
    return await action()
  }

  tryLock(): boolean {
    if (this.restartRequired) this.assertAvailable()
    if (this.installing || this.draining) throw new Error('An application update is already preparing to restart.')
    if (this.active > 0) return false
    this.installing = true
    return true
  }

  lock(): void {
    if (!this.tryLock()) {
      throw new Error('Wait for current workspace, device and Agent Host operations to finish before updating.')
    }
  }

  async acquireInstallLock(drainTimeoutMs = 500, forceAfterTimeout = false): Promise<void> {
    if (this.restartRequired) this.assertAvailable()
    if (this.installing || this.draining) throw new Error('An application update is already preparing to restart.')
    if (this.active === 0 || drainTimeoutMs <= 0) {
      if (forceAfterTimeout) {
        this.installing = true
        return
      }
      this.lock()
      return
    }
    this.draining = true
    try {
      const drained = await new Promise<boolean>((resolve) => {
        if (this.active === 0) {
          resolve(true)
          return
        }
        let settled = false
        const finish = (ok: boolean) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.idleWaiters.delete(onIdle)
          resolve(ok)
        }
        const onIdle = () => {
          if (this.active === 0) finish(true)
        }
        const timer = setTimeout(() => finish(this.active === 0), drainTimeoutMs)
        timer.unref?.()
        this.idleWaiters.add(onIdle)
      })
      if (!forceAfterTimeout && (!drained || this.active > 0)) {
        throw new Error('Wait for current workspace, device and Agent Host operations to finish before updating.')
      }
      if (this.restartRequired) this.assertAvailable()
      this.installing = true
    } finally {
      this.draining = false
    }
  }

  unlock(): void { this.installing = false }
  requireRestart(): void { this.restartRequired = true }
}

export const desktopOperations = new DesktopOperations()

export function handleDesktopOperation<Event = IpcMainInvokeEvent>(
  ipc: { handle(channel: string, listener: (event: Event, ...values: unknown[]) => unknown): void },
  channel: string,
  action: (event: Event, ...values: unknown[]) => unknown,
): void {
  ipc.handle(channel, (event: Event, ...values: unknown[]) => desktopOperations.run(() => action(event, ...values)))
}

export function handleDesktopReadOperation<Event = IpcMainInvokeEvent>(
  ipc: { handle(channel: string, listener: (event: Event, ...values: unknown[]) => unknown): void },
  channel: string,
  action: (event: Event, ...values: unknown[]) => unknown,
): void {
  ipc.handle(channel, (event: Event, ...values: unknown[]) => desktopOperations.runRead(() => action(event, ...values)))
}
