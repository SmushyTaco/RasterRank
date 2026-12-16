/** Point Deno's direct file imports to the same declarations as npm consumers. */
import { readdir, readFile, writeFile } from "node:fs/promises";
for (const name of await readdir("dist")) {
  if (!name.endsWith(".js") || name === "cli.js") continue;
  const path = "dist/" + name;
  const source = await readFile(path, "utf8");
  const hint = '// @ts-self-types="./' + name.slice(0, -3) + '.d.ts"\n';
  if (!source.startsWith(hint)) await writeFile(path, hint + source);
}
