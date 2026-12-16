#!/usr/bin/env node
/** RasterRank command-line interface. @packageDocumentation */
import { argv, env } from "node:process";
import process from "node:process";
import { appendFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  clearCache,
  type DirectoryOptions,
  type Effort,
  formatReport,
  formats,
  getAvailableCodecs,
  type NativeFormat,
  optimizeDirectory,
  rank,
  type Report,
} from "./index.js";

/** Command reference shown by --help. */
const help = `RasterRank • pixel-verified lossless image ranking
  rasterrank <optimize|rank|analyze|benchmark> <path> [flags]
  rasterrank doctor
  rasterrank cache clear [--cache directory]

--output <directory>     Default: ./rasterrank-output
--mode smallest|compatible|all
--formats webp,avif,jxl,png
--baseline png|jpeg|webp|avif|jxl
--effort fast|balanced|high|maximum|exhaustive
--cache <directory>     Opt into persistent caching
--concurrency <jobs>    Directory workers (auto by default)
--memory <MiB>          Estimated memory budget
--timeout <ms>          Deadline per codec invocation
--exclude <glob>        Repeatable relative path pattern
--metadata essential|preserve|strip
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
      memory: { type: "string" },
      concurrency: { type: "string" },
      metadata: { type: "string" },
      timeout: { type: "string" },
      exclude: { type: "string", multiple: true },
      summary: { type: "boolean" },
      strict: { type: "boolean" },
      "dry-run": { type: "boolean" },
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
  if (command === "cache" && input === "clear") {
    await clearCache(v.cache);
    return;
  }
  if (!input || extra || !["optimize", "rank", "analyze", "benchmark"].includes(command)) {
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
    formats: v.formats?.split(",").map((f) => choice<NativeFormat>(f, formats)) ?? formats,
    ...(v.baseline ? { baseline: choice(v.baseline, [...formats, "jpeg"] as const) } : {}),
    effort: choice<Effort>(v.effort ?? "balanced", [
      "fast",
      "balanced",
      "high",
      "maximum",
      "exhaustive",
    ]),
    metadata: choice(v.metadata ?? "essential", ["essential", "strip", "preserve"]),
    strict: v.strict ?? false,
    cache: v.cache ?? false,
    exclude: v.exclude ?? [],
    concurrency: v.concurrency ? Number(v.concurrency) : "auto",
    memoryLimitMB: Number(v.memory ?? 512),
    timeoutMs: Number(v.timeout ?? 60000),
  };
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
