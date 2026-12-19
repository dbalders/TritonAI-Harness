# Plugin foundation

TritonAI Harness plugins are versioned, included packages that can bundle Codex skills and a
host-supplied service backend. The Harness build defines the available catalog; users do not add a
marketplace or install arbitrary packages. In Settings → Plugins, they can turn each included plugin
on or off and choose the user-facing abilities exposed by that plugin under **Access**. A provider
may instead make an ability part of its own sign-in consent flow.

Production connector source and compiled provider entrypoints remain in TritonAI-Plugins. A
release-only composition pinned to a `TritonAI-Plugins` commit and approved plugin ID list is the
explicit package allowlist; Harness does not carry provider-specific implementations or discover
arbitrary packages at runtime. Harness validates and packages the prebuilt bytes supplied by that
composition—it does not compile provider code.
Development fixtures still prove the same host supports both a skills-only package and a
credential-backed package with tools.

## Package contract

Every package contains `.tritonai-plugin/plugin.json` with:

- `apiVersion: tritonai.harness/v2`, `kind: IntegrationPlugin`, and `manifestVersion: 2`;
- a stable package ID and semantic version;
- an optional provider ID;
- fixed capabilities and the tools and skills associated with each capability.

A package that declares a provider exports its exact validated manifest and a synchronous
`createIntegrationProvider({ secrets, configuration })` factory from `dist/index.js`. Harness passes
only a package-scoped secret-store facade and that package's opaque configuration object. The plugin
owns the exact configuration keys, types, formats, and provider construction. A skills-only package
must not export the provider factory.

Capabilities are user-facing ability bundles and the single source of truth for skill and tool
availability. Each capability declares `access: "default" | "opt-in" | "authorization"`.
`default` abilities start selected, `opt-in` abilities use a Harness Access switch, and
`authorization` abilities are selected by the provider's sign-in consent rather than a competing
Harness switch. Tools and skills declare their dependencies with `capabilities`. Multiple
references use union semantics, so a shared dependency remains available while any enabled,
granted capability requires it. A skills-only package omits `provider` and declares no tools.
Provider-authorized capabilities require a provider with a complete connect and disconnect
lifecycle; stateless and skills-only packages cannot declare them.

Every tool also declares `effect: "read" | "write"`, which must agree with the provider's executable
metadata. Write tools follow the task's selected runtime mode: supervised modes request approval,
while Full access preauthorizes them.

Codex and Claude approval prompts for a Harness tool show its name and the call's actual
arguments, one bounded line each, with secret-looking arguments hidden
([formatter](../apps/server/src/integrations/IntegrationToolPreview.ts)). A call with a non-empty
string `summary` argument shows that summary alone instead, so a write tool that accepts `summary`
must reject any value that does not exactly match the change it will make, typically a summary the
provider generated in an earlier preview. ACP providers (Cursor, Grok, Antigravity) and OpenCode
still show their own permission titles, because their requests do not reliably identify a Harness
tool. Choosing **Always allow this session** or Full access skips later prompts for that tool.

The Registry passes that approval only to declared write tools and runs each write through the same
bounded commit-admission machinery used by provider lifecycle mutations. A write provider must call
`beginCommit()` immediately before its external mutation and use the returned commit-tail signal.
After admission, cancellation cannot replace a settled write receipt with a false failure.

A plugin error never locks the plugin. Recovery would mean a reset, and resetting deletes saved API
keys and sign-ins. An admitted write that fails without proving nothing changed has an unknown
outcome. The agent gets an error that says so, includes the plugin's own message (bounded to 1,024
characters), and tells it to read the record back before it retries or adjusts the request. The
plugin stays connected. Harness never retries a write itself, so each retry goes through the same
approval policy.
A provider proves a refusal with `IntegrationProviderPublicError` and `unchanged: true`, or for SDK
plugins with `details.committed === false`. Harness records unknown outcomes, timeouts, and contract
violations as `integrations.provider.fault` warnings. Stateless-provider support remains read-only.

The Harness-specific manifest name is intentional. These packages are curated, server-executed
Harness components rather than user-installable Codex marketplace plugins. Their `skills/`
directories use the normal Codex `SKILL.md` contract, while the Harness manifest adds the
provider, capability, and tool allowlist needed for host-side enforcement. If
portable Codex plugin ingestion is added later, it should be an explicit adapter rather than
treating arbitrary Codex MCP or app configuration as trusted Harness backend code.

Manifest v1 deliberately permits at most one host provider per package while allowing many
capabilities, skills, and narrow tools. Read and write abilities can share that connection while
remaining separate capability and executable surfaces. A separate plugin remains appropriate when
the provider genuinely requires a different security principal or credential boundary.

The registry rejects malformed manifests, unsupported v1 fields, unknown capability references,
duplicate names within the tool or skill namespace, duplicate provider tools, provider/manifest
mismatches, partial connection lifecycles, competing package sources,
unsafe package paths, symlinks, special files, malformed skill frontmatter, and staged manifests
that differ from discovery.
Bundled `SKILL.md` frontmatter is parsed as YAML through the same schema path used by Codex skill
installation; it must contain a nonempty matching `name` and a nonempty `description` no longer
than Codex's 1,024-character limit.

The current Harness build is canonical for included package contents and versions. At startup, the
registry transactionally reconciles installed included packages with their current build copies
while preserving enablement and capability selections. It repairs both version changes and
same-version asset drift, and removes crash-orphaned package trees that were never committed to
state. The reviewed `ucsd-assistant` package is the sole activation default: when first included in
a profile's catalog, it is installed and enabled with its manifest's default abilities. Its
stateless public-source tools require no sign-in. Existing disabled plugins and capability
selections are preserved. Explicit removal is remembered, including interrupted removal recovery,
so restarting, upgrading, or removing and reintroducing the package in the catalog cannot reinstall
it automatically; an explicit install can restore it. Other included plugins remain opt-in. This
policy changes neither provider authorization nor external access.

Legacy state did not record uninstall history. For the new `ucsd-assistant` package ID,
an absent installed record and absent removal marker are treated as first appearance,
including in an existing profile. A removal made with an older experimental host cannot
be recovered from that state; removals recorded by this host persist as described above.

Packages no longer included by the build have no runtime surface and their managed Codex
skills are pruned; their state and files are retained until an explicit, provider-aware retirement
migration can also remove credentials safely. This is bundled-package reconciliation, not a network
marketplace or arbitrary package update mechanism. The build must assemble the complete catalog
before registry construction; post-start package discovery and registration are intentionally not
supported.

The managed composition validates source provenance and plugin selection before build.
Private build configuration is supplied through one bounded
`TRITONAI_PLUGIN_CONFIGURATION_JSON` object whose keys must exactly match the selected package IDs.
The configuration is not included in the public composition proof. The build embeds each selected
plugin's configuration in the server bundle, so OAuth identifiers and installed-app credentials are
extractable from a distributed desktop binary and are not a confidential authorization boundary.
They must never be committed, downloaded as credentials JSON, placed in the composition or source
tree, or emitted to logs or chat.

## Provider and security boundary

Provider-specific behavior implements the structural `IntegrationProvider` contract owned by
`IntegrationRegistry.ts`. Harness loads every selected provider through the same factory contract;
adding another reviewed provider package does not add a provider branch to Harness. Every provider
owns readiness status and tool invocation. An authenticated provider additionally
implements `connect` and `disconnect` as one complete lifecycle; device-code and native-browser
providers also implement `poll`, while API-key providers complete through a typed submission to `connect`. A
stateless tool provider omits the lifecycle methods. Generic RPC, MCP, Codex, and Plugins UI code
operate on provider-neutral summaries and lifecycle operations, so skill-only, stateless-tool, and
authenticated packages do not require provider-specific host branches.

Each provider tool truthfully declares whether it is read-only, destructive, idempotent, and
open-world. Harness uses that metadata to publish truthful MCP annotations. Write tools are
supported; they are not rejected merely because they can modify data.

An authenticated MCP provider session receives one coarse `integrations.invoke` transport scope.
It lets the session enter the integration subsystem, and its credential does not need to be reissued
when an included plugin is toggled. It is not a user permission, package access level, approval
boundary, or read/write policy. The managed provider runtime is the approval host: Harness selects
its task mode, publishes truthful tool annotations, and treats an authenticated call reaching the
MCP handler as having crossed that runtime's approval boundary. The bearer remains host-managed and
is not exposed in model input or tool results. Preview-only or future limited MCP credentials can
omit the transport scope entirely.

A tool declares one executable Effect input schema. Harness derives the MCP and Codex JSON Schema
from it, requires an object-shaped contract, and decodes with exact-property checking before calling
provider code, so the enforced contract cannot drift from the declared one. The schema advertised to
Codex differs in one case: Codex cannot express `patternProperties`, so an object that is closed
except for its key patterns is advertised with those values under `additionalProperties` and the
allowed patterns in its description.

Those metadata fields and skill instructions are not the provider's authorization boundary. The
real boundary is the combination of:

- the plugin being installed and enabled;
- the provider reporting the capability required by the manifest tool, after connection when that
  provider has an authorization lifecycle;
- a specific, allowlisted provider tool implementation;
- the task's selected runtime mode;
- the server-side credential's scopes and the remote service's own enforcement.

OAuth scope presence is necessary but not sufficient. The registry independently checks the user's
selected Harness capabilities, so additive or previously consented provider scopes cannot widen the
tool surface. A skill saying "read-only" is guidance, not a substitute for capability selection,
narrow provider tools, invocation-time checks, and runtime approval.

Credentials remain behind the server secret-store boundary. Each included provider receives a
facade that accepts only local secret suffixes and constructs a collision-free namespace from the
package ID, preventing prefix-overlapping package IDs from reading, writing, or deleting each
other's secrets. Host-declared exact aliases preserve only known legacy credential names during
migration. Credentials do not enter persisted browser state, settings JSON, logs, skills, chat,
connection RPC results, or tool results. API-key entry exists only in the local form and
authenticated request long enough to submit it to the server secret boundary. Provider exceptions
are private by default; only deliberately sanitized `IntegrationProviderPublicError` messages may
cross the client boundary. Tool
results are JSON-normalized and fail closed when they cannot be serialized. Normalized results are
limited to 512 KiB of UTF-8 JSON before they reach a model-facing tool surface; larger results are
replaced as a whole with a generic result-omitted response and are never partially truncated. The
response says the tool completed and only its result was omitted, avoiding ambiguous retry signals.
The ceiling preserves the ordinary compatibility shape that repeats a 50,000-code-unit field with
unescaped three-byte UTF-8 text and surrounding metadata, which can exceed 256 KiB. Content whose
JSON escaping expands beyond the ceiling is deliberately replaced by the generic response.

## Connection flows

Connection results are discriminated by `kind`. The current contract and UI implement
`kind: "device_code"`, with a verification URL, user code, expiry, and polling interval;
`kind: "authorization_url"`, with a bounded HTTPS authorization URL, expiry, and polling interval
for system-browser flows whose plugin or broker owns callback completion; and
`kind: "api_key"`, with an opaque, length-bounded submission that goes directly to the provider's
server-side commit boundary. Host contract level 2 also lets an API-key flow provide a bounded HTTPS
setup URL and up to six bounded, plain-text setup steps. The client renders the URL as an explicit
system-browser button before the secure key field. A successful API-key submission returns
`kind: "connected"`; the key is never included in a result. Other connection experiences must
extend the union with their own secure submission contract and rendering instead of pretending to
use another flow's fields.

Host contract level 3 adds service environments. A plugin whose service has more than one
deployment, such as n8n Prod and Dev, lists two to four `serviceEnvironments` (`id`, `displayName`,
`description`) in its manifest; the first is the default. Settings → Plugins shows them as a
segmented control on the plugin's row. The user's choice is saved per plugin in `state.json` as
`serviceEnvironment`, and every provider call (`status`, `prepare`, `connect`, `poll`, `disconnect`,
and `invoke`) receives it as `context.serviceEnvironment`. The provider keeps a separate connection
for each environment, so switching never signs the user out of the other one. Switching stops the
plugin's in-flight tool calls and then follows the selected environment's sign-in grant for
provider-authorized abilities such as Read and Write. Only the user can switch; there is no
agent tool for it. Switching stops polling a sign-in still pending in the previous environment, and
level-3 providers cancel such sign-ins when the next operation arrives for the new environment.
Connect and disconnect requests carry the environment the client showed, and the registry refuses
them if the selection has changed. "Allow for this session" for such a write applies to that
environment only, on both the Codex and Claude providers. Codex plugin writes also carry the
environment they were approved for, and the registry refuses them if the selection changed before
they started. Claude allows a write in its permission callback and sends it to MCP afterwards
without that binding, so Harness instead holds the plugin's environment: while a switch is in
progress, Claude's plugin writes are refused ("ask again once the switch finishes"), and for 15
seconds after Claude is allowed such a write, switching is refused ("try again in a few seconds").
The hold expires after 15 seconds, so a Claude call delayed longer than that is not covered, and
writes Claude's own Auto classifier allows without Harness's callback start no hold. The idle
credential keepalive refreshes only the selected environment, so a sign-in left unused for longer
than the service's refresh-token lifetime may need to reconnect. Hosts below level 3 refuse such
plugins.

Some providers only issue confidential OAuth clients that require a client secret on every token
request (UCSD Jira Data Center is one). That secret cannot ship in Harness, because configuration
embedded in a desktop build is extractable. Such a provider registers a private HTTPS relay as its
redirect URI. The relay holds only the secret, stores no codes or tokens, and redirects the browser
to the provider's one-use `127.0.0.1` listener, whose port travels in `state`. Harness redeems the
code through the relay with a PKCE verifier that never leaves the backend, so a code delivered
anywhere else is useless. Relay source and deployment live outside this repository. Like every
loopback flow, the browser must run on the backend's machine, so a remote web or mobile client
cannot complete that sign-in; the resulting connection still serves every client.

Connecting requests the plugin's enabled Harness-managed capabilities plus every
provider-authorized capability offered by its sign-in flow. Enabling an `opt-in` ability whose
provider grant is missing only records the selection; the person then starts the explicit
authorization with **Sign in to approve**, and the ability remains unavailable until that
authorization succeeds. After an explicit
sign-in completes, each `authorization` ability becomes selected only when the provider reports
that the user granted it. A declined optional grant does not create a persistent Harness
action-required state. Device-code/native-browser polling and API-key
submission are keyed by plugin and flow ID and cannot overwrite another plugin's flow state;
polling also honors provider retry delays and expiry.

### Hosted sign-in (host contract level 4)

A hosted backend can use a single registered HTTPS callback per provider even when the person
opens Harness on a different computer. This is opt-in. Without broker configuration, or from the
local desktop bootstrap session, the existing plugin connection methods run unchanged. No released
plugin or managed catalog pin changes with the host contract.

Use a separate Harness environment and secret store per owner. Connections belong to the
environment and serve its clients, just as on desktop. Do not share that environment between
independent users. A private supervisor sets `TRITONAI_PLUGIN_AUTH_BROKER_URL` to a canonical
HTTPS origin and `TRITONAI_PLUGIN_AUTH_IDENTITY_FD` to an inherited pipe number. It writes one
newline-terminated JSON object with `cert` and `key` (a short-lived client certificate and PEM key)
and `nativePlugins` (IDs reviewed for device-code or API-key sign-in). Harness consumes the pipe
once. Never put key material in launch arguments, inherited environment variables, composition or
browser storage. Rotate the certificate by restarting the workload before expiry.

For remote clients, a plugin that implements `completeHostedSignIn` always uses the broker.
Listing it in `nativePlugins` does not override that choice or enable a fallback during an outage.
The list permits native sign-in only for plugins without the hosted hook. A desktop client
must wait for another session's active hosted sign-in to finish, be cancelled or expire.

The broker must authenticate and authorize the workload on **every** backend request, mapping
the certificate to its owner and deployment, verifying the environment and restricting plugins,
service environments and capabilities to an explicit catalog. Reject revoked identities. A
self-reported ID or knowledge of a request ID grants no authority. Keep test and production
issuers, credentials and grant stores separate. The browser never supplies a redirect target,
provider endpoint, scope list or workload identity.

All backend requests are JSON POSTs under `/v1/plugin-auth/` with mutual TLS and no redirects.
Request IDs, state, proofs and opaque grants are independent 32-byte random values encoded as
unpadded base64url. The browser, provider and backend use separate proofs.

1. `start` receives `requestId`, `state`, `environmentId`, `pluginId`, `serviceEnvironment` (or
   null), `capabilities`, `codeChallengeMethod: "S256"`, `codeChallenge` and `browserChallenge`.
   Echo the request ID and state with `expiresInSeconds` (1–600) and `intervalSeconds` (1–30).
   Harness retains the verifier and binds the flow to the authenticated socket's subject,
   session, Harness environment, plugin and service environment.
2. Harness constructs the browser URL at `verify?requestId=…#…` on the configured origin.
   Serve a no-store, no-referrer page with restrictive CSP, no framing or third-party scripts.
   Remove the fragment from history and POST the proof before redirecting to sign-in. Verify
   its SHA-256 digest once and bind it to a Secure, HttpOnly, SameSite=Lax browser cookie.
   Authenticate the owner and require a CSRF-protected confirmation naming the destination,
   plugin, environment and access. Use fresh provider state, PKCE where supported and a fixed,
   registered callback. Verify the browser, state, issuer and tenant before exchanging the code.
   Show a completion page. Never forward codes to the deployment or log proofs or tokens.
3. `poll` and `cancel` receive `requestId`, `state` and `codeVerifier`. Validate S256 and the
   original workload. Poll echoes the request ID and state with `pending: true` (202) or
   a single-use delivery of `grant` (200). Cancel invalidates the request (204). Expire abandoned
   requests and unclaimed grants. Serialize redemption and cancellation at the broker.
4. The trusted plugin implements `completeHostedSignIn(grant, context)` alongside its desktop
   lifecycle. Validate access and account identity, await `context.beginCommit()`, then store
   the opaque grant through the plugin secret store under the selected service environment.
   After admission the plugin owns cleanup, including uncertain writes. Report actual permissions
   from `status`. Use `context.hostedCredentials.refresh(grant)` during setup and in the required
   `prepare` hook. Use `revoke(grant)` on disconnect or replacement. Both send
   `pluginId`, `serviceEnvironment` and `grant`. Refresh returns the matching grant,
   `accessToken`, granted `scopes` and `expiresInSeconds` (200). A revoked grant (410) maps
   to `invalid_grant`, a fresh consent requirement (409) to `interaction_required`, and outages
   or workload authentication errors to `unavailable`. Revoke is idempotent (204). Bind grants to the
   original owner, deployment, plugin and service environment. Serialize refresh and revocation.
   Keep upstream refresh tokens and confidential client secrets at the broker.

Enable hosted mode only after deploying the private broker, registering callbacks and shipping
compatible packages. GitHub device flow and Kuali API-key setup can use the native list. Public
plugins need no entry. Google Workspace needs a web client for its requested scopes. Microsoft
needs a registered web redirect and tenant checks. Jira must complete the exchange before its
loopback relay step. Lucid and n8n need approved service origins and matching registered callbacks
for each supported service environment. Until then, an unsupported plugin reports that remote
sign-in is unavailable.

## Lifecycle

Installation stages a complete package, validates it, atomically publishes the versioned copy, and
then persists enablement. Installed state, plugin enablement, and capability selections survive
restart. Existing v1 state without a capability selection migrates to only the manifest's default
abilities; opt-in abilities never become active from provider scopes alone.

Disable, disconnect, and internal removal immediately revoke new tool and skill admission, abort
active tool work, and wait for its cleanup before their serialized lifecycle mutation runs. If tool
work does not drain within the revocation deadline, the request fails without changing credentials
or state, and the user can try again once the work stops. Disconnect preserves the installed package and its
preferences. Provider-authorized abilities cannot be toggled through the capability RPC; changing
them requires disconnecting and completing the provider's sign-in flow again. Removal remains a
migration/recovery primitive rather than a public RPC in the fixed catalog product. It first
disconnects the provider, records a durable recovery phase, moves the package to a tombstone,
commits removed state, and then cleans the tombstone. Startup completes interrupted removals
deterministically.

Provider status checks have a host timeout and receive an abort signal, so one unhealthy provider
cannot block startup, listing, or task creation indefinitely. Providers may implement `prepare` to
restore ephemeral invocation state, such as an OAuth access token, from persisted credentials. The
Harness coalesces concurrent preparation, bounds any admitted credential commit, and runs it before
tool status and invocation checks. MCP and Codex task cancellation is propagated through Registry to
provider work. Connection lifecycle work is bounded and abortable.
Immediately before its final external commit, a provider must await `beginCommit()`. The host
rechecks cancellation, then admits only the provider's narrow, internally bounded commit tail under a
fresh watchdog. Admission returns a commit-tail signal that aborts shortly before the watchdog, and
providers must pass it to fallible storage or network work so mutations stop before the host reports
a timeout. Cancellation or timeout before admission wins. Only a settled success proves the commit
happened; a rejection or watchdog expiry is reported as an unknown outcome and never locks the
provider. Until the provider's work actually settles, Harness refuses overlapping operations and
reads for that provider, so a read-back cannot observe a half-finished change, and tools report
`connection_changing`. Work that overran its deadline says so in that refusal and in Settings,
instead of promising it clears shortly. Afterwards the next status check decides whether the
provider is connected, and a failed sign-in adopts whatever grants that status reports. Older builds left `commit-journal/` files that locked a plugin on every launch; startup
records each one as a fault and deletes them.

Shutdown never calls `close` concurrently with admitted commit work. It first closes providers that
have no admitted commit, boundedly waits only for protected commit promises, closes the newly safe
providers, and then drains remaining work. It reports failure if any phase cannot settle. Included
providers must honor their `AbortSignal`; forcibly terminating arbitrary in-process code requires a
future process-isolation boundary. Authenticated providers must make credential transitions
transactional: a rejected or cancelled connect/poll operation cannot leave a newly active credential.
Provider work should complete in memory before one serialized final commit. A provider whose stored
credential is actually unusable reports an error or `not_connected` status, so the user reconnects;
that is a real sign-in problem, not a lock after an unclear write. After an unclear credential
commit, a provider should re-check its stored credential on the next status check rather than refuse
calls until the user disconnects. Registry shutdown aborts
outstanding non-committing provider work, boundedly drains admitted commit tails, and then invokes
each safe provider's optional idempotent `close` hook.

Bundled skills are materialized into each configured Codex home only while their plugin, connection,
and at least one referenced capability are active. Ownership markers prevent a plugin
from replacing or deleting another plugin's or the user's skill. A Codex task also receives a
temporary integration-only skill root; that root is removed when the provider session closes.
Successful materializations are keyed by Codex home, package root, and active skill set, so routine
status refreshes do not recopy unchanged skill trees.

Production providers use one Harness-owned Effect runtime. The released Microsoft 365 package's
exact `4.0.0-beta.78` dependency is a narrow legacy exception; new provider packages declare the
reviewed `>=4.0.0-beta.78 <5.0.0` peer contract instead. Composition and startup reject every other
exact build pin, extra runtime dependencies, broader peers, and stable or next-major Effect
versions. The signed application bundle owns on-disk integrity; legacy Effect providers are staged
with the host-supplied runtime link at startup.

Additive SDK artifacts are curated, fully trusted Harness backend code. Their sealed descriptor
proves identity, payload integrity, compatibility, and the exact static ESM import inventory; it is
not a JavaScript capability sandbox, and `nodeBuiltins` does not police access through Node globals.
Individual plugin load, descriptor, compatibility, schema, configuration, module, and
provider-factory failures disable only that plugin so healthy sibling plugins stay available.
Top-level composition provenance or configuration mismatches disable all managed integrations. An
admission timeout stops waiting and quarantines the plugin, but native module import is not
abortable: evaluation, timers, or handles started before the timeout may continue in the process. Admission also cannot preempt hostile or
defective synchronous code in the same process;
accepting untrusted providers requires the planned process-isolation boundary. Secret scoping and
commit admission are provider contracts enforced at host choke points, not defenses against a
malicious provider already trusted to execute in the backend realm.

## Runtime exposure

MCP session credentials carry the stable coarse integration invocation scope so an already-running
provider session does not need a new credential when an included plugin is toggled. That transport
scope does not grant access to any provider by itself. MCP tool visibility and invocation still check
the live registry, plugin enablement, connection state, required manifest capability, tool
allowlisting, and provider enforcement. A provider runtime that can read and misuse its host bearer
is outside the current in-process trust boundary; isolating untrusted providers requires the planned
provider process-isolation boundary.
Initial fixed-catalog MCP tools are registered on the awaited startup path. A collision or
registration failure therefore fails startup instead of leaving the Plugins UI advertising a tool
that MCP silently omitted. The catalog is immutable for the process lifetime.

Codex app-server tasks receive currently available provider tools as dynamic functions. Canonical
manifest names such as `fixture.records.search` map deterministically to Codex-safe names such as
`fixture_records_search`. Every call resolves through the live registry, so disable, disconnect,
capability loss, or provider failure continues to fail closed. Codex only accepts dynamic tools at
`thread/start`, so a resumed thread keeps the tool list it started with; resume still wins over
starting fresh, because a fresh thread silently loses the conversation while the live registry
already refuses stale tools. Newly granted tools reach a task in its next thread. Tool input is decoded again at the
Registry choke point; transport validation is not treated as the security boundary.
Effective availability changes refresh every configured Codex provider snapshot immediately, with
debouncing to avoid poll storms. Idle sessions are recreated at the next turn boundary with their
resume cursor and model preserved; active turns are not interrupted. Revocation is immediate in
already-running tasks because every call still crosses the live registry.

## Included development fixtures

Set `TRITONAI_ENABLE_INTEGRATION_FIXTURES=1` for the server or desktop development runtime to include:

- **Skill-only Fixture**, which has no provider, credentials, or tools;
- **API Key MCP Fixture**, which accepts a test key through the generic API-key flow, stores it in
  the package-scoped server secret store, and exposes one deterministic read-only tool plus its own
  skill.

The fixtures exercise host abstractions. They are not production connectors and do not create a
marketplace.

## Plugins screen

Settings → Plugins renders one row per included package. Each row shows its status, account, and
at most one next action, derived from the plugin summary in
`apps/web/src/components/settings/pluginStatus.ts`, which onboarding shares, so nothing has to be
expanded to see whether a plugin works. An off plugin that still needs a sign-in shows only Connect,
which turns it on and starts its sign-in, as onboarding does. Settings also tries to copy a device
code before opening the provider's page; the code stays visible if the copy fails. The on/off
switch appears once that step is not needed.

Turning on a Harness-managed capability only records the choice. When the service must consent to
it, the row offers one approval sign-in for every capability waiting, instead of starting a sign-in
per switch, so a code the person is already entering is never replaced. Provider-authorized
capabilities have no switch and follow the sign-in grant. The **Access** panel, closed by default
and shown only while the plugin is on, holds the capability switches, the derived tool and skill
status, and Sign in again and Disconnect; write abilities follow task access.

## Deliberate follow-up work

Additional provider-neutral authorization experiences, declarative remote or stdio MCP loading,
provider process isolation, provider audit events, production credential UX, and mobile management
remain separate work. If external package distribution is ever added, allowlisting, signing, and a
separate trust model are required first. Removing an included production plugin also needs an
explicit provider-aware retirement migration so its scoped credentials can be deleted with its
retained state and package files. New providers should remain self-contained packages and avoid
provider-specific branches in registry, Codex, MCP, RPC, or Plugins UI code.

Effect 4 stable hosts use the same single host-owned runtime as the supported prereleases.
The first released `4.0.0-beta.78` dependency pin and the exact older
`>=4.0.0-beta.78 <4.0.0` peer declaration remain recognized for existing packages.
New SDK packages declare `>=4.0.0-beta.78 <5.0.0`; arbitrary dependency pins and
other peer contracts are rejected. Upgrade verification must load the selected
plugin composition against the actual bundled host runtime.
