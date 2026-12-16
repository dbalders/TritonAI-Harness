// @effect-diagnostics nodeBuiltinImport:off - This isolated CLI validates plugin configuration before the signing job continues.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  createManagedPluginValidationReceipt,
  loadManagedPluginCompositionFromEnvironment,
  PRODUCTION_PLUGIN_CONFIGURATION_ENV,
  readManagedPluginBuildConfiguration,
} from "./lib/managed-plugin-composition.ts";
import { validateManagedPluginBuildConfiguration } from "./build-desktop-artifact.ts";

const input = loadManagedPluginCompositionFromEnvironment();
if (!input) {
  throw new Error("Managed plugin configuration validation requires a composition source.");
}

const serializedConfiguration = process.env[PRODUCTION_PLUGIN_CONFIGURATION_ENV]?.trim() ?? "";
const configuration = readManagedPluginBuildConfiguration(input.composition, process.env);
await validateManagedPluginBuildConfiguration(input.composition, configuration, (plugin) =>
  NodePath.join(input.root, "packages", plugin.id),
);

const receiptIndex = process.argv.indexOf("--receipt");
const receiptPath = receiptIndex >= 0 ? process.argv[receiptIndex + 1]?.trim() : "";
if (!receiptPath) {
  throw new Error("Managed plugin configuration validation requires --receipt <path>.");
}
NodeFS.writeFileSync(
  NodePath.resolve(receiptPath),
  `${JSON.stringify(
    createManagedPluginValidationReceipt(input.composition, serializedConfiguration),
    null,
    2,
  )}\n`,
  { encoding: "utf8", flag: "wx" },
);
