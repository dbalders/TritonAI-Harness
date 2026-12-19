// @effect-diagnostics nodeBuiltinImport:off -- Reads private local bridge file and calls loopback Chrome bridge.
import {
  ChromeBrowserToolError,
  type ChromeBrowserScreenshotResult,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as ServerConfig from "../config.ts";

const isChromeBrowserToolError = Schema.is(ChromeBrowserToolError);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface BridgeConnection {
  readonly port: number;
  readonly token: string;
}

interface ThreadChromeSession {
  readonly sessionId: string;
  readonly started: boolean;
  readonly stopped: boolean;
}

interface ThreadChromeSessionSnapshot {
  readonly listed: boolean;
  readonly activeIds: ReadonlyArray<string>;
  readonly stoppedIds: ReadonlyArray<string>;
}

const MAX_ACKNOWLEDGED_STOP_THREADS = 256;
const MAX_ACKNOWLEDGED_STOPS_PER_THREAD = 256;

function hasUnacknowledgedStoppedSession(
  stoppedIds: ReadonlyArray<string>,
  acknowledgedStoppedIds: ReadonlySet<string> | undefined,
): boolean {
  if (stoppedIds.length === 0) return false;
  if (!acknowledgedStoppedIds) return true;
  return stoppedIds.some((sessionId) => !acknowledgedStoppedIds.has(sessionId));
}

async function readStopAcksFile(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<Map<ThreadId, ReadonlySet<string>>> {
  const result = new Map<ThreadId, ReadonlySet<string>>();
  try {
    const handle = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 262144) return result;
      if (platform !== "win32" && (stat.mode & 0o077) !== 0) return result;
      const parsed: unknown = JSON.parse(await handle.readFile("utf8"));
      if (!isRecord(parsed)) return result;
      for (const [rawThreadId, rawIds] of Object.entries(parsed)) {
        if (result.size >= MAX_ACKNOWLEDGED_STOP_THREADS) break;
        if (!rawThreadId || !Array.isArray(rawIds)) continue;
        const ids = new Set<string>();
        for (const entry of rawIds) {
          if (ids.size >= MAX_ACKNOWLEDGED_STOPS_PER_THREAD) break;
          if (typeof entry === "string" && entry.length > 0 && entry.length <= 160) {
            ids.add(entry);
          }
        }
        if (ids.size > 0) {
          result.set(ThreadId.make(rawThreadId), ids);
        }
      }
      return result;
    } finally {
      await handle.close();
    }
  } catch {
    return result;
  }
}

async function writeStopAcksFile(
  filePath: string,
  acknowledgedByThread: ReadonlyMap<ThreadId, ReadonlySet<string>>,
): Promise<void> {
  const payload: Record<string, string[]> = {};
  let threadCount = 0;
  for (const [threadId, ids] of acknowledgedByThread) {
    if (threadCount >= MAX_ACKNOWLEDGED_STOP_THREADS) break;
    if (ids.size === 0) continue;
    payload[threadId] = Array.from(ids).slice(-MAX_ACKNOWLEDGED_STOPS_PER_THREAD);
    threadCount += 1;
  }
  const directory = NodePath.dirname(filePath);
  await NodeFSP.mkdir(directory, { recursive: true });
  const temporary = NodePath.join(
    directory,
    `.tmp-chrome-stop-acks-${NodeCrypto.randomUUID()}.json`,
  );
  try {
    const handle = await NodeFSP.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await NodeFSP.rename(temporary, filePath);
  } finally {
    await NodeFSP.unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

function threadSessionPrefix(threadId: ThreadId): string {
  const digest = NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 20);
  return `t3-${digest}`;
}

function createThreadSessionId(threadId: ThreadId): string {
  return `${threadSessionPrefix(threadId)}-${NodeCrypto.randomUUID().slice(0, 8)}`;
}

function matchesThreadSession(sessionId: string, threadId: ThreadId): boolean {
  const prefix = threadSessionPrefix(threadId);
  return sessionId === prefix || sessionId.startsWith(`${prefix}-`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validBridgeConnection(value: unknown): value is BridgeConnection {
  if (!isRecord(value)) return false;
  const { port, token } = value;
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 65535 &&
    typeof token === "string" &&
    /^[\x21-\x7e]{32,256}$/u.test(token)
  );
}

async function readBridgePointer(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<BridgeConnection | null> {
  try {
    const dirStat = await NodeFSP.lstat(NodePath.dirname(filePath));
    if (!dirStat.isDirectory()) return null;
    if (platform !== "win32" && (dirStat.mode & 0o077) !== 0) return null;
    const handle = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 4096) return null;
      if (platform !== "win32" && (stat.mode & 0o077) !== 0) return null;
      const parsed: unknown = JSON.parse(await handle.readFile("utf8"));
      return validBridgeConnection(parsed) ? parsed : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

const SESSION_STOPPED_MESSAGE =
  "The user stopped this Chrome browser task. Stop Chrome automation for this turn and ask the user before resuming.";

function formatBridgeError(code: string, message: string): ChromeBrowserToolError {
  if (code === "SESSION_STOPPED") {
    return new ChromeBrowserToolError({
      code,
      message: SESSION_STOPPED_MESSAGE,
    });
  }
  if (code === "SITE_ACCESS_REQUIRED") {
    return new ChromeBrowserToolError({
      code,
      message: `${message} Keep this Chrome task alive (do NOT call chrome_finish yet), ask the user to click Allow in the TritonAI Browser Chrome extension popup, and retry once they approve.`,
    });
  }
  if (code === "EXTENSION_DISCONNECTED") {
    return new ChromeBrowserToolError({
      code,
      message:
        "Chrome is not connected to the TritonAI Browser bridge. Ask the user to verify Chrome is open and connected in Settings > Browser > Chrome background browser.",
    });
  }
  return new ChromeBrowserToolError({ code, message });
}

function callBridgeHttp(
  connection: BridgeConnection,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  timeoutMs = 60_000,
): Effect.Effect<unknown, ChromeBrowserToolError> {
  return Effect.callback<unknown, ChromeBrowserToolError>((resume) => {
    const payload = body === undefined ? undefined : encodeJson(body);
    const request = NodeHttp.request(
      {
        host: "127.0.0.1",
        port: connection.port,
        method,
        path,
        timeout: timeoutMs,
        headers: {
          authorization: `Bearer ${connection.token}`,
          ...(payload === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            resume(
              Effect.fail(
                new ChromeBrowserToolError({
                  code: "INVALID_RESPONSE",
                  message: "The local Chrome bridge returned an invalid response.",
                }),
              ),
            );
            return;
          }
          const statusCode = response.statusCode ?? 500;
          if (statusCode < 200 || statusCode >= 300) {
            const errorObj = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
            const code = typeof errorObj?.code === "string" ? errorObj.code : "BRIDGE_ERROR";
            const message =
              typeof errorObj?.message === "string"
                ? errorObj.message
                : `Chrome bridge request failed (${statusCode}).`;
            resume(Effect.fail(formatBridgeError(code, message)));
            return;
          }
          resume(Effect.succeed(isRecord(parsed) && "result" in parsed ? parsed.result : parsed));
        });
      },
    );
    request.on("timeout", () => {
      request.destroy();
      resume(
        Effect.fail(
          new ChromeBrowserToolError({
            code: "TIMEOUT",
            message:
              "The Chrome browser command timed out. Its action may have completed; inspect the page before retrying.",
          }),
        ),
      );
    });
    request.on("error", () => {
      resume(
        Effect.fail(
          new ChromeBrowserToolError({
            code: "BRIDGE_UNREACHABLE",
            message:
              "The local Chrome bridge is not running. Enable Chrome background browser in Settings > Browser.",
          }),
        ),
      );
    });
    if (payload !== undefined) request.write(payload);
    request.end();
    return Effect.sync(() => {
      request.destroy();
    });
  });
}

export class ChromeBrowserService extends Context.Service<
  ChromeBrowserService,
  {
    readonly isConfigured: Effect.Effect<boolean>;
    readonly status: (
      threadId: ThreadId,
      options?: {
        readonly includeTabs?: boolean | undefined;
      },
    ) => Effect.Effect<unknown, ChromeBrowserToolError>;
    readonly execute: (input: {
      readonly threadId: ThreadId;
      readonly threadTitle?: string | undefined;
      readonly operation: string;
      readonly args?: Record<string, unknown>;
      readonly autoStart?: boolean;
      readonly timeoutMs?: number;
    }) => Effect.Effect<unknown, ChromeBrowserToolError>;
    readonly screenshot: (input: {
      readonly threadId: ThreadId;
      readonly threadTitle?: string | undefined;
      readonly tabId: number;
      readonly format?: "png" | "jpeg" | undefined;
      readonly fullPage?: boolean | undefined;
    }) => Effect.Effect<ChromeBrowserScreenshotResult, ChromeBrowserToolError>;
    readonly finishThread: (input: {
      readonly threadId: ThreadId;
      readonly keepTabs?: ReadonlyArray<{
        readonly tabId: number;
        readonly disposition: "deliverable" | "handoff" | "temporary";
      }>;
      readonly releaseTabIds?: ReadonlyArray<number>;
      readonly closeTabIds?: ReadonlyArray<number>;
    }) => Effect.Effect<unknown, ChromeBrowserToolError>;
    readonly clearUserStop: (threadId: ThreadId) => Effect.Effect<void>;
    readonly cleanupThread: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/chromeBrowser/ChromeBrowserService") {}

const make = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const stopAcksPath = NodePath.join(config.stateDir, "chrome-browser-stop-acks.json");
  const initialStopAcks = yield* Effect.tryPromise({
    try: () => readStopAcksFile(stopAcksPath, platform),
    catch: () => new Map<ThreadId, ReadonlySet<string>>(),
  }).pipe(Effect.orElseSucceed(() => new Map<ThreadId, ReadonlySet<string>>()));
  const sessionsRef = yield* Ref.make(new Map<ThreadId, ThreadChromeSession>());
  const acknowledgedStopsRef = yield* Ref.make(initialStopAcks);
  const persistSemaphore = yield* Semaphore.make(1);
  const pendingCleanupRef = yield* Ref.make(new Set<string>());
  const drainInFlightRef = yield* Ref.make(false);

  const persistStopAcks = persistSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const acknowledgedByThread = yield* Ref.get(acknowledgedStopsRef);
      yield* Effect.tryPromise({
        try: () => writeStopAcksFile(stopAcksPath, acknowledgedByThread),
        catch: () => undefined,
      }).pipe(Effect.ignore);
    }),
  );

  const readConnection = Effect.gen(function* () {
    const filePath = config.chromeBrowserBridgeFile;
    if (!filePath) return null;
    return yield* Effect.tryPromise({
      try: () => readBridgePointer(filePath, platform),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
  });

  const requireConnection = readConnection.pipe(
    Effect.filterOrFail(
      (connection): connection is BridgeConnection => connection !== null,
      () =>
        new ChromeBrowserToolError({
          code: "CHROME_NOT_ENABLED",
          message:
            "Chrome background browser is not enabled on this desktop. Turn it on in Settings > Browser > Chrome background browser.",
        }),
    ),
  );

  const getOrCreateSession = (threadId: ThreadId) =>
    Ref.modify(sessionsRef, (sessions) => {
      const existing = sessions.get(threadId);
      if (existing) return [existing, sessions] as const;
      const created: ThreadChromeSession = {
        sessionId: createThreadSessionId(threadId),
        started: false,
        stopped: false,
      };
      const next = new Map(sessions);
      next.set(threadId, created);
      return [created, next] as const;
    });

  const setActiveSession = (threadId: ThreadId, sessionId: string) =>
    Ref.modify(sessionsRef, (sessions) => {
      const active: ThreadChromeSession = {
        sessionId,
        started: true,
        stopped: false,
      };
      const next = new Map(sessions);
      next.set(threadId, active);
      return [active, next] as const;
    });

  const resetSession = (threadId: ThreadId) =>
    Ref.update(sessionsRef, (sessions) => {
      if (!sessions.has(threadId)) return sessions;
      const next = new Map(sessions);
      next.delete(threadId);
      return next;
    });

  const runCommand = Effect.fn("ChromeBrowserService.runCommand")(function* (
    connection: BridgeConnection,
    sessionId: string,
    operation: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* callBridgeHttp(
      connection,
      "POST",
      "/command",
      {
        sessionId,
        operation,
        args,
        ...(timeoutMs === undefined ? {} : { deadlineMs: now + timeoutMs }),
      },
      timeoutMs,
    ).pipe(
      Effect.mapError((error) =>
        isChromeBrowserToolError(error)
          ? error
          : new ChromeBrowserToolError({
              code: "BRIDGE_ERROR",
              message: "Chrome browser command failed.",
            }),
      ),
    );
  });

  const markSessionStopped = (threadId: ThreadId, expectedSessionId?: string) =>
    Ref.update(sessionsRef, (sessions) => {
      const existing = sessions.get(threadId);
      if (
        expectedSessionId !== undefined &&
        existing !== undefined &&
        existing.sessionId !== expectedSessionId
      ) {
        return sessions;
      }
      const next = new Map(sessions);
      next.set(threadId, {
        sessionId: expectedSessionId ?? existing?.sessionId ?? createThreadSessionId(threadId),
        started: false,
        stopped: true,
      });
      return next;
    });

  const parseThreadSessionSnapshot = (
    listed: unknown,
    threadId: ThreadId,
  ): ThreadChromeSessionSnapshot => {
    if (!Array.isArray(listed)) {
      return {
        listed: false,
        activeIds: [],
        stoppedIds: [],
      };
    }
    const activeIds: string[] = [];
    const stoppedIds: string[] = [];
    for (const entry of listed) {
      if (
        !isRecord(entry) ||
        typeof entry.sessionId !== "string" ||
        !matchesThreadSession(entry.sessionId, threadId)
      ) {
        continue;
      }
      if (entry.stopped === true) {
        stoppedIds.push(entry.sessionId);
      } else if (entry.ended !== true) {
        activeIds.push(entry.sessionId);
      }
    }
    return { listed: true, activeIds, stoppedIds };
  };

  const inspectThreadSessionsStrict = Effect.fn("ChromeBrowserService.inspectThreadSessionsStrict")(
    function* (connection: BridgeConnection, threadId: ThreadId, timeoutMs = 5_000) {
      const listed = yield* runCommand(
        connection,
        "harness-server-inspect",
        "session.list",
        {},
        timeoutMs,
      );
      return parseThreadSessionSnapshot(listed, threadId);
    },
  );

  const inspectThreadSessions = Effect.fn("ChromeBrowserService.inspectThreadSessions")(function* (
    connection: BridgeConnection,
    threadId: ThreadId,
    timeoutMs = 5_000,
  ) {
    return yield* inspectThreadSessionsStrict(connection, threadId, timeoutMs).pipe(
      Effect.orElseSucceed((): ThreadChromeSessionSnapshot => ({
        listed: false,
        activeIds: [],
        stoppedIds: [],
      })),
    );
  });

  const clearUserStop: ChromeBrowserService["Service"]["clearUserStop"] = Effect.fn(
    "ChromeBrowserService.clearUserStop",
  )(function* (threadId) {
    // Snapshot which Chrome sessions for this thread are ALREADY stopped at the exact start of
    // this explicit user-initiated turn. Only those already-stopped IDs are acknowledged: any
    // Stop pressed later during the turn will still have an unacknowledged ID and halt browsing,
    // while live active sessions remain in `sessionsRef` for `chrome_status` and follow-up calls.
    const connection = yield* readConnection;
    const inspected = connection
      ? yield* inspectThreadSessions(connection, threadId, 2_000)
      : ({ listed: false, activeIds: [], stoppedIds: [] } satisfies ThreadChromeSessionSnapshot);
    const stoppedIdSet = new Set(inspected.stoppedIds);
    const clearedStoppedSessionId = yield* Ref.modify(sessionsRef, (sessions) => {
      const existing = sessions.get(threadId);
      if (!existing) return [null, sessions] as const;
      if (!existing.stopped && !stoppedIdSet.has(existing.sessionId)) {
        return [null, sessions] as const;
      }
      const next = new Map(sessions);
      next.delete(threadId);
      return [existing.sessionId, next] as const;
    });
    if (clearedStoppedSessionId !== null) {
      stoppedIdSet.add(clearedStoppedSessionId);
    }
    const changed = yield* Ref.modify(acknowledgedStopsRef, (acknowledgedByThread) => {
      const existing = acknowledgedByThread.get(threadId);
      const nextSet = inspected.listed ? new Set<string>() : new Set(existing);
      for (const id of stoppedIdSet) {
        nextSet.add(id);
      }
      while (nextSet.size > MAX_ACKNOWLEDGED_STOPS_PER_THREAD) {
        const oldest = nextSet.values().next().value;
        if (oldest === undefined) break;
        nextSet.delete(oldest);
      }
      const prevSize = existing?.size ?? 0;
      const persistedChanged =
        nextSet.size !== prevSize || Array.from(nextSet).some((id) => !existing?.has(id));
      if (!persistedChanged) return [false, acknowledgedByThread] as const;
      const next = new Map(acknowledgedByThread);
      if (nextSet.size === 0) {
        next.delete(threadId);
      } else {
        if (!next.has(threadId) && next.size >= MAX_ACKNOWLEDGED_STOP_THREADS) {
          const oldest = next.keys().next().value;
          if (oldest !== undefined) next.delete(oldest);
        }
        next.set(threadId, nextSet);
      }
      return [true, next] as const;
    });
    if (changed) {
      yield* persistStopAcks;
    }
  });

  const ensureSessionStarted = Effect.fn("ChromeBrowserService.ensureSessionStarted")(function* (
    connection: BridgeConnection,
    threadId: ThreadId,
    threadTitle?: string,
  ) {
    const session = yield* getOrCreateSession(threadId);
    if (session.stopped) {
      return yield* new ChromeBrowserToolError({
        code: "SESSION_STOPPED",
        message: SESSION_STOPPED_MESSAGE,
      });
    }
    if (session.started) return session;
    // Reattach to an existing active Chrome session or restore a user-initiated Stop across server restarts.
    const threadSessions = yield* inspectThreadSessionsStrict(connection, threadId);
    const pendingCleanups = yield* Ref.get(pendingCleanupRef);
    const existingActiveId = threadSessions.activeIds.find((id) => !pendingCleanups.has(id));
    if (existingActiveId !== undefined) {
      return yield* setActiveSession(threadId, existingActiveId);
    }
    const acknowledged = (yield* Ref.get(acknowledgedStopsRef)).get(threadId);
    if (hasUnacknowledgedStoppedSession(threadSessions.stoppedIds, acknowledged)) {
      yield* markSessionStopped(threadId);
      return yield* new ChromeBrowserToolError({
        code: "SESSION_STOPPED",
        message: SESSION_STOPPED_MESSAGE,
      });
    }
    const taskName = (threadTitle?.trim() || "Harness task").slice(0, 80);
    yield* runCommand(
      connection,
      session.sessionId,
      "session.start",
      { name: taskName },
      15_000,
    ).pipe(
      Effect.tapError((error) =>
        error.code === "SESSION_STOPPED"
          ? markSessionStopped(threadId, session.sessionId)
          : Effect.void,
      ),
    );
    return yield* setActiveSession(threadId, session.sessionId);
  });

  const isConfigured = readConnection.pipe(Effect.map((connection) => connection !== null));

  const enqueuePendingCleanup = (sessionId: string) =>
    Ref.update(pendingCleanupRef, (current) => {
      if (current.has(sessionId)) return current;
      const next = new Set(current);
      if (next.size >= 64) {
        const oldest = next.values().next().value;
        if (oldest !== undefined) next.delete(oldest);
      }
      next.add(sessionId);
      return next;
    });

  const removePendingCleanup = (sessionId: string) =>
    Ref.update(pendingCleanupRef, (current) => {
      if (!current.has(sessionId)) return current;
      const next = new Set(current);
      next.delete(sessionId);
      return next;
    });

  const drainPendingCleanups = Effect.fn("ChromeBrowserService.drainPendingCleanups")(function* (
    connection: BridgeConnection,
  ) {
    const queued = Array.from(yield* Ref.get(pendingCleanupRef));
    for (const sessionId of queued) {
      const outcome = yield* Effect.exit(
        runCommand(connection, sessionId, "session.end", {}, 5_000),
      );
      if (
        outcome._tag === "Success" ||
        (outcome._tag === "Failure" &&
          outcome.cause.reasons.some(
            (reason) =>
              reason._tag === "Fail" &&
              isChromeBrowserToolError(reason.error) &&
              reason.error.code === "SESSION_INACTIVE",
          ))
      ) {
        yield* removePendingCleanup(sessionId);
      }
    }
  });

  const schedulePendingCleanupDrain = Effect.fn("ChromeBrowserService.schedulePendingCleanupDrain")(
    function* (connection: BridgeConnection) {
      const hasPending = (yield* Ref.get(pendingCleanupRef)).size > 0;
      if (!hasPending) return;
      const acquired = yield* Ref.modify(drainInFlightRef, (inFlight) =>
        inFlight ? ([false, true] as const) : ([true, true] as const),
      );
      if (!acquired) return;
      yield* Effect.forkIn(
        drainPendingCleanups(connection).pipe(
          Effect.ignore,
          Effect.ensuring(Ref.set(drainInFlightRef, false)),
        ),
        serviceScope,
      );
    },
  );

  const execute: ChromeBrowserService["Service"]["execute"] = Effect.fn(
    "ChromeBrowserService.execute",
  )(function* (input) {
    const connection = yield* requireConnection;
    yield* schedulePendingCleanupDrain(connection);
    const session =
      input.autoStart === false
        ? yield* getOrCreateSession(input.threadId)
        : yield* ensureSessionStarted(connection, input.threadId, input.threadTitle);
    if (session.stopped) {
      return yield* new ChromeBrowserToolError({
        code: "SESSION_STOPPED",
        message: SESSION_STOPPED_MESSAGE,
      });
    }
    return yield* runCommand(
      connection,
      session.sessionId,
      input.operation,
      input.args ?? {},
      input.timeoutMs,
    ).pipe(
      Effect.tapError((error) => {
        if (error.code === "SESSION_STOPPED") {
          return markSessionStopped(input.threadId, session.sessionId);
        }
        if (error.code === "SESSION_INACTIVE") {
          return resetSession(input.threadId);
        }
        return Effect.void;
      }),
    );
  });

  const status: ChromeBrowserService["Service"]["status"] = Effect.fn(
    "ChromeBrowserService.status",
  )(function* (threadId, options) {
    const connection = yield* readConnection;
    if (!connection) {
      return {
        enabled: false,
        connected: false,
        message:
          "Chrome background browser is off. Ask the user to enable it in Settings > Browser.",
      };
    }
    const bridgeStatus = yield* callBridgeHttp(connection, "GET", "/status", undefined, 5_000);
    const connected = isRecord(bridgeStatus) && bridgeStatus.connected === true;
    if (!connected) {
      return {
        enabled: true,
        connected: false,
        port: connection.port,
        message:
          "Bridge is running, waiting for the TritonAI Browser Chrome extension to connect in Chrome.",
      };
    }
    yield* schedulePendingCleanupDrain(connection);
    const sessions = yield* Ref.get(sessionsRef);
    const session = sessions.get(threadId);
    let stoppedByUser = session?.stopped === true;
    const access = session?.started
      ? yield* runCommand(connection, session.sessionId, "access.status", {}, 5_000).pipe(
          Effect.tapError((error) => {
            if (error.code === "SESSION_STOPPED") {
              stoppedByUser = true;
              return markSessionStopped(threadId, session.sessionId);
            }
            return Effect.void;
          }),
          Effect.orElseSucceed(() => null),
        )
      : null;
    const includeTabs = options?.includeTabs !== false;
    const allTabs =
      includeTabs && session?.started && !stoppedByUser
        ? yield* runCommand(connection, session.sessionId, "tabs.list", { limit: 100 }, 5_000).pipe(
            Effect.tapError((error) => {
              if (error.code === "SESSION_STOPPED") {
                stoppedByUser = true;
                return markSessionStopped(threadId, session.sessionId);
              }
              return Effect.void;
            }),
            Effect.orElseSucceed(() => null),
          )
        : null;
    const ownedTabs =
      isRecord(allTabs) && Array.isArray(allTabs.tabs)
        ? allTabs.tabs.filter((tab) => isRecord(tab) && tab.ownerSessionId === session?.sessionId)
        : [];
    return {
      enabled: true,
      connected: true,
      browser: isRecord(bridgeStatus) ? bridgeStatus.browser : "Chrome",
      ...(isRecord(bridgeStatus) && typeof bridgeStatus.profile === "string"
        ? { profile: bridgeStatus.profile }
        : {}),
      taskActive: session?.started === true && !stoppedByUser,
      ...(stoppedByUser ? { taskStoppedByUser: true } : {}),
      ...(includeTabs ? { ownedTabs } : {}),
      ...(access !== null ? { access } : {}),
    };
  });

  const screenshot: ChromeBrowserService["Service"]["screenshot"] = Effect.fn(
    "ChromeBrowserService.screenshot",
  )(function* (input) {
    const raw = yield* execute({
      threadId: input.threadId,
      threadTitle: input.threadTitle,
      operation: "page.screenshot",
      args: {
        tabId: input.tabId,
        ...(input.format ? { format: input.format } : {}),
        ...(input.fullPage !== undefined ? { fullPage: input.fullPage } : {}),
      },
      timeoutMs: 30_000,
    });
    if (!isRecord(raw)) {
      return yield* new ChromeBrowserToolError({
        code: "INVALID_SCREENSHOT",
        message: "Chrome returned an unexpected screenshot payload.",
      });
    }
    let mimeType: "image/png" | "image/jpeg" | undefined;
    let data: string | undefined;
    if (
      (raw.mimeType === "image/png" || raw.mimeType === "image/jpeg") &&
      typeof raw.data === "string"
    ) {
      mimeType = raw.mimeType;
      data = raw.data;
    } else if (typeof raw.dataUrl === "string") {
      const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/u.exec(raw.dataUrl);
      if (match?.[1] && match[2]) {
        mimeType = match[1] as "image/png" | "image/jpeg";
        data = match[2];
      }
    }
    if (!mimeType || !data) {
      return yield* new ChromeBrowserToolError({
        code: "INVALID_SCREENSHOT",
        message: "Chrome screenshot did not include image data.",
      });
    }
    const imageMeta = isRecord(raw.image) ? raw.image : undefined;
    const width =
      typeof imageMeta?.width === "number"
        ? imageMeta.width
        : typeof raw.width === "number"
          ? raw.width
          : 0;
    const height =
      typeof imageMeta?.height === "number"
        ? imageMeta.height
        : typeof raw.height === "number"
          ? raw.height
          : 0;
    return {
      tabId: input.tabId,
      ...(typeof raw.url === "string" ? { url: raw.url } : {}),
      ...(typeof raw.title === "string" ? { title: raw.title } : {}),
      ...(raw.viewport !== undefined ? { viewport: raw.viewport } : {}),
      ...(raw.page !== undefined ? { page: raw.page } : {}),
      screenshot: {
        mimeType,
        width,
        height,
        data,
      },
    } satisfies ChromeBrowserScreenshotResult;
  });

  const finishThread: ChromeBrowserService["Service"]["finishThread"] = Effect.fn(
    "ChromeBrowserService.finishThread",
  )(function* (input) {
    const sessions = yield* Ref.get(sessionsRef);
    const session = sessions.get(input.threadId);
    if (session?.stopped) {
      // Preserve the user-initiated stop state until an explicit user-initiated turn (`clearUserStop`) or thread cleanup clears it.
      return { finished: true, stoppedByUser: true, closedTabs: 0 };
    }
    const connection = yield* requireConnection;
    const threadSessions = yield* inspectThreadSessions(connection, input.threadId);
    if (session?.started === true && threadSessions.stoppedIds.includes(session.sessionId)) {
      yield* markSessionStopped(input.threadId, session.sessionId);
      return { finished: true, stoppedByUser: true, closedTabs: 0 };
    }
    const pendingCleanups = yield* Ref.get(pendingCleanupRef);
    const targetSessionId =
      session?.started === true
        ? session.sessionId
        : threadSessions.activeIds.find((id) => !pendingCleanups.has(id));
    if (!targetSessionId) {
      const acknowledged = (yield* Ref.get(acknowledgedStopsRef)).get(input.threadId);
      if (hasUnacknowledgedStoppedSession(threadSessions.stoppedIds, acknowledged)) {
        yield* markSessionStopped(input.threadId);
        return { finished: true, stoppedByUser: true, closedTabs: 0 };
      }
      yield* resetSession(input.threadId);
      return { finished: true, closedTabs: 0 };
    }
    const handleFinishStop = (error: ChromeBrowserToolError) =>
      error.code === "SESSION_STOPPED"
        ? markSessionStopped(input.threadId, targetSessionId)
        : Effect.void;
    for (const keep of input.keepTabs ?? []) {
      yield* runCommand(
        connection,
        targetSessionId,
        "tabs.mark",
        { tabId: keep.tabId, disposition: keep.disposition },
        10_000,
      ).pipe(Effect.tapError(handleFinishStop));
    }
    for (const tabId of input.releaseTabIds ?? []) {
      yield* runCommand(connection, targetSessionId, "tabs.release", { tabId }, 10_000).pipe(
        Effect.tapError(handleFinishStop),
      );
    }
    for (const tabId of input.closeTabIds ?? []) {
      yield* runCommand(connection, targetSessionId, "tabs.close", { tabId }, 10_000).pipe(
        Effect.tapError(handleFinishStop),
      );
    }
    const result = yield* runCommand(connection, targetSessionId, "session.end", {}, 15_000);
    yield* resetSession(input.threadId);
    return result;
  });

  const cleanupThread: ChromeBrowserService["Service"]["cleanupThread"] = Effect.fn(
    "ChromeBrowserService.cleanupThread",
  )(function* (threadId) {
    const sessions = yield* Ref.get(sessionsRef);
    const session = sessions.get(threadId);
    const connection = yield* readConnection;
    const clearPersistedStopAcks = Effect.fn("ChromeBrowserService.clearPersistedStopAcks")(
      function* (targetThreadId: ThreadId) {
        const removedPersisted = yield* Ref.modify(acknowledgedStopsRef, (acknowledgedByThread) => {
          const existing = acknowledgedByThread.get(targetThreadId);
          if (!existing) return [false, acknowledgedByThread] as const;
          const next = new Map(acknowledgedByThread);
          next.delete(targetThreadId);
          return [existing.size > 0, next] as const;
        });
        if (removedPersisted) {
          yield* persistStopAcks;
        }
      },
    );

    if (!connection) {
      if (session?.started) {
        yield* enqueuePendingCleanup(session.sessionId);
      }
      yield* resetSession(threadId);
      yield* clearPersistedStopAcks(threadId);
      return;
    }
    const idsToEnd = new Set<string>();
    if (session?.started) {
      idsToEnd.add(session.sessionId);
    } else {
      // Recover and end any orphaned session left active in Chrome across a prior server restart.
      for (const activeId of (yield* inspectThreadSessions(connection, threadId)).activeIds) {
        idsToEnd.add(activeId);
      }
    }
    for (const sessionId of idsToEnd) {
      const outcome = yield* Effect.exit(
        runCommand(connection, sessionId, "session.end", {}, 5_000),
      );
      const cleaned =
        outcome._tag === "Success" ||
        (outcome._tag === "Failure" &&
          outcome.cause.reasons.some(
            (reason) =>
              reason._tag === "Fail" &&
              isChromeBrowserToolError(reason.error) &&
              reason.error.code === "SESSION_INACTIVE",
          ));
      if (!cleaned) {
        yield* enqueuePendingCleanup(sessionId);
      }
    }
    yield* resetSession(threadId);
    yield* clearPersistedStopAcks(threadId);
  });

  return ChromeBrowserService.of({
    isConfigured,
    status,
    execute,
    screenshot,
    finishThread,
    clearUserStop,
    cleanupThread,
  });
});

export const layer = Layer.effect(ChromeBrowserService, make);
