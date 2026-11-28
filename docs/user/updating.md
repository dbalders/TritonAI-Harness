# Keeping TritonAI Harness Versions in Sync

The TritonAI Harness client and server work best when they use the same version. A mismatch appears
above the message box and in **Settings → Environments**.

## Desktop-managed servers

When the server belongs to an installed TritonAI Harness desktop app, update that app through the
normal TritonAI Installer or desktop update process on the machine running the server. The app keeps
this guidance informational and never starts a second server beside the desktop-owned process.

## Remote and headless servers

Automatic remote replacement is disabled in TritonAI Harness. Upstream servers may advertise
background-service or respawn capabilities, but those paths install upstream T3 Code server artifacts at
the client version. TritonAI product versions are not distributed through that channel, so the
client deliberately ignores those capabilities and does not render or copy an npm update command.

Update a remote server through the same approved UCSD-managed distribution or deployment process
that provisioned it. Finish active agent work and terminal commands first because replacing a server
interrupts its connections.

Dismissing the version warning only hides that reminder for the two displayed versions. It does not
update either side.

## If the desktop app does not start

If the desktop app's server keeps failing at startup, TritonAI Harness shows a window explaining
that it could not start instead of opening the app. If a newer version is available, choose
**Update** to install it. If not, the window points to the last version that started on your
computer. Use **Copy details** to include the error in a bug report. Rerun the
[TritonAI Installer](https://github.com/dbalders/TritonAI-Installer/releases/latest) to repair
the installation.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an
update, crash, or reboot, once TritonAI Harness starts again, supported active threads resume
automatically, and threads waiting on subagents or monitors are woken and told that background
work stopped.

- Threads waiting for your approval, answer, or secret, and threads that are archived, snoozed, or
  marked done, are not resumed automatically.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next
  message.
- Updating from an older database? Read [Threads from older versions](./thread-migration.md).

## Registries and proxies

Each server checks providers installed with npm through its own npm, so the checks use npm's
configured registry, authentication, and proxy settings. Providers installed with Homebrew or pnpm
check through those tools. Configure npm on the server's machine. If that registry cannot be
reached, the update shows as unavailable; TritonAI Harness does not try the public registry
instead. The managed Codex engine follows the version approved in your Harness release.

## Update providers

The UCSD-managed Codex engine updates to the version approved in your Harness release on its own.
After Harness starts, it installs a pending engine update in the background unless a Codex session
is running. If that attempt is skipped or fails, update it from **Settings → Providers**. See
[TritonAI updates](updates.md) for the other update paths.

**Settings → Providers** shows provider updates for the selected environment. **Update all** updates
every outdated provider on every connected environment at once. Hover it to see which providers it
will update. Providers that only offer a manual update command are not included. Running chats
keep using their current CLI until they end; new sessions and model catalogs refresh automatically.
Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.
