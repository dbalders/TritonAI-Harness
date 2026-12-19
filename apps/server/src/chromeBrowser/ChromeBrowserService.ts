// @effect-diagnostics nodeBuiltinImport:off -- Reads private local bridge file and calls loopback Chrome bridge.
import {
  ChromeBrowserToolError,
  type ChromeBrowserScreenshotResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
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
  started: boolean;
  stoppedRunId: string | null;
}

const UNKNOWN_STOPPED_RUN_ID = "__stopped__";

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
        readonly runId?: string | undefined;
      },
    ) => Effect.Effect<unknown, ChromeBrowserToolError>;
    readonly execute: (input: {
      readonly threadId: ThreadId;
      readonly threadTitle?: string | undefined;
      readonly runId?: string | undefined;
      readonly operation: string;
      readonly args?: Record<string, unknown>;
      readonly autoStart?: boolean;
      readonly timeoutMs?: number;
    }) => Effect.Effect<unknown, ChromeBrowserToolError>;
    readonly screenshot: (input: {
      readonly threadId: ThreadId;
      readonly threadTitle?: string | undefined;
      readonly runId?: string | undefined;
      readonly tabId: number;
      readonly format?: "png" | "jpeg" | undefined;
      readonly fullPage?: boolean | undefined;
    }) => Effect.Effect<ChromeBrowserScreenshotResult, ChromeBrowserToolError>;
    readonly finishThread: (input: {
      readonly threadId: ThreadId;
      readonly runId?: string | undefined;
      readonly keepTabs?: ReadonlyArray<{
        readonly tabId: number;
        readonly disposition: "deliverable" | "handoff" | "temporary";
      }>;
      readonly releaseTabIds?: ReadonlyArray<number>;
      readonly closeTabIds?: ReadonlyArray<number>;
    }) => Effect.Effect<unknown, ChromeBrowserToolError>;
    readonly cleanupThread: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/chromeBrowser/ChromeBrowserService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const sessionsRef = yield* Ref.make(new Map<ThreadId, ThreadChromeSession>());
  const pendingCleanupRef = yield* Ref.make(new Set<string>());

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

  const isStoppedForRun = (
    session: ThreadChromeSession | undefined,
    runId?: string | undefined,
  ): boolean => {
    if (!session || session.stoppedRunId === null) return false;
    // Block all retries in the same run (or when no runId is available), while letting a new user turn (different runId) resume cleanly.
    if (runId === undefined) return true;
    return session.stoppedRunId === runId || session.stoppedRunId === UNKNOWN_STOPPED_RUN_ID;
  };

  const getOrCreateSession = (threadId: ThreadId, runId?: string | undefined) =>
    Ref.modify(sessionsRef, (sessions) => {
      const existing = sessions.get(threadId);
      if (existing) {
        if (existing.stoppedRunId !== null && !isStoppedForRun(existing, runId)) {
          const fresh: ThreadChromeSession = {
            sessionId: `t3-${NodeCrypto.randomUUID().slice(0, 16)}`,
            started: false,
            stoppedRunId: null,
          };
          const next = new Map(sessions);
          next.set(threadId, fresh);
          return [fresh, next] as const;
        }
        return [existing, sessions] as const;
      }
      const created: ThreadChromeSession = {
        sessionId: `t3-${NodeCrypto.randomUUID().slice(0, 16)}`,
        started: false,
        stoppedRunId: null,
      };
      const next = new Map(sessions);
      next.set(threadId, created);
      return [created, next] as const;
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

  const markSessionStopped = (threadId: ThreadId, runId?: string | undefined) =>
    Ref.update(sessionsRef, (sessions) => {
      const existing = sessions.get(threadId);
      if (!existing) return sessions;
      existing.started = false;
      existing.stoppedRunId = runId ?? UNKNOWN_STOPPED_RUN_ID;
      return sessions;
    });

  const ensureSessionStarted = Effect.fn("ChromeBrowserService.ensureSessionStarted")(function* (
    connection: BridgeConnection,
    threadId: ThreadId,
    threadTitle?: string,
    runId?: string,
  ) {
    const session = yield* getOrCreateSession(threadId, runId);
    if (isStoppedForRun(session, runId)) {
      return yield* new ChromeBrowserToolError({
        code: "SESSION_STOPPED",
        message: SESSION_STOPPED_MESSAGE,
      });
    }
    if (session.started) return session;
    const taskName = (threadTitle?.trim() || "Harness task").slice(0, 80);
    yield* runCommand(connection, session.sessionId, "session.start", { name: taskName }, 15_000);
    session.started = true;
    return session;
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

  const execute: ChromeBrowserService["Service"]["execute"] = Effect.fn(
    "ChromeBrowserService.execute",
  )(function* (input) {
    const connection = yield* requireConnection;
    yield* drainPendingCleanups(connection).pipe(Effect.ignore);
    const session =
      input.autoStart === false
        ? yield* getOrCreateSession(input.threadId, input.runId)
        : yield* ensureSessionStarted(connection, input.threadId, input.threadTitle, input.runId);
    if (isStoppedForRun(session, input.runId)) {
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
          return markSessionStopped(input.threadId, input.runId);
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
    yield* drainPendingCleanups(connection).pipe(Effect.ignore);
    const sessions = yield* Ref.get(sessionsRef);
    const session = sessions.get(threadId);
    const access = session?.started
      ? yield* runCommand(connection, session.sessionId, "access.status", {}, 5_000).pipe(
          Effect.orElseSucceed(() => null),
        )
      : null;
    const includeTabs = options?.includeTabs !== false;
    const allTabs =
      includeTabs && session?.started
        ? yield* runCommand(connection, session.sessionId, "tabs.list", { limit: 100 }, 5_000).pipe(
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
      taskActive: session?.started === true,
      ...(isStoppedForRun(session, options?.runId) ? { taskStoppedByUser: true } : {}),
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
      runId: input.runId,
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
    if (isStoppedForRun(session, input.runId)) {
      // Preserve the user-initiated stop state for the rest of this turn; a new user turn (new runId) or thread cleanup can resume.
      return { finished: true, stoppedByUser: true, closedTabs: 0 };
    }
    if (!session?.started) {
      yield* resetSession(input.threadId);
      return { finished: true, closedTabs: 0 };
    }
    const connection = yield* requireConnection;
    for (const keep of input.keepTabs ?? []) {
      yield* runCommand(
        connection,
        session.sessionId,
        "tabs.mark",
        { tabId: keep.tabId, disposition: keep.disposition },
        10_000,
      );
    }
    for (const tabId of input.releaseTabIds ?? []) {
      yield* runCommand(connection, session.sessionId, "tabs.release", { tabId }, 10_000);
    }
    for (const tabId of input.closeTabIds ?? []) {
      yield* runCommand(connection, session.sessionId, "tabs.close", { tabId }, 10_000);
    }
    const result = yield* runCommand(connection, session.sessionId, "session.end", {}, 15_000);
    yield* resetSession(input.threadId);
    return result;
  });

  const cleanupThread: ChromeBrowserService["Service"]["cleanupThread"] = Effect.fn(
    "ChromeBrowserService.cleanupThread",
  )(function* (threadId) {
    const sessions = yield* Ref.get(sessionsRef);
    const session = sessions.get(threadId);
    if (!session?.started) {
      yield* resetSession(threadId);
      return;
    }
    const connection = yield* readConnection;
    if (!connection) {
      yield* enqueuePendingCleanup(session.sessionId);
      yield* resetSession(threadId);
      return;
    }
    const outcome = yield* Effect.exit(
      runCommand(connection, session.sessionId, "session.end", {}, 5_000),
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
      yield* enqueuePendingCleanup(session.sessionId);
    }
    yield* resetSession(threadId);
  });

  return ChromeBrowserService.of({
    isConfigured,
    status,
    execute,
    screenshot,
    finishThread,
    cleanupThread,
  });
});

export const layer = Layer.effect(ChromeBrowserService, make);
