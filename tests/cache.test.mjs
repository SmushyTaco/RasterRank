/** Public cache API, build integrations and CLI against real native encodings. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { optimizeDirectory, rank, rankDirectory } from "@rasterrank/core";
import { createCache } from "@rasterrank/core/cache";
import rasterRank from "@rasterrank/core/astro";
import { optimizeHtml } from "@rasterrank/core/html";
import { png } from "./fixtures.mjs";

const a = png(19, 25), b = png(21, 29), c = png(24, 33);
const options = { effort: "fast", formats: ["webp"], includeOriginal: false, strict: true };
const files = async (dir) => (await readdir(dir)).filter((f) => f.endsWith(".bin")).sort();
const one = async (cache, input = a) => (await rank(input, { ...options, cache }))[0];
const batch = (cache, ...inputs) =>
  cache.session((token) => Promise.all(inputs.map((input) => one(token, input))));

/** Isolate the working cache, repository seed and source assets. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "rr-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "work");
  const folder = join(directory, "rasterrank-v1");
  const seedDirectory = join(root, "seed");
  const input = join(root, "assets"), output = join(root, "out");
  await mkdir(input);
  return { root, directory, folder, seedDirectory, input, output };
}

test("complete sessions prune unused results by default, single rankings leave siblings intact", async (t) => {
  const { directory, folder } = await fixture(t);
  const cache = createCache({ directory });
  await batch(cache, a, b);
  assert.equal((await cache.stats()).entries, 2);
  assert.equal((await one(cache, a)).cached, true);
  assert.equal((await cache.stats()).entries, 2);
  await batch(cache, b);
  assert.equal((await cache.stats()).entries, 1);
  assert.equal((await one(cache, b)).cached, true);
  await writeFile(join(folder, "notes.bin"), "keep");
  await writeFile(join(folder, "anything.tmp"), "keep");
  assert.equal((await cache.clear()).entries, 1);
  assert.deepEqual(await cache.stats(), { entries: 0, bytes: 0 });
  assert.deepEqual((await readdir(folder)).sort(), ["anything.tmp", "notes.bin"]);
});

test("failed, warned, aborted and cancelled work leaves previous entries and seed intact", async (t) => {
  const { directory, seedDirectory } = await fixture(t);
  const cache = createCache({ directory, seedDirectory, updateSeed: true });
  await batch(cache, a, b);
  const before = await files(seedDirectory);
  await assert.rejects(
    cache.session(async (token) => {
      await one(token);
      throw new Error("stop");
    }),
    /stop/,
  );
  await cache.session(async (token) => {
    await rank(a, { cache: token, formats: ["x-unavailable"] });
  });
  await cache.session(async (token) => {
    await assert.rejects(rank(a, { cache: token, signal: AbortSignal.abort() }));
  });
  await cache.session(async (token) => {
    await assert.rejects(rank(new Uint8Array(1), { cache: token }));
  });
  assert.equal((await cache.stats()).entries, 2);
  assert.deepEqual(await files(seedDirectory), before);
  await batch(cache);
  assert.equal((await cache.stats()).entries, 0);
  assert.deepEqual(await files(seedDirectory), []);
});

test("seed hits restore a fresh cache and a valid checksum never replaces pixel verification", async (t) => {
  const { directory, seedDirectory, folder } = await fixture(t);
  const writer = createCache({ directory, seedDirectory, updateSeed: true });
  await batch(writer, a, b);
  const seed = await files(seedDirectory);
  assert.equal(seed.length, 2);
  await writer.clear();
  const reader = createCache({ directory, seedDirectory });
  assert((await batch(reader, a, b)).every((x) => x.cached));
  await batch(reader, a);
  assert.equal((await files(seedDirectory)).length, 2);
  const [name] = await files(folder);
  const wrong = await readFile(join(seedDirectory, seed.find((f) => f !== name)));
  await writeFile(join(seedDirectory, name), wrong);
  await writer.clear();
  assert.equal((await batch(writer, a))[0].cached, false);
  assert.deepEqual(await files(seedDirectory), [name]);
  assert.notDeepEqual(await readFile(join(seedDirectory, name)), wrong);
  assert.deepEqual(await writer.verify(), { ...await writer.stats(), invalid: [] });
});

test("manual import and export filter corrupt and retired entries, including dry-run prune", async (t) => {
  const { directory, seedDirectory, folder } = await fixture(t);
  const cache = createCache({ directory, seedDirectory, cleanup: false });
  await batch(cache, a, b);
  await batch(cache, a);
  const preview = await cache.prune({ dryRun: true });
  assert.equal(preview.entries, 1);
  assert.equal((await cache.stats()).entries, 2);
  assert.equal((await cache.export()).entries, 1);
  assert.deepEqual(await cache.prune(), preview);
  const [name] = await files(folder);
  await writeFile(join(folder, name), "bad");
  assert.deepEqual((await cache.verify()).invalid, [name]);
  assert.equal((await cache.export()).entries, 0);
  assert.equal((await cache.import()).entries, 1);
  assert.equal((await one(cache)).cached, true);
  await writeFile(join(seedDirectory, name), "bad");
  assert.equal((await cache.import()).entries, 0);
  assert.deepEqual((await cache.verify()).invalid, []);
});

test("expiry honors the cutoff and protects the currently used set", async (t) => {
  const { directory, folder } = await fixture(t);
  const cache = createCache({ directory, cleanup: "expired", maxAgeMs: 60000 });
  await batch(cache, a, b);
  for (const file of await files(folder)) await utimes(join(folder, file), 1, 1);
  await batch(cache, a, c);
  assert.equal((await cache.stats()).entries, 2);
  assert.equal((await cache.prune({ dryRun: true })).entries, 1);
  assert.equal((await cache.prune()).entries, 1);
  assert.equal((await one(cache, c)).cached, true);
  assert.throws(() => createCache({ directory, maxAgeMs: -1 }), /maxAge/);
  assert.throws(() => createCache({ directory, updateSeed: true }), /seedDirectory/);
  assert.throws(() => createCache({ directory, seedDirectory: folder }), /separate/);
});

test("shared entries survive other projects and simultaneous sessions", async (t) => {
  const { directory } = await fixture(t);
  const left = createCache({ directory, project: "left" }),
    right = createCache({ directory, project: "right" });
  await Promise.all([batch(left, a, b), batch(right, b, c)]);
  assert.equal((await left.stats()).entries, 3);
  await batch(left);
  assert.equal((await right.stats()).entries, 2);
  assert((await batch(right, b, c)).every((x) => x.cached));
  await batch(right);
  assert.equal((await left.stats()).entries, 0);
  let ready;
  const wait = new Promise((resolve) => {
    ready = resolve;
  });
  await Promise.all([
    left.session(async (cache) => {
      await one(cache, a);
      await wait;
    }),
    left.session(async (cache) => {
      await one(cache, b);
      ready();
    }),
  ]);
  assert.equal((await left.stats()).entries, 2);
  await batch(left, b);
  assert.equal((await left.stats()).entries, 1);
});

test("directory workers share usage, dry runs do not prune, and effort changes retire old trials", async (t) => {
  const { directory, input, output } = await fixture(t);
  const cache = createCache({ directory });
  const config = { cache, input, output, effort: "fast", formats: ["webp"], concurrency: 2 };
  await writeFile(join(input, "a.png"), a);
  await writeFile(join(input, "b.png"), b);
  await rankDirectory(config);
  assert.equal((await cache.stats()).entries, 2);
  await rm(join(input, "b.png"));
  await optimizeDirectory({ ...config, dryRun: true });
  assert.equal((await cache.stats()).entries, 2);
  await optimizeDirectory({ ...config, output: output + "2", effort: "balanced" });
  assert.equal((await cache.stats()).entries, 1);
  assert.equal((await rank(a, { ...options, effort: "balanced", cache }))[0].cached, true);
});

test("Astro tracks actual HTML lookups, including losing codecs, and skips unreferenced images", async (t) => {
  const { directory, input, seedDirectory } = await fixture(t);
  const config = {
    cache: { directory, seedDirectory, updateSeed: true },
    effort: "fast",
    formats: ["webp", "png"],
  };
  await writeFile(join(input, "a.png"), a);
  await writeFile(join(input, "b.png"), b);
  const page = join(input, "index.html");
  await writeFile(page, '<img src="/a.png"><img src="/b.png">');
  const plugin = rasterRank(config);
  await plugin.hooks["astro:build:done"]({ dir: pathToFileURL(input) });
  assert.equal((await files(seedDirectory)).length, 4);
  await writeFile(page, '<img src="/a.png"><img src="/b.png" data-rasterrank-skip>');
  await optimizeHtml(input, config);
  assert.equal((await files(seedDirectory)).length, 2);
  assert.equal((await createCache({ directory }).stats()).entries, 2);
});

test("CLI cache commands report sizes, preview cleanup and flag corruption", async (t) => {
  const { directory, folder, seedDirectory } = await fixture(t);
  const cache = createCache({ directory, cleanup: false });
  await batch(cache, a, b);
  await batch(cache, a);
  const cli = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, ["dist/cli.js", "cache", ...args, "--cache", directory], {
        encoding: "utf8",
        stdio: "pipe",
      }),
    );
  assert.equal(cli("stats").entries, 2);
  assert.equal(cli("prune", "--dry-run").entries, 1);
  assert.equal(cli("stats").entries, 2);
  assert.equal(cli("prune").entries, 1);
  assert.equal(cli("export", "--seed", seedDirectory).entries, 1);
  assert.equal(cli("clear", "--dry-run").entries, 1);
  assert.equal(cli("clear").entries, 1);
  assert.equal(cli("import", "--seed", seedDirectory).entries, 1);
  assert.deepEqual(cli("verify").invalid, []);
  const [name] = await files(folder);
  await writeFile(join(folder, name), "bad");
  assert.throws(
    () => cli("verify"),
    (e) => e.status === 1 && JSON.parse(e.stdout).invalid[0] === name,
  );
  assert.equal(cli("prune", "--cleanup", "expired", "--max-age-ms", "0").entries, 1);
});
