/** Vite static build example.
 * @packageDocumentation
 */
import { defineConfig } from "vite";
import rasterRank from "rasterrank/vite";
export default defineConfig({ plugins: [rasterRank({ cache: true })] });
