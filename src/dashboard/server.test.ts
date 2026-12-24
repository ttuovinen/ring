import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../core/db.ts";
import * as ring from "../core/index.ts";
import { startDashboard } from "./server.ts";

let dir: string;
let db: Database;
let d: ReturnType<typeof startDashboard>;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ring-dashboard-"));
  db = openDb(join(dir, "d.db"));
  d = startDashboard(db, 0);
});
afterAll(() => {
  d?.stop();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("dashboard pages, data, streams and errors are private and cannot be framed", async () => {
  for (const path of ["/", "/api/snapshot", "/api/history", "/events", "/missing", "/api/calls/1/delete"]) {
    const response = await fetch(d.url + path);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    await response.body?.cancel();
  }
});

test("the dashboard refuses requests addressed to other hosts (DNS rebinding)", async () => {
  const port = d.server.port;
  const get = (host: string) => fetch(`${d.url}/api/snapshot`, { headers: { Host: host } });
  expect((await get(`127.0.0.1:${port}`)).status).toBe(200);
  expect((await get(`localhost:${port}`)).status).toBe(200);
  expect((await get(`evil.example:${port}`)).status).toBe(403);
  expect((await get("127.0.0.1:1")).status).toBe(403);
});

test("operator actions need the page's token and a same-origin request", async () => {
  const page = await (await fetch(d.url)).text();
  const token = /name="ring-token" content="([0-9a-f]{48})"/.exec(page)?.[1];
  expect(token).toBeDefined();

  const post = (id: string, action: string, headers: Record<string, string>) =>
    fetch(`${d.url}/api/calls/${id}/${action}`, { method: "POST", headers, body: JSON.stringify({ reason: "no" }) });

  const first = ring.dial(db, "x", "please").call.id;
  expect((await post(first, "hangup", {})).status).toBe(403);
  expect((await post(first, "hangup", { "X-Ring-Token": "wrong" })).status).toBe(403);
  expect((await post(first, "hangup", { "X-Ring-Token": token!, Origin: "https://evil.example" })).status).toBe(403);
  expect(ring.getCall(db, first).state).toBe("ringing");

  expect((await post(first, "hangup", { "X-Ring-Token": token!, Origin: d.url })).status).toBe(200);
  expect(ring.getCall(db, first).end_reason).toBe("the operator hung up: no");
  const again = await post(first, "hangup", { "X-Ring-Token": token! });
  expect(again.status).toBe(409);

  const open = ring.dial(db, "x", "hi").call.id;
  expect((await post(open, "hangup", { "X-Ring-Token": token! })).status).toBe(200);
  expect(ring.getCall(db, open).end_reason).toBe("the operator hung up: no");
  expect((await fetch(`${d.url}/api/calls/${open}/hangup`, { headers: { "X-Ring-Token": token! } })).status).toBe(405);
});

// --- Reader: active vs history, search, export, deletion ---------------------------------

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { logPath, logsDir } from "../specialists/supervisor.ts";
import { type DashboardSnapshot, type DashboardUpdate, dashboardState, trackChanges } from "./changes.ts";
import { historyPage, searchCalls, transcriptMarkdown } from "./history.ts";

function finishedCall(label: string, text: string) {
  const { call, handle: a } = ring.dial(db, label, text);
  const { handle: b } = ring.answer(db, call.id, "responder");
  ring.say(db, b, `reply to ${label}`);
  ring.hangup(db, a, "done");
  return { id: call.id, a, b };
}

test("an open call stays visible after more than 100 finished calls, and history pages are bounded", () => {
  const held = ring.dial(db, "waiting-caller", "please answer me").call.id;
  const ids = new Set<string>();
  for (let i = 0; i < 105; i++) ids.add(finishedCall(`bulk${i}`, `bulk question ${i}`).id);

  const state = dashboardState(db);
  expect(state.active.map((c) => c.id)).toContain(held);
  expect(state.active.find((c) => c.id === held)!.messages.length).toBeGreaterThan(0);
  expect(state.history.calls).toHaveLength(50);
  expect(state.history.calls.every((c) => ring.isFinal(c.state) && !("messages" in c))).toBe(true); // no transcripts in the list
  expect(state.history.calls[0]!.preview.length).toBeGreaterThan(0);

  const seen = new Set(state.history.calls.map((c) => c.id));
  let next = state.history.next;
  while (next) {
    const page = historyPage(db, { before: next, limit: 50 });
    for (const c of page.calls) {
      expect(seen.has(c.id)).toBe(false); // no repeats across pages
      seen.add(c.id);
    }
    next = page.next;
  }
  for (const id of ids) expect(seen.has(id)).toBe(true);
  ring.operatorHangup(db, held);
});

test("a bad history limit falls back to the default", async () => {
  for (const limit of ["abc", "1.5", ""]) {
    const res = await fetch(`${d.url}/api/history?limit=${limit}`);
    expect(res.status).toBe(200);
  }
});

test("search covers participants, specialists, call IDs and message text, with highlightable excerpts", () => {
  const a = finishedCall("zebra-agent", "How does the quokka scheduler retry?");

  const specialistCall = ring.dial(db, "caller-x", "specialist question", {
    name: "wombat",
    maxConcurrent: 5,
    maxDurationMs: 60_000,
  }).call;
  ring.hangup(db, ring.calleeHandle(db, specialistCall.id));

  const byMessage = searchCalls(db, "quokka");
  expect(byMessage.map((h) => h.call.id)).toEqual([a.id]);
  expect(byMessage[0]!.matched_on).toEqual(["message"]);
  const m = byMessage[0]!.matches[0]!;
  expect(m.seq).toBe(1);
  expect(m.match).toBe("quokka");
  expect(m.before + m.match + m.after).toContain("How does the quokka scheduler");

  expect(searchCalls(db, "zebra-agent")[0]!.matched_on).toContain("participant");
  expect(searchCalls(db, "wombat")[0]!.matched_on).toContain("specialist");
  expect(searchCalls(db, a.id)[0]!.call.id).toBe(a.id);
  expect(searchCalls(db, "q")).toEqual([]); // too short to be useful
  expect(searchCalls(db, "100%_")).toEqual([]); // wildcards are literal
});

test("viewing, searching and exporting never change participant state", async () => {
  const c = finishedCall("observer-check", "does reading change anything?");
  const live = ring.dial(db, "live-one", "hello there");
  ring.answer(db, live.call.id, "live-two");
  ring.say(db, live.handle, "unread for the callee");
  const snapshotOf = () =>
    JSON.stringify([
      db.query("SELECT * FROM parties ORDER BY handle").all(),
      db.query("SELECT call_id, seq FROM messages ORDER BY call_id, seq").all(),
      db.query("SELECT id, state, updated_at FROM calls ORDER BY id").all(),
    ]);
  const before = snapshotOf();
  for (const path of [
    "/api/snapshot",
    "/api/history",
    "/api/search?q=hello",
    `/api/calls/${c.id}`,
    `/api/calls/${live.call.id}`,
    `/api/calls/${c.id}/transcript.md`,
    `/api/calls/${c.id}/transcript.md?download=1`,
  ]) {
    expect((await fetch(`${d.url}${path}`)).status).toBe(200);
  }
  expect(snapshotOf()).toBe(before);
  ring.operatorHangup(db, live.call.id);
});

test("Markdown export uses public names and omits handles and CLI guidance", async () => {
  const c = finishedCall("exporter", "Explain the retry policy");
  const md = transcriptMarkdown(db, c.id);
  expect(md).toContain("# exporter and responder");
  expect(md).toContain("**exporter**");
  expect(md).toContain("Explain the retry policy");
  expect(md).toMatch(/- Duration: \d+s/);
  expect(md).not.toContain(c.a.split("-")[1]!);
  expect(md).not.toContain(c.b.split("-")[1]!);
  expect(md).not.toContain(`${c.id}A`);
  expect(md).not.toMatch(/ring (say|wait|bye)/);
  const res = await fetch(`${d.url}/api/calls/${c.id}/transcript.md?download=1`);
  expect(res.headers.get("content-disposition")).toContain(`ring-call-${c.id}.md`);
  expect(await res.text()).toBe(md);
});

test("deleting a finished call needs the token and a matching confirmation, and touches nothing else", async () => {
  const page = await (await fetch(d.url)).text();
  const token = /name="ring-token" content="([0-9a-f]{48})"/.exec(page)![1]!;
  const post = (id: string, headers: Record<string, string>, body: unknown) =>
    fetch(`${d.url}/api/calls/${id}/delete`, { method: "POST", headers, body: JSON.stringify(body) });

  const keep = finishedCall("keeper", "keep me");
  const doomed = finishedCall("doomed", "delete me");
  mkdirSync(logsDir(db.filename), { recursive: true });
  const open = ring.dial(db, "still-open", "hi").call.id;

  expect((await post(doomed.id, {}, { confirm: doomed.id })).status).toBe(403); // no token
  expect((await post(doomed.id, { "X-Ring-Token": token }, {})).status).toBe(400); // no confirmation
  expect((await post(doomed.id, { "X-Ring-Token": token }, { confirm: keep.id })).status).toBe(400); // wrong call
  expect(ring.getCall(db, doomed.id).id).toBe(doomed.id);
  const refused = await post(open, { "X-Ring-Token": token }, { confirm: open });
  expect(refused.status).toBe(409); // open calls can't be deleted
  expect(((await refused.json()) as { error: string }).error).toContain("Only finished calls");

  const log = logPath(doomed.id, db.filename);
  const other = join(dir, "other.db");
  mkdirSync(logsDir(other));
  writeFileSync(logPath(doomed.id, other), "different database");
  writeFileSync(log, "agent output");
  const prompt = join(logsDir(db.filename), `${doomed.id}.prompt.md`);
  writeFileSync(prompt, "private prompt");
  expect((await post(doomed.id, { "X-Ring-Token": token, Origin: d.url }, { confirm: doomed.id })).status).toBe(200);

  expect(() => ring.getCall(db, doomed.id)).toThrow(/No call/);
  expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE call_id = ?").get(doomed.id)).toEqual({ n: 0 });
  expect(db.query("SELECT COUNT(*) AS n FROM parties WHERE call_id = ?").get(doomed.id)).toEqual({ n: 0 });
  expect(existsSync(log)).toBe(false);
  expect(existsSync(prompt)).toBe(false);
  expect(existsSync(logPath(doomed.id, other))).toBe(true);
  expect(ring.getMessages(db, keep.id).length).toBe(4); // other calls untouched
  expect(ring.getCall(db, open).state).toBe("ringing");
  expect(db.query("SELECT id FROM deleted_calls").all()).toContainEqual({ id: doomed.id }); // the ID is never reused
  ring.operatorHangup(db, open);
});

test("retrying a deleted call cleans up specialist files after a filesystem failure", async () => {
  const page = await (await fetch(d.url)).text();
  const token = /name="ring-token" content="([0-9a-f]{48})"/.exec(page)![1]!;
  const remove = (id: string) =>
    fetch(`${d.url}/api/calls/${id}/delete`, {
      method: "POST",
      headers: { "X-Ring-Token": token },
      body: JSON.stringify({ confirm: id }),
    });

  const { id } = finishedCall("retry", "private message");
  const log = logPath(id, db.filename);
  const prompt = join(logsDir(db.filename), `${id}.prompt.md`);
  mkdirSync(log, { recursive: true }); // A directory blocks removal of the log.
  writeFileSync(prompt, "private prompt");
  expect((await remove(id)).status).toBe(500);
  expect(() => ring.getCall(db, id)).toThrow(/No call/);
  expect(existsSync(prompt)).toBe(true);

  rmSync(log, { recursive: true });
  writeFileSync(log, "agent output");
  expect((await remove(id)).status).toBe(200);
  expect(existsSync(log)).toBe(false);
  expect(existsSync(prompt)).toBe(false);
  expect((await remove("0")).status).toBe(409);
});

test("updates carry only what changed, and heartbeats send nothing", () => {
  const other = openDb(join(dir, "changes.db"));
  try {
    const changes = trackChanges(other);
    expect(changes()).toBeNull();
    const { call, handle: a } = ring.dial(other, "one", "first");
    const quiet = ring.dial(other, "quiet", "untouched").call.id;
    expect(
      changes()!
        .calls.map((c) => c.id)
        .sort(),
    ).toEqual([call.id, quiet].sort());
    expect(changes()).toBeNull();

    const { handle: b } = ring.answer(other, call.id, "two");
    ring.say(other, b, "second");
    const update = changes()!;
    expect(update.calls.map((c) => c.id)).toEqual([call.id]);
    expect(update.calls[0]!.messages.map((m) => m.body)).toEqual(["answered the call.", "second"]);
    expect(update.history).toBeNull();

    ring.readLog(other, a); // Read positions and activity are commits the page doesn't show.
    expect(changes()).toBeNull();

    ring.bye(other, b);
    expect(changes()!.calls[0]).toMatchObject({ state: "closing" });
    ring.say(other, a, "wait"); // withdraws the bye
    ring.hangup(other, a, "done");
    const last = changes()!;
    expect(last.calls).toHaveLength(1);
    expect(last.calls[0]).toMatchObject({ id: call.id, state: "dropped" });
    expect(last.calls[0]!.messages.at(-1)).toMatchObject({ kind: "hangup", body: "done" });
    expect(last.history!.calls.map((c) => c.id)).toEqual([call.id]);

    ring.deleteCall(other, call.id);
    expect(changes()).toMatchObject({ calls: [], gone: [call.id], history: { calls: [] } });
    ring.operatorHangup(other, quiet);
    ring.deleteCall(other, quiet); // Finished and deleted between two updates.
    expect(changes()).toMatchObject({ calls: [], gone: [quiet] });
  } finally {
    other.close();
  }
});

test("deleting a call beyond the first page is still reported, once", () => {
  const other = openDb(join(dir, "deletions.db"));
  try {
    const finish = () => ring.operatorHangup(other, ring.dial(other, "one", "hi").call.id);
    for (let i = 0; i < 55; i++) finish();
    const oldest = () => historyPage(other, { limit: 200 }).calls.at(-1)!.id;
    ring.deleteCall(other, oldest()); // Before anyone was following.
    const changes = trackChanges(other);
    expect(changes()!.gone).toEqual([]);
    const id = oldest();
    ring.deleteCall(other, id);
    expect(changes()).toEqual({ type: "update", calls: [], gone: [id], history: null });
    expect(changes()).toBeNull();
  } finally {
    other.close();
  }
});

test("a new page's snapshot and the updates after it start from the same moment", async () => {
  // Another process commits whenever the dashboard starts a read of its own.
  const path = join(dir, "moment.db");
  const served = openDb(path);
  const writer = openDb(path);
  let commit = () => {};
  const transaction = served.transaction.bind(served);
  served.transaction = ((fn: (...args: unknown[]) => unknown) => {
    const run = transaction(fn);
    return (...args: unknown[]) => {
      if (!served.inTransaction) commit();
      return run(...args);
    };
  }) as typeof served.transaction;
  const dash = startDashboard(served, 0);
  const stream = new AbortController();
  try {
    let reads = 0;
    let id = "";
    commit = () => {
      if (++reads === 2) id = ring.dial(writer, "between", "reads").call.id;
    };
    const reader = (await fetch(`${dash.url}/events`, { signal: stream.signal })).body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    commit = () => {};
    if (!id) id = ring.dial(writer, "between", "reads").call.id; // One read: nothing can come between.
    ring.operatorHangup(writer, id);
    while (!text.includes('"type":"update"')) text += decoder.decode((await reader.read()).value, { stream: true });
    const [snapshot, update] = text
      .split("\n\n")
      .filter((b) => b.startsWith("data: "))
      .map((b) => JSON.parse(b.slice(6))) as [DashboardSnapshot, DashboardUpdate];
    // A call the snapshot showed as open must be reported when it finishes.
    if (snapshot.active.some((c) => c.id === id)) expect(update.calls.map((c) => c.id)).toEqual([id]);
    expect(update.history!.calls.map((c) => c.id)).toEqual([id]);
  } finally {
    stream.abort();
    dash.stop();
    writer.close();
    served.close();
  }
});

test("a page gets a snapshot, then small updates", async () => {
  const { call, handle: a } = ring.dial(db, "streamer", "x".repeat(20_000));
  const stream = (await fetch(`${d.url}/events`)).body!.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const next = async (): Promise<{ event: DashboardSnapshot | DashboardUpdate; size: number }> => {
    while (true) {
      const end = buffered.indexOf("\n\n");
      if (end >= 0) {
        const block = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        if (block.startsWith("data: ")) return { event: JSON.parse(block.slice(6)), size: block.length };
      } else buffered += decoder.decode((await stream.read()).value, { stream: true });
    }
  };
  const writer = openDb(join(dir, "d.db")); // data_version only notices other connections.
  try {
    const first = await next();
    if (first.event.type !== "snapshot") throw new Error("expected a snapshot first");
    expect(first.event.active.find((c) => c.id === call.id)!.messages).toHaveLength(1);
    ring.say(writer, a, "short");
    const second = await next();
    if (second.event.type !== "update") throw new Error("expected an update");
    expect(second.event).toMatchObject({ gone: [], history: null });
    expect(second.event.calls[0]!.messages.map((m) => m.body)).toEqual(["short"]);
    expect(second.size).toBeLessThan(2_000);
  } finally {
    await stream.cancel();
    writer.close();
    ring.operatorHangup(db, call.id);
  }
});
