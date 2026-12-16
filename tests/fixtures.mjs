/** Deterministic sRGB PNGs used by tests and benchmarks. */
import { Buffer } from "node:buffer";
import { crc32, deflateSync } from "node:zlib";
/** Build one PNG chunk with a real checksum. */
export function chunk(type, body) {
  const data = Buffer.concat([Buffer.from(type), body]);
  const bytes = Buffer.alloc(data.length + 8);
  bytes.writeUInt32BE(body.length);
  data.copy(bytes, 4);
  bytes.writeUInt32BE(crc32(data), bytes.length - 4);
  return bytes;
}
/** Generate a static, unfiltered RGBA image with optional hidden colors. */
export function png(w = 192, h = 128, alpha = true, seed = 3, ancillary = false) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w);
  head.writeUInt32BE(h, 4);
  head.set([8, 6], 8);
  const raw = Buffer.alloc(h * (4 * w + 1));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * (4 * w + 1) + 1 + x * 4;
      const v = ((x >> 3) + (y >> 4) * seed) % 13;
      raw.set([v * 19, seed + v, 254 - v, alpha ? [0, 1, 61, 184, 255][v % 5] : 255], i);
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", head),
    ...(ancillary ? [chunk("acTL", Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]))] : []),
    chunk("IDAT", deflateSync(raw, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
