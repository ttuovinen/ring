import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../core/db.ts";
import { deleteCall, operatorHangup } from "../core/index.ts";

// End-to-end: real `dial --to`, a real detached supervisor, and scripted "agents" that use the CLI.

const CLI = join(import.meta.dir, "..", "cli", "main.ts");
let dir: string;
let env: Record<string, string | undefined>;

const AGENT = join(import.meta.dir, "test-agent.ts");

/** A specialist whose agent is the scripted test agent running `scenario`. */
function specialist(
  name: string,
  scenario: string,
  extra = "",
  command = `[bun, ${JSON.stringify(AGENT)}, ${scenario}]`,
) {
  writeFileSync(
    join(dir, "specialists", `${name}.md`),
    `---\ndescription: test specialist\ncommand: ${command}\ncwd: ${JSON.stringify(dir)}\n${extra}---\nYou are a test specialist.\n`,
  );
}

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ring-supervisor-"))); // pwd reports the real path
  mkdirSync(join(dir, "specialists"));
  env = {
    ...process.env,
    RING_DB: join(dir, "ring.db"),
    RING_SPECIALISTS: join(dir, "specialists"),
    RING_AGENT_GRACE_MS: "500",
    RING_SUPERVISOR_POLL_MS: "100",
    RING_WAIT_TIMEOUT: "0",
    RING_TEST_CLI: CLI,
  };
  for (const scenario of ["echo", "flaky", "quitter", "checker", "follower", "lingerer", "dialer", "sleeper"])
    specialist(scenario, scenario);
  specialist("stdin", "stdin");
  specialist("ghost", "", "", "definitely-not-a-real-command-xyz");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function ring(...args: string[]) {
  const p = Bun.spawnSync(["bun", CLI, ...args], { env });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

/** Dial a specialist; returns the call ID and the caller's (secret) handle. */
function dial(to: string): { id: string; a: string } {
  const r = ring("dial", "--to", to, "--as", "tester", "--json", "hello");
  expect(r.err).toBe("");
  const { call_id, handle, specialist } = JSON.parse(r.out);
  expect(specialist).toBe(to);
  return { id: call_id, a: handle };
}

async function until<T>(fn: () => T | undefined, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = fn();
    if (v !== undefined) return v;
    await Bun.sleep(100);
  }
  throw new Error("timed out");
}

const detail = (id: string) => JSON.parse(ring("operator", "log", id, "--json").out);

test("a specialist answers, talks and ends the call cleanly", async () => {
  const { id, a } = dial("echo");
  const reply = ring("wait", a, "--timeout", "15");
  expect(reply.code).toBe(0);
  expect(reply.out).toContain(`echo from echo in ${dir}`);
  ring("bye", a, "--timeout", "0");
  const ended = await until(() => (detail(id).state === "ended" ? detail(id) : undefined));
  expect(ended.end_reason).toBe("both parties said bye");
  const logs = join(dir, "ring.db.logs");
  expect(statSync(logs).mode & 0o777).toBe(0o700);
  for (const suffix of [".log", ".prompt.md"]) {
    expect(statSync(join(logs, id + suffix)).mode & 0o777).toBe(0o600);
  }
  await until(() =>
    readFileSync(join(dir, "ring.db.logs", `${id}.log`), "utf8").includes("agent exited (code 0)") ? true : undefined,
  );
}, 30_000);

test("dial --to calls a specialist and prints its reply in one command", () => {
  const r = ring("dial", "--to", "echo", "--as", "tester", "--timeout", "15", "hello");
  expect(r.code).toBe(0);
  expect(r.out).toContain("Waiting for the reply...");
  expect(r.out).toContain("echo from echo in");
  expect(r.out).toContain("ring say");
  const handle = /Your private handle: (\S+)/.exec(r.out)![1]!;
  expect(ring("bye", handle, "--timeout", "0").out).toContain("You said bye. The call ends when");
});

test("an agent that exits without saying bye is hung up for", async () => {
  const { id } = dial("flaky");
  const d = await until(() => (detail(id).state === "dropped" ? detail(id) : undefined));
  expect(d.end_reason).toBe("flaky hung up: the agent exited with code 7 without saying bye");
  expect(d.messages.map((m: { body: string }) => m.body)).toContain("partial answer");
}, 30_000);

test("an agent that leaves after saying bye ends the call", async () => {
  const { id, a } = dial("quitter");
  const d = await until(() => (detail(id).state === "ended" ? detail(id) : undefined));
  expect(d.end_reason).toBe("quitter left after saying bye");
  expect(ring("say", a, "one more thing").err).toContain("is over");
}, 30_000);

test("messages in the prompt aren't delivered again by wait", async () => {
  const { a } = dial("checker");
  const reply = ring("wait", a, "--timeout", "15");
  expect(reply.out).toContain("wait: nothing new"); // the opening message was in the prompt
}, 30_000);

test("a missing agent command is reported clearly", async () => {
  const { id } = dial("ghost");
  const d = await until(() => (detail(id).state === "dropped" ? detail(id) : undefined));
  expect(d.end_reason).toBe(
    "ghost hung up: couldn't start the agent: the agent's command wasn't found: definitely-not-a-real-command-xyz",
  );
}, 30_000);

test("hanging up on a specialist stops its agent", async () => {
  const { id, a } = dial("sleeper");
  const log = join(dir, "ring.db.logs", `${id}.log`);
  await until(() => (readFileSync(log, "utf8").includes("agent running") ? true : undefined));
  // A waiting caller is told the agent process is running, without claiming progress.
  expect(ring("wait", a, "--timeout", "0").out).toMatch(/sleeper's agent process is running \(started \d+s ago\)/);
  ring("hangup", a);
  const text = await until(() => {
    const t = readFileSync(log, "utf8");
    return t.includes("agent exited") ? t : undefined;
  });
  expect(text).toContain("agent exited");
  expect(text).toContain("agent exited (signal SIGTERM)");
}, 30_000);

test("deleting a call right after hanging up still stops its agent", async () => {
  const { id } = dial("sleeper");
  const log = join(dir, "ring.db.logs", `${id}.log`);
  await until(() => (readFileSync(log, "utf8").includes("agent running") ? true : undefined));
  const pid: number = detail(id).agent_pid;
  const db = openDb(env.RING_DB);
  try {
    operatorHangup(db, id);
    deleteCall(db, id);
  } finally {
    db.close();
  }
  const alive = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  try {
    await until(() => (alive() ? undefined : true));
    const text = await until(() => {
      const t = readFileSync(log, "utf8");
      return t.includes("agent exited") ? t : undefined;
    });
    expect(text).toContain("agent exited (signal SIGTERM)");
    expect(text).not.toContain("error:");
  } finally {
    if (alive()) process.kill(-pid, "SIGKILL"); // Don't leave it behind if the test fails.
  }
}, 30_000);

test("the prompt can be piped on stdin", async () => {
  const { id, a } = dial("stdin");
  const reply = ring("wait", a, "--timeout", "15");
  expect(reply.out).toMatch(new RegExp(`got: - Call ID: ${id}. Your handle: ${id}B-[a-z0-9]{6}\\.`));
}, 30_000);

test("unknown specialists and the directory", () => {
  expect(ring("dial", "--to", "nobody", "--as", "x", "hi").err).toContain(
    'No specialist called "nobody". Known specialists: checker, dialer, echo, flaky, follower, ghost, lingerer, quitter, sleeper, stdin.',
  );
  const dirOut = ring("directory").out;
  expect(dirOut).toContain("echo\n  test specialist\n");
  expect(JSON.parse(ring("directory", "--json").out)).toHaveLength(10);
});

test("a conversation with a substantive follow-up ends with both goodbyes", async () => {
  const { id, a } = dial("follower");
  expect(ring("wait", a, "--timeout", "15").out).toContain("first answer");
  const followUp = ring("say", a, "Does that change if the list is empty?", "--timeout", "15");
  expect(followUp.out).toContain("second answer");
  ring("bye", a, "--timeout", "0", "thanks");
  const d = await until(() => (detail(id).state === "ended" ? detail(id) : undefined));
  expect(d.end_reason).toBe("both parties said bye");
  expect(d.messages.map((m: { body: string }) => m.body)).toEqual(
    expect.arrayContaining(["hello", "first answer", "Does that change if the list is empty?", "second answer"]),
  );
}, 40_000);

test("a caller who reopens after the agent's bye hears the agent has left", async () => {
  const { id, a } = dial("lingerer");
  await until(() => (detail(id).state === "closing" ? true : undefined));
  expect(ring("wait", a, "--timeout", "5").out).toContain("said bye");
  ring("say", a, "wait, one correction", "--timeout", "0"); // reopens while the agent is still running
  const d = await until(() => (detail(id).state === "dropped" ? detail(id) : undefined));
  expect(d.end_reason).toBe("lingerer hung up: the agent exited with code 0 without saying bye");
}, 40_000);

test("a second supervisor for the same call doesn't start a second agent", async () => {
  const { id } = dial("sleeper");
  const log = join(dir, "ring.db.logs", `${id}.log`);
  await until(() => (readFileSync(log, "utf8").includes("agent running") ? true : undefined));
  expect(ring("supervise", id).code).toBe(0);
  const text = readFileSync(log, "utf8");
  expect(text).toContain("already started");
  expect(text.match(/agent running/g)).toHaveLength(1);
  ring("operator", "hangup", id);
}, 30_000);

test("a specialist can't place calls", async () => {
  const { a } = dial("dialer");
  expect(ring("wait", a, "--timeout", "15").out).toContain("dial exit 1");
}, 30_000);

test("supervisor keeps writing to its original log if the path becomes a symlink", async () => {
  const { id } = dial("sleeper");
  const path = join(dir, "ring.db.logs", `${id}.log`);
  const original = `${path}.original`;
  const target = `${path}.unrelated`;
  await until(() => (readFileSync(path, "utf8").includes("agent running") ? true : undefined));
  writeFileSync(target, "untouched");
  renameSync(path, original);
  symlinkSync(target, path);
  ring("operator", "hangup", id);
  await until(() => (readFileSync(original, "utf8").includes("agent exited") ? true : undefined));
  expect(ring("supervise", id).code).toBe(1);
  expect(readFileSync(target, "utf8")).toBe("untouched");
}, 30_000);
