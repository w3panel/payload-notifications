import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { CollectionConfig, Config, PayloadRequest } from 'payload'
import { normalizePluginOptions } from '../../src/config/normalizePluginOptions'
import { planDeliveries } from '../../src/deliveries/plan'
import { createFallbackDelivery } from '../../src/deliveries/fallback'
import { publishTemplate, rollbackTemplate } from '../../src/templates/lifecycle'
import { seedTemplatesFromRegistry } from '../../src/templates/seed'
import type { NotificationsPluginOptions } from '../../src/types'
import { createUser, startPayload, type TestPayload } from './harness'

const TIMEOUT = 60_000

/**
 * A host with several tenants: the current tenant comes from async context, is copied to
 * `req.context.tenantId`, and a request context that carries another tenant is refused.
 */
const current = new AsyncLocalStorage<number>()

const stampTenant = ({ req }: { req: PayloadRequest }) => {
  const tenant = current.getStore()
  if (tenant === undefined) return
  const onRequest = req.context.tenantId
  if (onRequest === undefined) req.context.tenantId = tenant
  else if (onRequest !== tenant) {
    throw new Error(`context of tenant ${String(onRequest)} used in tenant ${tenant}`)
  }
}

/** What a tenancy plugin registered after this one does: its own relationship field and hooks. */
const hostTenancy = (config: Config): Config => ({
  ...config,
  collections: (config.collections ?? []).map((collection): CollectionConfig => {
    const scoped = collection.slug.startsWith('notification-')
    return {
      ...collection,
      fields: scoped
        ? [
            ...collection.fields,
            { name: 'store', type: 'relationship', relationTo: 'stores', index: true },
          ]
        : collection.fields,
      hooks: {
        ...collection.hooks,
        beforeOperation: [...(collection.hooks?.beforeOperation ?? []), stampTenant as never],
        ...(scoped
          ? {
              beforeChange: [
                ...(collection.hooks?.beforeChange ?? []),
                ({ data, operation }) =>
                  operation === 'create' && current.getStore() !== undefined
                    ? { ...data, store: data.store ?? current.getStore() }
                    : data,
              ],
            }
          : {}),
      },
    }
  }),
})

const pluginOptions: NotificationsPluginOptions = {
  channels: ['email', 'inapp'],
  hostTenantField: 'store',
  tenancy: { field: 'store' },
  eventsInbox: true,
  templates: {
    registry: { 'order.paid': { email: { subject: 'Paid', body: 'Thanks' } } },
  },
  triggers: [
    {
      slug: 'paid-mailbox',
      event: 'order.paid',
      recipients: [{ type: 'static', email: 'owner@shop.test', alias: 'mailbox' }],
      deliveries: [{ channel: 'email', template: 'order.paid', recipient: 'mailbox' }],
    },
  ],
}

describe('several tenants (real database)', () => {
  let t: TestPayload
  let a: number
  let b: number
  const options = normalizePluginOptions(pluginOptions)

  beforeAll(async () => {
    t = await startPayload({
      plugin: pluginOptions,
      collections: [{ slug: 'stores', fields: [{ name: 'name', type: 'text' }] }],
      userFields: [{ name: 'store', type: 'relationship', relationTo: 'stores' as never }],
      plugins: [hostTenancy],
    })
    const store = (name: string) =>
      t.payload.create({
        collection: 'stores' as never,
        data: { name } as never,
        overrideAccess: true,
      }) as unknown as Promise<{ id: number }>
    a = (await store('A')).id
    b = (await store('B')).id
  }, TIMEOUT)

  afterAll(async () => {
    await t?.destroy()
  })

  const template = (slug: string) =>
    t.payload.create({
      collection: 'notification-templates' as never,
      data: {
        name: slug,
        slug,
        status: 'draft',
        channels: ['email'],
        email: { subject: 'S', body: 'B' },
      } as never,
      overrideAccess: true,
    }) as unknown as Promise<{ id: number }>

  const plan = (tenant: number, eventId: string, eventTenant = String(tenant)) =>
    current.run(tenant, () =>
      planDeliveries({
        payload: t.payload,
        options,
        event: {
          name: 'order.paid',
          eventId,
          payload: {},
          classification: 'transactional',
          ...(eventTenant ? { tenant: eventTenant } : {}),
        },
      }),
    )

  it(
    'publishes and rolls back a template in one tenant after another',
    async () => {
      const ofA = await current.run(a, () => template('tenant-a'))
      const ofB = await current.run(b, () => template('tenant-b'))
      const publish = (tenant: number, id: number) =>
        current.run(tenant, () => publishTemplate({ payload: t.payload, options, id }))

      expect(await publish(a, ofA.id)).toMatchObject({ ok: true, version: 1 })
      expect(await publish(b, ofB.id)).toMatchObject({ ok: true, version: 1 })
      expect(await publish(a, ofA.id)).toMatchObject({ ok: true, version: 2 })
      expect(
        await current.run(b, () =>
          rollbackTemplate({ payload: t.payload, options, id: ofB.id, version: 1 }),
        ),
      ).toMatchObject({ ok: true, version: 2 })
    },
    TIMEOUT,
  )

  it(
    'seeds templates in one tenant after another',
    async () => {
      await current.run(a, () => seedTemplatesFromRegistry({ payload: t.payload, options }))
      const ofB = await current.run(b, () => template('tenant-b-after-seed'))
      expect(
        await current.run(b, () => publishTemplate({ payload: t.payload, options, id: ofB.id })),
      ).toMatchObject({ ok: true })
    },
    TIMEOUT,
  )

  it('adds no tenant field of its own', () => {
    for (const slug of ['notification-deliveries', 'notification-events']) {
      const fields = t.payload.collections[slug as never] as {
        config: { fields: Array<{ name?: string }> }
      }
      const names = fields.config.fields.map((field) => field.name)
      expect(names).not.toContain('tenant')
      expect(names).toContain('store')
    }
  })

  it(
    "writes the event's tenant through the host's relationship field",
    async () => {
      await plan(a, 'evt-a')
      await plan(b, 'evt-b')
      // No tenant on the event: the host's own hook decides.
      await plan(b, 'evt-b-bare', '')
      const stores = Object.fromEntries(
        (await t.find('notification-deliveries')).map((row) => [row.eventId, row.store]),
      )
      expect(stores).toEqual({ 'evt-a': a, 'evt-b': b, 'evt-b-bare': b })
    },
    TIMEOUT,
  )

  it(
    'copies the tenant of a delivery to its fallback, also when it was loaded populated',
    async () => {
      const [primary] = await t.find('notification-deliveries', { eventId: { equals: 'evt-a' } })
      const id = await createFallbackDelivery({
        payload: t.payload,
        options,
        primary: {
          ...primary,
          store: { id: a, name: 'A' },
          idempotencyKey: 'evt-a-fallback',
          recipientDestinations: { inapp: '1' },
          recipientId: '1',
          fallback: { channel: 'inapp', template: 'order.paid', on: ['failed'] },
        } as never,
        reason: 'failed',
        detail: 'bounced',
      })
      expect(id).toBeDefined()
      const [fallback] = await t.find('notification-deliveries', { id: { equals: id } })
      expect(fallback?.store).toBe(a)
    },
    TIMEOUT,
  )

  it(
    "limits staff of a tenant to its deliveries through the host's field",
    async () => {
      const user = await createUser(t.payload, { email: 'staff-b@shop.test', store: b })
      const visible = await t.payload.find({
        collection: 'notification-deliveries' as never,
        overrideAccess: false,
        user: { ...user, collection: 'users' } as never,
        depth: 0,
        limit: 50,
      })
      expect(
        (visible.docs as unknown as Array<{ eventId: string }>).map((doc) => doc.eventId).sort(),
      ).toEqual(['evt-b', 'evt-b-bare'])
    },
    TIMEOUT,
  )
})

describe('hostTenantField without a host field', () => {
  it(
    'refuses to start and names the collection',
    async () => {
      const start = startPayload({
        plugin: { ...pluginOptions, tenancy: undefined, hostTenantField: 'shop' },
        collections: [{ slug: 'no-host-field-marker', fields: [{ name: 'note', type: 'text' }] }],
      })
      await expect(start).rejects.toThrow(/hostTenantField: "shop".*notification-deliveries/s)
    },
    TIMEOUT,
  )
})
