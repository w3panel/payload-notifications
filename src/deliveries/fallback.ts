import type { Payload } from 'payload'
import { isDuplicateKeyError } from '../data/errors'
import { toRelationId } from '../data/ids'
import { tenantData, tenantOf } from '../data/tenantField'
import type {
  NormalizedNotificationsPluginOptions,
  NotificationDeliveryFallback,
  RecipientDestinations,
} from '../types'
import { NOTIFICATION_SEND_TASK } from '../jobs/constants'
import { writeNotificationLog } from '../jobs/writeLog'
import { maskDestination } from '../recipients/resolve'
import { buildSendOnceKey, findDeliveryByKey, releaseDeliveryKey, sendOnceEventKey } from './keys'

export type FallbackReason = 'permanent' | 'no-destination' | 'policy'

export const DEFAULT_FALLBACK_ON: FallbackReason[] = ['permanent', 'no-destination', 'policy']

/** The parts of a primary delivery a fallback copies. */
export type FallbackSource = {
  id: string | number
  event: string
  eventId?: string | null
  trigger: string
  triggerOrigin?: string | null
  triggerVersion?: number | null
  triggerPolicy?: string | null
  channel: string
  templateSlug: string
  recipientKey?: string | null
  recipientId?: string | null
  recipientAlias?: string | null
  classification?: string | null
  category?: string | null
  /** With `hostTenantField` the tenant is under that name instead. */
  tenant?: string | null
  idempotencyKey: string
  dedupeKey?: string | null
  context?: unknown
  maxAttempts?: number | null
  retryPolicy?: unknown
  fallback?: NotificationDeliveryFallback | null
  recipientDestinations?: RecipientDestinations | null
}

/**
 * Creates and queues the fallback delivery for `primary` when its fallback
 * covers `reason`. Never used for unknown outcomes. Returns the new delivery ID, or the
 * ID of the delivery that already holds the fallback's key.
 */
export const createFallbackDelivery = async ({
  payload,
  options,
  primary,
  reason,
  detail,
}: {
  payload: Payload
  options: NormalizedNotificationsPluginOptions
  primary: FallbackSource
  reason: FallbackReason
  detail: string
}): Promise<string | undefined> => {
  const fallback = primary.fallback
  if (!fallback || !(fallback.on ?? DEFAULT_FALLBACK_ON).includes(reason)) return undefined
  if (!options.channels.includes(fallback.channel)) return undefined

  const destination =
    primary.recipientDestinations?.[fallback.channel as keyof RecipientDestinations] ?? undefined
  // A send-once primary gets a send-once fallback key: if the recipient already has a
  // delivery for this event on the fallback channel, the unique key stops a second one.
  const sendOnceEvent = sendOnceEventKey(primary.idempotencyKey)
  const idempotencyKey = sendOnceEvent
    ? await buildSendOnceKey({
        eventKey: sendOnceEvent,
        channel: fallback.channel,
        destination,
        recipientId: primary.recipientId,
        recipientKey: primary.recipientKey,
      })
    : `${primary.idempotencyKey}::fallback:${fallback.channel}`
  const template = fallback.template || primary.templateSlug

  if (!destination) {
    await writeNotificationLog({
      payload,
      options,
      input: {
        userId: primary.recipientId ?? '',
        event: primary.event,
        channel: fallback.channel,
        template,
        idempotencyKey,
      },
      status: 'skipped',
      error: `Fallback to ${fallback.channel} skipped: no ${fallback.channel} destination`,
      fingerprint: idempotencyKey,
      failureClassification: 'terminal',
      outcome: 'skipped',
    })
    return undefined
  }

  // Up to two tries: the second after a send-once key was handed on (see releaseDeliveryKey).
  let created: { id: string | number } | undefined
  for (let tries = 0; !created; tries++) {
    try {
      created = (await payload.create({
        collection: options.collections.deliveries as never,
        overrideAccess: true,
        data: {
          event: primary.event,
          eventId: primary.eventId,
          trigger: primary.trigger,
          triggerOrigin: primary.triggerOrigin,
          triggerVersion: primary.triggerVersion,
          triggerPolicy: primary.triggerPolicy,
          channel: fallback.channel,
          templateSlug: template,
          status: 'queued',
          attempts: 0,
          maxAttempts: primary.maxAttempts ?? 1,
          retryPolicy: primary.retryPolicy,
          recipientKey: primary.recipientKey,
          recipientId: primary.recipientId,
          recipientAlias: primary.recipientAlias,
          recipientDestinations: primary.recipientDestinations,
          destination,
          destinationMasked: maskDestination(destination),
          classification: primary.classification,
          category: primary.category,
          ...tenantData(
            payload,
            options,
            options.collections.deliveries,
            tenantOf(options, primary as unknown as Record<string, unknown>),
          ),
          idempotencyKey,
          dedupeKey: primary.dedupeKey,
          context: primary.context,
          fallbackOf: toRelationId(payload, options.collections.deliveries, primary.id),
          skipReason: null,
          lastError: null,
        } as never,
      })) as { id: string | number }
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error
      // The key is taken: an earlier run created this fallback, or (send-once keys) the
      // recipient already has a delivery on this channel. Confirm it exists, else rethrow.
      const existing = await findDeliveryByKey(payload, options, idempotencyKey)
      if (!existing) throw error
      const released =
        tries === 0 &&
        sendOnceEvent !== undefined &&
        (await releaseDeliveryKey({
          payload,
          options,
          holder: existing,
          idempotencyKey,
          by: { trigger: primary.trigger, template },
        }))
      if (released) continue
      payload.logger?.info?.(
        `payload-notifications: fallback of delivery ${primary.id} to ${fallback.channel} not created: delivery ${existing.id} holds its key`,
      )
      return existing.id
    }
  }

  await payload.jobs.queue({
    overrideAccess: true,
    task: NOTIFICATION_SEND_TASK,
    queue: options.jobs.queue,
    input: {
      deliveryId: String(created.id),
      userId: primary.recipientId ?? '',
      channel: fallback.channel,
      template,
      event: primary.event,
      eventId: primary.eventId ?? undefined,
    },
  })
  payload.logger?.info?.(
    `payload-notifications: delivery ${primary.id} fell back to ${fallback.channel} (${reason}: ${detail})`,
  )
  return String(created.id)
}
