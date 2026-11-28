# Product analytics

The server owns Plausible delivery, opt-out, and identity for every connected client.
Clients do not load a Plausible script. Client-use events require an authenticated
connection, so visiting the hosted app without connecting does not count as product use.

## Identity

[Identify.ts](../../apps/server/src/telemetry/Identify.ts) persists a random UUID as
`userdata/anonymous-id`, and every event carries it as the `aid` prop. The unit is a server
userdata install, not a person: desktop, web, and mobile clients of one server share an `aid`,
and one person using two servers counts twice. Never derive it from a provider or managed
login: a shared managed login would collapse every install into one ID, and a login change would
switch an install's ID. The ID is kept separate from `environment-id` so an analytics reset does
not rotate pairing or auth identity. Upstream T3 Code's PostHog identity, owner, and ingest
fields do not apply; Harness sends product events only to Plausible.

Plausible's own visitor metrics are not usable for this app. Every event has the same
User-Agent and campus networks share IPs, so a Plausible "visitor" is roughly a network and
version per day. Count distinct `aid` values instead; the dashboard cannot, so
[analytics-report.ts](../../scripts/analytics-report.ts) queries the Stats API. Its `event:goal`
filters need matching custom-event goals in Plausible, and `aid` must be allowed if the site
restricts custom properties.

Managed gateway requests use this same identity as LiteLLM's end-user ID, prefixed with
`harness-install:`. Only fixed app/version/purpose tags accompany it; client surfaces and
conversation identifiers do not belong in a long-lived provider process's static headers.
Plausible remains the source for app events that make no model request. For gateway-active
installations, count distinct end-user IDs in the reporting window. Filtering `purpose:chat`
excludes utility generation, but main agent traffic can include scheduled work and delegated
tasks; it does not establish that a person was active in the UI.

The server's telemetry opt-outs (`T3CODE_TELEMETRY_ENABLED=false`, `DO_NOT_TRACK=1`, and CI
runs unless explicitly enabled) suppress these optional gateway fields too. They do not
disable the gateway's operational spend accounting. Reporting permissions are separate from
the inference key; adding tags does not grant access to analytics APIs. Request counts differ
from turns, and overlapping tag totals must not be added together.

## Collection boundary

[AnalyticsService.ts](../../apps/server/src/telemetry/AnalyticsService.ts) keeps a per-event
prop allowlist. An event or prop that is not listed is dropped silently, so a new
`analytics.record` call needs an allowlist entry. Plausible accepts at most 30 props per event,
including the common props and `aid`.

Keep payloads to product metadata and normalized measurements. Do not send prompts,
authentication material, raw provider payloads, user-assigned device names, free-form strings,
model names, or conversation identifiers. Client metadata is best effort; invalid values must
not reject a connection.

## Attribution boundaries

Client dimensions belong to the event's WebSocket connection. A server-global
"current client" would misattribute simultaneous web, desktop, and mobile use.
Provider execution has its own events because a turn can outlive the requesting
connection. `ProviderService` is the only producer of `provider.turn.completed`.

Keep client and server dimensions separate. A desktop host can serve a phone or a
remote browser, and a direct connection can cross a network. Older clients omit
metadata. Missing client values must stay unknown rather than being backfilled
from server properties. The legacy `clientType` property describes how the server
runs; use `surface` for the connected client.

## Interpreting events

Use `client.turn.requested` for active-use reports. `client.connected` counts
reconnects, so network behavior can inflate it. One install can appear in several
client groups during a period; adding those groups double-counts installs.

The heartbeat's `threadCount` includes deleted threads, so it only grows and an install's
largest value is its latest. With `firstThreadMonth`, it covers use from before `aid` existed.
Draft retries can recreate a thread and reset its creation time, so both are approximate.

Provider send and completion counts need not match. Providers can emit synthetic
turns without a send request, and interrupted or cancelled turns also complete. Collection
is best effort, with no scan or backfill of provider history.

The Ideas page reports `ideas.viewed` once per visit (a view at least 30 minutes after the
previous one) with how many cards of each kind were showing, `ideas.feedback` for each recorded action
(the first open of a card, dismiss, not relevant, less like this, or snooze; undo and reopening
are not counted) with its kind and the card's section, `ideas.sent` when a card's draft is sent, and
`ideas.generated` for each batch with whether the user asked for it, its outcome, and how many
generated and starter cards it added. Card text, prompts, and file or thread names are never sent.

The experimental guided tour reports `onboarding.started` the first time someone starts it,
`onboarding.chapter-completed` and `onboarding.chapter-later` with the chapter id, and
`onboarding.help-opened` with the chapter id when they ask Help from the tour. Each carries the
connection's client props. Joining `aid` with LiteLLM's `harness-install:` end-user ID shows
whether installs that finished the tour keep making model requests; no new gateway tags are needed.

Token totals cover the main agent. Child agents and model rerouting prevent a turn
from representing one provider/model combination's full cost. For provider
comparisons, require complete usage, no observed subagents, and no mixed models.
Plausible stores numeric props as dimension values, so sums and averages come from Stats API
breakdowns rather than the dashboard.
