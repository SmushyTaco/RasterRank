/** Exact sample comparison and lossless storage choices.
 * @packageDocumentation
 */
import { Buffer } from "node:buffer";
import type {
  CodecOptions,
  ColorInfo,
  DecodedImage,
  ImageCodec,
  SamplePrecision,
  VerificationResult,
} from "./types.js";

/** Color of untagged RGB data. */
export const srgb: ColorInfo = Object.freeze({ primaries: 1, transfer: 13 });
/** Resolve omitted fields from legacy RGBA8 adapters.
 * @param image - Sample description.
 * @returns Validated logical precision.
 */
export function precision(image: Partial<SamplePrecision>): SamplePrecision {
  const bitDepth = image.bitDepth ?? 8, sampleType = image.sampleType ?? "uint";
  if (
    !Number.isInteger(bitDepth) ||
    (sampleType === "uint"
      ? bitDepth < 1 || bitDepth > 32
      : sampleType !== "float" || ![16, 32].includes(bitDepth))
  ) throw new RangeError("Unsupported sample precision");
  return Object.freeze({ bitDepth, sampleType });
}
/** Physical width of each sample in the canonical wire layout.
 * @param depth - Significant bits per channel.
 * @returns Bytes per component.
 */
export function width(depth: number): number {
  return depth <= 8 ? 1 : depth <= 16 ? 2 : 4;
}
/** Compare color metadata without applying any transfer curve or tone mapping.
 * @param a - Reference image.
 * @param b - Decoded candidate.
 * @returns Whether both sample streams have the same color meaning.
 */
export function sameColor(a: DecodedImage, b: DecodedImage): boolean {
  const x = a.color ?? srgb, y = b.color ?? srgb, u = x.toneMapping, v = y.toneMapping;
  return x.masteringDisplay === y.masteringDisplay && x.primaries === y.primaries &&
    x.transfer === y.transfer &&
    (x.maxCLL ?? 0) === (y.maxCLL ?? 0) &&
    (x.maxFALL ?? 0) === (y.maxFALL ?? 0) && u?.intensityTarget === v?.intensityTarget &&
    u?.minNits === v?.minNits &&
    u?.relativeToMaxDisplay === v?.relativeToMaxDisplay && u?.linearBelow === v?.linearBelow &&
    (a.icc ? !!b.icc && Buffer.from(a.icc).equals(b.icc) : !b.icc);
}
/** Divisors for normalized code values. Avoid products of two 32-bit maxima.
 * @param from - Source significant bits.
 * @param to - Destination significant bits.
 * @returns Smallest source step and its exactly equivalent destination step.
 */
function steps(from: number, to: number): readonly [number, number] {
  const a = gcd(2 ** from - 1, 2 ** to - 1);
  return [(2 ** from - 1) / a, (2 ** to - 1) / a];
}
/** Read unsigned codes or IEEE values without alignment assumptions.
 * @param bytes - Interleaved, little-endian RGBA.
 * @param spec - Source sample representation.
 * @returns Sample reader indexed by channel.
 */
function reader(bytes: Uint8Array, spec: SamplePrecision): (index: number) => number {
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (spec.sampleType === "float") {
    return spec.bitDepth === 16
      ? (i) => d.getFloat16(i * 2, true)
      : (i) => d.getFloat32(i * 4, true);
  }
  return spec.bitDepth <= 8
    ? (i) => d.getUint8(i)
    : spec.bitDepth <= 16
    ? (i) => d.getUint16(i * 2, true)
    : (i) => d.getUint32(i * 4, true);
}
/** Compare complete canvases including transparent RGB. Exact fractions are required for integers.
 * @param a - Reference image.
 * @param b - Decoded candidate.
 * @param poster - Compare the separate fallback canvas instead of playback frames.
 * @returns Changed pixel count and whether the alpha channels match.
 */
export function compareSamples(
  a: DecodedImage,
  b: DecodedImage,
  poster = false,
): Pick<VerificationResult, "changedPixels" | "alphaMatches"> {
  const x = poster ? a.poster : a.data, y = poster ? b.poster : b.data;
  if (!x && !y) return { changedPixels: 0, alphaMatches: true };
  const p = precision(a),
    q = precision(b),
    count = a.width * a.height * 4 * (poster ? 1 : a.animation?.delays.length ?? 1);
  if (
    !x || !y || x.length !== count * width(p.bitDepth) ||
    y.length !== count * width(q.bitDepth)
  ) return { changedPixels: null, alphaMatches: false };
  if (
    p.sampleType === q.sampleType && p.bitDepth === q.bitDepth &&
    Buffer.from(x.buffer, x.byteOffset, x.byteLength).equals(y)
  ) {
    return { changedPixels: 0, alphaMatches: true };
  }
  const l = reader(x, p), r = reader(y, q), [div, mul] = steps(p.bitDepth, q.bitDepth);
  let changedPixels = 0, alphaMatches = true;
  for (let i = 0; i < count; i += 4) {
    let changed = false;
    for (let c = 0; c < 4; c++) {
      const v = l(i + c), w = r(i + c);
      let equal: boolean;
      if (p.sampleType !== q.sampleType) {
        // Verify cross-type equality from the raw codes, independently of the planner.
        const integer = p.sampleType === "uint" ? v : w,
          real = p.sampleType === "float" ? v : w,
          depth = p.sampleType === "uint" ? p.bitDepth : q.bitDepth;
        equal = (integer === 0 && Object.is(real, 0)) || (integer === 2 ** depth - 1 && real === 1);
      } else if (p.sampleType === "uint") equal = v % div === 0 && v / div * mul === w;
      else equal = Number.isFinite(v) && Object.is(v, w);
      if (!equal) {
        changed = true;
        if (c === 3) alphaMatches = false;
      }
    }
    if (changed) changedPixels++;
  }
  return { changedPixels, alphaMatches };
}
/** Divisibility invariant for all sample codes in the frames and poster. */
export interface PrecisionAnalysis {
  /** Original logical representation. */
  readonly source: SamplePrecision;
  /** Common reduced denominator of normalized unsigned samples, or zero for non-integral floats. */
  readonly denominator: number;
  /** Whether every sample can be represented as a finite binary16 value. */
  readonly half: boolean;
  /** Total number of RGBA samples across all canvases. */
  readonly samples: number;
}
/** Greatest common divisor of nonnegative integer codes.
 * @param a - First code.
 * @param b - Second code.
 * @returns Greatest common divisor.
 */
function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}
/** Analyze once, independently of codec count, preset count and supported depths.
 * @param image - Immutable source frames and optional poster.
 * @param signal - Cancellation signal for large images.
 * @returns A constant-size description sufficient to test any target precision.
 */
export function analyzePrecision(image: DecodedImage, signal?: AbortSignal): PrecisionAnalysis {
  const source = precision(image), bytes = width(source.bitDepth);
  const canvas = image.width * image.height * 4;
  const frames = image.animation?.delays.length ?? 1;
  if (
    !Number.isSafeInteger(canvas) || canvas <= 0 || frames === 0 ||
    image.data.length !== canvas * frames * bytes ||
    (image.poster && (!image.animation || image.poster.length !== canvas * bytes))
  ) throw new RangeError("Invalid sequence layout");
  const peak = 2 ** source.bitDepth - 1;
  let divisor = peak, endpoints = true, half = true;
  for (const data of [image.data, image.poster]) {
    if (!data) continue;
    const read = reader(data, source);
    for (let i = 0; i < data.length / bytes; ++i) {
      if ((i & 65535) === 0) signal?.throwIfAborted();
      const value = read(i);
      if (source.sampleType === "uint") {
        if (value > peak) throw new RangeError("Sample outside declared bit depth");
        if (divisor !== 1 && value % divisor !== 0) divisor = gcd(divisor, value);
      } else {
        if (!Number.isFinite(value)) throw new RangeError("Non-finite floating point sample");
        // A binary fraction's reduced denominator is a power of two. Integer
        // image codes use the odd denominator 2^n-1, so only +0 and 1 coincide.
        if (!Object.is(value, 0) && value !== 1) endpoints = false;
        if (half && source.bitDepth === 32 && !Object.is(value, Math.f16round(value))) half = false;
      }
    }
  }
  const denominator = source.sampleType === "uint" ? peak / divisor : endpoints ? 1 : 0;
  return {
    source,
    denominator,
    half: source.sampleType === "float" ? half : denominator === 1,
    samples: canvas * (frames + Number(!!image.poster)),
  };
}
/** Test exact representability without rounding and restoring an approximate value.
 * @param analysis - Image-wide sample constraints.
 * @param target - Candidate channel representation.
 * @returns Whether the target can encode every value exactly.
 */
function compatible(analysis: PrecisionAnalysis, target: SamplePrecision): boolean {
  if (target.sampleType === "uint") {
    return analysis.denominator !== 0 && (2 ** target.bitDepth - 1) % analysis.denominator === 0;
  }
  if (analysis.source.sampleType === "uint") return analysis.denominator === 1;
  return target.bitDepth === 32 || analysis.half;
}
/** Check the color metadata that the built-in containers can carry.
 * @param image - Source color information and playback layout.
 * @param format - Encoder identifier.
 * @returns Whether the color information can survive in the requested format.
 */
function supportsColor(image: DecodedImage, format: ImageCodec["name"]): boolean {
  if (format.startsWith("x-")) return true;
  if (image.poster && format !== "png" && format !== "apng") return false;
  const color = image.color ?? srgb;
  const standard = color.primaries === 1 && color.transfer === 13;
  if (color.masteringDisplay && format !== "png" && format !== "apng") return false;
  if (color.toneMapping && format !== "jxl") return false;
  if (format === "webp" && (!standard || color.maxCLL || color.maxFALL)) return false;
  if (
    format === "avif" &&
    [color.maxCLL ?? 0, color.maxFALL ?? 0].some((n) => n % 10000 || n > 655350000)
  ) return false;
  if (format === "jxl" && (color.maxCLL || color.maxFALL || (image.icc && !standard))) return false;
  return true;
}
/** Common integer widths used by the balanced preset. */
const commonDepths: ReadonlySet<number> = new Set([8, 10, 12, 16]);
/** Plan the precision trials in deterministic order, preserving source preference on a tie.
 * @param image - Original samples and color information.
 * @param codec - Encoder with its supported representations.
 * @param options - Effort, cancellation and memory limits.
 * @param analysis - Shared sample analysis for this image.
 * @returns Deduplicated compatible representations selected by the requested preset.
 */
export function precisionPlan(
  image: DecodedImage,
  codec: ImageCodec,
  options: CodecOptions,
  analysis: PrecisionAnalysis,
): readonly SamplePrecision[] {
  if (!supportsColor(image, codec.name)) return [];
  const { source } = analysis;
  const allowed = new Map<string, SamplePrecision>();
  const budget = rawLimit(options);
  for (const value of codec.supportedPrecisions ?? [source]) {
    const spec = precision(value);
    if (analysis.samples * width(spec.bitDepth) > budget || !compatible(analysis, spec)) continue;
    allowed.set(spec.sampleType + spec.bitDepth, spec);
  }
  const original = allowed.get(source.sampleType + source.bitDepth);
  const plan = new Set<SamplePrecision>();
  if (original) plan.add(original);
  if (options.fixedPrecision) return [...plan];
  // Apply budgets to each family separately so float16 never gets crowded
  // out by a smaller integer layout. Availability is determined by the codec.
  for (const family of ["uint", "float"] as const) {
    const available = [...allowed.values()].filter((p) => p.sampleType === family).sort((a, b) =>
      a.bitDepth - b.bitDepth
    );
    const minimum = available[0];
    if (!minimum) continue;
    plan.add(minimum);
    if (options.effort === "fast") continue;
    for (const spec of available) {
      if (family === "float" || commonDepths.has(spec.bitDepth)) plan.add(spec);
    }
    if (options.effort === "balanced") continue;
    if (options.effort === "high") {
      // Sample the gaps left by balanced, including the widest compatible depth.
      const rest = available.filter((p) => !plan.has(p));
      rest.reverse().forEach((spec, index) => {
        if (index % 2 === 0) plan.add(spec);
      });
    } else for (const spec of available) plan.add(spec);
  }
  return [...plan];
}
/** Maximum bytes reserved for a sequence of raw canvases.
 * @param options - Per-job memory allowance.
 * @returns Shared byte bound for planning and the native helper.
 */
export function rawLimit(options: CodecOptions): number {
  return Math.min(1073741824, Math.floor(options.memoryBytes / 16));
}
/** Write an already-proven exact layout without normalizing via floating point.
 * @param bytes - Frame or poster data.
 * @param source - Original precision.
 * @param target - Compatible precision from the plan.
 * @param signal - Cancellation during conversion of large buffers.
 * @returns Fresh sample buffer for the current trial.
 */
function convert(
  bytes: Uint8Array,
  source: SamplePrecision,
  target: SamplePrecision,
  signal?: AbortSignal,
): Uint8Array {
  const count = bytes.length / width(source.bitDepth), size = width(target.bitDepth);
  const output = new Uint8Array(count * size), dst = new DataView(output.buffer);
  const read = reader(bytes, source);
  const [div, mul] = steps(source.bitDepth, target.bitDepth);
  for (let i = 0; i < count; i++) {
    if ((i & 65535) === 0) signal?.throwIfAborted();
    const v = read(i);
    if (target.sampleType === "float") {
      const value = source.sampleType === "float" ? v : Number(v !== 0);
      if (target.bitDepth === 16) dst.setFloat16(i * 2, value, true);
      else dst.setFloat32(i * 4, value, true);
    } else {
      const code = source.sampleType === "uint" ? v / div * mul : v * (2 ** target.bitDepth - 1);
      if (size === 1) dst.setUint8(i, code);
      else if (size === 2) dst.setUint16(i * 2, code, true);
      else dst.setUint32(i * 4, code, true);
    }
  }
  return output;
}
/** Materialize one trial at a time so additional depths do not multiply peak memory.
 * @param image - Original, immutable image.
 * @param plan - Exact layouts returned by the planner.
 * @param signal - Optional cancellation signal.
 * @returns A lazy sequence of RGBA layouts with the same playback and color information.
 */
export function* representations(
  image: DecodedImage,
  plan: readonly SamplePrecision[],
  signal?: AbortSignal,
): Generator<DecodedImage> {
  const source = precision(image);
  for (const target of plan) {
    signal?.throwIfAborted();
    if (source.bitDepth === target.bitDepth && source.sampleType === target.sampleType) {
      yield image;
      continue;
    }
    yield {
      ...image,
      ...target,
      data: convert(image.data, source, target, signal),
      ...(image.poster ? { poster: convert(image.poster, source, target, signal) } : {}),
    };
  }
}
/** Compare geometry and all four channels. Count a differing pixel only once.
 * @param a - Reference pixels.
 * @param b - Candidate pixels.
 * @returns Per-pixel equality statistics.
 */
export function compare(a: DecodedImage, b: DecodedImage): VerificationResult {
  const dimensionsMatch = a.width === b.width && a.height === b.height;
  const frames = a.animation?.delays, other = b.animation?.delays;
  const frameCountMatches = frames?.length === other?.length;
  const timingMatches = frameCountMatches && (!frames || frames.every((t, i) => {
    const next = other?.[i];
    return !!next && next.numerator === t.numerator && next.denominator === t.denominator;
  }));
  const loopCountMatches = a.animation?.plays === b.animation?.plays;
  const colorSpaceMatches = sameColor(a, b);
  const posterMatches = compareSamples(a, b, true).changedPixels === 0;
  const metadata = {
    posterMatches,
    frameCountMatches,
    timingMatches,
    loopCountMatches,
    colorSpaceMatches,
    dimensionsMatch,
  };
  if (!dimensionsMatch || !frameCountMatches) {
    return {
      identical: false,
      ...metadata,
      alphaMatches: false,
      changedPixels: null,
    };
  }
  const { changedPixels, alphaMatches } = compareSamples(a, b);
  return {
    identical: changedPixels === 0 && posterMatches && timingMatches && loopCountMatches &&
      colorSpaceMatches,
    changedPixels,
    alphaMatches,
    ...metadata,
  };
}
