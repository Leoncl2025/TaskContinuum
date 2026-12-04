import { z } from 'zod'

export const SUBMIT_TURN_METHOD = 'taskcontinuum/submitTurn'
export const TURN_DELIVERY_CAPABILITY = { taskcontinuumTurnDelivery: 1 } as const
export const SUBMIT_QUEUE_METHOD = 'taskcontinuum/submitQueuedMessage'
export const REMOVE_QUEUE_METHOD = 'taskcontinuum/removeQueuedMessage'
export const QUEUE_DELIVERY_CAPABILITY = { taskcontinuumQueueDelivery: 1 } as const
export const BOUNDED_QUEUE_DEDUP_CAPABILITY = { taskcontinuumBoundedQueueDedup: 1 } as const
export const SUBMISSION_ID_META_KEY = 'taskcontinuumSubmissionId'
export const VERIFY_HISTORY_META_KEY = 'taskcontinuumVerifyHistory'
export const SUBMIT_INTERACTION_METHOD = 'taskcontinuum/submitInteraction'
export const INTERACTIVE_ACTIONS_CAPABILITY = { taskcontinuumInteractiveActions: 2 } as const

export function interactiveActionsVersion(meta: Record<string, unknown> | undefined): number {
  const raw = meta?.taskcontinuumInteractiveActions
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 0
}

export const interactionReceiptSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('confirmed') }).strict(),
  z.object({
    status: z.literal('rejected'),
    reason: z.enum(['authorization', 'validation', 'unavailable']),
  }).strict(),
])

const interactionRejectionMessages = {
  authorization: 'Interactive action rejected: access to the owner chat changed.',
  validation: 'Interactive action rejected: invalid parameters.',
  unavailable: 'The active turn or interactive prompt is no longer available on the owner Host.',
} as const

export function interactionRejectionMessage(reason: 'authorization' | 'validation' | 'unavailable'): string {
  return interactionRejectionMessages[reason]
}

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

const queueRejectionMessages = {
  models: 'No message was queued. The model or its configuration was rejected by the owner Host.',
  authorization: 'No message was queued. Access to the owner chat changed.',
  validation: 'No message was queued. The message parameters were rejected before dispatch.',
  busy: 'Another delivery or review is in progress for this chat. Retry once it settles.',
  limit: 'Queue limit reached on the owner chat. Wait for queued items to run or cancel one first.',
  unavailable: 'No message was queued. The owner chat was not ready for this message.',
} as const

export type QueueRejectionReason = keyof typeof queueRejectionMessages

export const queueDeliveryReceiptSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('confirmed'), id: z.uuid() }).strict(),
  z.object({
    status: z.literal('rejected'),
    id: z.uuid(),
    // Accept and normalize legacy preview `duplicate` on read while emitting only capability-1 reasons on send.
    reason: z.enum(['models', 'authorization', 'validation', 'duplicate', 'busy', 'limit', 'unavailable'])
      .transform((reason): QueueRejectionReason => (reason === 'duplicate' ? 'validation' : reason)),
  }).strict(),
])

export class AgentHostQueueNotDispatchedError extends Error {
  constructor(readonly reason: QueueRejectionReason, options?: ErrorOptions, customMessage?: string) {
    super(customMessage ?? queueRejectionMessages[reason], options)
    this.name = 'AgentHostQueueNotDispatchedError'
  }

  static fromQueuePhase(phase: string, cause: unknown): AgentHostQueueNotDispatchedError {
    if (cause instanceof AgentHostQueueBusyError) return new AgentHostQueueNotDispatchedError('busy', { cause })
    if (cause instanceof AgentHostQueueLimitError) return new AgentHostQueueNotDispatchedError('limit', { cause })
    return new AgentHostQueueNotDispatchedError(
      phase === 'models' || phase === 'authorization' || phase === 'validation' ? phase : 'unavailable',
      { cause },
    )
  }
}

export class AgentHostQueueBusyError extends Error {
  constructor(message = 'Another delivery or review is in progress for this chat.') {
    super(message)
    this.name = 'AgentHostQueueBusyError'
  }
}

export class AgentHostQueueLimitError extends Error {
  constructor(max: number) {
    super(`At most ${max} messages can be queued at once.`)
    this.name = 'AgentHostQueueLimitError'
  }
}

export class AgentHostQueuedMessageAlreadyStartedError extends Error {
  constructor() {
    super('This queued message has already started as a turn. Use Stop to cancel the running turn.')
    this.name = 'AgentHostQueuedMessageAlreadyStartedError'
  }
}

export class AgentHostQueuedMessageNotFoundError extends Error {
  constructor() {
    super('This queued message is no longer in the queue.')
    this.name = 'AgentHostQueuedMessageNotFoundError'
  }
}

export type RemoveQueuedRejectionReason = 'already-started' | 'not-found' | 'busy' | 'authorization' | 'validation' | 'unavailable'

export const removeQueuedReceiptSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('removed'), id: z.string().min(1).max(200) }).strict(),
  z.object({
    status: z.literal('rejected'),
    id: z.string().min(1).max(200),
    reason: z.enum(['already-started', 'not-found', 'busy', 'authorization', 'validation', 'unavailable']),
  }).strict(),
])
