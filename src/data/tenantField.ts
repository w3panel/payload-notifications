import type { Field, Payload } from 'payload'
import type { NormalizedNotificationsPluginOptions } from '../types'
import { toRelationId } from './ids'
import { isObject } from './paths'

/** The plugin's own text field on deliveries and events (without `hostTenantField`). */
export const PLUGIN_TENANT_FIELD = 'tenant'

type TenantFieldOptions = Pick<NormalizedNotificationsPluginOptions, 'hostTenantField'>

/** The field deliveries and events keep their tenant in: the host's, or the plugin's own. */
export const tenantFieldName = (options: TenantFieldOptions): string =>
  options.hostTenantField ?? PLUGIN_TENANT_FIELD

/** `fields` without the plugin's own tenant field when the host owns it. */
export const withoutPluginTenantField = (fields: Field[], hostOwned: boolean): Field[] =>
  hostOwned
    ? fields.filter((field) => !('name' in field && field.name === PLUGIN_TENANT_FIELD))
    : fields

type NamedField = { name?: string; type?: string; relationTo?: string | string[] }

/** A top-level (or tab / row) field of a collection as Payload built it. */
const builtField = (payload: Payload, collection: string, name: string): NamedField | undefined => {
  const config = (
    payload.collections as
      | Record<string, { config?: { fields?: unknown[]; flattenedFields?: unknown[] } }>
      | undefined
  )?.[collection]?.config
  return ((config?.flattenedFields ?? config?.fields) as NamedField[] | undefined)?.find(
    (field) => field.name === name,
  )
}

/**
 * The tenant part of a new delivery or event. Nothing without a tenant, so the host's hooks (or
 * an empty field) decide. A relationship field of the host gets the ID in its collection's type.
 */
export const tenantData = (
  payload: Payload,
  options: TenantFieldOptions,
  collection: string,
  tenant: string | number | null | undefined,
): Record<string, unknown> => {
  if (tenant === null || tenant === undefined || tenant === '') return {}
  const name = tenantFieldName(options)
  const field = options.hostTenantField ? builtField(payload, collection, name) : undefined
  const value =
    field?.type === 'relationship' && typeof field.relationTo === 'string'
      ? toRelationId(payload, field.relationTo, tenant)
      : tenant
  return { [name]: value }
}

/** The tenant stored on a delivery: text, a relationship ID or a populated relationship. */
export const tenantOf = (
  options: TenantFieldOptions,
  record: Record<string, unknown>,
): string | number | undefined => {
  const stored = record[tenantFieldName(options)]
  const value = isObject(stored) ? stored.id : stored
  return (typeof value === 'string' && value) || typeof value === 'number' ? value : undefined
}

/**
 * With `hostTenantField`, deliveries (and events) must have that field once every plugin has
 * run: without it tenants would be dropped silently and tenant filters would fail.
 */
export const assertHostTenantField = (
  payload: Payload,
  options: NormalizedNotificationsPluginOptions,
): void => {
  const name = options.hostTenantField
  if (!name) return
  const slugs = [
    options.collections.deliveries,
    ...(options.eventsInbox ? [options.collections.events] : []),
  ]
  const missing = slugs.filter((slug) => !builtField(payload, slug, name))
  if (missing.length) {
    throw new Error(
      `payload-notifications: hostTenantField: "${name}" is not a field of ${missing.join(', ')}. ` +
        'Your app must add it (in a plugin registered after notificationsPlugin), or leave hostTenantField out.',
    )
  }
}
