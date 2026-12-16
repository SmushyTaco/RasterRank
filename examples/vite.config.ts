/** Vite static build example.
 * @packageDocumentation
 */
import { defineConfig } from "vite";
import rasterRank from "@rasterrank/core/vite";
export default defineConfig({ plugins: [rasterRank({ cache: true })] });
