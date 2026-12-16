/** Vite integration for static HTML output.
 * @packageDocumentation
 */
import { resolve } from "node:path";
import { type HtmlOptions, optimizeHtml } from "./html.js";
/** Resolved Vite options consumed by the optimizer. */
export interface BuildConfig {
  /** Absolute project directory. */
  readonly root: string;
  /** Public base path. */
  readonly base: string;
  /** Static build options. */
  readonly build: {
    /** Target directory relative to the project. */
    readonly outDir: string;
    /** Skip server bundles. */
    readonly ssr?: boolean | string;
    /** Skip in-memory bundles. */
    readonly write?: boolean;
  };
}
/** Structural Vite plugin type. */
export interface RasterRankVite {
  /** Name used by Vite. */
  readonly name: string;
  /** Run only for builds. */
  readonly apply: "build";
  /** Run after standard asset emission. */
  readonly enforce: "post";
  /** Read the build's resolved config. */
  readonly configResolved: (config: BuildConfig) => void;
  /** Optimize HTML once it exists on disk. */
  readonly writeBundle: () => Promise<void>;
}
/** Create a Vite plugin for root-relative static deployments.
 * @param options - Settings for this operation.
 * @returns A plugin for static builds.
 */
export default function rasterRank(options: HtmlOptions = {}): RasterRankVite {
  let config: BuildConfig | undefined;
  return {
    name: "rasterrank",
    apply: "build",
    enforce: "post",
    /** Capture the resolved project and output directory.
     * @param c - Resolved Vite configuration.
     */
    configResolved(c): void {
      config = c;
    },
    /** Process completed client bundles only.
     */
    async writeBundle(): Promise<void> {
      if (!config || config.build.ssr || config.build.write === false) return;
      await optimizeHtml(resolve(config.root, config.build.outDir), {
        base: config.base,
        ...options,
      });
    },
  };
}
