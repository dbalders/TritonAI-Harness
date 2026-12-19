// @effect-diagnostics nodeBuiltinImport:off -- Uses loopback HTTP server and temp file for bridge integration test.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ServerConfig from "../config.ts";
import * as ChromeBrowserService from "./ChromeBrowserService.ts";

const THREAD_ID = ThreadId.make("thread-chrome-int-1");
const TEST_TOKEN = "a".repeat(48);

async function startFakeBridge() {
  const received: Array<{
    readonly sessionId: string;
    readonly operation: string;
    readonly args: Record<string, unknown>;
  }> = [];

  const server = NodeHttp.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TEST_TOKEN}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Bad token" } }));
      return;
    }
    if (req.method === "GET" && req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: { connected: true, version: 1, browser: "Chrome" } }));
      return;
    }
    if (req.method === "POST" && req.url === "/command") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          sessionId: string;
          operation: string;
          args: Record<string, unknown>;
        };
        received.push(body);
        if (body.operation === "tabs.open" && body.args.url === "https://stopped.test") {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "SESSION_STOPPED",
                message: "The user stopped this session. Start a new session with a new ID.",
              },
            }),
          );
          return;
        }
        if (body.operation === "tabs.open" && body.args.url === "https://needs-approval.test") {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "SITE_ACCESS_REQUIRED",
                message: "Approve https://needs-approval.test in Chrome.",
              },
            }),
          );
          return;
        }
        if (body.operation === "page.screenshot") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                mimeType: "image/png",
                data: "iVBORw0KGgo=",
                image: { width: 1280, height: 720 },
                viewport: { width: 1280, height: 720 },
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ result: { ok: true, operation: body.operation, tabId: 10 } }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

it.effect(
  "auto-starts a thread session, formats SITE_ACCESS_REQUIRED guidance, decodes screenshots, and cleans up",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-chrome-svc-")),
      );
      yield* Effect.promise(() => NodeFSP.chmod(dir, 0o700));
      const bridgeFile = NodePath.join(dir, "chrome-browser-bridge.json");
      const bridge = yield* Effect.promise(() => startFakeBridge());
      try {
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            bridgeFile,
            JSON.stringify({ port: bridge.port, token: TEST_TOKEN }),
            { mode: 0o600 },
          );
          await NodeFSP.chmod(bridgeFile, 0o600);
        });

        const layer = ChromeBrowserService.layer.pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), dir, {
              chromeBrowserBridgeFile: bridgeFile,
            }).pipe(Layer.provide(NodeServices.layer)),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          assert.isTrue(yield* service.isConfigured);

          const openResult = yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Check orders",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          assert.deepEqual(openResult, { ok: true, operation: "tabs.open", tabId: 10 });

          const approvalExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              operation: "tabs.open",
              args: { url: "https://needs-approval.test", background: true },
            }),
          );
          assert.equal(approvalExit._tag, "Failure");

          const shot = yield* service.screenshot({
            threadId: THREAD_ID,
            tabId: 10,
          });
          assert.equal(shot.screenshot.mimeType, "image/png");
          assert.equal(shot.screenshot.width, 1280);

          const statusWithoutTabs = yield* service.status(THREAD_ID, { includeTabs: false });
          assert.equal((statusWithoutTabs as { ownedTabs?: unknown }).ownedTabs, undefined);

          const stoppedExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              operation: "tabs.open",
              args: { url: "https://stopped.test", background: true },
            }),
          );
          assert.equal(stoppedExit._tag, "Failure");

          // After user stops the session, neither direct execute nor chrome_finish -> execute may auto-restart.
          const callCountBeforeRetry = bridge.received.length;
          const retryExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert.equal(retryExit._tag, "Failure");
          const finishAfterStop = yield* service.finishThread({
            threadId: THREAD_ID,
          });
          assert.deepEqual(finishAfterStop, {
            finished: true,
            stoppedByUser: true,
            closedTabs: 0,
          });
          const retryAfterFinishExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert.equal(retryAfterFinishExit._tag, "Failure");
          assert.equal(bridge.received.length, callCountBeforeRetry);

          // An explicit user-initiated resume (`clearUserStop`, called only on `createdBy === "user"` turns) resumes cleanly.
          yield* service.clearUserStop(THREAD_ID);
          const resumed = yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Fresh user turn",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          assert.deepEqual(resumed, { ok: true, operation: "tabs.open", tabId: 10 });

          yield* service.cleanupThread(THREAD_ID);
        }).pipe(Effect.provide(layer));

        const starts = bridge.received.filter((entry) => entry.operation === "session.start");
        assert.equal(starts.length, 2);
        assert.deepEqual(starts[0]?.args, { name: "Check orders" });
        assert.notEqual(starts[0]?.sessionId, starts[1]?.sessionId);
        assert.isTrue(bridge.received.some((entry) => entry.operation === "tabs.open"));
        assert.isFalse(bridge.received.some((entry) => entry.operation === "tabs.list"));
        assert.equal(bridge.received.at(-1)?.operation, "session.end");
      } finally {
        yield* Effect.promise(() => bridge.close());
        yield* Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true }));
      }
    }),
);

it.effect(
  "restores user-stopped state across server restarts until an explicit user-initiated turn resumes",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-chrome-restart-")),
      );
      yield* Effect.promise(() => NodeFSP.chmod(dir, 0o700));
      const bridgeFile = NodePath.join(dir, "chrome-browser-bridge.json");

      const sessions = new Map<
        string,
        {
          readonly sessionId: string;
          stopped: boolean;
          ended: boolean;
        }
      >();
      const received: Array<{ readonly sessionId: string; readonly operation: string }> = [];

      const server = NodeHttp.createServer((req, res) => {
        if (req.headers.authorization !== `Bearer ${TEST_TOKEN}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Bad token" } }));
          return;
        }
        if (req.method === "GET" && req.url === "/status") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ result: { connected: true, version: 1, browser: "Chrome" } }));
          return;
        }
        if (req.method === "POST" && req.url === "/command") {
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              sessionId: string;
              operation: string;
            };
            received.push({ sessionId: body.sessionId, operation: body.operation });
            if (body.operation === "session.list") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ result: Array.from(sessions.values()) }));
              return;
            }
            if (body.operation === "session.start") {
              const existing = sessions.get(body.sessionId);
              if (existing?.stopped) {
                res.writeHead(502, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    error: { code: "SESSION_STOPPED", message: "Stopped" },
                  }),
                );
                return;
              }
              sessions.set(body.sessionId, {
                sessionId: body.sessionId,
                stopped: false,
                ended: false,
              });
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ result: { sessionId: body.sessionId } }));
              return;
            }
            if (body.operation === "session.end") {
              const existing = sessions.get(body.sessionId);
              if (existing) {
                existing.ended = true;
                if (!existing.stopped) {
                  sessions.delete(body.sessionId);
                }
              }
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ result: { closed: [], released: [], retained: [] } }));
              return;
            }
            if (sessions.get(body.sessionId)?.stopped) {
              res.writeHead(502, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  error: { code: "SESSION_STOPPED", message: "Stopped" },
                }),
              );
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ result: { ok: true, tabId: 11 } }));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });

      yield* Effect.promise(
        () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve())),
      );
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;

      const makeLayer = () =>
        ChromeBrowserService.layer.pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), dir, {
              chromeBrowserBridgeFile: bridgeFile,
            }).pipe(Layer.provide(NodeServices.layer)),
          ),
        );

      try {
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(bridgeFile, JSON.stringify({ port, token: TEST_TOKEN }), {
            mode: 0o600,
          });
          await NodeFSP.chmod(bridgeFile, 0o600);
        });

        // First server instance starts a session, then the user stops it in Chrome.
        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Initial run",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
        }).pipe(Effect.provide(makeLayer()));

        const [firstSession] = Array.from(sessions.values());
        assert.isDefined(firstSession);
        firstSession.stopped = true;
        firstSession.ended = true;

        // Second server instance (fresh memory after restart): automatic continuation must NOT start a replacement.
        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          const blockedExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              threadTitle: "Restart continuation",
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert.equal(blockedExit._tag, "Failure");

          const finishResult = yield* service.finishThread({ threadId: THREAD_ID });
          assert.deepEqual(finishResult, {
            finished: true,
            stoppedByUser: true,
            closedTabs: 0,
          });

          const startsBeforeUserResume = received.filter(
            (entry) => entry.operation === "session.start",
          ).length;
          assert.equal(startsBeforeUserResume, 1);

          // Explicit user-initiated turn resumes with a fresh session ID, finishes cleanly, and persists the acknowledgment.
          yield* service.clearUserStop(THREAD_ID);
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "User resumed",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          yield* service.finishThread({ threadId: THREAD_ID });
        }).pipe(Effect.provide(makeLayer()));

        // Third server instance after restart: the already-acknowledged first Stop must NOT re-block browsing.
        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Post-restart follow-up task",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
        }).pipe(Effect.provide(makeLayer()));

        // Stopping the newly started session must block again across another server restart.
        const activeAfterThird = Array.from(sessions.values()).find((entry) => !entry.stopped);
        assert.isDefined(activeAfterThird);
        activeAfterThird.stopped = true;
        activeAfterThird.ended = true;

        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          const blockedAgainExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              threadTitle: "Blocked after second stop",
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert.equal(blockedAgainExit._tag, "Failure");

          // User resumes and starts a new active session, then stops it before `chrome_finish`.
          // `chrome_finish` must detect the stop and block any automatic restart afterwards.
          yield* service.clearUserStop(THREAD_ID);
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Active before mid-turn stop",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          const activeBeforeFinish = Array.from(sessions.values()).find((entry) => !entry.stopped);
          assert.isDefined(activeBeforeFinish);
          activeBeforeFinish.stopped = true;
          activeBeforeFinish.ended = true;

          const finishOnStoppedActive = yield* service.finishThread({ threadId: THREAD_ID });
          assert.deepEqual(finishOnStoppedActive, {
            finished: true,
            stoppedByUser: true,
            closedTabs: 0,
          });

          const restartAfterFinishExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              threadTitle: "Must not bypass stop via chrome_finish",
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert.equal(restartAfterFinishExit._tag, "Failure");

          // Follow-up user turn on a live session must keep `chrome_status` showing `taskActive: true`.
          yield* service.clearUserStop(THREAD_ID);
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Active before unobserved stop",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          yield* service.clearUserStop(THREAD_ID);
          const liveStatusAfterFollowUp = yield* service.status(THREAD_ID, { includeTabs: false });
          assert.equal((liveStatusAfterFollowUp as { taskActive?: boolean }).taskActive, true);

          // If the user presses Stop AFTER sending that follow-up message (before any Chrome call
          // in the new turn succeeds), the next Chrome call MUST NOT auto-restart browsing.
          const stoppedAfterFollowUp = Array.from(sessions.values()).find(
            (entry) => !entry.stopped,
          );
          assert.isDefined(stoppedAfterFollowUp);
          stoppedAfterFollowUp.stopped = true;
          stoppedAfterFollowUp.ended = true;

          const blockedAfterFollowUpStop = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              threadTitle: "Must halt on Stop pressed during follow-up turn",
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert.equal(blockedAfterFollowUpStop._tag, "Failure");

          // Now a NEW explicit user turn after that Stop resumes immediately on the first call.
          yield* service.clearUserStop(THREAD_ID);
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Active before unobserved stop",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });

          // If the user stops an active session in Chrome and immediately sends a new user turn
          // (`clearUserStop`) before the server observes `SESSION_STOPPED`, the very next Chrome
          // call in that turn must resume immediately with a fresh session ID.
          const unobservedStopped = Array.from(sessions.values()).find((entry) => !entry.stopped);
          assert.isDefined(unobservedStopped);
          unobservedStopped.stopped = true;
          unobservedStopped.ended = true;

          yield* service.clearUserStop(THREAD_ID);
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Immediate resume on first user message",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          yield* service.cleanupThread(THREAD_ID);
        }).pipe(Effect.provide(makeLayer()));

        const startIds = received
          .filter((entry) => entry.operation === "session.start")
          .map((entry) => entry.sessionId);
        assert.equal(startIds.length, 7);
        assert.equal(new Set(startIds).size, 7);
      } finally {
        yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
        yield* Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true }));
      }
    }),
);
