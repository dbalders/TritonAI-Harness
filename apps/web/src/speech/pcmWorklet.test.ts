import { expect, it, vi } from "vite-plus/test";

async function loadProcessor(globals: DisposableStack, sampleRate: number) {
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  class Worklet {
    readonly port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage: vi.fn<(data: unknown) => void>(),
    };
    process(_inputs: Float32Array[][]): boolean {
      return true;
    }
  }
  let Processor!: new (options?: {
    processorOptions: { meterOnly?: boolean; continuous?: boolean };
  }) => Worklet;
  setGlobal("sampleRate", sampleRate);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, processor: typeof Processor) => {
    Processor = processor;
  });
  vi.resetModules();
  await import("./pcmWorklet");
  return Processor;
}

it("meters microphone-only capture like transcription without emitting PCM", async () => {
  using globals = new DisposableStack();
  const Processor = await loadProcessor(globals, 48_000);
  const transcription = new Processor();
  const microphone = new Processor({ processorOptions: { meterOnly: true } });
  transcription.port.onmessage?.({ data: "start" });
  microphone.port.onmessage?.({ data: "start" });
  const feed = (samples: Float32Array) => {
    transcription.process([[samples]]);
    microphone.process([[samples]]);
  };
  const levels = (processor: typeof transcription) =>
    processor.port.postMessage.mock.calls
      .map(([data]) => data)
      .filter((data) => typeof data === "number");

  feed(new Float32Array(2_399).fill(0.1));
  expect(levels(microphone)).toHaveLength(0);
  feed(new Float32Array(1).fill(0.1));
  expect(levels(microphone)).toHaveLength(1);
  feed(new Float32Array(48_000).fill(0.25));
  feed(new Float32Array(2_400));

  const measured = levels(microphone);
  expect(measured).toEqual(levels(transcription));
  expect(measured).toHaveLength(22);
  expect(measured[0]).toBeGreaterThan(0);
  expect(measured[0]).toBeLessThan(0.4);
  expect(measured.at(-1)).toBeGreaterThan(0);
  expect(measured.at(-1)).toBeLessThan(measured.at(-2)!);
  expect(
    transcription.port.postMessage.mock.calls.some(([data]) => data instanceof Float32Array),
  ).toBe(true);
  expect(microphone.port.postMessage.mock.calls.every(([data]) => typeof data === "number")).toBe(
    true,
  );
  microphone.port.onmessage?.({ data: "stop" });
  expect(microphone.port.postMessage).toHaveBeenLastCalledWith("stopped");
});

it("keeps capturing dictation past five minutes while ordinary voice input stops", async () => {
  using globals = new DisposableStack();
  const Processor = await loadProcessor(globals, 16_000);
  const capture = (continuous: boolean) => {
    const processor = new Processor({ processorOptions: { continuous } });
    processor.port.onmessage?.({ data: "start" });
    const second = new Float32Array(16_000).fill(0.25);
    for (let i = 0; i < 301; i++) processor.process([[second]]);
    processor.port.onmessage?.({ data: "stop" });
    return processor.port.postMessage.mock.calls.reduce(
      (size, [data]) => size + (data instanceof Float32Array ? data.length : 0),
      0,
    );
  };
  expect(capture(false)).toBe(4_800_000);
  expect(capture(true)).toBe(4_816_000);
});
