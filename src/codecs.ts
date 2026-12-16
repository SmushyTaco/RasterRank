/** Native codecs and public adapter types. @packageDocumentation */
import {
  analyzePrecision,
  precision,
  precisionPlan,
  rawLimit,
  representations,
  srgb,
  width as sampleWidth,
} from "./precision.js";
import { bestJxlGroup, InvalidJxlStream, type JxlGroupOptions } from "./jxl.js";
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
  type ColorInfo,
  type DecodedImage,
  type Effort,
  formats,
  type ImageCodec,
  type ImageFormat,
  type NativeFormat,
  type SamplePrecision,
} from "./types.js";
export type {
  CodecInfo,
  CodecOptions,
  DecodedImage,
  ImageCodec,
  SamplePrecision,
} from "./types.js";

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
  const dependency = "@rasterrank/" + platform + "-" + arch;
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
      else if (status === 4 && args[0] === "decode" && args[1] === "jxl") {
        fail(new InvalidJxlStream(error));
      } else fail(new Error(error || "Codec exited with " + String(reason ?? status)));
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
/** Build an immutable list of unsigned channel layouts.
 * @param depths - Supported significant bit counts.
 * @returns Validated unsigned capabilities.
 */
function unsigned(depths: readonly number[]): readonly SamplePrecision[] {
  return Object.freeze(depths.map((bitDepth) => precision({ bitDepth })));
}
/** Logical precisions accepted by each native encoder, including PNG significant bits. */
const supported: Readonly<Record<NativeFormat, readonly SamplePrecision[]>> = {
  webp: unsigned([8]),
  avif: unsigned([8, 10, 12]),
  png: unsigned(Array.from({ length: 16 }, (_, i) => i + 1)),
  jxl: Object.freeze([
    ...unsigned(Array.from({ length: 24 }, (_, i) => i + 1)),
    precision({ sampleType: "float", bitDepth: 16 }),
    precision({ sampleType: "float", bitDepth: 32 }),
  ]),
};
/** Preview the lossless precision trials for an encoder without starting any encodes.
 * @param image - Source samples, including every frame and the optional poster.
 * @param codec - Encoder whose input capabilities constrain the search.
 * @param options - Effort preset and resource limits.
 * @returns The exact layouts in trial order, before native encoding and verification.
 */
export function selectPrecisions(
  image: DecodedImage,
  codec: ImageCodec,
  options: CodecOptions,
): readonly SamplePrecision[] {
  return Object.freeze(
    precisionPlan(image, codec, options, analyzePrecision(image, options.signal)),
  );
}
/** Detect native implementations without encoding anything.
 * @returns Availability for every built-in output format.
 */
export async function getAvailableCodecs(): Promise<readonly CodecInfo[]> {
  try {
    const info = await versions();
    return formats.map((format) => ({
      format,
      supportedPrecisions: supported[format],
      version: info.get(format) ?? null,
    }));
  } catch (e) {
    return formats.map((format) => ({
      format,
      supportedPrecisions: supported[format],
      version: null,
      error: String(e),
    }));
  }
}
/** Read the color part of the wire header without reinterpreting integer samples.
 * @param raw - Native protocol header.
 * @returns Immutable color information shared across all frames.
 */
function readColor(raw: Buffer): ColorInfo {
  const primaries = raw.readUInt32BE(32),
    transfer = raw.readUInt32BE(36),
    maxCLL = raw.readUInt32BE(40),
    maxFALL = raw.readUInt32BE(44);
  if (
    (primaries !== 1 && primaries !== 9 && primaries !== 12) ||
    (transfer !== 1 && transfer !== 8 && transfer !== 13 && transfer !== 16 && transfer !== 18)
  ) throw new Error("Unknown native color encoding");
  const intensityTarget = raw.readFloatBE(48),
    minNits = raw.readFloatBE(52),
    relativeToMaxDisplay = !!raw.readUInt32BE(56),
    linearBelow = raw.readFloatBE(60);
  const toneMapping = intensityTarget || minNits || relativeToMaxDisplay || linearBelow
    ? Object.freeze({ intensityTarget, minNits, relativeToMaxDisplay, linearBelow })
    : undefined;
  return Object.freeze({
    primaries,
    transfer,
    ...(maxCLL ? { maxCLL } : {}),
    ...(maxFALL ? { maxFALL } : {}),
    ...(raw.readUInt32BE(64) === 24 ? { masteringDisplay: raw.toString("hex", 68, 92) } : {}),
    ...(toneMapping ? { toneMapping } : {}),
  });
}
/** Fixed header length before frame delays and optional profile bytes. */
const headerSize = 92;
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
    ["decode", format, "0", String(o.maxPixels), String(rawLimit(o))],
    data,
    headerSize + 8 * 65535 + 4194304 + rawLimit(o),
    o.timeoutMs,
    o.signal,
  );
  const width = raw.readUInt32BE(),
    height = raw.readUInt32BE(4),
    count = raw.readUInt32BE(8),
    plays = raw.readUInt32BE(12),
    profile = raw.readUInt32BE(16);
  const poster = raw.readUInt32BE(20);
  const bitDepth = raw.readUInt32BE(24), exponent = raw.readUInt32BE(28);
  const spec = precision({ bitDepth, sampleType: exponent ? "float" : "uint" });
  if (exponent && exponent !== (bitDepth === 16 ? 5 : 8)) {
    throw new Error("Malformed native precision");
  }
  const stride = 4 * sampleWidth(bitDepth);
  const header = headerSize + count * 8;
  const area = width * height * Math.max(1, count);
  if (
    !area || area > o.maxPixels || count > 65535 || profile > 4194304 ||
    poster > 1 || (poster && !count) || area + poster * width * height > o.maxPixels ||
    raw.length !== header + profile + (area + poster * width * height) * stride
  ) throw new Error("Malformed native output");
  const delays = Object.freeze(Array.from({ length: count }, (_, i) => {
    const numerator = raw.readUInt32BE(headerSize + i * 8),
      denominator = raw.readUInt32BE(headerSize + 4 + i * 8);
    if (!denominator) throw new Error("Invalid animation clock");
    return Object.freeze({ numerator, denominator });
  }));
  return {
    width,
    height,
    ...spec,
    color: readColor(raw),
    data: raw.subarray(header + profile, header + profile + area * stride),
    ...(poster ? { poster: raw.subarray(header + profile + area * stride) } : {}),
    ...(profile ? { icc: raw.subarray(header, header + profile) } : {}),
    ...(count ? { animation: Object.freeze({ plays, delays }) } : {}),
  };
}
/** Serialize all rendered frames and their playback information for native encoding.
 * @param image - Source sequence with optional RGB profile.
 * @returns Bounded native request payload.
 */
function serialize(image: DecodedImage): Buffer {
  const spec = precision(image),
    stride = 4 * sampleWidth(spec.bitDepth),
    color = image.color ?? srgb,
    tone = color.toneMapping;
  const delays = image.animation?.delays ?? [];
  const profile = image.icc?.length ?? 0;
  if (
    delays.length > 65535 || profile > 4194304 || (image.animation && !delays.length) ||
    image.width * image.height * stride * Math.max(1, delays.length) !== image.data.length
  ) throw new Error("Invalid sequence layout");
  if (
    image.poster &&
    (!image.animation || image.poster.length !== image.width * image.height * stride)
  ) throw new Error("Invalid poster");
  const header = headerSize + 8 * delays.length;
  const request = Buffer.allocUnsafe(
    header + profile + image.data.length + (image.poster?.length ?? 0),
  );
  request.writeUInt32BE(image.width);
  request.writeUInt32BE(image.height, 4);
  request.writeUInt32BE(delays.length, 8);
  request.writeUInt32BE(image.animation?.plays ?? 1, 12);
  request.writeUInt32BE(profile, 16);
  request.writeUInt32BE(image.poster ? 1 : 0, 20);
  request.writeUInt32BE(spec.bitDepth, 24);
  request.writeUInt32BE(spec.sampleType === "uint" ? 0 : spec.bitDepth === 16 ? 5 : 8, 28);
  request.writeUInt32BE(color.primaries, 32);
  request.writeUInt32BE(color.transfer, 36);
  request.writeUInt32BE(color.maxCLL ?? 0, 40);
  request.writeUInt32BE(color.maxFALL ?? 0, 44);
  request.writeFloatBE(tone?.intensityTarget ?? 0, 48);
  request.writeFloatBE(tone?.minNits ?? 0, 52);
  request.writeUInt32BE(tone?.relativeToMaxDisplay ? 1 : 0, 56);
  request.writeFloatBE(tone?.linearBelow ?? 0, 60);
  request.fill(0, 64, headerSize);
  if (color.masteringDisplay !== undefined) {
    if (!/^[a-f0-9]{48}$/.test(color.masteringDisplay)) {
      throw new Error("Invalid mastering display");
    }
    request.writeUInt32BE(24, 64);
    request.write(color.masteringDisplay, 68, "hex");
  }
  for (const [i, d] of delays.entries()) {
    request.writeUInt32BE(d.numerator, headerSize + 8 * i);
    request.writeUInt32BE(d.denominator, headerSize + 4 + 8 * i);
  }
  if (image.icc) request.set(image.icc, header);
  request.set(image.data, header + profile);
  if (image.poster) request.set(image.poster, header + profile + image.data.length);
  return request;
}
/** Run the native JPEG coefficient transcoder or restore a JPEG file.
 * @param action - Direction of the reversible operation.
 * @param data - Original JPEG or reversible JPEG XL bytes.
 * @param options - Work and memory limits.
 * @returns Bytes emitted by libjxl.
 */
export async function jpegTransform(
  action: "transcode" | "reconstruct",
  data: Uint8Array,
  options: CodecOptions,
): Promise<Uint8Array> {
  const effort = settings[options.effort].jxl[0] ?? 7;
  const bound = Math.min(1073741824, Math.floor(options.memoryBytes / 3));
  return await invoke(
    [
      action,
      "jxl",
      String(action === "transcode" ? effort : bound),
      String(options.maxPixels),
      String(rawLimit(options)),
    ],
    data,
    bound,
    options.timeoutMs,
    options.signal,
  );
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
    jxl: [9, 10, 7, 5, 3],
    png: [2, 3, 4, 5, 1, 0],
  },
};
/** Construct an adapter for a native lossless encoder.
 * @param name - Format identifier.
 * @returns Adapter bound to the native implementation.
 */
export async function nativeCodec(name: NativeFormat | "apng"): Promise<ImageCodec> {
  const id = name === "apng" ? "png" : name;
  const version = (await versions()).get(id);
  if (!version) throw new Error("Missing native codec " + name);
  const adapter: ImageCodec = {
    name,
    supportedPrecisions: supported[id],
    extension: name,
    mimeType: "image/" + name,
    version,
    /** The version probe already confirmed availability.
     * @returns Whether the implementation is usable.
     */
    isAvailable() {
      return Promise.resolve(true);
    },
    /** Stream candidates in preset order. Exhaustive JPEG XL also yields
     * the smallest verified modular group candidate per precision.
     * @param image - Canonical RGBA samples at the declared precision.
     * @param opts - Work limits and search preset.
     * @returns One encoding or a stream of candidates.
     */
    async *encode(image, opts) {
      if (name === "apng" && !image.animation) {
        throw new UnsupportedImageError("APNG requires animation");
      }
      const variants = opts.fixedPrecision
        ? [image]
        : representations(image, selectPrecisions(image, adapter, opts), opts.signal);
      for (const variant of variants) {
        opts.signal?.throwIfAborted();
        if (variant.data.length + (variant.poster?.length ?? 0) > rawLimit(opts)) {
          throw new RangeError("Decoded byte limit exceeded");
        }
        const request = serialize(variant);
        const encode = (level: number, group?: JxlGroupOptions) => {
          const args = [
            "encode",
            name,
            String(level),
            String(opts.maxPixels),
            String(rawLimit(opts)),
          ];
          if (group) {
            args.push(
              String(group.size),
              String(group.predictor),
              String(group.patches),
              String(group.palette),
            );
          }
          return invoke(
            args,
            request,
            Math.floor(opts.memoryBytes / 3),
            opts.timeoutMs,
            opts.signal,
          );
        };
        for (const level of settings[opts.effort][id]) yield await encode(level);
        if (name === "jxl" && opts.effort === "exhaustive") {
          // Ranking checks the group winner again against the original precision.
          const best = await bestJxlGroup(
            variant,
            (group) => encode(11, group),
            adapter.decode,
            opts,
          );
          if (best) yield best;
        }
      }
    },
    decode: (data, opts) => decodeNative(name, data, opts),
  };
  return adapter;
}
