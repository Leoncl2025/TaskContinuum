import { createHash } from 'node:crypto'
import { z } from 'zod'

export const sshPublicKeySchema = z.string().max(100).regex(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/).refine((value) => {
  const encoded = value.split(' ')[1]
  const bytes = Buffer.from(encoded, 'base64')
  return bytes.length === 51 && bytes.toString('base64') === encoded && bytes.readUInt32BE(0) === 11
    && bytes.subarray(4, 15).toString() === 'ssh-ed25519' && bytes.readUInt32BE(15) === 32
}, 'An Ed25519 SSH public key is required.')

export const devTunnelIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{2,59}\.[a-z0-9]{2,12}$/)
export const devTunnelRouteSchema = z.object({
  kind: z.literal('dev-tunnel'), tunnelId: devTunnelIdSchema,
  sshPort: z.number().int().min(1024).max(65535),
  hostPublicKey: sshPublicKeySchema, clientPublicKey: sshPublicKeySchema,
}).strict()
export type DevTunnelRoute = z.infer<typeof devTunnelRouteSchema>

export function sshFingerprint(key: string): string {
  return `SHA256:${createHash('sha256').update(Buffer.from(sshPublicKeySchema.parse(key).split(' ')[1], 'base64')).digest('base64url').replaceAll('-', '+').replaceAll('_', '/')}`
}

export const TASKCONTINUUM_TUNNEL_LABEL = 'taskcontinuum-v1'
export const meshSshUsernamePrefix = 'tc-mesh:'

const ed25519OpenSshHeader = Buffer.from([
  0x00, 0x00, 0x00, 0x0b,
  0x73, 0x73, 0x68, 0x2d, 0x65, 0x64, 0x32, 0x35, 0x35, 0x31, 0x39,
  0x00, 0x00, 0x00, 0x20,
])

function compactEd25519PublicKey(sshPublicKey: string): string {
  const valid = sshPublicKeySchema.parse(sshPublicKey)
  const blob = Buffer.from(valid.split(' ')[1], 'base64')
  return blob.subarray(19, 51).toString('base64')
}

function expandEd25519PublicKey(rawBase64: string): string {
  const raw = Buffer.from(rawBase64, 'base64')
  if (raw.length !== 32 || raw.toString('base64') !== rawBase64) {
    throw new Error('Invalid compact Ed25519 public key.')
  }
  const fullBlob = Buffer.concat([ed25519OpenSshHeader, raw])
  return sshPublicKeySchema.parse(`ssh-ed25519 ${fullBlob.toString('base64')}`)
}

const rawBeaconSchema = z.object({
  v: z.literal(1),
  id: z.uuid(),
  u: z.string().min(1).max(64),
  m: z.string().min(1).max(128),
  hp: z.string().min(40).max(48),
  cp: z.string().min(40).max(48),
  sp: z.number().int().min(1024).max(65535),
  mp: z.number().int().min(1024).max(65535).optional(),
}).strict()

export interface TunnelPeerBeacon {
  readonly tunnelId: string
  readonly deviceId: string
  readonly username: string
  readonly machineName: string
  readonly hostPublicKey: string
  readonly clientPublicKey: string
  readonly sshPort: number
  readonly controlPort?: number
}

export function encodeTunnelPeerBeacon(input: Omit<TunnelPeerBeacon, 'tunnelId'>): string {
  const encoded = JSON.stringify({
    v: 1,
    id: z.uuid().parse(input.deviceId),
    u: input.username.trim().slice(0, 48) || 'user',
    m: input.machineName.trim().slice(0, 64) || 'Machine',
    hp: compactEd25519PublicKey(input.hostPublicKey),
    cp: compactEd25519PublicKey(input.clientPublicKey),
    sp: z.number().int().min(1024).max(65535).parse(input.sshPort),
    ...(input.controlPort !== undefined ? { mp: z.number().int().min(1024).max(65535).parse(input.controlPort) } : {}),
  })
  if (encoded.length > 395) {
    throw new Error('Encoded Dev Tunnel peer beacon exceeds description limit.')
  }
  return encoded
}

export function decodeTunnelPeerBeacon(tunnelId: string, description: string | undefined): TunnelPeerBeacon | undefined {
  if (!description || !description.startsWith('{')) return undefined
  try {
    const validTunnelId = devTunnelIdSchema.parse(tunnelId)
    const raw = rawBeaconSchema.parse(JSON.parse(description))
    return {
      tunnelId: validTunnelId,
      deviceId: raw.id,
      username: raw.u,
      machineName: raw.m,
      hostPublicKey: expandEd25519PublicKey(raw.hp),
      clientPublicKey: expandEd25519PublicKey(raw.cp),
      sshPort: raw.sp,
      ...(raw.mp !== undefined ? { controlPort: raw.mp } : {}),
    }
  } catch {
    return undefined
  }
}