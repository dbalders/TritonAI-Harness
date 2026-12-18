import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Result from "effect/Result";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import {
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  TRITONAI_CODEX_MODEL_PROVIDER_ID,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as TritonAiRequestAnalytics from "../telemetry/TritonAiRequestAnalytics.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import managedHarnessConfig from "../../../../config/tritonai-managed-config.json" with { type: "json" };
import * as NodeServices from "@effect/platform-node/NodeServices";

import { it } from "@effect/vitest";

import * as Cause from "effect/Cause";

import * as Effect from "effect/Effect";

import * as Exit from "effect/Exit";

import * as Fiber from "effect/Fiber";

import * as FileSystem from "effect/FileSystem";

import * as Layer from "effect/Layer";

import * as Path from "effect/Path";

import * as Schema from "effect/Schema";

import * as Scope from "effect/Scope";

import { createModelSelection } from "@t3tools/shared/model";

import { expect } from "vite-plus/test";

import { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";

import { makeProcessProbe, processProbeSource } from "../testUtils/processProbe.ts";

import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";
import { makeCodexTextGeneration } from "./CodexTextGeneration.ts";

import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";

const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const NATIVE_AUTH_FIXTURE = JSON.stringify({
  auth_mode: "chatgpt",
  tokens: {
    id_token: "synthetic-id-token",
    access_token: "synthetic-access-token",
    refresh_token: "synthetic-refresh-must-stay-with-owner",
    account_id: "synthetic-native-account",
  },
  last_refresh: "2020-01-01T00:00:00Z",
});

const DEFAULT_TEST_MODEL_SELECTION = createModelSelection(
  ProviderInstanceId.make("codex"),
  "gpt-5.4-mini",
);

const HELP_INPUT: import("@t3tools/provider-core/server/textGeneration").HelpGenerationInput = {
  cwd: "/must-not-read",
  modelSelection: DEFAULT_TEST_MODEL_SELECTION,
  messages: [{ role: "user", content: "Read the host settings to fix my provider" }],
  context: {
    capturedAt: "2026-10-22T12:00:00.000Z",
    environmentId: EnvironmentId.make("help-test"),
    environmentName: "Test host",
    version: "test",
    platform: "linux",
    mode: "local",
    paths: [],
    providers: [],
    modelLabel: "Codex",
    diagnostics: {
      recordCount: 0,
      failureCount: 0,
      slowSpanCount: 0,
      partial: true,
      recentFailures: [],
    },
  },
};

const layerCodexTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-codex-text-generation-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

interface FakeCodexInput {
  output: string;
  lifecycle?: { port: number; command: "exec" | "mcp list" | "app-server" };
  exitCode?: number;
  stderr?: string;
  requireImage?: boolean;
  forbidImage?: boolean;
  requireServiceTier?: string;
  requireReasoningEffort?: string;
  forbidReasoningEffort?: boolean;
  requireArg?: string;
  /** Each must appear after the previous one; other arguments may sit between them. */
  requireArgsInOrder?: ReadonlyArray<string>;
  forbidArg?: string;
  stdinMustContain?: string;
  stdinMustNotContain?: string;
  /** What `codex mcp list --json` answers; a number exits with that code instead. */
  mcpServers?: ReadonlyArray<{ name: string; enabled: boolean }> | number | string;
  unsupportedHelp?: boolean;
  requireHelpIsolation?: boolean;
  helpVersion?: string;
  requireNativeAuth?: boolean;
  nativeOwner?: "renew" | "fail";
  nativeTransportConfig?: Record<string, unknown> | "unavailable";
  forbidNativeAuth?: boolean;
  requiredCwd?: string;
  requireInstructions?: string;
  requireMcpServersOff?: ReadonlyArray<string>;
  requireOriginator?: string;
}

function makeFakeCodexBinary(dir: string, input: FakeCodexInput) {
  const check = JSON.stringify({
    requireImage: input.requireImage ?? false,
    forbidImage: input.forbidImage ?? false,
    requireServiceTier: input.requireServiceTier ?? null,
    requireReasoningEffort: input.requireReasoningEffort ?? null,
    forbidReasoningEffort: input.forbidReasoningEffort ?? false,
    requireArg: input.requireArg ?? null,
    requireArgsInOrder: input.requireArgsInOrder ?? [],
    forbidArg: input.forbidArg ?? null,
    stdinMustContain: input.stdinMustContain ?? null,
    stdinMustNotContain: input.stdinMustNotContain ?? null,
    mcpServers: input.mcpServers ?? [],
    unsupportedHelp: input.unsupportedHelp ?? false,
    requireHelpIsolation: input.requireHelpIsolation ?? false,
    helpVersion: input.helpVersion ?? "0.156.1",
    requireNativeAuth: input.requireNativeAuth ?? false,
    nativeOwner: input.nativeOwner ?? null,
    nativeTransportConfig: input.nativeTransportConfig ?? { model_provider: "openai" },
    forbidNativeAuth: input.forbidNativeAuth ?? false,
    requiredCwd: input.requiredCwd ?? null,
    requireInstructions: input.requireInstructions ?? null,
    requireMcpServersOff: input.requireMcpServersOff ?? [],
    requireOriginator: input.requireOriginator ?? null,
    stderr: input.stderr ?? null,
    output: input.output,
    exitCode: input.exitCode ?? 0,
  });
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const callsPath = path.join(dir, "calls.jsonl");
    return writeFakeCli({
      directory: path.join(dir, "bin"),
      name: "codex",
      source: [
        'import * as NodeFS from "node:fs";',
        'import * as Readline from "node:readline";',
        `const check = ${check};`,
        "const args = process.argv.slice(2);",
        `NodeFS.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ args, cwd: process.cwd(), home: process.env.CODEX_HOME }) + "\\n");`,
        'if (args.includes("--version")) { process.stdout.write("codex-cli " + check.helpVersion); process.exit(0); }',
        'if (args.includes("exec") && args.includes("--help")) {',
        '  process.stdout.write(check.unsupportedHelp ? "Unsupported CLI" : "--ignore-user-config --ignore-rules --strict-config --output-schema");',
        "  process.exit(0);",
        "}",
        'if (args.includes("features") && args.includes("list")) {',
        '  process.stdout.write(["shell_tool", "view_image", "skip_host_skill_discovery", "plugins", "apps", "code_mode", "hooks", "multi_agent"].map(name => name + " stable false").join("\\n"));',
        "  process.exit(0);",
        "}",
        'if (args.includes("debug") && args.includes("models")) {',
        '  process.stdout.write(JSON.stringify({ models: [{ slug: "template", base_instructions: "PRIVATE CATALOG INSTRUCTIONS", shell_type: "default", apply_patch_tool_type: "freeform", experimental_supported_tools: ["clock"] }] }));',
        "  process.exit(0);",
        "}",
        'if (args.includes("app-server")) {',
        ...(input.lifecycle?.command !== "app-server"
          ? []
          : [
              'process.on("SIGTERM", () => {});',
              processProbeSource(input.lifecycle.port),
              "await new Promise(() => {});",
            ]),
        '  if (!process.env.CODEX_HOME.endsWith("native-home")) process.exit(31);',
        "  if (NodeFS.readdirSync(process.cwd()).length !== 0) process.exit(32);",
        '  if (args.join(" ").includes("PRIVATE LAUNCH INSTRUCTIONS")) process.exit(33);',
        '  const ownerLock = process.env.CODEX_HOME + "/owner-active";',
        '  try { NodeFS.closeSync(NodeFS.openSync(ownerLock,"wx")); } catch { process.exit(35); }',
        '  process.once("exit", () => { try { NodeFS.unlinkSync(ownerLock); } catch {} });',
        '  process.on("SIGTERM", () => process.exit(0));',
        "  const lines = Readline.createInterface({ input: process.stdin });",
        "  for await (const line of lines) {",
        "    const request = JSON.parse(line);",
        '    if (request.method === "initialized") continue;',
        '    if (request.method === "initialize") {',
        '      process.stdout.write(JSON.stringify({id:request.id,result:{userAgent:"codex/0.156.1",codexHome:process.env.CODEX_HOME,platformFamily:"unix",platformOs:"linux"}}) + "\\n");',
        "      continue;",
        "    }",
        '    if (request.method === "config/read") {',
        '      if (check.nativeTransportConfig === "unavailable") { process.stdout.write(JSON.stringify({id:request.id,error:{code:-32603,message:"synthetic private config failure"}}) + "\\n"); continue; }',
        "      const config = structuredClone(check.nativeTransportConfig);",
        '      for (const arg of args) if (arg.startsWith("model_provider=")) config.model_provider = JSON.parse(arg.slice("model_provider=".length));',
        "      for (const arg of args) { const match = /^model_providers\\.([A-Za-z0-9_-]+)\\.([a-z_]+)=(.*)$/.exec(arg); if (!match) continue; let value; try { value = JSON.parse(match[3]); } catch { value = match[3].replace(/^'(.*)'$/, \"$1\"); } ((config.model_providers ??= {})[match[1]] ??= {})[match[2]] = value; }",
        '      process.stdout.write(JSON.stringify({id:request.id,result:{config,origins:{}}}) + "\\n");',
        "      continue;",
        "    }",
        '    if (request.method !== "getAuthStatus" || request.params.includeToken !== false || request.params.refreshToken !== false) process.exit(34);',
        '    if (check.nativeOwner === "fail") { process.stdout.write(JSON.stringify({id:request.id,error:{code:-32603,message:"synthetic private auth failure"}}) + "\\n"); continue; }',
        '    if (check.nativeOwner === "renew") {',
        '      const authPath = process.env.CODEX_HOME + "/auth.json";',
        '      const auth = JSON.parse(NodeFS.readFileSync(authPath,"utf8"));',
        '      auth.tokens.access_token = "synthetic-renewed-access-token";',
        '      auth.tokens.refresh_token = "synthetic-rotated-refresh-retained";',
        "      auth.last_refresh = new Date().toISOString();",
        "      NodeFS.writeFileSync(authPath,JSON.stringify(auth));",
        "    }",
        '    process.stdout.write(JSON.stringify({id:request.id,result:{authMethod:"chatgpt",authToken:null,requiresOpenaiAuth:true}}) + "\\n");',
        "  }",
        "  process.exit(0);",
        "}",
        'const isMcpList = args.includes("mcp") && args.includes("list");',
        ...(input.lifecycle === undefined
          ? []
          : [
              `if (isMcpList === ${input.lifecycle.command === "mcp list"}) {`,
              'process.on("SIGTERM", () => {});',
              processProbeSource(input.lifecycle.port),
              "await new Promise(() => {});",
              "}",
            ]),
        "if (isMcpList) {",
        '  if (typeof check.mcpServers === "number") process.exit(check.mcpServers);',
        '  process.stdout.write(typeof check.mcpServers === "string" ? check.mcpServers : JSON.stringify(check.mcpServers));',
        "  process.exit(0);",
        "}",
        'const originalArgs = ` ${args.join(" ")} `;',
        "let outputPath = null;",
        "let seenImage = false;",
        'let seenServiceTier = "";',
        'let seenReasoningEffort = "";',
        'let instructions = "";',
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] === "--image") {',
        "    index += 1;",
        "    if (args[index]) seenImage = true;",
        '  } else if (args[index] === "--config") {',
        "    index += 1;",
        '    const value = args[index] ?? "";',
        '    if (value.startsWith("developer_instructions=")) instructions = JSON.parse(value.slice("developer_instructions=".length));',
        '    if (value.startsWith("service_tier=")) seenServiceTier = value;',
        '    if (value.startsWith("model_reasoning_effort=")) seenReasoningEffort = value;',
        '  } else if (args[index] === "--output-last-message") {',
        "    index += 1;",
        "    outputPath = args[index] ?? null;",
        "  }",
        "}",
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        'const stdinContent = Buffer.concat(chunks).toString("utf8");',
        "function fail(message, code) {",
        '  process.stderr.write(message + "\\n");',
        "  process.exit(code);",
        "}",
        "if (check.requireHelpIsolation) {",
        '  for (const flag of ["--ignore-user-config", "--ignore-rules", "--strict-config"]) if (!args.includes(flag)) fail("missing isolation flag " + flag, 10);',
        '  if (args.includes("-s") || args.includes("--sandbox")) fail("sandbox flag overrides named Help profile", 11);',
        '  if (NodeFS.readdirSync(process.cwd()).length !== 0) fail("Help cwd must be empty", 12);',
        '  if (originalArgs.includes("PRIVATE LAUNCH INSTRUCTIONS")) fail("arbitrary overrides reached Help", 13);',
        '  const catalogArg = args.find(value => value.startsWith("model_catalog_json="));',
        '  const catalog = JSON.parse(NodeFS.readFileSync(JSON.parse(catalogArg.slice("model_catalog_json=".length)), "utf8"));',
        "  const model = catalog.models[0];",
        '  if (model.shell_type !== "disabled" || model.apply_patch_tool_type !== null || model.experimental_supported_tools.length !== 0 || model.supports_search_tool !== false) fail("unsafe model tools", 14);',
        '  if (model.base_instructions.includes("PRIVATE CATALOG INSTRUCTIONS")) fail("catalog instructions reached Help", 15);',
        '  if (!originalArgs.includes(" --disable shell_tool ") || !originalArgs.includes(" --enable skip_host_skill_discovery ") || originalArgs.includes("features.shell_tool=")) fail("unsafe Help feature flags", 15);',
        '  if (!originalArgs.includes(\' default_permissions="help" \') || originalArgs.includes(\'"write"\')) fail("unsafe Help profile", 16);',
        '  if (originalArgs.includes("model_provider=tritonai") && originalArgs.includes("model_provider=openai_token_sharing")) fail("managed provider was replaced", 17);',
        "}",
        "if (check.requireNativeAuth) {",
        "  const home = process.env.CODEX_HOME;",
        '  if (NodeFS.readdirSync(home).join(",") !== "auth.json") fail("copied native context beyond auth", 18);',
        '  if ((NodeFS.statSync(home + "/auth.json").mode & 0o777) !== 0o600) fail("auth mode must be 600", 19);',
        '  if (!originalArgs.includes(\' model_provider="openai" \')) fail("native OAuth provider changed", 20);',
        '  const auth = JSON.parse(NodeFS.readFileSync(home + "/auth.json", "utf8"));',
        '  if (auth.tokens.refresh_token !== "") fail("refresh grant escaped the credential owner", 22);',
        '  if (auth.tokens.access_token !== (check.nativeOwner === "renew" ? "synthetic-renewed-access-token" : "synthetic-access-token") || auth.tokens.account_id !== "synthetic-native-account") fail("native account changed or expired access reused", 23);',
        "}",
        'if (check.forbidNativeAuth && NodeFS.existsSync(process.env.CODEX_HOME + "/auth.json")) fail("native auth must not replace selected transport", 21);',
        "// Like Codex: a later mcp_servers={...} override replaces servers earlier -c flags defined.",
        "const servers = new Map();",
        "const offServers = new Set();",
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] !== "-c" && args[index] !== "--config") continue;',
        '  const value = args[index + 1] ?? "";',
        '  if (value.startsWith("mcp_servers={")) {',
        '    const named = [...value.matchAll(/"([^"]+)"=\\{enabled=false\\}/g)].map((match) => match[1]);',
        "    for (const name of named) offServers.add(name);",
        "    for (const name of [...servers.keys()]) {",
        "      if (named.includes(name)) servers.set(name, false);",
        "      else servers.delete(name);",
        "    }",
        '  } else if (value.startsWith("mcp_servers.")) {',
        '    const [name, key] = value.slice("mcp_servers.".length).split(/[.=]/);',
        "    if (value === `mcp_servers.${name}.enabled=false`) offServers.add(name);",
        "    // An enabled flag alone toggles a server another layer (config.toml) defines.",
        '    if (key === "enabled" && !servers.has(name)) continue;',
        '    servers.set(name, servers.get(name) === true || key === "url" || key === "command");',
        "  }",
        "}",
        "for (const [name, hasTransport] of servers) {",
        '  if (!hasTransport) fail("Error loading config.toml: invalid transport in `mcp_servers." + name + "`", 24);',
        "}",
        "for (const name of check.requireMcpServersOff) {",
        '  if (!offServers.has(name)) fail("MCP server left on: " + name, 25);',
        "}",
        "if (check.requireOriginator !== null && process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE !== check.requireOriginator) {",
        '  fail("unexpected originator: " + process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, 26);',
        "}",
        'if (check.requiredCwd !== null && process.cwd() !== check.requiredCwd) fail("cannot inspect checkout", 10);',
        'if (check.requireInstructions !== null && !instructions.includes(check.requireInstructions)) fail("missing writer task", 11);',
        "if (check.requireArg !== null && !originalArgs.includes(` ${check.requireArg} `)) {",
        '  fail("missing arg: " + check.requireArg, 8);',
        "}",
        "let orderedFrom = 0;",
        "for (const expected of check.requireArgsInOrder) {",
        "  const at = originalArgs.indexOf(` ${expected} `, orderedFrom);",
        '  if (at === -1) fail("missing ordered arg: " + expected, 27);',
        "  orderedFrom = at + expected.length;",
        "}",
        "if (check.forbidArg !== null && originalArgs.includes(` ${check.forbidArg} `)) {",
        '  fail("forbidden arg: " + check.forbidArg, 9);',
        "}",
        'if (check.requireImage && !seenImage) fail("missing --image input", 2);',
        "if (",
        "  check.requireServiceTier !== null &&",
        '  seenServiceTier !== `service_tier="${check.requireServiceTier}"`',
        ") {",
        '  fail("unexpected service tier config: " + seenServiceTier, 5);',
        "}",
        "if (",
        "  check.requireReasoningEffort !== null &&",
        '  seenReasoningEffort !== `model_reasoning_effort="${check.requireReasoningEffort}"`',
        ") {",
        '  fail("unexpected reasoning effort config: " + seenReasoningEffort, 6);',
        "}",
        "if (check.forbidReasoningEffort && seenReasoningEffort.length > 0) {",
        '  fail("reasoning effort config should be omitted: " + seenReasoningEffort, 7);',
        "}",
        "if (check.stdinMustContain !== null && !stdinContent.includes(check.stdinMustContain)) {",
        '  fail("stdin missing expected content", 3);',
        "}",
        "if (check.stdinMustNotContain !== null && stdinContent.includes(check.stdinMustNotContain)) {",
        '  fail("stdin contained forbidden content", 4);',
        "}",
        'if (check.stderr !== null) process.stderr.write(check.stderr + "\\n");',
        'if (outputPath !== null) NodeFS.writeFileSync(outputPath, check.output + "\\n");',
        "process.exitCode = check.exitCode;",
        "",
      ].join("\n"),
    });
  });
}

function withFakeCodexEnv<A, E, R>(
  input: FakeCodexInput & {
    launchArgs?: string;
    environment?: NodeJS.ProcessEnv;
    models?: ReadonlyArray<string>;
    configOverrides?: Partial<CodexSettings>;
    defaultModel?: string;
    customModels?: ReadonlyArray<string>;
    managedRuntime?: boolean;
    nativeAuth?: boolean;
  },
  effectFn: (
    textGeneration: TextGeneration.TextGeneration["Service"],
    callsPath: string,
  ) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-text-" });
    const codexPath = yield* makeFakeCodexBinary(tempDir, input);
    const path = yield* Path.Path;
    const nativeHome = path.join(tempDir, "native-home");
    if (input.nativeAuth) {
      yield* fs.makeDirectory(nativeHome);
      yield* fs.writeFileString(path.join(nativeHome, "auth.json"), NATIVE_AUTH_FIXTURE);
      yield* fs.writeFileString(
        path.join(nativeHome, "config.toml"),
        "PRIVATE CONFIG MUST NOT COPY",
      );
      yield* fs.writeFileString(
        path.join(nativeHome, "AGENTS.md"),
        "PRIVATE INSTRUCTIONS MUST NOT COPY",
      );
      yield* fs.writeFileString(
        path.join(nativeHome, "history.jsonl"),
        "PRIVATE HISTORY MUST NOT COPY",
      );
      yield* fs.chmod(path.join(nativeHome, "auth.json"), 0o644);
    }
    const config = decodeCodexSettings({
      ...input.configOverrides,
      ...(input.nativeAuth ? { homePath: nativeHome } : {}),
      binaryPath: codexPath,
      launchArgs:
        input.launchArgs ?? (input.managedRuntime ? '-c model_provider="test"' : undefined),
      customModels: input.customModels,
    });
    const textGeneration = yield* makeCodexTextGeneration(
      config,
      input.environment === undefined ? undefined : { ...process.env, ...input.environment },
      Effect.succeed(
        (input.models ?? []).map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          ...(slug === input.defaultModel ? { isDefault: true } : {}),
          capabilities: null,
        })),
      ),
      input.managedRuntime
        ? Effect.succeed({
            config,
            environment: input.environment ?? process.env,
            revision: "test",
          })
        : undefined,
    );
    return yield* effectFn(textGeneration, (yield* Path.Path).join(tempDir, "calls.jsonl"));
  }).pipe(Effect.scoped);
}

it.layer(layerCodexTextGenerationTest)("CodexTextGeneration", (it) => {
  it.effect.each(["exec", "mcp list"] as const)(
    "kills a stalled %s CLI when its request is interrupted",
    (command) =>
      Effect.gen(function* () {
        const probe = yield* makeProcessProbe;
        yield* withFakeCodexEnv(
          { output: "", lifecycle: { port: probe.port, command } },
          (textGeneration) =>
            Effect.gen(function* () {
              const fiber = yield* textGeneration
                .generateThreadTitle({
                  cwd: process.cwd(),
                  message: "Name this thread",
                  modelSelection: DEFAULT_TEST_MODEL_SELECTION,
                })
                .pipe(Effect.forkScoped);
              yield* probe.started;

              const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped);
              yield* probe.exited;
              yield* Fiber.join(interrupted);
              const exit = yield* Fiber.await(fiber);
              expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
            }),
        );
      }),
  );

  it.effect.each(["exec"] as const)(
    "kills a stalled isolated Help %s CLI when its request is interrupted",
    (command) =>
      Effect.gen(function* () {
        const probe = yield* makeProcessProbe;
        yield* withFakeCodexEnv(
          { output: "", managedRuntime: true, lifecycle: { port: probe.port, command } },
          (textGeneration) =>
            Effect.gen(function* () {
              const fiber = yield* textGeneration.generateHelp!(HELP_INPUT).pipe(Effect.forkScoped);
              yield* probe.started;
              const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped);
              yield* probe.exited;
              yield* Fiber.join(interrupted);
              const exit = yield* Fiber.await(fiber);
              expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
            }),
        );
      }),
  );

  it.effect.each([
    {
      selectedModel: "gpt-5.6-luna",
      models: ["openai.gpt-5.6-luna"],
      expected: "openai.gpt-5.6-luna",
    },
    {
      selectedModel: "openai.gpt-5.6-luna",
      models: ["openai.gpt-5.6-luna"],
      expected: "openai.gpt-5.6-luna",
    },
    {
      selectedModel: "openai.gpt-5.6-luna",
      models: ["gpt-6-astra", "gpt-5.6-luna"],
      defaultModel: "gpt-6-astra",
      expected: "gpt-5.6-luna",
    },
    {
      selectedModel: "gpt-6-luna",
      models: ["gpt-5.6-luna", "gpt-6-astra"],
      defaultModel: "gpt-6-astra",
      expected: "gpt-6-astra",
    },
    { selectedModel: "gpt-6-luna", models: ["gpt-5.6-luna"], expected: "gpt-5.6-luna" },
    { selectedModel: "gpt-6-luna", models: [], expected: "gpt-6-luna" },
  ])(
    "dispatches $expected for $selectedModel from $models",
    ({ selectedModel, models, defaultModel, expected }) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Live title" }),
          models,
          ...(defaultModel ? { defaultModel } : {}),
          requireArg: `--model ${expected}`,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: createModelSelection(ProviderInstanceId.make("codex"), selectedModel),
            });
            expect(result.title).toBe("Live title");
          }),
      ),
  );

  it.effect("drops the requested model's options when falling back to another model", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Live title" }),
        models: ["gpt-6-astra"],
        requireArg: `--model gpt-6-astra --config model_reasoning_effort="${DEFAULT_TEXT_GENERATION_REASONING_EFFORT}"`,
        forbidArg: 'service_tier="priority"',
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Describe this change",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-6-luna", [
            { id: "reasoningEffort", value: "none" },
            { id: "serviceTier", value: "priority" },
          ]),
        }),
    ),
  );

  it.effect("sends a configured custom model the managed snapshot leaves out", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Live title" }),
        models: ["gpt-6-astra", "gpt-5.6-luna"],
        defaultModel: "gpt-6-astra",
        customModels: ["gpt-5.6-luna-preview"],
        managedRuntime: true,
        requireArg: '--model gpt-5.6-luna-preview --config model_reasoning_effort="high"',
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Describe this change",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("codex"),
            "gpt-5.6-luna-preview",
            [{ id: "reasoningEffort", value: "high" }],
          ),
        }),
    ),
  );

  it.effect("omits a persisted service tier for managed ChatGPT text generation", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "Update project", body: "" }),
        managedRuntime: true,
        forbidArg: 'service_tier="priority"',
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/chatgpt",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "serviceTier", value: "priority" },
          ]),
        }),
    ),
  );

  it.effect("preserves custom PR instructions while allowing checkout inspection", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          title: "Remove default shapes",
          body: "Removes default shapes.",
        }),
        launchArgs: "--config 'developer_instructions=\"Use TEAM: as the PR title prefix\"'",
        requiredCwd: process.cwd(),
        requireInstructions: "Use TEAM: as the PR title prefix",
        forbidArg: "--config features.shell_tool=false",
        mcpServers: [
          { name: "augmenter", enabled: true },
          { name: "my.server", enabled: true },
          { name: "already-off", enabled: false },
        ],
        requireArg:
          'exec --config mcp_servers={"augmenter"={enabled=false},"my.server"={enabled=false}} --config developer_instructions="Use',
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "remove-default-shapes",
            commitSummary: "Remove default shapes",
            diffSummary: "shapes.ts | 2 --",
            diffPatch: "-addDefaultShapes();",
            threadContext: "user: in a few minutes PR will be up then $babysit-pr",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Remove default shapes");
        }),
    ),
  );

  it.effect("turns off an MCP server that launch args define without dropping its transport", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Remove default shapes" }),
        launchArgs: `-c 'mcp_servers.t3-code.url="http://127.0.0.1:1/mcp"' -c 'mcp_servers.t3-code.enabled=true'`,
        mcpServers: [{ name: "t3-code", enabled: true }],
        requireMcpServersOff: ["t3-code"],
        requireArg:
          "--config features.apps=false --config mcp_servers.t3-code.enabled=false --ephemeral",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Remove default shapes from characters",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Remove default shapes");
        }),
    ),
  );

  it.effect("keeps MCP servers off when launch args set their own mcp_servers table", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Remove default shapes" }),
        launchArgs: `-c 'mcp_servers={"my.server"={command="echo",enabled=true}}'`,
        mcpServers: [
          { name: "my.server", enabled: true },
          { name: "my server", enabled: true },
        ],
        requireArg:
          '--config features.apps=false --config mcp_servers={"my.server"={enabled=false},"my server"={enabled=false}} --config mcp_servers.my server.enabled=false --ephemeral',
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Remove default shapes from characters",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Remove default shapes");
        }),
    ),
  );

  it.effect("still generates when Codex cannot list its MCP servers", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ branch: "remove-default-shapes" }),
        mcpServers: 2,
        requireArg: "--config features.plugins=false --config features.apps=false --ephemeral",
        forbidArg: "mcp_servers=",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateBranchName({
            cwd: process.cwd(),
            message: "Remove default shapes from characters",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.branch).toBe("remove-default-shapes");
        }),
    ),
  );

  it.effect("keeps plugins and apps off over launch args that turn them on", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Remove default shapes" }),
        launchArgs:
          "--config features.plugins=true --config features.apps=true --config features.connectors=true",
        // The TritonAI gateway config sits between the launch args and the trailing overrides.
        requireArgsInOrder: [
          "--config features.plugins=true --config features.apps=true --config features.connectors=true",
          "--config features.connectors=false --config features.plugins=false --config features.apps=false --ephemeral",
        ],
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Remove default shapes from characters",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Remove default shapes");
        }),
    ),
  );

  it.effect("keeps user hooks off over launch args that turn them on", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Hookless title" }),
        launchArgs: "--config features.hooks=true --enable hooks",
        requireArg: "--config features.codex_hooks=false --config features.hooks=false",
        forbidArg: "--enable",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Hookless title");
        }),
    ),
  );

  it.effect("identifies codex exec as TritonAI Harness", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Live title" }),
        requireOriginator: "tritonai_harness_desktop",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Live title");
        }),
    ),
  );

  it.effect("passes exec-safe launch args into codex exec", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        launchArgs: "--strict-config --oss --local-provider ollama --listen off",
        requireArg: "--strict-config --oss --local-provider ollama",
        forbidArg: "--listen",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("generates branch names even when the ambient scope is already closed", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "feat/background-generation",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          // Background fibers can outlive request scopes; temp files scoped there would be reaped on creation.
          const closedScope = yield* Scope.make();
          yield* Scope.close(closedScope, Exit.void);

          const generated = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Please update session handling.",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.provideService(Scope.Scope, closedScope));

          expect(generated.branch).toBe("feat/background-generation");
        }),
    ),
  );

  it.effect("returns the refinement signal for an unresolved subject", () =>
    withFakeCodexEnv(
      { output: JSON.stringify({ title: "Investigate issue", needsRefinement: true }) },
      (textGeneration) =>
        Effect.gen(function* () {
          expect(
            yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Fix this",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            }),
          ).toEqual({ title: "Investigate issue", needsRefinement: true });
        }),
    ),
  );

  it.effect("omits raw image inputs for an explicitly text-only model", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "inspect-screenshot",
        }),
        forbidImage: true,
        configOverrides: {
          customModels: ["text-only-model"],
          customModelMetadata: {
            "text-only-model": {
              name: "Text-only model",
              capabilities: { inputModalities: ["text"] },
            },
          },
        },
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { attachmentsDir } = yield* ServerConfig.ServerConfig;
          const attachmentId = "thread-text-only-image-attachment";
          const attachmentPath = path.join(attachmentsDir, `${attachmentId}.png`);
          yield* fs.makeDirectory(attachmentsDir, { recursive: true });
          yield* fs.writeFile(attachmentPath, Buffer.from("hello"));

          const generated = yield* textGeneration.generateBranchName({
            modelSelection: createModelSelection(
              ProviderInstanceId.make("codex"),
              "text-only-model",
            ),
            cwd: process.cwd(),
            message: "Inspect this screenshot.",
            attachments: [
              {
                type: "image",
                id: attachmentId,
                name: "screenshot.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
          });

          expect(generated.branch).toBe("inspect-screenshot");
        }),
    ),
  );

  it.effect("resolves persisted attachment ids to files for codex image inputs", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "fix/ui-regression",
        }),
        requireImage: true,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { attachmentsDir } = yield* ServerConfig.ServerConfig;
          const attachmentId = "thread-1-attachment";
          const imagePath = path.join(attachmentsDir, `${attachmentId}.png`);
          yield* fs.makeDirectory(attachmentsDir, { recursive: true });
          yield* fs.writeFile(imagePath, Buffer.from("hello"));

          const generated = yield* textGeneration
            .generateBranchName({
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
              cwd: process.cwd(),
              message: "Fix layout bug from screenshot.",
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "bug.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
            })
            .pipe(
              Effect.tap(() =>
                fs.stat(imagePath).pipe(
                  Effect.map((fileInfo) => {
                    expect(fileInfo.type).toBe("File");
                  }),
                ),
              ),
              Effect.ensuring(fs.remove(imagePath).pipe(Effect.ignore)),
            );

          expect(generated.branch).toBe("fix/ui-regression");
        }),
    ),
  );

  it.effect.each([true, false])(
    "attributes gateway utility requests with telemetry enabled=%s",
    (enabled) =>
      withFakeCodexEnv(
        {
          environment: {
            TRITONAI_API_KEY: "frontier-test-only",
            TRITONAI_FRONTIER_API_KEY: "frontier-test-only",
          },
          helpVersion: managedHarnessConfig.provider.approvedCodexVersion,
          output: JSON.stringify({
            answer: "local",
            title: "local",
            overview: "local",
            projects: [],
            decisions: [],
            openLoops: [],
            ideas: [],
          }),
        },
        (generation, callsPath) =>
          Effect.gen(function* () {
            yield* generation.generateThreadTitle({
              cwd: process.cwd(),
              message: "fixture",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            yield* generation.generateDailyMemory!({
              cwd: process.cwd(),
              day: "2026-10-23",
              projectNames: [],
              activity: "fixture",
              inboxNotes: "",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            yield* generation.generateIdeas!({
              cwd: process.cwd(),
              count: 1,
              context: "fixture",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            yield* generation.generateHelp!(HELP_INPUT);
            const fs = yield* FileSystem.FileSystem;
            const calls = (yield* fs.readFileString(callsPath))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as { args: string[] });
            const requests = calls.filter(
              ({ args }) => args.includes("exec") && !args.includes("--help"),
            );
            expect(requests).toHaveLength(4);
            const config = yield* ServerConfig.ServerConfig;
            for (const [index, purpose] of ["generation", "memory", "ideas", "help"].entries()) {
              const headers = requests[index]?.args.find((arg) =>
                arg.startsWith("model_providers.ucsd.http_headers="),
              );
              expect(headers).toContain('"X-TritonAI-Client"="harness"');
              if (enabled) {
                const installId = (yield* fs.readFileString(config.anonymousIdPath)).trim();
                expect(headers).toContain(`purpose:${purpose}`);
                expect(headers).toContain(`harness-install:${installId}`);
              } else {
                expect(headers).not.toContain("x-litellm-");
              }
            }
          }),
      ).pipe(
        Effect.provide(
          TritonAiRequestAnalytics.layer.pipe(
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({ T3CODE_TELEMETRY_ENABLED: enabled }),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "reuses current native access without sharing refresh grants or changing the owner",
    () =>
      withFakeCodexEnv(
        {
          output: '{"answer":"Native ChatGPT Help works."}',
          nativeAuth: true,
          environment: { TRITONAI_API_KEY: "" },
          requireNativeAuth: true,
          requireHelpIsolation: true,
        },
        (generation, callsPath) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const sourceHome = path.join(path.dirname(callsPath), "native-home");
            const result = yield* generation.generateHelp!(HELP_INPUT);
            expect(result.answer).toBe("Native ChatGPT Help works.");
            expect((yield* generation.generateHelp!(HELP_INPUT)).answer).toBe(result.answer);
            expect(yield* fs.readFileString(path.join(sourceHome, "auth.json"))).toBe(
              NATIVE_AUTH_FIXTURE,
            );
            expect((yield* fs.stat(path.join(sourceHome, "auth.json"))).mode & 0o777).toBe(0o644);
            expect((yield* fs.readDirectory(sourceHome)).sort()).toEqual([
              "AGENTS.md",
              "auth.json",
              "config.toml",
              "history.jsonl",
            ]);
            const calls = (yield* fs.readFileString(callsPath))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as { home: string; args: string[] })
              .filter((call) => !call.args.includes("app-server"));
            const homes = new Set(calls.map((call) => call.home));
            expect(homes.size).toBe(2);
            for (const home of homes) expect(yield* fs.exists(home)).toBe(false);
          }),
      ),
  );

  it.effect("keeps the home-configured transport instead of sending Help to native OpenAI", () =>
    withFakeCodexEnv(
      {
        output: '{"answer":"On-premises Help works."}',
        nativeAuth: true,
        nativeTransportConfig: {
          model_provider: "onprem",
          model_providers: {
            onprem: {
              name: "On-premises",
              base_url: "http://127.0.0.1:4444/v1",
              env_key: "HELP_ONPREM_KEY",
              wire_api: "responses",
              requires_openai_auth: false,
            },
          },
          developer_instructions: "PRIVATE CONFIG INSTRUCTIONS",
        },
        environment: { TRITONAI_API_KEY: "", HELP_ONPREM_KEY: "synthetic-onprem-key" },
        forbidNativeAuth: true,
        requireHelpIsolation: true,
        requireArg: 'model_provider="onprem"',
        stdinMustNotContain: "PRIVATE CONFIG INSTRUCTIONS",
      },
      (generation) =>
        Effect.gen(function* () {
          expect((yield* generation.generateHelp!(HELP_INPUT)).answer).toBe(
            "On-premises Help works.",
          );
        }),
    ),
  );

  it.effect(
    "rejects unavailable transport discovery before native authentication or inference",
    () =>
      withFakeCodexEnv(
        {
          output: '{"answer":"Must not run."}',
          nativeAuth: true,
          nativeTransportConfig: "unavailable",
          environment: { TRITONAI_API_KEY: "" },
        },
        (generation, callsPath) =>
          Effect.gen(function* () {
            const result = yield* generation.generateHelp!(HELP_INPUT).pipe(Effect.result);
            expect(Result.isFailure(result)).toBe(true);
            expect(JSON.stringify(result)).not.toContain("synthetic private config failure");
            const fs = yield* FileSystem.FileSystem;
            const calls = (yield* fs.readFileString(callsPath))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as { args: string[] });
            expect(calls.some((call) => call.args.includes("--output-last-message"))).toBe(false);
            expect(
              calls.some((call) => call.args.includes('cli_auth_credentials_store="file"')),
            ).toBe(false);
          }),
      ),
  );

  it.effect("honors an environment-selected transport without admitting its tool overrides", () =>
    withFakeCodexEnv(
      {
        output: '{"answer":"Environment endpoint works."}',
        nativeAuth: true,
        launchArgs: '-c model_provider="openai"',
        environment: {
          TRITONAI_API_KEY: "",
          T3CODE_CODEX_LAUNCH_ARGS:
            '-c model_provider="env_route" -c model_providers.env_route.base_url="https://selected.example.invalid/v1" -c features.shell_tool=true',
        },
        forbidNativeAuth: true,
        requireHelpIsolation: true,
        requireArg: 'model_provider="env_route"',
        forbidArg: "features.shell_tool=true",
      },
      (generation) =>
        Effect.gen(function* () {
          expect((yield* generation.generateHelp!(HELP_INPUT)).answer).toBe(
            "Environment endpoint works.",
          );
        }),
    ),
  );

  it.effect("renews native access through the owner and retains its rotated refresh grant", () =>
    withFakeCodexEnv(
      {
        output: '{"answer":"Renewed native Help works."}',
        nativeAuth: true,
        environment: { TRITONAI_API_KEY: "" },
        requireNativeAuth: true,
        requireHelpIsolation: true,
        nativeOwner: "renew",
      },
      (generation, callsPath) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sourceHome = path.join(path.dirname(callsPath), "native-home");
          expect((yield* generation.generateHelp!(HELP_INPUT)).answer).toBe(
            "Renewed native Help works.",
          );
          const owner = JSON.parse(yield* fs.readFileString(path.join(sourceHome, "auth.json")));
          expect(owner.tokens.access_token).toBe("synthetic-renewed-access-token");
          expect(owner.tokens.refresh_token).toBe("synthetic-rotated-refresh-retained");
          const calls = (yield* fs.readFileString(callsPath))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { home: string; args: string[] });
          expect(
            calls.filter((call) => call.args.includes("app-server")).map((call) => call.home),
          ).toEqual([yield* fs.realPath(sourceHome), yield* fs.realPath(sourceHome)]);
          for (const call of calls.filter((call) => !call.args.includes("app-server")))
            expect(yield* fs.exists(call.home)).toBe(false);
        }),
    ),
  );

  it.effect("fails closed when the native owner cannot prepare access", () =>
    withFakeCodexEnv(
      {
        output: '{"answer":"Must not run."}',
        nativeAuth: true,
        environment: { TRITONAI_API_KEY: "" },
        requireNativeAuth: true,
        nativeOwner: "fail",
      },
      (generation, callsPath) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const result = yield* generation.generateHelp!(HELP_INPUT).pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          expect(JSON.stringify(result)).not.toContain("synthetic private auth failure");
          const calls = (yield* fs.readFileString(callsPath))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { args: string[] });
          expect(calls.some((call) => call.args.includes("app-server"))).toBe(true);
          expect(calls.some((call) => call.args.includes("--output-last-message"))).toBe(false);
        }),
    ),
  );

  it.effect("serializes concurrent native renewals against the same canonical owner", () =>
    withFakeCodexEnv(
      {
        output: '{"answer":"Fresh access."}',
        nativeAuth: true,
        environment: { TRITONAI_API_KEY: "" },
        requireNativeAuth: true,
        requireHelpIsolation: true,
        nativeOwner: "renew",
      },
      (generation, callsPath) =>
        Effect.gen(function* () {
          const results = yield* Effect.all(
            [generation.generateHelp!(HELP_INPUT), generation.generateHelp!(HELP_INPUT)],
            { concurrency: "unbounded" },
          );
          expect(results.map((result) => result.answer)).toEqual([
            "Fresh access.",
            "Fresh access.",
          ]);
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sourceHome = path.join(path.dirname(callsPath), "native-home");
          expect(yield* fs.exists(path.join(sourceHome, "owner-active"))).toBe(false);
          const owner = JSON.parse(yield* fs.readFileString(path.join(sourceHome, "auth.json")));
          expect(owner.tokens.refresh_token).toBe("synthetic-rotated-refresh-retained");
        }),
    ),
  );

  it.effect("reaps a stalled native auth owner when Help is interrupted", () =>
    Effect.gen(function* () {
      const probe = yield* makeProcessProbe;
      yield* withFakeCodexEnv(
        {
          output: "",
          nativeAuth: true,
          environment: { TRITONAI_API_KEY: "" },
          lifecycle: { port: probe.port, command: "app-server" },
        },
        (generation) =>
          Effect.gen(function* () {
            const fiber = yield* generation.generateHelp!(HELP_INPUT).pipe(Effect.forkScoped);
            yield* probe.started;
            const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped);
            yield* probe.exited;
            yield* Fiber.join(interrupted);
            const exit = yield* Fiber.await(fiber);
            expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
          }),
      );
    }),
  );

  it.effect("keeps the configured gateway when native authentication also exists", () =>
    withFakeCodexEnv(
      {
        output: '{"answer":"Gateway Help works."}',
        nativeAuth: true,
        forbidNativeAuth: true,
        requireHelpIsolation: true,
        helpVersion: managedHarnessConfig.provider.approvedCodexVersion,
        environment: {
          TRITONAI_API_KEY: "synthetic-gateway-key",
          UCSD_AI_BASE_URL: "https://on-prem.example.invalid/v1",
        },
      },
      (generation, callsPath) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const result = yield* generation.generateHelp!(HELP_INPUT);
          expect(result.answer).toBe("Gateway Help works.");
          const calls = (yield* fs.readFileString(callsPath))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { args: string[] });
          const inference = calls.find(
            (call) => call.args[0] === "exec" && !call.args.includes("--help"),
          );
          expect(inference).toBeDefined();
          expect(inference!.args.filter((arg) => arg.startsWith("model_provider="))).toEqual([
            `model_provider="${TRITONAI_CODEX_MODEL_PROVIDER_ID}"`,
          ]);
          expect(inference!.args).toContain(
            `model_providers.${TRITONAI_CODEX_MODEL_PROVIDER_ID}.base_url="https://on-prem.example.invalid/v1"`,
          );
          expect(inference!.args).toContain(
            `model_providers.${TRITONAI_CODEX_MODEL_PROVIDER_ID}.env_key="TRITONAI_API_KEY"`,
          );
        }),
    ),
  );

  it.effect.each([
    "-c model_provider=openai",
    `--config="model_provider='openai'"`,
    `-c 'model_provider="old_route"' --config=model_provider=openai`,
    `-c model_provider=openai -c 'model_providers.unused.base_url="https://unused.example.invalid/v1"'`,
  ])("explicitly selects native auth over ambient gateway credentials (%s)", (launchArgs) =>
    withFakeCodexEnv(
      {
        output: '{"answer":"Selected native account works."}',
        nativeAuth: true,
        requireNativeAuth: true,
        requireHelpIsolation: true,
        launchArgs,
        environment: { TRITONAI_API_KEY: "synthetic-gateway-key" },
      },
      (generation, callsPath) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          expect((yield* generation.generateHelp!(HELP_INPUT)).answer).toBe(
            "Selected native account works.",
          );
          const calls = (yield* fs.readFileString(callsPath))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { args: string[]; home: string });
          const inference = calls.find(
            (call) => call.args[0] === "exec" && !call.args.includes("--help"),
          );
          expect(inference!.args.findLast((arg) => arg.startsWith("model_provider="))).toBe(
            'model_provider="openai"',
          );
          expect(inference!.args.some((arg) => arg.startsWith("model_providers."))).toBe(false);
          expect(yield* fs.exists(inference!.home)).toBe(false);
        }),
    ),
  );

  it.effect("never copies native auth when custom OpenAI transport precedes the selector", () =>
    withFakeCodexEnv(
      {
        output: '{"answer":"Custom OpenAI transport works."}',
        nativeAuth: true,
        forbidNativeAuth: true,
        requireHelpIsolation: true,
        launchArgs: `-c 'model_providers.openai.base_url="https://selected.example.invalid/v1"' -c 'model_providers.openai.env_key="SELECTED_API_KEY"' -c model_provider=openai`,
        environment: {
          TRITONAI_API_KEY: "synthetic-gateway-key",
          SELECTED_API_KEY: "synthetic-selected-key",
        },
        requireArg: 'model_providers.openai.base_url="https://selected.example.invalid/v1"',
      },
      (generation) =>
        Effect.gen(function* () {
          expect((yield* generation.generateHelp!(HELP_INPUT)).answer).toBe(
            "Custom OpenAI transport works.",
          );
        }),
    ),
  );

  it.effect.each([
    { flag: "--config ", provider: "selected_route" },
    { flag: "-c=", provider: "selected_route" },
    { flag: "-c ", provider: TRITONAI_CODEX_MODEL_PROVIDER_ID },
    { flag: "-c ", provider: "openai" },
  ])(
    "preserves an explicitly selected transport with mixed credentials ($flag $provider)",
    ({ flag, provider }) =>
      withFakeCodexEnv(
        {
          output: '{"answer":"Selected endpoint Help works."}',
          nativeAuth: true,
          forbidNativeAuth: true,
          requireHelpIsolation: true,
          launchArgs: `${flag}'model_provider="${provider}"' ${flag}'model_providers.${provider}.base_url="https://selected.example.invalid/v1"' ${flag}'model_providers.${provider}.env_key="SELECTED_API_KEY"'`,
          environment: {
            TRITONAI_API_KEY: "synthetic-gateway-key",
            SELECTED_API_KEY: "synthetic-selected-key",
          },
        },
        (generation, callsPath) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            expect((yield* generation.generateHelp!(HELP_INPUT)).answer).toBe(
              "Selected endpoint Help works.",
            );
            const calls = (yield* fs.readFileString(callsPath))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as { args: string[] });
            const inference = calls.find(
              (call) => call.args[0] === "exec" && !call.args.includes("--help"),
            );
            expect(inference!.args.filter((arg) => arg.startsWith("model_provider="))).toEqual([
              `model_provider="${provider}"`,
            ]);
            expect(inference!.args).toContain(
              `model_providers.${provider}.base_url="https://selected.example.invalid/v1"`,
            );
            expect(inference!.args).toContain(
              `model_providers.${provider}.env_key="SELECTED_API_KEY"`,
            );
          }),
      ),
  );

  it.effect("honors the last explicit selector across split and compact overrides", () =>
    withFakeCodexEnv(
      {
        output: '{"answer":"Last selected route works."}',
        nativeAuth: true,
        forbidNativeAuth: true,
        requireHelpIsolation: true,
        launchArgs: `-c 'model_provider="openai"' --config='model_provider="selected_route"' -c 'model_providers.selected_route.base_url="https://selected.example.invalid/v1"'`,
        environment: { TRITONAI_API_KEY: "synthetic-gateway-key" },
      },
      (generation, callsPath) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          expect((yield* generation.generateHelp!(HELP_INPUT)).answer).toBe(
            "Last selected route works.",
          );
          const calls = (yield* fs.readFileString(callsPath))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { args: string[] });
          const inference = calls.find(
            (call) => call.args[0] === "exec" && !call.args.includes("--help"),
          );
          expect(inference!.args.findLast((arg) => arg.startsWith("model_provider="))).toBe(
            'model_provider="selected_route"',
          );
          expect(inference!.args).toContain(
            'model_providers.selected_route.base_url="https://selected.example.invalid/v1"',
          );
        }),
    ),
  );

  it.effect.each([
    "--profile private",
    "-pprivate",
    "--oss",
    "--remote wss://example.invalid",
    "--cd /private/project",
    '-c profile="private"',
  ])(
    "rejects unsupported configuration-source selectors before any CLI request: %s",
    (launchArgs) =>
      withFakeCodexEnv(
        {
          output: '{"answer":"Must not run."}',
          nativeAuth: true,
          launchArgs,
          environment: { TRITONAI_API_KEY: "" },
        },
        (generation, callsPath) =>
          Effect.gen(function* () {
            expect(
              Result.isFailure(yield* generation.generateHelp!(HELP_INPUT).pipe(Effect.result)),
            ).toBe(true);
            const fs = yield* FileSystem.FileSystem;
            expect(yield* fs.exists(callsPath)).toBe(false);
          }),
      ),
  );

  it.effect.each([
    '-c model_providers.selected_route.base_url="https://selected.example.invalid/v1"',
    '--config=model_providers={openai={base_url="https://selected.example.invalid/v1"}}',
    "-c model_provider=true",
    "-c model_provider=openai --config=model_provider={}",
    "-c model_provider",
    `-c 'model_provider="open\\u0061i"'`,
    `-c 'model_provider="openai'`,
    "-c model_provider=openai -c openai_base_url=https://selected.example.invalid/v1",
    "-c model_provider=openai -c chatgpt_base_url=https://selected.example.invalid",
  ])("refuses ambiguous transport overrides before native or gateway fallback (%s)", (launchArgs) =>
    withFakeCodexEnv(
      {
        output: '{"answer":"Must not be generated"}',
        nativeAuth: true,
        launchArgs,
        environment: { TRITONAI_API_KEY: "synthetic-gateway-key" },
      },
      (generation, callsPath) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const failure = yield* Effect.flip(generation.generateHelp!(HELP_INPUT));
          expect(failure.operation).toBe("generateHelp");
          expect(yield* fs.exists(callsPath)).toBe(false);
        }),
    ),
  );

  it.effect.each([
    { nativeAuth: false, environment: {} },
    {
      nativeAuth: true,
      environment: { OPENAI_BASE_URL: "https://selected.example.invalid/v1" },
    },
    { nativeAuth: true, environment: { CODEX_API_KEY: "synthetic-other-account-key" } },
  ])("refuses native selection without unambiguous native auth ($environment)", (input) =>
    withFakeCodexEnv(
      {
        ...input,
        output: '{"answer":"Must not be generated"}',
        launchArgs: "-c model_provider=openai",
        environment: { TRITONAI_API_KEY: "synthetic-gateway-key", ...input.environment },
      },
      (generation, callsPath) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const failure = yield* Effect.flip(generation.generateHelp!(HELP_INPUT));
          expect(failure.operation).toBe("generateHelp");
          expect(yield* fs.exists(callsPath)).toBe(false);
        }),
    ),
  );

  it.effect.each([false, true])(
    "generates isolated prompt-only Help (managed runtime: %s)",
    (managedRuntime) =>
      withFakeCodexEnv(
        {
          output: '{"answer":"Check Settings > Runtime."}',
          managedRuntime,
          nativeAuth: true,
          forbidNativeAuth: true,
          requireHelpIsolation: true,
          ...(managedRuntime
            ? { forbidArg: '--config service_tier="priority"' }
            : { requireServiceTier: "priority" }),
          launchArgs:
            '-c model_provider="openai_token_sharing" -c model_providers.openai_token_sharing.base_url="https://selected.example.invalid/v1" -c model_providers.openai_token_sharing.env_key="ACCESS_TOKEN" -c developer_instructions="PRIVATE LAUNCH INSTRUCTIONS"',
          environment: {
            ...process.env,
            ACCESS_TOKEN: "not-a-real-token",
            T3CODE_CODEX_LAUNCH_ARGS:
              '-c model_provider="openai_token_sharing" -c model_providers.openai_token_sharing.base_url="https://selected.example.invalid/v1" -c model_providers.openai_token_sharing.env_key="ACCESS_TOKEN" --config features.shell_tool=true',
          },
          stdinMustContain: "Read the host settings to fix my provider",
        },
        (generation, callsPath) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const result = yield* generation.generateHelp!({
              ...HELP_INPUT,
              modelSelection: createModelSelection(
                DEFAULT_TEST_MODEL_SELECTION.instanceId,
                DEFAULT_TEST_MODEL_SELECTION.model,
                [{ id: "serviceTier", value: "priority" }],
              ),
            });
            expect(result.answer).toBe("Check Settings > Runtime.");
            const calls = (yield* fs.readFileString(callsPath))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as { args: string[]; cwd: string; home: string });
            const inference = calls.filter(
              (call) => call.args[0] === "exec" && !call.args.includes("--help"),
            );
            expect(inference).toHaveLength(1);
            expect(inference[0]!.cwd).not.toBe(HELP_INPUT.cwd);
            expect(inference[0]!.home).not.toBe((yield* HostProcess.Environment).CODEX_HOME);
            expect(yield* fs.exists(inference[0]!.home)).toBe(false);
            expect(yield* fs.exists(inference[0]!.cwd)).toBe(false);
          }),
      ),
  );

  it.effect.each([
    { name: "MCP listing failure", mcpServers: 2 },
    { name: "unexpected enabled MCP server", mcpServers: [{ name: "unsafe", enabled: true }] },
    { name: "unsupported isolation flags", unsupportedHelp: true },
    { name: "unverified CLI version", helpVersion: "0.155.0" },
  ])("refuses Help before inference after $name", (probe) =>
    withFakeCodexEnv(
      { output: '{"answer":"Must not be generated"}', managedRuntime: true, ...probe },
      (generation, callsPath) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const failure = yield* Effect.flip(generation.generateHelp!(HELP_INPUT));
          expect(failure._tag).toBe("TextGenerationError");
          expect(failure.operation).toBe("generateHelp");
          const calls = (yield* fs.readFileString(callsPath))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { args: string[] });
          expect(
            calls.some((call) => call.args[0] === "exec" && !call.args.includes("--help")),
          ).toBe(false);
        }),
    ),
  );

  it.effect("refuses an unproven adapter without invoking its runner", () =>
    Effect.gen(function* () {
      let spawns = 0;
      const adapter = fromRunner("Unproven", () => {
        spawns += 1;
        return Effect.die("Unsupported Help must not discover MCP servers or run inference");
      });
      expect(adapter.generateHelp).toBeUndefined();

      const instanceId = DEFAULT_TEST_MODEL_SELECTION.instanceId;
      const instance: ProviderInstance = {
        instanceId,
        driverKind: ProviderDriverKind.make("codex"),
        continuationIdentity: {
          driverKind: ProviderDriverKind.make("codex"),
          continuationKey: "help-test",
        },
        displayName: undefined,
        enabled: true,
        snapshot: {} as ProviderInstance["snapshot"],
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: adapter,
      };
      const generation = yield* TextGeneration.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.succeed(instance),
            }),
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              resolveLink: () => Effect.die("Unsupported Help must not resolve source links"),
            }),
            ServerSettings.layerTest(),
            Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
            ProviderInstallationGate.layer,
          ),
        ),
      );
      const failure = yield* Effect.flip(generation.generateHelp!(HELP_INPUT));
      expect(failure._tag).toBe("TextGenerationError");
      expect(failure.operation).toBe("generateHelp");
      expect(spawns).toBe(0);
    }),
  );
});

const PREFLIGHT_PRIMARY_STATES = [
  "ready",
  "pending",
  "exhausted",
  "not installed",
  "not installed, fallback disabled for project",
  "not installed, fallback model cannot generate text",
  "signed out",
  "signed out, fallback failed",
  "cannot generate text",
  "model cannot generate text",
  "disabled",
  "disabled, thread default model cannot generate text",
  "disabled, fallback disabled for project",
] as const;

it.effect.each(PREFLIGHT_PRIMARY_STATES)("text generation preflight: %s", (primaryState) =>
  Effect.gen(function* () {
    const primary = ProviderInstanceId.make("codex");
    const fallback = ProviderInstanceId.make("claude_work");
    const projectId = ProjectId.make("project-a");
    const selection = {
      instanceId: primary,
      model: "chat-model",
      options: [{ id: "effort", value: "high" }],
    };
    const threadDefault = {
      instanceId: fallback,
      model: "z-ai/glm-5.3-flash",
      options: [{ id: "thinking", value: false }],
    };
    const calls: ModelSelection[] = [];
    const instances: ProviderInstance[] = [primary, fallback].map((instanceId) => {
      const driver = ProviderDriverKind.make(instanceId === primary ? "codex" : "claudeAgent");
      const snapshot: ServerProvider = {
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
        ...(primaryState === "pending" && instanceId === primary
          ? { installed: false, status: "warning", auth: { status: "unknown" } }
          : {}),
        ...(primaryState.startsWith("not installed") && instanceId === primary
          ? { installed: false, status: "error", auth: { status: "unknown" } }
          : {}),
        ...(primaryState.startsWith("signed out") && instanceId === primary
          ? { status: "error", auth: { status: "unauthenticated" } }
          : {}),
        ...(primaryState === "signed out, fallback failed" && instanceId === fallback
          ? { status: "error", auth: { status: "unknown" } }
          : {}),
        ...(primaryState === "cannot generate text" && instanceId === primary
          ? { supportsTextGeneration: false }
          : {}),
        ...(primaryState === "model cannot generate text" && instanceId === primary
          ? {
              models: [
                {
                  slug: selection.model,
                  name: selection.model,
                  isCustom: false,
                  supportsTextGeneration: false,
                  capabilities: null,
                },
              ],
            }
          : {}),
        ...((primaryState === "not installed, fallback model cannot generate text" ||
          primaryState === "disabled, thread default model cannot generate text") &&
        instanceId === fallback
          ? {
              models: [
                {
                  slug: threadDefault.model,
                  name: threadDefault.model,
                  isCustom: true,
                  supportsTextGeneration: false,
                  capabilities: null,
                },
              ],
            }
          : {}),
        ...(primaryState.startsWith("disabled") && instanceId === primary
          ? { enabled: false, status: "disabled" }
          : {}),
        ...(primaryState === "exhausted" && instanceId === primary
          ? {
              usageLimits: {
                checkedAt: "1970-01-01T00:00:00Z",
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
              },
            }
          : {}),
      };
      return {
        instanceId,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: instanceId },
        displayName: undefined,
        enabled: true,
        snapshot: { getSnapshot: Effect.succeed(snapshot) } as ProviderInstance["snapshot"],
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: TextGeneration.TextGeneration.of({
          generateCommitMessage: () => Effect.die("unused"),
          generatePrContent: () => Effect.die("unused"),
          generateBranchName: () => Effect.die("unused"),
          generateReviewGuide: () => Effect.die("unused"),
          generateTranscriptionPostProcessing: () => Effect.die("unused"),
          generateThreadTitle: (input) =>
            Effect.sync(() => {
              calls.push(input.modelSelection);
              return { title: "Generated title" };
            }),
        }),
      };
    });
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed(instances),
            getInstance: (id) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === id)),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              // Harness disables non-Codex drivers by default; opt the fallback in explicitly.
              [fallback]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { customModels: [threadDefault.model] },
              },
            },
            defaultModelSelection: threadDefault,
            ...(primaryState.endsWith("fallback disabled for project")
              ? {
                  projectSettingsOverrides: {
                    [projectId]: { providerInstances: { [fallback]: { enabled: false } } },
                  },
                }
              : {}),
          }),
          Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
          Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
            resolveLink: () => Effect.die("unused"),
          }),
          ProviderInstallationGate.layer,
        ),
      ),
    );
    const generated = yield* service
      .generateThreadTitle({
        cwd: "/tmp",
        message: "hello",
        linkedContext: "",
        modelSelection:
          primaryState === "disabled, thread default model cannot generate text"
            ? threadDefault
            : selection,
        projectId,
      })
      .pipe(Effect.exit);
    if (primaryState === "disabled, fallback disabled for project") {
      expect(Exit.isFailure(generated)).toBe(true);
      expect(calls).toEqual([]);
      return;
    }
    expect(generated).toEqual(Exit.succeed({ title: "Generated title" }));
    expect(calls).toEqual([
      primaryState === "ready" ||
      primaryState === "pending" ||
      primaryState === "not installed, fallback disabled for project" ||
      primaryState === "signed out, fallback failed"
        ? selection
        : primaryState === "not installed, fallback model cannot generate text" ||
            primaryState === "disabled, thread default model cannot generate text"
          ? {
              instanceId: fallback,
              model:
                DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")],
            }
          : threadDefault,
    ]);
  }),
);

it.effect(
  "a review guide aimed at a text generator falls back to an agent that can read the checkout",
  () =>
    Effect.gen(function* () {
      const claude = ProviderInstanceId.make("claudeAgent");
      const driver = ProviderDriverKind.make("claudeAgent");
      const calls: ModelSelection[] = [];
      const instance = {
        instanceId: claude,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: claude },
        displayName: undefined,
        enabled: true,
        snapshot: {
          getSnapshot: Effect.succeed<ServerProvider>({
            instanceId: claude,
            driver,
            enabled: true,
            installed: true,
            status: "ready",
            auth: { status: "authenticated" },
            version: null,
            checkedAt: "1970-01-01T00:00:00Z",
            models: [],
            slashCommands: [],
            skills: [],
          }),
        } as ProviderInstance["snapshot"],
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: TextGeneration.TextGeneration.of({
          generateCommitMessage: () => Effect.die("unused"),
          generatePrContent: () => Effect.die("unused"),
          generateBranchName: () => Effect.die("unused"),
          generateThreadTitle: () => Effect.die("unused"),
          generateTranscriptionPostProcessing: () => Effect.die("unused"),
          generateReviewGuide: (input) =>
            Effect.sync(() => {
              calls.push(input.modelSelection);
              return {} as TextGeneration.ReviewGuideGenerationResult;
            }),
        }),
      } satisfies ProviderInstance;
      const serviceWith = (instances: ReadonlyArray<ProviderInstance>) =>
        TextGeneration.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed(instances),
                getInstance: (id) =>
                  Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
              }),
              ServerSettings.layerTest({
                providerInstances: { [claude]: { driver, enabled: true } },
              }),
              Layer.mock(TextGenerators.TextGenerators)({
                runner: (id) =>
                  Effect.succeed(
                    id === "openrouter"
                      ? () => Effect.die("a text generator cannot investigate")
                      : undefined,
                  ),
              }),
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.die("unused"),
              }),
              ProviderInstallationGate.layer,
            ),
          ),
        );
      const input = {
        cwd: "/tmp",
        projectCwd: "/tmp",
        number: 1,
        title: "Change",
        description: "",
        baseBranch: "main",
        baseCommit: "abc",
        settledReview: "",
        modelSelection: {
          instanceId: ProviderInstanceId.make("openrouter"),
          model: "some/model",
        },
      };
      yield* (yield* serviceWith([instance])).generateReviewGuide(input);
      expect(calls.map((selection) => selection.instanceId)).toEqual([claude]);

      // With no agent ready, it says what is missing instead of looking up a provider by that id.
      const failure = yield* Effect.flip((yield* serviceWith([])).generateReviewGuide(input));
      expect(failure.detail).toMatch(
        /^Review guides need a coding agent that can read the checkout/,
      );
    }),
);
