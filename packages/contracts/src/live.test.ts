import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  LIVE_MAX_REPLY_STEPS,
  LIVE_REPLY_MAX_LENGTH,
  LIVE_STEP_ACTIONS,
  LIVE_STEP_SAY_MAX_LENGTH,
  LIVE_STEP_TEXT_MAX_LENGTH,
  LiveAnswer,
  LiveAskInput,
  LiveAskResult,
  LiveSelectTargetInput,
  LiveStepInput,
  LiveStepResult,
} from "./live.ts";

const decode = Schema.decodeUnknownExit(LiveSelectTargetInput);
const decodeAsk = Schema.decodeUnknownExit(LiveAskInput);
const decodeAnswer = Schema.decodeUnknownExit(LiveAnswer);
const decodeAskResult = Schema.decodeUnknownExit(LiveAskResult);
const decodeStep = Schema.decodeUnknownExit(LiveStepInput);
const decodeStepResult = Schema.decodeUnknownExit(LiveStepResult);
const candidate = (key: string) => ({ key, description: `button "${key}"` });
const valid = { command: "  reply all  ", app: "Mail", candidates: [candidate("c1")] };

describe("LiveSelectTargetInput", () => {
  it("accepts a command and trims it", () => {
    const exit = decode(valid);
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") expect(exit.value.command).toBe("reply all");
  });

  it.each([
    ["an empty command", { ...valid, command: "   " }],
    ["a command over 500 characters", { ...valid, command: "a".repeat(501) }],
    ["no candidates", { ...valid, candidates: [] }],
    [
      "more than 64 candidates",
      { ...valid, candidates: Array.from({ length: 65 }, (_, index) => candidate(`c${index}`)) },
    ],
    ["two candidates with one key", { ...valid, candidates: [candidate("c1"), candidate("c1")] }],
    ["a candidate keyed none", { ...valid, candidates: [candidate("none")] }],
  ])("rejects %s", (_name, input) => {
    expect(decode(input)._tag).toBe("Failure");
  });

  it("accepts 64 candidates", () => {
    const candidates = Array.from({ length: 64 }, (_, index) => candidate(`c${index}`));
    expect(decode({ ...valid, candidates })._tag).toBe("Success");
  });
});

describe("LiveAskInput", () => {
  const controls = (count: number) =>
    Array.from({ length: count }, (_, index) => candidate(`c${index}`));
  const question = { question: "  how do I print this  ", app: "Preview", controls: controls(1) };

  it("accepts a question and trims it", () => {
    const exit = decodeAsk({ ...question, windowTitle: "Report.pdf" });
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") expect(exit.value.question).toBe("how do I print this");
  });

  it.each([
    ["an empty question", { ...question, question: "   " }],
    ["a question over 500 characters", { ...question, question: "a".repeat(501) }],
    ["an app name over 200 characters", { ...question, app: "a".repeat(201) }],
    ["a window title over 1,000 characters", { ...question, windowTitle: "a".repeat(1_001) }],
    ["no controls", { ...question, controls: [] }],
    ["more than 150 controls", { ...question, controls: controls(151) }],
    ["two controls with one key", { ...question, controls: [candidate("c1"), candidate("c1")] }],
    ["a control with no description", { ...question, controls: [{ key: "c1", description: " " }] }],
  ])("rejects %s", (_name, input) => {
    expect(decodeAsk(input)._tag).toBe("Failure");
  });

  it("accepts 500 characters, 150 controls and a control keyed none", () => {
    expect(decodeAsk({ ...question, question: "a".repeat(500) })._tag).toBe("Success");
    expect(decodeAsk({ ...question, controls: controls(150) })._tag).toBe("Success");
    expect(decodeAsk({ ...question, controls: [candidate("none")] })._tag).toBe("Success");
  });
});

describe("a reply answer", () => {
  const reply = { kind: "reply", text: "Open File (1), then choose Print.", steps: ["c1"] };

  it("accepts a reply with and without steps, alone and in a result", () => {
    expect(decodeAnswer(reply)._tag).toBe("Success");
    expect(decodeAnswer({ ...reply, steps: [] })._tag).toBe("Success");
    expect(decodeAskResult({ answer: reply, ms: 2_400, model: "api-default" })._tag).toBe(
      "Success",
    );
  });

  it("accepts the longest text and the most steps", () => {
    const steps = Array.from({ length: LIVE_MAX_REPLY_STEPS }, (_, index) => `c${index}`);
    expect(decodeAnswer({ ...reply, text: "a".repeat(LIVE_REPLY_MAX_LENGTH), steps })._tag).toBe(
      "Success",
    );
  });

  it.each([
    ["text over 600 characters", { ...reply, text: "a".repeat(601) }],
    ["more than four steps", { ...reply, steps: ["c1", "c2", "c3", "c4", "c5"] }],
    ["no steps", { kind: "reply", text: reply.text }],
    ["no text", { kind: "reply", steps: [] }],
  ])("rejects %s", (_name, answer) => {
    expect(decodeAnswer(answer)._tag).toBe("Failure");
  });
});

describe("LiveStepInput", () => {
  const listed = (count: number, prefix = "c") =>
    Array.from({ length: count }, (_, index) => candidate(`${prefix}${index}`));
  const step = {
    task: "  search for tide pools  ",
    app: "Chrome",
    controls: listed(2),
    windows: listed(1, "w"),
    history: ['Pressed menu "View". The window changed.'],
  };

  it("accepts a task and trims it", () => {
    const exit = decodeStep({ ...step, windowTitle: "Tide pool - Wikipedia" });
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") expect(exit.value.task).toBe("search for tide pools");
  });

  it("accepts a window with no controls, no other window and no history", () => {
    expect(decodeStep({ ...step, controls: [] })._tag).toBe("Success");
    expect(decodeStep({ ...step, app: "", controls: [], windows: [], history: [] })._tag).toBe(
      "Success",
    );
  });

  it("accepts the most of each list, and a control and a window that share a key", () => {
    expect(decodeStep({ ...step, task: "a".repeat(500) })._tag).toBe("Success");
    expect(decodeStep({ ...step, controls: listed(150) })._tag).toBe("Success");
    expect(decodeStep({ ...step, windows: listed(20, "w") })._tag).toBe("Success");
    const history = Array.from({ length: 24 }, () => "a".repeat(400));
    expect(decodeStep({ ...step, history })._tag).toBe("Success");
    expect(decodeStep({ ...step, controls: listed(1), windows: listed(1) })._tag).toBe("Success");
  });

  it.each([
    ["an empty task", { ...step, task: "   " }],
    ["a task over 500 characters", { ...step, task: "a".repeat(501) }],
    ["an app name over 200 characters", { ...step, app: "a".repeat(201) }],
    ["a window title over 1,000 characters", { ...step, windowTitle: "a".repeat(1_001) }],
    ["more than 150 controls", { ...step, controls: listed(151) }],
    ["two controls with one key", { ...step, controls: [candidate("c1"), candidate("c1")] }],
    ["a control with no description", { ...step, controls: [{ key: "c1", description: " " }] }],
    ["more than 20 windows", { ...step, windows: listed(21, "w") }],
    ["two windows with one key", { ...step, windows: [candidate("w1"), candidate("w1")] }],
    ["more than 24 history lines", { ...step, history: Array.from({ length: 25 }, () => "a") }],
    ["a history line over 400 characters", { ...step, history: ["a".repeat(401)] }],
    ["no controls list", { task: step.task, app: step.app, windows: [], history: [] }],
    ["no windows list", { task: step.task, app: step.app, controls: [], history: [] }],
    ["no history list", { task: step.task, app: step.app, controls: [], windows: [] }],
  ])("rejects %s", (_name, input) => {
    expect(decodeStep(input)._tag).toBe("Failure");
  });
});

describe("a step answer", () => {
  const typed = {
    kind: "step",
    action: "type",
    say: "Searching for tide pools.",
    target: "c2",
    text: "tide pools",
    submit: true,
  };

  it("accepts a step with and without a target, text and submit, alone and in a result", () => {
    expect(decodeAnswer(typed)._tag).toBe("Success");
    expect(decodeAnswer({ kind: "step", action: "done", say: "" })._tag).toBe("Success");
    expect(decodeStepResult({ answer: typed, ms: 1_800, model: "api-default" })._tag).toBe(
      "Success",
    );
  });

  it.each(LIVE_STEP_ACTIONS)("accepts the action %s", (action) => {
    expect(decodeAnswer({ kind: "step", action, say: "Doing it." })._tag).toBe("Success");
  });

  it("accepts the longest say and text", () => {
    const longest = {
      ...typed,
      say: "a".repeat(LIVE_STEP_SAY_MAX_LENGTH),
      text: "a".repeat(LIVE_STEP_TEXT_MAX_LENGTH),
    };
    expect(decodeAnswer(longest)._tag).toBe("Success");
  });

  it.each([
    ["an action Live does not take", { ...typed, action: "delete" }],
    ["no action", { kind: "step", say: "Doing it." }],
    ["no say", { kind: "step", action: "done" }],
    ["a say over 200 characters", { ...typed, say: "a".repeat(201) }],
    ["text over 500 characters", { ...typed, text: "a".repeat(501) }],
    ["a submit that is not true or false", { ...typed, submit: "yes" }],
  ])("rejects %s", (_name, answer) => {
    expect(decodeAnswer(answer)._tag).toBe("Failure");
  });
});
