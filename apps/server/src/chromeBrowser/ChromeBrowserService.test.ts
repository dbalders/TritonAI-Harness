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
