/** Shared public npm names and npm pack's filesystem-safe scoped filenames. */
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

export const pkg = JSON.parse(readFileSync("package.json", "utf8"));
assert.equal(pkg.name, "@rasterrank/core");
export const targets = JSON.parse(readFileSync("scripts/platforms.json", "utf8"));

/** Name of the optional native package for one Node platform and CPU pair. */
export function nativeName(os, arch) {
  return "@rasterrank/" + os + "-" + arch;
}

/** npm removes the @ and flattens the scope separator when it writes a tarball. */
export function packageStem(name) {
  assert.match(name, /^@rasterrank\/[a-z0-9-]+$/);
  return name.slice(1).replace("/", "-");
}

/** Keep the explicit relative path so npm treats this as a local archive. */
export function tarball(name) {
  return "./release/" + packageStem(name) + "-" + pkg.version + ".tgz";
}

export const nativeDependencies = Object.fromEntries(
  targets.map(({ os, arch }) => [nativeName(os, arch), pkg.version]),
);
