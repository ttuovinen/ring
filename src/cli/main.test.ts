import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string;
let env: Record<string, string | undefined>;
const CLI = join(import.meta.dir, "..", "cli", "main.ts");

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ring-cli-"));
  const specialists = join(dir, "specialists");
  mkdirSync(specialists);
  for (const name of ["zebra", "echo"]) {
    writeFileSync(join(specialists, `${name}.md`), "---\ndescription: test specialist\ncommand: bun\n---\nTest role.");
  }
  env = { ...process.env, RING_SPECIALISTS: specialists, RING_DB: join(dir, "cli.db"), RING_WAIT_TIMEOUT: "0" };
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Read a process's stdout to the end. The first time `text` has appeared, call `then` (once) while
 * the process is still running: for acting on what the process printed instead of sleeping.
 */
async function readAll(stream: ReadableStream<Uint8Array>, text: string, then: () => void): Promise<string> {
  const decoder = new TextDecoder();
  let seen = "";
  let acted = false;
  for await (const chunk of stream) {
    seen += decoder.decode(chunk, { stream: true });
    if (!acted && seen.includes(text)) {
      acted = true;
      then();
    }
  }
  return seen;
}

function ring(args: string[], stdin?: string) {
  const p = Bun.spawnSync(["bun", CLI, ...args], { env, stdin: stdin === undefined ? "ignore" : Buffer.from(stdin) });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

test("two parties talk through the CLI", () => {
  const dial = ring(["dial", "--as", "frontend", "--json", "Need", "the", "contract"]);
  expect(dial.code).toBe(0);
  const { call_id, handle: a } = JSON.parse(dial.out);

  expect(a).toMatch(new RegExp(`^${call_id}A-[a-z0-9]{6}$`));
  const answer = ring(["answer", call_id, "--as", "backend", "--json"]);
  expect(answer.code).toBe(0);
  const { handle: b, messages } = JSON.parse(answer.out);
  expect(b).toMatch(new RegExp(`^${call_id}B-[a-z0-9]{6}$`));
  expect(messages[0].body).toBe("Need the contract");

  expect(ring(["say", b, "-"], "line one\nline two").code).toBe(0);
  const wait = ring(["wait", a, "--timeout", "2"]);
  expect(wait.code).toBe(0);
  expect(wait.out).toContain("  line one\n  line two");

  const quiet = ring(["wait", a, "--timeout", "0"]);
  expect(quiet.code).toBe(0); // a quiet line isn't an error
  expect(quiet.out).toContain("No reply yet");
  expect(quiet.out).toContain(`ring wait ${a}`);
  expect(ring(["bye", a, "--timeout", "0"]).code).toBe(0);
  expect(ring(["bye", b, "--timeout", "0", "cheers"]).out).toContain("has ended");
  expect(ring(["wait", a, "--timeout", "0"]).code).toBe(0); // reads B's bye
  expect(ring(["wait", a, "--timeout", "0"]).code).toBe(0);
  const over = ring(["wait", a, "--timeout", "0"]);
  expect(over.code).toBe(0);
  expect(over.out).toContain("is over");

  const log = ring(["log", a]);
  expect(log.out).toContain("ended");
  expect(log.out).toContain(`backend (${call_id}B) said bye:\n  cheers`);
});

test("\\n in argument text becomes a line break; stdin is verbatim", () => {
  const { call_id, handle: a } = JSON.parse(ring(["dial", "--as", "x", "--json", "hi"]).out);
  const b = JSON.parse(ring(["answer", call_id, "--as", "y", "--json"]).out).handle;
  ring(["say", b, "line one\\n\\nline two, literal \\\\n kept"]);
  ring(["say", b, "-"], "stdin keeps \\n as typed");
  const msgs = JSON.parse(ring(["wait", a, "--timeout", "0", "--json"]).out).messages;
  expect(msgs.filter((m: { kind: string }) => m.kind === "text").map((m: { body: string }) => m.body)).toEqual([
    "line one\n\nline two, literal \\n kept",
    "stdin keeps \\n as typed",
  ]);
});

test("say sends and waits in one command; bye confirms and says how the call ends", async () => {
  const { call_id, handle: a } = JSON.parse(ring(["dial", "--as", "x", "--json", "hi"]).out);
  const b = JSON.parse(ring(["answer", call_id, "--as", "y", "--json"]).out).handle;

  // B replies later, while A is waiting inside its say.
  const proc = Bun.spawn(["bun", CLI, "say", a, "--timeout", "15", "Question?"], { env, stdout: "pipe" });
  const out = await readAll(proc.stdout, "Waiting for the reply...", () => ring(["say", b, "Answer!"]));
  expect(await proc.exited).toBe(0);
  expect(out).toContain("Waiting for the reply...");
  expect(out).toContain("Answer!");
  expect(out).toContain(`ring say ${a} "<message>"`);
  expect(out).not.toContain("--wait");

  const quick = ring(["say", a, "--timeout", "0", "Anyone?"]); // act, return at once
  expect(quick.code).toBe(0);
  expect(quick.out).toContain("Sent message");
  expect(quick.out).not.toContain("ring wait");

  const waited = ring(["say", a, "--timeout", "0.2", "Still there?"]);
  expect(waited.out).toContain(`No reply in 0.2s. Call ${call_id} is open.`);
  expect(waited.out).toContain("Stopping? Tell your user the call is still open.");
  expect(waited.out).toContain(`Keep waiting: ring wait ${a}`); // not "say again"
  expect(JSON.parse(ring(["say", a, "--timeout", "0", "--json", "Hello?"]).out)).toMatchObject({
    call_id,
    reopened: false,
  });

  const bye = ring(["bye", a, "--timeout", "0"]);
  expect(bye.out).toContain("You said bye. The call ends when");
  expect(bye.out).toContain("or after 30s");
  expect(ring(["say", a, "--timeout", "abc", "x"]).err).toContain("--timeout must be");
});

test("wait hints keep the chosen timeout", () => {
  const { handle: a } = JSON.parse(ring(["dial", "--as", "x", "--json", "hi"]).out);
  const p = Bun.spawnSync(["bun", CLI, "wait", a, "--timeout", "0"], { env: { ...env, RING_WAIT_TIMEOUT: undefined } });
  expect(p.exitCode).toBe(0);
  expect(p.stdout.toString()).toContain(`Keep waiting: ring wait ${a} --timeout 0`);
  expect(p.stdout.toString()).toContain("Nobody has answered yet");
});

test("what was printed before a wait survives the process being killed", async () => {
  const { call_id, handle: a } = JSON.parse(ring(["dial", "--as", "x", "--json", "hi"]).out);
  ring(["answer", call_id, "--as", "y"]);
  const proc = Bun.spawn(["bun", CLI, "say", a, "--timeout", "30", "Question?"], { env, stdout: "pipe" });
  // Once it is sent and waiting, kill it: the output so far must already have reached us.
  const out = await readAll(proc.stdout, "Waiting for the reply...", () => proc.kill("SIGKILL"));
  expect(out).toContain("Sent message");
  expect(out).toContain("Waiting for the reply...");
});

test("help only in command position; -- lets messages start with a dash", () => {
  const { call_id, handle: a } = JSON.parse(ring(["dial", "--as", "x", "--json", "hi"]).out);
  const r = ring(["say", a, "-h"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("Unknown option '-h'");
  expect(ring(["say", a, "--", "--force is needed", "-h"]).code).toBe(0);
  expect(ring(["operator", "log", call_id]).out).toContain("--force is needed -h");
  expect(ring(["wait", "--help"]).out).toStartWith("ring ");
});

test("reading other calls needs the operator commands", () => {
  const { call_id, handle: a } = JSON.parse(ring(["dial", "--as", "x", "--json", "hi"]).out);
  // Agent-facing errors never point at human-only commands.
  expect(ring(["status"]).err).not.toContain("operator");
  expect(ring(["log", call_id]).err).not.toContain("operator");
  expect(ring(["log", call_id]).err).toContain("full handle");
  expect(ring(["log", `${call_id}A`]).err).toContain("needs its secret part");
  expect(ring(["log", a]).out).toContain(`Call ${call_id}`);
  expect(ring(["operator", "status"]).out).toContain(call_id);
  expect(ring(["operator", "hangup", call_id, "test"]).out).toContain(`Hung up call ${call_id}`);
  expect(ring(["operator", "frobnicate"]).err).toContain("Unknown operator command");
});

test("operators can recover a handle by public ID, and no other view discloses secrets", () => {
  const { call_id, handle: a } = JSON.parse(ring(["dial", "--as", "x", "--json", "hi"]).out);
  const b = JSON.parse(ring(["answer", call_id, "--as", "y", "--json"]).out).handle as string;
  const secrets = [a, b].map((h) => h.split("-")[1]!);

  const recovered = ring(["operator", "handle", `${call_id}A`]);
  expect(recovered.out).toContain(a);
  expect(JSON.parse(ring(["operator", "handle", `${call_id}B`, "--json"]).out)).toEqual({
    party: `${call_id}B`,
    handle: b,
  });
  expect(ring(["operator", "handle", "0000A"]).err).toContain("No party");

  expect(ring(["say", b, "something"]).code).toBe(0);
  function checkView(args: string[], marker: string, code = 0) {
    const result = ring(args);
    expect(result.code).toBe(code);
    expect(code ? result.err : result.out).toContain(marker);
    for (const secret of secrets) {
      expect(result.out).not.toContain(secret);
      expect(result.err).not.toContain(secret);
    }
  }
  for (const flags of [[], ["--json"]]) {
    checkView(["operator", "status", "--all", ...flags], call_id);
    checkView(["operator", "log", call_id, ...flags], "something");
  }
  checkView(["log", a], "something");
  checkView(["log", `${call_id}A-wrongx`], "Wrong secret", 1);
  checkView(["directory"], "echo");
});

test("unknown specialists and the directory list configured names in order", () => {
  const unknown = ring(["dial", "--to", "nobody", "--as", "x", "hi"]);
  expect(unknown.code).toBe(1);
  expect(unknown.err).toContain("Known specialists: echo, zebra.");
  expect(ring(["directory"]).out).toContain("echo\n  test specialist\n");
  expect(JSON.parse(ring(["directory", "--json"]).out).map((s: { name: string }) => s.name)).toEqual(["echo", "zebra"]);
});

test("help is a short core plus topics", () => {
  const core = ring(["help"]).out;
  expect(core.split("\n").length).toBeLessThanOrEqual(40);
  expect(core).toContain('ring say <handle> "<message>"');
  expect(core).toContain("topics: messages, waiting, specialists, operator, all");
  expect(ring(["help", "waiting"]).out).toContain("Exit codes");
  expect(ring(["help", "messages"]).out).toContain("heredoc");
  expect(ring(["operator", "--help"]).out).toStartWith("Operator commands");
  expect(ring(["help", "all"]).out).toContain("Stuck calls");
  expect(ring(["help", "directory"]).out).toStartWith("Specialists");
  for (const cmd of ["dashboard", "cleanup"]) {
    expect(ring(["help", cmd]).out).toStartWith("Operator commands");
  }
  expect(ring(["help", "nope"]).err).toContain('No help topic "nope"');
});

test("every received message comes with the same hints", () => {
  const { call_id, handle: a } = JSON.parse(ring(["dial", "--as", "x", "--json", "q1"]).out);
  const b = JSON.parse(ring(["answer", call_id, "--as", "y", "--json"]).out).handle;
  function checkHints() {
    const reply = ring(["wait", a, "--timeout", "0"]);
    expect(reply.code).toBe(0);
    expect(reply.out).toContain(`ring say ${a} "<message>"`);
    expect(reply.out).toContain(`ring wait ${a}`);
    expect(reply.out).toContain(`ring bye ${a}`);
    expect(reply.out).toContain("can't wake you");
  }
  ring(["say", b, "r1"]);
  checkHints();
  ring(["say", a, "q2"]);
  ring(["say", b, "r2"]);
  checkHints();
});

test("a goodbye keeps its own hints", () => {
  const { call_id, handle: a } = JSON.parse(ring(["dial", "--as", "x", "--json", "q1"]).out);
  const b = /Your private handle: (\S+)/.exec(ring(["answer", call_id]).out)![1]!;
  ring(["bye", a, "--timeout", "0"]);
  const out = ring(["wait", b, "--timeout", "0"]).out;
  expect(out).toContain("said bye. Say bye to end the call:");
  expect(out).not.toContain("can't wake you");
});

test("errors exit 1 with a message", () => {
  const r = ring(["answer", "0000"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("No call with ID 0000");
  expect(ring(["dial", "--bogus"]).code).toBe(1);
  expect(ring(["frobnicate"]).err).toContain("Unknown command");
});

test("ordinary mistakes get a plain message, not a stack trace", () => {
  const plain = (r: { code: number; err: string }, text: string) => {
    expect(r.code).toBe(1);
    expect(r.err).toContain(text);
    expect(r.err.trim().split("\n")).toHaveLength(1);
  };
  const missing = join(dir, "missing.txt");
  plain(ring(["dial", "--file", missing]), `Can't read --file ${missing}`);
  plain(ring(["upgrade", "--check", "--version", "0.0.1"]), "can't be combined with --version");

  const badEnv = { ...env, RING_WAIT_TIMEOUT: "abc" };
  const run = (...args: string[]) => {
    const p = Bun.spawnSync(["bun", CLI, ...args], { env: badEnv });
    return { code: p.exitCode, err: p.stderr.toString() };
  };
  plain(run("dial", "hi"), "RING_WAIT_TIMEOUT must be a number of seconds");
  expect(run("--version").code).toBe(0);
});

test("only the caller's timeouts govern a call", () => {
  const as = (vars: Record<string, string>, ...args: string[]) =>
    Bun.spawnSync(["bun", CLI, ...args], { env: { ...env, ...vars } }).stdout.toString();
  const { handle } = JSON.parse(as({ RING_ANSWER_TIMEOUT: "2h", RING_IDLE_TIMEOUT: "off" }, "dial", "--json", "hi"));
  as({ RING_ANSWER_TIMEOUT: "1m", RING_IDLE_TIMEOUT: "1m" }, "cleanup");
  expect(JSON.parse(ring(["log", handle, "--json"]).out)).toMatchObject({
    state: "ringing",
    answer_timeout_ms: 7_200_000,
    idle_timeout_ms: null,
  });
});

test("text and --file together are refused, and nothing is sent", () => {
  const file = join(dir, "message.txt");
  writeFileSync(file, "from file");
  const { handle } = JSON.parse(ring(["dial", "--json", "hi"]).out);
  const r = ring(["say", handle, "typed text", "--file", file]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("not both");
  expect(JSON.parse(ring(["log", handle, "--json"]).out).messages).toHaveLength(1);
  expect(ring(["say", handle, "--file", file]).code).toBe(0);
});

test("a dashboard whose port is taken says so and exits", () => {
  const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  try {
    const p = Bun.spawnSync(["bun", CLI, "dashboard", "--port", String(taken.port)], { env, timeout: 10_000 });
    expect(p.exitCode).toBe(1);
    expect(p.stderr.toString()).toStartWith(`error: Port ${taken.port} is already in use`);
  } finally {
    taken.stop(true);
  }
}, 15_000);

test("dial prints a line that works for an agent with no setup", () => {
  const { call_id, handoff } = JSON.parse(ring(["dial", "--as", "x", "--json", "hi"]).out);
  expect(handoff).toBe(`Answer ring call ${call_id}. Run \`ring help\` first.`);
  const output = ring(["dial", "--as", "x", "hi"]).out;
  const [share, secret] = output.split("--- Private");
  expect(share).toContain("Before running another command");
  expect(share).toContain("in a chat message");
  expect(share).toMatch(/paste this line to the other agent:\n {2}Answer ring call \d{4}\. Run `ring help` first\./);
  expect(share).not.toMatch(/\d+A-|ring wait/);
  expect(secret).toContain("do not share");
  expect(secret).toMatch(/Your handle: (\d+A-\w+)\nAfter sending the invitation in chat, run:\n {2}ring wait \1/);
});

test("an update lets the caller keep waiting while the other side investigates", () => {
  const { call_id, handle: caller } = JSON.parse(ring(["dial", "--json", "What changed?"]).out);
  const answer = ring(["answer", call_id]).out;
  const callee = /Your private handle: (\S+)/.exec(answer)![1]!;
  expect(answer).toContain("They can see that you answered. Take your time");
  expect(answer).toContain(`ring say ${callee} "<message>"`);
  expect(answer).not.toContain("ring wait"); // whoever answers speaks first
  const update = ring(["say", callee, "--timeout", "0", "Checking the code."]);
  expect(update.code).toBe(0);
  expect(update.out).toContain("Sent message");
  expect(update.out).not.toContain("ring wait");
  expect(ring(["wait", caller]).out).toContain("Checking the code.");
  expect(ring(["wait", caller]).out).toContain(`Call ${call_id} is open.`);
  ring(["say", callee, "We retry twice."]);
  expect(ring(["wait", caller]).out).toContain("We retry twice.");
});
