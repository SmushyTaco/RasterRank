/** Manage verified RasterRank cache entries and portable repository seeds.
 * @packageDocumentation
 */
export { createCache } from "./management.js";

/** Retire unused entries, expire old writes, or retain entries until manual pruning. */
export type CacheCleanup = "unused" | "expired" | false;

/** Settings shared by single rankings, managed builds and maintenance commands. */
export interface CacheOptions {
  /** Parent directory for the working cache. Defaults to .rasterrank. */
  readonly directory?: string;
  /** Portable directory of flat, content-addressed .bin files. Read-only by default. */
  readonly seedDirectory?: string;
  /** Refresh the seed from completed sessions. Requires a separate seed directory. */
  readonly updateSeed?: boolean;
  /** Stable name for a project sharing storage. Defaults to the relative input or build root. */
  readonly project?: string;
  /** Cleanup after successful complete sessions. Defaults to "unused". */
  readonly cleanup?: CacheCleanup;
  /** Age since the last write for "expired", in milliseconds. Defaults to 30 days. */
  readonly maxAgeMs?: number;
}

/** Manual pruning filters. */
export interface PruneOptions {
  /** Defaults to the cache policy, or "unused" when automatic cleanup is disabled. */
  readonly policy?: Exclude<CacheCleanup, false>;
  /** Override the cache's age limit for this operation. */
  readonly maxAgeMs?: number;
  /** Report the same candidates without deleting them. */
  readonly dryRun?: boolean;
}

/** Number of entries and on-disk size, including checksum headers. */
export interface CacheStats {
  /** Count of matching cache files. */
  readonly entries: number;
  /** Total file sizes in bytes. */
  readonly bytes: number;
}

/** Integrity check for stored data. Pixel comparisons still run on cache hits. */
export interface CacheVerification extends CacheStats {
  /** Names of unreadable or checksum-invalid entries. */
  readonly invalid: readonly string[];
}

/** Maintenance and explicit batch operations for one working cache. */
export interface Cache extends CacheOptions {
  /** Measure the working cache.
   * @returns Managed entry count and total bytes.
   */
  stats(): Promise<CacheStats>;
  /** Remove managed entries and usage records from the entire working cache.
   * @returns Number and size of removed entries.
   */
  clear(): Promise<CacheStats>;
  /** Apply or preview a cleanup policy.
   * @param options - Policy, age or preview overrides.
   * @returns Number and size of selected entries.
   */
  prune(options?: PruneOptions): Promise<CacheStats>;
  /** Validate file checksums without modifying the cache.
   * @returns Counts, size and corrupt filenames.
   */
  verify(): Promise<CacheVerification>;
  /** Copy checksum-valid files from a flat seed directory into the working cache.
   * @param source - Portable directory, defaulting to the configured seed.
   * @returns Number and size of eligible files, including identical destinations.
   */
  import(source?: string): Promise<CacheStats>;
  /** Export checksum-valid entries active in the most recent successful sessions.
   * @param destination - Portable directory, defaulting to the configured seed.
   * @returns Number and size of eligible files. Before any session, all valid files qualify.
   */
  export(destination?: string): Promise<CacheStats>;
  /** Track an entire set of rankings, committing usage only after the callback succeeds.
   * @param run - Await all work and pass the supplied object as the cache option to each rank call.
   * @returns The callback's result.
   */
  session<T>(run: (cache: CacheOptions) => Promise<T>): Promise<T>;
}
