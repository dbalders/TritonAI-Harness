# TritonAI Harness

## Plugin channel membership (David, 2026-10-27)

- Requests to use the latest Plugins release authorize updating the source pin, versions, and digests for plugins already selected for that channel. Preserve the existing plugin IDs and channel membership during those updates.
- Never regenerate Stable's selection from the Nightly catalog or all available plugins. A plugin's absence from Stable is intentional unless David explicitly directs otherwise.
- Adding a Nightly plugin to Stable requires David's explicit approval for that plugin. General release, merge, or "include the latest changes" instructions do not authorize promotion. See [plugin channel membership](docs/operations/03_release.md#plugin-channel-membership).

TritonAI Harness is a minimal GUI for coding agents. A Node WebSocket server wraps provider CLIs and agents (Codex, Claude Code, Cursor, Grok, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx) and serves web, desktop, and mobile clients.

You can think of TritonAI Harness as an open source "bring-your-own-subscription" alternative to apps like Claude Desktop, Codex App, Cursor Glass and Conductor.

TritonAI Harness is maintained by David Balderston as a downstream distribution of [T3 Code](https://github.com/pingdotgg/t3code). Preserve upstream-compatible architecture and behavior where practical while keeping intentional TritonAI and UCSD differences explicit.

`TritonAI-Installer` owns installer packaging and managed-machine setup. Do not move installer-owned behavior into this repository.

AWS Lambda services for Citizen Developer and UCSD workflows belong under `~/Github/UCSD/AI/Lambda/<service>/`, in their own private GitHub repositories or an explicitly chosen shared private Lambda repository. This public Harness repository owns their API clients, public contracts, configuration hooks, and UI. Do not commit Lambda handlers, service tests/fixtures, deployment templates, campus configuration, or operational runbooks here. Keep service builds independent and connect over authenticated HTTPS. Check both the final diff and branch history before publishing; a later deletion does not remove previously committed service source. After an authorized cleanup, rebase or recreate affected dependent branches on clean history instead of merging old history back.

## What makes TritonAI Harness special?

TritonAI Harness inherits the product principles that make upstream T3 Code successful. Preserve those strengths while adapting the product deliberately for TritonAI users. Here's a brief list of the things we can never compromise on.

### 1. Open at the core

TritonAI Harness is truly open. We share how we think about the product and, of course, we share the code. We work in the open and should strive to stay that way. Intentional differences from upstream T3 Code should be easy to identify and justify. Upstream's MIT license covers source code only, not T3 Code's trademarks or branding (see [TRADEMARK.md](TRADEMARK.md)), so TritonAI surfaces use TritonAI branding and mention T3 Code or its services only as factual references to upstream.

### 2. Performance without compromise

Lots of apps have gotten bogged down with bad tech decisions and "slop". We have not, and we're proud of the performance of TritonAI Harness. We regularly audit for performance regressions, often caused by sending too much data over websockets, css animations causing gpu spikes, lists being hard to render, and more. Make sure all changes are considerate of performance impact.

### 3. Remote ready

TritonAI Harness inherits its websocket architecture from upstream T3 Code, where the public package exposes it through `npx t3`. TritonAI distributions use the bundled or managed Harness server instead of that upstream package. Whether users are connecting directly over their local network, using Tailscale, or using the upstream T3 Connect tunnel implementation included in this repo, we need to make sure new features are properly supported.

### 4. Multi-surface

TritonAI Harness has 3 key app surfaces: **web**, **desktop**, and **mobile**.

**Web** includes the locally hosted app served by the Harness server runner. Upstream T3 Code exposes the equivalent surface through `npx t3` and also operates the public-facing `app.t3.codes`; preserve compatibility with that architecture where reasonable without presenting the upstream package or service as TritonAI-operated.

**Desktop** is the main surface most users install first. It's a full Electron app that bundles the server runner as well. The desktop app can also be used as the host server, allowing remote connections from compatible web and mobile clients.

**Mobile** is a React Native app for both iOS and Android. Upstream T3 Code distributes its mobile client through the App Store and Google Play. TritonAI Harness should preserve the mobile architecture and the ability to connect to a Harness server remotely where supported.

## A note from upstream

The following design guidance comes from Theo, an upstream T3 Code maintainer. Apply it as upstream product context while allowing David's TritonAI-specific direction to take precedence.

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". Developer preferences may override ordinary defaults, but never the safety rules in "The three ways to hurt yourself".

Of note: Contributors may use TritonAI Harness itself to make changes, often while controlling it remotely. This means you should be careful about accessing data, killing dev servers, and other things that may damage the TritonAI Harness instance that the contributor is using.

## Terminology

- **you** = the agent reading this file and changing TritonAI Harness. **we / us / maintainers** = David Balderston and the people contributing to TritonAI Harness; Theo, Julius, and other T3 Code contributors are **upstream maintainers**. **user** = person driving coding agents in TritonAI Harness. **agent** = coding agent running inside TritonAI Harness.
- Domain terms (environment, project, thread, turn, provider, checkpoint, T3 home, etc.): [00_glossary.md](docs/internals/00_glossary.md).

## The three ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
2. **Writing to the live install.** `~/.t3/userdata` is the developer's real TritonAI Harness database, in use while you work. Reading or copying from it is fine, and a good way to get real test data. Never start a server against it, never open it read-write, never clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`. Setting them bakes localhost into the bundle and silently breaks every remote browser.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling frontend work done, walk this list and say which entries applied:

- **Entry points.** Chat view, Settings, command palette, and keybindings. Fixing one is not fixing the feature.
- **Clients.** Web, desktop (Electron shell/IPC), and mobile (React Native). Shared logic lives in `packages/client-runtime`.
- **Providers.** Every provider adapter needs a decision, even if the decision is "not supported here".
- **Agents.** Capabilities a user triggers should be service methods reachable by MCP tools and scheduled tasks, not inline handler code.
- **Contracts.** Wire changes go in `packages/contracts` so server, web, mobile, and desktop follow.
- **Reverse states.** Every way in needs a way out and a way to see it (snooze/unsnooze, close/reopen). A one-way door is a bug.
- **Connection modes.** Local, remote/relay, and tunnel; multi-device and multi-environment.
- **Languages.** Translate user-facing copy in `apps/{web,mobile}/src/i18n/translations` (`vp run i18n:generate` / `vp run i18n:check`) and `apps/marketing/src/i18n`. See [14_i18n.md](docs/internals/14_i18n.md).
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, ports, seeding (`vp run migrate-dev-db`), and [reusable dev auth](docs/operations/00_development.md#reusable-dev-credential). Agent-specific rules:

- **Worktree setup:** Wait while `.t3/setup-running` names a live PID; do not run `vp i` concurrently. If no `.t3/setup-*` marker exists, run `vp i` yourself.
- **Process lifecycle:** Start dev servers, Metro, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop (`vp` does not forward SIGTERM to child Vite/server processes).
- **Sharing (`vp run dev --share`):** Wait for `pairingUrl:` and hand the full URL to the user. Never wire `tailscale serve` by hand, open the URL yourself, or consume the user's one-time pairing link. Mint another with `node apps/server/src/bin.ts pair` if needed.
- **Test data:** Always copy in (never symlink) and refresh `statev2.sqlite`, not `state.sqlite`. Bring `secrets` / `settings.json` only if the flow under test needs them.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Smallest proof that the change works. `vp test run <files>` for the tests you touched, targeted lint and typecheck for the scope you changed.
- **TritonAI completion gate.** Before considering a change complete, run `vp run preflight`. It runs the same unused-code, formatting/lint, type checks, and workspace test commands as CI. It preserves each package's test setup and the server's serial execution and timeout budget; a root `vp test` invocation does not. If fixes are needed, run `vp check --fix` and rerun preflight. Start with focused checks, but do not substitute CI for this local gate. Desktop build changes also need `vp run preflight:desktop`.
- If native mobile code changes, also run `vp run lint:mobile`.
- For release or packaging changes, run the relevant release smoke checks and record the exact source commit used.
- Report checks that were not run and why; never imply that skipped checks passed.
- Before you push, run `vp run check:changed`. **Do not run additional recursive repo-wide commands.** Beyond the TritonAI completion gate above, do not run `vp run -r test` or `vp run -r typecheck` unless asked.
- Iterate with `vp test run <files>` (add `-t "<name>"` for large files) and `vp run typecheck` (`effect-tsgo tsrs --noEmit`). Run `node -e` snippets from the owning package (`effect` does not resolve from repo root).
- Follow [15_testing.md](docs/internals/15_testing.md) for what to test, bug-fix proof, draining async work (no sleeps/polling), web browser tests (`await using screen = await render(...)`), and real-app [Scenarios](docs/internals/15_testing.md#scenarios) (`vp run scenarios:prove`).
- Give user-visible frontend changes one integrated pass in a real client: `test-t3-app` for web, `test-t3-mobile` for mobile (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Use the free `Replay (dev)` provider unless the change depends on a real provider (then pick its cheapest model, e.g. Haiku or Luna). On mobile, run `vp run mobile:install <ios|android> [device-id]` before Metro rather than rebuilding from scratch.

## Evals

`evals/` checks how real models behave with T3 Code's model-facing text: agent instructions, MCP tool descriptions and schemas, and generated titles. Before changing that text, read [evals/README.md](evals/README.md) and run the evals it names. When fixing a model behavior bug, add a case that fails before the fix.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- `origin` is not always GitHub. Check `git remote get-url origin` before your first forge command and use that forge's CLI and skill. See [Forge mirror](docs/operations/00_development.md#forge-mirror-optional).
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then how you fixed it. End with a compact attribution footer naming the implementation model and harness. List review models separately when known; use `mixed` or `unknown` when attribution is incomplete, and never guess.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets such as `.github/pr-assets/`.
- One request is one PR. Split only when asked. Outside product-code PRs are not currently accepted; see [CONTRIBUTING.md](CONTRIBUTING.md).
- When babysitting: call `watch_pull_request` and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- A local reason the code can't show goes in a short nearby code comment. Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
- Track active maintainer work in its GitHub issue or project item; external proposals belong in Ideas discussions. A merged PR is the implementation record.

## Where code lives

- `apps/server` - WebSocket, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers, checkpointing. Read [02_effect-services.md](docs/internals/02_effect-services.md) and `.repos/effect/LLMS.md`.
- `apps/web` - React/Vite UI. `apps/desktop` wraps it; `apps/mobile` is React Native; `apps/marketing` is the site.
- `packages/contracts` - Effect/Schema wire contracts plus small derived helpers. No heavy runtime logic.
- `packages/shared` - shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` - client connection and domain state shared by web and mobile.
- `.repos/` - vendored read-only references. Never edit or import from them (`vpr sync:repos` updates them; if sparse-checked-out, read via `git show origin/main:.repos/<path>`).

### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area                                       | Read first                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture & orchestration               | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)                                                                                          |
| Server Effect services & errors            | [02_effect-services.md](docs/internals/02_effect-services.md)                                                                                                                                     |
| Providers & ACP                            | [03_providers.md](docs/internals/03_providers.md)                                                                                                                                                 |
| Auth, MCP, guest links, assets, security   | [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)                                                                                                       |
| Remote routes, peer links, previews        | [05_remote.md](docs/internals/05_remote.md)                                                                                                                                                       |
| T3 Connect & relay                         | [06_t3-connect.md](docs/internals/06_t3-connect.md)                                                                                                                                               |
| Server updates & crash recovery            | [07_server-updates.md](docs/internals/07_server-updates.md)                                                                                                                                       |
| Telemetry & analytics                      | [08_product-analytics.md](docs/internals/08_product-analytics.md)                                                                                                                                 |
| Client connection & sync runtime           | [09_connection-runtime.md](docs/internals/09_connection-runtime.md)                                                                                                                               |
| Web UI primitives, styles & React Compiler | [10_web-ui.md](docs/internals/10_web-ui.md)                                                                                                                                                       |
| Mobile layout, navigation & dev lifecycle  | [11_mobile-layout.md](docs/internals/11_mobile-layout.md), [12_mobile-navigation.md](docs/internals/12_mobile-navigation.md), [13_mobile-development.md](docs/internals/13_mobile-development.md) |
| Translations & UI copy                     | [14_i18n.md](docs/internals/14_i18n.md)                                                                                                                                                           |
| Writing & reviewing tests                  | [15_testing.md](docs/internals/15_testing.md)                                                                                                                                                     |
| Wire budgets, server metrics & perf        | [16_performance-regressions.md](docs/internals/16_performance-regressions.md)                                                                                                                     |
| Repo & package scripts                     | [17_scripts.md](docs/internals/17_scripts.md)                                                                                                                                                     |
| TritonAI managed Codex & plugins           | [managed-engine-policy.md](docs/internals/managed-engine-policy.md), [managed-plugin-runtime.md](docs/internals/managed-plugin-runtime.md), [integrations.md](docs/integrations.md)               |
| TritonAI desktop identity & releases       | [desktop-release-identity.md](docs/internals/desktop-release-identity.md), [03_release.md](docs/operations/03_release.md)                                                                         |
| Computer use                               | [computer-use.md](docs/internals/computer-use.md)                                                                                                                                                 |
| Secret storage                             | [secret-storage.md](docs/operations/secret-storage.md)                                                                                                                                            |

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (server stays authoritative). Keep raw RPC clients inside `rpc/`.
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers; see [02_effect-services.md](docs/internals/02_effect-services.md).
- `apps/web/src/components/ui` exports own their look (`shadcn/no-restyle` enforces this); see [10_web-ui.md](docs/internals/10_web-ui.md).
- Inferred types over annotations. `any` is the enemy.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show (1–4 lines max; `t3code/no-low-value-comments` enforces this).
- React effects are only for synchronizing with external systems. Derive in render and act in handlers; any remaining effect states its reason via `// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`.
- No continuously repainting animations; they peg the GPU on high-refresh displays.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.

## TritonAI downstream alignment

- Before introducing a broad refactor, compare the affected surface with upstream `pingdotgg/t3code` and explain why any downstream divergence is necessary.
- Accept downstream differences for TritonAI branding, provider and model policy, UCSD integration, local Codex behavior, security, and release control.
- Prefer upstream-compatible extensions; do not duplicate tooling or runtime logic when the upstream shape can be extended cleanly.
- Keep upstream-sync pull requests human-reviewable, and never treat skipped checks or skipped AI review as approval.
- Publish TritonAI Harness before TritonAI Installer. The Installer vendors Harness release assets and must consume a correct public Harness release.
