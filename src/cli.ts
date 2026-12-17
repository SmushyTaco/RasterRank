#!/usr/bin/env node
/** RasterRank command-line interface. @packageDocumentation */
import { argv, env } from "node:process";
import process from "node:process";
import { appendFile, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { saveBytes } from "./core.js";
import { recompressJpeg, reconstructJpeg } from "./jpeg.js";
import { parseArgs } from "node:util";
import {
  type CacheOptions,
  createCache,
  type DirectoryOptions,
  type Effort,
  formatReport,
  formats,
  getAvailableCodecs,
  optimizeDirectory,
  rank,
  type Report,
} from "./index.js";

/** Command reference shown by --help. */
const help = `RasterRank • pixel-verified lossless image ranking
  rasterrank <optimize|rank|analyze|benchmark> <path> [flags]
  rasterrank recompress-jpeg <photo.jpg> [--output directory]
  rasterrank reconstruct-jpeg <photo.jxl> [--output directory]
  rasterrank doctor
  rasterrank cache <stats|verify|clear|prune> [--cache directory] [--dry-run]
  rasterrank cache <import|export> --seed <directory> [--cache directory]

--output <directory>     Default: ./rasterrank-output
--mode smallest|compatible|all
--formats webp,avif,jxl,png,apng   PNG selects APNG for animations
--baseline png|apng|gif|jpeg|webp|avif|jxl
--effort fast|balanced|high|maximum|exhaustive
--cache <directory>     Opt into persistent caching
--cleanup unused|expired|false   Complete build policy (default unused)
--max-age-ms <ms>       Expiration age since write (default 30 days)
--project <name>        Stable owner in a shared cache
--seed <directory>      Portable cache (read-only unless updated)
--update-seed           Refresh seed on a successful directory build
--concurrency <jobs>    Directory workers (auto by default)
--memory <MiB>          Estimated memory budget
--timeout <ms>          Deadline per codec invocation
--exclude <glob>        Repeatable relative path pattern
--metadata essential|preserve|strip
--no-jpeg-recompression  Skip the reversible JPEG XL trial in rankings
--report text|json|markdown
--summary               Append to GITHUB_STEP_SUMMARY
--strict                Fail instead of skipping a candidate
--dry-run               Do not write output files`;
/** Parse a finite set of command-line choices without unchecked casts.
 * @param value - User-specified value.
 * @param values - Supported choices.
 * @returns The validated choice.
 */
function choice<T extends string>(value: string, values: readonly T[]): T {
  const found = values.find((v) => v === value);
  if (!found) throw new Error("Expected one of " + values.join(", ") + ", received " + value);
  return found;
}
/** Rank a single file and return the same report structure as the directory runner.
 * @param options - Settings for this operation.
 * @returns A single-entry batch report.
 */
async function single(options: DirectoryOptions): Promise<Report> {
  const start = performance.now(), results = await rank(options.input, options);
  const first = results[0];
  if (!first) throw new Error("No candidates");
  const output = options.outputMode === "all"
    ? results
    : options.outputMode === "compatible"
    ? results.fallbacks(options.baseline ? { baseline: options.baseline } : {})
    : [first];
  const candidates = [];
  for (const item of results) {
    const file = !options.dryRun && output.includes(item)
      ? await item.save(options.output)
      : undefined;
    candidates.push({
      format: item.format,
      size: item.size,
      cached: item.cached,
      bitDepth: item.bitDepth,
      sampleType: item.sampleType,
      frameCount: item.frameCount,
      jpegReconstructible: item.jpegReconstructible,
      ...(file ? { path: file } : {}),
    });
  }
  const outputBytes = output.reduce((n, i) => n + i.size, 0);
  return {
    files: [{
      source: basename(options.input),
      originalSize: first.originalSize,
      size: first.size,
      winner: first.format,
      candidates,
      outputBytes,
      warnings: results.warnings,
    }],
    originalBytes: first.originalSize,
    optimizedBytes: first.size,
    bytesSaved: first.bytesSaved,
    outputBytes,
    durationMs: performance.now() - start,
  };
}
/** Parse options, execute a subcommand and write its report.
 */
async function main(): Promise<void> {
  const { values: v, positionals: [command, input, extra] } = parseArgs({
    args: argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      output: { type: "string", short: "o" },
      formats: { type: "string" },
      mode: { type: "string" },
      effort: { type: "string" },
      baseline: { type: "string" },
      report: { type: "string" },
      cache: { type: "string" },
      cleanup: { type: "string" },
      "max-age-ms": { type: "string" },
      project: { type: "string" },
      seed: { type: "string" },
      "update-seed": { type: "boolean" },
      memory: { type: "string" },
      concurrency: { type: "string" },
      metadata: { type: "string" },
      timeout: { type: "string" },
      exclude: { type: "string", multiple: true },
      summary: { type: "boolean" },
      strict: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "no-jpeg-recompression": { type: "boolean" },
    },
  });
  if (v.help || !command) {
    console.log(help);
    return;
  }
  if (command === "doctor") {
    const info = await getAvailableCodecs();
    console.log(JSON.stringify(info, null, 2));
    if (info.some((i) => !i.version)) process.exitCode = 1;
    return;
  }
  const policy = choice(v.cleanup ?? "unused", ["unused", "expired", "false"] as const);
  const cache: CacheOptions = {
    cleanup: policy === "false" ? false : policy,
    ...(v.cache !== undefined ? { directory: v.cache } : {}),
    ...(v.seed !== undefined ? { seedDirectory: v.seed } : {}),
    ...(v.project !== undefined ? { project: v.project } : {}),
    ...(v["max-age-ms"] !== undefined ? { maxAgeMs: Number(v["max-age-ms"]) } : {}),
    updateSeed: v["update-seed"] ?? false,
  };
  if (command === "cache") {
    if (extra || !input) throw new Error(help);
    const handle = createCache(cache);
    const dryRun = v["dry-run"] ?? false;
    if (dryRun && (input === "import" || input === "export")) {
      throw new Error("Dry run is only available for pruning and clearing");
    }
    let result;
    switch (input) {
      case "stats":
        result = await handle.stats();
        break;
      case "verify":
        result = await handle.verify();
        if (result.invalid.length) process.exitCode = 1;
        break;
      case "prune":
        result = await handle.prune({ dryRun });
        break;
      case "clear":
        result = dryRun ? await handle.stats() : await handle.clear();
        break;
      case "import":
        result = await handle.import();
        break;
      case "export":
        result = await handle.export();
        break;
      default:
        throw new Error(help);
    }
    console.log(JSON.stringify({ ...result, dryRun }, null, 2));
    return;
  }
  if (
    !input || extra ||
    !["optimize", "rank", "analyze", "benchmark", "recompress-jpeg", "reconstruct-jpeg"].includes(
      command,
    )
  ) {
    throw new Error(help);
  }
  const options: DirectoryOptions = {
    input,
    output: resolve(v.output ?? "rasterrank-output"),
    dryRun: !!v["dry-run"] || command === "analyze" || command === "benchmark",
    outputMode: choice(v.mode ?? (command === "optimize" ? "smallest" : "all"), [
      "smallest",
      "compatible",
      "all",
    ]),
    formats: v.formats?.split(",").map((f) => choice(f, [...formats, "apng"] as const)) ?? formats,
    ...(v.baseline
      ? { baseline: choice(v.baseline, [...formats, "apng", "gif", "jpeg"] as const) }
      : {}),
    effort: choice<Effort>(v.effort ?? "balanced", [
      "fast",
      "balanced",
      "high",
      "maximum",
      "exhaustive",
    ]),
    metadata: choice(v.metadata ?? "essential", ["essential", "strip", "preserve"]),
    jpegRecompression: !v["no-jpeg-recompression"],
    strict: v.strict ?? false,
    cache: v.cache !== undefined || v.seed !== undefined || v["update-seed"] ? cache : false,
    exclude: v.exclude ?? [],
    concurrency: v.concurrency ? Number(v.concurrency) : "auto",
    memoryLimitMB: Number(v.memory ?? 512),
    timeoutMs: Number(v.timeout ?? 60000),
  };
  if (command === "recompress-jpeg" || command === "reconstruct-jpeg") {
    const restore = command === "reconstruct-jpeg";
    const data = await (restore ? reconstructJpeg : recompressJpeg)(input, options);
    const output = resolve(
      options.output,
      basename(input, extname(input)) + (restore ? ".jpg" : ".jxl"),
    );
    if (!options.dryRun) await saveBytes(output, data);
    console.log(JSON.stringify({ bytes: data.length, ...(options.dryRun ? {} : { output }) }));
    return;
  }
  const style = choice(v.report ?? "text", ["text", "json", "markdown"]);
  const report = (await stat(input)).isDirectory()
    ? await optimizeDirectory(options)
    : await single(options);
  console.log(formatReport(report, style));
  if (v.summary && env["GITHUB_STEP_SUMMARY"]) {
    await appendFile(env["GITHUB_STEP_SUMMARY"], formatReport(report, "markdown") + "\n");
  }
}
main().catch((error: unknown) => {
  console.error(String(error));
  process.exitCode = 1;
});
