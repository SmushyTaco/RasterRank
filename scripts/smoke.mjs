/** Install the two local tarballs and exercise the installed API and command outside the checkout. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, env, execPath, platform } from "node:process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { png } from "../tests/fixtures.mjs";
import assert from "node:assert/strict";
import { nativeDependencies, nativeName, pkg, tarball } from "./packages.mjs";
const dir = mkdtempSync(join(tmpdir(), "rr-install-"));
try {
  const exec = (args) =>
    execFileSync(execPath, args, {
      cwd: dir,
      stdio: "inherit",
      env: { ...env, RASTERRANK_BINARY: "" },
    });
  const native = nativeName(platform, arch);
  writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}');
  writeFileSync(join(dir, "test.png"), png(33, 97, true));
  for (const name of ["sequence.gif", "reference.jpg", "ref-12.jpg"]) {
    writeFileSync(join(dir, name), readFileSync(join("tests/data", name)));
  }
  exec([
    env.npm_execpath,
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    resolve(tarball(native)),
    resolve(tarball(pkg.name)),
  ]);
  const installed = (name) =>
    JSON.parse(readFileSync(join(dir, "node_modules", name, "package.json"), "utf8"));
  assert.equal(installed(native).name, native);
  assert.equal(installed(native).version, pkg.version);
  assert.equal(installed(pkg.name).name, pkg.name);
  assert.deepEqual(installed(pkg.name).optionalDependencies, nativeDependencies);
  exec([
    env.npm_execpath,
    "exec",
    "--offline",
    "--",
    pkg.name,
    "rank",
    "test.png",
    "--strict",
    "--dry-run",
  ]);
  exec([
    "--input-type=module",
    "-e",
    `import {rank, recompressJpeg,reconstructJpeg} from '@rasterrank/core';
  import {readFileSync} from "node:fs";
  import {createCache} from '@rasterrank/core/cache';
  const cache=createCache({directory:'package-test-cache'});
  await cache.session(token=>rank('test.png',{cache:token,formats:['webp'],strict:true}));
  if((await cache.verify()).entries!==1)throw new Error('Cache export failed');
  await cache.clear();
  const high=await rank("ref-12.jpg",{strict:true,effort:"fast",includeOriginal:false});
  if(high.length!==3 || high.some(x=>x.bitDepth!==12))throw new Error("High-depth package verification failed");
  const jpeg=readFileSync("reference.jpg");
  if(!jpeg.equals(await reconstructJpeg(await recompressJpeg(jpeg))))throw new Error("JPEG mismatch");
  const r=await rank("sequence.gif",{strict:true,effort:"fast"});
  if(r.length!==5||r.some(x=>x.frameCount!==4))throw new Error("Missing animation codec");
  import '@rasterrank/core/astro'; import '@rasterrank/core/vite'; import '@rasterrank/core/html';import '@rasterrank/core/codecs';
  if((await rank('test.png',{strict:true})).length!==4)throw new Error('Invalid package')`,
  ]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
