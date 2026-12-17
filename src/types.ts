/** Shared input, codec, ranking and reporting contracts.
 * @packageDocumentation
 */
import type { CacheOptions } from "./public-cache.js";
/** Native lossless output formats in tie-breaking order. */
export const formats: readonly ["webp", "avif", "jxl", "png"] = [
  "webp",
  "avif",
  "jxl",
  "png",
] as const;
/** A built-in encoder name. */
export type NativeFormat = typeof formats[number];
/** Native formats, animated PNG, original-only formats and namespaced extensions. */
export type ImageFormat = NativeFormat | "apng" | "gif" | "jpeg" | `x-${string}`;
/** A local file name or its encoded bytes. */
export type ImageInput = string | Uint8Array;
/** Search budgets for precision selection and native encoder settings. Every setting is lossless. */
export type Effort = "fast" | "balanced" | "high" | "maximum" | "exhaustive";
/** Exact frame delay in seconds, stored as a reduced fraction. */
export interface FrameDelay {
  /** Duration in units of the denominator. */
  readonly numerator: number;
  /** Units per second, always positive. */
  readonly denominator: number;
}
/** Playback metadata for the complete, composited frames of an animation. */
export interface Animation {
  /** Total plays. Zero means infinite looping. */
  readonly plays: number;
  /** Display time for each frame in presentation order. */
  readonly delays: readonly FrameDelay[];
}
/** Per-channel precision. Integer samples use their full unsigned range. */
export interface SamplePrecision {
  /** Logical bits per channel, including the sign and exponent for floating point. */
  readonly bitDepth: number;
  /** Unsigned integer code values or IEEE 754 binary floating point. */
  readonly sampleType: "uint" | "float";
}
/** JPEG XL tone mapping parameters when they differ from the standard defaults. */
export interface ToneMapping {
  /** Peak display brightness in nits. */
  readonly intensityTarget: number;
  /** Minimum brightness in nits. */
  readonly minNits: number;
  /** Whether the linear threshold is relative to the display maximum. */
  readonly relativeToMaxDisplay: boolean;
  /** Threshold below which tone mapping stays linear. */
  readonly linearBelow: number;
}
/** D65 RGB color description. Numeric identifiers follow ITU-T H.273 (CICP). */
export interface ColorInfo {
  /** 1 for BT.709/sRGB, 9 for BT.2020, 12 for Display P3. */
  readonly primaries: 1 | 9 | 12;
  /** 1 for BT.709, 8 for linear, 13 for sRGB, 16 for PQ and 18 for HLG. */
  readonly transfer: 1 | 8 | 13 | 16 | 18;
  /** Maximum content light level in ten-thousandths of a nit. Zero or absent means unspecified. */
  readonly maxCLL?: number;
  /** Maximum frame-average light level in ten-thousandths of a nit. */
  readonly maxFALL?: number;
  /** Original 24-byte PNG mastering display description in lowercase hexadecimal. */
  readonly masteringDisplay?: string;
  /** Optional non-default JPEG XL tone mapping. */
  readonly toneMapping?: ToneMapping;
}
/** Unpremultiplied RGBA samples. Omitted precision defaults to 8-bit unsigned sRGB. */
export interface DecodedImage extends Partial<SamplePrecision> {
  /** Standard primaries, transfer and light levels alongside any embedded profile. */
  readonly color?: ColorInfo;
  /** Horizontal size in pixels. */
  readonly width: number;
  /** Vertical size in pixels. */
  readonly height: number;
  /** Distinct fallback canvas shown by readers without APNG playback. */
  readonly poster?: Uint8Array;
  /** Optional original ICC profile, preserved byte for byte. */
  readonly icc?: Uint8Array;
  /** Per-frame playback information. Absent on still images. */
  readonly animation?: Animation;
  /** Full RGBA canvases including hidden colors. Each sample uses 1, 2 or 4 little-endian bytes. */
  readonly data: Uint8Array;
}
/** Controls passed to each encoder and decoder. */
export interface CodecOptions {
  /** Encode only the supplied representation. Ranking sets this after planning the exact depths. */
  readonly fixedPrecision?: boolean;
  /** Selected preset. */
  readonly effort: Effort;
  /** Maximum allowed decoded area. */
  readonly maxPixels: number;
  /** Deadline for one native invocation, in milliseconds. */
  readonly timeoutMs: number;
  /** Approximate per-task memory budget in bytes. */
  readonly memoryBytes: number;
  /** Optional cancellation for the operation. */
  readonly signal?: AbortSignal;
}
/** A codec must decode its own output to canonical RGBA. */
export interface ImageCodec {
  /** Accepted input precisions. Omit to receive only the original sample layout. */
  readonly supportedPrecisions?: readonly SamplePrecision[];
  /** Unique format identifier, using an x- prefix for extensions. */
  readonly name: ImageFormat;
  /** File suffix without the period. */
  readonly extension: string;
  /** HTML image MIME type. */
  readonly mimeType: string;
  /** Stable implementation and build version used for cache invalidation. */
  readonly version: string;
  /** Check whether this implementation can run here.
   * @returns Whether the implementation is usable.
   */
  isAvailable(): Promise<boolean>;
  /** Encode one candidate or a sequence of alternative settings.
   * @param image - Canonical RGBA sequence at the declared precision.
   * @param options - Settings for this operation.
   * @returns One encoding or a stream of candidates.
   */
  encode(
    image: DecodedImage,
    options: CodecOptions,
  ): Promise<Uint8Array> | AsyncIterable<Uint8Array>;
  /** Decode a candidate back into unassociated RGBA pixels with the original profile.
   * @param input - Bytes to process.
   * @param options - Settings for this operation.
   * @returns Decoded RGBA samples.
   */
  decode(input: Uint8Array, options: CodecOptions): Promise<DecodedImage>;
}
/** Shared configuration for lossless optimization. */
export interface Options {
  /** Encoders to try. PNG selects APNG for animations. Defaults to all native formats plus extensions. */
  readonly formats?: readonly Exclude<ImageFormat, "jpeg" | "gif">[];
  /** Try reversible JPEG XL transcoding for JPEG inputs. Disabled by metadata stripping. */
  readonly jpegRecompression?: boolean;
  /** Search effort. Defaults to balanced. */
  readonly effort?: Effort;
  /** Include the input in rankings. Optimization always retains the original on a tie. */
  readonly includeOriginal?: boolean;
  /** Cache verified winners of completed searches, including those with rejected
   * JPEG XL group trials. Use true for .rasterrank, a path, or managed cache options.
   * Caching is opt-in. Complete builds default to unused-entry cleanup.
   */
  readonly cache?: boolean | string | CacheOptions;
  /** Keep rendering information, require the original file, or drop ancillary metadata. */
  readonly metadata?: "essential" | "preserve" | "strip";
  /** Verification is mandatory. This option only accepts true. */
  readonly verify?: true;
  /** Throw on operational failures and ordinary verification failures.
   * Invalid optional JPEG XL group trials are discarded in both modes.
   */
  readonly strict?: boolean;
  /** Time limit for each native encoding or decoding operation. */
  readonly timeoutMs?: number;
  /** Maximum total pixel count across displayed frames, bounded by memoryLimitMB. */
  readonly maxPixels?: number;
  /** Estimated memory budget per operation in MiB, shared across directory workers. */
  readonly memoryLimitMB?: number;
  /** Custom codecs, one per format. May override a native encoder. */
  readonly codecs?: readonly ImageCodec[];
  /** Optional signal passed to the codecs. */
  readonly signal?: AbortSignal;
  /** Receive diagnostic messages without changing file size selection. */
  readonly onWarning?: (message: string) => void;
}
/** A verified image including encoded bytes. */
export interface RankedImage extends SamplePrecision {
  /** Precision before encoding, including sources with exact lower-depth representations. */
  readonly sourcePrecision: SamplePrecision;
  /** Verified color description of the displayed samples. */
  readonly color: ColorInfo;
  /** Encoded format identifier. */
  readonly format: ImageFormat;
  /** Extension appropriate for the encoded bytes. */
  readonly extension: string;
  /** Content type for a picture source. */
  readonly mimeType: string;
  /** Encoded length in bytes. */
  readonly size: number;
  /** Source file length in bytes. */
  readonly originalSize: number;
  /** Source bytes minus output bytes. May be negative in a full ranking. */
  readonly bytesSaved: number;
  /** Signed percentage of the source saved. */
  readonly savingsPercentage: number;
  /** Image width in pixels. */
  readonly width: number;
  /** Image height in pixels. */
  readonly height: number;
  /** Number of displayed frames, including the single frame of a still. */
  readonly frameCount: number;
  /** Verified loop count and exact frame delays, when animated. */
  readonly animation?: Animation;
  /** True for JPEG XL entries verified to reconstruct the original JPEG bytes. */
  readonly jpegReconstructible: boolean;
  /** A defensive copy of the encoded data. */
  readonly data: Uint8Array;
  /** True if this entry is the input itself. */
  readonly isOriginal: boolean;
  /** True for an independently reverified cache hit. */
  readonly cached: boolean;
  /** Save without overwriting unrelated files. Returns an absolute path.
   * @param directory - Target directory.
   * @returns Absolute output path.
   */
  save(directory: string): Promise<string>;
}
/** Controls for an ordered browser fallback list. */
export interface FallbackOptions {
  /** Last acceptable format. The original is used by default. */
  readonly baseline?: ImageFormat;
}
/** Frozen array sorted by byte count with a compatibility helper. */
export interface Ranking extends ReadonlyArray<RankedImage> {
  /** Recoverable encoder failures and unsupported candidates. */
  readonly warnings: readonly string[];
  /** Keep entries smaller than the baseline and finish with the baseline.
   * @param options - Optional last compatible format.
   * @returns Cheapest entries first, ending with the requested baseline.
   */
  fallbacks(options?: FallbackOptions): readonly RankedImage[];
}
/** A direct RGBA comparison of decoded, supported images. */
export interface VerificationResult {
  /** True only for matching geometry, samples, profiles and playback. */
  readonly identical: boolean;
  /** Differing pixels across frames, or null when geometry or frame counts differ. */
  readonly changedPixels: number | null;
  /** True for equal widths and heights. */
  readonly dimensionsMatch: boolean;
  /** True when all alpha samples match at the same coordinates. */
  readonly alphaMatches: boolean;
  /** True when both static fallback canvases match. */
  readonly posterMatches: boolean;
  /** Both images have the same frame count and agree on still versus animation. */
  readonly frameCountMatches: boolean;
  /** All corresponding rational frame delays match. */
  readonly timingMatches: boolean;
  /** Both sequences play the same number of times. */
  readonly loopCountMatches: boolean;
  /** True for matching primaries, transfer, light levels, tone mapping and ICC bytes. */
  readonly colorSpaceMatches: boolean;
}
/** Version information for a detected codec. */
export interface CodecInfo {
  /** All input precisions supported by this encoder, before per-image restrictions. */
  readonly supportedPrecisions: readonly SamplePrecision[];
  /** Encoder format. */
  readonly format: NativeFormat;
  /** Native library versions, or null when unavailable. */
  readonly version: string | null;
  /** Detection failure, when applicable. */
  readonly error?: string;
}
/** Folder processing options. */
export interface DirectoryOptions extends Options {
  /** Directory to scan without following symlinks. */
  readonly input: string;
  /** Separate directory for generated assets. */
  readonly output: string;
  /** Include descendants, enabled by default. */
  readonly recursive?: boolean;
  /** Concurrent jobs, capped by the memory budget. */
  readonly concurrency?: number | "auto";
  /** Relative glob patterns to skip. */
  readonly exclude?: readonly string[];
  /** Return a report without writing results. */
  readonly dryRun?: boolean;
  /** Write only the winner, a browser fallback set, or the whole ranking. */
  readonly outputMode?: "smallest" | "compatible" | "all";
  /** Last format for compatible mode. */
  readonly baseline?: ImageFormat;
}
/** Size measurements for a single candidate without retaining the encoded bytes. */
export interface CandidateSummary extends SamplePrecision {
  /** File type. */
  readonly format: ImageFormat;
  /** Encoded byte count. */
  readonly size: number;
  /** Whether the verified bytes came from the cache. */
  readonly cached: boolean;
  /** Number of displayed frames. */
  readonly frameCount: number;
  /** Whether this candidate can restore the original JPEG bytes. */
  readonly jpegReconstructible: boolean;
  /** Saved file, omitted for candidates left out of the output. */
  readonly path?: string;
}
/** Per-input report, in stable relative path order. */
export interface FileReport {
  /** Source path relative to the input root. */
  readonly source: string;
  /** Original file length in bytes. */
  readonly originalSize: number;
  /** Size of the smallest safe representation. */
  readonly size: number;
  /** Chosen format, or original for unsupported inputs. */
  readonly winner: ImageFormat | "original";
  /** Per-format measurements from smallest to largest. */
  readonly candidates: readonly CandidateSummary[];
  /** Warnings specific to this file. */
  readonly warnings: readonly string[];
  /** Total bytes of the chosen output set including fallbacks. */
  readonly outputBytes: number;
}
/** Batch statistics for deployment or analysis. */
export interface Report {
  /** Measurements per image. */
  readonly files: readonly FileReport[];
  /** Sum of source bytes. */
  readonly originalBytes: number;
  /** Sum of single best sizes, assuming support for each winner. */
  readonly optimizedBytes: number;
  /** Sum of output representations, including any fallbacks. */
  readonly outputBytes: number;
  /** Original bytes minus optimal bytes. */
  readonly bytesSaved: number;
  /** Elapsed wall-clock time, excluded from selection. */
  readonly durationMs: number;
}
