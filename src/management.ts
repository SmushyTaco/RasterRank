/** Cache ownership, verified transfers and complete-build transactions.
 * @packageDocumentation
 */
import { lstat, mkdir, readdir, readFile, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { atomicWrite, cached, cacheDir, digest, remember } from "./cache.js";
import type { Cache, CacheOptions, CacheStats, PruneOptions } from "./public-cache.js";
import type { Options } from "./types.js";

/** Only these regular files belong to RasterRank. */
const entry = /^[a-f0-9]{64}\.bin$/;
/** Portable index stored next to the files it describes. */
const indexName = "rasterrank-usage.json";
/** Maximum candidate size accepted by RasterRank. */
const maxSize = 1024 ** 3;
/** Keep the current snapshot separate from deferred removals. */
interface Usage {
  /** Keys in the last complete successful build. */
  active: string[];
  /** Previously active keys retained by policy. */
  unused: string[];
}
/** Map of hashed project identifiers to their usage. */
type Index = Record<string, Usage>;
/** Per-run state, never serialized into user options. */
interface Run {
  /** Verified keys, including cached candidates that did not win. */
  readonly keys: Set<string>;
  /** Suppress cleanup if even one operation did not finish. */
  failed: boolean;
  /** Reject late writes from a completed callback. */
  closed: boolean;
}
/** A session token survives options spreads and parallel workers. */
const runs = new WeakMap<CacheOptions, Run>();

/** Test a Node filesystem error code.
 * @param error - Caught exception.
 * @param code - Expected code.
 * @returns Whether the code matches.
 */
function isError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Resolve cache settings and reject unsafe configuration before starting a search.
 * @param value - User's cache setting.
 * @returns A validated cache configuration.
 */
function config(value: Options["cache"]): CacheOptions {
  const o = typeof value === "string"
    ? { directory: value }
    : typeof value === "object"
    ? value
    : {};
  if (o.directory !== undefined && !o.directory.trim()) {
    throw new Error("Expected a cache directory");
  }
  if (o.cleanup !== undefined && ![false, "expired", "unused"].includes(o.cleanup)) {
    throw new Error("Invalid cleanup policy");
  }
  if (o.maxAgeMs !== undefined && (!Number.isSafeInteger(o.maxAgeMs) || o.maxAgeMs < 0)) {
    throw new RangeError("Invalid maxAgeMs");
  }
  if (o.project !== undefined && !o.project.trim()) {
    throw new Error("Expected a non-empty cache project");
  }
  if (o.updateSeed && !o.seedDirectory) throw new Error("updateSeed requires seedDirectory");
  if (
    o.seedDirectory !== undefined &&
    (!o.seedDirectory.trim() || !relative(cacheDir(o), resolve(o.seedDirectory)))
  ) throw new Error("Use a separate seed directory");
  return o;
}

/** Refuse symlinked managed directories.
 * @param dir - Cache storage or seed path.
 * @returns Whether the directory exists.
 */
async function exists(dir: string): Promise<boolean> {
  try {
    if (!(await lstat(dir)).isDirectory()) {
      throw new Error("Expected a regular cache directory: " + dir);
    }
    return true;
  } catch (error) {
    if (isError(error, "ENOENT")) return false;
    throw error;
  }
}

/** Serialize short metadata and deletion transactions across processes in a fixed path order.
 * @param paths - Directories to lock.
 * @param action - Critical section, excluding image encoding.
 * @returns The completed result.
 */
async function locked<T>(paths: string[], action: () => Promise<T>): Promise<T> {
  const locks: string[] = [];
  try {
    for (const dir of [...new Set(paths.map((p) => resolve(p)))].sort()) {
      if (!await exists(dir)) await mkdir(dir, { recursive: true });
      const lock = join(dir, ".rasterrank-lock");
      const start = Date.now();
      while (true) {
        try {
          await mkdir(lock);
          locks.push(lock);
          break;
        } catch (error) {
          if (!isError(error, "EEXIST") || Date.now() - start > 30000) throw error;
          await delay(25);
        }
      }
    }
    return await action();
  } finally {
    await Promise.all(locks.map((path) => rmdir(path)));
  }
}

/** List owned regular files without following links.
 * @param dir - Storage location.
 * @returns Sorted regular entry names.
 */
async function names(dir: string): Promise<string[]> {
  if (!await exists(dir)) return [];
  return (await readdir(dir, { withFileTypes: true })).filter((f) =>
    f.isFile() && entry.test(f.name)
  ).map((f) => f.name).sort();
}

/** Reject malformed usage records before any deletion.
 * @param dir - Storage location.
 * @returns Validated project ownership information.
 */
async function readIndex(dir: string): Promise<Index> {
  if (!await exists(dir)) return {};
  const path = join(dir, indexName);
  try {
    if (!(await lstat(path)).isFile()) throw new Error("Unsafe cache index");
    const index: Index = JSON.parse(await readFile(path, "utf8"));
    if (!index || typeof index !== "object" || Array.isArray(index)) {
      throw new Error("Invalid cache index");
    }
    for (const [id, usage] of Object.entries(index)) {
      if (
        !/^[a-f0-9]{64}$/.test(id) || !usage ||
        ![usage.active, usage.unused].every((list) =>
          Array.isArray(list) && list.every((key) => typeof key === "string" && entry.test(key))
        )
      ) throw new Error("Invalid cache usage record");
    }
    return index;
  } catch (error) {
    if (isError(error, "ENOENT")) return {};
    throw error;
  }
}

/** Update the usage index only when its stable contents change.
 * @param dir - Storage location.
 * @param index - New ownership records.
 */
async function saveIndex(dir: string, index: Index): Promise<void> {
  const path = join(dir, indexName);
  const data = JSON.stringify(index) + "\n";
  if (await readFile(path, "utf8").catch(() => undefined) !== data) await atomicWrite(path, data);
}

/** Validate and copy entries without modifying a matching file.
 * @param from - Source directory.
 * @param to - Destination directory.
 * @param keys - Desired entry names.
 * @returns Total complete entries available.
 */
async function transfer(from: string, to: string, keys: Iterable<string>): Promise<CacheStats> {
  let entries = 0, bytes = 0;
  for (const key of keys) {
    const data = await cached(join(from, key), maxSize);
    if (!data) continue;
    const target = join(to, key);
    if (!(await cached(target, maxSize))?.equals(data)) await remember(target, data);
    entries++;
    bytes += data.length + 64;
  }
  return { entries, bytes };
}

/** Compute the project identity relative to the cache for portable checkouts.
 * @param dir - Storage location.
 * @param o - Cache options.
 * @param root - Complete input or output root.
 * @returns Stable opaque project identifier.
 */
function owner(dir: string, o: CacheOptions, root: string): string {
  return digest(
    o.project === undefined
      ? "root:" + relative(dir, resolve(root)).split(sep).join("/")
      : "name:" + o.project,
  );
}

/** Measure files and optionally unlink regular entries.
 * @param dir - Cache location.
 * @param keys - Candidate files.
 * @param remove - Whether to delete the files.
 * @param cutoff - Only select older files.
 * @returns Number and bytes selected.
 */
async function measure(
  dir: string,
  keys: Iterable<string>,
  remove = false,
  cutoff = Infinity,
): Promise<CacheStats> {
  let entries = 0, bytes = 0;
  for (const key of keys) {
    const path = join(dir, key);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.mtimeMs > cutoff) continue;
      if (remove) await unlink(path);
      entries++;
      bytes += info.size;
    } catch (error) {
      if (!isError(error, "ENOENT")) throw error;
    }
  }
  return { entries, bytes };
}

/** Select only retired keys unreferenced by other projects, or old writes for expiry.
 * @param dir - Cache storage.
 * @param index - Current ownership snapshot.
 * @param o - Cache settings.
 * @param options - Manual or automatic filters.
 * @param id - Project committing a new snapshot, when automatic.
 * @returns Selected files and bytes.
 */
async function prune(
  dir: string,
  index: Index,
  o: CacheOptions,
  options: PruneOptions,
  id?: string,
): Promise<CacheStats> {
  const policy = options.policy ?? (o.cleanup || "unused");
  const age = options.maxAgeMs ?? o.maxAgeMs ?? 30 * 86400000;
  config({ cleanup: policy, maxAgeMs: age });
  const retained = new Set<string>(), retired = new Set<string>();
  const project = id ?? (o.project === undefined ? undefined : owner(dir, o, "."));
  for (const [key, usage] of Object.entries(index)) {
    if (key === project || project === undefined) {
      for (const file of usage.unused) retired.add(file);
      const target = id || policy === "unused" ? retained : retired;
      for (const file of usage.active) target.add(file);
    } else {
      for (const file of [...usage.active, ...usage.unused]) retained.add(file);
    }
  }
  const candidates = policy === "expired" && project === undefined
    ? await names(dir)
    : [...retired];
  const result = await measure(
    dir,
    candidates.filter((k) => !retained.has(k)),
    !options.dryRun,
    policy === "expired" ? Date.now() - age : Infinity,
  );
  if (!options.dryRun) {
    const current = new Set(await names(dir));
    for (const [key, usage] of Object.entries(index)) {
      if (project !== undefined && key !== project) continue;
      usage.active = usage.active.filter((k) => current.has(k));
      usage.unused = usage.unused.filter((k) => current.has(k) && !retained.has(k));
    }
    await saveIndex(dir, index);
  }
  return result;
}

/** Track independently verified candidates, including seed hits.
 * @param cache - Cache setting for the current request.
 * @param file - Successful working cache path.
 */
export function used(cache: Options["cache"], file: string): void {
  if (typeof cache === "object") runs.get(cache)?.keys.add(basename(file));
}

/** Suppress pruning after a partial, warned, failed or cancelled operation.
 * @param cache - Cache setting for the current request.
 */
export function incomplete(cache: Options["cache"]): void {
  const run = typeof cache === "object" ? runs.get(cache) : undefined;
  if (run) run.failed = true;
}

/** Reject a closed token before invoking any codecs.
 * @param cache - Cache setting for the current request.
 */
export function validateCache(cache: Options["cache"]): void {
  if (cache !== undefined && cache !== false && runs.get(config(cache))?.closed) {
    throw new Error("Cache session is closed");
  }
}

/** Return lookup paths in priority order.
 * @param cache - Cache setting for the current request.
 * @param file - Working file.
 * @returns Candidate files for full pixel verification.
 */
export async function lookups(cache: Options["cache"], file: string): Promise<string[]> {
  const o = typeof cache === "object" ? cache : {};
  const paths: string[] = [];
  if (await exists(dirname(file))) paths.push(file);
  if (o.seedDirectory && await exists(o.seedDirectory)) {
    paths.push(join(o.seedDirectory, basename(file)));
  }
  return paths;
}

/** Serialize working writes against pruning.
 * @param file - Working cache path.
 * @param data - Already verified payload.
 */
export async function storeCandidate(file: string, data: Uint8Array): Promise<void> {
  await locked([dirname(file)], () => remember(file, data));
}

/** Commit a completed project's usage snapshot, merging concurrent builds conservatively.
 * @param dir - Storage to maintain.
 * @param root - Complete project root.
 * @param o - Cache settings.
 * @param keys - Successful keys.
 * @param initial - Ownership at the beginning of this build.
 */
async function commit(
  dir: string,
  root: string,
  o: CacheOptions,
  keys: Set<string>,
  initial: Index,
): Promise<void> {
  const id = owner(dir, o, root);
  const index = await readIndex(dir);
  const previous = index[id];
  const overlap = JSON.stringify(previous) !== JSON.stringify(initial[id]);
  const active = new Set(keys);
  if (overlap) {
    for (const key of previous?.active ?? []) active.add(key);
  }
  const unused = new Set([...(previous?.unused ?? []), ...(previous?.active ?? [])]);
  for (const key of active) unused.delete(key);
  index[id] = { active: [...active].sort(), unused: [...unused].sort() };
  await saveIndex(dir, index);
  if (!overlap && o.cleanup !== false) await prune(dir, index, o, {}, id);
}

/** Track a complete operation, sharing the same token with nested and parallel rankings.
 * @param options - Options received by the caller.
 * @param root - Stable input directory or build root.
 * @param task - Operation receiving the session token.
 * @returns The original operation result.
 */
export async function managed<T extends Options, R>(
  options: T,
  root: string,
  task: (o: T) => Promise<R>,
): Promise<R> {
  if (!options.cache) return await task(options);
  const o = config(options.cache);
  const parent = runs.get(o);
  if (parent) {
    if (parent.closed) throw new Error("Cache session is closed");
    try {
      return await task(options);
    } catch (error) {
      parent.failed = true;
      throw error;
    }
  }
  const cache = Object.freeze({ ...o });
  const run: Run = { keys: new Set(), failed: false, closed: false };
  runs.set(cache, run);
  const dir = cacheDir(o);
  const seed = o.updateSeed && o.seedDirectory ? resolve(o.seedDirectory) : undefined;
  const initial = await readIndex(dir), portable = seed ? await readIndex(seed) : {};
  let value: R;
  try {
    value = await task({ ...options, cache });
  } finally {
    run.closed = true;
  }
  options.signal?.throwIfAborted();
  if (!run.failed) {
    await locked(seed ? [dir, seed] : [dir], async () => {
      options.signal?.throwIfAborted();
      const keys = run.keys;
      if ((await measure(dir, keys)).entries !== keys.size) return;
      if (seed) {
        const copied = await transfer(dir, seed, keys);
        if (copied.entries !== keys.size) return;
        options.signal?.throwIfAborted();
        await commit(seed, root, o, keys, portable);
      }
      await commit(dir, root, o, keys, initial);
    });
  }
  return value;
}

/** Create a reusable cache handle. Pass the handle as the cache option or use its maintenance methods.
 * @param options - Storage, seed and cleanup settings.
 * @returns Cache handle with isolated managed sessions.
 */
export function createCache(options: CacheOptions = {}): Cache {
  const o = { ...config(options) };
  const dir = cacheDir(o);
  const portable = (path?: string): string => {
    const seed = path ?? o.seedDirectory;
    if (!seed?.trim() || !relative(dir, resolve(seed))) {
      throw new Error("Expected a separate seed directory");
    }
    return resolve(seed);
  };
  return {
    ...o,
    stats: async () => await measure(dir, await names(dir)),
    clear: async () =>
      await locked([dir], async () => {
        const files = await names(dir);
        const result = await measure(dir, files, true);
        const index = join(dir, indexName);
        try {
          if ((await lstat(index)).isFile()) await unlink(index);
        } catch (error) {
          if (!isError(error, "ENOENT")) throw error;
        }
        return result;
      }),
    verify: async () => {
      const files = await names(dir), invalid: string[] = [];
      for (const key of files) if (!await cached(join(dir, key), maxSize)) invalid.push(key);
      return { ...await measure(dir, files), invalid };
    },
    prune: async (filters = {}) => {
      const action = async () => await prune(dir, await readIndex(dir), o, filters);
      return filters.dryRun ? await action() : await locked([dir], action);
    },
    import: async (source) => {
      const from = portable(source);
      return await locked([dir], async () => await transfer(from, dir, await names(from)));
    },
    export: async (destination) => {
      const to = portable(destination);
      return await locked([dir, to], async () => {
        const index = await readIndex(dir);
        const list = o.project === undefined ? Object.values(index) : [index[owner(dir, o, ".")]];
        const keys = Object.keys(index).length
          ? new Set(list.flatMap((x) => x?.active ?? []))
          : await names(dir);
        return await transfer(dir, to, keys);
      });
    },
    session: async <T>(run: (cache: CacheOptions) => Promise<T>): Promise<T> =>
      await managed<Options, T>({ cache: o }, ".", async (current) => {
        if (typeof current.cache !== "object") throw new Error("Expected cache session");
        return await run(current.cache);
      }),
  };
}
