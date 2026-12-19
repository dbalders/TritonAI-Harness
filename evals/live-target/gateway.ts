import {
  DEFAULT_TRITONAI_AI_BASE_URL,
  TRITONAI_API_KEY_ENV,
  TRITONAI_ONPREM_API_KEY_ENV,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";

export type Gateway = { readonly baseUrl: string; readonly key: string };

const CAMPUS_HOST = new URL(DEFAULT_TRITONAI_AI_BASE_URL).hostname;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Reads the campus key from the environment. Screen contents go to campus models only, so
 * the frontier key is never read here and the key is sent to the campus host or loopback only.
 */
export const gatewayFromEnvironment = (
  environment: Readonly<Record<string, string | undefined>>,
  baseUrl = DEFAULT_TRITONAI_AI_BASE_URL,
): Gateway => {
  const key =
    environment[TRITONAI_ONPREM_API_KEY_ENV]?.trim() || environment[TRITONAI_API_KEY_ENV]?.trim();
  if (!key)
    throw new Error(
      `Set ${TRITONAI_ONPREM_API_KEY_ENV} (or ${TRITONAI_API_KEY_ENV}) to a campus gateway key.`,
    );
  const url = new URL(baseUrl);
  if (url.hostname !== CAMPUS_HOST && !LOOPBACK_HOSTS.has(url.hostname))
    throw new Error(`The campus key is only sent to ${CAMPUS_HOST}, not ${url.hostname}.`);
  if (url.protocol !== "https:" && !LOOPBACK_HOSTS.has(url.hostname))
    throw new Error("The campus gateway must be reached over HTTPS.");
  return { baseUrl: baseUrl.replace(/\/+$/, ""), key };
};

export type Reply = {
  readonly status: number;
  readonly body: string;
  /** Wall time from sending the request to having the whole body. */
  readonly ms: number;
  readonly headers: Readonly<Record<string, string>>;
};

/** One request, no retry: a retry would hide the latency being measured. */
export const send = Effect.fn("liveTarget.send")(function* (
  gateway: Gateway,
  method: "GET" | "POST",
  route: string,
  body?: unknown,
  headers: Readonly<Record<string, string>> = {},
) {
  const client = yield* HttpClient.HttpClient;
  const base = (method === "GET" ? HttpClientRequest.get : HttpClientRequest.post)(
    `${gateway.baseUrl}${route}`,
  ).pipe(HttpClientRequest.setHeaders({ ...headers, Authorization: `Bearer ${gateway.key}` }));
  const request = body === undefined ? base : yield* HttpClientRequest.bodyJson(base, body);
  const started = performance.now();
  const response = yield* client.execute(request);
  const text = yield* response.text;
  const reply: Reply = {
    status: response.status,
    body: text,
    ms: performance.now() - started,
    headers: response.headers,
  };
  return reply;
});

/** The start of a response body, safe to write to a report: one line, no key. */
export const excerpt = (gateway: Gateway, body: string, length = 300) =>
  body.replaceAll(gateway.key, "[key]").replace(/\s+/g, " ").slice(0, length);
