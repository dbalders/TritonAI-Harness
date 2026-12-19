// An eval script, not server code: it uses zlib to write a test image.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeZlib from "node:zlib";
import type { Frame } from "@t3tools/shared/liveTargetModel";

export type Rectangle = Frame & { readonly rgb: readonly [number, number, number] };

const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(NodeZlib.crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
};

/** A white PNG with filled rectangles. The probe asks the model about it, so no real screen is sent. */
export const png = (width: number, height: number, rectangles: ReadonlyArray<Rectangle>) => {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height, 0xff);
  for (let y = 0; y < height; y++) {
    // Each row starts with its filter type. 0 is "none".
    raw[y * stride] = 0;
    for (const rectangle of rectangles) {
      if (y < rectangle.y || y >= rectangle.y + rectangle.h) continue;
      const end = Math.min(width, rectangle.x + rectangle.w);
      for (let x = Math.max(0, rectangle.x); x < end; x++)
        raw.set(rectangle.rgb, y * stride + 1 + x * 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  // 8 bits per channel, RGB, and the only compression, filter and interlace methods.
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};
