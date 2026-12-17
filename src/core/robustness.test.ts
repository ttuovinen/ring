import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Phase 1 regressions: output must survive a pipe, and a fresh database must survive a dial stampede.
// Each test uses its own RING_DB so nothing here touches a live call.

const CLI = join(import.meta.dir, "..", "cli", "main.ts");
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ring-robust-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function envFor(db: string) {
  return { ...process.env, RING_DB: db, RING_WAIT_TIMEOUT: "0" };
}

test("large queued messages come through wait --json and log --json as complete JSON", () => {
  const env = envFor(join(dir, "big.db"));
  const ring = (args: string[], stdin?: string) => {
    const p = Bun.spawnSync(["bun", CLI, ...args], { env, stdin: stdin === undefined ? "ignore" : Buffer.from(stdin) });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const { call_id, handle: a } = JSON.parse(ring(["dial", "--as", "a", "--json", "hi"]).out);
  const b = JSON.parse(ring(["answer", call_id, "--as", "b", "--json"]).out).handle as string;

  const bodies = ["w", "x", "y", "z"].map((c) => c.repeat(64_000));
  for (const body of bodies) expect(ring(["say", b, "-"], body).code).toBe(0);

  // A reader that is slower than the writer, like an agent harness: the pipe buffer (64 KiB) fills,
  // and the CLI must wait for it to drain instead of exiting with the rest unwritten.
  const slow = (args: string[]) => {
    const p = Bun.spawnSync(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: this is bash, not a template literal
      ["bash", "-c", '"$@" | { sleep 0.3; cat; }; exit ${PIPESTATUS[0]}', "_", "bun", CLI, ...args],
      { env },
    );
    return { code: p.exitCode, out: p.stdout.toString() };
  };
  const wait = slow(["wait", a, "--json", "--timeout", "2"]);
  expect(wait.code).toBe(0);
  expect(JSON.stringify(JSON.parse(wait.out))).toContain(bodies[3]!); // truncated output throws here

  const log = slow(["log", a, "--json"]);
  expect(log.code).toBe(0);
  expect(JSON.stringify(JSON.parse(log.out))).toContain(bodies[3]!);
});

test("a dial stampede against a fresh database never fails", async () => {
  for (let batch = 0; batch < 4; batch++) {
    const env = envFor(join(dir, `race-${batch}.db`));
    const procs = Array.from({ length: 12 }, (_, i) =>
      Bun.spawn(["bun", CLI, "dial", "--as", `p${i}`, "--json", `hello ${i}`], { env, stdout: "pipe", stderr: "pipe" }),
    );
    const results = await Promise.all(
      procs.map(async (p) => ({
        code: await p.exited,
        out: await new Response(p.stdout).text(),
        err: await new Response(p.stderr).text(),
      })),
    );
    const failures = results.filter((r) => r.code !== 0);
    expect(failures.map((f) => f.err)).toEqual([]);
    const ids = results.map((r) => JSON.parse(r.out).call_id);
    expect(new Set(ids).size).toBe(12);
  }
}, 60_000);

test("CLI: withheld say says NOT SENT, a partial log reports its gap, bye before answer cancels", () => {
  const env = envFor(join(dir, "life.db"));
  const ring = (args: string[]) => {
    const p = Bun.spawnSync(["bun", CLI, ...args], { env, stdin: "ignore" });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const { call_id, handle: a } = JSON.parse(ring(["dial", "--as", "a", "--json", "hi"]).out);
  const b = JSON.parse(ring(["answer", call_id, "--as", "b", "--json"]).out).handle as string;
  ring(["say", b, "m1"]);
  ring(["say", b, "m2"]);
  const log = ring(["log", a, "--last", "1"]);
  expect(log.code).toBe(0);
  expect(log.out).toContain("m2");
  expect(log.out).toMatch(/unread message\(s\) from #\d+ on weren't shown/);
  expect(log.out).toContain(`ring log ${a} --after`);

  ring(["bye", b, "--timeout", "0", "thanks"]);
  const say = ring(["say", a, "more"]);
  expect(say.code).toBe(0);
  expect(say.out).toContain("NOT SENT");
  expect(say.out).toContain("thanks");

  expect(say.out).toContain("ends 30s after their goodbye unless you continue it");

  // A goodbye over unread text is withheld, and the CLI says so.
  const c2 = JSON.parse(ring(["dial", "--as", "a", "--json", "again"]).out);
  const b2 = JSON.parse(ring(["answer", c2.call_id, "--as", "b", "--json"]).out).handle as string;
  ring(["say", b2, "--timeout", "0", "unseen text"]);
  const held = ring(["bye", c2.handle, "--timeout", "0", "done"]);
  expect(held.code).toBe(0);
  expect(held.out).toContain("NOT SENT");
  expect(held.out).toContain("unseen text");
  expect(held.out).toContain(`ring say ${c2.handle}`);

  const lone = JSON.parse(ring(["dial", "--as", "a", "--json", "anyone?"]).out);
  const cancelled = ring(["bye", lone.handle, "--timeout", "0"]);
  expect(cancelled.out).toContain("Cancelled");
});

test("only one of several competing answers wins, and concurrent sends keep sequence numbers continuous", async () => {
  const env = envFor(join(dir, "race-answer.db"));
  const run = (args: string[]) => {
    const p = Bun.spawn(["bun", CLI, ...args], { env, stdout: "pipe", stderr: "pipe" });
    return (async () => ({
      code: await p.exited,
      out: await new Response(p.stdout).text(),
      err: await new Response(p.stderr).text(),
    }))();
  };
  const dial = await run(["dial", "--as", "a", "--json", "hi"]);
  const { call_id, handle: a } = JSON.parse(dial.out);

  const answers = await Promise.all(
    Array.from({ length: 6 }, (_, i) => run(["answer", call_id, "--as", `b${i}`, "--json"])),
  );
  const winners = answers.filter((r) => r.code === 0);
  expect(winners).toHaveLength(1);
  expect(answers.filter((r) => r.code !== 0).every((r) => r.err.includes("already answered"))).toBe(true);
  const b = JSON.parse(winners[0]!.out).handle as string;

  const sends = await Promise.all([
    ...Array.from({ length: 8 }, (_, i) => run(["say", b, "--timeout", "0", `from b ${i}`])),
    ...Array.from({ length: 8 }, (_, i) => run(["say", a, "--timeout", "0", `from a ${i}`])),
  ]);
  expect(sends.filter((r) => r.code !== 0).map((r) => r.err)).toEqual([]);
  const log = JSON.parse((await run(["log", a, "--json"])).out);
  const seqs = log.messages.map((m: { seq: number }) => m.seq);
  expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1)); // 1..N with no gaps or repeats
  expect(seqs.length).toBe(1 + 1 + 16); // opening, answered notice, sixteen sends
});

test("an unusable database path is reported plainly", () => {
  const blocker = join(dir, "a-file");
  Bun.write(blocker, "x");
  const p = Bun.spawnSync(["bun", CLI, "directory"], { env: { ...envFor(join(blocker, "sub", "ring.db")) } });
  expect(p.exitCode).toBe(1);
  expect(p.stderr.toString()).toContain("Can't use the ring database at");
  expect(p.stderr.toString()).toContain("RING_DB");
  expect(p.stderr.toString()).not.toContain("    at ");
});
