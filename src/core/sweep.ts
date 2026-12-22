import type { Database } from "bun:sqlite";
import { nowMs } from "./clock.ts";
import { CALL_COLUMNS, endCall, getParties, immediate } from "./store.ts";
import { CLOSING_MS, formatDuration } from "./time.ts";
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

/** Find open calls that have outlived the limits they were dialed with. Read-only. */
export function findStuckCalls(db: Database, atMs = nowMs()): StuckCall[] {
  const open = db
    .query<Call, []>(`SELECT ${CALL_COLUMNS} FROM calls WHERE state IN ('ringing', 'connected', 'closing')`)
    .all();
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
      const limit = call.answer_timeout_ms;
      if (limit !== null && atMs - Date.parse(call.created_at) > limit) {
        stuck.push({
          call_id: call.id,
          state: "dropped",
          reason: `no answer within ${formatDuration(limit)}`,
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
    } else if (call.idle_timeout_ms !== null) {
      const limit = call.idle_timeout_ms;
      const silent = parties.filter((p) => atMs - activity(p) > limit);
      if (silent.length) {
        stuck.push({
          call_id: call.id,
          state: "dropped",
          reason: `${silent.map((p) => p.label).join(" and ")} inactive for over ${formatDuration(limit)}`,
        });
      }
    }
  }
  return stuck;
}

/** Close stuck calls, leaving a note in each transcript. Returns what was closed. */
export function sweep(db: Database, atMs = nowMs()): StuckCall[] {
  // Cheap read-only check first, so the common case never takes the write lock.
  if (!findStuckCalls(db, atMs).length) return [];
  return immediate(db, () => {
    const stuck = findStuckCalls(db, atMs); // Re-check under the lock.
    for (const s of stuck) endCall(db, s.call_id, s.state, s.reason);
    return stuck;
  });
}
