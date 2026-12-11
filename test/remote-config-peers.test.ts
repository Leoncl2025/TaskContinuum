import { describe, expect, it, vi } from 'vitest'
import { PeerLinks } from '../src/main/remoteConfig/peers'
import type { PublicPeer, PublicPeerGrant } from '../src/main/remoteConfig/peers'

function peer(id: string): PublicPeer {
  return { deviceId: id, machineName: `Machine-${id}`, username: 'owner', clientPublicKey: 'validated', hostPublicKey: 'validated', identityRevision: `identity-${id}`, route: { tunnelId: 'owner.eus', sshPort: 10000, controlPort: 10001 } }
}
function grant(id: string): PublicPeerGrant {
  return { operationId: `grant-${id}`, grantId: `pair-${id}`, issuerId: id, recipientId: 'A', issuerIdentityRef: `identity-${id}`, recipientIdentityRef: 'identity-A' }
}

describe('reciprocal peer orchestration', () => {
  it('publishes separate grants and connects B and C independently without implicit B/C pairing', async () => {
    const issue = vi.fn(async (peer: PublicPeer) => { expect(peer.deviceId).not.toBe('A') })
    const notices = new Map<string, unknown[]>()
    const links = new PeerLinks({
      localId: 'A', localIdentityRevision: () => 'identity-A', authorize: async () => {}, issue,
      connect: async (peer) => {
        notices.set(peer.deviceId, [])
        return { notify: async (payload) => { notices.get(peer.deviceId)!.push(payload) }, close: vi.fn() }
      },
      disconnected: async () => {}, onChanged: () => {}, onError: (error) => { throw error },
    })
    await links.reconcile([peer('A'), peer('B'), peer('C')], [])
    expect(issue.mock.calls.map(([value]) => value.deviceId)).toEqual(['B', 'C'])
    await links.reconcile([peer('A'), peer('B'), peer('C')], [grant('B'), grant('C')])
    expect(links.status().map((state) => state.state)).toEqual(['linked', 'linked'])
    await links.notify('binding-one', { taskId: 'T-0009' }, ['B'])
    expect(notices.get('B')).toEqual([{ taskId: 'T-0009' }])
    expect(notices.get('C')).toEqual([])
    await links.close()
  })

  it('does not let an offline peer block another and closes stale grants', async () => {
    const close = vi.fn()
    const links = new PeerLinks({
      localId: 'A', localIdentityRevision: () => 'identity-A', authorize: async () => {}, issue: async () => {},
      connect: async (peer) => {
        if (peer.deviceId === 'B') throw new Error('B is offline')
        return { notify: async () => {}, close }
      },
      disconnected: async () => {}, onChanged: () => {}, onError: (error) => { throw error },
    })
    await links.reconcile([peer('B'), peer('C')], [grant('B'), grant('C')])
    expect(links.status()).toEqual(expect.arrayContaining([
      expect.objectContaining({ deviceId: 'B', state: 'offline' }),
      expect.objectContaining({ deviceId: 'C', state: 'linked' }),
    ]))
    await links.reconcile([peer('C')], [])
    expect(close).toHaveBeenCalledOnce()
    expect(links.status()[0].state).toBe('discovered')
    await links.close()
  })

  it('drains a notification arriving as the prior reconciliation completes without another tick', async () => {
    const sent: unknown[] = []
    let late: Promise<void> | undefined
    let armed = false
    const links = new PeerLinks({
      localId: 'A', localIdentityRevision: () => 'identity-A', authorize: async () => {}, issue: async () => {},
      connect: async () => ({ notify: async (payload) => {
        sent.push(payload)
        if (armed && payload === 'first' && !late) late = links.notify('late-op', 'late', ['B'])
      }, close: () => {} }),
      disconnected: async () => {}, onError: (error) => { throw error },
      onChanged: () => {},
    })
    await links.reconcile([peer('B')], [grant('B')])
    armed = true
    await links.notify('first-op', 'first', ['B'])
    if (!late) throw new Error('The late notification was not scheduled.')
    await late
    expect(sent).toEqual(['first', 'late'])
    await links.close()
  })

  it('does not broadcast unchanged peers while still checking grants and reporting real transitions', async () => {
    const changed = vi.fn()
    const issue = vi.fn(async () => {})
    const links = new PeerLinks({
      localId: 'A', localIdentityRevision: () => 'identity-A', authorize: async () => {}, issue,
      connect: async () => ({ notify: async () => {}, close: () => {} }),
      disconnected: async () => {}, onChanged: changed, onError: (error) => { throw error },
    })
    try {
      await links.reconcile([peer('B'), peer('C')], [])
      changed.mockClear()
      issue.mockClear()
      await links.reconcile([peer('B'), peer('C')], [])
      expect(changed).not.toHaveBeenCalled()
      expect(issue).toHaveBeenCalledTimes(2)
      await links.reconcile([peer('B'), peer('C')], [grant('B'), grant('C')])
      expect(changed).toHaveBeenCalled()
      expect(links.status().map((item) => item.state)).toEqual(['linked', 'linked'])
    } finally { await links.close() }
  })

  it('retains readiness across recoverable PeerControlError, then disconnects cleanly on grant revocation or pause', async () => {
    const disconnected = vi.fn(async () => {})
    let failTransport = false
    const links = new PeerLinks({
      localId: 'A',
      localIdentityRevision: () => 'identity-A',
      authorize: async () => {},
      issue: async () => {},
      connect: async () => {
        if (failTransport) {
          const err = new Error('The authenticated SSH metadata connection failed.')
          err.name = 'PeerControlError'
          Object.assign(err, { code: 'transport-failed' })
          throw err
        }
        return { notify: async () => {}, close: () => {}, connected: async () => false }
      },
      disconnected,
      onChanged: () => {},
      onError: (error) => { throw error },
    })
    try {
      await links.reconcile([peer('B')], [grant('B')])
      expect(disconnected).not.toHaveBeenCalled()

      // Transient/stale-route PeerControlError keeps readiness retained without calling disconnected
      failTransport = true
      await links.reconcile([peer('B')], [grant('B')])
      expect(links.status()).toEqual([expect.objectContaining({ deviceId: 'B', state: 'offline' })])
      expect(disconnected).not.toHaveBeenCalled()

      // Subsequent grant revocation still calls disconnected for the retained peer
      await links.reconcile([peer('B')], [])
      expect(disconnected).toHaveBeenCalledTimes(1)

      // Re-enter retained failure state and verify pause() also disconnects cleanly
      await links.reconcile([peer('B')], [grant('B')])
      expect(disconnected).toHaveBeenCalledTimes(1)
      await links.pause()
      expect(disconnected).toHaveBeenCalledTimes(2)
      expect(links.status()).toEqual([])
    } finally {
      await links.close()
    }
  })

  it('does not drop microtask-queued reconciliations or resurrect peers removed during async connected() checks', async () => {
    let resolveConnected!: (value: boolean) => void
    let suspendConnected = false
    const connectedRevisions: string[] = []
    const disconnected = vi.fn(async () => {})
    const links = new PeerLinks({
      localId: 'A',
      localIdentityRevision: () => 'identity-A',
      authorize: async () => {},
      issue: async () => {},
      connect: async (p) => {
        connectedRevisions.push(p.identityRevision)
        return {
          notify: async () => {},
          close: () => {},
          connected: () => suspendConnected
            ? new Promise<boolean>((resolve) => { resolveConnected = resolve })
            : Promise.resolve(true),
        }
      },
      disconnected,
      onChanged: () => {},
      onError: (error) => { throw error },
    })
    try {
      // 1. Trigger a second reconcile in the exact microtask as the first reconcile finishes
      const first = links.reconcile([peer('B')], [])
      const second = first.then(() => links.reconcile(
        [{ ...peer('B'), identityRevision: 'identity-B-v2' }],
        [{ ...grant('B'), operationId: 'grant-B-v2', issuerIdentityRef: 'identity-B-v2' }],
      ))
      await second
      expect(connectedRevisions).toEqual(['identity-B-v2'])
      expect(links.status()).toEqual([expect.objectContaining({ deviceId: 'B', state: 'linked' })])

      // 2. Remove peer B while prior.connection.connected() is suspended -> must not redial or resurrect state
      suspendConnected = true
      const inFlight = links.reconcile(
        [{ ...peer('B'), identityRevision: 'identity-B-v2' }],
        [{ ...grant('B'), operationId: 'grant-B-v2', issuerIdentityRef: 'identity-B-v2' }],
      )
      await vi.waitFor(() => expect(resolveConnected).toBeTypeOf('function'))
      await links.reconcile([], [])
      resolveConnected(false)
      await inFlight
      expect(connectedRevisions).toEqual(['identity-B-v2'])
      expect(links.status()).toEqual([])
    } finally {
      await links.close()
    }
  })
})
