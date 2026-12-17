/** Real framework builds, including their asset copy and output lifecycles. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { build as buildVite } from "vite";
import { build as buildAstro } from "astro";
import astro from "@rasterrank/core/astro";
import vite from "@rasterrank/core/vite";
import { png } from "./fixtures.mjs";
for (const name of ["astro", "vite"]) {
  test(name + " build emits a usable WebP fallback", async (t) => {
    const root = await mkdtemp(resolve("build", "fixture-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const content =
      '<!DOCTYPE html><html lang="en"><head><title>Fixture</title></head><body><img src="/poster.png" alt="Poster"></body></html>';
    await mkdir(join(root, "public"));
    await writeFile(join(root, "public", "poster.png"), png());
    const seedDirectory = join(root, "seed");
    const config = {
      strict: true,
      formats: ["webp"],
      cache: { directory: join(root, "cache"), seedDirectory, updateSeed: true },
    };
    if (name === "astro") {
      await mkdir(join(root, "src/pages"), { recursive: true });
      await writeFile(join(root, "src/pages/index.astro"), content);
      await buildAstro({ root, logLevel: "silent", integrations: [astro(config)] });
    } else {
      await writeFile(join(root, "index.html"), content);
      await buildVite({ root, logLevel: "silent", plugins: [vite(config)] });
    }
    assert.equal((await readdir(seedDirectory)).filter((file) => file.endsWith(".bin")).length, 1);
    const html = await readFile(join(root, "dist", "index.html"), "utf8");
    assert.match(html, /<picture>/);
    const filename = html.match(/srcset="\/(rr-[a-z0-9]+\.webp)"/)?.[1];
    assert.ok(filename);
    assert.ok((await readFile(join(root, "dist", filename))).length > 0);
  });
}
