/** Lossless JPEG XL modular group search. @packageDocumentation */
import { digest } from "./cache.js";
import { compare, width } from "./precision.js";
import type { CodecOptions, DecodedImage, ImageCodec } from "./types.js";

/** The native JPEG XL decoder explicitly rejected a compressed stream. */
export class InvalidJxlStream extends Error {}

/** Explicit options for the JPEG XL modular search. */
export interface JxlGroupOptions {
  /** Index of 128, 256, 512 or 1024 pixels per side, respectively. */
  readonly size: 0 | 1 | 2 | 3;
  /** Native predictor ID (0 through 15) or automatic selection (-1). */
  readonly predictor: number;
  /** Maximum number of palette entries, or the native encoder's default (-1). */
  readonly palette: number;
  /** Disabled (0), enabled (1) or chosen by the encoder (-1). */
  readonly patches: 0 | 1 | -1;
}

/** Largest palette accepted by libjxl's frame settings API. */
const maxPalette = 70913;

/** Count distinct RGBA tuples across rendered frames without quantizing samples.
 * Stop as soon as an additional color cannot change the native setting.
 * @param image - A validated, tightly packed sequence in its trial precision.
 * @param signal - Cancellation request.
 * @returns Unique color count capped at the encoder limit.
 */
export function paletteLimit(image: DecodedImage, signal?: AbortSignal): number {
  const { data } = image;
  const stride = 4 * width(image.bitDepth ?? 8);
  const pixels = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const colors = new Set<number | bigint>();
  for (let offset = 0; offset < data.length; offset += stride) {
    if ((offset & 65535) === 0) signal?.throwIfAborted();
    // A tuple occupies 32, 64 or 128 bits. Preserve all channel bits, even
    // hidden RGB under transparent alpha and signed zero in half floats.
    if (stride === 4) colors.add(pixels.getUint32(offset));
    else if (stride === 8) colors.add(pixels.getBigUint64(offset));
    else colors.add((pixels.getBigUint64(offset) << 64n) | pixels.getBigUint64(offset + 8));
    if (colors.size === maxPalette) break;
  }
  return colors.size;
}

/** Keep the original predictor choices first, then try every remaining native ID. */
const predictors = [0, -1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

/** Enumerate the explicit modular settings for a single representation.
 * @param image - Precision and samples of the current trial.
 * @param signal - Cancellation request.
 * @returns Group options in deterministic tie-breaking order.
 */
function* groupTrials(image: DecodedImage, signal?: AbortSignal): Generator<JxlGroupOptions> {
  // The native float32 path forces the zero predictor and disables palettes
  // to avoid signed overflow. Skip aliases of those same settings.
  const float32 = image.sampleType === "float" && image.bitDepth === 32;
  const palettes = float32 ? [-1] : [2500, -1];
  if (!float32) {
    const limit = paletteLimit(image, signal);
    if (limit > 2500) palettes.push(limit);
  }
  for (const size of [0, 1, 2, 3] as const) {
    for (const palette of palettes) {
      for (const predictor of float32 ? [0] : predictors) {
        for (const patches of [0, 1, -1] as const) {
          yield { size, palette, predictor, patches };
        }
      }
    }
  }
}

/** Compare each distinct modular encoding against its exact input.
 * A rejected stream or a failed round trip eliminates just that candidate.
 * Process failures and resource limits still propagate to the caller.
 * @param image - Exact representation being encoded.
 * @param encode - Encode one combination of modular settings.
 * @param decode - Native JPEG XL decoder used for round-trip verification.
 * @param options - Decoding limits and cancellation.
 * @returns Smallest verified group candidate, if any.
 */
export async function bestJxlGroup(
  image: DecodedImage,
  encode: (group: JxlGroupOptions) => Promise<Uint8Array>,
  decode: ImageCodec["decode"],
  options: CodecOptions,
): Promise<Uint8Array | undefined> {
  let best: Uint8Array | undefined;
  // Automatic patch selection often duplicates a forced setting. Store
  // only fingerprints so memory use stays bounded for large sequences.
  const seen = new Set<string>();
  for (const group of groupTrials(image, options.signal)) {
    options.signal?.throwIfAborted();
    const bytes = await encode(group);
    options.signal?.throwIfAborted();
    const hash = digest(bytes);
    if (seen.has(hash)) continue;
    seen.add(hash);
    let decoded: DecodedImage;
    try {
      decoded = await decode(bytes, options);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof InvalidJxlStream) continue;
      throw error;
    }
    options.signal?.throwIfAborted();
    if (!compare(image, decoded).identical) continue;
    if (!best || bytes.length < best.length) best = bytes;
  }
  return best;
}
