// Operator actions: for the human running ring (CLI `operator` commands, dashboard).

import type { Database } from "bun:sqlite";
import { now } from "./clock.ts";
import { assertOpen, CALL_COLUMNS, endCall, getCall, getMessages, getParties, immediate } from "./store.ts";
import type { Call, CallDetail, CallSummary } from "./types.ts";
import { isFinal, RingError } from "./types.ts";

/** Hang up any open call from the operator's seat. */
export function operatorHangup(db: Database, callId: string, reason = ""): { call: Call } {
  return immediate(db, () => {
    const call = getCall(db, callId);
    assertOpen(call);
    const why = `the operator hung up${reason ? `: ${reason}` : ""}`;
    endCall(db, call.id, "dropped", why);
    return { call: getCall(db, call.id) };
  });
}

/**
 * Permanently delete a finished call: its messages, parties and the call itself. The ID is
 * remembered so a new call never reuses it. Open calls are refused; hang up first.
 */
export function deleteCall(db: Database, callId: string): { deleted: string } {
  return immediate(db, () => {
    // A previous deletion may have committed before specialist file cleanup failed.
    const deleted = db.query<{ id: string }, [string]>("SELECT id FROM deleted_calls WHERE id = ?").get(callId.trim());
    if (deleted) return { deleted: deleted.id };
    const call = getCall(db, callId);
    if (!isFinal(call.state)) {
      throw new RingError(`Call ${call.id} is still ${call.state}. Only finished calls can be deleted; hang up first.`);
    }
    db.query("DELETE FROM messages WHERE call_id = ?").run(call.id);
    db.query("DELETE FROM parties WHERE call_id = ?").run(call.id);
    db.query("INSERT OR IGNORE INTO deleted_calls (id, deleted_at) VALUES (?, ?)").run(call.id, now());
    db.query("DELETE FROM calls WHERE id = ?").run(call.id);
    return { deleted: call.id };
  });
}

export function listCalls(db: Database, opts: { all?: boolean; limit?: number } = {}): CallSummary[] {
  const calls = db
    .query<Call & { message_count: number }, [number, number]>(
      `SELECT ${CALL_COLUMNS}, (SELECT COUNT(*) FROM messages m WHERE m.call_id = c.id) AS message_count
       FROM calls c
       WHERE ?1 OR c.state NOT IN ('ended', 'dropped')
       ORDER BY c.updated_at DESC LIMIT ?2`,
    )
    .all(opts.all ? 1 : 0, opts.limit ?? 100);
  return calls.map((c) => ({ ...c, parties: getParties(db, c.id) }));
}

/** One call with its whole transcript. Read-only: no participant's state changes. */
export function callDetail(db: Database, callId: string): CallDetail {
  const call = getCall(db, callId);
  return { ...call, parties: getParties(db, call.id), messages: getMessages(db, call.id) };
}
