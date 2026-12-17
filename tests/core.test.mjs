/** End-to-end checks against the real native encoders. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { Buffer } from "node:buffer";
import {
  benchmark,
  createCache,
  formatReport,
  formats,
  getAvailableCodecs,
  optimize,
  optimizeDirectory,
  rank,
  rankDirectory,
  UnsupportedImageError,
  verify,
} from "@rasterrank/core";
import { optimizeHtml, picture } from "@rasterrank/core/html";
import { png } from "./fixtures.mjs";

/** Isolate transient files from the working tree. */
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "rasterrank-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
test("native codecs report versions", async () => {
  const info = await getAvailableCodecs();
  assert.equal(info.length, 4);
  for (const item of info) assert.ok(item.version, item.error);
});
for (
  const [w, h, alpha, seed] of [[1, 1, true, 7], [74, 43, false, 36], [67, 131, true, 27], [
    301,
    56,
    true,
    99,
  ]]
) {
  test("pixel-exact " + w + "x" + h + " alpha=" + alpha, async () => {
    const src = png(w, h, alpha, seed);
    const r = await rank(src, { strict: true });
    assert.deepEqual(new Set(r.map((x) => x.format)), new Set(formats));
    assert.ok(Object.isFrozen(r));
    for (const [i, x] of r.entries()) {
      assert.ok(Object.isFrozen(x));
      assert.ok(x.size >= (r[i - 1]?.size ?? 0));
      assert.equal(x.originalSize, src.length);
      assert.equal((await verify(src, x.data)).changedPixels, 0);
      const before = x.data;
      x.data[0] = 0;
      assert.deepEqual(before, x.data);
    }
    assert.ok(r[0].size <= src.length);
    assert.equal(r.fallbacks().at(-1).format, "png");
    assert.equal(r.fallbacks({ baseline: "webp" }).at(-1).format, "webp");
    assert.throws(() => r.fallbacks({ baseline: "jpeg" }));
  });
}
test("maximum and exhaustive verify every format on transparent data", async () => {
  for (const effort of ["maximum", "exhaustive"]) {
    const ranked = await rank(png(12, 9, true), { effort, strict: true, includeOriginal: false });
    assert.deepEqual(new Set(ranked.map((x) => x.format)), new Set(formats));
  }
});
test("JPEG inputs keep the source as a fallback and compare decoded samples", async () => {
  // A 9 by 13 solid blue JPEG without a color profile.
  const source = Buffer.from(
    "/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAANAAkDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJAA0Kf/2Q==",
    "base64",
  );
  const ranked = await rank(source, { strict: true });
  assert.deepEqual(new Set(ranked.map((x) => x.format)), new Set([...formats, "jpeg"]));
  assert.equal(ranked.fallbacks().at(-1).format, "jpeg");
  assert.equal((await verify(source, ranked[0].data)).changedPixels, 0);
});
test("compare mismatches, hidden RGB and dimensions", async () => {
  const a = png(9, 7, true, 2);
  assert.equal((await verify(a, png(9, 7, true, 4))).changedPixels, 63);
  assert.equal((await verify(a, png(10, 7))).dimensionsMatch, false);
  assert.equal((await verify(a, png(9, 7, false, 2))).alphaMatches, false);
});
test("retain original on growth and ties, including explicit optimization", async () => {
  const tiny = png(1, 1, false);
  const winner = await optimize(tiny, { formats: ["avif"], includeOriginal: false });
  assert.equal(winner.isOriginal, true);
  assert.equal((await rank(tiny, { formats: ["png"] })).length, 1);
  assert.equal((await rank(tiny, { formats: ["jxl"], includeOriginal: false }))[0].format, "jxl");
  assert.equal((await rank(tiny, { metadata: "preserve" }))[0].isOriginal, true);
});
test("reject silently lossy plugins, support alternatives and deterministic ties", async () => {
  const a = png(20, 30);
  const codec = {
    name: "x-one",
    version: "1",
    extension: "one",
    mimeType: "image/one",
    isAvailable: () => Promise.resolve(true),
    async *encode(image) {
      this.values = image;
      yield new Uint8Array(12);
      yield new Uint8Array(6);
    },
    decode() {
      return Promise.resolve(this.values);
    },
  };
  const bad = {
    ...codec,
    name: "x-bad",
    decode() {
      this.values.data.fill(0);
      return Promise.resolve(this.values);
    },
  };
  const result = await rank(a, {
    formats: ["x-bad", "x-one", "x-two"],
    codecs: [bad, codec, { ...codec, name: "x-two" }],
  });
  assert.equal(result[0].format, "x-one");
  assert.equal(result[0].size, 6);
  assert.equal(result.length, 3);
  assert.ok(result.warnings.length);
  await assert.rejects(
    rank(a, { formats: ["x-bad"], codecs: [bad], strict: true }),
    /verification/,
  );
});
test("a rejected stream does not skip later candidates or cache a partial search", async (t) => {
  const cache = await temp(t);
  const input = png(16, 16);
  const codec = {
    name: "x-stream",
    version: "1",
    extension: "stream",
    mimeType: "image/stream",
    isAvailable: () => Promise.resolve(true),
    async *encode(image) {
      this.image = image;
      yield new Uint8Array(10);
      yield new Uint8Array(1);
      yield new Uint8Array(4);
    },
    decode(bytes) {
      if (bytes.length === 1) throw new Error("Undecodable trial");
      return Promise.resolve(this.image);
    },
  };
  const options = { cache, codecs: [codec], formats: [codec.name], includeOriginal: false };
  const result = await rank(input, options);
  assert.equal(result[0].size, 4);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /Undecodable trial/);
  assert.equal((await rank(input, options))[0].cached, false);
  await assert.rejects(rank(input, { ...options, strict: true }), /Undecodable trial/);
});
test("cache survives renames and recovers from corruption", async (t) => {
  const cache = await temp(t), a = png();
  const options = { cache, formats: ["webp"], strict: true };
  const initial = await rank(a, options);
  assert.equal(initial[0].cached, false);
  const file = join(cache, "renamed.png");
  await writeFile(file, a);
  assert.equal((await rank(file, options))[0].cached, true);
  const folder = join(cache, "rasterrank-v1");
  await writeFile(join(folder, (await readdir(folder))[0]), "bad");
  assert.equal((await rank(file, options))[0].cached, false);
  assert.equal((await rank(file, { ...options, effort: "high" }))[0].cached, false);
  await createCache({ directory: cache }).clear();
  assert.deepEqual(await readFile(file), a);
});
test("limits, malformed inputs and incomplete animation headers and cancellation", async () => {
  await assert.rejects(rank(png(), { maxPixels: 10 }), /limit/);
  await assert.rejects(rank(png(), { verify: false }), /verification/);
  await assert.rejects(rank(new Uint8Array([1, 2])), UnsupportedImageError);
  await assert.rejects(rank(png().subarray(0, 50)));
  await assert.rejects(rank(png(3, 3, true, 2, true)), UnsupportedImageError);
  await assert.rejects(rank(png(), { signal: AbortSignal.abort() }));
});
test("batch reports, CLI dry run, exclusions, cache and isolated output", async (t) => {
  const dir = await temp(t), input = join(dir, "input"), output = join(dir, "out");
  await mkdir(join(input, "sub"), { recursive: true });
  await writeFile(join(input, "a.png"), png());
  await writeFile(join(input, "b.bmp"), Buffer.from("BM"));
  await writeFile(join(input, "sub", "c.png"), png());
  const opts = { input, output, formats: ["webp"], exclude: ["**/c.png"] };
  const analysis = JSON.parse(
    execFileSync(process.execPath, [
      "dist/cli.js",
      "analyze",
      input,
      "--output",
      output,
      "--formats",
      "webp",
      "--report",
      "json",
    ]),
  );
  assert.equal(analysis.files.length, 3);
  assert.deepEqual(await readdir(dir), ["input"]);
  const report = await optimizeDirectory(opts);
  assert.equal(report.files.length, 2);
  assert.equal(report.files[0].winner, "webp");
  assert.match(formatReport(report, "markdown"), /webp/);
  const all = await rankDirectory(opts);
  assert.ok(all.outputBytes > report.outputBytes);
  assert.deepEqual(await readFile(join(input, "a.png")), png());
  await assert.rejects(optimizeDirectory({ ...opts, output: join(input, "out") }));
  await assert.rejects(optimizeDirectory({ ...opts, concurrency: 0 }));
});
test("HTML skips social images, external URLs, responsive markup and attribute opt-outs", async (t) => {
  const dir = await temp(t);
  const page = join(dir, "index.html");
  await mkdir(join(dir, "social"));
  await writeFile(join(dir, "social", "cover.png"), png());
  await writeFile(join(dir, "a.png"), png());
  const unchanged =
    '<img src="/docs/social/cover.png"><img src="https://example.com/a.png"><picture><img src="a.png"></picture><img src="a.png" srcset="a.png"><img data-rasterrank-skip src="a.png">';
  await writeFile(
    page,
    '<!doctype html><img loading="lazy" alt="Hi" width="192" src="a.png">' + unchanged,
  );
  const r = await optimizeHtml(dir, { base: "/docs/", formats: ["webp"] });
  assert.equal(r.images, 1);
  const html = await readFile(page, "utf8");
  assert.ok(html.includes(unchanged));
  assert.match(html, /image\/webp/);
  assert.match(html, /srcset="\/docs\/rr-/);
  assert.match(html, /loading="lazy" alt="Hi" width="192"/);
  assert.equal((await optimizeHtml(dir, { base: "/docs/" })).images, 0);
  assert.match(picture([{ mimeType: "image/png", src: "a.png" }], '<"'), /&lt;&quot;/);
});
test("benchmark output, save and overwrite protection", async (t) => {
  const dir = await temp(t);
  const result = await benchmark(png(), { formats: ["webp"] });
  assert.ok(result.durationMs > 0);
  const file = await result.results[0].save(dir);
  assert.equal(file, await result.results[0].save(dir));
  await writeFile(file, "untouched");
  await assert.rejects(result.results[0].save(dir));
  assert.equal(await readFile(file, "utf8"), "untouched");
});
