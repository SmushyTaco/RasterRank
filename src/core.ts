/** Compare lossless encodings, verify every candidate and select output files.
 * @packageDocumentation
 */
import {
  analyzePrecision,
  compare,
  precision,
  type PrecisionAnalysis,
  precisionPlan,
  representations,
  srgb,
} from "./precision.js";
import type { SamplePrecision } from "./types.js";
import { Buffer } from "node:buffer";
import { basename, extname, resolve } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { recompressJpeg, reconstructJpeg } from "./jpeg.js";
import { nativeCodec } from "./codecs.js";
import { cached, cacheFile, digest } from "./cache.js";
import { incomplete, lookups, storeCandidate, used, validateCache } from "./management.js";
import { detect, limits, readInput, sourcePixels } from "./pixels.js";
import {
  type CodecOptions,
  type DecodedImage,
  type FallbackOptions,
  formats,
  type ImageCodec,
  type ImageFormat,
  type ImageInput,
  type Options,
  type RankedImage,
  type Ranking,
} from "./types.js";

/** Save identical output idempotently and never overwrite an existing different file.
 * @param path - File path to inspect.
 * @param bytes - Data to store or fingerprint.
 * @returns Absolute output filename.
 */
export async function saveBytes(path: string, bytes: Uint8Array): Promise<string> {
  const file = resolve(path);
  await mkdir(resolve(file, ".."), { recursive: true });
  try {
    await writeFile(file, bytes, { flag: "wx" });
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "EEXIST" || !(await readFile(file)).equals(bytes)
    ) throw error;
  }
  return file;
}
/** Construct an immutable result with private storage for the verified data.
 * @param name - Output basename.
 * @param bytes - Data to store or fingerprint.
 * @param originalSize - Input length in bytes.
 * @param pixels - Unmodified source pixels.
 * @param format - File format identifier.
 * @param hit - Whether the cache supplied the result.
 * @param codec - Encoder and decoder implementation.
 * @param outputPrecision - Verified bit depth and sample type of the chosen file.
 * @param jpegReconstructible - Whether the input JPEG was recovered exactly.
 * @returns A verified result with a save method.
 */
function entry(
  name: string,
  bytes: Uint8Array,
  originalSize: number,
  pixels: DecodedImage,
  format: ImageFormat,
  hit = false,
  codec?: ImageCodec,
  jpegReconstructible = false,
  outputPrecision = precision(pixels),
): RankedImage {
  const extension = codec?.extension ?? format;
  const size = bytes.length;
  const bytesSaved = originalSize - size;
  return Object.freeze({
    format,
    ...outputPrecision,
    sourcePrecision: precision(pixels),
    color: pixels.color ?? srgb,
    extension,
    mimeType: codec?.mimeType ?? "image/" + format,
    size,
    originalSize,
    bytesSaved,
    savingsPercentage: 100 * bytesSaved / originalSize,
    width: pixels.width,
    height: pixels.height,
    frameCount: pixels.animation?.delays.length ?? 1,
    ...(pixels.animation ? { animation: pixels.animation } : {}),
    jpegReconstructible,
    isOriginal: !codec,
    cached: hit,
    /** Return independent copies so edits cannot corrupt future saves. */
    get data() {
      return new Uint8Array(bytes);
    },
    save: (directory: string) => saveBytes(resolve(directory, name + "." + extension), bytes),
  });
}
/** Count a format once. The input wins equal sizes, then requested order breaks ties.
 * @param entries - Valid per-format candidates.
 * @param original - Unchanged source used as fallback.
 * @param warnings - Diagnostics accumulated during encoding.
 * @returns Immutable list with byte-based ordering.
 */
function ranking(entries: RankedImage[], original: RankedImage, warnings: string[]): Ranking {
  const result = entries.sort((a, b) =>
    a.size - b.size || Number(b.isOriginal) - Number(a.isOriginal)
  );
  return Object.freeze(
    Object.assign(result, {
      warnings: Object.freeze(warnings),
      /** Resolve and trim the ordered list at the requested baseline.
       * @param options - Optional last compatible format.
       * @returns Cheapest entries first, ending with the requested baseline.
       */
      fallbacks(options: FallbackOptions = {}) {
        const last = options.baseline === "png" && original.animation
          ? "apng"
          : options.baseline ?? original.format;
        const base = result.find((x) => x.format === last) ??
          (last === original.format ? original : undefined);
        if (!base) throw new Error("Missing fallback format " + last);
        return Object.freeze([
          ...result.filter((x) => x.size < base.size && x.format !== base.format),
          base,
        ]);
      },
    }),
  );
}
/** Internal candidate data for one format. */
interface Candidate {
  /** Precision read back from the selected output. */
  spec: SamplePrecision;
  /** Winning bytes for this format. */
  bytes: Uint8Array;
  /** Whether those bytes were recovered from the cache. */
  hit: boolean;
  /** Whether reversible JPEG recompression won the JPEG XL comparison. */
  reversible: boolean;
}
/** Try one format, checking every trial against the unmodified input and retaining its smallest valid output.
 * @param codec - Encoder and decoder implementation.
 * @param pixels - Unmodified source pixels.
 * @param o - Limits and behavior for this request.
 * @param settings - Resolved resource limits.
 * @param hash - SHA-256 of the source.
 * @param warn - Receives recoverable failures.
 * @param analysis - Image-wide constraints shared by all encoders.
 * @param jpeg - Optional input JPEG for a reversible JPEG XL trial.
 * @returns Best valid encoding or undefined if none passed.
 */
async function compete(
  codec: ImageCodec,
  pixels: DecodedImage,
  o: Options,
  settings: CodecOptions,
  hash: string,
  warn: (s: string) => void,
  analysis: PrecisionAnalysis,
  jpeg?: Buffer,
): Promise<Candidate | undefined> {
  if (!/^[a-z0-9]+$/i.test(codec.extension) || !/^image\/[a-z0-9.+-]+$/i.test(codec.mimeType)) {
    throw new Error("Unsafe codec metadata");
  }
  if (!await codec.isAvailable()) throw new Error("Codec unavailable");
  const plan = precisionPlan(pixels, codec, settings, analysis);
  const file = cacheFile(hash, codec, plan, o);
  const matches = async (bytes: Uint8Array): Promise<SamplePrecision | undefined> => {
    if (!bytes.length) return;
    if (!codec.name.startsWith("x-") && detect(Buffer.from(bytes)) !== codec.name) return;
    const decoded = await codec.decode(new Uint8Array(bytes), settings);
    return compare(pixels, decoded).identical ? precision(decoded) : undefined;
  };
  if (o.cache) {
    for (const path of await lookups(o.cache, file)) {
      const candidate = await cached(path, settings.memoryBytes / 3);
      if (!candidate) continue;
      try {
        const spec = await matches(candidate);
        if (spec) {
          let reversible = false;
          if (jpeg && candidate[0] === 0) {
            try {
              reversible = jpeg.equals(await reconstructJpeg(candidate, o));
            } catch {
              settings.signal?.throwIfAborted();
            }
          }
          if (path !== file) await storeCandidate(file, candidate);
          used(o.cache, file);
          return { bytes: candidate, hit: true, reversible, spec };
        }
      } catch {
        settings.signal?.throwIfAborted();
      }
    }
  }
  let best: Uint8Array | undefined;
  let complete = true, reversible = false, spec = precision(pixels);
  if (jpeg) {
    // Reconstructed coefficients do not guarantee the two decoders round alike.
    // Only offer a transcode when BOTH the JPEG bytes and displayed pixels match.
    try {
      const xl = await recompressJpeg(jpeg, o);
      const result = await matches(xl);
      if (result) {
        spec = result;
        best = xl;
        reversible = true;
      }
    } catch {
      settings.signal?.throwIfAborted();
      // Unsupported JPEG coding modes still have the ordinary RGBA path.
    }
  }

  const fixed = { ...settings, fixedPrecision: true };
  for (const variant of representations(pixels, plan, settings.signal)) {
    try {
      const protect = o.codecs?.includes(codec)
        ? {
          ...variant,
          data: new Uint8Array(variant.data),
          ...(variant.poster ? { poster: new Uint8Array(variant.poster) } : {}),
          ...(variant.icc ? { icc: new Uint8Array(variant.icc) } : {}),
        }
        : variant;
      const encoded = await codec.encode(protect, fixed);
      const candidates = encoded instanceof Uint8Array ? [encoded] : encoded;
      for await (const raw of candidates) {
        settings.signal?.throwIfAborted();
        const bytes = new Uint8Array(raw);
        // A decoder can reject one stream while a later setting at the
        // same precision still produces the smallest valid encoding.
        let result: SamplePrecision | undefined;
        try {
          result = await matches(bytes);
        } catch (error) {
          settings.signal?.throwIfAborted();
          if (o.strict) throw error;
          complete = false;
          warn(codec.name + ": verification failed: " + String(error));
          continue;
        }
        if (!result) {
          complete = false;
          warn(codec.name + ": verification failed");
          continue;
        }
        if (!best || bytes.length < best.length) {
          spec = result;
          best = bytes;
          reversible = false;
        }
      }
    } catch (error) {
      settings.signal?.throwIfAborted();
      if (o.strict) throw error;
      complete = false;
      warn(
        codec.name + " (" + (variant.sampleType ?? "uint") + (variant.bitDepth ?? 8) + "): " +
          String(error),
      );
    }
  }
  if (!best) return;
  if (o.cache && complete) {
    try {
      await storeCandidate(file, best);
      used(o.cache, file);
    } catch (error) {
      warn("Cache write failed: " + String(error));
    }
  }
  return { bytes: best, hit: false, reversible, spec };
}
/** Rank one verified encoding per format in ascending byte order.
 * @param input - Input file path or encoded image bytes.
 * @param options - Settings for this operation.
 * @returns The smallest verified entry for each requested format, ordered by byte length.
 * @throws When input decoding fails or the requested resource limits are exceeded.
 * @example
 * ```ts
 * import { rank } from "@rasterrank/core";
 * const results = await rank("icon.png", { effort: "high" });
 * for (const image of results.fallbacks()) await image.save("public/images");
 * ```
 */
export async function rank(input: ImageInput, options: Options = {}): Promise<Ranking> {
  try {
    validateCache(options.cache);
    const result = await rankInput(input, options);
    if (result.warnings.length) incomplete(options.cache);
    return result;
  } catch (error) {
    incomplete(options.cache);
    throw error;
  }
}
/** Run one ranking, independently of any containing cache session.
 * @param input - Original bytes or file.
 * @param options - Ranking settings.
 * @returns Verified candidates.
 */
async function rankInput(input: ImageInput, options: Options): Promise<Ranking> {
  const settings = limits(options);
  const bytes = await readInput(input, settings);
  const format = detect(bytes);
  const pixels = await sourcePixels(bytes, format, settings);
  const name = typeof input === "string" ? basename(input, extname(input)) : "image";
  const original = entry(name, bytes, bytes.length, pixels, format);
  const results: RankedImage[] = options.includeOriginal === false ? [] : [original];
  const warnings: string[] = [];
  const warn = (message: string): void => {
    if (options.strict) throw new Error(message);
    warnings.push(message);
    options.onWarning?.(message);
  };
  if (options.metadata === "preserve") {
    if (!results.length) throw new Error("Metadata preservation requires the original");
    return ranking(results, original, warnings);
  }
  const analysis = analyzePrecision(pixels, settings.signal);
  const custom = new Map(options.codecs?.map((c) => [c.name, c]));
  if (custom.size !== (options.codecs?.length ?? 0)) throw new Error("Duplicate custom codec");
  const requested = options.formats ?? [...formats, ...custom.keys()];
  const list = new Set<ImageFormat>(
    requested.map((f) => pixels.animation && f === "png" ? "apng" : f),
  );
  const hash = digest(bytes);
  for (const id of list) {
    if (id === "apng" && !pixels.animation) continue;
    settings.signal?.throwIfAborted();
    try {
      const codec = custom.get(id) ?? (id === "apng" ? await nativeCodec("apng") : undefined) ??
        (formats.find((f) => f === id)
          ? await nativeCodec(id as typeof formats[number])
          : undefined);
      if (!codec || id === "jpeg" || id === "gif") throw new Error("Unknown output format " + id);
      const jpeg = format === "jpeg" && pixels.bitDepth === 8 && id === "jxl" && !custom.has(id) &&
          options.jpegRecompression !== false && options.metadata !== "strip"
        ? bytes
        : undefined;
      const candidate = await compete(codec, pixels, options, settings, hash, warn, analysis, jpeg);
      if (!candidate) continue;
      const result = entry(
        name,
        candidate.bytes,
        bytes.length,
        pixels,
        id,
        candidate.hit,
        codec,
        candidate.reversible,
        candidate.spec,
      );
      const previous = results.findIndex((x) => x.format === id);
      if (previous < 0) results.push(result);
      else if (result.size < (results[previous]?.size ?? Infinity)) results[previous] = result;
    } catch (error) {
      settings.signal?.throwIfAborted();
      warn(id + ": " + String(error));
    }
  }
  if (!results.length) {
    throw new Error(
      "No verified output. " +
        (warnings.join(" ") ||
          "No requested encoder can preserve this precision and color information."),
    );
  }
  return ranking(results, original, warnings);
}
/** Choose the smallest safe representation, always comparing against the original.
 * @param input - Input file path or encoded image bytes.
 * @param options - Settings for this operation.
 * @returns The smallest verified image. The original wins ties.
 * @throws When input decoding fails or the requested resource limits are exceeded.
 * @example
 * ```ts
 * import { optimize } from "@rasterrank/core";
 * const best = await optimize("logo.png", { cache: true });
 * console.log(best.format, best.size);
 * await best.save("dist/images");
 * ```
 */
export async function optimize(input: ImageInput, options: Options = {}): Promise<RankedImage> {
  const results = await rank(input, { ...options, includeOriginal: true });
  const best = results[0];
  if (!best) throw new Error("No valid source");
  return best;
}
/** Measure file sizes and elapsed wall time without changing the ranking criteria.
 * @param input - Input file path or encoded image bytes.
 * @param options - Settings for this operation.
 * @returns Ranked candidates and elapsed time.
 * @throws When input decoding fails or the requested resource limits are exceeded.
 */
export async function benchmark(
  input: ImageInput,
  options: Options = {},
): Promise<BenchmarkResult> {
  const start = performance.now();
  const results = await rank(input, { ...options, cache: options.cache ?? false });
  return { results, durationMs: performance.now() - start };
}
/** An individual benchmark with verified outputs. */
export interface BenchmarkResult {
  /** Ranked data, including cache flags. */
  readonly results: Ranking;
  /** Total elapsed time including decoding and verification. */
  readonly durationMs: number;
}
