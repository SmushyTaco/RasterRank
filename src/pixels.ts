/** Detect image containers, enforce limits and compare decoded RGBA samples.
 * @packageDocumentation
 */
import { Buffer } from "node:buffer";
import { open } from "node:fs/promises";
import { decodeNative, UnsupportedImageError } from "./codecs.js";
import type {
  CodecOptions,
  DecodedImage,
  ImageFormat,
  ImageInput,
  Options,
  VerificationResult,
} from "./types.js";

/** Bound options before allocating any pixel buffers.
 * @param o - Limits and behavior for this request.
 * @returns Validated limits and cancellation signal.
 */
export function limits(o: Options): CodecOptions {
  const mb = o.memoryLimitMB ?? 512,
    timeoutMs = o.timeoutMs ?? 60000,
    pixels = o.maxPixels ?? 40_000_000;
  for (const [key, value] of Object.entries({ mb, timeoutMs, pixels })) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647) {
      throw new RangeError("Invalid " + key);
    }
  }
  if (mb < 16 || mb > 65536) throw new RangeError("memoryLimitMB must be 16 to 65536");
  if (o.verify !== undefined && o.verify !== true) {
    throw new Error("Pixel verification cannot be disabled");
  }
  const effort = o.effort ?? "balanced";
  if (!["fast", "balanced", "high", "maximum", "exhaustive"].includes(effort)) {
    throw new Error("Invalid effort");
  }
  if (o.metadata && !["essential", "preserve", "strip"].includes(o.metadata)) {
    throw new Error("Invalid metadata policy");
  }
  const memoryBytes = mb * 1024 * 1024;
  return {
    memoryBytes,
    effort,
    timeoutMs,
    maxPixels: Math.min(pixels, Math.floor(memoryBytes / 64), 268435456),
    ...(o.signal ? { signal: o.signal } : {}),
  };
}
/** Read a regular file within the request budget, or snapshot user-owned bytes.
 * @param input - Input file path or encoded image bytes.
 * @param o - Limits and behavior for this request.
 * @returns Snapshot of the input bytes.
 */
export async function readInput(input: ImageInput, o: CodecOptions): Promise<Buffer> {
  o.signal?.throwIfAborted();
  const bound = Math.min(o.memoryBytes / 3, 1073741824);
  if (typeof input !== "string") {
    if (input.byteLength > bound) throw new RangeError("Input exceeds memory budget");
    return Buffer.from(input);
  }
  const file = await open(input, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > bound) {
      throw new RangeError("Expected a regular file within memory budget");
    }
    return await file.readFile();
  } finally {
    await file.close();
  }
}
/** Identify supported input containers from signatures, never from extensions.
 * @param b - Source file bytes.
 * @returns Detected format.
 */
export function detect(b: Buffer): ImageFormat {
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (b[0] === 255 && b[1] === 216) return "jpeg";
  if (
    b[0] === 255 && b[1] === 10 ||
    b.subarray(0, 12).equals(Buffer.from("0000000c4a584c200d0a870a", "hex"))
  ) return "jxl";
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (b.toString("ascii", 4, 8) === "ftyp" && /avif|avis/.test(b.toString("ascii", 8, 64))) {
    return "avif";
  }
  throw new UnsupportedImageError("Unknown or unsupported input image");
}
/** Refuse profiles, orientation and auxiliary frames that would change rendering on conversion.
 * @param b - Source file bytes.
 * @param format - File format identifier.
 */
function checkContainer(b: Buffer, format: ImageFormat): void {
  if (
    format === "jpeg" &&
    (b.includes("Exif\0\0") || b.includes("ICC_PROFILE\0") || b.includes("MPF\0"))
  ) throw new UnsupportedImageError("JPEG with orientation, profile or multiple pictures");
  if (format === "webp" && b.toString("ascii", 12, 16) === "VP8X" && ((b[20] ?? 0) & 42) !== 0) {
    throw new UnsupportedImageError("WebP with ICC, EXIF or animation");
  }
  if (format === "jxl" && b[0] === 0 && (b.includes("Exif") || b.includes("brob"))) {
    throw new UnsupportedImageError("JPEG XL with protected boxes");
  }
}
/** Validate and decode a supported source.
 * @param data - Encoded source bytes.
 * @param format - File format identifier.
 * @param o - Limits and behavior for this request.
 * @returns The single supported frame.
 */
export async function sourcePixels(
  data: Buffer,
  format: ImageFormat,
  o: CodecOptions,
): Promise<DecodedImage> {
  checkContainer(data, format);
  return await decodeNative(format, data, o);
}
/** Compare geometry and all four channels. Count a differing pixel only once.
 * @param a - Reference pixels.
 * @param b - Candidate pixels.
 * @returns Per-pixel equality statistics.
 */
export function compare(a: DecodedImage, b: DecodedImage): VerificationResult {
  const dimensionsMatch = a.width === b.width && a.height === b.height;
  if (!dimensionsMatch || b.data.length !== a.data.length) {
    return {
      identical: false,
      dimensionsMatch,
      alphaMatches: false,
      colorSpaceMatches: true,
      changedPixels: null,
    };
  }
  let changedPixels = 0, alphaMatches = true;
  if (!Buffer.from(a.data.buffer, a.data.byteOffset, a.data.byteLength).equals(b.data)) {
    for (let i = 0; i < a.data.length; i += 4) {
      const alpha = a.data[i + 3] !== b.data[i + 3];
      if (alpha) alphaMatches = false;
      if (
        alpha || a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] ||
        a.data[i + 2] !== b.data[i + 2]
      ) changedPixels++;
    }
  }
  return {
    identical: changedPixels === 0,
    changedPixels,
    alphaMatches,
    dimensionsMatch,
    colorSpaceMatches: true,
  };
}
/** Compare two image files or buffers using their decoded sRGB samples.
 * @param left - Reference file or bytes.
 * @param right - Candidate file or bytes.
 * @param options - Settings for this operation.
 * @returns Pixel, dimension and alpha comparison.
 * @throws When input decoding fails or the requested resource limits are exceeded.
 */
export async function verify(
  left: ImageInput,
  right: ImageInput,
  options: Options = {},
): Promise<VerificationResult> {
  const o = limits(options), a = await readInput(left, o), b = await readInput(right, o);
  return compare(await sourcePixels(a, detect(a), o), await sourcePixels(b, detect(b), o));
}
