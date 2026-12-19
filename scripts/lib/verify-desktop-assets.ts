import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Base64 from "effect/encoding/Base64";
import { parse } from "yaml";

class DesktopAssetError extends Schema.TaggedError<
  DesktopAssetError,
  { readonly brand: unique symbol }
>()("DesktopAssetError", {
  message: Schema.String,
}) {}

const Artifact = Schema.Struct({
  fileName: Schema.String,
  size: Schema.Number,
  sha512: Schema.String,
});
const Manifest = Schema.Struct({
  version: Schema.String,
  files: Schema.Array(
    Schema.Struct({ url: Schema.String, size: Schema.Number, sha512: Schema.String }),
  ),
  path: Schema.String,
  sha512: Schema.String,
});
const LegacyBridgeManifest = Schema.Struct({
  version: Schema.String,
  files: Schema.Array(
    Schema.Struct({ url: Schema.String, size: Schema.Number, sha512: Schema.String }),
  ),
  path: Schema.String,
  sha512: Schema.String,
  releaseName: Schema.String,
});
// Preserve the whole proof when comparing platforms, including future fields.
const Proof = Schema.StructWithRest(
  Schema.Struct({
    kind: Schema.Literal("tritonai-harness-plugin-composition"),
    artifacts: Schema.Array(Artifact),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

const decodeManifest = Schema.decodeUnknownEffect(Manifest);
const decodeLegacyBridgeManifest = Schema.decodeUnknownEffect(LegacyBridgeManifest);
const decodeProof = Schema.decodeUnknownEffect(Schema.fromJsonString(Proof));
const decodeMacReport = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ artifacts: Schema.Array(Artifact) })),
);

const DEFAULT_LEGACY_BRIDGE_MANIFEST_PATH = ".github/release/macos-legacy-bridge-manifest.yml";

function parseStableSemver(version: string): readonly [number, number, number] | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareStableSemver(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return 0;
}

const check = (ok: boolean, message: string) =>
  ok ? Effect.void : Effect.fail(new DesktopAssetError({ message }));

const verify = Effect.fn("verifyDesktopAssets")(function* (
  root: string,
  version: string,
  channel: "latest" | "nightly",
  options?: { readonly legacyBridgeManifestPath?: string | undefined },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Digest.Digest;
  const mac = `TritonAI-Harness-${version}-arm64`;
  const win = `TritonAI-Harness-${version}-x64.exe`;
  const linux = [
    `TritonAI-Harness-${version}-amd64.deb`,
    channel === "nightly"
      ? "TritonAI-Harness-Nightly-x86_64.AppImage"
      : "TritonAI-Harness-x86_64.AppImage",
  ];
  const macFiles = [`${mac}.dmg`, `${mac}.zip`];
  const legacyBridgeManifestPath =
    options?.legacyBridgeManifestPath ??
    path.resolve(import.meta.dirname, "../..", DEFAULT_LEGACY_BRIDGE_MANIFEST_PATH);
  const pinnedLegacyBridgeManifest =
    channel === "latest" && (yield* fs.exists(legacyBridgeManifestPath))
      ? yield* fs.readFileString(legacyBridgeManifestPath)
      : null;
  const manifests =
    channel === "latest"
      ? ([
          ["latest-ucsd-mac.yml", macFiles],
          ...(pinnedLegacyBridgeManifest === null
            ? ([["latest-mac.yml", macFiles]] as const)
            : ([] as const)),
          ["latest.yml", [win]],
          ["latest-linux.yml", linux],
        ] as const)
      : ([
          ["nightly-mac.yml", macFiles],
          ["nightly.yml", [win]],
          ["nightly-linux.yml", linux],
        ] as const);
  const proofs = [
    ["tritonai-plugin-composition-mac-arm64.json", [`${mac}.dmg`]],
    ["tritonai-plugin-composition-win-x64.json", [win]],
    ["tritonai-plugin-composition-linux-x64.json", linux],
  ] as const;
  // AppImage embeds its block map. The Debian updater downloads the whole package.
  const expected = [
    ...[...macFiles, win].flatMap((name) => [name, `${name}.blockmap`]),
    ...linux,
    ...manifests.map(([name]) => name),
    ...(channel === "latest" && pinnedLegacyBridgeManifest !== null ? ["latest-mac.yml"] : []),
    ...proofs.map(([name]) => name),
    ...(channel === "nightly"
      ? ["harness-mac-verification.json", "harness-win-verification.json"]
      : []),
  ].sort();
  yield* check(
    Equal.equals((yield* fs.readDirectory(root)).toSorted(), expected),
    "Release assets must match the exact expected set.",
  );

  // Hash one file at a time. Never open a path supplied by an updater manifest or proof.
  const files = new Map<string, typeof Artifact.Type>();
  const metadata = new Map<string, string>();
  const checksums: string[] = [];
  for (const name of expected) {
    yield* check(path.basename(name) === name, "Release assets must be flat file names.");
    const file = path.join(root, name);
    yield* check((yield* fs.lstat(file)).type === "File", `Missing regular release asset: ${name}`);
    const bytes = yield* fs.readFile(file);
    yield* check(bytes.length > 0, `Empty release asset: ${name}`);
    if (name.endsWith(".json") || name.endsWith(".yml")) {
      metadata.set(name, new TextDecoder().decode(bytes));
    } else if (!name.endsWith(".blockmap")) {
      files.set(name, {
        fileName: name,
        size: bytes.length,
        sha512: Base64.encode(yield* crypto.digest(Digest.sha512, bytes)),
      });
    }
    if (channel === "nightly")
      checksums.push(`${yield* crypto.digestHex(Digest.sha256, bytes)}  ${name}\n`);
  }

  const verifyArtifact = Effect.fn("verifyReleaseArtifact")(function* (
    artifact: typeof Artifact.Type,
  ) {
    const actual = files.get(artifact.fileName);
    yield* check(actual?.size === artifact.size, "Release artifact size differs from metadata.");
    yield* check(
      actual?.sha512 === artifact.sha512,
      "Release artifact checksum differs from metadata.",
    );
  });
  for (const [file, names] of manifests) {
    const yaml = yield* Effect.try({
      try: () => parse(metadata.get(file)!),
      catch: () => new DesktopAssetError({ message: `Invalid updater manifest: ${file}` }),
    });
    const manifest = yield* decodeManifest(yaml);
    yield* check(manifest.version === version, "Updater manifest has the wrong version.");
    yield* check(
      Equal.equals(manifest.files.map((entry) => entry.url).sort(), names.toSorted()),
      "Updater manifest does not reference the required release artifacts.",
    );
    for (const entry of manifest.files) yield* verifyArtifact({ ...entry, fileName: entry.url });
    yield* check(
      names.some((name) => name === manifest.path) &&
        files.get(manifest.path)?.sha512 === manifest.sha512,
      `Invalid primary artifact in ${file}`,
    );
  }
  if (channel === "latest" && pinnedLegacyBridgeManifest !== null) {
    const actualLegacyManifest = metadata.get("latest-mac.yml");
    yield* check(
      actualLegacyManifest === pinnedLegacyBridgeManifest,
      "latest-mac.yml must match the committed legacy bridge manifest byte-for-byte.",
    );
    const yaml = yield* Effect.try({
      try: () => parse(actualLegacyManifest!),
      catch: () => new DesktopAssetError({ message: "Invalid updater manifest: latest-mac.yml" }),
    });
    const manifest = yield* decodeLegacyBridgeManifest(yaml);
    const pinSemver = parseStableSemver(manifest.version);
    const currentSemver = parseStableSemver(version);
    yield* check(
      pinSemver !== null &&
        currentSemver !== null &&
        compareStableSemver(pinSemver, currentSemver) < 0,
      "Pinned latest-mac.yml must target a stable bridge version older than the current release.",
    );
    const expectedZip = `../v${manifest.version}/TritonAI-Harness-${manifest.version}-arm64.zip`;
    const expectedDmg = `../v${manifest.version}/TritonAI-Harness-${manifest.version}-arm64.dmg`;
    const allowedUrls = new Set([expectedZip, expectedDmg]);
    yield* check(
      manifest.files.length > 0 &&
        manifest.files.every(
          (entry) =>
            allowedUrls.has(entry.url) &&
            entry.sha512.trim().length > 0 &&
            Number.isInteger(entry.size) &&
            entry.size > 0,
        ),
      "Pinned latest-mac.yml does not reference valid bridge release artifacts.",
    );
    const zipEntry = manifest.files.find((entry) => entry.url === expectedZip);
    yield* check(
      zipEntry !== undefined &&
        manifest.path === expectedZip &&
        manifest.sha512 === zipEntry.sha512 &&
        manifest.releaseName === `v${manifest.version}`,
      "Invalid primary bridge artifact or releaseName in latest-mac.yml",
    );
  }
  let sharedComposition;
  for (const [file, names] of proofs) {
    const { artifacts, ...composition } = yield* decodeProof(metadata.get(file));
    yield* check(
      Equal.equals(
        artifacts.map((a) => a.fileName),
        names,
      ),
      `Wrong artifacts in ${file}`,
    );
    for (const artifact of artifacts) yield* verifyArtifact(artifact);
    sharedComposition ??= composition;
    yield* check(
      Equal.equals(composition, sharedComposition),
      "Platform plugin compositions differ.",
    );
  }
  const macReport = metadata.get("harness-mac-verification.json");
  if (macReport !== undefined) {
    const { artifacts } = yield* decodeMacReport(macReport);
    yield* check(
      Equal.equals(artifacts.map((a) => a.fileName).sort(), macFiles),
      "Mac verification must cover the DMG and ZIP.",
    );
    for (const artifact of artifacts) yield* verifyArtifact(artifact);
  }
  return {
    macZip: path.join(root, `${mac}.zip`),
    checksums: checksums.join(""),
    macReport,
    windowsReport: metadata.get("harness-win-verification.json"),
  };
});

// The existing Stable and Nightly publication commands share this runtime boundary.
export function verifyDesktopAssets(
  root: string,
  version: string,
  channel: "latest" | "nightly",
  options?: { readonly legacyBridgeManifestPath?: string | undefined },
) {
  return verify(root, version, channel, options).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layerDigest]),
    Effect.runPromise,
  );
}
