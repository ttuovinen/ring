import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.ts";
import * as ring from "./index.ts";
import { takeUnread } from "./store.ts";

let db: Database;
let dir: string;
let t: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ring-life-"));
  db = openDb(join(dir, "life.db"));
  t = Date.parse("2026-12-15T10:00:00.000Z");
  ring.setClock(() => t);
});
afterEach(() => {
  ring.setClock(null);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A connected call with both sides having read the opening exchange. */
function connected() {
  const { call, handle: a } = ring.dial(db, "frontend", "hi");
  const { handle: b } = ring.answer(db, call.id, "backend");
  takeUnread(db, a);
  return { id: call.id, a, b };
}
const bodies = (ms: ring.Message[]) => ms.map((m) => m.body);

// --- Crossing messages ---------------------------------------------------------

test("say with unread ordinary text sends and delivers the earlier messages", () => {
  const { a, b } = connected();
  ring.say(db, b, "answer #3");
  const r = ring.say(db, a, "question #4");
  expect(r).toMatchObject({ sent: true, withheld: null });
  expect(bodies(r.pending)).toEqual(["answer #3"]);
  expect(r.pending.every((m) => m.seq < r.seq!)).toBe(true);
  expect(takeUnread(db, a)).toEqual([]); // already delivered, not repeated
});

test("say with an unread goodbye is withheld and shows the goodbye", () => {
  const { id, a, b } = connected();
  ring.bye(db, b, "thanks!");
  const r = ring.say(db, a, "one more thing");
  expect(r).toMatchObject({ sent: false, seq: null, withheld: "goodbye" });
  expect(r.pending.map((m) => [m.kind, m.body])).toEqual([["bye", "thanks!"]]);
  expect(ring.getMessages(db, id).some((m) => m.body === "one more thing")).toBe(false);
  // Having seen it, a deliberate say withdraws the goodbye.
  expect(ring.say(db, a, "one more thing")).toMatchObject({ sent: true, reopened: true });
});

test("a goodbye after unread text in the same batch still withholds say", () => {
  const { a, b } = connected();
  ring.say(db, b, "also this");
  ring.bye(db, b);
  const r = ring.say(db, a, "reply");
  expect(r.sent).toBe(false);
  expect(r.pending.map((m) => m.kind)).toEqual(["text", "bye"]);
});

test("bye with unread substantive text is withheld", () => {
  const { id, a, b } = connected();
  ring.say(db, b, "actually, the schema changed");
  const r = ring.bye(db, a, "thanks");
  expect(r).toMatchObject({ sent: false, withheld: "text", cancelled: false });
  expect(bodies(r.pending)).toEqual(["actually, the schema changed"]);
  expect(ring.getCall(db, id).state).toBe("connected");
  expect(ring.getParty(db, a).said_bye).toBe(0);
  expect(ring.bye(db, a, "thanks").sent).toBe(true); // after reading it
});

test("bye is withheld when unread text and a goodbye arrive together", () => {
  const { id, a, b } = connected();
  ring.say(db, b, "one last correction");
  ring.bye(db, b, "cheers");

  const r = ring.bye(db, a, "thanks");
  expect(r).toMatchObject({ sent: false, withheld: "text" });
  expect(r.pending.map((m) => [m.kind, m.body])).toEqual([
    ["text", "one last correction"],
    ["bye", "cheers"],
  ]);
  expect(ring.getCall(db, id).state).toBe("closing");
  expect(ring.getParty(db, a).said_bye).toBe(0);
  expect(ring.bye(db, a, "thanks")).toMatchObject({ sent: true, pending: [], call: { state: "ended" } });
});

test("bye against an unread goodbye alone reciprocates and ends the call", () => {
  const { id, a, b } = connected();
  ring.bye(db, b, "cheers");
  const r = ring.bye(db, a, "bye!");
  expect(r.sent).toBe(true);
  expect(bodies(r.pending)).toEqual(["cheers"]);
  expect(ring.getCall(db, id)).toMatchObject({
    state: "ended",
    end_reason: "both parties said bye",
    closing_deadline_at: null,
  });
});

test("system notices don't count as substantive replies", () => {
  const { call, handle: a } = ring.dial(db, "frontend", "hi");
  ring.answer(db, call.id, "backend"); // leaves an unread "answered the call." notice
  const r = ring.bye(db, a);
  expect(r.sent).toBe(true);
  expect(r.cancelled).toBe(false);
});

// --- Gap-aware log ---------------------------------------------------------------

test("a partial log never advances the cursor past unseen incoming messages", () => {
  const { a, b } = connected();
  for (const n of [1, 2, 3, 4]) ring.say(db, b, `m${n}`);
  const unreadBefore = ring.getParty(db, a).last_read_seq;
  const tail = ring.readLog(db, a, { last: 1 });
  expect(bodies(tail.messages)).toEqual(["m4"]);
  expect(tail.cursor).toBe(unreadBefore); // m1..m3 are unseen, so nothing advances
  expect(tail.gap).toMatchObject({ unread_count: 3 });
  expect(bodies(takeUnread(db, a))).toEqual(["m1", "m2", "m3", "m4"]); // repetition, not a silent skip
});

test("--after shows later messages and advances only as far as it can", () => {
  const { a, b } = connected();
  ring.say(db, b, "m1");
  ring.say(db, b, "m2");
  const all = ring.getMessages(db, ring.getParty(db, a).call_id);
  const first = all.find((m) => m.body === "m1")!.seq;
  const r = ring.readLog(db, a, { after: first });
  expect(bodies(r.messages)).toEqual(["m2"]);
  expect(r.gap).toMatchObject({ first_unread_seq: first });
  const full = ring.readLog(db, a);
  expect(full.gap).toBeNull();
  expect(full.cursor).toBe(all.at(-1)!.seq);
  expect(full.newly_read).toBe(2); // the system "answered" notice isn't counted
  expect(ring.readLog(db, a).newly_read).toBe(0); // nothing new the second time
});

test("reading your log counts as activity; operator reads leave participant state alone", () => {
  const { id, a, b } = connected();
  ring.say(db, b, "unread");
  t += 60_000;
  const before = db.query("SELECT handle, last_read_seq, last_seen_at FROM parties ORDER BY handle").all();
  ring.callDetail(db, id);
  ring.listCalls(db, { all: true });
  expect(db.query("SELECT handle, last_read_seq, last_seen_at FROM parties ORDER BY handle").all()).toEqual(before);
  ring.readLog(db, a);
  expect(ring.getParty(db, a).last_seen_at).toBe(new Date(t).toISOString());
});

// --- Closing deadlines -------------------------------------------------------------

test("the first goodbye persists a 30s deadline that a sweep enforces", () => {
  const { id, a } = connected();
  ring.bye(db, a);
  expect(ring.getCall(db, id).closing_deadline_at).toBe(new Date(t + 30_000).toISOString());
  t += 29_000;
  expect(ring.sweep(db)).toEqual([]);
  t += 2_000;
  expect(ring.sweep(db)).toEqual([
    { call_id: id, state: "ended", reason: "no reply to the bye within 30s; the call closes normally" },
  ]);
  expect(ring.getCall(db, id)).toMatchObject({ state: "ended", closing_deadline_at: null });
});

test("a correction just before expiry reconnects the call; just after, it is over", () => {
  for (const [offset, ok] of [
    [29_000, true],
    [31_000, false],
  ] as const) {
    const { id, a, b } = connected();
    ring.bye(db, a);
    takeUnread(db, b);
    t += offset;
    if (ok) {
      expect(ring.say(db, b, "wait, a correction")).toMatchObject({ sent: true, reopened: true });
      expect(ring.getCall(db, id)).toMatchObject({ state: "connected", closing_deadline_at: null });
    } else {
      expect(() => ring.say(db, b, "too late")).toThrow(/is over/);
      expect(ring.getCall(db, id).state).toBe("ended"); // the expiry committed despite the error
    }
    t += 60_000;
  }
});

test("waits notice expiry, and a bye on an expired call reports it is over", async () => {
  const { id, a, b } = connected();
  ring.bye(db, a);
  t += 31_000;
  expect((await ring.wait(db, b, 0)).status).toBe("messages"); // the goodbye itself, then...
  expect((await ring.wait(db, b, 0)).status).toBe("over");
  expect(ring.getCall(db, id).state).toBe("ended");
  expect(() => ring.bye(db, b)).toThrow(/is over/);
});

test("simultaneous goodbyes end the call and clear the deadline", () => {
  const { id, a, b } = connected();
  ring.bye(db, a);
  ring.bye(db, b); // b never read a's goodbye: delivered and reciprocated
  expect(ring.getCall(db, id)).toMatchObject({ state: "ended", closing_deadline_at: null });
});

test("a goodbye still expires after reopening the database", () => {
  const { id, a } = connected();
  ring.bye(db, a);
  db.close();
  db = openDb(join(dir, "life.db"));
  t += 45_000;
  expect(ring.sweep(db)).toHaveLength(1);
  expect(ring.getCall(db, id).state).toBe("ended");
});

test("a goodbye recorded before deadlines were persisted expires 30s after its last message", () => {
  const { id, a } = connected();
  ring.bye(db, a);
  db.query("UPDATE calls SET closing_deadline_at = NULL WHERE id = ?").run(id);
  t += 10_000;
  expect(ring.sweep(db)).toEqual([]);
  t += 25_000;
  expect(ring.sweep(db)).toHaveLength(1);
});

test("closing words and hangup reasons obey the byte limit", () => {
  const { a } = connected();
  const big = "x".repeat(ring.MAX_MESSAGE_BYTES + 1);
  expect(() => ring.bye(db, a, big)).toThrow(/too long/);
  expect(() => ring.hangup(db, a, big)).toThrow(/too long/);
});

// --- Operator actions ----------------------------------------------------------------

test("the operator can hang up a closing call once, which clears its goodbye deadline", () => {
  const { id, a } = connected();
  ring.bye(db, a);
  expect(ring.operatorHangup(db, id).call).toMatchObject({ state: "dropped", closing_deadline_at: null });
  expect(ring.getMessages(db, id).at(-1)).toMatchObject({
    kind: "system",
    body: "dropped the call: the operator hung up.",
  });
  expect(() => ring.operatorHangup(db, id)).toThrow(/is over/);
});

const target: ring.DialTarget = { name: "librarian", maxConcurrent: 5, maxDurationMs: 600_000 };

test("a specialist's execution budget starts when the call connects", () => {
  const { call } = ring.dial(db, "frontend", "q", target);
  expect(call.deadline_at).toBe(new Date(t + 600_000).toISOString());
});

test("upgrading backfills a specialist's budget from its old deadline", () => {
  const path = join(dir, "old.db");
  const old = openDb(path);
  old.exec("PRAGMA user_version = 5");
  old.exec("DROP INDEX calls_by_specialist");
  old.exec("ALTER TABLE calls RENAME COLUMN specialist TO number");
  old.exec("CREATE INDEX calls_by_number ON calls (number, state)");
  old.exec("ALTER TABLE calls DROP COLUMN max_duration_ms");
  old.exec("ALTER TABLE calls DROP COLUMN closing_deadline_at");
  old.exec("ALTER TABLE calls DROP COLUMN answer_timeout_ms");
  old.exec("ALTER TABLE calls DROP COLUMN idle_timeout_ms");
  for (const cut of ["parent_call_id TEXT", "depth INTEGER NOT NULL DEFAULT 0", "approval TEXT"])
    old.exec(`ALTER TABLE calls ADD COLUMN ${cut}`);
  old
    .query(
      "INSERT INTO calls (id, state, created_at, updated_at, number, deadline_at) VALUES ('9999','connected','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','n','2026-01-01T00:10:00.000Z')",
    )
    .run();
  old.close();
  const upgraded = openDb(path);
  expect(upgraded.query("SELECT specialist, max_duration_ms AS m, closing_deadline_at AS c FROM calls").get()).toEqual({
    specialist: "n",
    m: 600_000,
    c: null,
  });
  upgraded.close();
});

test("only one supervisor can claim a call's agent, and never after a hangup", () => {
  const first = ring.dial(db, "frontend", "q", { name: "n", maxConcurrent: 5, maxDurationMs: 60_000 });
  expect(ring.claimAgentStart(db, first.call.id)).toBe(true);
  expect(ring.claimAgentStart(db, first.call.id)).toBe(false);

  const hungUp = ring.dial(db, "frontend", "q", { name: "n", maxConcurrent: 5, maxDurationMs: 60_000 });
  ring.hangup(db, hungUp.calleeHandle!, "gone");
  expect(ring.claimAgentStart(db, hungUp.call.id)).toBe(false);
});
