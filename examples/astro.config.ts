/** Static Astro configuration with image optimization.
 * @packageDocumentation
 */
import { defineConfig } from "astro/config";
import rasterRank from "@rasterrank/core/astro";
export default defineConfig({
  output: "static",
  integrations: [rasterRank({ cache: true, effort: "maximum", exclude: ["**/logos/**"] })],
});
