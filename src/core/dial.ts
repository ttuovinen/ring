import type { Database } from "bun:sqlite";
import { now, nowMs } from "./clock.ts";
import {
  appendMessage,
  assertOpen,
  cleanBody,
  cleanLabel,
  fullHandle,
  generateCallId,
  getCall,
  getParties,
  immediate,
  newSecret,
  partyByBase,
  setState,
  takeUnreadTx,
} from "./store.ts";
import type { Timeouts } from "./time.ts";
import { timeoutsFromEnv } from "./time.ts";
import type { Call, Message } from "./types.ts";
import { RingError } from "./types.ts";

export interface DialTarget {
  /** Specialist name from the directory. */
  name: string;
  maxConcurrent: number;
  /** The call is dropped this long after it connects, whatever happens. */
  maxDurationMs: number;
}

/** Calls to a specialist that haven't ended yet. */
export function countOpenCalls(db: Database, specialist: string): number {
  return db
    .query<{ n: number }, [string]>(
      "SELECT COUNT(*) AS n FROM calls WHERE specialist = ? AND state NOT IN ('ended', 'dropped')",
    )
    .get(specialist)!.n;
}

/**
 * Start a call. The opening message is the briefing the callee reads when answering.
 * With a `specialist`, the call is answered on the specialist's behalf right away, so the agent the
 * supervisor starts already has its handle; the caller sees "answered the call" as usual.
 * The caller's timeouts are stored on the call and govern it from then on, whoever checks them.
 */
export function dial(
  db: Database,
  label: string,
  opening: string,
  specialist?: DialTarget,
  timeouts: Timeouts = timeoutsFromEnv(),
): { call: Call; handle: string; calleeHandle: string | null } {
  const cleanedLabel = cleanLabel(label);
  const body = cleanBody(opening);
  return immediate(db, () => {
    if (specialist) {
      const n = countOpenCalls(db, specialist.name);
      if (n >= specialist.maxConcurrent) {
        throw new RingError(
          `${specialist.name} is busy: ${n} call(s) in progress, the limit is ${specialist.maxConcurrent}. Try again later.`,
        );
      }
    }
    const id = generateCallId(db);
    const ts = now();
    const handle = `${id}A`;
    const limit = (ms: number) => (Number.isFinite(ms) ? ms : null);
    // The execution deadline is set when the call connects (joinAsCallee).
    db.query(
      `INSERT INTO calls (id, state, created_at, updated_at, specialist, max_duration_ms, answer_timeout_ms, idle_timeout_ms)
       VALUES (?, 'ringing', ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      ts,
      ts,
      specialist?.name ?? null,
      specialist ? limit(specialist.maxDurationMs) : null,
      limit(timeouts.ringMs),
      limit(timeouts.idleMs),
    );
    db.query(
      "INSERT INTO parties (handle, call_id, role, label, joined_at, last_seen_at, secret) VALUES (?, ?, 'A', ?, ?, ?, ?)",
    ).run(handle, id, cleanedLabel, ts, ts, newSecret());
    appendMessage(db, id, handle, "text", body);
    const calleeHandle = specialist ? joinAsCallee(db, getCall(db, id), specialist.name).handle : null;
    return { call: getCall(db, id), handle: fullHandle(db, handle), calleeHandle };
  });
}

/**
 * Add party B to an open, unanswered call. Call inside a transaction. When ring
 * answers for a specialist, the party isn't "seen" until its agent runs a command itself.
 */
function joinAsCallee(db: Database, call: Call, label: string): { handle: string; messages: Message[] } {
  const handle = `${call.id}B`;
  const ts = now();
  db.query(
    "INSERT INTO parties (handle, call_id, role, label, joined_at, last_seen_at, secret) VALUES (?, ?, 'B', ?, ?, ?, ?)",
  ).run(handle, call.id, label, ts, call.specialist ? null : ts, newSecret());
  // Lets the caller's `wait` know someone picked up.
  appendMessage(db, call.id, handle, "system", "answered the call.");
  if (call.state === "ringing") setState(db, call.id, "connected");
  if (call.specialist && call.max_duration_ms !== null) {
    db.query("UPDATE calls SET deadline_at = ? WHERE id = ?").run(
      new Date(nowMs() + call.max_duration_ms).toISOString(),
      call.id,
    );
  }
  if (call.specialist) return { handle: fullHandle(db, handle), messages: [] }; // The supervisor hands them over.
  return { handle: fullHandle(db, handle), messages: takeUnreadTx(db, partyByBase(db, handle)!) };
}

/** Answer a call: join as party B and receive everything said so far. */
export function answer(
  db: Database,
  callId: string,
  label: string,
): { call: Call; handle: string; messages: Message[] } {
  const cleanedLabel = cleanLabel(label);
  return immediate(db, () => {
    const call = getCall(db, callId);
    assertOpen(call);
    if (call.specialist) {
      throw new RingError(`Call ${call.id} is to the specialist ${call.specialist}; ring answers it, not you.`);
    }
    const existing = getParties(db, call.id).find((p) => p.role === "B");
    if (existing) {
      throw new RingError(`Call ${call.id} was already answered by ${existing.label} (${existing.handle}).`);
    }
    const { handle, messages } = joinAsCallee(db, call, cleanedLabel);
    return { call: getCall(db, call.id), handle, messages };
  });
}
