/** Shared input, codec, ranking and reporting contracts.
 * @packageDocumentation
 */
/** Native lossless output formats in tie-breaking order. */
export const formats: readonly ["webp", "avif", "jxl", "png"] = [
  "webp",
  "avif",
  "jxl",
  "png",
] as const;
/** A built-in encoder name. */
export type NativeFormat = typeof formats[number];
/** Native formats, JPEG originals and namespaced user codecs. */
export type ImageFormat = NativeFormat | "jpeg" | `x-${string}`;
/** A local file name or its encoded bytes. */
export type ImageInput = string | Uint8Array;
/** Search budgets. Every setting is lossless. */
export type Effort = "fast" | "balanced" | "high" | "maximum" | "exhaustive";
/** A single static, unpremultiplied 8-bit sRGB image. */
export interface DecodedImage {
  /** Horizontal size in pixels. */
  readonly width: number;
  /** Vertical size in pixels. */
  readonly height: number;
  /** Exactly four bytes per pixel in RGBA order, including hidden colors. */
  readonly data: Uint8Array;
}
/** Controls passed to each encoder and decoder. */
export interface CodecOptions {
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
   * @param image - Canonical RGBA8 source.
   * @param options - Settings for this operation.
   * @returns One encoding or a stream of candidates.
   */
  encode(
    image: DecodedImage,
    options: CodecOptions,
  ): Promise<Uint8Array> | AsyncIterable<Uint8Array>;
  /** Decode a candidate back into unassociated sRGB pixels.
   * @param input - Bytes to process.
   * @param options - Settings for this operation.
   * @returns Decoded RGBA samples.
   */
  decode(input: Uint8Array, options: CodecOptions): Promise<DecodedImage>;
}
/** Shared configuration for lossless optimization. */
export interface Options {
  /** Encoders to try. Defaults to all native formats plus provided extensions. */
  readonly formats?: readonly Exclude<ImageFormat, "jpeg">[];
  /** Search effort. Defaults to balanced. */
  readonly effort?: Effort;
  /** Include the input in rankings. Optimization always retains the original on a tie. */
  readonly includeOriginal?: boolean;
  /** Use a content-addressed disk cache. Set a directory or true for .rasterrank. */
  readonly cache?: boolean | string;
  /** Keep rendering information, require the original file, or drop ancillary metadata. */
  readonly metadata?: "essential" | "preserve" | "strip";
  /** Verification is mandatory. This option only accepts true. */
  readonly verify?: true;
  /** Reject missing encoders and failed candidates instead of reporting warnings. */
  readonly strict?: boolean;
  /** Time limit for each native encoding or decoding operation. */
  readonly timeoutMs?: number;
  /** Maximum source pixel count, bounded by memoryLimitMB. */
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
export interface RankedImage {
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
  /** True only for matching geometry and samples. */
  readonly identical: boolean;
  /** Number of differing pixels, or null for unequal dimensions. */
  readonly changedPixels: number | null;
  /** True for equal widths and heights. */
  readonly dimensionsMatch: boolean;
  /** True when all alpha samples match at the same coordinates. */
  readonly alphaMatches: boolean;
  /** Both inputs were accepted as sRGB. Unsupported profiles throw before comparison. */
  readonly colorSpaceMatches: boolean;
}
/** Version information for a detected codec. */
export interface CodecInfo {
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
export interface CandidateSummary {
  /** File type. */
  readonly format: ImageFormat;
  /** Encoded byte count. */
  readonly size: number;
  /** Whether the verified bytes came from the cache. */
  readonly cached: boolean;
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
