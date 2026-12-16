/** Static Astro integration.
 * @packageDocumentation
 */
import { fileURLToPath } from "node:url";
import { type HtmlOptions, optimizeHtml } from "./html.js";
/** Configuration supplied by Astro before the build. */
export interface AstroConfigEvent {
  /** Resolved deployment location. */
  config: {
    /** Root-relative path to the site. */
    base: string;
  };
}
/** Output location supplied by Astro after generation. */
export interface AstroBuildEvent {
  /** File URL of the static output root. */
  dir: URL;
}
/** Minimal public Astro integration shape without a runtime framework dependency. */
export interface RasterRankAstro {
  /** Display name in build logs. */
  readonly name: string;
  /** Static generation lifecycle hooks. */
  readonly hooks: {
    /** Read the resolved deployment base. */
    "astro:config:done": (event: AstroConfigEvent) => void;
    /** Optimize generated pages after assets have been written. */
    "astro:build:done": (event: AstroBuildEvent) => Promise<void>;
  };
}
/** Install the optimizer as the last integration in an Astro static build.
 * @param options - Settings for this operation.
 * @returns A plugin for static builds.
 */
export default function rasterRank(options: HtmlOptions = {}): RasterRankAstro {
  let base = "/";
  return {
    name: "rasterrank",
    hooks: {
      "astro:config:done": ({ config }) => {
        base = config.base;
      },
      "astro:build:done": async ({ dir }) => {
        await optimizeHtml(fileURLToPath(dir), { base, ...options });
      },
    },
  };
}
