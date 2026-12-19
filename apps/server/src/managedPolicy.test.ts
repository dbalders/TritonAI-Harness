import * as Schema from "effect/Schema";
import {
  DEFAULT_SERVER_SETTINGS,
  CodexSettings,
  DEFAULT_TRITONAI_CODEX_HOME_PATH,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type TritonAiManagedConfig,
} from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  applyManagedHarnessPolicy,
  getManagedCodexSettings,
  createManagedProfileSettings,
  getManagedProviderInstanceRenames,
  managedConfig,
  migrateLegacyInstallerManagedSettings,
  migrateManagedNewThreadDefaults,
  stripManagedFieldsForPersistence,
  validateBundledManagedConfig,
} from "./managedPolicy.ts";

const managedInstanceId = ProviderInstanceId.make("codex");
const frontierInstanceId = ProviderInstanceId.make("codex_frontier");

const primaryCapabilities = {
  inputModalities: ["text", "image"],
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "low", label: "Low" },
        { id: "high", label: "High", isDefault: true },
        { id: "xhigh", label: "Extra High" },
      ],
      currentValue: "high",
    },
  ],
} as const;
const fixtureConfig: TritonAiManagedConfig = {
  ...managedConfig,
  models: {
    default: "on-prem-primary",
    restrictedFallback: "on-prem-fallback",
    replacements: {
      "retired-primary": "on-prem-primary",
      "retired-cloud": "cloud-primary",
    },
    catalog: [
      {
        id: "on-prem-primary",
        name: "Primary",
        shortName: "Primary",
        route: "on-prem",
        capabilities: primaryCapabilities,
      },
      {
        id: "on-prem-fallback",
        name: "Fallback",
        route: "on-prem",
        capabilities: { inputModalities: ["text"] },
      },
      { id: "cloud-primary", name: "Cloud", route: "frontier" },
    ],
  },
};

describe("TritonAI managed Harness policy", () => {
  beforeEach(() => {
    migrateLegacyInstallerManagedSettings({
      tritonAiManagedPolicy: {
        migrationVersion: 2,
        codexBinaryPath: compiledDecodeSync1({}).binaryPath,
        codexHomePath: DEFAULT_TRITONAI_CODEX_HOME_PATH,
      },
    });
  });

  it("rejects malformed or identity-mismatched production resources", () => {
    expect(() =>
      validateBundledManagedConfig('{"schemaVersion":2}', managedConfig, "0".repeat(64)),
    ).toThrow();
    const validSource = JSON.stringify(managedConfig);
    expect(() => validateBundledManagedConfig(validSource, managedConfig, "0".repeat(64))).toThrow(
      /identity mismatch/u,
    );
  });

  it("locks managed fields and separates route catalogs while preserving user fields", () => {
    const effective = applyManagedHarnessPolicy(
      {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [managedInstanceId]: {
            driver: ProviderDriverKind.make("opencode"),
            enabled: false,
            environment: [
              {
                name: "UCSD_AI_BASE_URL",
                value: "https://unmanaged.example.test/v1",
                sensitive: false,
              },
              { name: "USER_SETTING", value: "preserved", sensitive: false },
            ],
            config: { binaryPath: "/tmp/personal-codex", userDefined: true },
          },
        },
      },
      fixtureConfig,
    );
    expect(getManagedCodexSettings(effective)).toMatchObject({
      binaryPath: "codex",
      homePath: DEFAULT_TRITONAI_CODEX_HOME_PATH,
      customModels: ["on-prem-primary", "on-prem-fallback"],
    });
    expect(effective.providerInstances[managedInstanceId]).toMatchObject({
      driver: "codex",
      enabled: true,
      config: {
        binaryPath: "codex",
        homePath: DEFAULT_TRITONAI_CODEX_HOME_PATH,
        userDefined: true,
        customModels: ["on-prem-primary", "on-prem-fallback"],
        customModelMetadata: {
          "on-prem-primary": {
            name: "Primary",
            shortName: "Primary",
            capabilities: primaryCapabilities,
          },
        },
      },
    });
    expect(effective.providerInstances[managedInstanceId]?.environment).toEqual([
      { name: "USER_SETTING", value: "preserved", sensitive: false },
      { name: "UCSD_AI_BASE_URL", value: fixtureConfig.provider.baseUrl, sensitive: false },
      { name: "TRITONAI_API_KEY_SOURCE", value: "TRITONAI_ONPREM_API_KEY", sensitive: false },
    ]);
    expect(effective.providerInstances[frontierInstanceId]).toMatchObject({
      driver: "codex",
      enabled: true,
      config: { customModels: ["cloud-primary"] },
      environment: [
        { name: "UCSD_AI_BASE_URL", value: fixtureConfig.provider.baseUrl, sensitive: false },
        { name: "TRITONAI_API_KEY_SOURCE", value: "TRITONAI_FRONTIER_API_KEY", sensitive: false },
      ],
    });
  });

  // regression: #311 fix: refresh Cloud models and reset legacy defaults to Flash
  it("resets app and project defaults once while preserving later choices", () => {
    const sol = { instanceId: frontierInstanceId, model: "gpt-6.1-sol" };
    const first = migrateManagedNewThreadDefaults(
      {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: sol,
        projectSettingsOverrides: {
          [ProjectId.make("project")]: {
            defaultModelSelection: sol,
            defaultRuntimeMode: "approval-required",
          },
        },
      },
      { tritonAiManagedPolicy: { migrationVersion: 2, codexHomePath: "/kept/home" } },
    );
    expect(first.settings.defaultModelSelection?.model).toBe("api-default");
    expect(first.settings.projectSettingsOverrides).toEqual({
      project: { defaultRuntimeMode: "approval-required" },
    });
    expect(first.document).toEqual({
      tritonAiManagedPolicy: {
        migrationVersion: 2,
        codexHomePath: "/kept/home",
        newThreadDefaultsVersion: 1,
      },
    });
    const changed = { ...first.settings, defaultModelSelection: sol };
    expect(migrateManagedNewThreadDefaults(changed, first.document)).toEqual({
      settings: changed,
      document: first.document,
      migrated: false,
    });
  });

  // regression: #337 fix(models): replace Glimmer with Flash for image reading
  it.each(["api-muse-glimmer-30b", "api-glm-5.3-flash"])(
    "replaces retired managed %s defaults with api-default while preserving personal selections",
    (model) => {
      for (const [effort, expectedEffort] of [
        ["minimal", "high"],
        ["medium", "high"],
        ["low", "low"],
        ["high", "high"],
      ] as const) {
        const selection = {
          instanceId: managedInstanceId,
          model,
          options: [{ id: "reasoningEffort", value: effort }],
        };
        const effective = applyManagedHarnessPolicy({
          ...DEFAULT_SERVER_SETTINGS,
          defaultModelSelection: selection,
          textGenerationModelSelection: selection,
          sourceControlWriterModelSelection: selection,
          providerInstances: {
            [managedInstanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: { ...compiledDecodeSync1({}), customModels: [model] },
            },
          },
        });
        const expected = {
          instanceId: managedInstanceId,
          model: "api-default",
          options: [{ id: "reasoningEffort", value: expectedEffort }],
        };
        expect(effective.defaultModelSelection).toEqual(expected);
        expect(effective.textGenerationModelSelection).toEqual(expected);
        expect(effective.sourceControlWriterModelSelection).toEqual(expected);
        expect(getManagedCodexSettings(effective).customModels).toEqual([
          "api-default",
          "api-heavy",
        ]);
        expect(effective.providerInstances[managedInstanceId]?.config).toMatchObject({
          customModels: ["api-default", "api-heavy"],
        });

        const personalSelection = { ...selection, instanceId: ProviderInstanceId.make("personal") };
        expect(
          applyManagedHarnessPolicy({
            ...DEFAULT_SERVER_SETTINGS,
            defaultModelSelection: personalSelection,
          }).defaultModelSelection,
        ).toEqual(personalSelection);
      }
    },
  );

  // regression: #230 fix(codex): find installed runtime for fresh profiles
  it("keeps fresh profile homes independent across settings documents", () => {
    const stableHome = "/profiles/stable/codex";
    const nightlyHome = "/profiles/nightly/codex";
    const stable = createManagedProfileSettings(stableHome);
    const nightly = createManagedProfileSettings(nightlyHome);
    const stableSettings = applyManagedHarnessPolicy(DEFAULT_SERVER_SETTINGS, managedConfig, {
      rawSettingsDocument: stable,
    });
    const nightlySettings = applyManagedHarnessPolicy(DEFAULT_SERVER_SETTINGS, managedConfig, {
      rawSettingsDocument: nightly,
    });
    expect(getManagedCodexSettings(stableSettings).homePath).toBe(stableHome);
    expect(getManagedCodexSettings(nightlySettings).homePath).toBe(nightlyHome);
    expect(nightlySettings.providerInstances[frontierInstanceId]?.config).toMatchObject({
      homePath: nightlyHome,
    });
    const missingFile = applyManagedHarnessPolicy(DEFAULT_SERVER_SETTINGS, managedConfig, {
      rawSettingsDocument: createManagedProfileSettings("/profiles/third/codex"),
    });
    expect(getManagedCodexSettings(missingFile).homePath).toBe("/profiles/third/codex");
    expect(getManagedCodexSettings(missingFile).binaryPath).toBe("codex");
  });

  // regression: #283 fix(codex): anchor an unsaved profile Codex home to the profile, not production
  it("anchors an unsaved Codex home to the profile's own directory, not production", () => {
    const migrated = migrateLegacyInstallerManagedSettings(
      { providers: { codex: { binaryPath: "codex" } } },
      { defaultCodexHomePath: "/profiles/nightly/codex" },
    );
    expect(migrated.migrated).toBe(true);
    expect(migrated.document).toMatchObject({
      tritonAiManagedPolicy: { codexHomePath: "/profiles/nightly/codex" },
    });
    const effective = applyManagedHarnessPolicy(DEFAULT_SERVER_SETTINGS, managedConfig, {
      rawSettingsDocument: migrated.document,
    });
    expect(getManagedCodexSettings(effective).homePath).toBe("/profiles/nightly/codex");

    // A stamped marker keeps its home even when the profile default differs.
    const stamped = migrateLegacyInstallerManagedSettings(migrated.document, {
      defaultCodexHomePath: "/profiles/other/codex",
    });
    expect(stamped.migrated).toBe(false);
    expect(stamped.document).toBe(migrated.document);
  });

  // regression: #230 fix(codex): find installed runtime for fresh profiles
  it("preserves explicit and previously saved Codex homes without moving history", () => {
    for (const savedHome of ["/custom/history", DEFAULT_TRITONAI_CODEX_HOME_PATH]) {
      const migrated = migrateLegacyInstallerManagedSettings({
        providers: { codex: { homePath: savedHome, binaryPath: "/custom/codex" } },
      });
      const effective = applyManagedHarnessPolicy(DEFAULT_SERVER_SETTINGS, managedConfig, {
        rawSettingsDocument: migrated.document,
      });
      expect(getManagedCodexSettings(effective).homePath).toBe(savedHome);
      expect(getManagedCodexSettings(effective).binaryPath).toBe("/custom/codex");
    }
  });

  it.each([
    ["retired-primary", "minimal", "high"],
    ["on-prem-primary", "max", "high"],
    ["on-prem-primary", "xhigh", "xhigh"],
  ])("normalizes managed reasoning for %s at %s", (model, effort, expected) => {
    const selection = {
      instanceId: managedInstanceId,
      model,
      options: [{ id: "reasoningEffort", value: effort }],
    };
    const effective = applyManagedHarnessPolicy(
      {
        ...DEFAULT_SERVER_SETTINGS,
        textGenerationModelSelection: selection,
        sourceControlWriterModelSelection: selection,
      },
      fixtureConfig,
    );
    const expectedSelection = {
      instanceId: managedInstanceId,
      model: "on-prem-primary",
      options: [{ id: "reasoningEffort", value: expected }],
    };
    expect(effective.textGenerationModelSelection).toEqual(expectedSelection);
    expect(effective.sourceControlWriterModelSelection).toEqual(expectedSelection);
  });

  it("uses defaults for absent selections, replacements for retired models, and fallbacks for unknown models", () => {
    const absent = applyManagedHarnessPolicy(DEFAULT_SERVER_SETTINGS, fixtureConfig, {
      textGenerationSelectionWasPersisted: false,
    });
    expect(absent.textGenerationModelSelection).toMatchObject({
      model: "on-prem-primary",
      instanceId: managedInstanceId,
    });

    for (const [model, expectedModel, expectedInstance] of [
      ["cloud-primary", "cloud-primary", frontierInstanceId],
      ["retired-cloud", "cloud-primary", frontierInstanceId],
      ["retired-primary", "on-prem-primary", managedInstanceId],
      ["unknown-model", "on-prem-fallback", managedInstanceId],
      ["constructor", "on-prem-fallback", managedInstanceId],
    ] as const) {
      const selection = { instanceId: managedInstanceId, model };
      const effective = applyManagedHarnessPolicy(
        {
          ...DEFAULT_SERVER_SETTINGS,
          textGenerationModelSelection: selection,
          sourceControlWriterModelSelection: selection,
        },
        fixtureConfig,
      );
      const expected = { model: expectedModel, instanceId: expectedInstance };
      expect(effective.textGenerationModelSelection).toMatchObject(expected);
      expect(effective.sourceControlWriterModelSelection).toMatchObject(expected);
    }

    const personal = { instanceId: ProviderInstanceId.make("personal"), model: "retired-primary" };
    const managedProjectId = ProjectId.make("managed-project");
    const personalProjectId = ProjectId.make("personal-project");
    const personalSettings = applyManagedHarnessPolicy(
      {
        ...DEFAULT_SERVER_SETTINGS,
        textGenerationModelSelection: personal,
        sourceControlWriterModelSelection: personal,
        reviewGuideModelSelection: personal,
        projectSettingsOverrides: {
          [managedProjectId]: {
            defaultModelSelection: { instanceId: frontierInstanceId, model: "retired-cloud" },
            textGenerationModelSelection: {
              instanceId: managedInstanceId,
              model: "retired-primary",
            },
            sourceControlWriterModelSelection: {
              instanceId: frontierInstanceId,
              model: "retired-cloud",
            },
            reviewGuideModelSelection: {
              instanceId: frontierInstanceId,
              model: "retired-cloud",
            },
            defaultRuntimeMode: "approval-required",
          },
          [personalProjectId]: {
            defaultModelSelection: personal,
          },
        },
      },
      fixtureConfig,
    );
    expect(personalSettings.textGenerationModelSelection).toEqual(personal);
    expect(personalSettings.sourceControlWriterModelSelection).toEqual(personal);
    expect(personalSettings.reviewGuideModelSelection).toEqual(personal);
    expect(personalSettings.projectSettingsOverrides[managedProjectId]).toEqual({
      defaultModelSelection: { instanceId: frontierInstanceId, model: "cloud-primary" },
      textGenerationModelSelection: {
        instanceId: managedInstanceId,
        model: "on-prem-primary",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      sourceControlWriterModelSelection: {
        instanceId: frontierInstanceId,
        model: "cloud-primary",
      },
      reviewGuideModelSelection: {
        instanceId: frontierInstanceId,
        model: "cloud-primary",
      },
      defaultRuntimeMode: "approval-required",
    });
    expect(personalSettings.projectSettingsOverrides[personalProjectId]).toEqual({
      defaultModelSelection: personal,
    });

    const retiredAstra = applyManagedHarnessPolicy({
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: { instanceId: frontierInstanceId, model: "gpt-6-astra" },
      projectSettingsOverrides: {
        [managedProjectId]: {
          defaultModelSelection: { instanceId: frontierInstanceId, model: "gpt-6-astra" },
        },
      },
    });
    expect(retiredAstra.defaultModelSelection).toEqual({
      instanceId: frontierInstanceId,
      model: "gpt-6.1-sol",
    });
    expect(retiredAstra.projectSettingsOverrides[managedProjectId]?.defaultModelSelection).toEqual({
      instanceId: frontierInstanceId,
      model: "gpt-6.1-sol",
    });

    const options = [
      { id: "reasoningEffort", value: "xhigh" },
      { id: "serviceTier", value: "fast" },
    ];
    const retired = applyManagedHarnessPolicy(
      {
        ...DEFAULT_SERVER_SETTINGS,
        textGenerationModelSelection: {
          instanceId: managedInstanceId,
          model: "retired-cloud",
          options,
        },
      },
      fixtureConfig,
    );
    expect(retired.textGenerationModelSelection).toEqual({
      model: "cloud-primary",
      instanceId: frontierInstanceId,
      options,
    });
  });

  it("hides routes that have no configured credential", () => {
    const effective = applyManagedHarnessPolicy(
      {
        ...DEFAULT_SERVER_SETTINGS,
        textGenerationModelSelection: {
          instanceId: frontierInstanceId,
          model: "cloud-primary",
        },
      },
      fixtureConfig,
      {
        credentialEnvironment: { TRITONAI_ONPREM_API_KEY: "on-prem-key" },
      },
    );

    expect(effective.providerInstances[managedInstanceId]?.enabled).toBe(true);
    expect(effective.providerInstances[frontierInstanceId]?.enabled).toBe(false);
    expect(effective.providerInstances[frontierInstanceId]?.config).toMatchObject({
      customModels: [],
    });
    expect(effective.textGenerationModelSelection).toMatchObject({
      instanceId: managedInstanceId,
      model: fixtureConfig.models.restrictedFallback,
    });
  });

  it("disables the managed catalog for an authoritative environment with no credentials", () => {
    const effective = applyManagedHarnessPolicy(DEFAULT_SERVER_SETTINGS, fixtureConfig, {
      credentialEnvironment: {},
    });

    expect(getManagedCodexSettings(effective).customModels).toEqual([]);
    expect(effective.providerInstances[managedInstanceId]?.enabled).toBe(false);
    expect(effective.providerInstances[frontierInstanceId]?.enabled).toBe(false);
    expect(effective.providerInstances[managedInstanceId]?.config).toMatchObject({
      customModels: [],
    });
    expect(effective.providerInstances[frontierInstanceId]?.config).toMatchObject({
      customModels: [],
    });
  });

  it("removes managed values before persistence without removing user instance fields", () => {
    const effective = applyManagedHarnessPolicy({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [managedInstanceId]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "UCSD account",
          config: { launchArgs: "--feature user-choice" },
        },
      },
    });
    const persisted = stripManagedFieldsForPersistence(effective);
    expect(persisted.providerInstances[managedInstanceId]?.config).not.toHaveProperty("homePath");
    expect(persisted.providerInstances[managedInstanceId]).toMatchObject({
      displayName: "UCSD account",
      config: { launchArgs: "--feature user-choice" },
    });
    expect(persisted.providerInstances[managedInstanceId]?.environment).toBeUndefined();
    expect(persisted.providerInstances[frontierInstanceId]).toBeUndefined();
  });

  it("migrates only the exact legacy default instance and is idempotent", () => {
    const legacy = {
      unknownTopLevel: { keep: true },
      providers: {
        codex: { binaryPath: "/managed/codex", homePath: "/managed/home", userDefined: true },
      },
      providerInstances: {
        codex: {
          driver: "codex",
          config: { binaryPath: "/managed/codex", homePath: "/managed/home", userDefined: true },
          environment: [
            { name: "UCSD_AI_BASE_URL", value: "https://legacy.example.test/v1" },
            { name: "PERSONAL_SETTING", value: "keep" },
          ],
        },
        "codex-personal": { driver: "codex", config: { binaryPath: "/personal/codex" } },
      },
    };

    const first = migrateLegacyInstallerManagedSettings(legacy);
    expect(first.migrated).toBe(true);
    const referenceTarget = (
      first.document as {
        tritonAiManagedPolicy: {
          providerInstanceReferenceRenames: Record<string, string>;
        };
      }
    ).tritonAiManagedPolicy.providerInstanceReferenceRenames.codex_frontier;
    expect(referenceTarget).toMatch(/^codex_frontier_personal_[0-9a-f-]{36}$/);
    expect(first.document).toMatchObject({
      unknownTopLevel: { keep: true },
      providers: { codex: { userDefined: true } },
      providerInstances: {
        codex: {
          config: { userDefined: true },
          environment: [{ name: "PERSONAL_SETTING", value: "keep" }],
        },
        "codex-personal": { driver: "codex", config: { binaryPath: "/personal/codex" } },
      },
      tritonAiManagedPolicy: {
        migrationVersion: 2,
        codexBinaryPath: "/managed/codex",
        codexHomePath: "/managed/home",
        providerInstanceReferenceRenames: {
          codex_frontier: referenceTarget,
        },
      },
    });
    expect(migrateLegacyInstallerManagedSettings(first.document).migrated).toBe(false);
    expect(getManagedProviderInstanceRenames()).toEqual({
      codex_frontier: referenceTarget,
    });
  });

  it("renames a personal instance that collides with the new managed frontier route", () => {
    const personalFrontierInstance = {
      driver: "codex",
      displayName: "My existing frontier setup",
      config: { binaryPath: "/personal/codex", customModels: ["personal-model"] },
      environment: [{ name: "PERSONAL_API_KEY", value: "keep", sensitive: true }],
    };
    const first = migrateLegacyInstallerManagedSettings({
      textGenerationModelSelection: {
        instanceId: "codex_frontier",
        model: "personal-model",
      },
      sourceControlWriterModelSelection: {
        instanceId: "codex_frontier",
        model: "personal-writer-model",
      },
      providerInstances: {
        codex_frontier: personalFrontierInstance,
        codex_frontier_personal: { driver: "codex", displayName: "Already occupied" },
      },
      tritonAiManagedPolicy: {
        migrationVersion: 1,
        codexBinaryPath: "/managed/codex",
        codexHomePath: "/managed/home",
      },
    });

    expect(first.migrated).toBe(true);
    const renamedInstanceId = (
      first.document as {
        tritonAiManagedPolicy: { providerInstanceRenames: Record<string, string> };
      }
    ).tritonAiManagedPolicy.providerInstanceRenames.codex_frontier!;
    expect(renamedInstanceId).toMatch(/^codex_frontier_personal_[0-9a-f-]{36}$/);
    expect(first.document).toMatchObject({
      providerInstances: {
        codex_frontier_personal: { displayName: "Already occupied" },
        [renamedInstanceId]: personalFrontierInstance,
      },
      textGenerationModelSelection: {
        instanceId: renamedInstanceId,
        model: "personal-model",
      },
      sourceControlWriterModelSelection: {
        instanceId: renamedInstanceId,
        model: "personal-writer-model",
      },
      tritonAiManagedPolicy: {
        migrationVersion: 2,
        codexBinaryPath: "/managed/codex",
        codexHomePath: "/managed/home",
        providerInstanceRenames: { codex_frontier: renamedInstanceId },
        providerInstanceReferenceRenames: {
          codex_frontier: renamedInstanceId,
        },
      },
    });
    expect(
      (first.document as { providerInstances: Record<string, unknown> }).providerInstances
        .codex_frontier,
    ).toBeUndefined();
    expect(migrateLegacyInstallerManagedSettings(first.document).migrated).toBe(false);
    expect(getManagedProviderInstanceRenames()).toEqual({
      codex_frontier: renamedInstanceId,
    });

    const oldMarker = structuredClone(first.document) as {
      tritonAiManagedPolicy: Record<string, unknown>;
    };
    delete oldMarker.tritonAiManagedPolicy.providerInstanceReferenceRenames;
    expect(migrateLegacyInstallerManagedSettings(oldMarker).migrated).toBe(false);
    expect(getManagedProviderInstanceRenames()).toEqual({});

    expect(
      migrateLegacyInstallerManagedSettings({
        tritonAiManagedPolicy: {
          migrationVersion: 2,
          providerInstanceReferenceRenames: {
            codex_frontier: "codex_frontier_personal_10",
          },
        },
      }).migrated,
    ).toBe(false);
    expect(getManagedProviderInstanceRenames()).toEqual({
      codex_frontier: "codex_frontier_personal_10",
    });
  });
});

it("locks V2 managed sign-in mode while preserving existing user launch and shadow-home choices", () => {
  const configured = {
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    config: {
      setupMode: "managed",
      launchArgs: "-c unsafe_override=true",
      shadowHomePath: "/redirected",
      binaryPath: "/untrusted/codex",
    },
    environment: [{ name: "T3CODE_CODEX_LAUNCH_ARGS", value: "override", sensitive: false }],
  };
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      ...DEFAULT_SERVER_SETTINGS.providerInstances,
      codex: configured,
      codex_frontier: configured,
      codex_personal: configured,
    },
  };
  const effective = applyManagedHarnessPolicy(settings, fixtureConfig);
  for (const id of ["codex", "codex_frontier"]) {
    expect(effective.providerInstances[ProviderInstanceId.make(id)]?.config).toMatchObject({
      setupMode: "existing",
      launchArgs: "-c unsafe_override=true",
      shadowHomePath: "/redirected",
    });
  }
  expect(effective.providerInstances[ProviderInstanceId.make("codex_personal")]).toEqual(
    configured,
  );
});

const compiledDecodeSync1 = Schema.decodeSync(CodexSettings);
