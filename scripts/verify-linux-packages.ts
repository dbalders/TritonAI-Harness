#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  resolveDesktopProductName,
  resolveDesktopUpdateChannel,
} from "./build-desktop-artifact.ts";

class LinuxPackageError extends Schema.TaggedError<
  LinuxPackageError,
  { readonly brand: unique symbol }
>()("LinuxPackageError", {
  message: Schema.String,
}) {}

// Both launches must work without the build's plugin configuration or source tree.
const environment = {
  extendEnv: true,
  env: {
    TRITONAI_PLUGIN_CONFIGURATION_JSON: undefined,
    TRITONAI_PLUGIN_COMPOSITION_SOURCE: undefined,
    ELECTRON_RUN_AS_NODE: undefined,
    XDG_CURRENT_DESKTOP: "GNOME",
  },
};

const run = Effect.fn("runLinuxPackageCheck")(function* (
  executable: string,
  args: ReadonlyArray<string>,
  options?: Pick<ChildProcess.CommandOptions, "cwd" | "stdout">,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(executable, args, {
      ...environment,
      stdout: "inherit",
      stderr: "inherit",
      ...options,
    }),
  );
  if (exitCode !== 0) {
    return yield* new LinuxPackageError({ message: `${executable} exited with code ${exitCode}` });
  }
});

// Exercise both release payloads without installing into the runner's /opt or requiring FUSE.
export const verifyLinuxPackages = Effect.fn("verifyLinuxPackages")(function* (version: string) {
  // The launch checks unlock gnome-keyring with the caller's home and runtime directories. On a
  // desktop that is the user's real keyring, so run them only on disposable CI hosts.
  if ((yield* Config.String("CI").pipe(Config.withDefault(""))) !== "true") {
    return yield* new LinuxPackageError({
      message:
        "This check unlocks and writes the caller's gnome-keyring. Run it on a CI runner or in a disposable container with CI=true.",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "linux-packages-" });
  const nightly = resolveDesktopUpdateChannel(version) === "nightly";
  const name = nightly ? "tritonai-harness-nightly" : "tritonai-harness";
  const image = path.resolve(
    "release",
    `TritonAI-Harness-${nightly ? "Nightly-" : ""}x86_64.AppImage`,
  );
  const deb = path.resolve("release", `TritonAI-Harness-${version}-amd64.deb`);
  const app = path.join(scratch, "squashfs-root");
  const unpacked = path.join(scratch, "deb");
  const installed = path.join(unpacked, "opt", resolveDesktopProductName(version));
  const resources = path.join(installed, "resources");

  yield* run(image, ["--appimage-extract"], { cwd: scratch, stdout: "ignore" });
  yield* run("dpkg-deb", ["-x", deb, unpacked]);
  const metadata = yield* spawner.spawn(
    ChildProcess.make("dpkg-deb", ["-W", "--showformat=${Package} ${Architecture}", deb], {
      ...environment,
      stderr: "inherit",
    }),
  );
  const identity = yield* metadata.stdout.pipe(Stream.decodeText(), Stream.mkString);
  if ((yield* metadata.exitCode) !== 0 || identity.trim() !== `${name} amd64`) {
    return yield* new LinuxPackageError({
      message: `Expected ${name} amd64, got ${identity.trim()}`,
    });
  }
  if ((yield* fs.readFileString(path.join(resources, "package-type"))).trim() !== "deb") {
    return yield* new LinuxPackageError({ message: "Missing Debian updater marker" });
  }
  yield* run("cmp", [path.join(app, "resources", "app.asar"), path.join(resources, "app.asar")]);

  for (const executable of [path.join(app, "AppRun"), path.join(installed, name)]) {
    yield* Console.log(`Checking ${executable}`);
    // Unlock the disposable keyring inside the same D-Bus session as Electron.
    yield* run("xvfb-run", [
      "-a",
      "-s",
      "-screen 0 1920x1080x24",
      "dbus-run-session",
      "--",
      "bash",
      "-euo",
      "pipefail",
      "-c",
      'printf "%s" ci-desktop-smoke | gnome-keyring-daemon --unlock --components=secrets\nexec "$@"',
      "--",
      "node",
      "scripts/smoke-desktop-app.ts",
      "--executable",
      executable,
      "--release-version",
      version,
      "--plugin-manifest",
      ".release-input/plugins/manifest.json",
    ]);
  }
  yield* run("node", [
    "scripts/finalize-managed-plugin-proof.ts",
    "--platform",
    "linux",
    "--arch",
    "x64",
    "--artifact",
    deb,
    "--output-dir",
    "release",
  ]);
}, Effect.scoped);

const command = Command.make(
  "verify-linux-packages",
  { version: Argument.String("version") },
  ({ version }) => verifyLinuxPackages(version),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
