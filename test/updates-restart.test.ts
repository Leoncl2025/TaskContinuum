// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { DesktopOperations } from '../src/main/desktopOperations'
import { UpdateRestartGuard } from '../src/main/updateRestartGuard'

function fixture() {
  const operations = new DesktopOperations()
  const dependencies = {
    operations,
    resumeRenderer: vi.fn(),
    rendererAvailable: vi.fn(() => true),
    hasActiveWork: vi.fn(() => false),
    cleanup: vi.fn(async () => {}),
    drainTimeoutMs: 20,
  }
  const guard = new UpdateRestartGuard(dependencies)
  const installer = vi.fn()
  return { dependencies, operations, guard, installer }
}

describe('update restart coordination', () => {
  it('runs cleanup and invokes the installer immediately even when Agent Host turns or background work are active', async () => {
    const { dependencies, operations, guard, installer } = fixture()
    dependencies.hasActiveWork.mockReturnValue(true)
    await guard.install(installer)
    expect(dependencies.cleanup).toHaveBeenCalledOnce()
    expect(installer).toHaveBeenCalledOnce()
    expect(dependencies.cleanup.mock.invocationCallOrder[0]).toBeLessThan(installer.mock.invocationCallOrder[0])
    expect(() => operations.run(() => {})).toThrow('preparing')
    expect(dependencies.resumeRenderer).not.toHaveBeenCalled()
  })

  it('rejects overlapping installs without unlocking the first one', async () => {
    const { dependencies, operations, guard, installer } = fixture()
    let releaseCleanup!: () => void
    dependencies.cleanup.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseCleanup = resolve }))
    const first = guard.install(installer)
    await expect(guard.install(installer)).rejects.toThrow('already')
    expect(() => operations.run(() => {})).toThrow('preparing')
    releaseCleanup()
    await first
    expect(installer).toHaveBeenCalledOnce()
  })

  it('proceeds after drainTimeoutMs without refusing update when a long desktop IPC operation is active', async () => {
    const { operations, guard, installer } = fixture()
    let finish = () => {}
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const operation = operations.run(() => pending)
    await guard.install(installer)
    expect(installer).toHaveBeenCalledOnce()
    finish()
    await operation
  })

  it('releases failed and synchronous operation counters without swallowing failures', async () => {
    const operations = new DesktopOperations()
    expect(() => operations.run(() => { throw new Error('sync failure') })).toThrow('sync failure')
    await expect(operations.run(async () => { throw new Error('async failure') })).rejects.toThrow('async failure')
    expect(operations.run(() => 42)).toBe(42)
    expect(() => operations.lock()).not.toThrow()
  })

  it('does not accept an unsolicited or stale acknowledgement', () => {
    const { guard } = fixture()
    expect(() => guard.respond(crypto.randomUUID(), [])).toThrow('no longer current')
  })

  it('never installs if cleanup fails', async () => {
    const { dependencies, operations, guard, installer } = fixture()
    dependencies.cleanup.mockRejectedValue(new Error('Saving preferences failed'))
    await expect(guard.install(installer)).rejects.toThrow('Saving preferences failed')
    expect(installer).not.toHaveBeenCalled()
    expect(dependencies.resumeRenderer).toHaveBeenCalledExactlyOnceWith(true)
    expect(() => operations.run(() => {})).toThrow('services have stopped')
  })

  it('aborts if the window disappears during cleanup', async () => {
    const { dependencies, guard, installer } = fixture()
    dependencies.cleanup.mockImplementation(async () => { guard.abort() })
    await expect(guard.install(installer)).rejects.toThrow('window is unavailable')
    expect(installer).not.toHaveBeenCalled()
  })

  it('surfaces installer launch failure and releases the renderer', async () => {
    const { dependencies, operations, guard, installer } = fixture()
    installer.mockImplementation(() => { throw new Error('Installer could not start') })
    await expect(guard.install(installer)).rejects.toThrow('Installer could not start')
    expect(dependencies.resumeRenderer).toHaveBeenCalledExactlyOnceWith(true)
    expect(() => operations.run(() => {})).toThrow('services have stopped')
    await expect(guard.install(installer)).rejects.toThrow('services have stopped')
  })

  it('does not block restart on slow in-flight read-only polls while rejecting new reads during preparation', async () => {
    const { operations, guard, installer } = fixture()
    let finishSlowRead!: () => void
    const slowRead = operations.runReadAsync(() => new Promise<string>((resolve) => {
      finishSlowRead = () => resolve('done')
    }))
    try {
      await guard.install(installer)
      expect(installer).toHaveBeenCalledOnce()
      await expect(operations.runReadAsync(async () => 'poll')).rejects.toThrow('preparing')
    } finally {
      finishSlowRead()
      await slowRead
    }
  })

  it('drains short in-flight write operations within drainTimeoutMs before invoking cleanup and installer', async () => {
    const operations = new DesktopOperations()
    const installer = vi.fn()
    let shortWriteDone = false
    const cleanup = vi.fn(async () => {
      expect(shortWriteDone).toBe(true)
    })
    const guard = new UpdateRestartGuard({
      operations,
      resumeRenderer: vi.fn(),
      rendererAvailable: () => true,
      cleanup,
      drainTimeoutMs: 150,
    })

    let finishShortWrite!: () => void
    const shortWrite = operations.runAsync(() => new Promise<void>((resolve) => {
      finishShortWrite = () => { shortWriteDone = true; resolve() }
    }))

    const installing = guard.install(installer)
    expect(() => operations.run(() => {})).toThrow('preparing')
    expect(() => operations.runRead(() => {})).toThrow('preparing')

    setTimeout(() => finishShortWrite(), 15)
    await Promise.all([shortWrite, installing])
    expect(cleanup).toHaveBeenCalledOnce()
    expect(installer).toHaveBeenCalledOnce()
  })
})
