/** Stage the portable npm code and per-platform native helpers independently. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { arch, argv, env, execPath, platform } from "node:process";
import assert from "node:assert/strict";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const targets = JSON.parse(readFileSync("scripts/platforms.json", "utf8"));
const native = argv[2] === "native";
const source = argv[2] === "core";
assert(native || source, "Use native or core");
const name = native ? "rasterrank-" + platform + "-" + arch : "rasterrank";
mkdirSync("release", { recursive: true });
const stage = mkdtempSync(resolve("release", name + "-stage-"));
try {
  const common = {
    name,
    version: pkg.version,
    author: pkg.author,
    license: pkg.license,
    repository: pkg.repository,
    homepage: pkg.homepage,
    publishConfig: pkg.publishConfig,
  };
  copyFileSync("LICENSE", join(stage, "LICENSE"));
  let manifest;
  if (native) {
    const target = targets.find((x) => x.os === platform && x.arch === arch);
    assert(target, "Unsupported native target");
    const bin = join(stage, "bin");
    mkdirSync(bin);
    const folder = existsSync("build/Release/rasterrank-codec.exe") ? "build/Release" : "build";
    const exe = "rasterrank-codec" + (platform === "win32" ? ".exe" : "");
    for (const file of readdirSync(folder)) {
      if (file === exe || file.toLowerCase().endsWith(".dll")) {
        copyFileSync(join(folder, file), join(bin, file));
      }
    }
    chmodSync(join(bin, exe), 0o755);
    const versions = execFileSync(join(bin, exe), ["version"], { encoding: "utf8" });
    assert.match(versions, /aom/);
    const share = join("build/vcpkg_installed", target.triplet, "share");
    const licenseDir = join(stage, "licenses");
    mkdirSync(licenseDir);
    if (existsSync(share)) {
      for (const dep of readdirSync(share)) {
        const file = join(share, dep, "copyright");
        if (existsSync(file)) copyFileSync(file, join(licenseDir, dep + ".txt"));
      }
      for (
        const dep of [
          "giflib",
          "lcms",
          "zlib",
          "aom",
          "libwebp",
          "libavif",
          "libjxl",
          "libpng",
          "libjpeg-turbo",
        ]
      ) {
        assert(existsSync(join(licenseDir, dep + ".txt")), dep + " missing notice");
      }
    } else {
      assert(argv.includes("--local"), "Distributable packages require vcpkg copyright files");
      writeFileSync(join(stage, "LOCAL_ONLY"), "Local smoke test, uses system dependencies.");
    }
    writeFileSync(
      join(stage, "README.md"),
      "# " + name +
        "\n\nRasterRank native codec helper. Install rasterrank for the TypeScript API.\n\n" +
        versions,
    );
    manifest = {
      ...common,
      os: [platform],
      cpu: [arch],
      ...(platform === "linux" ? { libc: ["glibc"] } : {}),
      bin: { [name]: "bin/" + exe },
      description: "RasterRank native codec helper for " + platform + " " + arch,
    };
  } else {
    const { private: _private, scripts: _scripts, devDependencies: _devDependencies, ...rest } =
      pkg;
    cpSync("dist", join(stage, "dist"), { recursive: true });
    copyFileSync("README.md", join(stage, "README.md"));
    chmodSync(join(stage, "dist/cli.js"), 0o755);
    const optionalDependencies = Object.fromEntries(
      targets.map((t) => ["rasterrank-" + t.os + "-" + t.arch, pkg.version]),
    );
    manifest = { ...rest, optionalDependencies };
  }
  writeFileSync(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  assert(env.npm_execpath, "Run using npm run pack:core or npm run pack:native");
  execFileSync(execPath, [
    env.npm_execpath,
    "pack",
    "--ignore-scripts",
    "--pack-destination",
    resolve("release"),
  ], { cwd: stage, stdio: "inherit" });
} finally {
  rmSync(stage, { recursive: true, force: true });
}
