import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.ts";
import * as ring from "./index.ts";
import { takeUnread } from "./store.ts";

let dir: string;
let path: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ring-test-"));
  path = join(dir, "test.db");
  db = openDb(path);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("full call lifecycle with mutual bye", async () => {
  const { call, handle: a } = ring.dial(db, "frontend", "What is the /orders contract?");
  expect(call.id).toMatch(/^\d{4}$/);
  expect(call.state).toBe("ringing");
  expect(a).toMatch(new RegExp(`^${call.id}A-[a-z0-9]{6}$`));

  const answered = ring.answer(db, call.id, "backend");
  const b = answered.handle;
  expect(b).toMatch(new RegExp(`^${call.id}B-[a-z0-9]{6}$`));
  expect(answered.call.state).toBe("connected");
  expect(answered.messages.map((m) => m.body)).toEqual(["What is the /orders contract?"]);

  // The "answered" notice alone doesn't wake the caller; it arrives with the first real message.
  expect((await ring.wait(db, a, 0)).status).toBe("timeout");

  ring.say(db, b, "POST /orders with {items}\n");
  ring.say(db, b, "Returns 201 and the order.");
  const reply = await ring.wait(db, a, 1000);
  expect(reply.status).toBe("messages");
  if (reply.status === "messages") {
    expect(reply.messages.map((m) => [m.kind, m.body])).toEqual([
      ["system", "answered the call."],
      ["text", "POST /orders with {items}"],
      ["text", "Returns 201 and the order."],
    ]);
    expect(reply.messages[1]!.from_label).toBe("backend");
  }
  expect((await ring.wait(db, a, 0)).status).toBe("timeout");

  expect(ring.bye(db, a, "thanks").call.state).toBe("closing");
  expect(() => ring.say(db, a, "one more thing")).toThrow(ring.RingError);

  const byeSeen = await ring.wait(db, b, 0);
  expect(byeSeen.status).toBe("messages");
  if (byeSeen.status === "messages") expect(byeSeen.messages.map((m) => [m.kind, m.body])).toEqual([["bye", "thanks"]]);

  expect(ring.bye(db, b, "you're welcome").call.state).toBe("ended");

  // A can still read what arrived after its own bye, then sees the call is over.
  const last = await ring.wait(db, a, 0);
  expect(last.status).toBe("messages");
  expect((await ring.wait(db, a, 0)).status).toBe("over");
  expect(() => ring.say(db, b, "hello?")).toThrow(/over/);
});

test("wait wakes up when another connection writes", async () => {
  const other = openDb(path);
  const { call, handle: a } = ring.dial(db, "x", "hi");
  const { handle: b } = ring.answer(other, call.id, "y");
  takeUnread(db, a);

  setTimeout(() => ring.say(other, b, "late reply"), 200);
  const started = Date.now();
  const r = await ring.wait(db, a, 5000, 25);
  expect(r.status).toBe("messages");
  expect(Date.now() - started).toBeLessThan(2000);
  other.close();
});

test("hangup drops the call and wakes the other side", async () => {
  const { call, handle: a } = ring.dial(db, "x", "hi");
  const { handle: b } = ring.answer(db, call.id, "y");
  expect(ring.hangup(db, b, "gotta go").call.state).toBe("dropped");
  const r = await ring.wait(db, a, 0);
  expect(r.status).toBe("messages");
  if (r.status === "messages") expect(r.messages.at(-1)!.kind).toBe("hangup");
  expect((await ring.wait(db, a, 0)).status).toBe("over");
  expect(() => ring.hangup(db, a)).toThrow(/over/);
});

test("caller can leave messages before the call is answered", () => {
  const { call, handle: a } = ring.dial(db, "x", "first");
  ring.say(db, a, "second");
  expect(ring.answer(db, call.id, "y").messages.map((m) => m.body)).toEqual(["first", "second"]);
});

test("bye before an answer cancels the call; to leave a question open, just dial", async () => {
  const { call, handle: a } = ring.dial(db, "x", "Leave the answer whenever.");
  const r = ring.bye(db, a);
  expect(r).toMatchObject({ cancelled: true, sent: true });
  expect(r.call).toMatchObject({ state: "ended", end_reason: "x cancelled the call before it was answered" });
  expect(() => ring.answer(db, call.id, "y")).toThrow(/is over/);
});

test("talking after the other side's bye withdraws it and reopens the call", async () => {
  const { call, handle: a } = ring.dial(db, "frontend", "hi");
  const { handle: b } = ring.answer(db, call.id, "backend");
  ring.bye(db, a, "thanks!");
  expect(() => ring.say(db, a, "and...")).toThrow(/unless the other side continues/);
  await ring.wait(db, b, 0); // b reads the goodbye (an unread one withholds the send)

  const r = ring.say(db, b, "Wait, one more thing: the API is changing tomorrow.");
  expect(r.reopened).toBe(true);
  expect(r.call.state).toBe("connected");
  expect(ring.getParty(db, a).said_bye).toBe(0);

  const seen = await ring.wait(db, a, 0);
  // (Preceded by the not-yet-read "answered the call." notice.)
  expect(seen.status === "messages" && seen.messages.slice(-2).map((m) => [m.kind, m.body])).toEqual([
    ["system", "backend continued the call, so frontend's bye is withdrawn."],
    ["text", "Wait, one more thing: the API is changing tomorrow."],
  ]);
  // The caller can talk again, and the call ends only after two fresh byes.
  expect(ring.say(db, a, "Good to know, what changes?").reopened).toBe(false);
  await ring.wait(db, b, 0);
  expect(ring.bye(db, b, "Details in the changelog. Bye!").call.state).toBe("closing");
  expect(ring.bye(db, a).call.state).toBe("ended");
});

test("a party that leaves after its bye ends the call", () => {
  const { call, handle: a } = ring.dial(db, "x", "hi");
  const { handle: b } = ring.answer(db, call.id, "librarian");
  expect(ring.leaveAfterBye(db, b)).toBe(false); // hasn't said bye
  ring.bye(db, b);
  expect(ring.leaveAfterBye(db, b)).toBe(true);
  expect(ring.getCall(db, call.id)).toMatchObject({ state: "ended", end_reason: "librarian left after saying bye" });
  expect(() => ring.say(db, a, "one more thing")).toThrow(/over/);
});

test("invalid operations give clear errors", () => {
  expect(() => ring.answer(db, "9999", "y")).toThrow(/No call with ID 9999/);
  const { call } = ring.dial(db, "x", "hi");
  ring.answer(db, call.id, "y");
  expect(() => ring.answer(db, call.id, "z")).toThrow(/already answered by y/);
  expect(() => ring.say(db, "nope", "hi")).toThrow(/No party with handle/);
  expect(() => ring.dial(db, "x", "   ")).toThrow(/empty/);
  expect(() => ring.dial(db, " ", "hi")).toThrow(/Label/);
});

test("handles are case-insensitive", () => {
  const { call } = ring.dial(db, "x", "hi");
  const { handle } = ring.answer(db, call.id, "y");
  expect(ring.say(db, handle.toLowerCase(), "ok").seq).toBeGreaterThan(0);
});

test("listCalls hides finished calls unless asked", () => {
  const open = ring.dial(db, "x", "open").call;
  const done = ring.dial(db, "x", "done");
  ring.hangup(db, done.handle);
  expect(ring.listCalls(db).map((c) => c.id)).toEqual([open.id]);
  expect(ring.listCalls(db, { all: true })).toHaveLength(2);
});

test("calls have the same documented fields wherever they are read", () => {
  db.exec("ALTER TABLE calls ADD COLUMN internal TEXT"); // A new column doesn't leak into the output.
  const { call } = ring.dial(db, "x", "hi");
  const fields = [
    ...["agent_exited_at", "agent_pid", "agent_started_at", "answer_timeout_ms", "closing_deadline_at", "created_at"],
    ...["deadline_at", "end_reason", "id", "idle_timeout_ms", "max_duration_ms", "specialist", "state", "updated_at"],
  ];
  expect(Object.keys(call).sort()).toEqual(fields);
  const [listed] = ring.listCalls(db);
  expect(Object.keys(listed!).sort()).toEqual([...fields, "message_count", "parties"].sort());
});

// --- Stuck calls -------------------------------------------------------------

const H = 3_600_000;
const later = (ms: number) => Date.now() + ms;
const seenAgo = (handle: string, ms: number) =>
  db
    .query("UPDATE parties SET last_seen_at = ? WHERE handle = ?")
    .run(new Date(Date.now() - ms).toISOString(), ring.baseHandle(handle));

test("an unanswered call is dropped after the ring timeout, with a note to the caller", async () => {
  const { call, handle: a } = ring.dial(db, "x", "anyone there?");
  expect(ring.sweep(db, later(23 * H))).toEqual([]);
  expect(ring.sweep(db, later(25 * H))).toEqual([
    { call_id: call.id, state: "dropped", reason: "no answer within 1d" },
  ]);
  expect(ring.getCall(db, call.id)).toMatchObject({ state: "dropped", end_reason: "no answer within 1d" });

  const r = await ring.wait(db, a, 0);
  expect(r.status === "messages" && r.messages.map((m) => [m.kind, m.body])).toEqual([
    ["system", "dropped the call: no answer within 1d."],
  ]);
  expect(() => ring.answer(db, call.id, "y")).toThrow("is over (dropped: no answer within 1d)");
});

test("a connected call is dropped when one party goes inactive", () => {
  const { call, handle: a } = ring.dial(db, "frontend", "hi");
  const { handle: b } = ring.answer(db, call.id, "backend");
  // Everything happened just now; 23h later nobody has been inactive for a day yet.
  expect(ring.sweep(db, later(23 * H))).toEqual([]);
  // Age the call: all messages 30h old, frontend checked in 1h ago, backend not since.
  db.query("UPDATE messages SET created_at = ?").run(new Date(Date.now() - 30 * H).toISOString());
  seenAgo(a, H);
  seenAgo(b, 30 * H);
  expect(ring.sweep(db)).toEqual([{ call_id: call.id, state: "dropped", reason: "backend inactive for over 1d" }]);
});

test("an active party (e.g. one sitting in wait) keeps the call alive", () => {
  const { call, handle: a } = ring.dial(db, "x", "hi");
  const { handle: b } = ring.answer(db, call.id, "y");
  seenAgo(a, 30 * H);
  seenAgo(b, 30 * H);
  // Both parties' last commands and messages were 30h ago.
  db.query("UPDATE messages SET created_at = ?").run(new Date(Date.now() - 30 * H).toISOString());
  expect(ring.findStuckCalls(db).map((s) => s.reason)).toEqual(["x and y inactive for over 1d"]);
  takeUnread(db, a); // x checks in
  expect(ring.findStuckCalls(db).map((s) => s.reason)).toEqual(["y inactive for over 1d"]);
});

test("each call keeps the limits it was dialed with", () => {
  const dial = (ringMs: number, idleMs: number) => ring.dial(db, "x", "hi", undefined, { ringMs, idleMs }).call.id;
  const [short, long, off] = [dial(H, H), dial(48 * H, H), dial(Infinity, Infinity)];
  expect(ring.getCall(db, off)).toMatchObject({ answer_timeout_ms: null, idle_timeout_ms: null });
  expect(ring.sweep(db, later(2 * H)).map((s) => s.call_id)).toEqual([short]);
  expect(ring.sweep(db, later(49 * H)).map((s) => s.reason)).toEqual(["no answer within 2d"]);
  expect(ring.getCall(db, long).state).toBe("dropped");
  ring.answer(db, off, "y");
  expect(ring.sweep(db, later(1000 * H))).toEqual([]);
  expect(ring.getCall(db, off).state).toBe("connected");
});

test("a closing call ends when the other side never says bye", () => {
  const { call, handle: a } = ring.dial(db, "x", "hi");
  ring.answer(db, call.id, "y");
  ring.bye(db, a);
  expect(ring.sweep(db, later(20_000))).toEqual([]);
  expect(ring.sweep(db, later(40_000))).toEqual([
    { call_id: call.id, state: "ended", reason: "no reply to the bye within 30s; the call closes normally" },
  ]);
});

test("bye and hangup record end reasons", () => {
  const one = ring.dial(db, "x", "hi");
  const b1 = ring.answer(db, one.call.id, "y").handle;
  ring.bye(db, one.handle);
  expect(ring.bye(db, b1).call.end_reason).toBe("both parties said bye");
  const two = ring.dial(db, "x", "hi");
  expect(ring.hangup(db, two.handle, "wrong number").call.end_reason).toBe("x hung up: wrong number");
});

test("durations parse and format", () => {
  expect(ring.parseDuration("90s")).toBe(90_000);
  expect(ring.parseDuration("30m")).toBe(30 * 60_000);
  expect(ring.parseDuration("2d")).toBe(48 * H);
  expect(ring.parseDuration("120")).toBe(120_000);
  expect(ring.parseDuration("off")).toBe(Infinity);
  expect(() => ring.parseDuration("soon")).toThrow(ring.RingError);
  expect(() => ring.parseDuration("5s")).toThrow(/minimum/);
  expect(ring.formatDuration(24 * H)).toBe("1d");
  expect(ring.formatDuration(90 * 60_000)).toBe("90m");
  expect(ring.timeoutsFromEnv({ RING_IDLE_TIMEOUT: "off" }).idleMs).toBe(Infinity);
});

test("messages over the size limit are refused", () => {
  const { handle } = ring.dial(db, "x", "hi");
  expect(() => ring.say(db, handle, "x".repeat(ring.MAX_MESSAGE_BYTES + 1))).toThrow(
    /too long \(65 KB; the limit is 64 KB\)/,
  );
  expect(ring.say(db, handle, "x".repeat(ring.MAX_MESSAGE_BYTES)).seq).toBeGreaterThan(0);
});

test("a call to a specialist is dropped at its deadline even if everyone is active", () => {
  const target = { name: "archivist", maxConcurrent: 1, maxDurationMs: H };
  const { call } = ring.dial(db, "frontend", "question", target);
  expect(call.deadline_at).not.toBeNull();
  expect(ring.countOpenCalls(db, "archivist")).toBe(1);
  expect(ring.sweep(db, later(0.5 * H))).toEqual([]);
  expect(ring.sweep(db, later(1.5 * H))).toEqual([
    { call_id: call.id, state: "dropped", reason: "the call went over archivist's 1h limit" },
  ]);
  // A dead supervisor no longer keeps the specialist busy.
  expect(ring.countOpenCalls(db, "archivist")).toBe(0);
});

// --- Trust and supervision -----------------------------------------------------

test("handles are secret: bare or wrong handles are refused", () => {
  const { call, handle: a } = ring.dial(db, "x", "hi");
  expect(() => ring.say(db, `${call.id}A`, "hi")).toThrow(/needs its secret part/);
  expect(() => ring.say(db, `${call.id}A-zzzzzz`, "hi")).toThrow(/Wrong secret/);
  expect(ring.say(db, a.toLowerCase(), "ok").seq).toBeGreaterThan(0); // case-insensitive
  // Secrets never leave ring in listings.
  expect(JSON.stringify([ring.listCalls(db), ring.callDetail(db, call.id)])).not.toContain(a.split("-")[1]!);
  expect(Object.keys(ring.getParties(db, call.id)[0]!)).not.toContain("secret");
});

test("parties from before secret handles keep working with bare handles", () => {
  const { call } = ring.dial(db, "x", "hi");
  db.query("UPDATE parties SET secret = NULL").run();
  expect(ring.say(db, `${call.id}A`, "legacy").seq).toBeGreaterThan(0);
});

test("calls to specialists can't be answered by hand", () => {
  const { call } = ring.dial(db, "x", "hi", { name: "archivist", maxConcurrent: 2, maxDurationMs: H });
  expect(() => ring.answer(db, call.id, "sneaky")).toThrow(/ring answers it/);
});

test("the operator can hang up any call", () => {
  const { call } = ring.dial(db, "x", "hi");
  expect(ring.operatorHangup(db, call.id, "enough").call).toMatchObject({
    state: "dropped",
    end_reason: "the operator hung up: enough",
  });
});

// --- What a waiting party is told ----------------------------------------------

test("waiting status states observable facts only", () => {
  const adhoc = ring.dial(db, "x", "q");
  expect(ring.waitingStatus(db, adhoc.handle)).toMatch(/^Nobody has answered yet \(dialed \d+s ago\)\.$/);
  const b = ring.answer(db, adhoc.call.id, "backend").handle;
  expect(ring.waitingStatus(db, adhoc.handle)).toMatch(
    /^On the other side: backend last used ring \d+s ago; it hasn't sent a message yet\.$/,
  );
  ring.say(db, b, "hi");
  ring.bye(db, b);
  expect(ring.waitingStatus(db, adhoc.handle)).toContain("its last message was 0s ago; it has said bye");

  const specialistCall = ring.dial(db, "x", "q", { name: "archivist", maxConcurrent: 5, maxDurationMs: H });
  // Ring answering on the specialist's behalf isn't the agent using ring.
  expect(ring.waitingStatus(db, specialistCall.handle)).toBe(
    "On the other side: archivist's agent process hasn't started; archivist hasn't used ring yet; it hasn't sent a message yet.",
  );
  ring.recordAgentStart(db, specialistCall.call.id, process.pid); // A live process stands in for the agent.
  expect(ring.waitingStatus(db, specialistCall.handle)).toMatch(
    /^On the other side: archivist's agent process is running \(started \d+s ago\);/,
  );
  // A dead process with no recorded exit: the supervisor was killed along with it.
  const dead = Bun.spawnSync(["true"]).pid;
  ring.recordAgentStart(db, specialistCall.call.id, dead);
  expect(ring.waitingStatus(db, specialistCall.handle)).toStartWith(
    "On the other side: archivist's agent process is no longer running;",
  );
  ring.recordAgentExit(db, specialistCall.call.id);
  expect(ring.waitingStatus(db, specialistCall.handle)).toStartWith(
    "On the other side: archivist's agent process has exited;",
  );
  // Never claims progress.
  expect(ring.waitingStatus(db, specialistCall.handle)).not.toMatch(/working|thinking|busy/i);
});

test("labels must be single-line printable text on both sides", () => {
  const { call } = ring.dial(db, "Équipe 🚲", "hello");
  for (const label of ["x\ny", "a\tb", "x\r", "x\x1b[0m", "x\u2028y", "x\u202ey"]) {
    expect(() => ring.dial(db, label, "hi")).toThrow(/single line/);
    expect(() => ring.answer(db, call.id, label)).toThrow(/single line/);
  }
});
