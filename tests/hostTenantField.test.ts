import { describe, expect, it } from 'bun:test'
import { mock } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tenantWhere } from '../src/admin-ops/access'
import { NotificationDeliveriesCollection } from '../src/collections/NotificationDeliveries'
import { NotificationEventsCollection } from '../src/collections/NotificationEvents'
import { normalizePluginOptions } from '../src/config/normalizePluginOptions'
import { assertHostTenantField, tenantData, tenantOf } from '../src/data/tenantField'
import { publishTemplate } from '../src/templates/lifecycle'

const names = (fields: unknown[]) => (fields as Array<{ name?: string }>).map((f) => f.name)

/** A payload whose deliveries carry `field`, over a database with numeric IDs. */
const payloadWith = (field?: Record<string, unknown>, idType = 'number') =>
  ({
    db: { defaultIDType: idType },
    collections: {
      'notification-deliveries': { config: { flattenedFields: field ? [field] : [] } },
      stores: {},
    },
  }) as never

const storeField = { name: 'store', type: 'relationship', relationTo: 'stores' }

describe('hostTenantField', () => {
  it('leaves the plugin default as it was: an indexed text field', () => {
    for (const collection of [NotificationDeliveriesCollection(), NotificationEventsCollection()]) {
      expect(collection.fields).toContainEqual({ name: 'tenant', type: 'text', index: true })
    }
    const options = normalizePluginOptions({})
    expect(options.hostTenantField).toBeUndefined()
    expect(tenantData(payloadWith(), options, 'notification-deliveries', '7')).toEqual({
      tenant: '7',
    })
    expect(tenantData(payloadWith(), options, 'notification-deliveries', undefined)).toEqual({})
    expect(() => assertHostTenantField(payloadWith(), options)).not.toThrow()
  })

  it('drops only the tenant field when the host owns it', () => {
    for (const build of [NotificationDeliveriesCollection, NotificationEventsCollection]) {
      expect(names(build({ hostOwnsTenant: true }).fields)).toEqual(
        names(build().fields).filter((name) => name !== 'tenant'),
      )
    }
  })

  it("writes the ID in the type of the host's field", () => {
    const options = { hostTenantField: 'store' }
    const write = (payload: never, tenant: string) =>
      tenantData(payload, options, 'notification-deliveries', tenant)
    expect(write(payloadWith(storeField), '7')).toEqual({ store: 7 })
    expect(write(payloadWith(storeField, 'text'), '7')).toEqual({ store: '7' })
    expect(write(payloadWith({ name: 'store', type: 'text' }), '7')).toEqual({ store: '7' })
  })

  it('reads the tenant of a delivery as an ID, populated or not', () => {
    const options = { hostTenantField: 'store' }
    expect(tenantOf(options, { store: 7 })).toBe(7)
    expect(tenantOf(options, { store: { id: 7 } })).toBe(7)
    expect(tenantOf(options, { store: null, tenant: 'x' })).toBeUndefined()
    expect(tenantOf({}, { tenant: 'x' })).toBe('x')
  })

  it("filters by the host's field", () => {
    const req = { user: { id: 1, store: { id: 7 } } } as never
    const options = { tenancy: { field: 'store', userField: 'store' } }
    expect(tenantWhere(req, options)).toEqual({ tenant: { equals: '7' } })
    expect(tenantWhere(req, { ...options, hostTenantField: 'store' })).toEqual({
      store: { equals: '7' },
    })
  })

  it('refuses a name that is not a field and a host that adds none', () => {
    expect(() => normalizePluginOptions({ hostTenantField: 'a.b' })).toThrow(/hostTenantField/)
    expect(() => normalizePluginOptions({ hostTenantField: '' })).toThrow(/hostTenantField/)
    const options = normalizePluginOptions({ hostTenantField: 'store' })
    expect(() => assertHostTenantField(payloadWith(), options)).toThrow(
      /"store" is not a field of notification-deliveries/,
    )
    expect(() => assertHostTenantField(payloadWith(storeField), options)).not.toThrow()
  })
})

describe('request context of a publish', () => {
  it('is a new object every time, so nothing a hook stores there is kept', async () => {
    const contexts: Array<Record<string, unknown>> = []
    const doc = { id: 1, slug: 's', status: 'draft', version: 0 }
    const payload = {
      findByID: mock(async () => doc),
      find: mock(async () => ({ docs: [] })),
      create: mock(async () => ({ id: 1 })),
      update: mock(async ({ context }: { context: Record<string, unknown> }) => {
        contexts.push({ ...context })
        context.tenantId = 'first'
        return doc
      }),
    } as never
    const options = normalizePluginOptions({})
    await publishTemplate({ payload, options, id: 1 })
    await publishTemplate({ payload, options, id: 1 })
    expect(contexts).toEqual([
      { payloadNotificationsPublishingTemplate: true },
      { payloadNotificationsPublishingTemplate: true },
    ])
  })

  it('is never a shared constant anywhere in the source', () => {
    const src = join(import.meta.dir, '../src')
    const shared = (readdirSync(src, { recursive: true }) as string[])
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) => /\bcontext: [A-Z][A-Z_]+\b/.test(readFileSync(join(src, file), 'utf8')))
    expect(shared).toEqual([])
  })
})
