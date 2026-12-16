/** Command-line example for the programmatic API.
 * @packageDocumentation
 */
import { rank } from "@rasterrank/core";
import { argv } from "node:process";
/** File supplied on the command line. */
const filename = argv[2];
if (!filename) throw new Error("Provide a local image path");
/** Verified candidates sorted by size in bytes. */
const candidates = await rank(filename, { effort: "high", cache: true, strict: true });
for (const image of candidates) console.log(image.format, image.size);
for (const image of candidates.fallbacks()) await image.save("optimized");
