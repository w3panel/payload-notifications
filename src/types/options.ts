import type { PayloadRequest } from 'payload'
import type { NotificationChannel } from './channels'
import type {
  DataCollectionAllowlist,
  NotificationComputedDefinition,
  NotificationComputedRegistry,
  NotificationDataResolverDefinition,
  NotificationDataResolverRegistry,
  NotificationsDataOptions,
} from './data-sources'
import type {
  NotificationBeforeSendHook,
  NotificationDeliveryKeyMode,
  NotificationLifecycleHook,
  NotificationObservabilityHook,
} from './deliveries'
import type {
  CollectionEventConfig,
  NormalizedCollectionEventConfig,
  NotificationClassification,
  NotificationEventRegistry,
} from './events'
import type {
  NotificationPolicyContext,
  NotificationPolicyDecision,
  PreferenceFieldMapping,
} from './policy'
import type {
  EmailProviderConfig,
  NotificationProvider,
  SMSProviderConfig,
  WhatsAppProviderConfig,
} from './providers'
import type { NotificationTemplateRegistry } from './templates'
import type {
  NotificationRecipientQueryDefinition,
  NotificationRecipientResolverDefinition,
  NotificationRecipientsOptions,
} from './recipients'
import type {
  ConditionDefinition,
  ConditionHandler,
  NotificationRetryPolicy,
  NotificationRule,
  NotificationTrigger,
  NotificationTriggerInput,
} from './triggers'

export type NotificationsJobsOptions = {
  /** Named Payload jobs queue. Defaults to `notifications`. */
  queue?: string
  /**
   * When an event plans at most this many immediate deliveries, send them inside the
   * planning job instead of queuing one send job each. Halves job rows and runner
   * passes for typical 1-3 recipient events. Retries still use queued jobs. Default 0 (off).
   */
  inlineSendLimit?: number
}

/** Access check used for admin trigger management, publishing and test sends. */
export type NotificationAccessCheck = (args: { req: PayloadRequest }) => boolean | Promise<boolean>

export type NotificationsPluginOptions = {
  enabled?: boolean
  channels?: NotificationChannel[]
  userCollectionSlug?: string
  collections?: {
    notifications?: string
    logs?: string
    templates?: string
    deliveries?: string
    /** Admin-created triggers. */
    triggers?: string
    /** Published admin trigger snapshots. */
    triggerVersions?: string
    /** User preferences (with `preferences.mode: 'collection'`). */
    preferences?: string
    /** Suppressed destinations (bounces, STOP replies). */
    suppressions?: string
    /** Published template snapshots. */
    templateVersions?: string
    /** Reusable sections for visual email designs. */
    partials?: string
    /** Event inbox slug (only with `eventsInbox: true`). */
    events?: string
  }
  globals?: {
    /** Brand theme for visual email designs. Default `notification-theme`. */
    theme?: string
  }
  /** Payload admin integration. */
  admin?: {
    /** Show the notifications overview on the Payload dashboard. Default true. */
    dashboard?: boolean
    /** Admin nav group for the plugin's collections and theme. `false` leaves them ungrouped. Default `Notifications`. */
    group?: string | false
    /** Nav links to the dashboard's Overview and Providers & settings. Default true (with the dashboard). */
    navLinks?: boolean
  }
  jobs?: NotificationsJobsOptions
  templates?: {
    email?: string
    whatsapp?: string
    sms?: string
    registry?: NotificationTemplateRegistry
    /**
     * When true, seed missing `notification-templates` docs from the code registry on `onInit`.
     * Default false (idempotent skip-existing when enabled).
     */
    seedOnInit?: boolean
    /** Locale used when a recipient has none (e.g. `en`). Templates without a locale are the last fallback. */
    defaultLocale?: string
    /**
     * Cache active template lookups per Payload instance for this many ms (0 = off,
     * the default). Edits reach other server instances after at most this long.
     * Published snapshots are immutable and always cached.
     */
    cacheTtlMs?: number
    /** Code registry variants per locale, e.g. `{ hi: { 'order.paid': { sms: '…' } } }`. */
    /**
     * Email layout: wraps every HTML email. A template string with
     * `{{{ content }}}` (and optionally `{{ preheader }}`, `{{ subject }}`), or a function.
     */
    emailLayout?:
      | string
      | ((args: { html: string; subject?: string; preheader?: string }) => string)
    /**
     * Add the starter pack: event definitions (with sample payloads) and
     * email / SMS / WhatsApp / in-app templates. `true` for all, or a list of
     * packs. Your own `registry` and `events` take precedence.
     */
    starterPack?: boolean | Array<'ecommerce' | 'auth' | 'saas'>
    /** Shortens links in SMS / WhatsApp text before sending. */
    shortenLink?: (url: string) => string | Promise<string>
    /**
     * Upload collection for images in the visual designer and the theme logo
     * (e.g. `media`). Its documents' `url` is used, made absolute with `mediaBaseUrl`.
     */
    mediaCollection?: string
    /** Origin for relative media URLs, e.g. https://cdn.example.com. Defaults to `serverURL`. */
    mediaBaseUrl?: string
    localized?: Record<string, NotificationTemplateRegistry>
  }
  providers?: {
    email?: EmailProviderConfig
    whatsapp?: Partial<WhatsAppProviderConfig>
    sms?: Partial<SMSProviderConfig>
    /** Custom providers per channel; they replace the built-in provider for that channel. */
    custom?: Partial<Record<NotificationChannel, NotificationProvider>>
    /** Provider call timeout. A timed-out send has an unknown outcome and is not retried. Default 30000. */
    timeoutMs?: number
  }
  preferences?: {
    fields?: PreferenceFieldMapping
    /**
     * `userFields` (default): opt-outs come from fields on the user (`fields`).
     * `collection`: per user × channel × category records in `notification-preferences`.
     */
    mode?: 'userFields' | 'collection'
    /**
     * Categories that ignore opt-outs in collection mode (suppressions still
     * apply). `transactional` covers every non-marketing delivery. Default ['transactional'].
     */
    mandatoryCategories?: string[]
    /**
     * Also apply `mandatoryCategories` in `userFields` mode, so a channel opt-out on
     * the user does not block order, delivery or refund updates. Default false
     * (0.3.x behaviour: user-field opt-outs block every send).
     */
    mandatoryInUserFields?: boolean
    /** Collection mode: marketing needs an explicit opt-in record. Default false. */
    marketingRequiresOptIn?: boolean
    /** Signed one-click unsubscribe links (collection mode). */
    unsubscribe?: {
      /** HMAC secret for unsubscribe tokens. */
      secret: string
      /** Public origin of the API, e.g. https://shop.example.com. Defaults to `serverURL`. */
      baseUrl?: string
    }
  }
  policy?: {
    canSend?: (
      context: NotificationPolicyContext,
    ) => NotificationPolicyDecision | Promise<NotificationPolicyDecision>
  }
  /** How trigger deliveries are keyed and checked before sending. */
  deliveries?: {
    /**
     * What one delivery is unique on. `trigger` (default): event + trigger + recipient +
     * channel + template. `recipient`: event + recipient + channel, so a recipient gets at
     * most one message per event and channel however many triggers or templates match.
     * Email, WhatsApp and SMS recipients are identified by their normalised address or
     * number (hashed in the key), so one inbox reached as an account and as a static
     * address counts once. Both modes use the unique `idempotencyKey` column: a second
     * plan for the same key finds the existing delivery instead of creating one. With
     * `'recipient'`, another trigger's delivery for a held key waits as a standby and is
     * sent if the holder ends without sending; trigger `priority` decides who holds it.
     */
    key?: NotificationDeliveryKeyMode
    /**
     * Called before every send attempt of a trigger delivery (after the already-final
     * and interrupted-send checks, before consent, policy and rendering). Return
     * `{ allow: false, reason }` to cancel the delivery: it ends `cancelled` with that
     * reason, the attempt is logged and a `cancelled` lifecycle event is emitted. No
     * fallback is created. A thrown error counts as an attempt (`attempts` and
     * `maxAttempts` + 1, `lastError` set) but nothing is sent: the delivery stays `queued`
     * and the send job retries it. When the job's retries run out the delivery ends
     * `failed` with a `failed` lifecycle event and no fallback; with `key: 'recipient'` a
     * standby waiting behind it is sent instead.
     */
    beforeSend?: NotificationBeforeSendHook
  }
  observability?: {
    onDispatch?: NotificationObservabilityHook
    /**
     * Every lifecycle stage: matched, planned, skipped, sent, retrying, failed, unknown,
     * cancelled, delivered (plus conditions-not-met and duplicate with `planningStages`).
     * The second argument carries `payload` and the delivery's `idempotencyKey`.
     */
    onEvent?: NotificationLifecycleHook
    /**
     * Also emit the planning stages `conditions-not-met` (a matched trigger's conditions did
     * not hold) and `duplicate` (the delivery key is already held). Default: true with
     * `deliveries.key: 'recipient'`, else false, so existing handlers see no new stages.
     */
    planningStages?: boolean
    /** Structured `payload.logger` output per lifecycle stage (personal data masked). Default false. */
    log?: boolean
  }
  rules?: NotificationRule[]
  /** Registered application events (label, schema, default classification, sample payload). */
  events?: NotificationEventRegistry
  /** Reject emits for events not present in `events`. Default false. */
  eventsStrict?: boolean
  /**
   * Reject application events without an `idempotencyKey` for these classifications
   * (`true` = all). Use for transactional mail so a repeated business action can never
   * send twice. When set, `eventId` is derived from the key. Default false.
   */
  requireIdempotencyKey?: boolean | NotificationClassification[]
  /** Collections/fields data sources may read, and paths to redact. */
  data?: NotificationsDataOptions
  /** Developer-registered data resolvers that data sources can call by name. */
  dataResolvers?: NotificationDataResolverRegistry
  /** Developer-registered pure functions over the resolved context. */
  computed?: NotificationComputedRegistry
  /** Code-defined triggers (v2). Legacy `rules` are compiled into triggers too. */
  triggers?: NotificationTriggerInput[]
  /** Recipient resolution settings (destination fields, roles, caps). */
  recipients?: NotificationRecipientsOptions
  /** Developer-registered recipient resolvers, selectable as `{ type: 'resolver', name }`. */
  recipientResolvers?: Record<
    string,
    NotificationRecipientResolverDefinition | NotificationRecipientResolverDefinition['handler']
  >
  /** Developer-registered named user queries, selectable as `{ type: 'query', name }`. */
  recipientQueries?: Record<string, NotificationRecipientQueryDefinition>
  /** Developer-registered conditions, referenced from JSON as `{ custom: name }`. */
  conditions?: Record<string, ConditionHandler | ConditionDefinition>
  /**
   * Collections whose changes emit `collection.<slug>.<operation>` events. Hooks
   * are added only to these collections, once, when the config is built.
   */
  collectionEvents?: Record<string, CollectionEventConfig>
  /**
   * Stop emitting events this many processing levels deep (e.g. a resolver that
   * writes to a hooked collection). Default 3.
   */
  maxEventDepth?: number
  /**
   * Hold back sends during these local hours (recipient timezone, else
   * `timezone`, else UTC). Applies to `marketing` deliveries by default.
   */
  quietHours?: {
    start: string
    end: string
    timezone?: string
    classifications?: Array<'transactional' | 'marketing'>
  }
  /**
   * Who may manage admin triggers, publish them and run test sends. Each
   * defaults to `isAdmin`, which defaults to "any logged-in user"; pass a role
   * check for real deployments.
   */
  access?: {
    isAdmin?: NotificationAccessCheck
    manageTriggers?: NotificationAccessCheck
    publishTriggers?: NotificationAccessCheck
    testSend?: NotificationAccessCheck
    /** Create and edit templates and partials; preview and inspect their data. */
    manageTemplates?: NotificationAccessCheck
    /** Publish / roll back notification templates. */
    publishTemplates?: NotificationAccessCheck
    /** View deliveries, attempt logs, events and the notifications overview. */
    viewDeliveries?: NotificationAccessCheck
    /** Retry failed deliveries and cancel scheduled ones. */
    retryDeliveries?: NotificationAccessCheck
    /** Manage other users' preferences and suppressed destinations. */
    managePreferences?: NotificationAccessCheck
    /**
     * Add or change raw HTML blocks in the visual email designer. Raw HTML is
     * sent as-is, so this defaults to nobody; grant it to trusted roles only.
     */
    rawHtml?: NotificationAccessCheck
  }
  /** Admin-created triggers (`notification-triggers`). */
  adminTriggers?: {
    /** Cancel queued deliveries of a trigger when it is disabled or archived. Default false. */
    cancelQueuedOnDisable?: boolean
    /** How long published admin triggers are cached per instance. Default 30000 ms. */
    cacheTtlMs?: number
  }
  /** Default retry policy and limits for deliveries. */
  reliability?: NotificationRetryPolicy & {
    /** Upper bound for any trigger's `attempts`. Default 10. */
    maxAttempts?: number
    /** `sending` deliveries older than this are marked `unknown` by reconciliation. Default 30. */
    staleSendingMinutes?: number
  }
  /** Attempt log settings. */
  logs?: {
    /** Store rendered subject / text on attempt logs. Default false (may contain personal data). */
    storeRendered?: boolean
  }
  /** Provider webhooks (delivery status, STOP replies). */
  webhooks?: {
    /**
     * Public origin the providers call (e.g. https://shop.example.com) when the
     * server sits behind a proxy; Twilio signatures cover the full URL.
     */
    publicUrl?: string
    /** Defaults to the Twilio auth token in `providers.sms` / `providers.whatsapp`. */
    twilio?: { authToken?: string }
    meta?: { appSecret: string; verifyToken: string }
  }
  /** Scheduled maintenance tasks. */
  maintenance?: {
    /** Cron for `notification:reconcile` (stale / unknown deliveries). */
    reconcileCron?: string
    /** Cron for `notification:retention`. */
    retentionCron?: string
    /** Delete attempt logs, final deliveries and processed inbox events older than these. */
    retention?: { logsDays?: number; deliveriesDays?: number; eventsDays?: number }
  }
  /** Store every emitted event in `notification-events` for audit and replay. Default false. */
  eventsInbox?: boolean
  /** Multi-tenant scoping: lookups and role/query recipients stay within the event's tenant. */
  tenancy?: {
    /** Tenant field on documents (relationship or ID), e.g. `tenant`. */
    field: string
    /** Tenant field on users. Defaults to `field`. */
    userField?: string
  }
  /**
   * Your app owns the tenant field of deliveries and events: the name of the field that it (for
   * example a tenancy plugin registered after this one) adds to those collections. The plugin then
   * adds no `tenant` field of its own, writes an event's tenant to yours (a relationship or a plain
   * value) and filters by it. Without it the plugin keeps its own `tenant` text field.
   */
  hostTenantField?: string
}

export type NormalizedNotificationsPluginOptions = {
  enabled: boolean
  channels: NotificationChannel[]
  userCollectionSlug: string
  collections: {
    notifications: string
    logs: string
    templates: string
    deliveries: string
    events: string
    triggers: string
    triggerVersions: string
    preferences: string
    suppressions: string
    templateVersions: string
    partials: string
  }
  /** Global slugs. */
  globals: {
    theme: string
  }
  admin: {
    dashboard: boolean
    group: string | false
    navLinks: boolean
  }
  jobs: {
    queue: string
    inlineSendLimit: number
  }
  templates: {
    email?: string
    whatsapp?: string
    sms?: string
    registry: NotificationTemplateRegistry
    seedOnInit: boolean
    defaultLocale?: string
    cacheTtlMs: number
    emailLayout?:
      | string
      | ((args: { html: string; subject?: string; preheader?: string }) => string)
    shortenLink?: (url: string) => string | Promise<string>
    mediaCollection?: string
    mediaBaseUrl?: string
    localized: Record<string, NotificationTemplateRegistry>
  }
  providers: {
    email?: EmailProviderConfig
    whatsapp?: Partial<WhatsAppProviderConfig>
    sms?: Partial<SMSProviderConfig>
    custom: Partial<Record<NotificationChannel, NotificationProvider>>
    timeoutMs: number
  }
  preferences: {
    fields: {
      channels: string
      marketingConsent: string
    }
    mode: 'userFields' | 'collection'
    mandatoryCategories: string[]
    mandatoryInUserFields: boolean
    marketingRequiresOptIn: boolean
    unsubscribe?: { secret: string; baseUrl?: string }
  }
  policy: {
    canSend?: (
      context: NotificationPolicyContext,
    ) => NotificationPolicyDecision | Promise<NotificationPolicyDecision>
  }
  deliveries: {
    key: NotificationDeliveryKeyMode
    beforeSend?: NotificationBeforeSendHook
  }
  observability: {
    onDispatch?: NotificationObservabilityHook
    onEvent?: NotificationLifecycleHook
    planningStages: boolean
    log: boolean
  }
  rules: NotificationRule[]
  events: NotificationEventRegistry
  eventsStrict: boolean
  requireIdempotencyKey: NotificationClassification[]
  data: {
    collections: DataCollectionAllowlist
    redact: string[]
    sensitiveFields: string[]
  }
  dataResolvers: Record<string, NotificationDataResolverDefinition>
  computed: Record<string, NotificationComputedDefinition>
  /** Code triggers: compiled `rules` followed by `triggers`. */
  triggers: NotificationTrigger[]
  recipients: {
    destinationFields: {
      email: string[]
      sms: string[]
      whatsapp: string[]
      name: string[]
      locale: string[]
      timezone: string[]
    }
    defaultCountryCode?: string
    roleField: string
    maxPerEvent: number
  }
  recipientResolvers: Record<string, NotificationRecipientResolverDefinition>
  recipientQueries: Record<string, NotificationRecipientQueryDefinition>
  conditions: Record<string, ConditionDefinition>
  collectionEvents: Record<string, NormalizedCollectionEventConfig>
  maxEventDepth: number
  eventsInbox: boolean
  reliability: {
    attempts: number
    backoff: { type: 'exponential' | 'fixed'; delayMs: number; maxDelayMs: number }
    jitter: boolean
    maxAttempts: number
    staleSendingMinutes: number
  }
  logs: { storeRendered: boolean }
  webhooks: {
    publicUrl?: string
    twilio?: { authToken?: string }
    meta?: { appSecret: string; verifyToken: string }
  }
  maintenance: {
    reconcileCron?: string
    retentionCron?: string
    retention: { logsDays?: number; deliveriesDays?: number; eventsDays?: number }
  }
  access: {
    manageTriggers: NotificationAccessCheck
    publishTriggers: NotificationAccessCheck
    testSend: NotificationAccessCheck
    manageTemplates: NotificationAccessCheck
    publishTemplates: NotificationAccessCheck
    viewDeliveries: NotificationAccessCheck
    retryDeliveries: NotificationAccessCheck
    managePreferences: NotificationAccessCheck
    rawHtml: NotificationAccessCheck
  }
  adminTriggers: {
    cancelQueuedOnDisable: boolean
    cacheTtlMs: number
  }
  tenancy?: { field: string; userField: string }
  hostTenantField?: string
  quietHours?: {
    start: string
    end: string
    timezone: string
    classifications: Array<'transactional' | 'marketing'>
  }
}
