// @effect-diagnostics nodeBuiltinImport:off - test fixture creates an isolated temp directory for RegistryRuntime.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, expect, it } from "@effect/vitest";
import { ThreadId, type IntegrationManifest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  RegistryRuntime,
  type IntegrationPackage,
  type IntegrationProvider,
  type IntegrationProviderStatus,
} from "./IntegrationRegistry.ts";
import { EmptyIntegrationToolInput } from "./IntegrationTool.ts";
import {
  awaitRegistryToolAvailability,
  gateIntegrationToolAvailability,
  invokeGatedIntegrationTool,
  isToolDisclosable,
  registryToolAvailability,
} from "./IntegrationToolGate.ts";

const threadId = ThreadId.make("thread-tool-gate");

const dualCapabilityManifest: IntegrationManifest = {
  apiVersion: "tritonai.harness/v2",
  kind: "IntegrationPlugin",
  manifestVersion: 2,
  id: "test-dual",
  name: "Test Dual",
  description: "Fixture provider with one granted and one ungranted capability.",
  version: "1.0.0",
  provider: "test-dual-provider",
  capabilities: [
    {
      id: "records.read",
      displayName: "Read records",
      description: "Read records.",
      access: "default",
    },
    {
      id: "events.read",
      displayName: "Read events",
      description: "Read events.",
      access: "default",
    },
  ],
  skills: [],
  tools: [
    {
      name: "test.records.list",
      displayName: "List records",
      description: "List records.",
      capabilities: ["records.read"],
      effect: "read",
    },
    {
      name: "test.events.list",
      displayName: "List events",
      description: "List events.",
      capabilities: ["events.read"],
      effect: "read",
    },
  ],
};

function makeDualProvider(input: {
  readonly status: IntegrationProviderStatus;
  readonly onPrepare: () => Promise<void>;
}): IntegrationProvider {
  return {
    id: "test-dual-provider",
    prepare: input.onPrepare,
    status: async () => input.status,
    connect: async () => ({
      kind: "device_code",
      flowId: "flow-1",
      verificationUri: "https://fixture.invalid/device",
      verificationUriComplete: null,
      userCode: "ABCD-EFGH",
      message: "Sign in.",
      expiresAt: "2100-01-01T00:00:00.000Z",
      intervalSeconds: 1,
    }),
    disconnect: async () => undefined,
    tools: [
      {
        name: "test.records.list",
        description: "List records.",
        input: EmptyIntegrationToolInput,
        readOnly: true,
        openWorld: false,
      },
      {
        name: "test.events.list",
        description: "List events.",
        input: EmptyIntegrationToolInput,
        readOnly: true,
        openWorld: false,
      },
    ],
    invoke: async (toolName) => ({ toolName }),
  };
}

describe("IntegrationToolGate", () => {
  it.effect(
    "waits out transient availability, catches throwing probes, and traces invalid results",
    () =>
      Effect.gen(function* () {
        const transient = {
          available: false,
          canonicalName: "fixture.read",
          reason: "connection_changing",
          detail: "Fixture is refreshing its connection. Try again shortly.",
          transient: true,
        } as const;

        const admitted = yield* gateIntegrationToolAvailability({
          transport: "mcp",
          threadId,
          toolName: "fixture.read",
          checkAvailability: () => transient,
          awaitAvailability: async () => ({ available: true, canonicalName: "fixture.read" }),
        });
        assert.deepEqual(admitted, {
          available: true,
          canonicalName: "fixture.read",
          waited: true,
        });

        const throwingGate = yield* gateIntegrationToolAvailability({
          transport: "codex-dynamic",
          threadId,
          toolName: "fixture_read",
          checkAvailability: () => {
            throw new Error("probe boom");
          },
        });
        assert.isFalse(throwingGate.available);
        if (!throwingGate.available) {
          assert.equal(throwingGate.code, "integration_tool_unavailable");
          assert.include(throwingGate.text, "availability_check_failed");
        }

        const invalidResult = yield* invokeGatedIntegrationTool({
          transport: "mcp",
          threadId,
          toolName: "fixture.read",
          canonicalName: "fixture.read",
          invoke: async () => ({ count: BigInt(1) }),
        });
        assert.isFalse(invalidResult.ok);
        if (!invalidResult.ok) {
          assert.equal(invalidResult.failure.code, "integration_tool_failed");
          assert.equal(invalidResult.failure.text, "The tool returned an invalid result.");
        }
      }),
  );

  it("keeps only previously granted tools disclosable during a provider refresh", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-tool-gate-"));
    let markPrepareStarted!: () => void;
    const prepareStarted = new Promise<void>((resolve) => {
      markPrepareStarted = resolve;
    });
    let releasePrepare!: () => void;
    const prepareReleased = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    let blockPrepare = false;
    const provider = makeDualProvider({
      status: {
        state: "connected",
        accountLabel: "Fixture",
        grantedCapabilities: ["records.read"],
        message: null,
      },
      onPrepare: async () => {
        if (!blockPrepare) return;
        blockPrepare = false;
        markPrepareStarted();
        await prepareReleased;
      },
    });
    const pkg: IntegrationPackage = {
      manifest: dualCapabilityManifest,
      provider,
    };
    const registry = new RegistryRuntime(root, [pkg]);
    try {
      await registry.install(dualCapabilityManifest.id);
      await registry.list();
      expect(registryToolAvailability(registry, "test.records.list")).toEqual({
        available: true,
        canonicalName: "test.records.list",
      });
      expect(registryToolAvailability(registry, "test.events.list")).toMatchObject({
        available: false,
        canonicalName: "test.events.list",
        reason: "capability_not_granted",
      });

      blockPrepare = true;
      const invocation = registry.invokeTool("test.records.list", {});
      await prepareStarted;

      const grantedDuringRefresh = registryToolAvailability(registry, "test.records.list");
      const ungrantedDuringRefresh = registryToolAvailability(registry, "test.events.list");
      expect(grantedDuringRefresh).toMatchObject({
        available: false,
        reason: "connection_changing",
        transient: true,
        disclosable: true,
      });
      expect(ungrantedDuringRefresh).toMatchObject({
        available: false,
        reason: "connection_changing",
        transient: true,
      });
      assert.isTrue(isToolDisclosable(grantedDuringRefresh));
      assert.isFalse(isToolDisclosable(ungrantedDuringRefresh));

      const signal = new AbortController().signal;
      const waitedGranted = awaitRegistryToolAvailability(registry, "test.records.list", {
        signal,
      });
      const waitedUngranted = awaitRegistryToolAvailability(registry, "test.events.list", {
        signal,
      });
      releasePrepare();

      await expect(waitedGranted).resolves.toEqual({
        available: true,
        canonicalName: "test.records.list",
      });
      await expect(waitedUngranted).resolves.toMatchObject({
        available: false,
        canonicalName: "test.events.list",
        reason: "capability_not_granted",
      });
      await expect(invocation).resolves.toEqual({ toolName: "test.records.list" });
    } finally {
      await registry.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
