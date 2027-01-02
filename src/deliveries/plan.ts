import type { Payload, PayloadRequest } from 'payload'
import { isDuplicateKeyError } from '../data/errors'
import type {
  AdminTriggerRecord,
  EffectiveTrigger,
  NormalizedNotificationsPluginOptions,
  NotificationChannel,
  NotificationEvent,
  ResolvedRecipient,
} from '../types'
import { createSensitiveFieldMatcher } from '../data/sensitive'
import { tenantData } from '../data/tenantField'
import { generateEventId } from '../events/registry'
import { NOTIFICATION_SEND_TASK } from '../jobs/constants'
import { writeNotificationLog } from '../jobs/writeLog'
import { maskDestination } from '../recipients/resolve'
import {
  buildSendOnceKey,
  type DeliveryKeyHolder,
  findDeliveryByKey,
  releaseDeliveryKey,
} from './keys'
import { STANDBY_REASON_PREFIX, standbyKey } from './standby'
import { evaluateTriggerPlan } from './evaluate'
import { resolveTemplate } from '../templates/resolve'
import { emitLifecycle } from '../observability'
import { deliveryCategory } from '../policy/deliveryPolicy'
import { resolveRetryPolicy } from './retry'
import { createFallbackDelivery, type FallbackSource } from './fallback'
import { matchTriggers, snapshotTrigger, type TriggerSnapshot } from '../triggers/match'
import { resolveEffectiveTriggers } from '../triggers/registry'
import { FINAL_DELIVERY_STATUSES, sendDelivery } from './send'

export type PlannedDelivery = {
  deliveryId?: string
  trigger: string
  channel: string
  recipientKey: string
  status: 'queued' | 'skipped' | 'existing' | 'duplicate'
  reason?: string
}

/** A delivery ready to send now; sent inline or queued once planning finishes. */
type PendingSend = {
  deliveryId: string
  input: {
    deliveryId: string
    userId: string
    channel: NotificationChannel
    template: string
    event: string
    eventId?: string
    classification: NotificationEvent['classification']
    idempotencyKey?: string
  }
  waitUntil?: Date
}

export type DeliveryPlanResult = {
  eventId: string
  matched: TriggerSnapshot[]
  deliveries: PlannedDelivery[]
}

/**
 * Delivery idempotency key: one per logical business event (the caller's
 * `idempotencyKey`, else `eventId`), trigger, recipient, channel and template.
 * The default (`deliveries.key: 'trigger'`).
 */
export const buildDeliveryKey = ({
  event,
  trigger,
  recipient,
  channel,
  template,
}: {
  event: NotificationEvent
  trigger: string
  recipient: ResolvedRecipient
  channel: string
  template: string
}): string =>
  [event.idempotencyKey || event.eventId, trigger, recipient.key, channel, template].join('::')

/** Delivery fields for a resolved retry policy. */
const retryFields = (policy: ReturnType<typeof resolveRetryPolicy>) => ({
  maxAttempts: policy.maxAttempts,
  retryPolicy: { backoff: policy.backoff, jitter: policy.jitter },
})

/** Statuses that make a delivery count for dedupe (failed / skipped / cancelled ones do not). */
const DEDUPE_STATUSES = ['planned', 'queued', 'sending', 'sent', 'delivered', 'unknown']

/** An earlier delivery with the same dedupe key, recipient and channel (within the window). */
export const findDedupeMatch = async (
  payload: Payload,
  options: NormalizedNotificationsPluginOptions,
  {
    dedupeKey,
    recipientKey,
    channel,
    windowSeconds,
    now = new Date(),
  }: {
    dedupeKey: string
    recipientKey: string
    channel: string
    windowSeconds?: number
    now?: Date
  },
): Promise<string | undefined> => {
  const result = await payload.find({
    collection: options.collections.deliveries as never,
    where: {
      and: [
        { dedupeKey: { equals: dedupeKey } },
        { recipientKey: { equals: recipientKey } },
        { channel: { equals: channel } },
        { status: { in: DEDUPE_STATUSES } },
        ...(windowSeconds
          ? [
              {
                createdAt: {
                  greater_than: new Date(now.getTime() - windowSeconds * 1000).toISOString(),
                },
              },
            ]
          : []),
      ],
    },
    limit: 1,
    depth: 0,
    overrideAccess: true,
    pagination: false,
  })
  const doc = result.docs?.[0] as { id: string | number } | undefined
  return doc ? String(doc.id) : undefined
}

/**
 * Plans deliveries for one event: matches code and admin triggers, resolves
 * each trigger's data context and recipients once, creates one
 * `notification-deliveries` record per recipient × delivery (upsert on the
 * idempotency key) and queues a send job per new record.
 */
export const planDeliveries = async ({
  payload,
  event: inputEvent,
  options,
  adminTriggers = [],
  req,
}: {
  payload: Payload
  event: NotificationEvent
  options: NormalizedNotificationsPluginOptions
  adminTriggers?: AdminTriggerRecord[]
  /** Job request: passed to resolvers so their writes are depth-tracked. */
  req?: PayloadRequest
}): Promise<DeliveryPlanResult> => {
  const event: NotificationEvent = {
    ...inputEvent,
    eventId: inputEvent.eventId || generateEventId(),
    occurredAt: inputEvent.occurredAt || new Date().toISOString(),
  }
  const eventId = event.eventId as string

  const registry = resolveEffectiveTriggers(options.triggers, adminTriggers)
  for (const error of registry.errors) {
    payload.logger?.warn?.(`payload-notifications: ${error}`)
  }

  const byName = matchTriggers(registry.triggers, { type: 'event', name: event.name })
  const bySource = event.source
    ? matchTriggers(registry.triggers, {
        type: 'collection',
        collection: event.source.collection,
        operation: event.source.operation,
      })
    : []
  // Higher `priority` plans first (a stable sort keeps match order for ties).
  const matched = [...bySource, ...byName.filter((entry) => !bySource.includes(entry))].sort(
    (a, b) => (b.trigger.priority ?? 0) - (a.trigger.priority ?? 0),
  )
  const result: DeliveryPlanResult = {
    eventId,
    matched: matched.map(snapshotTrigger),
    deliveries: [],
  }
  const isSensitive = createSensitiveFieldMatcher(options.data.sensitiveFields)
  const pending: PendingSend[] = []

  for (const entry of matched) {
    await emitLifecycle(payload, options, {
      stage: 'matched',
      event: event.name,
      eventId,
      trigger: entry.trigger.slug,
      triggerSource: entry.origin,
      triggerVersion: entry.version,
    })
    await planTrigger({ payload, event, entry, options, isSensitive, result, req, pending })
  }

  await flushPendingSends({ payload, options, pending, adminTriggers })
  return result
}

const queueSend = (
  payload: Payload,
  options: NormalizedNotificationsPluginOptions,
  send: PendingSend,
) =>
  payload.jobs.queue({
    overrideAccess: true,
    task: NOTIFICATION_SEND_TASK,
    queue: options.jobs.queue,
    input: send.input,
    ...(send.waitUntil ? { waitUntil: send.waitUntil } : {}),
  })

/**
 * Sends small plans inline (see `jobs.inlineSendLimit`), otherwise queues one
 * send job per delivery. Scheduled deliveries are always queued.
 */
const flushPendingSends = async ({
  payload,
  options,
  pending,
  adminTriggers,
}: {
  payload: Payload
  options: NormalizedNotificationsPluginOptions
  pending: PendingSend[]
  adminTriggers: AdminTriggerRecord[]
}) => {
  const immediate = pending.filter((send) => !send.waitUntil)
  const inline = immediate.length > 0 && immediate.length <= options.jobs.inlineSendLimit
  for (const send of pending) {
    if (!inline || send.waitUntil) {
      await queueSend(payload, options, send)
      continue
    }
    try {
      await sendDelivery({ payload, input: send.input, options, adminTriggers })
    } catch (error) {
      // An unexpected error (not a provider failure, which sendDelivery records itself):
      // hand the delivery to a send job. That job never re-sends a delivery left in
      // `sending`, so this cannot double-send.
      payload.logger?.warn?.(
        `payload-notifications: inline send of delivery ${send.deliveryId} failed, queued instead: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      await queueSend(payload, options, send)
    }
  }
}

const planTrigger = async ({
  payload,
  event,
  entry,
  options,
  isSensitive,
  result,
  req,
  pending,
}: {
  payload: Payload
  event: NotificationEvent
  entry: EffectiveTrigger
  options: NormalizedNotificationsPluginOptions
  isSensitive: ReturnType<typeof createSensitiveFieldMatcher>
  result: DeliveryPlanResult
  req?: PayloadRequest
  pending: PendingSend[]
}) => {
  const { trigger } = entry
  const snapshot = snapshotTrigger(entry)
  const first = trigger.deliveries[0]
  const logTriggerSkip = async (status: 'skipped' | 'failed', error: string) => {
    await writeNotificationLog({
      payload,
      options,
      input: {
        userId: event.userId ?? '',
        event: event.name,
        channel: first.channel,
        template: first.template,
      },
      status,
      error,
      failureClassification: 'terminal',
      meta: { eventId: event.eventId, trigger: snapshot },
    })
    await emitLifecycle(payload, options, {
      stage: 'skipped',
      event: event.name,
      eventId: event.eventId,
      trigger: trigger.slug,
      triggerSource: snapshot.origin,
      triggerVersion: snapshot.version,
      reason: error,
    })
  }

  const plan = await evaluateTriggerPlan({ payload, event, trigger, options, isSensitive, req })
  for (const warning of plan.ok || plan.outcome !== 'not-matched' ? plan.warnings : []) {
    payload.logger?.warn?.(`payload-notifications: ${warning}`)
  }
  if (!plan.ok) {
    if (plan.outcome !== 'not-matched') {
      await logTriggerSkip(plan.outcome, plan.reason)
    } else if (options.observability.planningStages) {
      await emitLifecycle(payload, options, {
        stage: 'conditions-not-met',
        event: event.name,
        eventId: event.eventId,
        trigger: trigger.slug,
        triggerSource: snapshot.origin,
        triggerVersion: snapshot.version,
        reason: plan.reason,
      })
    }
    return
  }

  const { classification } = plan
  const now = new Date()

  // Pin each template (and locale) at planning time so queued and scheduled
  // deliveries render the version that was live when the event happened.
  const pins = new Map<string, Promise<{ version?: number; locale?: string } | undefined>>()
  const pinTemplate = (template: string, channel: NotificationChannel, locale?: string) => {
    const key = `${template}|${channel}|${locale ?? ''}`
    let pin = pins.get(key)
    if (!pin) {
      pin = resolveTemplate({
        event: event.name,
        channel,
        templateKey: template,
        options,
        payload,
        locale,
      })
        .then((resolved) => ({
          version: resolved.templateVersion,
          locale: resolved.templateLocale,
        }))
        .catch(() => undefined)
      pins.set(key, pin)
    }
    return pin
  }

  for (const { delivery, recipient, recipientScope, destination, sendAt } of plan.items) {
    const idempotencyKey =
      options.deliveries.key === 'recipient'
        ? await buildSendOnceKey({
            eventKey: (event.idempotencyKey || event.eventId) as string,
            channel: delivery.channel,
            destination,
            recipientId: recipient.recipientId,
            recipientKey: recipient.key,
          })
        : buildDeliveryKey({
            event,
            trigger: trigger.slug,
            recipient,
            channel: delivery.channel,
            template: delivery.template,
          })
    const planned: PlannedDelivery = {
      trigger: trigger.slug,
      channel: delivery.channel,
      recipientKey: recipient.key,
      status: 'queued',
    }

    const holdsKey = async (existing: { id: string }, note?: string) => {
      result.deliveries.push({ ...planned, deliveryId: existing.id, status: 'existing' })
      if (!options.observability.planningStages) return
      await emitLifecycle(payload, options, {
        stage: 'duplicate',
        event: event.name,
        eventId: event.eventId,
        trigger: trigger.slug,
        triggerSource: snapshot.origin,
        triggerVersion: snapshot.version,
        deliveryId: existing.id,
        channel: delivery.channel,
        recipient: recipient.key,
        reason: `Delivery ${existing.id} already holds this delivery key${note ? `; ${note}` : ''}`,
        idempotencyKey,
      })
    }

    // Send-once: another route's delivery may hold the key. If it ended without sending,
    // take the key over; if it hasn't finished yet, wait behind it as a standby.
    let standbyFor: DeliveryKeyHolder | undefined
    const existing = await findDeliveryByKey(payload, options, idempotencyKey)
    if (existing) {
      const sendOnce = options.deliveries.key === 'recipient'
      const route = { trigger: trigger.slug, template: delivery.template }
      const otherRoute =
        existing.trigger !== route.trigger || existing.templateSlug !== route.template
      if (
        sendOnce &&
        (await releaseDeliveryKey({
          payload,
          options,
          holder: existing,
          idempotencyKey,
          by: route,
        }))
      ) {
        // The key is free: plan this delivery normally.
      } else if (
        sendOnce &&
        otherRoute &&
        destination &&
        !FINAL_DELIVERY_STATUSES.has(existing.status ?? '')
      ) {
        const waiting = await findDeliveryByKey(
          payload,
          options,
          standbyKey(idempotencyKey, route.trigger, route.template),
        )
        if (waiting) {
          await holdsKey(existing, `standby ${waiting.id} waits behind it`)
          continue
        }
        standbyFor = existing
      } else {
        await holdsKey(existing)
        continue
      }
    }
    const recordKey = standbyFor
      ? standbyKey(idempotencyKey, trigger.slug, delivery.template)
      : idempotencyKey

    const duplicateOf = plan.dedupeKey
      ? await findDedupeMatch(payload, options, {
          dedupeKey: plan.dedupeKey,
          recipientKey: recipient.key,
          channel: delivery.channel,
          windowSeconds: trigger.dedupe?.windowSeconds,
          now,
        })
      : undefined

    const skipReason = duplicateOf
      ? `Duplicate of delivery ${duplicateOf} (dedupe key)`
      : destination
        ? undefined
        : `No ${delivery.channel} destination for recipient`
    if (standbyFor && skipReason) {
      // Nothing to wait for: this delivery would be skipped anyway.
      await holdsKey(standbyFor)
      continue
    }
    const pinned = await pinTemplate(delivery.template, delivery.channel, recipient.locale)
    const record = {
      event: event.name,
      eventId: event.eventId,
      trigger: trigger.slug,
      triggerOrigin: snapshot.origin,
      triggerVersion: snapshot.version,
      triggerPolicy: snapshot.policy,
      channel: delivery.channel,
      templateSlug: delivery.template,
      templateVersion: pinned?.version,
      templateLocale: pinned?.locale,
      status: skipReason || standbyFor ? 'skipped' : 'queued',
      attempts: 0,
      recipientKey: recipient.key,
      recipientId: recipient.recipientId,
      recipientAlias: recipient.aliases.join(','),
      destination,
      destinationMasked: maskDestination(destination),
      classification,
      idempotencyKey: recordKey,
      dedupeKey: plan.dedupeKey,
      category: deliveryCategory(trigger.category, classification),
      ...tenantData(payload, options, options.collections.deliveries, event.tenant),
      fallback: delivery.fallback,
      recipientDestinations: recipient.destinations,
      ...retryFields(resolveRetryPolicy(options, trigger.reliability, delivery.channel)),
      skipReason: standbyFor
        ? `${STANDBY_REASON_PREFIX} delivery ${standbyFor.id} holds the send-once key; sent only if it ends without sending`
        : skipReason,
      scheduledFor: sendAt?.toISOString(),
      recheckConditions: trigger.schedule?.recheckConditions === true,
      context: {
        ...plan.context,
        recipient: recipientScope,
      },
      templateOverrides: delivery.templateOverrides,
    }

    let created: { id: string | number }
    try {
      created = (await payload.create({
        collection: options.collections.deliveries as never,
        data: record as never,
        overrideAccess: true,
      })) as { id: string | number }
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error
      const raced = await findDeliveryByKey(payload, options, recordKey)
      if (!raced) throw error
      await holdsKey(standbyFor ?? raced)
      continue
    }
    const deliveryId = String(created.id)

    if (standbyFor) {
      await holdsKey(standbyFor, `standby ${deliveryId} waits behind it`)
      continue
    }

    if (skipReason) {
      await writeNotificationLog({
        payload,
        options,
        input: {
          userId: recipient.recipientId ?? '',
          event: event.name,
          channel: delivery.channel,
          template: delivery.template,
          idempotencyKey,
          deliveryId,
        },
        status: 'skipped',
        error: skipReason,
        fingerprint: idempotencyKey,
        failureClassification: 'terminal',
      })
      result.deliveries.push({
        ...planned,
        deliveryId,
        status: duplicateOf ? 'duplicate' : 'skipped',
        reason: skipReason,
      })
      await emitLifecycle(payload, options, {
        stage: 'skipped',
        event: event.name,
        eventId: event.eventId,
        trigger: trigger.slug,
        triggerSource: snapshot.origin,
        triggerVersion: snapshot.version,
        deliveryId,
        channel: delivery.channel,
        recipient: recipient.key,
        reason: skipReason,
        idempotencyKey,
      })
      if (!duplicateOf) {
        await createFallbackDelivery({
          payload,
          options,
          primary: { ...(record as unknown as FallbackSource), id: deliveryId },
          reason: 'no-destination',
          detail: skipReason ?? 'no destination',
        })
      }
      continue
    }

    pending.push({
      deliveryId,
      input: {
        deliveryId,
        userId: recipient.recipientId ?? '',
        channel: delivery.channel,
        template: delivery.template,
        event: event.name,
        eventId: event.eventId,
        classification,
        idempotencyKey: event.idempotencyKey,
      },
      ...(sendAt && sendAt > now ? { waitUntil: sendAt } : {}),
    })
    result.deliveries.push({ ...planned, deliveryId })
    await emitLifecycle(payload, options, {
      stage: 'planned',
      event: event.name,
      eventId: event.eventId,
      trigger: trigger.slug,
      triggerSource: snapshot.origin,
      triggerVersion: snapshot.version,
      deliveryId,
      channel: delivery.channel,
      recipient: recipient.key,
      idempotencyKey,
    })
  }
}
