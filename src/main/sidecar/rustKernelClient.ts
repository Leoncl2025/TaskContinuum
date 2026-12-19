import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { access } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'
import { machineAliasSchema } from '../remoteConfig/machineAlias'

const MAX_RESPONSE_LINE_BYTES = 4 * 1024 * 1024
const MAX_PENDING_CALLS = 128

const pingResultSchema = z.object({
  status: z.literal('ok'),
  version: z.string(),
  pid: z.number().int().positive(),
  platform: z.string(),
  arch: z.string(),
})

const authenticodeResultSchema = z.object({
  valid: z.literal(true),
  subject: z.string().min(1),
})

const verifyRecordsResultSchema = z.object({
  valid_operation_ids: z.array(z.string()),
  rejected: z.array(z.object({
    operation_id: z.string().optional(),
    code: z.string(),
    reason: z.string(),
  })),
})

const planDeltaResultSchema = z.object({
  delta_ids: z.array(z.string()),
  has_more: z.boolean(),
  total_missing: z.number().int().nonnegative(),
})

export const MAX_ALIAS_LAMPORT_VERSION = 1_000_000_000

export const signedMeshAliasSchema = z.object({
  deviceId: z.uuid(),
  alias: machineAliasSchema.nullable(),
  version: z.number().int().min(1).max(MAX_ALIAS_LAMPORT_VERSION),
  updatedAt: z.iso.datetime(),
  actorId: z.uuid(),
  actorPublicKey: z.string().min(20).max(120),
  signature: z.string().length(88),
}).strict()

export type SignedMeshAlias = z.infer<typeof signedMeshAliasSchema>

const reconcileAliasesResultSchema = z.object({
  entries: z.record(z.uuid(), signedMeshAliasSchema),
  activeAliases: z.record(z.uuid(), machineAliasSchema),
  changed: z.boolean(),
})

export interface DagNodeSummary {
  readonly operation_id: string
  readonly parents: readonly string[]
  readonly created_at: string
}

export async function resolveRustSidecarBinary(explicitPath?: string): Promise<string> {
  const exeName = process.platform === 'win32' ? 'tc-sidecar.exe' : 'tc-sidecar'
  if (explicitPath) {
    await access(explicitPath)
    return explicitPath
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const isPackagedAsar = Boolean(resourcesPath && __dirname.replaceAll('\\', '/').includes('/app.asar'))
  if (isPackagedAsar && resourcesPath) {
    const packagedCandidate = join(resourcesPath, 'sidecar', exeName)
    await access(packagedCandidate)
    return packagedCandidate
  }
  const candidates: string[] = []
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'sidecar', exeName))
  }
  // Anchor strictly to `__dirname` (never untrusted `process.cwd()`):
  candidates.push(
    join(__dirname, '..', 'sidecar', exeName),
    resolve(__dirname, '..', '..', 'out', 'sidecar', exeName),
    resolve(__dirname, '..', '..', '..', 'out', 'sidecar', exeName),
    resolve(__dirname, '..', '..', '..', 'rust', 'tc-sidecar', 'target', 'release', exeName),
  )
  for (const file of candidates) {
    try {
      await access(file)
      return file
    } catch {
      continue
    }
  }
  throw new Error(`Task Continuum Rust sidecar binary (${exeName}) was not found.`)
}

interface PendingCall {
  resolve(value: unknown): void
  reject(error: Error): void
  cleanup(): void
}

export class RustKernelClient {
  private child?: ChildProcessByStdio<Writable, Readable, Readable>
  private starting?: Promise<ChildProcessByStdio<Writable, Readable, Readable>>
  private nextId = 1
  private readonly pending = new Map<number, PendingCall>()
  private closed = false

  constructor(private readonly explicitBinaryPath?: string) {}

  get isRunning(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null)
  }

  private async ensureProcess(): Promise<ChildProcessByStdio<Writable, Readable, Readable>> {
    if (this.closed) throw new Error('Rust kernel sidecar client is closed.')
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child
    }
    if (this.starting) return this.starting

    const startWork = (async () => {
      const binary = await resolveRustSidecarBinary(this.explicitBinaryPath)
      if (this.closed) throw new Error('Rust kernel sidecar client is closed.')
      const proc = spawn(binary, ['--parent-pid', String(process.pid)], {
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      let stdoutBuffer = Buffer.alloc(0)
      let discardingOversized = false

      proc.stdout.on('data', (chunk: Buffer) => {
        let offset = 0
        while (offset < chunk.length) {
          const nl = chunk.indexOf(0x0a, offset)
          if (nl === -1) {
            if (!discardingOversized) {
              if (stdoutBuffer.length + (chunk.length - offset) <= MAX_RESPONSE_LINE_BYTES) {
                stdoutBuffer = Buffer.concat([stdoutBuffer, chunk.subarray(offset)])
              } else {
                stdoutBuffer = Buffer.alloc(0)
                discardingOversized = true
              }
            }
            break
          }
          const slice = chunk.subarray(offset, nl)
          offset = nl + 1
          if (discardingOversized) {
            discardingOversized = false
            continue
          }
          let lineBytes: Buffer
          if (stdoutBuffer.length === 0) {
            if (slice.length > MAX_RESPONSE_LINE_BYTES) continue
            lineBytes = slice
          } else {
            if (stdoutBuffer.length + slice.length > MAX_RESPONSE_LINE_BYTES) {
              stdoutBuffer = Buffer.alloc(0)
              continue
            }
            lineBytes = Buffer.concat([stdoutBuffer, slice])
            stdoutBuffer = Buffer.alloc(0)
          }
          if (lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 0x0d) {
            lineBytes = lineBytes.subarray(0, lineBytes.length - 1)
          }
          if (lineBytes.length === 0) continue
          this.handleResponseLine(lineBytes.toString('utf8'))
        }
      })

      proc.stderr.on('data', () => {
        // Drain stderr so pipe never backpressures.
      })

      const failAll = (reason: string) => {
        if (this.child === proc) this.child = undefined
        for (const [id, entry] of this.pending) {
          this.pending.delete(id)
          entry.cleanup()
          entry.reject(new Error(reason))
        }
      }

      proc.once('error', (err) => failAll(`Rust sidecar failed: ${err.message}`))
      proc.once('exit', (code) => failAll(`Rust sidecar exited (${code ?? 'signal'}).`))

      this.child = proc
      return proc
    })().finally(() => {
      if (this.starting === startWork) this.starting = undefined
    })

    this.starting = startWork
    return startWork
  }

  private handleResponseLine(line: string): void {
    let parsed: { id?: unknown; result?: unknown; error?: { code?: number; message?: string } }
    try {
      parsed = JSON.parse(line) as typeof parsed
    } catch {
      return
    }
    if (typeof parsed.id !== 'number') return
    let targetId = parsed.id
    if (targetId === 0 && parsed.error && this.pending.size === 1) {
      targetId = this.pending.keys().next().value!
    }
    const waiter = this.pending.get(targetId)
    if (!waiter) return
    this.pending.delete(targetId)
    waiter.cleanup()
    if (parsed.error) {
      waiter.reject(new Error(parsed.error.message ?? 'Rust sidecar RPC error.'))
    } else {
      waiter.resolve(parsed.result)
    }
  }

  async call(method: string, params: unknown = null, signal: AbortSignal = AbortSignal.timeout(15000)): Promise<unknown> {
    signal.throwIfAborted()
    if (this.pending.size >= MAX_PENDING_CALLS) {
      throw new Error('Rust sidecar request queue is full.')
    }
    const proc = await this.ensureProcess()
    signal.throwIfAborted()
    if (this.pending.size >= MAX_PENDING_CALLS) {
      throw new Error('Rust sidecar request queue is full.')
    }
    const id = this.nextId++
    const frame = `${JSON.stringify({ id, method, params })}\n`
    if (Buffer.byteLength(frame, 'utf8') > MAX_RESPONSE_LINE_BYTES) {
      throw new Error('Rust sidecar request frame exceeds 4 MiB limit.')
    }

    return new Promise<unknown>((resolveCall, rejectCall) => {
      const onAbort = () => {
        if (this.pending.delete(id)) {
          rejectCall(new Error('Rust sidecar call aborted.'))
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      const cleanup = () => signal.removeEventListener('abort', onAbort)
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall, cleanup })

      proc.stdin.write(frame, (err) => {
        if (err && this.pending.delete(id)) {
          cleanup()
          rejectCall(new Error(`Failed writing to Rust sidecar: ${err.message}`))
        }
      })
    })
  }

  async ping(signal?: AbortSignal) {
    return pingResultSchema.parse(await this.call('kernel.ping', null, signal))
  }

  async verifyAuthenticode(filePath: string, signal?: AbortSignal) {
    return authenticodeResultSchema.parse(
      await this.call('security.verify_authenticode', { path: filePath }, signal),
    )
  }

  async verifyRecordsBatch(
    workspaceId: string,
    records: readonly unknown[],
    trustedKeys: Readonly<Record<string, string>>,
    allowSelfSignedDevicePublish = false,
    signal?: AbortSignal,
  ) {
    return verifyRecordsResultSchema.parse(
      await this.call(
        'crypto.verify_records',
        {
          workspace_id: workspaceId,
          records,
          trusted_keys: trustedKeys,
          allow_self_signed_device_publish: allowSelfSignedDevicePublish,
        },
        signal,
      ),
    )
  }

  async planCausalDelta(
    nodes: readonly DagNodeSummary[],
    peerKnownIds: readonly string[],
    maxBatch = 256,
    signal?: AbortSignal,
  ) {
    return planDeltaResultSchema.parse(
      await this.call(
        'crdt.plan_delta',
        {
          nodes,
          peer_known_ids: peerKnownIds,
          max_batch: maxBatch,
        },
        signal,
      ),
    )
  }

  async reconcileSignedAliases(
    params: {
      local: Readonly<Record<string, SignedMeshAlias>>
      incoming: Readonly<Record<string, SignedMeshAlias>>
      blockedActors?: readonly string[]
      pinnedKeys?: Readonly<Record<string, string>>
    },
    signal?: AbortSignal,
  ) {
    return reconcileAliasesResultSchema.parse(
      await this.call(
        'crdt.reconcile_aliases',
        {
          local: params.local,
          incoming: params.incoming,
          blockedActors: params.blockedActors ?? [],
          pinnedKeys: params.pinnedKeys ?? {},
        },
        signal,
      ),
    )
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const proc = this.child
    this.child = undefined
    if (!proc) {
      await this.starting?.catch(() => undefined)
      return
    }
    try {
      if (!proc.killed && proc.exitCode === null) {
        const exitPromise = new Promise<void>((resolveExit) => {
          const timer = setTimeout(() => {
            try { proc.kill() } catch { /* ignore */ }
            resolveExit()
          }, 1000)
          timer.unref?.()
          proc.once('exit', () => {
            clearTimeout(timer)
            resolveExit()
          })
        })
        try {
          proc.stdin.end(`${JSON.stringify({ id: this.nextId++, method: 'kernel.shutdown', params: null })}\n`)
        } catch {
          try { proc.kill() } catch { /* ignore */ }
        }
        await exitPromise
      }
    } finally {
      for (const [id, entry] of this.pending) {
        this.pending.delete(id)
        entry.cleanup()
        entry.reject(new Error('Rust sidecar closed.'))
      }
    }
  }
}

let sharedSidecar: RustKernelClient | undefined

export function getSharedRustKernel(): RustKernelClient {
  sharedSidecar ??= new RustKernelClient()
  return sharedSidecar
}

export async function closeSharedRustKernel(): Promise<void> {
  const active = sharedSidecar
  sharedSidecar = undefined
  await active?.close()
}
