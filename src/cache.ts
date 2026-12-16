/** Store encoded candidates by content hash and check cache integrity.
 * @packageDocumentation
 */
import { createHash, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ImageCodec, Options, SamplePrecision } from "./types.js";

/** Cache schema includes the search schedule and native bridge revision. */
const version = "rasterrank-1.0.0-v1";
/** Compute a portable content signature.
 * @param bytes - Data to store or fingerprint.
 * @returns Lowercase hexadecimal SHA-256.
 */
export function digest(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}
/** Resolve a dedicated cache subfolder without claiming ownership of its parent.
 * @param cache - Requested cache location.
 * @returns Absolute directory reserved for cached candidates.
 */
export function cacheDir(cache: Options["cache"]): string {
  return resolve(typeof cache === "string" ? cache : ".rasterrank", "rasterrank-v1");
}
/** Construct a key independent of the source path or other requested formats.
 * @param hash - SHA-256 of the source.
 * @param codec - Encoder and decoder implementation.
 * @param plan - Ordered compatible trials after applying capability and resource limits.
 * @param o - Limits and behavior for this request.
 * @returns Path for this codec and source.
 */
export function cacheFile(
  hash: string,
  codec: ImageCodec,
  plan: readonly SamplePrecision[],
  o: Options,
): string {
  return join(
    cacheDir(o.cache),
    digest(
      JSON.stringify([
        version,
        hash,
        codec.name,
        codec.version,
        plan.map(({ bitDepth, sampleType }) => [sampleType, bitDepth]),
        o.effort ?? "balanced",
        o.metadata ?? "essential",
        o.jpegRecompression ?? true,
      ]),
    ) + ".bin",
  );
}
/** Read an integrity-checked candidate. Callers must still verify its decoded pixels.
 * @param file - Absolute file path.
 * @param limit - Maximum acceptable payload in bytes.
 * @returns Candidate bytes or undefined on a miss.
 */
export async function cached(file: string, limit: number): Promise<Buffer | undefined> {
  try {
    if ((await stat(file)).size > limit + 64) return;
    const bytes = await readFile(file);
    const payload = bytes.subarray(64);
    return digest(payload) === bytes.toString("ascii", 0, 64) ? payload : undefined;
  } catch {
    return undefined;
  }
}
/** Write complete entries atomically so parallel builds can share the cache.
 * @param file - Absolute file path.
 * @param bytes - Data to store or fingerprint.
 */
export async function remember(file: string, bytes: Uint8Array): Promise<void> {
  const temporary = file + "." + randomUUID() + ".tmp";
  await mkdir(resolve(file, ".."), { recursive: true });
  try {
    await writeFile(temporary, Buffer.concat([Buffer.from(digest(bytes)), bytes]), { flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
/** Clear only RasterRank's versioned cache subdirectory.
 * @param directory - Cache parent, defaulting to .rasterrank.
 */
export async function clearCache(directory?: string): Promise<void> {
  await rm(cacheDir(directory), { recursive: true, force: true });
}
