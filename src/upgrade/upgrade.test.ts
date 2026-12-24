import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetName, checkForUpgrade, compareVersions, installRelease } from "./upgrade.ts";

const CLI = join(import.meta.dir, "..", "cli", "main.ts");
const ASSET = assetName();
const fakeBinary = (version: string) => `#!/bin/sh\necho ${version}\n`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

let dir: string;
let server: ReturnType<typeof Bun.serve>;
let source: { latest: string; download: string };
let tamper = false;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ring-upgrade-"));
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/latest") return Response.json({ tag_name: "v9.9.9" });
      if (path === `/download/v9.9.9/${ASSET}`)
        return new Response(tamper ? "not the real binary" : fakeBinary("9.9.9"));
      if (path === "/download/v9.9.9/SHA256SUMS") return new Response(`${sha(fakeBinary("9.9.9"))}  ${ASSET}\n`);
      if (path === `/download/v8.0.0/${ASSET}`) return new Response(fakeBinary("1.2.3")); // lies about its version
      if (path === "/download/v8.0.0/SHA256SUMS") return new Response(`${sha(fakeBinary("1.2.3"))}  ${ASSET}\n`);
      return new Response("nope", { status: 404 });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  source = { latest: `${base}/latest`, download: `${base}/download` };
});
afterAll(() => {
  server?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("versions compare numerically", () => {
  expect(compareVersions("v0.10.0", "0.9.9")).toBeGreaterThan(0);
  expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  expect(compareVersions("0.1.0", "v0.1.1")).toBeLessThan(0);
});

test("the release asset matches the machine", () => {
  expect(assetName("darwin", "arm64")).toBe("ring-darwin-arm64");
  expect(assetName("linux", "x64")).toBe("ring-linux-x64");
  expect(() => assetName("win32", "x64")).toThrow(/no ring release/);
});

test("checking compares the latest release with the running version", async () => {
  expect(await checkForUpgrade("0.1.0", source)).toEqual({ current: "0.1.0", latest: "9.9.9", newer: true });
  expect((await checkForUpgrade("9.9.9", source)).newer).toBe(false);
});

test("installing replaces the binary, verified against the checksum", async () => {
  const target = join(dir, "ring");
  writeFileSync(target, fakeBinary("0.0.1"));
  chmodSync(target, 0o755);
  const existing = join(dir, `.ring.${process.pid}.new`);
  writeFileSync(existing, "unrelated");
  await installRelease("v9.9.9", target, source);
  expect(readFileSync(existing, "utf8")).toBe("unrelated");
  rmSync(existing);
  expect(readFileSync(target, "utf8")).toBe(fakeBinary("9.9.9"));
  expect(readdirSync(dir).filter((f) => f.endsWith(".new"))).toEqual([]); // no staging file left behind
});

test("a download that fails its checksum or lies about its version leaves the old binary alone", async () => {
  const target = join(dir, "ring-keep");
  writeFileSync(target, fakeBinary("0.0.1"));
  chmodSync(target, 0o755);
  tamper = true;
  await expect(installRelease("v9.9.9", target, source)).rejects.toThrow(/checksum/);
  tamper = false;
  await expect(installRelease("v8.0.0", target, source)).rejects.toThrow(/didn't report version 8.0.0/);
  expect(readFileSync(target, "utf8")).toBe(fakeBinary("0.0.1"));
  expect(readdirSync(dir).filter((f) => f.endsWith(".new"))).toEqual([]);
});

test("a folder ring can't write to gets a clear message", async () => {
  const ro = join(dir, "readonly");
  mkdirSync(ro);
  chmodSync(ro, 0o555);
  await expect(installRelease("v9.9.9", join(ro, "ring"), source)).rejects.toThrow(/isn't writable/);
  chmodSync(ro, 0o755);
});

test("ring upgrade --check reports a newer release, and refuses to replace a source checkout", async () => {
  // Async spawn: the fake release server lives in this process, which a blocking spawn would starve.
  // Check the production URL before routing the CLI's request to the local fixture.
  const preload = join(dir, "fetch.ts");
  writeFileSync(
    preload,
    `
    const request = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      if (url !== "https://api.github.com/repos/ttuovinen/ring/releases/latest") throw Error("Unexpected release URL");
      return request(${JSON.stringify(source.latest)}, options);
    };
  `,
  );
  const run = async (...args: string[]) => {
    const p = Bun.spawn(["bun", "--preload", preload, CLI, "upgrade", ...args], {
      env: { ...process.env, RING_RELEASES_URL: "https://ignored.invalid" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err };
  };
  expect((await run("--check")).out).toMatch(/→ 9\.9\.9 is available\. Upgrade with: ring upgrade/);
  expect(JSON.parse((await run("--check", "--json")).out)).toMatchObject({ latest: "9.9.9", upgrade_available: true });
  const real = await run();
  expect(real.code).toBe(1);
  expect(real.err).toContain("running from source");
});
