import { expect, it } from "vite-plus/test";
import { createDictationStream } from "./continuousDictation";

it("transcribes during a hold and preserves speech around a short pause, retry and missing part", async () => {
  let resolveFirst!: (text: string) => void;
  const first = new Promise<string>((resolve) => {
    resolveFirst = resolve;
  });
  const received: number[] = [];
  let retry = true;
  const stream = createDictationStream({
    locale: "en",
    signal: new AbortController().signal,
    canSend: () => true,
    transcribe: async (pcm) => {
      const audio = new Float32Array(pcm.buffer);
      if (audio[0] === 0.5) throw new Error("Unavailable");
      if (audio[0] === 0 && retry) {
        retry = false;
        throw new Error("Try again");
      }
      received.push(audio.length);
      if (audio[0] === 0) return "second";
      return audio.at(-1) === 0.75 ? "end" : first;
    },
  });
  const speech = new Float32Array(8_000).fill(0.25);
  for (let i = 0; i < 299; i++) stream.feed(speech);
  stream.feed(speech.slice().fill(0, 3_200, 4_800));
  stream.feed(speech);
  expect(received).toEqual([2_396_000]);
  for (let i = 1; i < 480; i++) stream.feed(speech);
  const missing = new Float32Array(8_000).fill(0.5);
  for (let i = 0; i < 480; i++) stream.feed(missing);
  stream.feed(speech);
  stream.feed(new Float32Array(37).fill(0.75));
  const result = stream.finish();
  resolveFirst("First");
  await expect(result).resolves.toBe("First second [Transcription failed] end");
  expect(received.reduce((sum, count) => sum + count, 0)).toBe(6_248_037);
});

it("does not retry a cancelled upload or send the buffered tail", async () => {
  const abort = new AbortController();
  let sent = 0;
  const stream = createDictationStream({
    locale: "en",
    signal: abort.signal,
    canSend: () => true,
    transcribe: async (pcm) => {
      sent += pcm.byteLength;
      abort.abort();
      throw new Error("Interrupted");
    },
  });
  const silence = new Float32Array(8_000);
  for (let i = 0; i < 301; i++) stream.feed(silence);
  await expect(stream.finish()).rejects.toBe(abort.signal.reason);
  expect(sent).toBe(9_600_000);
});
