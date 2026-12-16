/** Native codecs and public adapter types. @packageDocumentation */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { arch, env, platform } from "node:process";
import { Buffer } from "node:buffer";
import {
  type CodecInfo,
  type CodecOptions,
  type DecodedImage,
  type Effort,
  formats,
  type ImageCodec,
  type ImageFormat,
  type NativeFormat,
} from "./types.js";
export type { CodecInfo, CodecOptions, DecodedImage, ImageCodec } from "./types.js";

/** Signals a well-formed image outside the supported color, depth or animation subset. */
export class UnsupportedImageError extends Error {
  /** Stable error classification. */
  override readonly name: string = "UnsupportedImageError";
}
/** Locate a developer override, local build or the matching optional npm package.
 * @returns Absolute helper path.
 */
function executable(): string {
  const explicit = env["RASTERRANK_BINARY"];
  if (explicit) return resolve(explicit);
  const exe = "rasterrank-codec" + (platform === "win32" ? ".exe" : "");
  for (const prefix of ["../build/Release/", "../build/"]) {
    const local = fileURLToPath(new URL(prefix + exe, import.meta.url));
    if (existsSync(local)) return local;
  }
  const dependency = "rasterrank-" + platform + "-" + arch;
  try {
    return createRequire(import.meta.url).resolve(dependency + "/bin/" + exe);
  } catch {
    throw new Error(
      "Missing " + dependency +
        ". Install optional dependencies, run npm run build:native from source, or set RASTERRANK_BINARY.",
    );
  }
}
/** Run the helper with byte pipes, bounded output and no shell.
 * @param args - Native command arguments.
 * @param input - Bytes to process.
 * @param limit - Maximum acceptable payload in bytes.
 * @param timeout - Invocation deadline in milliseconds.
 * @param signal - Cancellation request.
 * @returns The helper’s binary response.
 */
async function invoke(
  args: string[],
  input: Uint8Array,
  limit: number,
  timeout: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const child = spawn(executable(), args, {
    windowsHide: true,
    stdio: "pipe",
    ...(signal ? { signal } : {}),
  });
  return await new Promise<Buffer>((ok, fail) => {
    const chunks: Buffer[] = [];
    let length = 0, error = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(new Error("Native codec timeout"));
    }, timeout);
    child.once("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    child.stderr.on("data", (b: Buffer) => {
      if (error.length < 2048) error += b.toString();
    });
    child.stdout.on("data", (b: Buffer) => {
      length += b.length;
      if (length > limit) {
        child.kill("SIGKILL");
        fail(new Error("Native output exceeds memory limit"));
      } else chunks.push(b);
    });
    child.once("close", (status, reason) => {
      clearTimeout(timer);
      if (status === 0) ok(Buffer.concat(chunks));
      else if (status === 3) fail(new UnsupportedImageError(error));
      else fail(new Error(error || "Codec exited with " + String(reason ?? status)));
    });
    child.stdin.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code !== "EPIPE") fail(e);
    });
    child.stdin.end(input);
  });
}
/** Memoized version probe shared by concurrent requests for the same executable. */
const probes = new Map<string, Promise<Map<string, string>>>();
/** Read the active binary's build information.
 * @returns Available formats and versions.
 */
async function versions(): Promise<Map<string, string>> {
  const path = executable();
  let probe = probes.get(path);
  if (!probe) {
    probe = invoke(["version"], new Uint8Array(), 8192, 10000).then((b) => {
      const result = new Map<string, string>();
      for (const line of b.toString().trim().split(/\r?\n/)) {
        const at = line.indexOf("=");
        const key = line.slice(0, at);
        let version = line.slice(at + 1);
        const n = Number(version);
        if (key === "webp") version = [n >>> 16, (n >>> 8) & 255, n & 255].join(".");
        if (key === "jxl") {
          version = [Math.floor(n / 1e6), Math.floor(n / 1000) % 1000, n % 1000].join(".");
        }
        result.set(key, version);
      }
      return result;
    });
    probes.set(path, probe);
    void probe.catch(() => probes.delete(path));
  }
  return await probe;
}
/** Detect native implementations without encoding anything.
 * @returns Availability for every built-in output format.
 */
export async function getAvailableCodecs(): Promise<readonly CodecInfo[]> {
  try {
    const info = await versions();
    return formats.map((format) => ({ format, version: info.get(format) ?? null }));
  } catch (e) {
    return formats.map((format) => ({ format, version: null, error: String(e) }));
  }
}
/** Decode using the native implementation, validating dimensions before returning samples.
 * @param format - File format identifier.
 * @param data - Encoded source bytes.
 * @param o - Limits and behavior for this request.
 * @returns The decoded image and its dimensions.
 */
export async function decodeNative(
  format: ImageFormat,
  data: Uint8Array,
  o: CodecOptions,
): Promise<DecodedImage> {
  const raw = await invoke(
    ["decode", format, "0", String(o.maxPixels)],
    data,
    8 + 4 * o.maxPixels,
    o.timeoutMs,
    o.signal,
  );
  const width = raw.readUInt32BE(), height = raw.readUInt32BE(4);
  if (!width || !height || raw.length !== 8 + width * height * 4) {
    throw new Error("Malformed native output");
  }
  return { width, height, data: raw.subarray(8) };
}
/** Codec-specific search settings, including special modular JPEG XL trials. */
const settings: Record<Effort, Record<NativeFormat, number[]>> = {
  fast: { webp: [1], avif: [9], jxl: [3], png: [0] },
  balanced: { webp: [6], avif: [6], jxl: [7], png: [1] },
  high: { webp: [9], avif: [4], jxl: [9], png: [2] },
  maximum: { webp: [9, 6], avif: [3, 6], jxl: [9, 10, 11, 7], png: [2, 3] },
  exhaustive: {
    webp: [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
    avif: [0, 2, 3, 4, 6, 8, 9],
    jxl: [9, 10, 11, 12, 13, 7, 5, 3],
    png: [2, 3, 4, 5, 1, 0],
  },
};
/** Construct an adapter for a native lossless encoder.
 * @param name - Format identifier.
 * @returns Adapter bound to the native implementation.
 */
export async function nativeCodec(name: NativeFormat): Promise<ImageCodec> {
  const version = (await versions()).get(name);
  if (!version) throw new Error("Missing native codec " + name);
  return {
    name,
    extension: name,
    mimeType: "image/" + name,
    version,
    /** The version probe already confirmed availability.
     * @returns Whether the implementation is usable.
     */
    isAvailable() {
      return Promise.resolve(true);
    },
    /** Stream candidates in preset order, one native invocation at a time.
     * @param image - Canonical RGBA8 source.
     * @param opts - Work limits and search preset.
     * @returns One encoding or a stream of candidates.
     */
    async *encode(image, opts) {
      const request = Buffer.allocUnsafe(8 + image.data.length);
      request.writeUInt32BE(image.width);
      request.writeUInt32BE(image.height, 4);
      request.set(image.data, 8);
      for (const level of settings[opts.effort][name]) {
        yield await invoke(
          ["encode", name, String(level), String(opts.maxPixels)],
          request,
          Math.floor(opts.memoryBytes / 3),
          opts.timeoutMs,
          opts.signal,
        );
      }
    },
    decode: (data, opts) => decodeNative(name, data, opts),
  };
}
