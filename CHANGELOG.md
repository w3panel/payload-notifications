# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0-beta.6] - 2027-01-02

Apps with several tenants. The new option is opt-in: without it there is no schema change and nothing to do.

### Added

- `hostTenantField: '<name>'`: your app owns the tenant field of `notification-deliveries` (and `notification-events` with `eventsInbox`). The plugin adds no `tenant` text field, writes an event's tenant to your field (for a relationship: the ID in the type of its collection), copies it to fallback deliveries, and uses it for the `tenancy` filters of deliveries, attempt logs and the overview. An event without a tenant leaves the field to your hooks. Payload doesn't start if the field is missing from one of those collections, because tenants would otherwise be lost silently. It works with or without `tenancy`

### Fixed

- Publishing (or rolling back, or re-seeding) a template used one shared `context` object for the whole process. Payload uses that object as `req.context`, so whatever a host's hooks stored there, such as the current tenant, was still there in the next publish: after tenant A published a template, a host that checks its request context refused tenant B's publish. Every publish now gets a new object

### Moving from the `tenant` text field to your own

Only needed when you set `hostTenantField`; the text field keeps working as before. SQL databases need a migration. See [docs/migration.md](docs/migration.md#your-own-tenant-field-hosttenantfield)

## [0.4.0-beta.5] - 2026-11-18

Send-once release. Everything is opt-in or additive: defaults keep 0.4.0-beta.4 behaviour (see the type note below), and there is no schema change (no migration).

### Added

- `deliveries.key: 'trigger' | 'recipient'` (default `'trigger'`). `'recipient'` keys each delivery on event + channel + recipient only (`<idempotencyKey or eventId>::<channel>::<identity>`), so one recipient gets at most one message per event and channel however many triggers or templates match. Email, WhatsApp and SMS recipients are identified by their normalised address or number (SHA-256, so the key carries no address): one inbox reached as an account and as a static address counts once. The key lives in the existing unique `idempotencyKey` column, so a second plan for the same key (including two plans racing) finds the existing delivery instead of creating one. Fallback deliveries of a send-once delivery get a send-once key too, so a fallback never doubles a delivery the recipient already has on that channel
- `deliveries.beforeSend({ payload, delivery, attempt })`: called before every send attempt of a trigger delivery. Return `{ allow: false, reason }` to cancel it: the delivery ends `cancelled` with that reason, the attempt is logged and a `cancelled` lifecycle event is emitted (no fallback). A thrown error counts the attempt (`attempts`, `lastError`; the next call gets `attempt + 1`) and leaves the delivery queued for the send job's retry. When the retries run out it ends `failed` with a `failed` lifecycle event and no fallback; a send-once key stays held, so only an admin retry can send it
- `observability.onEvent(event, context)`: the new second argument is `{ payload, idempotencyKey? }` (the delivery's key, when the event concerns one delivery). It is always passed; the type keeps it optional so existing handler types fit. The key is never added to the event or to `observability.log` output
- `observability.planningStages` (default: on with `deliveries.key: 'recipient'`, else off): also emit two planning stages. With the defaults no new stages reach `onEvent`
  - `conditions-not-met`: a matched trigger whose conditions (or `condition` function) did not hold at planning time, with the reason. Nothing is planned or logged to `notification-logs`
  - `duplicate`: planning found a delivery that already holds the key, so none was created (`deliveryId` is the existing delivery)
- Send-once standbys: with `deliveries.key: 'recipient'`, another trigger's (or template's) delivery for a held key is stored as a `skipped` standby. If the holder ends without sending (skipped, cancelled or vetoed, failed), the standby takes over the key and is queued; a plan from another route also takes over a key whose holder already ended that way. A failed holder is cancelled when its key is handed on, so an admin retry can't also send it
- Trigger `priority` (default 0): higher plans first, so a shared inbox in send-once mode gets the intended route's template
- Reconciliation emits an `unknown` lifecycle event for each stale `sending` delivery it closes
- **Type note:** `NotificationLifecycleStage` gains `'conditions-not-met'` and `'duplicate'`. An exhaustive `switch` over it (one with a `never` check) needs the two new cases to compile, even if `planningStages` is off
- Exports: `isDuplicateKeyError`, `buildSendOnceKey`, `deliveryRecipientIdentity`, `sendOnceEventKey`, `findDeliveryByKey`, `claimDeliveryStatus`, `releaseDeliveryKey`, `KEY_RELEASING_STATUSES`, `promoteStandby`, `standbyKey`, and the types `DeliveryClaimFields`, `DeliveryKeyHolder`, `NotificationDeliveryKeyMode`, `NotificationBeforeSendHook` / `Args` / `Delivery` / `Decision`, `NotificationLifecycleContext`
- CI runs on pull requests into `v4-new` (including the Postgres and MongoDB integration jobs)

### Changed

- A send job claims a delivery with a compare-and-set on its status (one conditional `UPDATE … RETURNING` on Postgres / SQLite / D1, `findOneAndUpdate` on MongoDB). Ending a delivery before the provider call (cancelled, skipped, failed, unknown) and moving it to `sending` both require it to still have the status the job read; if another send job (say, a reconcile re-queue next to the original) moved it on, this one stops quietly. A delivery can no longer end both `cancelled` and `sent`
- The claim writes the attempt count, reason and `updated_at` in the same statement, so moving to `sending` is one write. If a driver's result doesn't report changed rows, the claim reads the row back rather than retrying the update; an adapter with no atomic path logs a warning once
- A delivery found `sending` within the provider timeout plus 30 s of its claim is left to the job that claimed it, instead of being marked `unknown` while it may still be sending
- A throwing `beforeSend` also adds one to `maxAttempts`, so hook failures don't use up provider retries; if recording the attempt fails, the hook's error is still the one reported
- `markDeliveryFailed` (the send task's `onFail`) leaves deliveries that already reached a final status alone, and emits a `failed` lifecycle event
- `isDuplicateKeyError` matches driver codes and constraint wording along the `cause` chain: Postgres `23505` / "duplicate key value violates unique constraint", SQLite / libSQL / D1 `SQLITE_CONSTRAINT_UNIQUE` / "UNIQUE constraint failed", MongoDB `11000` / "E11000 duplicate key", and Payload's "Value must be unique" field errors. It no longer matches the bare words "duplicate" or "already exists", and never judges drizzle's "Failed query: … params: …" wrapper by its text (the params can contain anything)
- `createFallbackDelivery`, on a key collision, confirms a delivery holds the key and returns its ID; if none does, the error is rethrown instead of swallowed

## [0.4.0-beta.4] - 2026-11-11

### Fixed

- Plain-text rendering (email text part, SMS, WhatsApp, in-app, subjects, titles) kept `{{#if}}`, `{{else}}` and `{{#each}}` as structure again; before, they were turned into output expressions and printed nothing.
- The template security check only inspects `{{ … }}` expressions, so ordinary copy such as "a new order" is no longer rejected.

## [0.4.0-beta.3] - 2026-11-10

Reliability and resource-use release. New behaviour is opt-in unless noted; 0.3.x and beta.2 configurations keep working. SQL databases need a migration for the new delivery indexes.

### Added

- `requireIdempotencyKey` (`true` or a list of classifications): rejects application events without an `idempotencyKey`. When an event has a key and no `eventId`, the `eventId` is now derived from the key (`evt_k_<key>`), so the inbox and deliveries both drop a repeated emit of the same business action
- `jobs.inlineSendLimit` (default 0): an event that plans at most this many immediate deliveries sends them inside the planning job instead of queuing one send job each. An unexpected error hands the delivery to a send job; retries and scheduled sends stay queued
- `drainNotificationQueue({ payload, queue?, limit?, maxPasses?, budgetMs? })`: a bounded run of the notifications queue for `waitUntil` / after-response use, with the cron as the safety net
- `createResendEmailProvider({ apiKey, from })`: Resend over `fetch` (Workers, Vercel, Node). Sends each delivery's key as `Idempotency-Key` (hashed past 256 characters); 429 / 5xx are retried, 409 `concurrent_idempotent_requests` is retried, key reuse with a different body is permanent; `getStatus` maps `last_event` and suppresses bounces and complaints
- Provider capability `idempotent`: for such providers an ambiguous failure (timeout, dropped connection, 5xx) with an idempotency key is `retryable` instead of `unknown`
- `templates.cacheTtlMs` (default 0): per-instance cache of active template lookups; saving a template clears it on that instance. Published template snapshots are immutable and always cached
- `preferences.mandatoryInUserFields` (default false): applies `mandatoryCategories` in `userFields` mode, so a user's channel opt-out no longer blocks transactional sends
- `fixSqliteTableRebuilds(migrationSource, previousSnapshot)`: rewrites the `INSERT … SELECT` copies in a generated SQLite / D1 migration to the columns of the previous snapshot (see docs/migration.md)
- Compound indexes on `notification-deliveries`: `(dedupeKey, recipientKey, channel)` and `(status, updatedAt)`. **SQL: create a migration**

### Changed

- `notification:process-event` retries (3 attempts, exponential backoff from 5 s). Planning is idempotent per delivery key, so a retry only creates what is missing
- Reconcile also re-queues `queued` deliveries older than `reliability.staleSendingMinutes` that never got a send job (scheduled ones once their time has passed)
- Adapter errors carrying an HTTP `status` / `statusCode` (e.g. Payload's `APIError` from the Resend adapter) are classified by status instead of message text: a Resend 429 is now retried instead of failing permanently
- Fewer queries per send: the recipient user is loaded with `depth: 0`; template lookups use `depth: 0` without a count query
- The admin-trigger cache loads only the current published version of each trigger, not every version
- Emitting with `req` inside a transaction checks the inbox before inserting, so a duplicate `eventId` no longer aborts the caller's Postgres transaction

### Fixed

- Plain-text rendering (email text part, SMS, WhatsApp, in-app, subjects and titles) turned block tags into output expressions, so `{{#if}}`, `{{else}}` and `{{#each}}` printed nothing and conditional lines always showed. Block tags are now left as structure
- The template security check scanned literal copy as well as expressions, so ordinary text such as "a new order" was rejected. Only `{{ … }}` expressions are checked now

## [0.4.0-beta.2] - 2026-10-29

### Docs

- Migration guide: on SQLite / D1, the generated migration's `notification_templates` rebuild copies columns that don't exist yet; how to check and fix it

## [0.3.3] - 2026-10-29 (branch `release/0.3.x`, npm `latest`)

Stable line for Payload 3. Backports from 0.4: string user IDs on SQL databases (attempt logs, in-app recipients), Payload 3 compatibility (`authorship`, the send task's concurrency key), package entry points; peer `payload ^3.92.0`.

## [0.4.0-beta.1] - 2026-10-29

First beta of the notification automation release (roadmap Phases 1–9). 0.3.x configurations keep working; see [docs/migration.md](docs/migration.md). Published to npm `next` for validation before 1.0.0.

### Fixed

- Found by testing in a Payload 3 / Next.js / D1 app: the first publish of a draft template is now version 1 (new templates start at version 0); the delivery inspector masks the recipient's email and phone; the generated HTML / text bodies are hidden while the visual designer is used; the designer layout follows the form width

### Added — Events, triggers and deliveries (Phases 1–4)

- Event registry with Standard Schema validation, sample payloads and `eventsStrict`
- Data context builder: allowlisted collection data sources, resolvers, computed values and a sensitive-field denylist
- Unified trigger engine for code triggers and legacy rules, with recipients (event user, relationship, static, role, resolver, query) and one `notification-deliveries` record per recipient × channel
- JSON conditions (`all` / `any` / `not`, change operators such as `changedTo`) and custom conditions
- Collection events from `afterChange` / `afterDelete`, with a loop guard (`maxEventDepth`) and tenancy
- An optional events inbox with replay
- Scheduling (`delay`, `at`, `relative`, `recheckConditions`, `skipIfPast`) and quiet hours
- Admin-created triggers with immutable published versions and precedence policies (independent / managed / enforced), a Trigger Builder and a test runner

### Added — Reliability, consent and providers (Phase 5)

- Dedupe keys, a failure taxonomy (retryable / permanent / unknown), retries with backoff and fallback channels
- Provider interface v2 (`providers.custom`) and attempt logs
- Twilio and Meta status webhooks with signature checks
- Reconcile and retention maintenance tasks, and lifecycle observability (`observability.onEvent`)
- Collection-mode preferences, suppressions and signed one-click unsubscribe

### Added — Templates v2 (Phase 6)

- Locale variants, immutable published versions with publish / rollback, and deliveries pinned to a template version
- A variable contract with checks
- Channel-native content: email preheader and layout, SMS segments and link shortening, WhatsApp approved templates, in-app action URL / icon / priority
- A starter template pack and edit-safe seeding

### Added — Hardening (Phase 9)

- Integration test suite on a real Payload instance (SQLite; Postgres and MongoDB in CI), including a 0.3.x compatibility config and a tested booking example (`examples/booking`)
- Docs: deployment guide, migration guide, security model and review, examples, and a docs index

### Fixed (Phase 9)

- SQL databases (Postgres, SQLite, D1): relationship fields written from string IDs (attempt log user and delivery, in-app recipient, fallback link) were rejected; they now use the target collection's ID type
- SQL databases: unique violations (a repeated event ID with the inbox, duplicate deliveries) were not recognised and failed instead of being skipped
- Data paths never follow `__proto__` / `constructor` / `prototype`, and such data-source fields are rejected (prototype pollution)
- The trigger lifecycle endpoint refuses anonymous requests before reading the body; template validation warns about unescaped `{{{ }}}` output
- Package entry points: `main` and the `require` conditions pointed at CommonJS files that were never built, and `styles.css` was exported but not copied into `dist`. The package is ESM-only, as Payload is; CI now checks every entry point after the build

### Added — Operations admin (Phase 8)

- Deliveries inspector: attempts, provider responses, fallbacks and redacted context; retry (same record and idempotency key; `unknown` needs confirmation) and cancel (`planned` / `queued`), via `GET /:id/inspect`, `POST /:id/retry` and `POST /:id/cancel`
- Notifications overview on the Payload dashboard (`GET /api/payload-notifications/stats`): events, match rate, deliveries over time, skip reasons, recent failures, provider latency and failure rate, queue depth
- Providers & settings tab (`GET /api/payload-notifications/settings`, `POST …/providers/:channel/test`): provider status without secrets, connection tests, read-only settings; optional `testConnection()` on custom providers
- Permissions `manageTemplates`, `viewDeliveries`, `retryDeliveries`, `managePreferences`; tenant scoping of deliveries, attempt logs, events and stats (deliveries gain a `tenant` field)
- `admin.dashboard`, `admin.group`, `admin.navLinks`; collections grouped under Notifications in nav order

### Changed

- Templates and partials need `manageTemplates` to change (default `isAdmin`); deliveries, logs and events need `viewDeliveries`; preferences admin uses `managePreferences` instead of `manageTriggers`
- The preview, compile-design, variables, events and data-source endpoints check permissions, not only sign-in

### Added — Visual Template Studio (Phase 7)

- Visual email designer in the template studio: a versioned block document in `email.design` with sections, columns, headings, text, images, buttons, dividers, spacers, lists, social links, footers, loops, conditions, saved sections and raw HTML. It compiles on save to table-based, inline-styled, Outlook-safe HTML plus plain text (ADR: `docs/adr/0001-visual-email-editor.md`)
- Drag and drop, keyboard editing, undo/redo, copy/paste; a formatting toolbar; `{{` variable autocomplete with unknown variables highlighted
- `notification-theme` global (brand theme) and the `notification-template-partials` collection (versioned reusable sections)
- `templates.mediaCollection` / `templates.mediaBaseUrl` for images and the theme logo; images need alt text and absolute URLs
- Preview with sample data (event sample, real document, trigger data or JSON), desktop and mobile widths, dark-mode simulation, accessibility and size checks, and channel-native SMS / WhatsApp / in-app previews
- Code mode: one-way visual → HTML conversion (`POST …/compile-design`); `{{` autocomplete in Payload's code editors
- Versions panel: publish, history, field and HTML diff, side-by-side previews, rollback
- `access.rawHtml` (default: nobody)

### Changed

- Template test-send goes only to the signed-in admin (another `userId` is rejected). It is marked `[Test]`, uses the preview's sample data and unsaved visual design, and applies channel finishing
- `templates.emailLayout` no longer wraps compiled visual designs, which are full documents
- The variables endpoint also returns `roots`
- New collection (`notification-template-partials`) and global (`notification-theme`): SQL hosts need a migration

### Added

- Payload 3 support alongside Payload 4: peer range is now `^3.92.0 || >=4.0.0-beta.7 <5`. `authorship: false` is set only on Payload 4, and the `notification:send` concurrency key only where the host supports it (always on Payload 4; on Payload 3 when `jobs.enableConcurrencyControl` is on)
- CI matrix runs typecheck and tests on Payload 3.92 and Payload 4 beta
- Release channels: prerelease tags publish to npm `next`, other tags to `latest`

## [0.3.2] - 2026-10-29

### Fixed

- Admin template studio crashed the `notification-templates` edit view: the bundled `admin` entry lost its `'use client'` directive, so Payload rendered `TemplateStudioField` as a server component
- Template studio read form data through `useFormFields((fields, dispatch) => dispatch.getData())`, which matches no Payload release (the selector receives a single `[fields, dispatch]` tuple, and `dispatch` has no `getData`); it now uses `useForm().getData()`, read when Preview / Send test runs

## [0.3.1] - 2026-10-29

### Changed

- Meta WhatsApp Cloud API provider now targets Graph API `v25.0` (was `v21.0`)

### Fixed

- `repository`, `homepage`, and `bugs` URLs point at `w3panel/payload-notifications` so npm provenance verification passes

## [0.3.0] - 2026-10-27

### Added

- Admin **template studio** (preview + test-send + engine help) on `notification-templates`
- Collection endpoints `POST …/preview` and `POST …/test-send`
- Package export `@wtree/payload-notifications/admin`
- `seedTemplatesFromRegistry` + `templates.seedOnInit`
- Email `htmlBody` fidelity in resolve/render (real HTML when set)
- Usage docs suite under `docs/` (getting-started through end-to-end + options-reference)
- Deep Payload `TaskConfig` for notification tasks: `label`, `interfaceName`, `inputSchema`, `outputSchema`, exponential `retries` on send, fingerprint `concurrency`, and `onFail` log/observability hooks
- `jobs.queue` plugin option (default `notifications`)
- Unified `writeNotificationLog` helper aligned to schema fields (`fingerprint`, `failureClassification`, `providerResponse.messageID`, optional `meta.jobId`)
- `renderDefinition` / `mergeTemplateDefinition` send-path helpers
- Indexed `fingerprint` and `failureClassification` fields on `notification-logs`

### Changed

- **BREAKING (jobs):** Retriable send failures now **throw** so Payload retries the same job. Custom `attempt` re-queue loops were removed.
- **BREAKING (jobs):** Notification jobs default to the named queue `notifications` (was implicit `default`). Override with `jobs.queue`.
- Email / SMS / WhatsApp / in-app sends resolve templates then render via the Handlebars-subset engine before delivery (SMS/WhatsApp no longer send raw template keys).
- Email subjects come from template definitions (token-replaced) instead of a hardcoded `Notification: ${event}` when a subject exists.
- `processEvent` now forwards `classification` and per-channel `templateOverrides` into `notification:send` inputs.
- Host apps should not force `state: 'succeeded'` on notification send handlers when a failure should retry.

### Fixed

- Idempotency fingerprint queries now match a real collection field
- Provider message IDs written as `providerResponse.messageID` (schema field name)
- Stale README section that claimed SMS/WhatsApp were mock providers
- `COMPATIBILITY.md` updated for Payload 4 peers and Node engines

## [0.2.0] - 2026-10-26

### Changed

- **BREAKING:** Default channels changed from `['email', 'whatsapp', 'sms', 'inapp']` to `['email', 'inapp']`. SMS and WhatsApp must now be explicitly enabled with provider credentials.
- **BREAKING:** Configuration validation now runs at plugin creation time (fail-fast). Invalid configs that previously failed silently at runtime now throw immediately with clear `payload-notifications:` prefixed error messages.
- **BREAKING:** In-app notifications now persist resolved template `title` and `message` with token replacement instead of generic placeholder text.
- Task handlers are now wired as live handlers via `onInit` and work out of the box without host-app overrides. The deferred handler pattern has been removed.
- All validation error messages now use a consistent `payload-notifications:` prefix.
- Peer dependency updated to `payload >=4.0.0-beta.7 <5`.
- WhatsApp and SMS provider factories now create real HTTP-based provider adapters instead of returning mock results.

### Added

- Phase 1 template engine (Handlebars-subset) with variables, conditionals, loops, formatters, and HTML auto-escaping
- `notification-templates` collection with per-channel content, variable schema, status/version, and auto-increment on publish
- Async DB-first template resolution with code registry fallback (`resolveTemplate` / `resolveTemplateSync`)
- Enhanced trigger system: `defineTrigger()`, rule `enabled` flag, and `templateOverrides`
- Notification log fields: `templateSlug`, `templateVersion`, `renderDurationMs`
- Live task handler registration through plugin `onInit` hook — jobs execute without host-app wiring
- Real Meta WhatsApp Cloud API provider (`providers.whatsapp.provider: 'meta'`)
- Real Twilio SMS provider (`providers.sms.provider: 'twilio'`)
- Real Twilio WhatsApp provider (`providers.whatsapp.provider: 'twilio'`)
- Config validation for Meta WhatsApp and Twilio credentials at plugin initialization
- Exported `createMetaWhatsAppProvider`, `createTwilioSMSProvider`, `createTwilioWhatsAppProvider`
- Validation for unknown channel names and empty channels arrays
- Documentation for jobs processing, serverless constraints, providers, and migration from 0.1.x

### Fixed

- Task handlers no longer return a `state: 'failed'` deferred error — they execute the real job logic after initialization

## [0.1.1] - 2026-03-09

### Added

- Initial project structure
- Core plugin configuration

## [0.0.1] - 2026-03-09

### Added

- Initial release
