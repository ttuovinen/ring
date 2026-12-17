import type { Database } from "bun:sqlite";
import { nowMs } from "./clock.ts";
import { appendMessage, getParties, immediate, setState } from "./store.ts";
import type { Timeouts } from "./time.ts";
import { CLOSING_MS, formatDuration, timeoutsFromEnv } from "./time.ts";
import type { Call, Party } from "./types.ts";

export interface StuckCall {
  call_id: string;
  /** The state ring moves the call to. */
  state: "ended" | "dropped";
  reason: string;
}

/**
 * Whether a closing call's goodbye has gone unanswered past its deadline. Calls that said bye
 * before deadlines were persisted get one counted from their last message.
 */
export function closingExpiry(db: Database, call: Call, atMs: number): { reason: string } | null {
  let deadline = call.closing_deadline_at ? Date.parse(call.closing_deadline_at) : NaN;
  if (Number.isNaN(deadline)) {
    const { last } = db
      .query<{ last: string | null }, [string]>("SELECT MAX(created_at) AS last FROM messages WHERE call_id = ?")
      .get(call.id)!;
    deadline = Date.parse(last ?? call.updated_at) + CLOSING_MS;
  }
  if (atMs <= deadline) return null;
  return { reason: `no reply to the bye within ${formatDuration(CLOSING_MS)}; the call closes normally` };
}

/** Find open calls that have outlived their timeouts. Read-only. */
export function findStuckCalls(db: Database, timeouts: Timeouts, atMs = nowMs()): StuckCall[] {
  const open = db.query<Call, []>("SELECT * FROM calls WHERE state IN ('ringing', 'connected', 'closing')").all();
  const lastMessageBy = db.query<{ from_handle: string | null; last: string }, [string]>(
    "SELECT from_handle, MAX(created_at) AS last FROM messages WHERE call_id = ? GROUP BY from_handle",
  );
  const stuck: StuckCall[] = [];
  for (const call of open) {
    if (call.deadline_at && atMs > Date.parse(call.deadline_at)) {
      const limit = formatDuration(call.max_duration_ms ?? Date.parse(call.deadline_at) - Date.parse(call.created_at));
      stuck.push({
        call_id: call.id,
        state: "dropped",
        reason: `the call went over ${call.specialist}'s ${limit} limit`,
      });
      continue;
    }
    const parties = getParties(db, call.id);
    if (!parties.some((p) => p.role === "B")) {
      if (atMs - Date.parse(call.created_at) > timeouts.ringMs) {
        stuck.push({
          call_id: call.id,
          state: "dropped",
          reason: `no answer within ${formatDuration(timeouts.ringMs)}`,
        });
      }
      continue;
    }
    const lastBy = new Map(lastMessageBy.all(call.id).map((r) => [r.from_handle, Date.parse(r.last)]));
    // A party is active when it sends something or runs any command on the call (waiting included).
    const activity = (p: Party) => Math.max(Date.parse(p.last_seen_at ?? p.joined_at), lastBy.get(p.handle) ?? 0);

    if (call.state === "closing") {
      const expired = closingExpiry(db, call, atMs);
      if (expired) stuck.push({ call_id: call.id, state: "ended", reason: expired.reason });
    } else {
      const silent = parties.filter((p) => atMs - activity(p) > timeouts.idleMs);
      if (silent.length) {
        stuck.push({
          call_id: call.id,
          state: "dropped",
          reason: `${silent.map((p) => p.label).join(" and ")} inactive for over ${formatDuration(timeouts.idleMs)}`,
        });
      }
    }
  }
  return stuck;
}

/** Close stuck calls, leaving a note in each transcript. Returns what was closed. */
export function sweep(db: Database, timeouts: Timeouts = timeoutsFromEnv(), atMs = nowMs()): StuckCall[] {
  // Cheap read-only check first, so the common case never takes the write lock.
  if (!findStuckCalls(db, timeouts, atMs).length) return [];
  return immediate(db, () => {
    const stuck = findStuckCalls(db, timeouts, atMs); // Re-check under the lock.
    for (const s of stuck) {
      db.query("UPDATE calls SET closing_deadline_at = NULL WHERE id = ?").run(s.call_id);
      appendMessage(
        db,
        s.call_id,
        null,
        "system",
        `${s.state === "ended" ? "ended" : "dropped"} the call: ${s.reason}.`,
      );
      setState(db, s.call_id, s.state, s.reason);
    }
    return stuck;
  });
}
