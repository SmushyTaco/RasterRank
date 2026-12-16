/** Independent PNG streams plus round trips through the native precision paths. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { deflateSync } from "node:zlib";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rank, verify } from "@rasterrank/core";
import { decodeNative, nativeCodec } from "@rasterrank/core/codecs";
import { chunk } from "./fixtures.mjs";

const limits = {
  maxPixels: 100000,
  timeoutMs: 60000,
  memoryBytes: 64 * 1024 * 1024,
  effort: "fast",
};
const strict = { includeOriginal: false, effort: "fast", strict: true };
const red = [0, 1, 254, 255, 255, 4, 5, 0, 1, 2, 3, 4, 253, 255, 99, 128];
const wide = red.map((v) => v * 257);
/** Emit actual network-order PNG samples without RasterRank's PNG writer. */
function image(frames = [wide], bits = 16, tags = []) {
  const words = (...values) => {
    const buf = Buffer.alloc(values.length * 4);
    values.forEach((v, i) => buf.writeUInt32BE(v, i * 4));
    return buf;
  };
  const w = frames[0].length / 4, animated = frames.length > 1;
  const parts = [
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([words(w, 1), Buffer.from([bits, 6, 0, 0, 0])])),
    ...tags,
  ];
  if (animated) parts.push(chunk("acTL", words(frames.length, 3)));
  let index = 0;
  for (const [i, frame] of frames.entries()) {
    if (animated) {
      parts.push(
        chunk(
          "fcTL",
          Buffer.concat([words(index++, w, 1, 0, 0, (i + 1) * 65536 + 10), Buffer.from([0, 0])]),
        ),
      );
    }
    const row = Buffer.alloc(1 + frame.length * bits / 8);
    frame.forEach((value, j) => row.writeUIntBE(value, 1 + j * bits / 8, bits / 8));
    const payload = deflateSync(row);
    parts.push(
      i === 0 ? chunk("IDAT", payload) : chunk("fdAT", Buffer.concat([words(index++), payload])),
    );
  }
  return Buffer.concat([...parts, chunk("IEND", Buffer.alloc(0))]);
}
/** The first encoding always uses the requested native precision when available. */
async function encode(format, image) {
  const codec = await nativeCodec(format);
  for await (const bytes of codec.encode(image, limits)) return bytes;
  throw new Error("No " + format + " encoding");
}
test("all 256 codes expand and reduce exactly, including cached WebP", async (t) => {
  const cache = await mkdtemp(join(tmpdir(), "rank-precision-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const codes = Array.from({ length: 256 }, (_, i) => i);
  const src = image([codes.map((x) => x * 257)]), low = image([codes], 8);
  assert.ok((await verify(src, low)).identical);
  const opts = { ...strict, cache, formats: ["webp"] };
  const [candidate] = await rank(src, opts);
  assert.equal(candidate.format, "webp");
  assert.equal(candidate.bitDepth, 8);
  assert.equal(candidate.sourcePrecision.bitDepth, 16);
  assert.deepEqual([...(await decodeNative("webp", candidate.data, limits)).data], codes);
  assert.equal((await rank(src, opts))[0].cached, true);
  assert.equal((await rank(src, opts))[0].bitDepth, 8);
});
test("one low bit in visible, hidden or alpha data excludes WebP and AVIF", async () => {
  for (const index of [1, 4, 11]) {
    const altered = wide.slice();
    altered[index] ^= 1;
    const src = image([altered]);
    const comparison = await verify(src, image([red], 8));
    assert.equal(comparison.changedPixels, 1);
    assert.equal(comparison.alphaMatches, index !== 11);
    const ranked = await rank(src, strict);
    assert.deepEqual(ranked.map((r) => r.format).sort(), ["jxl", "png"]);
    assert.ok(ranked.every((r) => r.bitDepth === 16));
    for (const result of ranked) assert.ok((await verify(src, result.data)).identical);
  }
});
test("APNG checks all frames before reduction and preserves 16-bit playback", async () => {
  const last = wide.slice();
  last[4] = 65534;
  const src = image([wide, last]);
  const comparison = await verify(src, image([red, red], 8));
  assert.equal(comparison.changedPixels, 1);
  const ranked = await rank(src, strict);
  assert.deepEqual(ranked.map((r) => r.format).sort(), ["apng", "jxl"]);
  for (const result of ranked) {
    assert.equal(result.frameCount, 2);
    assert.equal(result.animation.plays, 3);
    assert.equal(result.bitDepth, 16);
    assert.ok((await verify(result.data, src)).identical);
  }
  const exact = await rank(image([wide, red.slice().reverse().map((n) => n * 257)]), strict);
  assert.ok(exact.some((x) => x.format === "webp" && x.bitDepth === 8));
});
test("10/12-bit AVIF and HDR color tags survive AVIF, PNG significant bits and JXL", async () => {
  for (const [bits, primaries, transfer] of [[10, 9, 16], [12, 9, 18], [10, 12, 13]]) {
    const peak = 2 ** bits - 1;
    const words = Uint16Array.from({ length: 256 }, (_, i) => i % 4 === 3 ? peak : (i * 41) % peak);
    words[7] = 0;
    words[4] = 1;
    const color = { primaries, transfer };
    const source = await encode("avif", {
      width: 8,
      height: 8,
      bitDepth: bits,
      color,
      data: new Uint8Array(words.buffer),
    });
    const initial = await decodeNative("avif", source, limits);
    assert.deepEqual(initial.color, color);
    assert.deepEqual([...initial.data], [...new Uint8Array(words.buffer)]);
    const results = await rank(source, strict);
    assert.deepEqual(results.map((r) => r.format).sort(), ["avif", "jxl", "png"]);
    for (const r of results) {
      assert.equal(r.bitDepth, bits);
      assert.deepEqual(r.color, color);
      assert.equal(r.sampleType, "uint");
      assert.ok((await verify(source, r.data)).identical);
      if (r.format === "png") {
        assert.equal(r.data[24], 16);
        assert.ok(Buffer.from(r.data).includes("sBIT"));
      }
    }
  }
});
test("16-bit PQ PNG preserves content light levels and excludes SDR-only encoders", async () => {
  const tag = chunk("cICP", Buffer.from([9, 16, 0, 1]));
  const light = Buffer.alloc(8);
  light.writeUInt32BE(10000000);
  light.writeUInt32BE(4000000, 4);
  const src = image([wide], 16, [tag, chunk("cLLi", light)]);
  const v = await verify(src, image());
  assert.equal(v.colorSpaceMatches, false);
  assert.equal(v.identical, false);
  assert.equal(v.changedPixels, 0);
  const r = await rank(src, strict);
  assert.deepEqual(r.map((x) => x.format).sort(), ["avif", "png"]);
  for (const item of r) assert.equal(item.color.maxCLL, 10000000);
});
test("unusual integer depths keep low bits and do not become ordinary RGBA8", async () => {
  for (const bitDepth of [1, 5, 9, 11, 13, 15, 17, 20, 24]) {
    const peak = 2 ** bitDepth - 1;
    const codes = [1, peak, peak - 1, peak, 0, 1, 0, 0, peak, 1, peak, peak];
    const payload = bitDepth > 16
      ? Uint32Array.from(codes)
      : bitDepth > 8
      ? Uint16Array.from(codes)
      : Uint8Array.from(codes);
    const data = new Uint8Array(payload.buffer);
    const bytes = await encode("jxl", { bitDepth, width: 3, height: 1, data });
    const decoded = await decodeNative("jxl", bytes, limits);
    assert.equal(decoded.bitDepth, bitDepth);
    assert.deepEqual([...decoded.data], [...data]);
  }
});
test("binary16 and binary32 preserve signed, above-white and fractional float values", async () => {
  for (const bitDepth of [16, 32]) {
    const data = Buffer.alloc(8 * bitDepth / 8);
    const view = new DataView(data.buffer, data.byteOffset, data.length);
    for (
      const [i, v] of [-1, 0.5, 12, 1, -0, 0.25, bitDepth === 16 ? 0.125 : Math.fround(0.1), 0]
        .entries()
    ) {
      if (bitDepth === 16) view.setFloat16(i * 2, v, true);
      else view.setFloat32(i * 4, v, true);
    }
    const source = await encode("jxl", {
      width: 2,
      height: 1,
      data,
      bitDepth,
      sampleType: "float",
      color: { primaries: 9, transfer: 8 },
    });
    const decoded = await decodeNative("jxl", source, limits);
    assert.ok(data.equals(decoded.data));
    const candidates = await rank(source, strict);
    assert.deepEqual(candidates.map((x) => x.format), ["jxl"]);
    assert.equal(candidates[0].sampleType, "float");
    assert.equal(candidates[0].bitDepth, bitDepth);
  }
});
test("only exactly reversible binary32 values get a binary16 competitor", async () => {
  const codec = await nativeCodec("jxl");
  const data = new Uint8Array(Float32Array.of(0.5, -0, 4, 1).buffer);
  const input = { width: 1, height: 1, bitDepth: 32, sampleType: "float", data };
  const files = [];
  for await (const candidate of codec.encode(input, limits)) files.push(candidate);
  assert.equal(files.length, 2);
  assert.equal((await decodeNative("jxl", files[1], limits)).bitDepth, 16);
  assert.ok((await verify(files[0], files[1])).identical);
});
test("native 12-bit and 16-bit lossless JPEG preserve every channel", async () => {
  for (const depth of [12, 16]) {
    const bytes = await readFile("tests/data/ref-" + depth + ".jpg");
    const decoded = await decodeNative("jpeg", bytes, limits);
    assert.equal(decoded.bitDepth, depth);
    const peak = 2 ** depth - 1;
    // The TurboJPEG reference files are 16x8 RGB ramps with no chroma subsampling.
    for (let i = 0; i < 128; i++) {
      for (let c = 0; c < 4; c++) {
        assert.equal(
          decoded.data.readUInt16LE((4 * i + c) * 2),
          c === 3 ? peak : ((3 * i + c) * 173 + 1) % peak,
        );
      }
    }
    const r = await rank(bytes, strict);
    assert.deepEqual(
      r.map((x) => x.format).sort(),
      depth === 12 ? ["avif", "jxl", "png"] : ["jxl", "png"],
    );
    assert.ok(r.every((x) => x.bitDepth === depth));
  }
});
test("a distinct 8-bit alpha plane in a 16-bit JPEG XL is expanded exactly", async () => {
  const file = await readFile("tests/data/mixed.jxl");
  const decoded = await decodeNative("jxl", file, limits);
  const codes = [0, 251, 1, 0, 4, 65535, 26, 257, 99, 302, 401, 65535];
  assert.ok((await verify(file, image([codes]))).identical);
  assert.equal(decoded.bitDepth, 16);
});
test("color metadata and a separate mastering display survive without tone mapping", async () => {
  const m = Buffer.from("8a48390821349baa199608fc3d1340420098968000000032", "hex");
  const hdr = image([wide], 16, [chunk("cICP", Buffer.from([9, 16, 0, 1])), chunk("mDCv", m)]);
  const r = await rank(hdr, strict);
  assert.deepEqual(r.map((x) => x.format), ["png"]);
  assert.equal(r[0].color.masteringDisplay, m.toString("hex"));
  assert.equal(
    (await verify(hdr, image([wide], 16, [chunk("cICP", Buffer.from([9, 16, 0, 1]))]))).identical,
    false,
  );
  const gamma = Buffer.alloc(4);
  gamma.writeUInt32BE(100000);
  const linear = image([wide], 16, [chunk("gAMA", gamma)]);
  const results = await rank(linear, strict);
  assert.deepEqual(results.map((x) => x.format).sort(), ["avif", "jxl", "png"]);
  assert.ok(results.every((x) => x.color.transfer === 8));
});
test("animated HDR AVIF and floating-point JPEG XL preserve every frame and its timing", async () => {
  for (const bits of [10, 12, 32]) {
    const peak = bits === 32 ? 1 : 2 ** bits - 1;
    const ArrayType = bits === 32 ? Float32Array : Uint16Array;
    const data = new Uint8Array(
      ArrayType.from(
        { length: 768 },
        (_, i) =>
          i % 4 === 3
            ? (i < 256 || i % 3 ? peak : 0)
            : bits === 32
            ? (i - 210) / 43
            : (i * 827) % peak,
      ).buffer,
    );
    const src = {
      width: 8,
      height: 8,
      data,
      bitDepth: bits,
      sampleType: bits === 32 ? "float" : "uint",
      color: { primaries: 9, transfer: bits === 10 ? 16 : bits === 12 ? 18 : 8 },
      animation: {
        plays: 3,
        delays: [1, 2, 3].map((numerator) => ({ numerator, denominator: 10 })),
      },
    };
    const format = bits === 32 ? "jxl" : "avif";
    const file = await encode(format, src);
    const decoded = await decodeNative(format, file, limits);
    assert.ok(Buffer.from(data).equals(decoded.data));
    const ranked = await rank(file, strict);
    assert.deepEqual(
      ranked.map((x) => x.format).sort(),
      bits === 32 ? ["jxl"] : ["apng", "avif", "jxl"],
    );
    for (const result of ranked) {
      assert.equal(result.bitDepth, bits);
      assert.equal(result.frameCount, 3);
      assert.equal(result.animation.plays, 3);
      assert.deepEqual(result.color, src.color);
      assert.ok((await verify(file, result.data)).identical);
    }
  }
});
test("sBIT never hides a low-order difference and high-precision buffers respect memory limits", async () => {
  const altered = wide.slice();
  altered[4] ^= 1;
  const src = image([altered], 16, [chunk("sBIT", Buffer.from([8, 8, 8, 8]))]);
  const d = await decodeNative("png", src, limits);
  assert.equal(d.bitDepth, 16);
  assert.equal((await verify(src, image([red], 8))).changedPixels, 1);
  await assert.rejects(decodeNative("png", src, { ...limits, memoryBytes: 256 }), /limit/);
});
