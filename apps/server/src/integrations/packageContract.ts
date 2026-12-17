import { type IntegrationManifest, validateIntegrationManifest } from "./manifest.ts";
import {
  integrationToolJsonSchema,
  prepareIntegrationToolInput,
  type IntegrationProviderTool,
} from "./IntegrationTool.ts";

interface IntegrationPackageContractProvider {
  readonly id: string;
  readonly tools: ReadonlyArray<IntegrationProviderTool>;
  readonly status?: unknown;
  readonly invoke?: unknown;
  readonly connect?: unknown;
  readonly completeHostedSignIn?: unknown;
  readonly prepare?: unknown;
  readonly poll?: unknown;
  readonly disconnect?: unknown;
}

interface IntegrationPackageContractInput {
  readonly manifest: IntegrationManifest;
  readonly provider?: IntegrationPackageContractProvider;
  readonly sourceRoot?: string;
  readonly bundledFiles?: Readonly<Record<string, string | Uint8Array>>;
}

export function codexDynamicIntegrationToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/gu, "_");
}

function hasProviderConnectionLifecycle(
  provider: IntegrationPackageContractProvider | undefined,
): boolean {
  return Boolean(
    provider && typeof provider.connect === "function" && typeof provider.disconnect === "function",
  );
}

/**
 * Validates the single-package contract shared by built-in plugin admission and
 * `RegistryRuntime` registration so a malformed built-in package fails inside
 * per-plugin isolation instead of aborting registry startup.
 */
export function validateIntegrationPackageContract(
  integration: IntegrationPackageContractInput,
): IntegrationManifest {
  const manifest = validateIntegrationManifest(integration.manifest);
  if (integration.sourceRoot !== undefined && integration.bundledFiles !== undefined) {
    throw new Error(`Integration ${manifest.id} cannot declare two package sources.`);
  }
  if (manifest.provider === undefined && integration.provider !== undefined) {
    throw new Error(`Integration ${manifest.id} supplies an undeclared provider.`);
  }
  if (manifest.provider !== undefined && integration.provider === undefined) {
    throw new Error(
      `Integration ${manifest.id} declares provider ${manifest.provider} but none was supplied.`,
    );
  }
  if (manifest.provider !== undefined && manifest.provider !== integration.provider?.id) {
    throw new Error(
      `Manifest provider ${manifest.provider} does not match ${integration.provider?.id}.`,
    );
  }
  const provider = integration.provider;
  if (provider) {
    if (typeof provider.status !== "function" || typeof provider.invoke !== "function") {
      throw new Error(`Provider ${provider.id} must implement status and invoke.`);
    }
    const hasConnect = typeof provider.connect === "function";
    const hasPoll = typeof provider.poll === "function";
    const hasDisconnect = typeof provider.disconnect === "function";
    if (
      provider.completeHostedSignIn !== undefined &&
      (typeof provider.completeHostedSignIn !== "function" ||
        typeof provider.prepare !== "function" ||
        !hasConnect ||
        !hasDisconnect)
    ) {
      throw new Error(`Provider ${provider.id} needs a complete hosted sign-in lifecycle.`);
    }
    if ((hasConnect || hasPoll || hasDisconnect) && (!hasConnect || !hasDisconnect)) {
      throw new Error(
        `Provider ${provider.id} must implement connect and disconnect together; polling is optional.`,
      );
    }
    if (
      manifest.tools.some(({ effect }) => effect === "write") &&
      !hasProviderConnectionLifecycle(provider)
    ) {
      throw new Error(
        `Provider ${provider.id} must implement connect and disconnect to offer write tools.`,
      );
    }
    if (
      manifest.capabilities.some(({ access }) => access === "authorization") &&
      !hasProviderConnectionLifecycle(provider)
    ) {
      throw new Error(
        `Provider ${provider.id} must implement connect and disconnect for provider-authorized capabilities.`,
      );
    }
  }
  const dynamicToolNames = new Map(
    manifest.tools.map(({ name }) => [codexDynamicIntegrationToolName(name), name] as const),
  );
  if (dynamicToolNames.size !== manifest.tools.length) {
    throw new Error("Integration " + manifest.id + " has colliding Codex function names.");
  }
  const manifestToolNames = new Set(manifest.tools.map(({ name }) => name));
  if (provider && !Array.isArray(provider.tools)) {
    throw new Error(`Provider ${provider.id} tool definitions do not match its manifest.`);
  }
  const providerTools = provider?.tools ?? [];
  const providerToolNames = new Set(providerTools.map(({ name }) => name));
  if (
    providerTools.length !== providerToolNames.size ||
    manifestToolNames.size !== providerToolNames.size ||
    [...manifestToolNames].some((name) => !providerToolNames.has(name))
  ) {
    throw new Error(
      `Provider ${provider?.id ?? "none"} tool definitions do not match its manifest.`,
    );
  }
  for (const definition of providerTools) {
    // Compile externally supplied schemas at registration so an incompatible host runtime
    // fails before any plugin tool is advertised.
    prepareIntegrationToolInput(definition);
    const inputSchema = integrationToolJsonSchema(definition);
    const manifestTool = manifest.tools.find(({ name }) => name === definition.name)!;
    if (
      typeof definition.description !== "string" ||
      !definition.description.trim() ||
      typeof definition.readOnly !== "boolean" ||
      typeof definition.openWorld !== "boolean" ||
      (definition.destructive !== undefined && typeof definition.destructive !== "boolean") ||
      (definition.idempotent !== undefined && typeof definition.idempotent !== "boolean") ||
      inputSchema.type !== "object"
    ) {
      throw new Error(`Integration tool ${definition.name} has an invalid provider contract.`);
    }
    if ((manifestTool.effect !== "write") !== definition.readOnly) {
      throw new Error(
        `Integration tool ${definition.name} effect does not match its provider safety contract.`,
      );
    }
  }
  return manifest;
}
