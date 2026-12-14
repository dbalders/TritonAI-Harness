import { voiceUsesWordSpaces } from "@t3tools/client-runtime/voice-input";

const SAMPLE_RATE = 16_000;

// The worklet delivers half-second frames. Prefer a pause, but leave headroom
// below the server's five-minute per-request limit even for uninterrupted speech.
const PAUSE_AFTER = 150 * SAMPLE_RATE;
const SPLIT_AFTER = 240 * SAMPLE_RATE;

// Look for a quiet tenth of a second. At the deadline, use the quietest
// available window and carry the rest of the frame into the next request.
function splitPoint(frame: Float32Array, required: boolean) {
  const width = SAMPLE_RATE / 10;
  let lowest = Infinity;
  let split = 0;
  for (let end = width; end <= frame.length; end += width) {
    let energy = 0;
    for (let i = end - width; i < end; i++) energy += frame[i]! ** 2;
    if (energy <= lowest) {
      lowest = energy;
      split = end === frame.length ? end : end - width / 2;
    }
  }
  return required || lowest < width * 0.01 ** 2 ? split : 0;
}

/** Keep one microphone session and commit only once, after the shortcut is released. */
export function createDictationStream(input: {
  readonly locale: string;
  readonly signal: AbortSignal;
  readonly canSend: () => boolean;
  readonly transcribe: (pcm: Uint8Array) => Promise<string>;
}) {
  const { signal, canSend, transcribe } = input;
  const parts: Promise<string | null>[] = [];
  let frames: Float32Array[] = [];
  let samples = 0;

  async function send(pcm: Uint8Array) {
    // Each request has a 130s deadline, shorter than the minimum segment.
    // Retry one failed segment without holding up capture or replaying earlier audio.
    for (let attempt = 0; attempt < 2 && !signal.aborted && canSend(); attempt++) {
      try {
        return (await transcribe(pcm)).trim();
      } catch {
        // Keep a visible gap if this part remains unavailable.
      }
    }
    return null;
  }

  function append(frame: Float32Array) {
    frames.push(frame);
    samples += frame.length;
  }

  function flush() {
    if (!samples) return;
    const pcm = new Float32Array(samples);
    let offset = 0;
    for (const frame of frames) {
      pcm.set(frame, offset);
      offset += frame.length;
    }
    frames = [];
    samples = 0;
    parts.push(send(new Uint8Array(pcm.buffer)));
  }

  return {
    continuous: true,
    feed(frame: Float32Array) {
      if (signal.aborted) return;
      // Wait for another full frame before splitting. A release at the
      // boundary can otherwise send just the resampler's final few samples.
      if (samples >= PAUSE_AFTER && frame.length >= SAMPLE_RATE / 2) {
        const previous = frames.at(-1)!;
        const split = splitPoint(previous, samples >= SPLIT_AFTER);
        if (split) {
          frames.pop();
          samples -= previous.length;
          append(previous.subarray(0, split));
          flush();
          append(previous.subarray(split));
        }
      }
      append(frame);
    },
    async finish() {
      signal.throwIfAborted();
      flush();
      const results = await Promise.all(parts);
      signal.throwIfAborted();
      if (!canSend()) throw new Error("Voice consent was revoked.");
      if (results.includes(null) && !results.some(Boolean))
        throw new Error("Could not transcribe dictation.");
      return results
        .map((text) => text ?? "[Transcription failed]")
        .filter(Boolean)
        .join(voiceUsesWordSpaces(input.locale) ? " " : "");
    },
  };
}
