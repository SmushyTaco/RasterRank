/** Precision planning, independent fraction checks and verified multi-depth competitions. */
import { bestJxlGroup, InvalidJxlStream, paletteLimit } from "../dist/jxl.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getAvailableCodecs, nativeCodec, rank, selectPrecisions, verify } from "@rasterrank/core";

const options = {
  effort: "maximum",
  maxPixels: 1000,
  timeoutMs: 60000,
  memoryBytes: 64 * 1024 * 1024,
};
const uint = (bitDepth) => ({ sampleType: "uint", bitDepth });
const depths = Array.from({ length: 32 }, (_, i) => i + 1);
const all = { name: "x-test", supportedPrecisions: depths.map(uint) };
const label = (p) => p.sampleType + p.bitDepth;
const plan = (image, codec, effort = "maximum") =>
  selectPrecisions(image, codec, { ...options, effort }).map(label);

/** Construct a little-endian single-pixel unsigned canvas. */
function pixel(bits, value) {
  const array = bits <= 8 ? Uint8Array : bits <= 16 ? Uint16Array : Uint32Array;
  const peak = 2 ** bits - 1;
  return {
    width: 1,
    height: 1,
    ...uint(bits),
    data: new Uint8Array(array.of(value, 0, peak, peak).buffer),
  };
}
/** Render one pixel with one variable binary32 component. */
function real(value) {
  return {
    width: 1,
    height: 1,
    bitDepth: 32,
    sampleType: "float",
    data: new Uint8Array(Float32Array.of(value, 0, 1, 1).buffer),
  };
}
/** Encode a reference without changing its precision. */
async function original(format, image, limits = options) {
  const codec = await nativeCodec(format);
  for await (
    const bytes of codec.encode(image, { ...limits, effort: "fast", fixedPrecision: true })
  ) return bytes;
  throw new Error("Missing encoded reference");
}
test("all unsigned source and target widths 1 through 32 agree with BigInt fractions", () => {
  for (const bits of depths) {
    const peak = 2 ** bits - 1;
    for (
      const code of new Set([
        0,
        1,
        peak - 1,
        peak,
        Math.floor(peak / 3),
        Math.floor(peak / 15),
        Math.floor(peak / 255),
        Math.floor(peak / 65535),
      ])
    ) {
      const expected = depths.filter((n) =>
        (BigInt(code) * BigInt(2 ** n - 1)) % BigInt(peak) === 0n
      );
      const actual = selectPrecisions(pixel(bits, code), all, options).map((p) => p.bitDepth);
      assert.deepEqual(actual.sort((a, b) => a - b), expected, bits + " bits, value " + code);
    }
  }
});
test("compatible widths can be smaller, larger or non-divisors of the source", async () => {
  const jxl = await nativeCodec("jxl"), avif = await nativeCodec("avif");
  assert.deepEqual(plan(pixel(16, 4369), jxl), [
    "uint16",
    "uint4",
    "uint8",
    "uint12",
    "uint20",
    "uint24",
  ]);
  assert.deepEqual(plan(pixel(16, 4369), avif), ["uint8", "uint12"]);
  assert.deepEqual(plan(pixel(12, 1365), avif), ["uint12", "uint8", "uint10"]);
  assert.deepEqual(plan(pixel(10, 341), avif), ["uint10", "uint8", "uint12"]);
  assert.deepEqual(plan(pixel(32, 65537), jxl), ["uint16"]);
  assert.deepEqual(plan(pixel(32, 65538), jxl), []);
  assert.deepEqual(plan(pixel(16, 4370), avif), []);
  const png = await nativeCodec("png");
  assert.deepEqual(selectPrecisions(pixel(8, 1), png, { ...options, memoryBytes: 64 }), [uint(8)]);
  assert.deepEqual(selectPrecisions(pixel(8, 1), png, { ...options, memoryBytes: 128 }), [
    uint(8),
    uint(16),
  ]);
});
test("effort budgets are nested, deterministic and cover every declared layout", async () => {
  const jxl = await nativeCodec("jxl"), binary = pixel(8, 255);
  const info = (await getAvailableCodecs()).find((c) => c.format === "jxl");
  assert.deepEqual(info.supportedPrecisions, jxl.supportedPrecisions);
  const fast = plan(binary, jxl, "fast"),
    balanced = plan(binary, jxl, "balanced"),
    high = plan(binary, jxl, "high"),
    maximum = plan(binary, jxl);
  assert.deepEqual(fast, ["uint8", "uint1", "float16"]);
  assert.deepEqual(balanced, [
    "uint8",
    "uint1",
    "uint10",
    "uint12",
    "uint16",
    "float16",
    "float32",
  ]);
  assert.ok(high.length > balanced.length && high.length < maximum.length);
  assert.ok(high.includes("uint24"));
  assert.ok(balanced.every((p) => high.includes(p)));
  assert.ok(high.every((p) => maximum.includes(p)));
  assert.equal(maximum.length, 26);
  assert.deepEqual(new Set(maximum), new Set(jxl.supportedPrecisions.map(label)));
  assert.deepEqual(plan(binary, jxl, "exhaustive"), maximum);
  assert.deepEqual(plan(binary, { name: "x-old" }), ["uint8"]);
  assert.deepEqual(plan(binary, { ...all, supportedPrecisions: [uint(12), uint(8), uint(12)] }), [
    "uint8",
    "uint12",
  ]);
});
test("one hidden channel, alpha or separate poster constrains the whole animation", async () => {
  const png = await nativeCodec("apng");
  const binary = pixel(16, 0), delay = { numerator: 1, denominator: 10 };
  const frames = {
    ...binary,
    animation: { plays: 2, delays: [delay, delay] },
    data: new Uint8Array([...binary.data, ...binary.data]),
    poster: binary.data.slice(),
  };
  assert.equal(plan(frames, png).length, 16);
  frames.poster[0] = 1;
  assert.deepEqual(plan(frames, png), ["uint16"]);
  frames.poster[0] = 0;
  frames.data.fill(0, 14);
  frames.data[8] = 1;
  assert.deepEqual(plan(frames, png), ["uint16"]);
  frames.data[8] = 0;
  frames.data[14] = 1;
  assert.deepEqual(plan(frames, png), ["uint16"]);
});
test("exact floating endpoints compete as unsigned samples with full native verification", async () => {
  const src = await original("jxl", real(1));
  const results = await rank(src, { strict: true, effort: "fast", includeOriginal: false });
  assert.deepEqual(results.map((r) => r.format).sort(), ["avif", "jxl", "png", "webp"]);
  for (const r of results) {
    assert.deepEqual(r.sourcePrecision, { sampleType: "float", bitDepth: 32 });
    if (r.format !== "jxl") assert.equal(r.sampleType, "uint");
    assert.ok((await verify(src, r.data)).identical);
    assert.ok((await verify(r.data, src)).identical);
  }
  const half = {
    width: 1,
    height: 1,
    sampleType: "float",
    bitDepth: 16,
    data: new Uint8Array(Uint16Array.of(0x3c00, 0, 0x3c00, 0x3c00).buffer),
  };
  const halfFile = await original("jxl", half);
  assert.ok((await verify(src, halfFile)).identical);
  const sameBytes = await original("png", { ...half, sampleType: "uint" });
  assert.equal((await verify(halfFile, sameBytes)).identical, false);
  const webp = await nativeCodec("webp");
  assert.deepEqual(plan(half, webp), ["uint8"]);
  assert.deepEqual(plan({ ...real(1), color: { primaries: 9, transfer: 16 } }, webp), []);
});
test("floating near matches and signed zero cannot enter the integer search", async () => {
  const jxl = await nativeCodec("jxl");
  for (const value of [-0, 0.5, Math.fround(128 / 255), -1, 1.5, 2 ** -149]) {
    assert.deepEqual(plan(real(value), all), []);
    assert.ok(plan(real(value), jxl).every((x) => x.startsWith("float")));
  }
  assert.deepEqual(plan(real(2 ** -149), jxl), ["float32"]);
  assert.deepEqual(plan(real(2 ** -24), jxl), ["float32", "float16"]);
  for (const value of [Infinity, NaN]) assert.throws(() => plan(real(value), all), /finite/);
  const near = await original("jxl", real(Math.fround(128 / 255)));
  const integer = await original("png", pixel(8, 128));
  assert.equal((await verify(near, integer)).identical, false);
});

test("custom trials use exact scale factors, verify independently and key the cache by plan", async (t) => {
  const src = await original("png", pixel(16, 4369));
  const cache = await mkdtemp(join(tmpdir(), "rank-plan-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const trials = [], images = new Map();
  const codec = {
    name: "x-probe",
    extension: "probe",
    mimeType: "image/probe",
    version: "1",
    supportedPrecisions: [4, 12, 16, 32].map(uint),
    isAvailable: () => Promise.resolve(true),
    encode(image, opts) {
      const n = image.bitDepth;
      assert.ok(opts.fixedPrecision);
      const buf = new DataView(image.data.buffer, image.data.byteOffset);
      const sample = n === 32
        ? buf.getUint32(0, true)
        : n === 4
        ? buf.getUint8(0)
        : buf.getUint16(0, true);
      assert.equal(sample, (2 ** n - 1) / 15);
      trials.push(n);
      images.set(n, image);
      return Promise.resolve(new Uint8Array(n === 12 ? 1 : 4).fill(n));
    },
    decode: (bytes) => Promise.resolve(images.get(bytes[0])),
  };
  const config = {
    cache,
    includeOriginal: false,
    effort: "maximum",
    formats: [codec.name],
    codecs: [codec],
    strict: true,
  };
  const [winner] = await rank(src, config);
  assert.deepEqual(trials, [16, 4, 12, 32]);
  assert.equal(winner.bitDepth, 12);
  assert.ok((await rank(src, config))[0].cached);
  codec.supportedPrecisions = [uint(4), uint(16)];
  const [other] = await rank(src, config);
  assert.equal(other.cached, false);
  assert.equal(other.bitDepth, 16);
  assert.deepEqual(trials, [16, 4, 12, 32, 16, 4]);
  codec.supportedPrecisions = [uint(4), uint(12), uint(16), uint(32)];
  const encode = codec.encode;
  codec.encode = (image, opts) => {
    if (image.bitDepth === 32) throw new Error("encoder failed");
    if (image.bitDepth === 12) {
      images.set(12, { ...image, data: new Uint8Array(image.data.length) });
      return Promise.resolve(Uint8Array.of(12));
    }
    return encode(image, opts);
  };
  const incomplete = await rank(src, { ...config, strict: false, cache: false });
  assert.equal(incomplete[0].bitDepth, 16);
  assert.equal(incomplete.warnings.length, 2);
});
test("maximum and exhaustive compare every configured PNG setting across compatible depths", async () => {
  const png = await nativeCodec("png"), image = pixel(8, 1), src = await original("png", image);
  for (const [effort, count] of [["maximum", 4], ["exhaustive", 12]]) {
    const sizes = [];
    for await (const bytes of png.encode(image, { ...options, effort })) sizes.push(bytes.length);
    assert.equal(sizes.length, count);
    const [winner] = await rank(src, {
      formats: ["png"],
      effort,
      includeOriginal: false,
      strict: true,
    });
    assert.equal(winner.size, Math.min(...sizes));
  }
});
/** Generate unique opaque tuples without losing high-order bits. */
function distinctColors(count) {
  const data = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    data.set([i, i >>> 8, i >>> 16, 255], i * 4);
  }
  return { width: count, height: 1, ...uint(8), data };
}
test("palette limits count exact RGBA tuples across frames and stop at the native cap", () => {
  for (const bits of [8, 16, 24]) {
    const stride = bits === 8 ? 4 : bits === 16 ? 8 : 16;
    const data = new Uint8Array(stride * 6 + 3).subarray(3);
    data[stride] = 1; // Hidden red at zero alpha.
    data[stride * 2 + stride / 2] = 1; // Low blue bit.
    data[stride * 3 + 3 * stride / 4] = 1; // Alpha only.
    data[stride * 4] = 1; // A color repeated in the other frame.
    const image = {
      width: 3,
      height: 1,
      ...uint(bits),
      data,
      animation: {
        plays: 0,
        delays: Array(2).fill({ numerator: 1, denominator: 10 }),
      },
    };
    assert.equal(paletteLimit(image), 4);
  }
  assert.equal(paletteLimit(distinctColors(71000)), 70913);
  assert.throws(() => paletteLimit(distinctColors(2), AbortSignal.abort()), { name: "AbortError" });
});
test("dynamic palettes supplement the existing settings only above 2500 colors", async () => {
  for (const count of [2500, 2501, 4096]) {
    const image = distinctColors(count);
    const palettes = new Map();
    const encode = ({ palette, predictor }) => {
      palettes.set(palette, (palettes.get(palette) ?? 0) + 1);
      const size = palette === 2500 ? 4 : palette === 4096 && predictor === 15 ? 2 : 8;
      return Promise.resolve(new Uint8Array(size));
    };
    const best = await bestJxlGroup(image, encode, () => Promise.resolve(image), options);
    assert.equal(best.length, count === 4096 ? 2 : 4);
    const expected = count === 2500 ? [2500, -1] : [2500, -1, count];
    assert.deepEqual(palettes, new Map(expected.map((n) => [n, 204])));
  }
});
test("JPEG XL explores the full group matrix and keeps distinct automatic patch results", async () => {
  const image = pixel(8, 1);
  const trials = new Set(), decoded = new Set();
  const encode = ({ palette, size, predictor, patches }) => {
    trials.add([128 << size, palette, predictor, patches].join("/"));
    // Different contents of the same size must still be checked. Most auto
    // results duplicate patch-on, except for a single smaller valid stream.
    if (patches === -1 && size === 3 && palette === 2500 && predictor === -1) {
      return Promise.resolve(Uint8Array.of(10, 20, 30));
    }
    return Promise.resolve(Uint8Array.of(palette, size, predictor, patches === 0 ? 0 : 1));
  };
  const decode = (bytes) => {
    const key = bytes.join("/");
    assert.ok(!decoded.has(key), "Repeated verification of " + key);
    decoded.add(key);
    return Promise.resolve(image);
  };
  const winner = await bestJxlGroup(image, encode, decode, options);
  assert.deepEqual(winner, Uint8Array.of(10, 20, 30));
  assert.equal(decoded.size, 273);
  assert.equal(trials.size, 408);
  for (const size of [128, 256, 512, 1024]) {
    for (const palette of [2500, -1]) {
      for (let predictor = -1; predictor <= 15; predictor++) {
        for (const patches of [0, 1, -1]) {
          assert.ok(trials.has([size, palette, predictor, patches].join("/")));
        }
      }
    }
  }
});
test("float32 only runs group settings compatible with its native safeguards", async () => {
  const image = real(0.5);
  const trials = new Set();
  const encode = ({ palette, size, predictor, patches }) => {
    assert.equal(palette, -1);
    assert.equal(predictor, 0);
    trials.add(size + "/" + patches);
    return Promise.resolve(Uint8Array.of(size, patches));
  };
  await bestJxlGroup(image, encode, () => Promise.resolve(image), options);
  assert.equal(trials.size, 12);
});
test("JPEG XL rejects corrupt and inexact groups without masking operational errors", async () => {
  const image = pixel(8, 1);
  const encode = ({ patches }) => Promise.resolve(new Uint8Array(patches + 2));
  const decode = (bytes) => {
    if (bytes.length === 1) throw new InvalidJxlStream();
    return Promise.resolve(bytes.length === 2 ? pixel(8, 2) : image);
  };
  const winner = await bestJxlGroup(image, encode, decode, options);
  assert.equal(winner.length, 3);
  const attempt = () => Promise.resolve(Uint8Array.of(1));
  assert.equal(await bestJxlGroup(image, attempt, decode, options), undefined);
  const failure = () => Promise.reject(new Error("Native codec timeout"));
  await assert.rejects(bestJxlGroup(image, attempt, failure, options), /timeout/);
  await assert.rejects(bestJxlGroup(image, failure, decode, options), /timeout/);
  await assert.rejects(
    bestJxlGroup(image, attempt, decode, { ...options, signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
});
test("strict JPEG XL ranking verifies and caches the winner across group boundaries", async (t) => {
  // The pattern crosses the 1024-pixel boundary and has more than 2500 colors.
  const width = 1080, height = 64;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const tile = ((x >> 2) + (y >> 2) * 263) % 3000;
      const color = Math.imul(tile, 0x89abcd);
      const offset = (y * width + x) * 4;
      data[offset] = color;
      data[offset + 1] = color >>> 8;
      data[offset + 2] = color >>> 16;
      data[offset + 3] = 255;
    }
  }
  const input = await original("png", { width, height, ...uint(8), data }, {
    ...options,
    maxPixels: width * height,
    memoryBytes: 128 * 1024 * 1024,
  });
  const cache = await mkdtemp(join(tmpdir(), "rank-groups-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const native = await nativeCodec("jxl");
  const sizes = [];
  const codec = {
    ...native,
    supportedPrecisions: [uint(8)],
    async *encode(image, opts) {
      for await (const bytes of native.encode(image, opts)) {
        sizes.push(bytes.length);
        yield bytes;
      }
    },
  };
  const config = {
    cache,
    codecs: [codec],
    formats: ["jxl"],
    includeOriginal: false,
    effort: "exhaustive",
    strict: true,
  };
  const results = await rank(input, config);
  assert.deepEqual(results.warnings, []);
  assert.equal(sizes.length, 6); // Five ordinary settings and the best verified group trial.
  assert.equal(results[0].size, Math.min(...sizes));
  assert.ok((await verify(input, results[0].data)).identical);
  const [hit] = await rank(input, config);
  assert.ok(hit.cached);
  assert.deepEqual(hit.data, results[0].data);
  assert.equal(sizes.length, 6);
});
