/** Deno smoke test using the same ES module output distributed on npm.
 * @packageDocumentation
 */
// @deno-types="../dist/index.d.ts"
import {
  createCache,
  nativeCodec,
  rank,
  recompressJpeg,
  reconstructJpeg,
  selectPrecisions,
  verify,
} from "../dist/index.js";
import { png } from "./fixtures.mjs";
/** Generated input with alpha. */
const input: Uint8Array = png(48, 21, true);
/** All four native outputs, sorted by byte length. */
const ranked = await rank(input, { strict: true, effort: "fast" });
if (ranked.length !== 4) throw new Error("Missing lossless encoder");
for (const item of ranked) {
  if (!(await verify(input, item.data)).identical) throw new Error("Deno verification failure");
}
/** Check playback metadata in the Deno runtime. */
const animation = await rank("tests/data/sequence.gif", {
  strict: true,
  effort: "fast",
  includeOriginal: false,
});
if (
  animation.length !== 4 ||
  animation.some((item) => item.frameCount !== 4 || item.animation?.plays !== 3)
) throw new Error("Animation verification failed");
/** Preserve high precision without allowing WebP to truncate lower bits. */
const highDepth = await rank("tests/data/ref-16.jpg", {
  strict: true,
  effort: "fast",
  includeOriginal: false,
});
if (highDepth.length !== 2 || highDepth.some((file) => file.bitDepth !== 16)) {
  throw new Error("Deno sample precision failure");
}
/** Preview a mathematically exact float-to-integer trial in Deno. */
const exact = selectPrecisions(
  {
    width: 1,
    height: 1,
    sampleType: "float",
    bitDepth: 32,
    data: new Uint8Array(Float32Array.of(0, 1, 0, 1).buffer),
  },
  await nativeCodec("webp"),
  { effort: "maximum", maxPixels: 1, memoryBytes: 64 * 1024 * 1024, timeoutMs: 60000 },
);
if (exact.length !== 1 || exact[0]?.bitDepth !== 8 || exact[0].sampleType !== "uint") {
  throw new Error("Deno precision planning failed");
}
/** Reconstruct the reference JPEG through Deno's native subprocess bridge. */
const original = await Deno.readFile("tests/data/reference.jpg");
/** Restored stream including the original JPEG markers. */
const restored = await reconstructJpeg(await recompressJpeg(original));
if (original.length !== restored.length || original.some((v, i) => v !== restored[i])) {
  throw new Error("JPEG recovery failed");
}
console.log("Deno verified " + ranked.map((r) => r.format).join(", "));
/** Temporary workspace for exercising the managed public API in Deno. */
const cacheRoot = await Deno.makeTempDir();
try {
  const cache = createCache({ directory: cacheRoot });
  await cache.session(async (token) => {
    await rank(input, { cache: token, formats: ["webp"], strict: true, effort: "fast" });
  });
  if ((await cache.verify()).entries !== 1) throw new Error("Missing Deno cache entry");
  await cache.session(async () => {});
  if ((await cache.stats()).entries !== 0) throw new Error("Deno cache cleanup failed");
} finally {
  await Deno.remove(cacheRoot, { recursive: true });
}
