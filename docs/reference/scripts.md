# Scripts

- `vp run dev` — Starts contracts, server, and web in watch mode.
- `vp run dev --share` — Also publishes the web port over HTTPS on this machine's tailnet. The startup pairing URL is built against the shared origin, and the mapping is removed on exit.
- `vp run dev:server` — Starts just the WebSocket server. The server process runs on Bun (`@effect/platform-bun` + `BunPtyAdapter`), but task running uses `vp run`.
- `vp run dev:web` — Starts just the Vite dev server for the web app.
- Dev commands run from a linked **git worktree** default to that worktree's gitignored `.t3`, even when `T3CODE_HOME` is set, storing state in `<worktree>/.t3/userdata`. Pass `--home-dir <path>` to choose another isolated directory explicitly. Submodules are not worktrees and keep the normal precedence.
- From the **main checkout**, dev commands implicitly use `~/.t3/dev`, keeping development state separate from `~/.t3/userdata`. An explicit `--home-dir <path>` stores state under `<path>/userdata`; the base directory remains available for caches, worktrees, and other shared data.
- Web dev commands do not auto-open a browser. Open the one-time pairing URL printed by the server so the first browser navigation is authenticated. Set `T3CODE_NO_BROWSER=0` only when interactive auto-open is intentional.
- Pass dev-runner flags directly after the root task name, for example:
  `vp run dev --home-dir /tmp/t3code-dev`
- `vp run start` — Runs the production server (serves built web app as static files).
- `vp run build` — Builds contracts, web app, and server.
- `vp run typecheck` — Strict TypeScript checks for all packages.
- `vp run test` — Runs workspace tests.
- `node apps/server/scripts/t3-sqlite-state.ts <query|exec> --base-dir <path> ...` — Inspects or seeds an isolated T3 SQLite database; writes create a private backup first.
- `vp run dist:desktop:artifact -- --platform <mac|linux|win> --target <target> --arch <arch>` — Builds a desktop artifact for a specific platform/target/arch.
- `vp run dist:desktop:dmg` — Builds a shareable macOS `.dmg` into `./release`.
- `vp run dist:desktop:dmg:x64` — Builds an Intel macOS `.dmg`.
- `vp run dist:desktop:linux --mock-updates` — Builds an x64 AppImage and Debian package in
  `./release-mock/` for local testing. For Stable or Nightly builds, omit `--mock-updates` and set
  `T3CODE_DESKTOP_UPDATE_REPOSITORY=owner/repo` or `GITHUB_REPOSITORY` to configure the update feed.
  Those builds default to `./release/`.
- `vp run dist:desktop:win` — Builds a Windows NSIS installer into `./release`.
- `vp run dist:desktop:plugins:finalize -- --platform <mac|win|linux> --arch <arch> --artifact <path> --output-dir release` — Binds a staged managed-plugin composition to the final packages.
  For Linux x64, pass the `.deb` path and keep the matching AppImage beside it. The proof covers both files.
- `node scripts/validate-managed-plugin-configuration.ts --receipt <path>` — Executes pinned provider
  configuration validation and writes a receipt binding the composition and exact configuration.
  Release automation runs this only in its dedicated credential-free job. The internal
  `--plugin-configuration-prevalidated --plugin-validation-receipt <path>` artifact-build flags are
  reserved for the dependent fresh-runner build job; local builds validate providers normally and
  must not bypass that check.

## Managed plugin release proofs

When `TRITONAI_PLUGIN_COMPOSITION_SOURCE` selects a production composition, complete every operation
that can mutate the DMG or EXE—including external signing, notarization, and stapling—before running
the finalizer. It emits distinct platform/architecture proof assets that the Installer verifies
against the final distributable bytes. Never mutate an artifact after its proof is emitted.

## Desktop `.dmg` packaging notes

- Default build is unsigned/not notarized for local sharing.
- The DMG build uses `assets/prod/black-macos-1024.png` as the production app icon source.
- Electron Builder assembles the app, signs it when the build has signing/notarization configured,
  and produces the ZIP used by macOS updates. The
  TritonAI wrapper then stages that exact app with `ditto --noextattr --noqtn` and creates the DMG
  with Apple's `hdiutil -srcfolder` path. This intentionally avoids Electron Builder's mounted-volume
  `dmgbuild` copy step, which can fail with `Operation not permitted` despite a valid signed app.
- Desktop production windows load the bundled UI from `t3code://app/index.html` (not a `127.0.0.1` document URL).

- Desktop packaging includes `apps/server/dist` (the `t3` backend) and starts it on loopback with an auth token for WebSocket/API traffic.
- Your tester can still open it on macOS by right-clicking the app and choosing **Open** on first launch.
- To keep staging files for debugging package contents, run: `vp run dist:desktop:dmg -- --keep-stage`
- To require code-signing/notarization, add `--signed`. Windows signed builds must have every Azure
  Trusted Signing input and must pass Authenticode verification before the build returns success.
- Signed macOS builds also require `T3CODE_APPLE_TEAM_ID` and
  `T3CODE_MACOS_PROVISIONING_PROFILE`. The passkey RP domain is derived from
  `T3CODE_CLERK_PUBLISHABLE_KEY` unless `T3CODE_CLERK_PASSKEY_RP_DOMAINS` overrides it.
- Windows `--signed` uses Azure Trusted Signing and expects:
  `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`,
  `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`.
- Azure authentication env vars are also required (for example service principal with secret):
  `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`.

## Browser development

`dev` and `dev:web` leave `VITE_HTTP_URL` and `VITE_WS_URL` unset so the browser resolves the backend from `window.location.origin`. Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known` to the server, allowing the same bundle to work from localhost or a tailnet hostname.

Worktrees derive a preferred port offset from their path. The runner shifts both ports together when either is occupied or the web port is blocked by browsers, so treat the `[dev-runner]` output as authoritative.

## Running multiple dev instances

Set `T3CODE_DEV_INSTANCE` to any value to deterministically shift all dev ports together.

- Default ports: server `13773`, web `5733`
- Shifted ports: `base + offset` (offset is hashed from `T3CODE_DEV_INSTANCE`)
- Example: `T3CODE_DEV_INSTANCE=branch-a vp run dev:desktop`

If you want full control instead of hashing, set `T3CODE_PORT_OFFSET` to a numeric offset.
