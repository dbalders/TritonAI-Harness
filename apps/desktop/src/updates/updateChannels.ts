import type { DesktopUpdateChannel } from "@t3tools/contracts";

// Preview builds share nightly branding but ship without an update feed.
const PRERELEASE_VERSION_PATTERN = /^[^-+]+-(?:nightly|preview)\.\d{8}\.\d+$/;

/**
 * macOS Stable builds starting with the signing-team bridge read a separate manifest
 * (`latest-ucsd-mac.yml`) so `latest-mac.yml` can stay pinned to the personally-signed bridge
 * release for pre-bridge installs after signing moves to UC San Diego.
 */
const MAC_STABLE_UPDATER_CHANNEL = "latest-ucsd";

export function isNightlyDesktopVersion(version: string): boolean {
  return PRERELEASE_VERSION_PATTERN.test(version);
}

export function resolveAutoUpdaterChannel(
  channel: DesktopUpdateChannel,
  platform: NodeJS.Platform,
): string {
  return platform === "darwin" && channel === "latest" ? MAC_STABLE_UPDATER_CHANNEL : channel;
}
