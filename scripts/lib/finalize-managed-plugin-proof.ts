// @effect-diagnostics nodeBuiltinImport:off,preferSchemaOverJson:off - This validates a build-owned intermediate before binding final artifact bytes.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  bindManagedPluginCompositionToArtifacts,
  isAcceptedPluginRepository,
  MANAGED_PLUGIN_COMPOSITION_KIND,
  MANAGED_PLUGIN_COMPOSITION_VERSION,
  managedPluginProofFileName,
  managedPluginProofInputFileName,
  type ManagedPluginComposition,
} from "./managed-plugin-composition.ts";

export async function finalizeManagedPluginProof(options: {
  readonly platform: "mac" | "win" | "linux";
  readonly arch: string;
  readonly artifactPath: string;
  readonly outputDir: string;
}): Promise<string> {
  const extension = { mac: ".dmg", win: ".exe", linux: ".deb" }[options.platform];
  const artifactPath = NodePath.resolve(options.artifactPath);
  const artifactName = NodePath.basename(artifactPath);
  const suffix =
    options.platform === "linux" && options.arch === "x64"
      ? "-amd64.deb"
      : `-${options.arch}${extension}`;
  if (!artifactName.endsWith(suffix)) {
    throw new Error(
      `Final ${options.platform}/${options.arch} artifact name is invalid: ${artifactName}.`,
    );
  }
  const outputDir = NodePath.resolve(options.outputDir);
  const inputPath = NodePath.join(
    outputDir,
    managedPluginProofInputFileName(options.platform, options.arch),
  );
  const outputPath = NodePath.join(
    outputDir,
    managedPluginProofFileName(options.platform, options.arch),
  );
  const composition = JSON.parse(
    await NodeFSP.readFile(inputPath, "utf8"),
  ) as ManagedPluginComposition;
  if (
    composition.version !== MANAGED_PLUGIN_COMPOSITION_VERSION ||
    composition.kind !== MANAGED_PLUGIN_COMPOSITION_KIND ||
    !isAcceptedPluginRepository(composition.source?.repository) ||
    !Array.isArray(composition.packages) ||
    composition.packages.length === 0
  ) {
    throw new Error("Managed plugin proof input has an unsupported contract or provenance.");
  }
  const artifacts = [artifactPath];
  if (options.platform === "linux") {
    const imageArch = options.arch === "x64" ? "x86_64" : options.arch;
    const channel = artifactName.includes("-nightly.") ? "Nightly-" : "";
    artifacts.push(
      NodePath.join(
        NodePath.dirname(artifactPath),
        `TritonAI-Harness-${channel}${imageArch}.AppImage`,
      ),
    );
  }
  const proof = await bindManagedPluginCompositionToArtifacts(composition, artifacts);
  const temporary = `${outputPath}.${process.pid}.tmp`;
  await NodeFSP.writeFile(temporary, `${JSON.stringify(proof, null, 2)}\n`, { flag: "wx" });
  await NodeFSP.rename(temporary, outputPath);
  await NodeFSP.rm(inputPath);
  return outputPath;
}
