import {
  TRITONAI_MODEL_HUB_URL,
  UCSD_AI_BASE_URL_ENV,
  type ModelCapabilities,
  type ProviderOptionDescriptor,
  type ServerProvider,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { ServerConfig } from "../config.ts";
import { managedConfig, tritonAiHostedModelIds } from "../managedPolicy.ts";

const TRITONAI_MODEL_HUB_STARTUP_DELAY_MS = 2_000;
const TRITONAI_MODEL_HUB_POLL_INTERVAL_MS = 4 * 60 * 60 * 1_000;
const TRITONAI_MODEL_HUB_ON_DEMAND_TTL_MS = 15 * 60 * 1_000;
const TRITONAI_MODEL_HUB_FAILURE_BACKOFF_MS = 5 * 60 * 1_000;
const TRITONAI_MODEL_HUB_FETCH_TIMEOUT_MS = 10_000;
const TRITONAI_MODEL_HUB_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TRITONAI_MODEL_HUB_MAX_NAME_CHARS = 128;
const TRITONAI_MODEL_HUB_CACHE_FILE = "tritonai-model-hub-cache.json";
const REASONING_EFFORT_TOKEN_PATTERN = /^[a-z0-9_-]{1,32}$/u;

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

export interface TritonAiModelHubEntry {
  readonly realModelName?: string;
  readonly supportedReasoningEfforts?: ReadonlyArray<string>;
  readonly defaultReasoningEffort?: string;
}

export type TritonAiModelHubMetadata = Readonly<Record<string, TritonAiModelHubEntry>>;

const EMPTY_MODEL_HUB_METADATA: TritonAiModelHubMetadata = {};

const ModelHubCacheEntrySchema = Schema.Struct({
  realModelName: Schema.optionalKey(Schema.String),
  supportedReasoningEfforts: Schema.optionalKey(Schema.Array(Schema.String)),
  defaultReasoningEffort: Schema.optionalKey(Schema.String),
});

const ModelHubCacheFile = Schema.Struct({
  version: Schema.Literal(2),
  fetchedAtMs: Schema.Number,
  models: Schema.Record(Schema.String, ModelHubCacheEntrySchema),
});

const decodeModelHubCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    ModelHubCacheFile as unknown as Schema.Codec<typeof ModelHubCacheFile.Type>,
  ),
);

const encodeModelHubCache = Schema.encodeEffect(
  Schema.fromJsonString(
    ModelHubCacheFile as unknown as Schema.Codec<typeof ModelHubCacheFile.Type>,
  ),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeRealModelName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/[\r\n\t]+/gu, " ").trim();
  if (normalized.length === 0 || normalized.length > TRITONAI_MODEL_HUB_MAX_NAME_CHARS) {
    return undefined;
  }
  return normalized;
}

function sanitizeReasoningEffort(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!REASONING_EFFORT_TOKEN_PATTERN.test(normalized)) {
    return undefined;
  }
  return normalized;
}

function sanitizeSupportedReasoningEfforts(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const efforts: string[] = [];
  for (const candidate of value) {
    const effort = sanitizeReasoningEffort(candidate);
    if (!effort || seen.has(effort)) continue;
    seen.add(effort);
    efforts.push(effort);
  }
  return efforts.length > 0 ? efforts : undefined;
}

function buildEntry(input: {
  readonly realModelName?: unknown;
  readonly supportedReasoningEfforts?: unknown;
  readonly defaultReasoningEffort?: unknown;
}): TritonAiModelHubEntry | undefined {
  const realModelName = sanitizeRealModelName(input.realModelName);
  const supportedReasoningEfforts = sanitizeSupportedReasoningEfforts(
    input.supportedReasoningEfforts,
  );
  const rawDefault = sanitizeReasoningEffort(input.defaultReasoningEffort);
  const defaultReasoningEffort =
    supportedReasoningEfforts !== undefined
      ? rawDefault && supportedReasoningEfforts.includes(rawDefault)
        ? rawDefault
        : supportedReasoningEfforts.includes("high")
          ? "high"
          : supportedReasoningEfforts[0]
      : rawDefault;

  if (realModelName === undefined && supportedReasoningEfforts === undefined) {
    return undefined;
  }
  return {
    ...(realModelName !== undefined ? { realModelName } : {}),
    ...(supportedReasoningEfforts !== undefined ? { supportedReasoningEfforts } : {}),
    ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
  };
}

export function resolveTritonAiModelHubUrl(environment: NodeJS.ProcessEnv = process.env): string {
  const configuredBaseUrl = environment[UCSD_AI_BASE_URL_ENV]?.trim();
  if (!configuredBaseUrl) return TRITONAI_MODEL_HUB_URL;
  try {
    const parsed = new URL(configuredBaseUrl);
    if (parsed.protocol !== "https:") return TRITONAI_MODEL_HUB_URL;
    return `${parsed.origin}/public/model_hub`;
  } catch {
    return TRITONAI_MODEL_HUB_URL;
  }
}

/**
 * Parse `/public/model_hub` (array or `{ data }`) for managed on-prem groups.
 * Returns `null` when the payload does not contain a valid row list.
 */
export function parseTritonAiModelHubResponse(
  payload: unknown,
  allowedModelGroups: ReadonlySet<string> = tritonAiHostedModelIds,
): TritonAiModelHubMetadata | null {
  const rows = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.data)
      ? payload.data
      : null;
  if (rows === null) {
    return null;
  }
  const models: Record<string, TritonAiModelHubEntry> = {};
  for (const row of rows) {
    if (!isRecord(row) || typeof row.model_group !== "string") continue;
    const modelGroup = row.model_group.trim();
    if (!allowedModelGroups.has(modelGroup)) continue;
    const metadata = isRecord(row.custom_metadata) ? row.custom_metadata : null;
    const entry = buildEntry({
      realModelName: metadata?.real_model_name,
      supportedReasoningEfforts: row.supported_reasoning_efforts,
      defaultReasoningEffort: metadata?.default_reasoning_effort,
    });
    if (entry) {
      models[modelGroup] = entry;
    }
  }
  return models;
}

function sameModelHubMetadata(
  left: TritonAiModelHubMetadata,
  right: TritonAiModelHubMetadata,
): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.hasOwn(right, key) && Equal.equals(left[key], right[key]));
}

function filterCachedModelHubMetadata(
  cached: Readonly<Record<string, TritonAiModelHubEntry>>,
  allowedModelGroups: ReadonlySet<string>,
): TritonAiModelHubMetadata {
  const filtered: Record<string, TritonAiModelHubEntry> = {};
  for (const [modelGroup, rawEntry] of Object.entries(cached)) {
    if (!allowedModelGroups.has(modelGroup)) continue;
    const entry = buildEntry(rawEntry);
    if (entry) filtered[modelGroup] = entry;
  }
  return filtered;
}

function reasoningEffortLabel(effort: string): string {
  return REASONING_EFFORT_LABELS[effort] ?? effort;
}

function buildReasoningEffortDescriptor(
  supportedReasoningEfforts: ReadonlyArray<string>,
  defaultReasoningEffort: string | undefined,
): ProviderOptionDescriptor {
  const resolvedDefault =
    defaultReasoningEffort && supportedReasoningEfforts.includes(defaultReasoningEffort)
      ? defaultReasoningEffort
      : supportedReasoningEfforts.includes("high")
        ? "high"
        : supportedReasoningEfforts[0]!;
  return {
    id: "reasoningEffort",
    label: "Reasoning",
    type: "select",
    options: supportedReasoningEfforts.map((effort) =>
      effort === resolvedDefault
        ? { id: effort, label: reasoningEffortLabel(effort), isDefault: true }
        : { id: effort, label: reasoningEffortLabel(effort) },
    ),
    currentValue: resolvedDefault,
  };
}

function mergeModelCapabilitiesWithReasoning(
  existing: ModelCapabilities | null,
  supportedReasoningEfforts: ReadonlyArray<string>,
  defaultReasoningEffort: string | undefined,
): ModelCapabilities {
  const nextDescriptor = buildReasoningEffortDescriptor(
    supportedReasoningEfforts,
    defaultReasoningEffort,
  );
  const existingDescriptors = existing?.optionDescriptors ?? [];
  const hasExistingReasoning = existingDescriptors.some(
    (descriptor) => descriptor.id === "reasoningEffort",
  );
  const nextDescriptors = hasExistingReasoning
    ? existingDescriptors.map((descriptor) =>
        descriptor.id === "reasoningEffort" ? nextDescriptor : descriptor,
      )
    : [...existingDescriptors, nextDescriptor];
  return createModelCapabilities({
    ...(existing?.inputModalities !== undefined
      ? { inputModalities: existing.inputModalities }
      : {}),
    optionDescriptors: nextDescriptors,
  });
}

function baselineHostedModelCapabilities(slug: string): ModelCapabilities | undefined {
  const model = managedConfig.models.catalog.find(
    (candidate) => candidate.route === "on-prem" && candidate.id === slug,
  );
  return model?.capabilities;
}

function restoreBaselineReasoningCapabilities(
  existing: ModelCapabilities | null,
  baseline: ModelCapabilities | undefined,
): ModelCapabilities | null {
  const baselineReasoning = baseline?.optionDescriptors?.find(
    (descriptor) => descriptor.id === "reasoningEffort",
  );
  if (!baselineReasoning) return existing;
  const existingDescriptors = existing?.optionDescriptors ?? [];
  const hasExistingReasoning = existingDescriptors.some(
    (descriptor) => descriptor.id === "reasoningEffort",
  );
  const nextDescriptors = hasExistingReasoning
    ? existingDescriptors.map((descriptor) =>
        descriptor.id === "reasoningEffort" ? baselineReasoning : descriptor,
      )
    : [...existingDescriptors, baselineReasoning];
  return createModelCapabilities({
    ...(existing?.inputModalities !== undefined
      ? { inputModalities: existing.inputModalities }
      : {}),
    optionDescriptors: nextDescriptors,
  });
}

/**
 * Apply resolved `model_hub` metadata (`real_model_name` subtitle and dynamic
 * `supported_reasoning_efforts` / `default_reasoning_effort`) onto the managed
 * on-prem Codex provider's models without mutating other providers or models.
 */
export function applyTritonAiModelHubMetadata(
  provider: ServerProvider,
  modelHubMetadata: TritonAiModelHubMetadata,
  options?: {
    readonly onPremInstanceId?: string;
    readonly hostedModelIds?: ReadonlySet<string>;
    readonly baselineCapabilities?: Readonly<Record<string, ModelCapabilities | undefined>>;
  },
): ServerProvider {
  const onPremInstanceId =
    options?.onPremInstanceId ?? managedConfig.provider.routes.onPrem.instanceId;
  const hostedModelIds = options?.hostedModelIds ?? tritonAiHostedModelIds;
  if (provider.driver !== "codex" || provider.instanceId !== onPremInstanceId) {
    return provider;
  }

  let changed = false;
  const nextModels = provider.models.map((model) => {
    if (!hostedModelIds.has(model.slug)) return model;
    const entry = Object.hasOwn(modelHubMetadata, model.slug)
      ? modelHubMetadata[model.slug]
      : undefined;

    const nextSubtitle = entry?.realModelName;
    const baseline =
      options?.baselineCapabilities && Object.hasOwn(options.baselineCapabilities, model.slug)
        ? options.baselineCapabilities[model.slug]
        : baselineHostedModelCapabilities(model.slug);
    const nextCapabilities =
      entry?.supportedReasoningEfforts && entry.supportedReasoningEfforts.length > 0
        ? mergeModelCapabilitiesWithReasoning(
            model.capabilities,
            entry.supportedReasoningEfforts,
            entry.defaultReasoningEffort,
          )
        : restoreBaselineReasoningCapabilities(model.capabilities, baseline);

    const subtitleChanged = model.subtitle !== nextSubtitle;
    const capabilitiesChanged = !Equal.equals(model.capabilities, nextCapabilities);
    if (!subtitleChanged && !capabilitiesChanged) {
      return model;
    }

    changed = true;
    const { subtitle: _removedSubtitle, ...rest } = model;
    return {
      ...rest,
      ...(nextSubtitle !== undefined ? { subtitle: nextSubtitle } : {}),
      capabilities: nextCapabilities,
    };
  });

  return changed ? { ...provider, models: nextModels } : provider;
}

export class TritonAiModelHub extends Context.Service<
  TritonAiModelHub,
  {
    /** Instant in-memory read; never waits on the network. */
    readonly current: Effect.Effect<TritonAiModelHubMetadata>;
    /** Trigger a cooldown-bounded refresh (e.g. when opening the model picker). */
    readonly refreshOnDemand: Effect.Effect<TritonAiModelHubMetadata>;
    /** Subscribe synchronously inside a scope so startup emissions cannot be missed. */
    readonly subscribeChanges: Effect.Effect<
      PubSub.Subscription<TritonAiModelHubMetadata>,
      never,
      Scope.Scope
    >;
    /** Emits whenever the resolved model metadata map changes. */
    readonly streamChanges: Stream.Stream<TritonAiModelHubMetadata>;
  }
>()("t3/provider/TritonAiModelHub") {}

export interface TritonAiModelHubOptions {
  readonly url?: string;
  readonly allowedModelGroups?: ReadonlySet<string>;
  readonly startupDelayMs?: number;
  readonly pollIntervalMs?: number;
  readonly onDemandTtlMs?: number;
  readonly failureBackoffMs?: number;
  readonly enableBackgroundPolling?: boolean;
}

const readBoundedResponseText = Effect.fn("TritonAiModelHub.readBoundedResponseText")(function* (
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
) {
  const contentLength = Number(response.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return null;
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let exceeded = false;
  yield* response.stream.pipe(
    Stream.takeUntil(() => exceeded),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          exceeded = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      }),
    ),
  );
  if (exceeded) return null;
  return Buffer.concat(chunks, totalBytes).toString("utf8");
});

const make = Effect.fn("TritonAiModelHub.make")(function* (options: TritonAiModelHubOptions = {}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const httpClient = yield* HttpClient.HttpClient;

  const url = options.url ?? resolveTritonAiModelHubUrl();
  const allowedModelGroups = options.allowedModelGroups ?? tritonAiHostedModelIds;
  const startupDelayMs = options.startupDelayMs ?? TRITONAI_MODEL_HUB_STARTUP_DELAY_MS;
  const pollIntervalMs = options.pollIntervalMs ?? TRITONAI_MODEL_HUB_POLL_INTERVAL_MS;
  const onDemandTtlMs = options.onDemandTtlMs ?? TRITONAI_MODEL_HUB_ON_DEMAND_TTL_MS;
  const failureBackoffMs = options.failureBackoffMs ?? TRITONAI_MODEL_HUB_FAILURE_BACKOFF_MS;
  const enableBackgroundPolling = options.enableBackgroundPolling ?? true;

  const cachePath = path.join(config.stateDir, TRITONAI_MODEL_HUB_CACHE_FILE);
  const changesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<TritonAiModelHubMetadata>(),
    PubSub.shutdown,
  );

  const diskCache = yield* fileSystem.readFileString(cachePath).pipe(
    Effect.flatMap((raw) => decodeModelHubCache(raw)),
    Effect.catchCause(() => Effect.succeed(null)),
  );
  const initialMetadata = diskCache
    ? filterCachedModelHubMetadata(diskCache.models, allowedModelGroups)
    : EMPTY_MODEL_HUB_METADATA;

  const metadataRef = yield* Ref.make<TritonAiModelHubMetadata>(initialMetadata);
  const timingRef = yield* Ref.make<{
    readonly fetchedAtMs: number | null;
    readonly lastAttemptMs: number | null;
  }>({
    fetchedAtMs: diskCache?.fetchedAtMs ?? null,
    lastAttemptMs: null,
  });
  const refreshSemaphore = yield* Semaphore.make(1);

  const refresh = Effect.fn("TritonAiModelHub.refresh")(function* (force: boolean, ttlMs: number) {
    const now = yield* Clock.currentTimeMillis;
    const timing = yield* Ref.get(timingRef);
    const isWithin = (sinceMs: number | null, windowMs: number) =>
      sinceMs !== null && now >= sinceMs && now - sinceMs < windowMs;
    if (!force && isWithin(timing.fetchedAtMs, ttlMs)) {
      return yield* Ref.get(metadataRef);
    }
    if (!force && isWithin(timing.lastAttemptMs, failureBackoffMs)) {
      return yield* Ref.get(metadataRef);
    }

    yield* Ref.update(timingRef, (current) => ({ ...current, lastAttemptMs: now }));

    const fetched = yield* httpClient
      .execute(
        HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("Accept", "application/json")),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) =>
          readBoundedResponseText(response, TRITONAI_MODEL_HUB_MAX_RESPONSE_BYTES).pipe(
            Effect.map((text) => {
              if (text === null) return null;
              try {
                return parseTritonAiModelHubResponse(JSON.parse(text), allowedModelGroups);
              } catch {
                return null;
              }
            }),
          ),
        ),
        Effect.timeout(TRITONAI_MODEL_HUB_FETCH_TIMEOUT_MS),
        Effect.catchCause(() => Effect.succeed(null)),
      );

    if (fetched === null) {
      return yield* Ref.get(metadataRef);
    }

    const completedAt = yield* Clock.currentTimeMillis;
    const previous = yield* Ref.getAndSet(metadataRef, fetched);
    yield* Ref.update(timingRef, (current) => ({ ...current, fetchedAtMs: completedAt }));

    yield* encodeModelHubCache({
      version: 2,
      fetchedAtMs: completedAt,
      models: { ...fetched },
    }).pipe(
      Effect.flatMap((content) =>
        writeFileStringAtomically({ filePath: cachePath, contents: content }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      ),
      Effect.ignoreCause,
    );

    if (!sameModelHubMetadata(previous, fetched)) {
      yield* PubSub.publish(changesPubSub, fetched);
    }
    return fetched;
  });

  const synchronizedRefresh = (force: boolean, ttlMs: number) =>
    refreshSemaphore.withPermits(1)(refresh(force, ttlMs));

  if (enableBackgroundPolling) {
    const pollOnce = synchronizedRefresh(true, pollIntervalMs).pipe(Effect.ignoreCause);
    yield* Effect.gen(function* () {
      if (startupDelayMs > 0) {
        yield* Effect.sleep(Duration.millis(startupDelayMs));
      } else {
        yield* Effect.yieldNow;
      }
      yield* pollOnce.pipe(Effect.repeat(Schedule.spaced(Duration.millis(pollIntervalMs))));
    }).pipe(Effect.forkScoped);
  }

  return {
    current: Ref.get(metadataRef),
    refreshOnDemand: synchronizedRefresh(false, onDemandTtlMs),
    subscribeChanges: PubSub.subscribe(changesPubSub),
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
  } satisfies TritonAiModelHub["Service"];
});

export const layer = Layer.effect(TritonAiModelHub, make());

export const makeLayer = (options: TritonAiModelHubOptions) =>
  Layer.effect(TritonAiModelHub, make(options));
