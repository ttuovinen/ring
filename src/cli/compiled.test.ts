import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the standalone CLI ignores project configuration and honors explicit environment settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "ring-compiled-"));
  try {
    const binary = process.env.RING_TEST_BINARY ?? join(dir, "ring");
    if (process.env.RING_TEST_BINARY === undefined) {
      const build = Bun.spawnSync(["bun", "run", "compile", "--outfile", binary], {
        cwd: join(import.meta.dir, "../.."),
      });
      expect(build.exitCode).toBe(0);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir };
    delete env.RING_DB;
    const home = join(dir, ".ring");
    mkdirSync(home);
    chmodSync(home, 0o755);
    writeFileSync(join(dir, ".env"), "RING_DB=project.db\n");
    writeFileSync(join(dir, "bunfig.toml"), "[invalid");
    const run = (vars: NodeJS.ProcessEnv) => Bun.spawnSync([binary, "operator", "status"], { cwd: dir, env: vars });
    expect(run(env).exitCode).toBe(0);
    expect(existsSync(join(dir, "project.db"))).toBe(false);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, "ring.db")).mode & 0o777).toBe(0o600);
    const custom = join(dir, "custom", "db");
    expect(run({ ...env, RING_DB: custom }).exitCode).toBe(0);
    expect(statSync(custom).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "custom")).mode & 0o777).toBe(0o700);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
