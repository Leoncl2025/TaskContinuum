import { z } from 'zod'

export const SUBMIT_TURN_METHOD = 'taskcontinuum/submitTurn'
export const TURN_DELIVERY_CAPABILITY = { taskcontinuumTurnDelivery: 1 } as const

export const DISPATCH_ACTION_RPC_METHOD = 'taskcontinuum/dispatchAction'
export const INTERACTIVE_ACTIONS_CAPABILITY = { taskcontinuumInteractiveActions: 2 } as const
export const PENDING_RELAY_TOKEN_CAPABILITY = { taskcontinuumPendingRelayTokens: 1 } as const

const rejectionMessages = {
  models: 'No turn was sent. The model or its configuration was rejected by the owner Host.',
  authorization: 'No turn was sent. Access to the owner chat changed.',
  validation: 'No turn was sent. The turn parameters were rejected before dispatch.',
  unavailable: 'No turn was sent. The owner chat was not ready for this message.',
} as const

export type TurnRejectionReason = keyof typeof rejectionMessages

export const turnDeliveryReceiptSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('confirmed'), turnId: z.uuid() }).strict(),
  z.object({ status: z.literal('rejected'), turnId: z.uuid(), reason: z.enum(['models', 'authorization', 'validation', 'unavailable']) }).strict(),
])

const interactiveRejectionMessages = {
  models: 'The selected model or configuration was rejected by the owner Host.',
  authorization: 'Access to the owner chat changed before the action could be applied.',
  validation: 'The chat action was rejected by the Host.',
  staleState: 'The chat state changed on the owner Host before this action arrived.',
  unconfirmed: 'The chat state changed while the action was in flight to the Agent Host; inspect the chat before retrying.',
  unsupported: 'Update Task Continuum or the Agent Host on the owner device to use this action.',
} as const

export type InteractiveRejectionReason = keyof typeof interactiveRejectionMessages

export const interactiveActionReceiptSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('accepted') }).strict(),
  z.object({
    status: z.literal('rejected'),
    reason: z.enum(['models', 'authorization', 'validation', 'staleState', 'unconfirmed', 'unsupported']),
  }).strict(),
])

export class AgentHostInteractiveActionRejectedError extends Error {
  constructor(readonly reason: InteractiveRejectionReason, options?: ErrorOptions) {
    super(interactiveRejectionMessages[reason], options)
    this.name = 'AgentHostInteractiveActionRejectedError'
  }
}

export class AgentHostTurnNotDispatchedError extends Error {
  constructor(readonly reason: TurnRejectionReason, options?: ErrorOptions) {
    super(rejectionMessages[reason], options)
    this.name = 'AgentHostTurnNotDispatchedError'
  }

  static fromSendPhase(phase: string, cause: unknown): AgentHostTurnNotDispatchedError {
    return new AgentHostTurnNotDispatchedError(
      phase === 'models' || phase === 'authorization' || phase === 'validation' ? phase : 'unavailable',
      { cause },
    )
  }
}
