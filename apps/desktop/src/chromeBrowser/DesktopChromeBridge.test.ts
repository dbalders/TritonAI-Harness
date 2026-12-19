// @effect-diagnostics nodeBuiltinImport:off -- Loopback HTTP test helper for Chrome bridge.
import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeHttp from "node:http";
import { WebSocket } from "ws";
import { CHROME_BRIDGE_PROTOCOL_VERSION, startChromeBridgeServer } from "./DesktopChromeBridge.ts";

const EXTENSION_ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function httpJson(
  port: number,
  options: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly token?: string;
    readonly origin?: string;
    readonly host?: string;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly body: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method,
        path: options.path,
        headers: {
          ...(options.host ? { host: options.host } : {}),
          ...(options.origin ? { origin: options.origin } : {}),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(payload === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            body: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe("DesktopChromeBridge", () => {
  it("rejects unauthorized HTTP calls, website origins, and hostile Host headers", async () => {
    const bridge = await startChromeBridgeServer({ port: 0 });
    try {
      const noAuth = await httpJson(bridge.port, { method: "GET", path: "/status" });
      assert.equal(noAuth.status, 401);

      const webOrigin = await httpJson(bridge.port, {
        method: "GET",
        path: "/status",
        token: bridge.token,
        origin: "https://evil.example",
      });
      assert.equal(webOrigin.status, 403);

      const badHost = await httpJson(bridge.port, {
        method: "GET",
        path: "/status",
        token: bridge.token,
        host: "evil.example:43188",
      });
      assert.equal(badHost.status, 403);

      const ok = await httpJson(bridge.port, {
        method: "GET",
        path: "/status",
        token: bridge.token,
      });
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.body, {
        result: { connected: false, version: CHROME_BRIDGE_PROTOCOL_VERSION },
      });
    } finally {
      await bridge.close();
    }
  });

  it("authenticates an extension over WebSocket, dispatches commands, and fails pending commands on disconnect without replay", async () => {
    const bridge = await startChromeBridgeServer({ port: 0, requestTimeoutMs: 5_000 });
    try {
      const ws = new WebSocket(
        `ws://127.0.0.1:${bridge.port}/extension?token=${encodeURIComponent(bridge.token)}`,
        { origin: EXTENSION_ORIGIN },
      );
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const received: Array<{ id: string; sessionId: string; operation: string }> = [];
      ws.on("message", (raw) => {
        const message = JSON.parse(raw.toString()) as {
          type: string;
          id?: string;
          sessionId?: string;
          operation?: string;
        };
        if (message.type === "command" && message.id && message.sessionId && message.operation) {
          received.push({
            id: message.id,
            sessionId: message.sessionId,
            operation: message.operation,
          });
          if (message.operation === "tabs.list") {
            ws.send(
              JSON.stringify({ type: "result", id: message.id, result: { tabs: [], total: 0 } }),
            );
          } else if (message.operation === "page.click") {
            // Simulate abrupt disconnect mid-command.
            ws.close();
          }
        }
      });

      ws.send(JSON.stringify({ type: "hello", version: 1, browser: "Chrome" }));
      await expect.poll(() => bridge.getStatus().connected).toBe(true);
      assert.equal(bridge.getStatus().browser, "Chrome");

      const listed = await httpJson(bridge.port, {
        method: "POST",
        path: "/command",
        token: bridge.token,
        body: { sessionId: "thread-1", operation: "tabs.list", args: {} },
      });
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.body, { result: { tabs: [], total: 0 } });

      const disconnected = await httpJson(bridge.port, {
        method: "POST",
        path: "/command",
        token: bridge.token,
        body: { sessionId: "thread-1", operation: "page.click", args: { tabId: 1, ref: "r1" } },
      });
      assert.equal(disconnected.status, 503);
      assert.equal(
        (disconnected.body as { error?: { code?: string } }).error?.code,
        "EXTENSION_DISCONNECTED",
      );
      assert.equal(received.length, 2);
    } finally {
      await bridge.close();
    }
  });

  it("supports token authentication inside the hello frame without a query string", async () => {
    const bridge = await startChromeBridgeServer({ port: 0 });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`, {
        origin: EXTENSION_ORIGIN,
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.send(
        JSON.stringify({ type: "hello", version: 1, browser: "Chrome", token: bridge.token }),
      );
      await expect.poll(() => bridge.getStatus().connected).toBe(true);
      ws.close();
    } finally {
      await bridge.close();
    }
  });
});
