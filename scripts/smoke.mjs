/** Install the two local tarballs and exercise the installed API and command outside the checkout. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, env, execPath, platform } from "node:process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { png } from "../tests/fixtures.mjs";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const dir = mkdtempSync(join(tmpdir(), "rr-install-"));
try {
  const exec = (args) =>
    execFileSync(execPath, args, {
      cwd: dir,
      stdio: "inherit",
      env: { ...env, RASTERRANK_BINARY: "" },
    });
  const tar = (name) => resolve("release/" + name + "-" + pkg.version + ".tgz");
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
    tar("rasterrank-" + platform + "-" + arch),
    tar("rasterrank"),
  ]);
  exec(["node_modules/rasterrank/dist/cli.js", "rank", "test.png", "--strict", "--dry-run"]);
  exec([
    "--input-type=module",
    "-e",
    `import {rank, recompressJpeg,reconstructJpeg} from 'rasterrank';
  import {readFileSync} from "node:fs";
  const high=await rank("ref-12.jpg",{strict:true,effort:"fast",includeOriginal:false});
  if(high.length!==3 || high.some(x=>x.bitDepth!==12))throw new Error("High-depth package verification failed");
  const jpeg=readFileSync("reference.jpg");
  if(!jpeg.equals(await reconstructJpeg(await recompressJpeg(jpeg))))throw new Error("JPEG mismatch");
  const r=await rank("sequence.gif",{strict:true,effort:"fast"});
  if(r.length!==5||r.some(x=>x.frameCount!==4))throw new Error("Missing animation codec");
  import 'rasterrank/astro'; import 'rasterrank/vite'; import 'rasterrank/html';import 'rasterrank/codecs';
  if((await rank('test.png',{strict:true})).length!==4)throw new Error('Invalid package')`,
  ]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
