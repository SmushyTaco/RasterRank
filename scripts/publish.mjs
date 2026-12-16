/** Publish only validated tarballs from this release's platform test matrix. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { env } from "node:process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { nativeDependencies, packageStem, pkg, tarball } from "./packages.mjs";
const publish = env.PUBLISH_RELEASE === "true";
if (publish) {
  assert.equal(env.GITHUB_REF, "refs/tags/v" + pkg.version);
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(env.GITHUB_REPOSITORY?.toLowerCase(), "smushytaco/rasterrank");
}
const names = [...Object.keys(nativeDependencies), pkg.name];
const pending = [];
for (const name of names) {
  const file = tarball(name);
  const entries = execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).split(/\r?\n/);
  assert(!entries.includes("package/LOCAL_ONLY"));
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOf", file, "package/package.json"], { encoding: "utf8" }),
  );
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.repository.url, pkg.repository.url);
  assert.equal(manifest.publishConfig.access, "public");
  if (name === pkg.name) {
    assert.deepEqual(manifest.optionalDependencies, nativeDependencies);
    assert.equal(manifest.bin.rasterrank, "dist/cli.js");
  } else {
    assert(entries.includes("package/licenses/libjxl.txt"));
    const [os, arch] = name.split("/")[1].split("-");
    assert.deepEqual(manifest.os, [os]);
    assert.deepEqual(manifest.cpu, [arch]);
    const exe = "bin/rasterrank-codec" + (os === "win32" ? ".exe" : "");
    assert.equal(manifest.bin[packageStem(name)], exe);
    assert(entries.includes("package/" + exe));
  }
  if (publish) {
    const registryName = name.replace("/", "%2f");
    const res = await fetch("https://registry.npmjs.org/" + registryName + "/" + pkg.version);
    if (res.ok) {
      const old = await res.json();
      assert.equal(
        old.dist.integrity,
        "sha512-" + createHash("sha512").update(readFileSync(file)).digest("base64"),
        "Published file differs from this artifact",
      );
      console.log("Already published", name);
      continue;
    }
    assert.equal(res.status, 404);
  }
  pending.push(file);
}
for (const file of pending) {
  execFileSync("npm", [
    "publish",
    file,
    "--ignore-scripts",
    "--access",
    "public",
    ...publish ? ["--provenance"] : ["--dry-run"],
  ], { stdio: "inherit" });
}
