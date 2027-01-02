import type { Access, CollectionConfig, Endpoint, Field, FieldAccess } from 'payload'
import { versionedCollectionDefaults } from '../compat'
import { withoutPluginTenantField } from '../data/tenantField'

export type NotificationDeliveriesCollectionOverrides = {
  access?: Partial<CollectionConfig['access']>
  admin?: Partial<CollectionConfig['admin']>
  fields?: Field[]
}

type BuildNotificationDeliveriesCollectionArgs = {
  slug?: string
  overrides?: NotificationDeliveriesCollectionOverrides
  /** Inspect / retry / cancel endpoints. */
  endpoints?: Endpoint[]
  /** The app adds the tenant field itself (`hostTenantField`): none here. */
  hostOwnsTenant?: boolean
}

/** Admin panel with attempts, context and retry / cancel actions. */
const inspectorField: Field = {
  name: 'inspector',
  type: 'ui',
  admin: {
    components: { Field: '@wtree/payload-notifications/admin#DeliveryInspectorField' },
    custom: { apiRoute: '/api' },
  },
}

export const DELIVERY_STATUSES = [
  'planned',
  'queued',
  'sending',
  'sent',
  'delivered',
  'failed',
  'skipped',
  'cancelled',
  'unknown',
] as const

const defaultReadAccess: Access = ({ req }) => Boolean(req.user)
const denyAccess: Access = () => false
/** Server-only fields: readable with `overrideAccess`, never through the API or admin. */
const serverOnly: { read: FieldAccess; update: FieldAccess; create: FieldAccess } = {
  read: () => false,
  update: () => false,
  create: () => false,
}

const SELF = '__self__'

const baseFields: Field[] = [
  { name: 'event', type: 'text', required: true, index: true },
  { name: 'eventId', type: 'text', index: true },
  { name: 'trigger', type: 'text', required: true, index: true },
  { name: 'triggerOrigin', type: 'select', options: ['code', 'admin'] },
  { name: 'triggerVersion', type: 'number' },
  { name: 'triggerPolicy', type: 'text' },
  {
    name: 'channel',
    type: 'select',
    required: true,
    index: true,
    options: ['email', 'whatsapp', 'sms', 'inapp', 'push'],
  },
  { name: 'templateSlug', type: 'text', index: true },
  { name: 'templateVersion', type: 'number' },
  { name: 'templateLocale', type: 'text' },
  {
    name: 'status',
    type: 'select',
    required: true,
    defaultValue: 'queued',
    index: true,
    options: [...DELIVERY_STATUSES],
  },
  { name: 'attempts', type: 'number', defaultValue: 0 },
  { name: 'maxAttempts', type: 'number', defaultValue: 1 },
  { name: 'retryPolicy', type: 'json', access: serverOnly, admin: { hidden: true } },
  { name: 'nextAttemptAt', type: 'date' },
  { name: 'recipientKey', type: 'text', index: true },
  { name: 'recipientId', type: 'text', index: true },
  { name: 'recipientAlias', type: 'text' },
  { name: 'destinationMasked', type: 'text' },
  {
    name: 'destination',
    type: 'text',
    access: serverOnly,
    admin: { hidden: true },
  },
  { name: 'classification', type: 'select', options: ['transactional', 'marketing'] },
  { name: 'category', type: 'text', index: true },
  { name: 'tenant', type: 'text', index: true },
  {
    name: 'idempotencyKey',
    type: 'text',
    required: true,
    unique: true,
    index: true,
  },
  { name: 'dedupeKey', type: 'text', index: true },
  { name: 'providerMessageId', type: 'text', index: true },
  { name: 'scheduledFor', type: 'date', index: true },
  { name: 'recheckConditions', type: 'checkbox', defaultValue: false },
  { name: 'sentAt', type: 'date' },
  { name: 'deliveredAt', type: 'date' },
  { name: 'readAt', type: 'date' },
  { name: 'lastError', type: 'textarea' },
  { name: 'skipReason', type: 'text' },
  { name: 'test', type: 'checkbox', defaultValue: false, index: true },
  { name: 'fallback', type: 'json' },
  { name: 'fallbackOf', type: 'relationship', relationTo: SELF, index: true },
  {
    name: 'recipientDestinations',
    type: 'json',
    access: serverOnly,
    admin: { hidden: true },
  },
  {
    name: 'context',
    type: 'json',
    access: serverOnly,
    admin: { hidden: true },
  },
  {
    name: 'templateOverrides',
    type: 'json',
    access: serverOnly,
    admin: { hidden: true },
  },
]

/**
 * One logical message: one recipient, one channel, one trigger version. Send
 * jobs process deliveries by ID; attempts are recorded in notification-logs.
 */
export const NotificationDeliveriesCollection = ({
  slug = 'notification-deliveries',
  overrides,
  endpoints,
  hostOwnsTenant = false,
}: BuildNotificationDeliveriesCollectionArgs = {}): CollectionConfig => ({
  slug,
  versions: false,
  ...versionedCollectionDefaults(),
  labels: {
    singular: 'Notification Delivery',
    plural: 'Notification Deliveries',
  },
  access: {
    read: overrides?.access?.read || defaultReadAccess,
    create: overrides?.access?.create || denyAccess,
    update: overrides?.access?.update || denyAccess,
    delete: overrides?.access?.delete || denyAccess,
    admin: overrides?.access?.admin,
  },
  admin: {
    useAsTitle: 'event',
    defaultColumns: [
      'event',
      'trigger',
      'channel',
      'status',
      'destinationMasked',
      'triggerOrigin',
      'createdAt',
    ],
    listSearchableFields: ['event', 'trigger', 'recipientKey', 'destinationMasked', 'eventId'],
    description:
      'One row per message. Filter by status, channel, trigger, origin, recipient or date; open a delivery to see its attempts and retry or cancel it.',
    ...overrides?.admin,
  },
  ...(endpoints?.length ? { endpoints } : {}),
  // Compound indexes for the hot queries: dedupe lookups at planning time, and
  // the reconcile / failed-list scans by status and age.
  indexes: [
    { fields: ['dedupeKey', 'recipientKey', 'channel'] },
    { fields: ['status', 'updatedAt'] },
  ],
  fields:
    overrides?.fields ||
    ([
      inspectorField,
      ...withoutPluginTenantField(baseFields, hostOwnsTenant).map((field) =>
        'relationTo' in field && field.relationTo === SELF ? { ...field, relationTo: slug } : field,
      ),
    ] as Field[]),
  timestamps: true,
})
