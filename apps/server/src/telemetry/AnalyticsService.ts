/**
 * Buffer product events for Plausible with a random install ID (aid).
 * This identifies installations, not people.
 * @module AnalyticsService
 */
import {
  Architecture as HostProcessArchitecture,
  Platform as HostProcessPlatform,
} from "@t3tools/shared/HostProcess";
import { isCiEnvironment, isDoNotTrackSet } from "@t3tools/shared/otelEnvironment";
import type { ClientOs } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { getAnonymousInstallId, type TelemetryOwner } from "./Identify.ts";

interface BufferedAnalyticsEvent {
  readonly event: string;
  readonly properties: Readonly<Record<string, PlausiblePropertyValue>>;
  /** Sent without the install ID, so it links to nothing else. */
  readonly anonymous?: true;
}

const PLAUSIBLE_EVENTS_ENDPOINT = "https://tritonai-analytics.ucsd.edu/api/event";
const PLAUSIBLE_SITE_ID = "tritonai-harness";
const TELEMETRY_FLUSH_INTERVAL_MS = 30_000;
const TELEMETRY_REQUEST_TIMEOUT_MS = 5_000;
const TELEMETRY_SHUTDOWN_TIMEOUT_MS = 5_000;
const TELEMETRY_RETRY_MAX_DELAY_MS = 5 * 60_000;

const PUBLIC_PROVIDER_VALUES = new Set(["claudeAgent", "codex", "cursor", "grok", "opencode"]);

// Plausible accepts at most 30 props per event, including the common props added in sendEvent.
// Keep the largest entry at 20 or fewer.
const CLIENT_EVENT_PROPERTIES = [
  "surface",
  "clientAppVersion",
  "clientOs",
  "clientOsMajorVersion",
  "clientDeviceType",
  "webDeployment",
  "connectionMethod",
] as const;

const PLAUSIBLE_EVENT_PROPERTIES = {
  "server.boot.heartbeat": ["threadCount", "projectCount", "firstThreadMonth"],
  "thread.created": ["runtimeMode", "interactionMode"],
  "client.connected": CLIENT_EVENT_PROPERTIES,
  "client.thread.started": CLIENT_EVENT_PROPERTIES,
  "client.turn.requested": CLIENT_EVENT_PROPERTIES,
  "provider.turn.completed": [
    "provider",
    "terminalStatus",
    "interactionMode",
    "runtimeMode",
    "durationMs",
    "mixedModels",
    "usageStatus",
    "usageScope",
    "hasSubagents",
    "inputTokens",
    "cachedInputTokens",
    "cacheCreationTokens",
    "outputTokens",
    "reasoningTokens",
  ],
  "provider.runtime_mode.changed": ["provider", "from", "to"],
  "provider.thread.compacted": ["provider"],
  "provider.session.recovered": ["provider", "strategy"],
  "provider.session.stopped": ["provider"],
  "provider.session.started": ["provider", "runtimeMode", "hasResumeCursor", "hasCwd"],
  "provider.turn.sent": ["provider", "interactionMode", "attachmentCount"],
  "provider.turn.interrupted": ["provider"],
  "provider.request.responded": ["provider", "decision"],
  "provider.conversation.rolled_back": ["provider", "turns"],
  "provider.sessions.stopped_all": ["sessionCount"],
  "ideas.viewed": ["visibleCount", "personalCount", "toolCount", "starterCount"],
  "ideas.feedback": ["kind", "section"],
  "ideas.sent": ["section"],
  "ideas.generated": ["requested", "outcome", "generatedCount", "starterCount"],
  "onboarding.started": CLIENT_EVENT_PROPERTIES,
  "onboarding.chapter-completed": [...CLIENT_EVENT_PROPERTIES, "chapter"],
  "onboarding.chapter-later": [...CLIENT_EVENT_PROPERTIES, "chapter"],
  "onboarding.help-opened": [...CLIENT_EVENT_PROPERTIES, "chapter"],
} as const satisfies Readonly<Record<string, ReadonlyArray<string>>>;

const TelemetryEnvConfig = Config.all({
  plausibleEventsEndpoint: Config.String("TRITONAI_PLAUSIBLE_EVENTS_ENDPOINT").pipe(
    Config.withDefault(PLAUSIBLE_EVENTS_ENDPOINT),
  ),
  plausibleSiteId: Config.String("TRITONAI_PLAUSIBLE_SITE_ID").pipe(
    Config.withDefault(PLAUSIBLE_SITE_ID),
  ),
  enabled: Config.Boolean("T3CODE_TELEMETRY_ENABLED").pipe(Config.option),
  maxBufferedEvents: Config.Number("T3CODE_TELEMETRY_MAX_BUFFERED_EVENTS").pipe(
    Config.withDefault(1_000),
  ),
  wslDistroName: Config.String("WSL_DISTRO_NAME").pipe(Config.option),
});

// Users name or import their own distros, so only well-known families are reported.
const WSL_DISTRO_FAMILIES = [
  ["ubuntu", "Ubuntu"],
  ["debian", "Debian"],
  ["kali", "Kali"],
  ["opensuse", "openSUSE"],
  ["suse", "SUSE"],
  ["sles", "SUSE"],
  ["oraclelinux", "OracleLinux"],
  ["almalinux", "AlmaLinux"],
  ["rockylinux", "RockyLinux"],
  ["fedora", "Fedora"],
  ["archlinux", "Arch"],
  ["alpine", "Alpine"],
  ["nixos", "NixOS"],
  ["pengwin", "Pengwin"],
  ["docker-desktop", "docker-desktop"],
] as const;

export const wslDistroFamily = (distroName: string): string | undefined => {
  const name = distroName.trim().toLowerCase();
  if (name === "") return undefined;
  return WSL_DISTRO_FAMILIES.find(([prefix]) => name.startsWith(prefix))?.[1] ?? "other";
};

// Plausible custom properties accept scalar strings, numbers, and booleans.
type PlausiblePropertyValue = string | number | boolean;

function toPublicPlausibleProperty(
  key: string,
  value: unknown,
): PlausiblePropertyValue | undefined {
  if (key === "provider" && typeof value === "string") {
    return PUBLIC_PROVIDER_VALUES.has(value) ? value : "other";
  }
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

/** Equal-jitter delay keeps successful clients spread out and backs off outages. */
function telemetryFlushDelayMs(consecutiveFailures: number, randomUnit: number): number {
  const boundedFailures = Math.max(0, Math.floor(consecutiveFailures));
  const retryExponent = Math.min(Math.max(0, boundedFailures - 1), 20);
  const ceiling =
    boundedFailures === 0
      ? TELEMETRY_FLUSH_INTERVAL_MS
      : Math.min(TELEMETRY_FLUSH_INTERVAL_MS * 2 ** retryExponent, TELEMETRY_RETRY_MAX_DELAY_MS);
  const boundedRandom = Math.min(1, Math.max(0, randomUnit));
  return Math.round(ceiling / 2 + (ceiling / 2) * boundedRandom);
}

function toPlausibleProperties(
  event: string,
  properties: Readonly<Record<string, unknown>> | undefined,
): Record<string, PlausiblePropertyValue> | null {
  if (!Object.hasOwn(PLAUSIBLE_EVENT_PROPERTIES, event)) return null;
  const allowedKeys = PLAUSIBLE_EVENT_PROPERTIES[event as keyof typeof PLAUSIBLE_EVENT_PROPERTIES];
  if (!properties) return {};

  const sanitized: Record<string, PlausiblePropertyValue> = {};
  for (const key of allowedKeys) {
    if (!Object.hasOwn(properties, key)) continue;
    const value = toPublicPlausibleProperty(key, properties[key]);
    if (value !== undefined) sanitized[key] = value;
  }
  return sanitized;
}

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    /**
     * Record an allow-listed event for best-effort buffered Plausible delivery. Whether the
     * event was queued to send; false when telemetry is off or the event is not allow-listed.
     * An `anonymous` event is sent without the install ID.
     */
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
      options?: { readonly anonymous?: boolean },
    ) => Effect.Effect<boolean>;

    /** Best-effort bounded flush of currently queued telemetry events. */
    readonly flush: Effect.Effect<void>;

    /**
     * Upstream reports install owners (T3 Connect accounts and client devices). TritonAI
     * Harness sends only allow-listed product events to Plausible, so owners are never sent.
     */
    readonly recordOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;
  }
>()("t3/telemetry/AnalyticsService") {}

export interface AnalyticsServiceOptions {
  readonly requestTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
}

function serverOsFromNodePlatform(platform: string): ClientOs {
  switch (platform) {
    case "darwin":
      return "macOS";
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    case "android":
      return "Android";
    default:
      return "other";
  }
}

function positiveMilliseconds(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

const makeWithOptions = Effect.fn("AnalyticsService.makeWithOptions")(function* (
  options: AnalyticsServiceOptions = {},
) {
  const telemetryConfig = yield* TelemetryEnvConfig;
  const policy = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);
  const environment = yield* HostProcess.Environment;
  // CI runners do not report usage unless they opt in explicitly.
  const enabledAtStartup = Option.getOrElse(
    telemetryConfig.enabled,
    () => !isCiEnvironment(environment),
  );
  const telemetryEnabled = () =>
    enabledAtStartup &&
    !isDoNotTrackSet(environment) &&
    environment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING !== "1" &&
    environment.T3CODE_TELEMETRY_ENABLED !== "false" &&
    (Option.isNone(policy) || ManagedPolicy.deniedBy(policy.value, "telemetry") === undefined);
  const httpClient = yield* HttpClient.HttpClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const bufferRef = yield* Ref.make<ReadonlyArray<BufferedAnalyticsEvent>>([]);
  const deliveredEventCountRef = yield* Ref.make(0);
  const flushSemaphore = yield* Semaphore.make(1);
  const maxBufferedEvents = Math.max(0, Math.floor(telemetryConfig.maxBufferedEvents));
  const requestTimeoutMs = positiveMilliseconds(
    options.requestTimeoutMs,
    TELEMETRY_REQUEST_TIMEOUT_MS,
  );
  const shutdownTimeoutMs = positiveMilliseconds(
    options.shutdownTimeoutMs,
    TELEMETRY_SHUTDOWN_TIMEOUT_MS,
  );
  const clientType = serverConfig.mode === "desktop" ? "desktop-app" : "cli-web-client";
  const hostPlatform = yield* HostProcessPlatform;
  const hostArchitecture = yield* HostProcessArchitecture;
  const userAgent = `TritonAI-Harness/${packageJson.version}`;
  const eventUrl = `https://${telemetryConfig.plausibleSiteId}/`;
  // Opted-out installs never create an ID file.
  const identityContext = yield* Effect.context<Effect.Services<typeof getAnonymousInstallId>>();
  const readInstallId = getAnonymousInstallId.pipe(Effect.provide(identityContext));
  let installId: Option.Option<string> | undefined;

  const enqueueBufferedEvent = (
    event: string,
    properties: Readonly<Record<string, PlausiblePropertyValue>>,
    anonymous: boolean,
  ) =>
    Ref.modify(bufferRef, (current) => {
      const appended = [
        ...current,
        {
          event,
          properties,
          ...(anonymous ? { anonymous: true as const } : {}),
        } satisfies BufferedAnalyticsEvent,
      ];

      const next =
        appended.length > maxBufferedEvents
          ? appended.slice(appended.length - maxBufferedEvents)
          : appended;

      return [
        {
          size: next.length,
          dropped: next.length !== appended.length,
        } as const,
        next,
      ] as const;
    });

  const sendEvent = Effect.fn("AnalyticsService.sendEvent")(function* (
    event: BufferedAnalyticsEvent,
  ) {
    if (!telemetryEnabled()) return;
    if (event.anonymous !== true) installId ??= yield* readInstallId;

    const payload = {
      domain: telemetryConfig.plausibleSiteId,
      name: event.event,
      url: eventUrl,
      // An anonymous event carries only its own properties and the version.
      props:
        event.anonymous === true
          ? { ...event.properties, version: packageJson.version }
          : {
              ...event.properties,
              platform: hostPlatform,
              wsl: Option.isSome(telemetryConfig.wslDistroName),
              arch: hostArchitecture,
              version: packageJson.version,
              clientType,
              serverOs: serverOsFromNodePlatform(hostPlatform),
              serverArch: hostArchitecture,
              serverAppVersion: packageJson.version,
              serverMode: serverConfig.mode,
              ...(installId !== undefined && Option.isSome(installId)
                ? { aid: installId.value }
                : {}),
            },
    };

    yield* HttpClientRequest.post(telemetryConfig.plausibleEventsEndpoint).pipe(
      HttpClientRequest.setHeader("user-agent", userAgent),
      HttpClientRequest.bodyJson(payload),
      Effect.flatMap(httpClient.execute),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.interruptible,
      Effect.timeout(Duration.millis(requestTimeoutMs)),
    );
  });

  const requeueBufferedEvent = (event: BufferedAnalyticsEvent) =>
    Ref.update(bufferRef, (current) => {
      const restored = [event, ...current];
      return restored.length > maxBufferedEvents ? restored.slice(0, maxBufferedEvents) : restored;
    });

  const flushUnlocked = Effect.gen(function* () {
    while (true) {
      const event = yield* Ref.modify(bufferRef, (current) => {
        if (current.length === 0) {
          return [null, current] as const;
        }
        return [current[0] ?? null, current.slice(1)] as const;
      });

      if (event === null) {
        return;
      }

      yield* sendEvent(event).pipe(
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : requeueBufferedEvent(event))),
      );
      yield* Ref.update(deliveredEventCountRef, (count) => count + 1);
    }
  });

  const flushAttempt = Effect.gen(function* () {
    const deliveredBefore = yield* Ref.get(deliveredEventCountRef);
    const exit = yield* flushSemaphore
      .withPermit(flushUnlocked)
      .pipe(
        Effect.interruptible,
        Effect.timeout(Duration.millis(shutdownTimeoutMs)),
        Effect.result,
      );
    if (Result.isSuccess(exit)) return true;

    // A large healthy backlog can consume the scope budget after making
    // progress. Only apply outage backoff when nothing was delivered.
    const deliveredAfter = yield* Ref.get(deliveredEventCountRef);
    if (deliveredAfter > deliveredBefore) return true;

    yield* Effect.logWarning("Telemetry delivery unavailable; buffered events retained");
    return false;
  });

  const flush: AnalyticsService["Service"]["flush"] = flushAttempt.pipe(Effect.asVoid);

  const record: AnalyticsService["Service"]["record"] = Effect.fn("AnalyticsService.record")(
    function* (event, properties, options) {
      if (!telemetryEnabled()) return false;

      const plausibleProperties = toPlausibleProperties(event, properties);
      if (plausibleProperties === null) return false;

      const enqueueResult = yield* enqueueBufferedEvent(
        event,
        plausibleProperties,
        options?.anonymous === true,
      );
      if (enqueueResult.dropped) {
        yield* Effect.logDebug("analytics buffer full; dropping oldest event", {
          size: enqueueResult.size,
          incomingEvent: event,
        });
      }
      return true;
    },
  );

  const recordOwners: AnalyticsService["Service"]["recordOwners"] = () => Effect.void;

  if (enabledAtStartup) {
    yield* Effect.addFinalizer(() => flush);

    yield* Effect.gen(function* () {
      let consecutiveFailures = 0;
      while (true) {
        const randomUnit = yield* Random.next;
        yield* Effect.sleep(
          Duration.millis(telemetryFlushDelayMs(consecutiveFailures, randomUnit)),
        );
        const succeeded = yield* flushAttempt;
        consecutiveFailures = succeeded ? 0 : consecutiveFailures + 1;
      }
    }).pipe(Effect.forkScoped);
  }

  return AnalyticsService.of({ record, flush, recordOwners });
});

const make = makeWithOptions();

export const layer = Layer.effect(AnalyticsService, make);
