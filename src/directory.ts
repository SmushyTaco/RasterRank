/** Process directory trees with bounded concurrency and generate size reports.
 * @packageDocumentation
 */
import { managed } from "./management.js";
import { availableParallelism } from "node:os";
import { mkdir, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { rank, saveBytes } from "./core.js";
import { UnsupportedImageError } from "./codecs.js";
import { limits, readInput } from "./pixels.js";
import type { CandidateSummary, DirectoryOptions, FileReport, Report } from "./types.js";

/** Apply a relative glob to a slash-separated path. Supports double star, star and question mark.
 * @param path - File path to inspect.
 * @param patterns - Exclusion patterns.
 * @returns Whether any pattern matched.
 */
export function excluded(path: string, patterns: readonly string[] = []): boolean {
  return patterns.some((glob) => {
    const parts = glob.split(/(\*\*\/|\*\*|\*|\?)/g);
    const pattern = parts.map((s) =>
      s === "**/"
        ? "(?:.*/)?"
        : s === "**"
        ? ".*"
        : s === "*"
        ? "[^/]*"
        : s === "?"
        ? "[^/]"
        : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    ).join("");
    return new RegExp("^" + pattern + "$", "u").test(path);
  });
}
/** Determine whether a resolved filename lies within a given directory.
 * @param root - Absolute directory root.
 * @param file - Absolute file path.
 * @returns Whether the file is under the root.
 */
export function inside(root: string, file: string): boolean {
  const rel = relative(root, file);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
/** Collect regular files in stable order, ignoring links and generated folders.
 * @param root - Absolute directory root.
 * @param recursive - Whether to descend into directories.
 * @param pattern - File name selector.
 * @param exclude - Paths to skip.
 * @returns Sorted regular file paths.
 */
export async function walk(
  root: string,
  recursive: boolean,
  pattern: RegExp,
  exclude: readonly string[] = [],
): Promise<string[]> {
  const files: string[] = [];
  /** Visit one subtree without following symlinks.
   * @param dir - Current directory.
   */
  async function visit(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (excluded(relative(root, file).split(sep).join("/"), exclude)) continue;
      if (
        entry.isDirectory() && recursive &&
        !["node_modules", ".git", ".rasterrank"].includes(entry.name)
      ) await visit(file);
      if (entry.isFile() && pattern.test(entry.name)) files.push(file);
    }
  }
  await visit(root);
  return files.sort();
}
/** Apply a task with bounded concurrency and ordered results.
 * @param files - Input paths.
 * @param count - Maximum active tasks.
 * @param task - Operation to apply to each path.
 * @returns Results in original input order.
 */
async function parallel<T>(
  files: readonly string[],
  count: number,
  task: (f: string) => Promise<T>,
): Promise<T[]> {
  let next = 0;
  const results: T[] = [];
  /** Consume jobs from the shared cursor.
   */
  async function run(): Promise<void> {
    while (next < files.length) {
      const index = next++, file = files[index];
      if (file !== undefined) results[index] = await task(file);
    }
  }
  await Promise.all(Array.from({ length: Math.min(files.length, count) }, run));
  return results;
}
/** Analyze a folder while retaining only compact statistics between jobs.
 * @param o - Limits and behavior for this request.
 * @param mode - Which representations to emit.
 * @returns Per-file and aggregate sizes.
 */
async function processDirectory(
  o: DirectoryOptions,
  mode: "all" | "compatible" | "smallest",
): Promise<Report> {
  const start = performance.now();
  const root = await realpath(o.input), out = resolve(o.output);
  if (!o.dryRun && (inside(root, out) || inside(out, root))) {
    throw new Error("Use separate input and output directories");
  }
  const { memoryBytes } = limits(o);
  const jobs = o.concurrency === undefined || o.concurrency === "auto"
    ? Math.min(4, availableParallelism())
    : o.concurrency;
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new RangeError("Invalid concurrency");
  const count = Math.min(jobs, Math.max(1, Math.floor(memoryBytes / (256 * 1024 * 1024))));
  const options = {
    ...o,
    memoryLimitMB: Math.floor(memoryBytes / 1048576 / count),
    includeOriginal: true,
  };
  const paths = await walk(
    root,
    o.recursive ?? true,
    /\.(png|jpe?g|webp|avif|jxl|gif|apng|tiff?|bmp|heic)$/i,
    o.exclude,
  );
  const files = await parallel(paths, count, async (path): Promise<FileReport> => {
    const source = relative(root, path).split(sep).join("/");
    const target = resolve(out, dirname(source));
    if (!o.dryRun) {
      await mkdir(target, { recursive: true });
      const outputRoot = await realpath(out);
      if (inside(root, outputRoot) || !inside(outputRoot, await realpath(target))) {
        throw new Error("Unsafe output directory");
      }
    }
    try {
      const results = await rank(path, options);
      const best = results[0];
      if (!best) throw new Error("No results");
      const kept = mode === "all"
        ? results
        : mode === "smallest"
        ? [best]
        : results.fallbacks(o.baseline ? { baseline: o.baseline } : {});
      const candidates: CandidateSummary[] = [];
      for (const item of results) {
        let written: string | undefined;
        if (!o.dryRun && kept.includes(item)) {
          const filename = basename(path);
          const suffix = extname(filename).slice(1).toLowerCase();
          const stem = basename(filename, extname(filename));
          const name = item.isOriginal ? filename : stem + "." + suffix + "." + item.extension;
          written = await saveBytes(join(target, name), item.data);
        }
        candidates.push({
          format: item.format,
          size: item.size,
          cached: item.cached,
          bitDepth: item.bitDepth,
          sampleType: item.sampleType,
          frameCount: item.frameCount,
          jpegReconstructible: item.jpegReconstructible,
          ...(written ? { path: written } : {}),
        });
      }
      return {
        source,
        originalSize: best.originalSize,
        winner: best.format,
        size: best.size,
        candidates,
        warnings: results.warnings,
        outputBytes: kept.reduce((sum, v) => sum + v.size, 0),
      };
    } catch (e) {
      if (!(e instanceof UnsupportedImageError)) throw e;
      const { size } = await stat(path);
      if (!o.dryRun) {
        await saveBytes(join(target, basename(path)), await readInput(path, limits(options)));
      }
      return {
        source,
        originalSize: size,
        size,
        winner: "original",
        candidates: [],
        warnings: [e.message],
        outputBytes: size,
      };
    }
  });
  const originalBytes = files.reduce((n, r) => n + r.originalSize, 0),
    optimizedBytes = files.reduce((n, r) => n + r.size, 0);
  return {
    files,
    originalBytes,
    optimizedBytes,
    bytesSaved: originalBytes - optimizedBytes,
    outputBytes: files.reduce((n, r) => n + r.outputBytes, 0),
    durationMs: performance.now() - start,
  };
}
/** Process a directory and keep the smallest verified file per input by default.
 * @param options - Settings for this operation.
 * @returns Per-file winners and aggregate sizes.
 */
export async function optimizeDirectory(options: DirectoryOptions): Promise<Report> {
  const task = (o: DirectoryOptions) => processDirectory(o, o.outputMode ?? "smallest");
  return options.dryRun ? await task(options) : await managed(options, options.input, task);
}
/** Compare all formats for a directory and retain every result unless dryRun is true.
 * @param options - Settings for this operation.
 * @returns Candidate measurements and emitted sizes.
 * @example
 * ```ts
 * import { rankDirectory } from "@rasterrank/core";
 * const report = await rankDirectory({ input: "assets", output: "dist", dryRun: true });
 * console.log(report.bytesSaved);
 * ```
 */
export async function rankDirectory(options: DirectoryOptions): Promise<Report> {
  const task = (o: DirectoryOptions) => processDirectory(o, o.outputMode ?? "all");
  return options.dryRun ? await task(options) : await managed(options, options.input, task);
}
/** Format a batch report as JSON, terminal text or GitHub-flavored Markdown.
 * @param report - Completed directory measurements.
 * @param style - Output syntax.
 * @returns Formatted report ready for display.
 */
export function formatReport(report: Report, style: "text" | "json" | "markdown" = "text"): string {
  if (style === "json") return JSON.stringify(report, null, 2);
  const markdown = style === "markdown";
  const columns = ["File", "Original", "Winner", "Best", "Candidates (bytes)"];
  const lines = [columns.join(" | ")];
  if (markdown) lines.push(columns.map(() => "---").join(" | "));
  for (const r of report.files) {
    const description = r.candidates.map((c) =>
      c.format + " " + c.size + (c.cached ? " (cached)" : "")
    ).join(", ");
    lines.push(
      [
        r.source.replace(/[\r\n|<>`]/g, "_"),
        r.originalSize,
        r.winner,
        r.size,
        description || "Unchanged",
      ].join(" | "),
    );
  }
  const savings = report.originalBytes ? 100 * report.bytesSaved / report.originalBytes : 0;
  lines.push(
    "",
    report.files.length + " images, " + report.originalBytes + " original bytes, " +
      report.optimizedBytes + " best bytes, " + report.outputBytes + " output bytes. Saved " +
      savings.toFixed(2) + "% for compatible winners.",
  );
  for (const r of report.files) {
    for (const warning of r.warnings) {
      lines.push("- " + (r.source + " — " + warning).replace(/[\r\n|<>`]/g, "_"));
    }
  }
  return lines.join("\n");
}
