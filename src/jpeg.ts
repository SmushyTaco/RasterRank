/** Reversible JPEG XL conversion preserving the original JPEG stream.
 * @packageDocumentation
 */
import { Buffer } from "node:buffer";
import { jpegTransform, UnsupportedImageError } from "./codecs.js";
import { detect, limits, readInput } from "./pixels.js";
import type { ImageInput, Options } from "./types.js";

/** Recover the original JPEG stream embedded in a JPEG XL reconstruction container.
 * @param input - JPEG XL file or bytes produced with reconstruction data.
 * @param options - Resource and cancellation limits.
 * @returns The restored JPEG, including its original metadata.
 * @throws If the input lacks usable reconstruction data.
 */
export async function reconstructJpeg(
  input: ImageInput,
  options: Options = {},
): Promise<Uint8Array> {
  const opts = limits(options), bytes = await readInput(input, opts);
  if (detect(bytes) !== "jxl") throw new UnsupportedImageError("Expected JPEG XL input");
  return await jpegTransform("reconstruct", bytes, opts);
}
/** Compress an existing JPEG's coefficients into JPEG XL and verify exact reconstruction.
 * @remarks The output preserves the original metadata. Different JPEG and JPEG XL decoders may
 * round samples differently. Ranking separately enforces pixel equality.
 * @param input - Supported JPEG file path or encoded bytes.
 * @param options - Effort, cancellation and memory limits. Stripping metadata would break recovery.
 * @returns A JPEG XL file that restores the source byte for byte, even when larger than the input.
 * @throws If the JPEG cannot be reversibly encoded.
 * @example
 * ```ts
 * import { recompressJpeg, reconstructJpeg } from "@rasterrank/core";
 * const encoded = await recompressJpeg("photo.jpg");
 * const original = await reconstructJpeg(encoded);
 * ```
 */
export async function recompressJpeg(
  input: ImageInput,
  options: Options = {},
): Promise<Uint8Array> {
  const opts = limits(options), bytes = await readInput(input, opts);
  if (options.metadata === "strip") {
    throw new Error("Reversible JPEG compression requires metadata");
  }
  if (detect(bytes) !== "jpeg") throw new UnsupportedImageError("Expected JPEG input");
  const output = await jpegTransform("transcode", bytes, opts);
  const restored = await jpegTransform("reconstruct", output, opts);
  if (!Buffer.from(restored).equals(bytes)) throw new Error("JPEG reconstruction mismatch");
  return output;
}
