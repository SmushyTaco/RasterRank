# RasterRank

Rank lossless image encodings by byte count. RasterRank tries WebP, AVIF, JPEG XL and PNG or APNG for each input, decodes each candidate and rejects any result that changes even one RGBA sample. The smallest verified file wins. Original files stay untouched.

RasterRank is a TypeScript ESM library and CLI for Node.js and Deno. It runs at build time. The Astro and Vite integrations emit native HTML with no runtime script or remote image service.

## Getting started

The source tree is ready for local development. Once the npm packages have been published, install with `npm install @rasterrank/core` or `deno add npm:@rasterrank/core`. Keep optional dependencies enabled. The core package selects the matching native helper, such as `@rasterrank/win32-x64`. The installed command is `rasterrank`. For an unpublished checkout, use the source build below.

```ts
import { optimize, rank, verify } from "@rasterrank/core";

const winner = await optimize("shelf.png", { cache: true });
console.log(winner.format, winner.size, winner.savingsPercentage);
const file = await winner.save("dist/images");
console.log(await verify("shelf.png", file));

const candidates = await rank("shelf.png", { effort: "high" });
for (const item of candidates) console.log(item.format, item.size);
for (const item of candidates.fallbacks()) await item.save("public/variants");
```

`rank` takes a filename or encoded `Uint8Array`. The frozen result contains one best encoding per format, sorted from fewest to most bytes. When an input and candidate share a format, only the smaller survives. Equal sizes favor the original, then the request order. Each entry exposes bytes via a defensive copy, a MIME type, dimensions, savings, provenance flags and a save method. Saving an identical file is idempotent. A different existing file causes an error.

`optimize` always considers the original, even with `includeOriginal: false`. `rank` allows that option when comparing selected outputs without the source. Some entries can exceed the source size. Use `fallbacks()` for ordered browser alternatives ending at the source format, or `fallbacks({ baseline: "webp" })` to require WebP. Entries at least as large as the selected baseline are excluded. A missing explicit baseline is an error.

## Controls

| Option | Default | Meaning |
| --- | --- | --- |
| `formats` | webp, avif, jxl, png | Requested encoders in tie order |
| `jpegRecompression` | true | Try reversible JPEG XL alongside pixel re-encoding for JPEGs |
| `effort` | balanced | fast, balanced, high, maximum or exhaustive |
| `metadata` | essential | Protect rendering metadata. Preserve keeps the whole input. Strip permits removal of ancillary metadata |
| `cache` | false | true uses .rasterrank, or pass a directory, options or a cache handle |
| `strict` | false | Throw on operational errors and ordinary verification failures. Invalid optional JPEG XL group trials are discarded even in strict mode. |
| `verify` | true | Always enforced. False is rejected |
| `timeoutMs` | 60000 | Deadline per native invocation |
| `maxPixels` | 40000000 | Total pixels across frames, also bounded by the memory budget |
| `memoryLimitMB` | 512 | Planning budget in MiB, divided among batch jobs |
| `concurrency` | auto | Directory jobs, capped by available memory |
| `signal` | unset | AbortSignal for cancellation |

### Precision search by effort

RasterRank analyzes the samples once, then checks the exact layouts each encoder accepts within the memory budget. Every preset tries the source precision first when compatible. A wider layout can compress better. Only the verified byte count decides which file wins.

| Effort | Precision trials per format | Native settings per layout |
| --- | --- | --- |
| `fast` | Source plus the lowest eligible depth in each sample family | One fast setting |
| `balanced` | Fast choices plus compatible 8, 10, 12 and 16-bit integers and both float widths | One balanced setting |
| `high` | Balanced choices plus every other remaining eligible depth, starting with the widest | One high-effort setting |
| `maximum` | Every compatible depth, including exact increases | Several settings per format |
| `exhaustive` | Every compatible depth | Every setting in the configured sweep for that encoder |

Use `maximum` to search all supported depths. Use `exhaustive` when additional encoder trials are worth the build time. Binary artwork can qualify for 26 JPEG XL layouts. No preset guarantees a theoretical minimum.

### Exhaustive JPEG XL search

RasterRank keeps the five ordinary JPEG XL settings and compares the following combinations at libjxl effort 7 for each compatible precision.

| Setting | Values |
| --- | --- |
| Group size | 128, 256, 512 and 1024 pixels per side |
| Palette limit | Encoder default, 2,500, and a dynamic limit above 2,500 |
| Predictor | Automatic and every explicit libjxl predictor ID from 0 through 15, including the two mixed modes |
| Patch detection | Off, on and automatic |

A palette represents repeated colors by their indices in a table. RasterRank counts distinct RGBA values across all rendered frames, including hidden colors under transparent pixels. Above 2,500 colors, it also tries the exact count capped at libjxl's limit of 70,913. This setting controls when the encoder can use a palette. RasterRank never reduces the number of colors to fit the table.

This gives 413 encodes per precision with two palette choices and 617 with three. The float32 path requires zero prediction and disabled palettes to preserve exact samples, leaving 12 group trials plus the five ordinary settings. Caching is recommended for repeated builds.

The adapter uses SHA-256 fingerprints to skip duplicate group outputs within each precision. It decodes each distinct group output and discards rejected or inexact streams. It returns the smallest verified group candidate alongside the ordinary candidates. Ranking checks the winners against the original image, including animation timing and color information.

Discarding an invalid group trial is expected, even with `strict: true`. A completed search can cache its verified winner. Timeouts, crashes, resource errors and ordinary verification failures still prevent caching that incomplete search and cause strict mode to throw. Cancellation stops the search in either mode.

SHA-256 cache keys include the source contents, format, implementation version, ordered precision trials, effort, metadata policy and cache revision. Hits are integrity-checked and decoded again. Use a trusted cache directory.

## Bit depth, HDR and exact reductions

RasterRank detects the sample representation before trying encoders. The same call works for stills and animations.

```ts
import { rank } from "@rasterrank/core";

const results = await rank("gradient-16.png");
for (const image of results) {
  console.log(image.format, image.sourcePrecision.bitDepth, image.bitDepth,
    image.sampleType, image.color, image.size);
}
```

| Family | Supported precision | Behavior |
| --- | --- | --- |
| WebP | Unsigned 8-bit | Eligible only if all samples and color information survive exactly |
| AVIF | Unsigned 8, 10 or 12-bit | Full-range 4:4:4 identity matrix for generated files |
| PNG and APNG | Unsigned 1–16 significant bits | Store in 8 or 16 bits and mark intermediate depths with `sBIT` |
| JPEG XL | Unsigned 1–24 bits, IEEE binary16 and binary32 | Also handles HDR and floating-point animation |
| JPEG input | TurboJPEG-supported integer precisions through 16 bits | Includes 12-bit and lossless 16-bit JPEG |
| GIF input | 8-bit palette components | Compare complete rendered RGBA frames |

`bitDepth` is the number of significant bits **per channel**. `sampleType` is `"uint"` or `"float"`. A 32-bit float channel and a four-channel 8-bit pixel are different representations. No built-in file codec accepts general 32-bit unsigned integer channels. An encoder that cannot represent a source is left out of the competition. The original stays eligible by default.

### Exact integer and floating-point conversions

Every channel in every displayed frame counts, including RGB behind zero alpha and any fallback poster. RasterRank uses the exact fraction `code / (2^bits - 1)` for an unsigned sample. It reduces the common denominator of all samples once. A target is eligible when that denominator divides the target's maximum code. The source and target bit depths do not need to divide one another.

- A 16-bit code of 32,896 maps exactly to 128 at 8 bits. A single 32,897 rules out WebP.
- A 16-bit code of 4,369 and a 12-bit code of 273 both represent exactly 1/15. A 12-bit code of 1,365 and a 10-bit code of 341 both represent 1/3.
- A PNG with `sBIT` is interpreted at lower precision only when expanding the significant codes reproduces every stored sample.

Binary32 can use binary16 when every value converts back exactly, including the sign of zero. For conversions between binary floats and normalized unsigned integers, only positive zero and one are shared exactly. A finite binary fraction has a power-of-two denominator, while the unsigned maximum is odd. For example, 0.5 falls between 127/255 and 128/255. Neither rounding it nor discarding a negative zero is allowed. Fractional, negative and above-white float values can still compete in compatible floating-point layouts.

### Inspect the search or extend a codec

`getAvailableCodecs()` reports each built-in encoder's `supportedPrecisions`. Use `selectPrecisions` with decoded pixels to preview the exact trials before encoding. Encoding and decoding still have to succeed, including playback and color checks.

```ts
import { nativeCodec, selectPrecisions } from "@rasterrank/core";

const codec = await nativeCodec("avif");
const image = {
  width: 1, height: 1, bitDepth: 16,
  data: Uint8Array.of(17, 17, 0, 0, 255, 255, 255, 255),
};
const trials = selectPrecisions(image, codec, {
  effort: "maximum", maxPixels: 1, memoryBytes: 64 * 1024 * 1024, timeoutMs: 60_000,
});
console.log(trials.map(p => p.bitDepth)); // [8, 12]
```

Custom codecs can declare `supportedPrecisions` using unsigned depths 1–32 and IEEE float depths 16 or 32. Omit the property to keep receiving the original sample layout. Ranking calls the encoder once per selected layout with `fixedPrecision: true`. It converts each trial directly from the source and checks decoded samples against that same source. A codec can yield several compression settings for each layout.

### Color and memory

Supported color descriptions include D65 sRGB/BT.709, Display P3 and BT.2020 primaries with sRGB, BT.709, linear, PQ or HLG transfer curves. RasterRank preserves RGB ICC profiles, content light levels and supported tone mapping data. It does not tone-map HDR to SDR to gain a smaller file. A distinct PNG mastering display record limits output to PNG/APNG. Non-default JPEG XL tone mapping limits output to JPEG XL.

Custom adapters receive interleaved straight RGBA bytes with 1, 2 or 4 little-endian bytes per sample. Unsigned values are right-aligned at the declared precision. Missing precision fields mean unsigned 8-bit for compatibility. The raw canvas budget is one sixteenth of the per-job memory allowance, capped at 1 GiB. A 16-bit RGBA frame uses twice as much raw memory as an 8-bit frame. Increase `memoryLimitMB` or reduce directory concurrency for large high-precision sequences.

## JPEG photographs

Both `.jpg` and `.jpeg` are supported. RasterRank applies all eight EXIF orientations to the decoded pixels before comparison. It reassembles segmented RGB ICC profiles and requires candidates to preserve the exact profile bytes. Generated pixel encodings use the displayed orientation without requiring an EXIF tag. Retaining the original is always an option.

For supported 8-bit JPEGs, RasterRank also asks libjxl to compress the original JPEG coefficients. A reversible JPEG XL candidate must reconstruct the input byte for byte **and** match every rendered pixel to enter the size ranking. JPEG and JPEG XL decoders can round differently. A reversible file can therefore succeed as an archive even when it is excluded from the ranking. Check `item.jpegReconstructible` on a ranked entry.

Use the standalone functions to archive and restore JPEGs independently of the size competition.

```ts
import { recompressJpeg, reconstructJpeg } from "@rasterrank/core";
import { writeFile } from "node:fs/promises";

const archive = await recompressJpeg("photo.jpg");
await writeFile("archive.jxl", archive, { flag: "wx" });
const original = await reconstructJpeg(archive);
await writeFile("restored.jpg", original, { flag: "wx" });
```

Reversible files retain the original metadata, potentially including location information. Use `jpegRecompression: false` or `metadata: "strip"` to disable this trial. Stripping applies to generated encodings. The original input can still win and retains all its metadata. The standalone archive operation rejects stripping. Some JPEG streams, including certain nonstandard or out-of-order application markers, cannot be represented by libjxl's reconstruction data. The regular pixel encoders still compete when possible.

## GIF and animation

| Input | Eligible generated outputs |
| --- | --- |
| Still GIF, JPEG, PNG, WebP, AVIF or JPEG XL | WebP, AVIF, JPEG XL, PNG |
| Animated GIF, APNG, WebP, AVIF or JPEG XL | Animated WebP, AVIF, JPEG XL, APNG |

JPEG and GIF can win in their original form. The PNG encoder produces APNG for animated sources. Use `"apng"` to request only animated PNG. Results use the `.apng` extension and `image/apng` MIME type. The source signature determines the format, including APNG stored under a `.png` name.

```ts
import { rank, verify } from "@rasterrank/core";

const results = await rank("demo.gif");
for (const file of results.fallbacks()) {
  console.log(file.format, file.size, file.frameCount, file.animation?.plays);
  console.log(file.animation?.delays);
  await file.save("dist/animation");
}
console.log(await verify("demo.gif", results[0]!.data));
```

Each frame is the full rendered canvas after blending and before disposal. Verification compares the complete RGBA samples, frame count, exact rational delays, total plays and any distinct fallback poster. A play count of zero means infinite repetition. A delay of `{ numerator: 1, denominator: 3 }` lasts one third of a second. A format that requires whole milliseconds cannot preserve that delay and is skipped with a warning. Strict mode turns these failures into errors. Browser playback policies can impose minimum delays independently of the stored timing.

An APNG with a distinct fallback poster can be re-encoded as APNG. Other built-in formats are excluded in that case. Custom codecs receive concatenated full canvases in `DecodedImage.data`, playback information in `animation`, and optional `icc` and `poster` buffers. Dropped frames, changed loops and flattened animations fail verification.

### Exactness and boundaries

- Verification compares unassociated samples at their original precision, including hidden RGB behind zero alpha. Untagged sources are treated as sRGB. RGB ICC profiles are limited to 4 MiB and validated with Little CMS. No color conversion is applied. JPEG and GIF are input and fallback formats only.
- The pixel budget covers the sum of all full canvases, including a separate poster. The native limit is 65,535 canvases. Increase `memoryLimitMB` as well as `maxPixels` for large animations.
- Unsupported cases include HDR gain maps, non-finite float samples, mixed integer/float channels, non-RGB profiles, multi-picture JPEGs, GIF plain-text rendering, AVIF with unspecified loop counts, and JPEG XL timecodes. An incompatible source raises `UnsupportedImageError` in the single-file API. Directory builds copy recognized unsupported inputs unchanged. HTML builds leave their markup intact. Corrupt files and resource-limit errors fail the operation. SVG files are never transcoded.
- The native helper isolates codec work in subprocesses with byte pipes, size checks and cancellation. The memory setting is an estimate, not an OS memory sandbox. Use an isolated build environment for untrusted uploads.
- For custom formats implement `ImageCodec` from `@rasterrank/core/codecs` using an `x-` name, a stable version, an encoder, an availability check and a decoder. Pass trusted implementations in `codecs`. An async generator can emit multiple trials. The built-in helper is required for source decoding.

## Cache management

Enable caching with `cache: true`, a working directory path, a cache options object or a handle from `createCache()`. The working cache lives under `<directory>/rasterrank-v1/`. Version 1.0.2 can reuse 1.0.1 entries when the codec versions, input and encoding plan match. Each hit still has to reproduce the original pixels, color information and playback.

### Precompute images for a static site

```ts
import rasterRank from "@rasterrank/core/astro";

const images = rasterRank({
  effort: "exhaustive",
  output: "compatible",
  cache: {
    directory: ".rasterrank",
    seedDirectory: "rasterrank-cache",
    updateSeed: true,
    project: "portfolio",
  },
});
```

Add `images` to the Astro integrations list. The same cache options work with Vite, HTML optimization and directory builds. Keep both directories outside the published output. Ignore the working directory in Git. After a local build, commit the flat seed directory's `*.bin` files and `rasterrank-usage.json`, including deletions. Mark the binary files as binary in Git. Keep the usage index with the seeds so a fresh checkout knows which entries can be retired.

The working cache is checked first. A matching seed is read only when needed and promoted to the working cache after verification. If neither copy passes, RasterRank runs the encoder. Set `updateSeed: true` to refresh the seed after a successful complete run. By default seeds are read-only. For read-only CI checkouts, omit `updateSeed` and restore the working cache separately if desired.

### Cleanup policies

| `cleanup` | Behavior after a complete run |
| --- | --- |
| `"unused"` (default) | Remove this project's previously used entries that the new run no longer needs. |
| `"expired"` | Retain the current set and expire retired entries older than `maxAgeMs` since writing. The default is 30 days. |
| `false` | Record usage and defer cleanup until an explicit prune. |

Directory builds, HTML builds and explicit sessions track **all** verified codec winners, even when a smaller fallback hides one from the output. A successful run with no eligible images retires the project's previous set. A failed, cancelled or warned search skips cleanup. Directory dry runs and standalone `rank()`, `optimize()` and `benchmark()` calls can warm a cache without pruning it. For partial builds use a separate project name or disable automatic cleanup.

Project identities default to the input or static output path relative to each cache. Explicit sessions use the working directory as their root. Give independent pipelines sharing the same root distinct, stable `project` names. Shared entries remain protected while another project references them. Untracked files from older releases or single calls have no ownership history. Unused cleanup leaves those entries alone until a session adopts them. To remove old untracked entries, preview a cache-wide age prune.

### Public API

```ts
import { rank } from "@rasterrank/core";
import { createCache } from "@rasterrank/core/cache";

const cache = createCache({ directory: ".rasterrank", project: "gallery" });
await cache.session(async (session) => {
  for (const image of ["banner.png", "logo.png"]) {
    await rank(image, { cache: session, effort: "high" });
  }
});
console.log(await cache.stats());
console.log(await cache.verify());
console.log(await cache.prune({ dryRun: true }));
```

Pass the session token to every ranking and await all work before returning. A session represents the entire desired set. To add just one entry, pass the cache handle directly instead. The working cache uses atomic replacements and short directory locks for writes and cleanup. Overlapping commits for the same project retain both sets until another complete run.

- `stats()` reports the working cache's entry count and bytes, including checksum headers. `verify()` also lists checksum failures. Only an actual ranking compares decoded pixels against the original.
- `prune({ policy: "unused", dryRun: true })` previews deferred cleanup. `prune({ policy: "expired", maxAgeMs })` applies a write-age threshold. A manual age prune without a project applies to the entire working cache, including active entries.
- `import(directory)` copies intact seed entries. `export(directory)` copies intact active entries, or all intact entries before any usage history exists. Both default to the configured seed directory and leave unrelated destination files alone.
- `clear()` removes all managed entries and usage records in the working cache across projects. It leaves the separate seed directory intact.

```sh
npx @rasterrank/core cache stats
npx @rasterrank/core cache verify
npx @rasterrank/core cache prune --dry-run
npx @rasterrank/core cache prune
npx @rasterrank/core cache prune --cleanup expired --max-age-ms 2592000000 --dry-run
npx @rasterrank/core cache import --seed rasterrank-cache
npx @rasterrank/core cache export --seed rasterrank-cache
npx @rasterrank/core cache clear
```

Cache commands accept `--cache <directory>` and print JSON. Verification exits with a nonzero status on corruption. Directory commands accept `--cleanup unused|expired|false`, `--max-age-ms`, `--project`, `--seed` and `--update-seed`. Use `--cache` or `--seed` to enable caching.

## Directory and CLI

```ts
import { optimizeDirectory, rankDirectory, formatReport } from "@rasterrank/core";

const options = {
  input: "images",
  output: "optimized",
  cache: true,
  exclude: ["**/social/**", "**/favicon*"],
};
const summary = await optimizeDirectory(options);
console.log(formatReport(summary, "markdown"));
const analysis = await rankDirectory({ ...options, dryRun: true });
console.log(formatReport(analysis, "json"));
```

Use separate input and output directories. Conversions retain the source suffix in batch names to distinguish `logo.jpg.webp` from `logo.png.webp`. Use a clean output directory when inputs or presets change. Include `outputMode: "compatible"` for browser fallbacks. `rankDirectory` defaults to all candidates. Reports distinguish the sum of per-image winners from total emitted bytes.

```sh
npx @rasterrank/core doctor
npx @rasterrank/core rank images --output variants --formats webp,avif,jxl
npx @rasterrank/core optimize images --output optimized --mode compatible --effort maximum
npx @rasterrank/core analyze images --report json
npx @rasterrank/core benchmark images --report markdown --summary
npx @rasterrank/core rank demo.gif --mode compatible --output variants
npx @rasterrank/core recompress-jpeg photo.jpg --output archives
npx @rasterrank/core reconstruct-jpeg archives/photo.jxl --output restored
npx @rasterrank/core cache clear --cache .rasterrank
```

In a checkout, use `node dist/cli.js` in place of `npx @rasterrank/core`. The analysis and benchmark commands skip asset writes. Cache writes require explicit opt-in. The summary flag appends Markdown to GITHUB_STEP_SUMMARY when available.

## Static site integrations

```ts
import { defineConfig } from "astro/config";
import rasterRank from "@rasterrank/core/astro";

export default defineConfig({
  output: "static",
  integrations: [rasterRank({ cache: true, effort: "maximum" })],
});
```

For Vite use `import rasterRank from "@rasterrank/core/vite"` and include `rasterRank()` in `plugins`. For a custom build invoke `await optimizeHtml("dist", options)` from `@rasterrank/core/html` after emitting assets. The `picture` helper accepts an ordered list of sources and an alt string.

The plugins scan emitted HTML, reuse candidates by path and write content-hashed siblings. They keep original files for other links. The default `output: "compatible"` adds ordered picture sources and preserves img attributes. The `smallest` mode emits only the winner for clients known to support it. The `all` mode includes all verified alternatives. Style picture wrappers as needed for direct-child CSS selectors.

Only ordinary local img tags are eligible. Existing pictures, srcset, sizes, templates, noscript, external URLs, query strings, documents with a base tag, CSS and app-generated URLs are left alone. Social directories, favicons and Apple touch icons are excluded. Use `data-rasterrank-skip` or custom exclusion globs for additional control. Deploy using a root-relative base path. Public preview cards can stay PNG.

## Source build

Use Node 26.15.0, npm 12.2.3 and Deno 2.9.9 for development. Install CMake, a C++17 compiler and pkg-config with giflib, zlib, Little CMS 2, libwebp including mux and demux, libavif with AOM encoding, libjxl, libpng and libturbojpeg development files. On Windows the MSYS2 UCRT64 toolchain supports this setup. If building in PowerShell with that toolchain, first configure with `cmake -S native -B build -G Ninja -DCMAKE_BUILD_TYPE=Release`.

```sh
npm ci
npm --prefix docs ci
npm run build:native
npm run build
npm run check
npm run lint
npm test
npm run check:examples
npm run test:deno
npm run docs
npm run benchmark
```

Deno tasks wrap the same commands. Use a local node_modules installation. Deno needs subprocess, environment and file access to run the helper. Set RASTERRANK_BINARY to an absolute path for a trusted custom build. A source build takes precedence over optional dependencies.

The main compiler is TypeScript 7 with @tsconfig/strictest, isolated declarations and library checking. TypeDoc runs in a separate workspace using its latest supported TypeScript 6 compiler. Its build fails on undocumented declarations and malformed TSDoc. Generated HTML lives in site/.

## Releases

Use [the repository](https://github.com/SmushyTaco/RasterRank) for development. See [release setup](https://github.com/SmushyTaco/RasterRank/blob/main/docs/RELEASING.md) for the GitHub Pages source, six platform packages, trusted publishing, dry runs and the first release.

Apache-2.0. Platform packages include notices for their native dependencies.
