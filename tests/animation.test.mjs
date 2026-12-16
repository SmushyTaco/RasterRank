/** Exercise independent synthetic GIFs and APNG patches, including exact playback. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { deflateSync } from "node:zlib";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rank, rankDirectory, UnsupportedImageError, verify } from "@rasterrank/core";
import { decodeNative } from "@rasterrank/core/codecs";
import { optimizeHtml } from "@rasterrank/core/html";
import { chunk } from "./fixtures.mjs";

const limits = {
  maxPixels: 100000,
  timeoutMs: 60000,
  memoryBytes: 64 * 1024 * 1024,
  effort: "fast",
};
const animated = await readFile("tests/data/sequence.gif");
const still = await readFile("tests/data/still.gif");
const red = [245, 10, 5, 255], blue = [0, 0, 255, 255], transparent = [0, 0, 0, 0];
/** Write an APNG independently, alternating previous and background disposal. */
function patches({ poster = false, plays = 2, denominator = 10, green = 255, delay = 1 } = {}) {
  const be = (...values) => {
    const b = Buffer.alloc(4 * values.length);
    values.forEach((v, i) => b.writeUInt32BE(v, 4 * i));
    return b;
  };
  const parts = [
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([be(2, 1), Buffer.from([8, 6, 0, 0, 0])])),
    chunk("acTL", be(4, plays)),
  ];
  if (poster) parts.push(chunk("IDAT", deflateSync(Buffer.from([0, ...blue, ...red]))));
  let index = 0;
  const frame = (pixels, x, dispose, blend) => {
    parts.push(
      chunk(
        "fcTL",
        Buffer.concat([
          be(index++, pixels.length / 4, 1, x, 0, delay * 65536 + denominator),
          Buffer.from([dispose, blend]),
        ]),
      ),
    );
    const data = deflateSync(Buffer.from([0, ...pixels]));
    parts.push(
      index === 1 && !poster
        ? chunk("IDAT", data)
        : chunk("fdAT", Buffer.concat([be(index++), data])),
    );
  };
  frame([...red, ...blue], 0, 0, 0);
  frame([0, green, 0, 128], 0, 2, 1);
  frame([9, 8, 7, 0], 1, 1, 0);
  frame([0, green, 0, 255], 0, 0, 0);
  return Buffer.concat([...parts, chunk("IEND", Buffer.alloc(0))]);
}
/** Render single-pixel GIF patches with disposal and transparency. */
function gifPatches() {
  const records = [
    71,
    73,
    70,
    56,
    57,
    97,
    2,
    0,
    1,
    0,
    129,
    0,
    0,
    0,
    0,
    0,
    ...red.slice(0, 3),
    0,
    255,
    0,
    ...blue.slice(0, 3),
  ];
  for (const [x, color, dispose] of [[0, 1, 1], [1, 2, 3], [0, 3, 2], [1, 1, 1]]) {
    const codes = 4 + (color << 3) + (5 << 6);
    records.push(
      33,
      249,
      4,
      dispose * 4 + 1,
      5,
      0,
      0,
      0,
      44,
      x,
      0,
      0,
      0,
      1,
      0,
      1,
      0,
      0,
      2,
      2,
      codes & 255,
      codes >> 8,
      0,
    );
  }
  return Buffer.from([...records, 59]);
}
test("static GIF is ranked with all still formats and stays a browser fallback", async () => {
  const r = await rank(still, { strict: true });
  assert.deepEqual(new Set(r.map((x) => x.format)), new Set(["gif", "webp", "avif", "jxl", "png"]));
  assert.ok(r.every((x) => x.frameCount === 1 && !x.animation));
  assert.equal(r.fallbacks().at(-1).format, "gif");
  await assert.rejects(rank(Buffer.from("GIF89a")));
});
test("GIF coalescing restores previous canvas and clears background between partial frames", async () => {
  const seq = await decodeNative("gif", gifPatches(), limits);
  assert.equal(seq.animation.plays, 1);
  assert.deepEqual([...seq.data], [
    ...red,
    ...transparent,
    ...red,
    0,
    255,
    0,
    255,
    ...blue,
    ...transparent,
    ...transparent,
    ...red,
  ]);
});
test("all animated inputs rank against all four animated encoders", async () => {
  const r = await rank(animated, { strict: true, effort: "fast" });
  assert.equal(r.length, 5);
  assert.equal(r.fallbacks().at(-1).format, "gif");
  assert.equal(r.fallbacks({ baseline: "png" }).at(-1).mimeType, "image/apng");
  const expected = ["apng", "avif", "jxl", "webp"];
  for (const item of r) {
    assert.equal(item.frameCount, 4);
    assert.equal(item.animation.plays, 3);
    assert.ok(Object.isFrozen(item.animation.delays));
    assert.deepEqual(item.animation.delays.map((d) => 1000 * d.numerator / d.denominator), [
      100,
      120,
      130,
      160,
    ]);
    assert.ok((await verify(animated, item.data)).identical);
    if (!item.isOriginal) {
      const round = await rank(item.data, { strict: true, effort: "fast", includeOriginal: false });
      assert.deepEqual(round.map((x) => x.format).sort(), expected);
    }
  }
  await assert.rejects(rank(animated, { maxPixels: 48 * 32 * 4 - 1 }), /limit/);
});
test("APNG source-over, hidden RGB, disposal and infinite loops survive round trips", async () => {
  const input = patches({ plays: 0 });
  const decoded = await decodeNative("apng", input, limits);
  assert.deepEqual([...decoded.data], [
    ...red,
    ...blue,
    122,
    133,
    2,
    255,
    ...blue,
    ...red,
    9,
    8,
    7,
    0,
    0,
    255,
    0,
    255,
    ...transparent,
  ]);
  const results = await rank(input, { includeOriginal: false, strict: true, effort: "fast" });
  assert.equal(results.length, 4);
  for (const x of results) {
    assert.equal(x.animation.plays, 0);
    assert.ok((await verify(x.data, input)).identical);
  }
});
test("verification rejects a playback-only change or a single later changed frame", async () => {
  const a = patches();
  const loop = await verify(a, patches({ plays: 0 })),
    timing = await verify(a, patches({ delay: 2 }));
  assert.equal(loop.identical, false);
  assert.equal(loop.loopCountMatches, false);
  assert.equal(loop.changedPixels, 0);
  assert.equal(timing.identical, false);
  assert.equal(timing.timingMatches, false);
  assert.equal(timing.changedPixels, 0);
  assert.equal((await verify(a, patches({ green: 120 }))).changedPixels, 2);
  assert.equal((await verify(a, still)).frameCountMatches, false);
  assert.equal((await verify(a, patches({ delay: 2, denominator: 20 }))).identical, true);
  const broken = Buffer.from(a);
  broken[53] ^= 1;
  await assert.rejects(rank(broken), /PNG/);
});
test("distinct APNG fallback posters are preserved independently from frame one", async () => {
  const input = patches({ poster: true });
  const diff = await verify(input, patches());
  assert.equal(diff.identical, false);
  assert.equal(diff.posterMatches, false);
  assert.equal(diff.changedPixels, 0);
  const results = await rank(input, { includeOriginal: false, effort: "fast" });
  assert.deepEqual(results.map((x) => x.format), ["apng"]);
  assert.ok((await verify(input, results[0].data)).identical);
  assert.deepEqual([...(await decodeNative("apng", results[0].data, limits)).poster], [
    ...blue,
    ...red,
  ]);
});
test("inexact clocks are skipped instead of rounding or freezing frames", async () => {
  const a = patches({ denominator: 3 });
  const r = await rank(a, { includeOriginal: false, effort: "fast" });
  assert.deepEqual(r.map((x) => x.format).sort(), ["apng", "avif", "jxl"]);
  assert.ok(r.warnings.some((s) => s.includes("webp")));
  await assert.rejects(rank(a, { formats: ["webp"], strict: true }), /delay/);
  const zero = await rank(patches({ delay: 0 }));
  assert.ok(zero.every((x) => x.animation.delays.every((d) => d.numerator === 0)));
});
test("animated files participate in cache, batch and HTML builds without flattening", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "rank-animation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, "cache"), config = { cache, formats: ["webp"], strict: true };
  await writeFile(join(root, "a.gif"), animated);
  await writeFile(join(root, "b.apng"), patches());
  await writeFile(
    join(root, "index.html"),
    '<img src="a.gif" alt="Motion"><img src="b.apng" alt="Example">',
  );
  const report = await rankDirectory({ ...config, input: root, output: root, dryRun: true });
  assert.equal(report.files.length, 2);
  assert.ok(report.files.every((f) => f.candidates.every((c) => c.frameCount === 4)));
  const hit = await rank(animated, config);
  assert.ok(hit.find((x) => x.format === "webp").cached);
  const html = await optimizeHtml(root, config);
  assert.ok(html.images > 0);
  const page = await readFile(join(root, "index.html"), "utf8");
  assert.match(page, /image\/webp/);
  assert.match(page, /a.gif/);
  await assert.rejects(rank(Buffer.from("not an image")), UnsupportedImageError);
});
