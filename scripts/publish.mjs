/** Publish only validated tarballs from this release's platform test matrix. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { env } from "node:process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const targets = JSON.parse(readFileSync("scripts/platforms.json", "utf8"));
const publish = env.PUBLISH_RELEASE === "true";
if (publish) {
  assert.equal(env.GITHUB_REF, "refs/tags/v" + pkg.version);
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(env.GITHUB_REPOSITORY?.toLowerCase(), "smushytaco/rasterrank");
}
const names = [...targets.map((t) => "rasterrank-" + t.os + "-" + t.arch), "rasterrank"];
const pending = [];
for (const name of names) {
  const file = "./release/" + name + "-" + pkg.version + ".tgz";
  const entries = execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).split(/\r?\n/);
  assert(!entries.includes("package/LOCAL_ONLY"));
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOf", file, "package/package.json"], { encoding: "utf8" }),
  );
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.repository.url, pkg.repository.url);
  if (name === "rasterrank") {
    for (const candidate of names.slice(0, -1)) {
      assert.equal(manifest.optionalDependencies[candidate], pkg.version);
    }
  } else {
    assert(entries.includes("package/licenses/libjxl.txt"));
    assert(entries.some((path) => path.startsWith("package/bin/rasterrank-codec")));
  }
  if (publish) {
    const res = await fetch("https://registry.npmjs.org/" + name + "/" + pkg.version);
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
