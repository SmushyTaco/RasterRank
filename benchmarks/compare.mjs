/** Reproducible benchmark on generated input or a supplied directory. */
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { argv, env } from "node:process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { formatReport, rankDirectory } from "@rasterrank/core";
import { png } from "../tests/fixtures.mjs";
const tmp = await mkdtemp(join(tmpdir(), "rr-benchmark-"));
try {
  const input = argv[2] ?? tmp;
  if (!argv[2]) {
    await writeFile(join(tmp, "opaque.png"), png(512, 384, false));
    await writeFile(join(tmp, "alpha.png"), png(384, 256, true));
  }
  const report = await rankDirectory({
    input,
    output: tmp + "-out",
    strict: true,
    dryRun: true,
    effort: argv[3] ?? "balanced",
  });
  console.log(formatReport(report));
  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(env.GITHUB_STEP_SUMMARY, formatReport(report, "markdown") + "\n");
  }
} finally {
  await rm(tmp, { recursive: true, force: true });
}
