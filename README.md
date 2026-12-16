# RasterRank

Rank lossless image encodings by byte count. RasterRank tries WebP, AVIF, JPEG XL and PNG or APNG for each input, decodes each candidate and rejects any result that changes even one RGBA sample. The smallest verified file wins. Original files stay untouched.

RasterRank is a TypeScript ESM library and CLI for Node.js and Deno. It runs at build time. The Astro and Vite integrations emit native HTML with no runtime script or remote image service.

## Getting started

The source tree is ready for local development. Once the npm packages have been published, install with `npm install rasterrank` or `deno add npm:rasterrank`. Keep optional dependencies enabled for the platform-specific binary. For an unpublished checkout, use the source build below.

```ts
import { optimize, rank, verify } from "rasterrank";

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
| `cache` | false | true uses .rasterrank, or supply a directory |
| `strict` | false | Throw on codec failure or pixel mismatch. Otherwise inspect warnings or supply onWarning |
| `verify` | true | Always enforced. False is rejected |
| `timeoutMs` | 60000 | Deadline per native invocation |
| `maxPixels` | 40000000 | Total pixels across frames, also bounded by the memory budget |
| `memoryLimitMB` | 512 | Planning budget in MiB, divided among batch jobs |
| `concurrency` | auto | Directory jobs, capped by available memory |
| `signal` | unset | AbortSignal for cancellation |

Maximum and exhaustive try multiple lossless settings. Exhaustive is a finite preset sweep. No preset promises a theoretical minimum. Time measurements and cache hits never determine rank. SHA-256 cache keys include source contents, format, implementation version, effort, metadata policy and cache revision. Hits are integrity-checked and decoded again. Use a trusted cache directory.

## JPEG photographs

Both `.jpg` and `.jpeg` are supported. RasterRank applies all eight EXIF orientations to the decoded pixels before comparison. It reassembles segmented RGB ICC profiles and requires candidates to preserve the exact profile bytes. Generated pixel encodings use the displayed orientation without requiring an EXIF tag. Retaining the original is always an option.

For supported JPEGs, RasterRank also asks libjxl to compress the original JPEG coefficients. A reversible JPEG XL candidate must reconstruct the input byte for byte **and** match every rendered pixel to enter the size ranking. JPEG and JPEG XL decoders can round differently. A reversible file can therefore succeed as an archive even when it is excluded from the ranking. Check `item.jpegReconstructible` on a ranked entry.

Use the standalone functions to archive and restore JPEGs independently of the size competition.

```ts
import { recompressJpeg, reconstructJpeg } from "rasterrank";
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
import { rank, verify } from "rasterrank";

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

- Verification compares unassociated 8-bit samples, including hidden RGB behind zero alpha. Untagged sources are treated as sRGB. RGB ICC profiles are limited to 4 MiB and validated with Little CMS. No color conversion is applied. JPEG and GIF are input and fallback formats only.
- The pixel budget covers the sum of all full canvases, including a separate poster. The native limit is 65,535 canvases. Increase `memoryLimitMB` as well as `maxPixels` for large animations.
- Unsupported cases include high bit depth, HDR, non-RGB profiles, multi-picture JPEGs, GIF plain-text rendering, AVIF with unspecified loop counts, and JPEG XL timecodes. An incompatible source raises `UnsupportedImageError` in the single-file API. Directory builds copy recognized unsupported inputs unchanged. HTML builds leave their markup intact. Corrupt files and resource-limit errors fail the operation. SVG files are never transcoded.
- The native helper isolates codec work in subprocesses with byte pipes, size checks and cancellation. The memory setting is an estimate, not an OS memory sandbox. Use an isolated build environment for untrusted uploads.
- For custom formats implement `ImageCodec` from `rasterrank/codecs` using an `x-` name, a stable version, an encoder, an availability check and a decoder. Pass trusted implementations in `codecs`. An async generator can emit multiple trials. The built-in helper is required for source decoding.

## Directory and CLI

```ts
import { optimizeDirectory, rankDirectory, formatReport } from "rasterrank";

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
npx rasterrank doctor
npx rasterrank rank images --output variants --formats webp,avif,jxl
npx rasterrank optimize images --output optimized --mode compatible --effort maximum
npx rasterrank analyze images --report json
npx rasterrank benchmark images --report markdown --summary
npx rasterrank rank demo.gif --mode compatible --output variants
npx rasterrank recompress-jpeg photo.jpg --output archives
npx rasterrank reconstruct-jpeg archives/photo.jxl --output restored
npx rasterrank cache clear --cache .rasterrank
```

In a checkout, use `node dist/cli.js` in place of `npx rasterrank`. The analysis and benchmark commands skip asset writes. Cache writes require explicit opt-in. The summary flag appends Markdown to GITHUB_STEP_SUMMARY when available.

## Static site integrations

```ts
import { defineConfig } from "astro/config";
import rasterRank from "rasterrank/astro";

export default defineConfig({
  output: "static",
  integrations: [rasterRank({ cache: true, effort: "maximum" })],
});
```

For Vite use `import rasterRank from "rasterrank/vite"` and include `rasterRank()` in `plugins`. For a custom build invoke `await optimizeHtml("dist", options)` from `rasterrank/html` after emitting assets. The `picture` helper accepts an ordered list of sources and an alt string.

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
