// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { readBootstrapEnvelope } from "../bootstrap.ts";
import { makeMutualTlsClient } from "../outboundHttp.ts";
import {
  HOSTED_PLUGIN_FLOW_PREFIX,
  type IntegrationAuthorizationUrlConnectResult,
  type IntegrationProviderPollResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

type BrokerRequest = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    credentials: "omit";
    redirect: "error";
    cache: "no-store";
    signal: AbortSignal;
  },
) => Promise<Pick<Response, "status" | "body">>;

export interface PluginSignInCaller {
  readonly sessionId: string;
  readonly subject: string;
  readonly environmentId: string;
}

interface Pending {
  readonly caller: PluginSignInCaller;
  readonly serviceEnvironment: string | undefined;
  readonly flowId: string;
  readonly requestId: string;
  readonly state: string;
  readonly verifier: string;
  readonly abort: AbortController;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
  polling?: boolean;
  nextPoll: number;
  intervalSeconds: number;
}

const nonce = () => NodeCrypto.randomBytes(32).toString("base64url");
const challenge = (proof: string) =>
  NodeCrypto.createHash("sha256").update(proof).digest("base64url");
const Nonce = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{43}$/u));
const decodeNonce = Schema.decodeSync(Nonce);
const binding = { requestId: Nonce, state: Nonce };
const decodeStart = Schema.decodeUnknownSync(
  Schema.Struct({
    ...binding,
    expiresInSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
    intervalSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
  }),
);
const decodePending = Schema.decodeUnknownSync(
  Schema.Struct({ ...binding, pending: Schema.Literal(true) }),
);
const decodeGrant = Schema.decodeUnknownSync(
  Schema.Struct({
    ...binding,
    grant: Nonce,
  }),
);
const decodeAccess = Schema.decodeUnknownSync(
  Schema.Struct({
    grant: Nonce,
    scopes: Schema.Array(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(512))).check(
      Schema.isMaxLength(256),
    ),
    accessToken: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(16_384)),
    expiresInSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86_400 })),
  }),
);
const strict = { onExcessProperty: "error" } as const;
const expired = (): IntegrationProviderPollResult => ({
  state: "expired",
  retryAfterSeconds: null,
  message: "This sign-in is no longer active. Start again.",
});

function matches(flow: Pending, caller: PluginSignInCaller, flowId: string) {
  return (
    flow.flowId === flowId &&
    flow.caller.sessionId === caller.sessionId &&
    flow.caller.subject === caller.subject &&
    flow.caller.environmentId === caller.environmentId
  );
}

// Once headers arrive, discarding an interrupted body must not change the HTTP outcome.
async function discardBody(response: Pick<Response, "body">) {
  await response.body?.cancel().catch(() => undefined);
}

const interruptedPending = Symbol("interruptedPending");

async function readJson(response: Pick<Response, "status" | "body">): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing broker response.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read().catch((error: unknown) => {
        // Only a pending response can be retried without replaying a one-use grant.
        if (response.status === 202) return null;
        throw error;
      });
      if (!chunk) return interruptedPending;
      const { done, value } = chunk;
      if (done) break;
      size += value.length;
      if (size > 32_768) throw new Error("Oversize broker response.");
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const Workload = Schema.Struct({
  cert: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(32_768)),
  key: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(16_384)),
  nativePlugins: Schema.Array(Schema.String),
});

function trustedOrigin(origin: string | undefined) {
  if (!origin || !URL.canParse(origin)) return false;
  const url = new URL(origin);
  return url.protocol === "https:" && (origin === url.origin || origin === url.origin + "/");
}

// Only the supervisor and backend share this pipe. Never put the workload key in inherited env.
export const configuredPluginAuth = Effect.fn("HostedPluginAuth.configure")(function* (
  env: NodeJS.ProcessEnv,
) {
  const origin = env.TRITONAI_PLUGIN_AUTH_BROKER_URL;
  const descriptor = env.TRITONAI_PLUGIN_AUTH_IDENTITY_FD;
  if (!origin && !descriptor) return undefined;
  const fd = Number(descriptor);
  const unavailable = Effect.die(
    new Error("Hosted plugin sign-in needs a trusted HTTPS origin and a workload identity pipe."),
  );
  if (!origin || !trustedOrigin(origin) || !Number.isSafeInteger(fd) || fd < 3)
    return yield* unavailable;
  const pipe = yield* Effect.sync(() => {
    try {
      const stat = NodeFS.fstatSync(fd);
      return stat.isFIFO() || stat.isSocket();
    } catch {
      return false;
    }
  });
  if (!pipe) return yield* unavailable;
  const identity = yield* readBootstrapEnvelope(Workload, fd, { consumeFd: true }).pipe(
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isNone(identity)) return yield* unavailable;
  delete env.TRITONAI_PLUGIN_AUTH_IDENTITY_FD;
  const { cert, key, nativePlugins } = identity.value;
  const client = makeMutualTlsClient({ cert, key });
  return new HostedPluginAuth(origin, client.request, Date.now, nativePlugins, () => {
    void client.close().catch(() => undefined);
  });
});

export class HostedPluginAuth {
  readonly #pending = new Map<string, Pending>();

  readonly #origin: string;
  readonly #nativePlugins: ReadonlyArray<string>;
  readonly #dispose: () => void;
  #disposed = false;
  readonly #request: BrokerRequest;
  readonly #now: () => number;

  constructor(
    origin: string,
    request: BrokerRequest,
    now: () => number = Date.now,
    nativePlugins: ReadonlyArray<string> = [],
    dispose: () => void = () => undefined,
  ) {
    this.#origin = origin;
    this.#nativePlugins = nativePlugins;
    this.#dispose = dispose;
    this.#request = request;
    this.#now = now;
  }

  allowsNative(id: string) {
    return this.#nativePlugins.includes(id);
  }

  async #post(
    action: "start" | "poll" | "cancel" | "refresh" | "revoke",
    body: unknown,
    signal: AbortSignal,
  ) {
    if (!trustedOrigin(this.#origin)) {
      throw new Error("Invalid broker origin.");
    }
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    return this.#request(`${new URL(this.#origin).origin}/v1/plugin-auth/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: bounded,
    });
  }

  credentials(pluginId: string, environment: string | undefined, currentSignal: () => AbortSignal) {
    const body = (grant: string) => ({
      pluginId,
      serviceEnvironment: environment ?? null,
      grant: decodeNonce(grant),
    });
    return {
      refresh: async (grant: string) => {
        const signal = currentSignal();
        let code = "unavailable";
        try {
          const response = await this.#post("refresh", body(grant), signal);
          if (response.status !== 200) {
            // A workload authentication failure must not invalidate an otherwise usable grant.
            if (response.status === 410) code = "invalid_grant";
            if (response.status === 409) code = "interaction_required";
            await discardBody(response);
            throw new Error("Refresh refused.");
          }
          const access = decodeAccess(await readJson(response), strict);
          if (access.grant !== grant) throw new Error("Wrong grant.");
          return {
            accessToken: access.accessToken,
            expiresInSeconds: access.expiresInSeconds,
            scopes: access.scopes,
          };
        } catch {
          throw Object.assign(new Error("Hosted access could not be refreshed."), {
            code: signal.aborted ? "aborted" : code,
          });
        }
      },
      revoke: async (grant: string) => {
        try {
          const response = await this.#post("revoke", body(grant), currentSignal());
          await discardBody(response);
          if (response.status !== 204) throw new Error("Revocation refused.");
        } catch {
          throw new Error("Hosted access could not be revoked.");
        }
      },
    };
  }

  #forget(id: string, flow: Pending) {
    if (this.#pending.get(id) !== flow) return;
    this.#pending.delete(id);
    clearTimeout(flow.timer);
    flow.abort.abort();
  }

  invalidate(id: string) {
    const flow = this.#pending.get(id);
    if (!flow) return;
    this.#forget(id, flow);
    // Local revocation is immediate, including while a poll is waiting on the network.
    void this.#post("cancel", this.#proof(flow), AbortSignal.timeout(3_000))
      .then(discardBody)
      .catch(() => undefined);
  }

  // A queued configuration change must stop redemption immediately. An idle flow
  // can wait until the change succeeds because polls serialize with that change.
  interruptPoll(id: string) {
    if (this.#pending.get(id)?.polling) this.invalidate(id);
  }

  occupied(id: string, caller?: PluginSignInCaller) {
    const flow = this.#pending.get(id);
    return (
      flow !== undefined &&
      flow.expiresAt > this.#now() &&
      (!caller || !matches(flow, caller, flow.flowId))
    );
  }

  owns(id: string, flowId: string, caller: PluginSignInCaller) {
    const flow = this.#pending.get(id);
    return flow !== undefined && matches(flow, caller, flowId);
  }

  invalidateSession(sessionId: string) {
    for (const [id, flow] of this.#pending) {
      if (flow.caller.sessionId === sessionId) this.invalidate(id);
    }
  }

  cancelPending() {
    for (const id of this.#pending.keys()) this.invalidate(id);
  }

  close() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.cancelPending();
    try {
      this.#dispose();
    } catch {
      // Cleanup must not mask a provider drain timeout.
    }
  }

  #proof(flow: Pending) {
    return { requestId: flow.requestId, state: flow.state, codeVerifier: flow.verifier };
  }

  async start(
    id: string,
    capabilities: ReadonlyArray<string>,
    caller: PluginSignInCaller,
    serviceEnvironment: string | undefined,
    callerSignal: AbortSignal,
  ): Promise<IntegrationAuthorizationUrlConnectResult> {
    if (this.occupied(id, caller)) throw new Error("A sign-in is already in progress.");
    this.invalidate(id);
    const browserProof = nonce();
    const flow: Pending = {
      caller,
      serviceEnvironment,
      flowId: `${HOSTED_PLUGIN_FLOW_PREFIX}${nonce()}`,
      requestId: nonce(),
      state: nonce(),
      verifier: nonce(),
      abort: new AbortController(),
      expiresAt: this.#now() + 600_000,
      nextPoll: 0,
      intervalSeconds: 0,
    };
    this.#pending.set(id, flow);
    const signal = AbortSignal.any([callerSignal, flow.abort.signal]);
    try {
      const response = await this.#post(
        "start",
        {
          requestId: flow.requestId,
          state: flow.state,
          environmentId: caller.environmentId,
          pluginId: id,
          capabilities,
          serviceEnvironment: serviceEnvironment ?? null,
          codeChallenge: challenge(flow.verifier),
          codeChallengeMethod: "S256",
          browserChallenge: challenge(browserProof),
        },
        signal,
      );
      if (response.status !== 200) {
        await discardBody(response);
        throw new Error("Broker refused sign-in.");
      }
      const result = decodeStart(await readJson(response), strict);
      signal.throwIfAborted();
      const now = this.#now();
      if (result.requestId !== flow.requestId || result.state !== flow.state) {
        throw new Error("Invalid broker binding.");
      }
      flow.expiresAt = Math.min(flow.expiresAt, now + result.expiresInSeconds * 1000);
      flow.intervalSeconds = result.intervalSeconds;
      flow.nextPoll = now + result.intervalSeconds * 1000;
      flow.timer = setTimeout(() => this.#forget(id, flow), flow.expiresAt - now);
      flow.timer.unref();
      const url = new URL("/v1/plugin-auth/verify", this.#origin);
      url.searchParams.set("requestId", flow.requestId);
      url.hash = browserProof;
      return {
        kind: "authorization_url",
        hosted: true,
        flowId: flow.flowId,
        authorizationUrl: url.href,
        intervalSeconds: result.intervalSeconds,
        expiresAt: new Date(flow.expiresAt).toISOString(),
        message: "Sign in through your browser, then return here.",
      };
    } catch {
      if (this.#pending.get(id) === flow) this.invalidate(id);
      throw new Error("Hosted sign-in could not start.");
    }
  }

  async poll(
    id: string,
    flowId: string,
    caller: PluginSignInCaller,
    serviceEnvironment: string | undefined,
    complete: (grant: string, signal: AbortSignal, admit: () => void) => Promise<void>,
  ): Promise<IntegrationProviderPollResult> {
    const flow = this.#pending.get(id);
    if (!flow || !matches(flow, caller, flowId) || flow.serviceEnvironment !== serviceEnvironment)
      return expired();
    const now = this.#now();
    if (flow.expiresAt <= now) {
      this.#forget(id, flow);
      return expired();
    }
    const pending = (retryAfterSeconds: number): IntegrationProviderPollResult => ({
      state: "pending",
      retryAfterSeconds,
      message: null,
    });
    if (now < flow.nextPoll) return pending(Math.ceil((flow.nextPoll - now) / 1000));
    flow.nextPoll = now + flow.intervalSeconds * 1000;
    const signal = flow.abort.signal;
    const retryPoll = () => {
      signal.throwIfAborted();
      if (this.#now() >= flow.expiresAt) throw new Error("Expired sign-in.");
      const retry = Math.max(5, flow.intervalSeconds);
      flow.nextPoll = this.#now() + retry * 1000;
      return pending(retry);
    };
    let grant: string | undefined;
    let admitted = false;
    flow.polling = true;
    try {
      const response = await this.#post("poll", this.#proof(flow), signal).catch(() => null);
      if (!response || response.status >= 500 || response.status === 429) {
        if (response) await discardBody(response);
        return retryPoll();
      }
      if (response.status !== 200 && response.status !== 202) {
        await discardBody(response);
        throw new Error("Broker refused sign-in.");
      }
      const body = await readJson(response);
      if (body === interruptedPending) return retryPoll();
      const result =
        response.status === 202 ? decodePending(body, strict) : decodeGrant(body, strict);
      if (result.state !== flow.state || result.requestId !== flow.requestId) {
        throw new Error("Invalid broker binding.");
      }
      if ("grant" in result) grant = result.grant;
      signal.throwIfAborted();
      if (flow.expiresAt <= this.#now()) throw new Error("Expired sign-in.");
      if (!grant) return pending(flow.intervalSeconds);
      await complete(grant, signal, () => {
        if (admitted) return;
        signal.throwIfAborted();
        if (this.#now() >= flow.expiresAt) throw new Error("Expired sign-in.");
        this.#pending.delete(id);
        clearTimeout(flow.timer);
        admitted = true;
      });
      if (!admitted) throw new Error("Provider did not commit a credential.");
      return { state: "connected", retryAfterSeconds: null, message: null };
    } catch {
      const cancelled = signal.aborted || this.#now() >= flow.expiresAt;
      this.#forget(id, flow);
      if (grant) {
        // Once admitted, an interrupted write may already have saved the grant.
        if (!admitted) {
          void this.credentials(id, serviceEnvironment, () => AbortSignal.timeout(3_000))
            .revoke(grant)
            .catch(() => undefined);
          if (cancelled) return expired();
        }
        throw new Error("Hosted credential could not be saved.");
      }
      if (cancelled) return expired();
      return { state: "failed", retryAfterSeconds: null, message: "Sign-in failed. Start again." };
    } finally {
      flow.polling = false;
    }
  }
}
