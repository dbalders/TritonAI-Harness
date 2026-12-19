#!/usr/bin/env node
// An eval script, not server code: it writes report files directly.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Schema from "effect/Schema";
import { gatewayFromEnvironment } from "./gateway.ts";
import { probe, probeReport } from "./probeChecks.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    place: { type: "string" },
    model: { type: "string", default: "api-open-jev" },
    samples: { type: "string", default: "20" },
    "image-size": { type: "string", default: "1280x800" },
    "chat-model": { type: "string", multiple: true },
    reasoning: { type: "string", default: "low" },
    "base-url": { type: "string" },
  },
});
// Latency depends on where the machine is, and the script cannot tell.
if (!values.out || !values.place)
  throw new Error(
    'Use --out <directory> --place "<where this machine is, such as campus wired>" ' +
      "[--model <id>] [--samples <n>] [--chat-model <id>]... [--reasoning <level|none>].",
  );
const samples = Number(values.samples);
const size = /^(\d+)x(\d+)$/.exec(values["image-size"]);
if (!Number.isSafeInteger(samples) || samples < 2) throw new Error("--samples must be 2 or more.");
if (size === null) throw new Error("--image-size looks like 1280x800.");
const image = { width: Number(size[1]), height: Number(size[2]) };
// The TypeSafe shape rejects images outside 256 to 1568 pixels on a side.
if ([image.width, image.height].some((side) => side < 256 || side > 1568))
  throw new Error("Each side of --image-size must be 256 to 1568.");

const outDirectory = values.out;
const place = values.place;
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const summary = await Effect.runPromise(
  Effect.gen(function* () {
    const result = yield* probe(gatewayFromEnvironment(process.env, values["base-url"]), {
      model: values.model,
      samples,
      image,
      chatModels: values["chat-model"] ?? [],
      reasoning: values.reasoning === "none" ? undefined : values.reasoning,
    });
    const text = probeReport(result, values.model, place);
    NodeFS.mkdirSync(outDirectory, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(outDirectory, "probe.json"),
      encode({ model: values.model, place, ...result }),
    );
    NodeFS.writeFileSync(NodePath.join(outDirectory, "probe.md"), text);
    return text;
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);
process.stdout.write(summary);
