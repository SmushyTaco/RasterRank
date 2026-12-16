# RasterRank

Rank lossless image encodings by byte count. RasterRank tries WebP, AVIF, JPEG XL and PNG for each input, decodes each candidate and rejects any result that changes even one RGBA sample. The smallest verified file wins. Original files stay untouched.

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
| `effort` | balanced | fast, balanced, high, maximum or exhaustive |
| `metadata` | essential | Protect rendering metadata. Preserve keeps the whole input. Strip permits removal of ancillary metadata |
| `cache` | false | true uses .rasterrank, or supply a directory |
| `strict` | false | Throw on codec failure or pixel mismatch. Otherwise inspect warnings or supply onWarning |
| `verify` | true | Always enforced. False is rejected |
| `timeoutMs` | 60000 | Deadline per native invocation |
| `maxPixels` | 40000000 | Soft maximum area, also bounded by the memory budget |
| `memoryLimitMB` | 512 | Planning budget in MiB, divided among batch jobs |
| `concurrency` | auto | Directory jobs, capped by available memory |
| `signal` | unset | AbortSignal for cancellation |

Maximum and exhaustive try multiple lossless settings. Exhaustive is a finite preset sweep. No preset promises a theoretical minimum. Time measurements and cache hits never determine rank. SHA-256 cache keys include source contents, format, implementation version, effort, metadata policy and cache revision. Hits are integrity-checked and decoded again. Use a trusted cache directory.

### Exactness and boundaries

- Verification compares unassociated 8-bit sRGB samples, including RGB behind zero alpha, dimensions and transparency. This is a guarantee about decoded samples in the supported domain. Container bytes and text metadata can change.
- The built-in source decoder accepts supported single-frame PNG, JPEG, WebP, AVIF and JXL files. Existing JPEGs are measured against their decoded pixels. JPEG is an input and fallback only.
- Complex color profiles, EXIF orientation, animation, HDR and high bit depth fall outside the supported subset. Unsupported files raise `UnsupportedImageError` in the single-image API. Directory builds copy recognized unsupported inputs unchanged. HTML builds leave their markup intact. Corrupt files and resource-limit errors fail the operation. SVG files are never transcoded.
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

Use Node 26.15.0, npm 12.2.3 and Deno 2.9.9 for development. Install CMake, a C++17 compiler and pkg-config with libwebp, libavif with AOM encoding, libjxl, libpng and libturbojpeg development files. On Windows the MSYS2 UCRT64 toolchain supports this setup. If building in PowerShell with that toolchain, first configure with `cmake -S native -B build -G Ninja -DCMAKE_BUILD_TYPE=Release`.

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
