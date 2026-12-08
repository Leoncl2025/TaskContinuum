import type { DesktopOperations } from './desktopOperations'

interface RestartDependencies {
  operations: DesktopOperations
  requestRenderer?(requestId: string): void
  resumeRenderer(restartRequired: boolean): void
  rendererAvailable(): boolean
  hasActiveWork?(): boolean
  cleanup(): Promise<void>
  timeoutMs?: number
  drainTimeoutMs?: number
}

export class UpdateRestartGuard {
  private active = false
  private aborted = false

  constructor(private readonly dependencies: RestartDependencies) {}

  get preparing(): boolean { return this.active }

  respond(requestId: string, blockers: string[]): void {
    void requestId
    void blockers
    throw new Error('This update restart request is no longer current.')
  }

  abort(): void {
    this.aborted = true
  }

  async install(installer: () => void | Promise<void>): Promise<void> {
    const { operations } = this.dependencies
    const drainTimeoutMs = this.dependencies.drainTimeoutMs ?? 300
    this.aborted = false
    if (!operations.tryLock()) {
      await operations.acquireInstallLock(drainTimeoutMs, true)
    }
    this.active = true
    let cleanupStarted = false
    try {
      this.assertWindowAvailable()
      cleanupStarted = true
      await this.dependencies.cleanup()
      this.assertWindowAvailable()
      await installer()
      // Keep operations locked until the installer exits this process.
    } catch (error) {
      this.active = false
      if (cleanupStarted) operations.requireRestart()
      else operations.unlock()
      this.dependencies.resumeRenderer(cleanupStarted)
      if (cleanupStarted) throw new Error(`${error instanceof Error ? error.message : 'The update could not complete.'} Application services have stopped. Close and reopen Task Continuum before continuing.`, { cause: error })
      throw error
    }
  }

  private assertWindowAvailable(): void {
    if (this.aborted || !this.dependencies.rendererAvailable()) {
      throw new Error('The original application window is unavailable. Restart the application before updating.')
    }
  }
}
