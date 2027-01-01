import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function runCli(args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "schemasuture-output-"));
  const stdout = join(dir, "stdout");
  const stderr = join(dir, "stderr");
  const out = openSync(stdout, "w");
  const err = openSync(stderr, "w");
  try {
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], {
      stdio: ["ignore", out, err],
      timeout: 15_000
    });
    if (result.error) throw result.error;
    if (result.status === null) throw new Error(`CLI terminated by ${result.signal}`);
    return { status: result.status, stdout: readFileSync(stdout, "utf8"), stderr: readFileSync(stderr, "utf8") };
  } finally {
    closeSync(out);
    closeSync(err);
    rmSync(dir, { recursive: true, force: true });
  }
}
