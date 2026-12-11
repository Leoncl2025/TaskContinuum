import type { GitSyncPeer } from '../../shared/gitSync'

export interface PublicPeer {
  deviceId: string
  username: string
  machineName: string
  clientPublicKey: string
  hostPublicKey: string
  identityRevision: string
  route: { tunnelId: string; sshPort: number; controlPort: number }
}

export interface PublicPeerGrant {
  operationId: string
  grantId: string
  issuerId: string
  recipientId: string
  issuerIdentityRef: string
  recipientIdentityRef: string
}

export interface PeerConnection {
  notify(payload: unknown): Promise<unknown>
  close(): void
  connected?(): Promise<boolean>
}

/** Drives reciprocal links; all trust, signed records and transport are supplied by the owner. */
export class PeerLinks {
  private readonly connections = new Map<string, { grant: string; connection: PeerConnection }>()
  private readonly retained = new Set<string>()
  private readonly again = new Set<string>()
  private readonly running = new Map<string, Promise<void>>()
  private readonly states = new Map<string, GitSyncPeer>()
  private readonly notices = new Map<string, { payload: unknown; recipients: Set<string> }>()
  private readonly deliveries = new Map<string, Promise<void>>()
  private peers = new Map<string, PublicPeer>()
  private incoming = new Map<string, PublicPeerGrant>()
  private enabled = true
  private closed = false
  private generation = 0

  constructor(private readonly options: {
    localId: string
    localIdentityRevision(): string
    authorize(peer: PublicPeer): Promise<void>
    issue(peer: PublicPeer): Promise<void>
    connect(peer: PublicPeer, grant: PublicPeerGrant): Promise<PeerConnection>
    disconnected(peerId: string): Promise<void>
    onChanged(): void
    onError(error: unknown): void
  }) {}

  status(): GitSyncPeer[] { return [...this.states.values()].map((state) => ({ ...state })) }

  private setState(state: GitSyncPeer): void {
    const previous = this.states.get(state.deviceId)
    if (previous?.machineName === state.machineName && previous.state === state.state && previous.error === state.error) return
    this.states.set(state.deviceId, state)
    this.options.onChanged()
  }

  async reconcile(peers: PublicPeer[], incoming: PublicPeerGrant[], enabled = true): Promise<void> {
    if (this.closed) throw new Error('Peer links are closed.')
    if (!enabled && this.enabled) {
      this.generation++
      this.again.clear()
    }
    this.enabled = enabled
    this.peers = new Map(peers.filter((peer) => peer.deviceId !== this.options.localId).map((peer) => [peer.deviceId, peer]))
    this.incoming = new Map(incoming.filter((grant) => grant.recipientId === this.options.localId).map((grant) => [grant.issuerId, grant]))
    for (const id of new Set([...this.states.keys(), ...this.retained])) {
      if (!this.peers.has(id) || !enabled) await this.drop(id)
    }
    if (!enabled) return
    await Promise.all([...this.peers.keys()].map((id) => this.ensure(id)))
  }

  private currentGrant(peer: PublicPeer): PublicPeerGrant | undefined {
    const grant = this.incoming.get(peer.deviceId)
    return grant && grant.issuerIdentityRef === peer.identityRevision
      && grant.recipientIdentityRef === this.options.localIdentityRevision() ? grant : undefined
  }

  private ensure(id: string): Promise<void> {
    const prior = this.running.get(id)
    if (prior) {
      this.again.add(id)
      return prior.then(() => this.again.has(id) ? this.ensure(id) : this.running.get(id))
    }
    const work = Promise.resolve().then(async () => {
      try {
        do {
          this.again.delete(id)
          if (!this.enabled || this.closed || !this.peers.has(id)) break
          await this.reconcilePeer(id, this.generation)
        } while (this.again.has(id) && this.enabled && !this.closed && this.peers.has(id))
      } finally {
        if (this.running.get(id) === work) this.running.delete(id)
      }
    })
    this.running.set(id, work)
    return work
  }

  private async reconcilePeer(id: string, generation: number): Promise<void> {
    const peer = this.peers.get(id)
    if (!peer || !this.enabled || this.closed) return
    const enabledGeneration = () => !this.closed && this.enabled && this.generation === generation
    const active = () => enabledGeneration() && this.peers.get(id) === peer
    let authorized = false
    try {
      await this.options.authorize(peer)
      authorized = true
      if (!active()) return
      const grant = this.currentGrant(peer)
      const prior = this.connections.get(id)
      if (!grant) {
        if (prior || this.retained.has(id)) {
          prior?.connection.close()
          this.connections.delete(id)
          this.retained.delete(id)
          await this.options.disconnected(id)
        }
      } else if (prior && (prior.grant !== grant.operationId || prior.connection.connected && !await prior.connection.connected())) {
        prior.connection.close()
        this.connections.delete(id)
        if (!enabledGeneration() || !this.peers.has(id) || !this.currentGrant(this.peers.get(id)!)) {
          this.retained.delete(id)
          this.states.delete(id)
          await this.options.disconnected(id)
          return
        }
        if (!active() || this.currentGrant(peer)?.operationId !== grant.operationId) {
          this.retained.add(id)
          return
        }
        this.retained.add(id)
      }
      let connectionFailure: { error: unknown } | undefined
      if (grant && !this.connections.has(id)) {
        this.setState({ deviceId: id, machineName: peer.machineName, state: 'connecting' })
        this.retained.add(id)
        try {
          const connection = await this.options.connect(peer, grant)
          if (!active() || this.currentGrant(peer)?.operationId !== grant.operationId) {
            connection.close()
            if (!enabledGeneration() || !this.peers.has(id) || !this.currentGrant(this.peers.get(id)!)) {
              this.retained.delete(id)
              await this.options.disconnected(id)
            }
            return
          }
          this.connections.set(id, { grant: grant.operationId, connection })
        } catch (error) { connectionFailure = { error } }
      }
      // Publication can proceed when the opposite direction has not arrived yet.
      if (active()) await this.options.issue(peer)
      if (!active()) return
      if (connectionFailure) throw connectionFailure.error
      this.setState({ deviceId: id, machineName: peer.machineName, state: this.connections.has(id) ? 'linked' : 'discovered' })
      await this.deliver(id)
    } catch (error) {
      const connection = this.connections.get(id)
      connection?.connection.close()
      this.connections.delete(id)
      const peerErrorCode = (error as { name?: unknown; code?: unknown } | undefined)?.name === 'PeerControlError'
        ? (error as { code?: unknown }).code
        : undefined
      const supersededPeer = authorized && enabledGeneration() && this.peers.has(id) && !active()
      const linkingChanged = error instanceof Error && /changed while linking/.test(error.message)
      const recoverableRouteFailure = supersededPeer || (
        authorized && active() && Boolean(this.currentGrant(peer))
        && (linkingChanged || peerErrorCode === 'transport-failed' || peerErrorCode === 'invalid-grant'
          || peerErrorCode === 'timeout' || peerErrorCode === 'busy'
          || peerErrorCode === 'aborted' || peerErrorCode === 'closed')
      )
      if (recoverableRouteFailure) {
        this.retained.add(id)
      } else {
        this.retained.delete(id)
        try { await this.options.disconnected(id) } catch (cleanupError) { this.options.onError(cleanupError) }
      }
      if (!active()) return
      this.setState({ deviceId: id, machineName: peer.machineName, state: 'offline', error: error instanceof Error ? error.message : 'The peer link failed.' })
    }
  }

  async notify(operationId: string, payload: unknown, recipients: string[]): Promise<void> {
    if (this.closed) throw new Error('Peer links are closed.')
    if (!this.notices.has(operationId) && this.notices.size >= 1000) throw new Error('The pending SSH notification limit is 1,000 changes. Git publication remains available.')
    const pending = this.notices.get(operationId) ?? { payload, recipients: new Set<string>() }
    for (const id of recipients) if (id !== this.options.localId) pending.recipients.add(id)
    if (!pending.recipients.size) return
    this.notices.set(operationId, pending)
    await Promise.all([...pending.recipients].map(async (id) => { await this.ensure(id); await this.deliver(id) }))
  }

  private deliver(id: string): Promise<void> {
    const previous = this.deliveries.get(id)
    if (previous) return previous.then(() => this.deliver(id))
    const work = this.deliverCurrent(id).finally(() => { if (this.deliveries.get(id) === work) this.deliveries.delete(id) })
    this.deliveries.set(id, work)
    return work
  }

  private async deliverCurrent(id: string): Promise<void> {
    const active = this.connections.get(id)
    if (!active || !this.enabled) return
    for (const [key, notice] of this.notices) {
      if (this.closed || !this.enabled || this.connections.get(id) !== active) return
      if (!notice.recipients.has(id)) continue
      await active.connection.notify(notice.payload)
      notice.recipients.delete(id)
      if (!notice.recipients.size) this.notices.delete(key)
    }
  }

  async drop(id: string): Promise<void> {
    const active = this.connections.get(id)
    active?.connection.close()
    this.connections.delete(id)
    this.retained.delete(id)
    const changed = this.states.delete(id)
    await this.options.disconnected(id)
    if (changed) this.options.onChanged()
  }

  async pause(): Promise<void> {
    this.enabled = false
    this.generation++
    this.again.clear()
    for (const id of new Set([...this.connections.keys(), ...this.retained])) await this.drop(id).catch(() => undefined)
    await Promise.allSettled([...this.running.values()])
    await Promise.allSettled([...this.deliveries.values()])
    for (const id of new Set([...this.connections.keys(), ...this.retained, ...this.states.keys()])) await this.drop(id).catch(() => undefined)
  }

  async close(): Promise<void> {
    this.closed = true
    await this.pause()
    this.notices.clear()
  }
}
