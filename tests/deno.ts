/** Deno smoke test using the same ES module output distributed on npm.
 * @packageDocumentation
 */
// @deno-types="../dist/index.d.ts"
import { rank, verify } from "../dist/index.js";
import { png } from "./fixtures.mjs";
/** Generated input with alpha. */
const input: Uint8Array = png(48, 21, true);
/** All four native outputs, sorted by byte length. */
const ranked = await rank(input, { strict: true, effort: "fast" });
if (ranked.length !== 4) throw new Error("Missing lossless encoder");
for (const item of ranked) {
  if (!(await verify(input, item.data)).identical) throw new Error("Deno verification failure");
}
console.log("Deno verified " + ranked.map((r) => r.format).join(", "));
