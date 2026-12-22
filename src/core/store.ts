import type { Database } from "bun:sqlite";
import { now } from "./clock.ts";
import { oneLine } from "./format.ts";
import type { Call, CallState, Message, MessageKind, Party } from "./types.ts";
import { isFinal, RingError } from "./types.ts";

export const MESSAGE_SELECT = `
  SELECT m.call_id, m.seq, m.from_handle, p.label AS from_label, m.kind, m.body, m.created_at
  FROM messages m LEFT JOIN parties p ON p.handle = m.from_handle`;

export const UNREAD_WHERE = `m.call_id = ? AND m.seq > ? AND (m.from_handle IS NULL OR m.from_handle != ?)`;

export function immediate<T>(db: Database, fn: () => T): T {
  // BEGIN IMMEDIATE takes the write lock up front, so concurrent CLI processes serialize cleanly.
  return db.transaction(fn).immediate();
}

export function cleanLabel(label: string): string {
  if (/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(label))
    throw new RingError("Label must be a single line without control characters.");
  const l = label.trim();
  if (!l) throw new RingError("Label must not be empty.");
  if (l.length > 40) throw new RingError("Label must be at most 40 characters.");
  return l;
}

export const MAX_MESSAGE_BYTES = 64 * 1024;

/** Validate a message body and drop trailing whitespace (heredocs and stdin end with a newline). */
export function cleanBody(body: string): string {
  if (!body.trim()) throw new RingError("Message is empty.");
  const bytes = Buffer.byteLength(body);
  if (bytes > MAX_MESSAGE_BYTES) {
    throw new RingError(
      `Message is too long (${Math.ceil(bytes / 1024)} KB; the limit is ${MAX_MESSAGE_BYTES / 1024} KB). Write large content to a file and send its path instead.`,
    );
  }
  return body.trimEnd();
}

/** Like cleanBody, but empty is fine (closing words, hangup reasons). */
export function cleanOptionalBody(body: string, what: string): string {
  const bytes = Buffer.byteLength(body);
  if (bytes > MAX_MESSAGE_BYTES) {
    throw new RingError(
      `${what} is too long (${Math.ceil(bytes / 1024)} KB; the limit is ${MAX_MESSAGE_BYTES / 1024} KB).`,
    );
  }
  return body.trimEnd();
}

/**
 * Handles are secret: "4721A-k3x9p2" is party 4721A plus a secret only that party was given.
 * The bare part (4721A) is public: it appears in transcripts and the dashboard.
 */
export function baseHandle(handle: string): string {
  return handle.trim().split("-")[0]!.toUpperCase();
}

const SECRET_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // No 0/o, 1/l/i lookalikes.

export function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => SECRET_ALPHABET[b % SECRET_ALPHABET.length]).join("");
}

/** Columns safe to show anyone: everything but the secret. */
const PARTY_COLUMNS = "handle, call_id, role, label, last_read_seq, said_bye, joined_at, last_seen_at";

export function generateCallId(db: Database): string {
  const taken = db.query<{ one: number }, [string]>(
    "SELECT 1 AS one FROM calls WHERE id = ?1 UNION SELECT 1 FROM deleted_calls WHERE id = ?1",
  );
  for (let digits = 4; ; digits++) {
    const min = 10 ** (digits - 1);
    for (let attempt = 0; attempt < 20; attempt++) {
      const id = String(min + Math.floor(Math.random() * 9 * min));
      if (!taken.get(id)) return id;
    }
  }
}

/**
 * What a call looks like from outside: `--json` and the dashboard show exactly these. Listed rather
 * than SELECT *, so a schema change never alters the output by accident. The type makes a missing
 * field a compile error.
 */
const CALL_FIELDS: Record<keyof Call, true> = {
  id: true,
  state: true,
  created_at: true,
  updated_at: true,
  end_reason: true,
  specialist: true,
  deadline_at: true,
  agent_pid: true,
  agent_started_at: true,
  agent_exited_at: true,
  closing_deadline_at: true,
  max_duration_ms: true,
  answer_timeout_ms: true,
  idle_timeout_ms: true,
};
export const CALL_COLUMNS = Object.keys(CALL_FIELDS).join(", ");

export function getCall(db: Database, callId: string): Call {
  const call = db.query<Call, [string]>(`SELECT ${CALL_COLUMNS} FROM calls WHERE id = ?`).get(callId.trim());
  if (!call) throw new RingError(`No call with ID ${callId}.`);
  return call;
}

/** True once a call has finished, or been deleted: nothing more can happen on it. */
export function isCallOver(db: Database, callId: string): boolean {
  const row = db.query<{ state: CallState }, [string]>("SELECT state FROM calls WHERE id = ?").get(callId);
  return !row || isFinal(row.state);
}

const HANDLE_HINT = "Use the full handle that dial or answer gave you, e.g. 4721A-k3x9p2.";

/** A party by its public handle, without checking the secret. For ring's own use. */
export function partyByBase(db: Database, base: string): Party | null {
  return db.query<Party, [string]>(`SELECT ${PARTY_COLUMNS} FROM parties WHERE handle = ?`).get(base) ?? null;
}

/**
 * The party a full handle belongs to. Throws unless the secret matches, so an agent can only
 * act on calls it is part of. Parties from before secret handles accept their bare handle.
 */
export function getParty(db: Database, handle: string): Party {
  const base = baseHandle(handle);
  const given = handle
    .trim()
    .slice(base.length + 1)
    .toLowerCase();
  const row = db.query<{ secret: string | null }, [string]>("SELECT secret FROM parties WHERE handle = ?").get(base);
  if (!row) throw new RingError(`No party with handle ${base}. ${HANDLE_HINT}`);
  if (row.secret !== null && given !== row.secret) {
    throw new RingError(
      given
        ? `Wrong secret for handle ${base}. ${HANDLE_HINT}`
        : `Handle ${base} needs its secret part. ${HANDLE_HINT}`,
    );
  }
  return partyByBase(db, base)!;
}

/** The full handle (with secret) to give to the party itself. */
export function fullHandle(db: Database, base: string): string {
  const row = db.query<{ secret: string | null }, [string]>("SELECT secret FROM parties WHERE handle = ?").get(base);
  return row?.secret ? `${base}-${row.secret}` : base;
}

/** A party's full handle, looked up by its public ID. Human-only recovery (`ring operator handle`). */
export function recoverHandle(db: Database, base: string): string {
  const b = baseHandle(base);
  if (!partyByBase(db, b))
    throw new RingError(`No party with ID ${b}. Party IDs look like 4721A; see: ring operator status`);
  return fullHandle(db, b);
}

/** The callee's full handle, for the supervisor that runs a specialist. */
export function calleeHandle(db: Database, callId: string): string {
  return fullHandle(db, `${callId}B`);
}

export function getParties(db: Database, callId: string): Party[] {
  return db.query<Party, [string]>(`SELECT ${PARTY_COLUMNS} FROM parties WHERE call_id = ? ORDER BY role`).all(callId);
}

export function otherParty(db: Database, party: Party): Party | null {
  return (
    db
      .query<Party, [string, string]>(`SELECT ${PARTY_COLUMNS} FROM parties WHERE call_id = ? AND role != ?`)
      .get(party.call_id, party.role) ?? null
  );
}

export function appendMessage(
  db: Database,
  callId: string,
  fromHandle: string | null,
  kind: MessageKind,
  body: string,
): number {
  const { next } = db
    .query<{ next: number }, [string]>("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE call_id = ?")
    .get(callId)!;
  const ts = now();
  db.query("INSERT INTO messages (call_id, seq, from_handle, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    callId,
    next,
    fromHandle,
    kind,
    body,
    ts,
  );
  db.query("UPDATE calls SET updated_at = ? WHERE id = ?").run(ts, callId);
  return next;
}

/**
 * Move a call to a state. Only a closing call has a goodbye deadline, so any other state clears it.
 * To finish a call with a note in its transcript, use endCall.
 */
export function setState(
  db: Database,
  callId: string,
  state: CallState,
  opts: { endReason?: string; closingDeadline?: string } = {},
): void {
  db.query("UPDATE calls SET state = ?, end_reason = ?, closing_deadline_at = ?, updated_at = ? WHERE id = ?").run(
    state,
    isFinal(state) ? (opts.endReason ?? null) : null,
    state === "closing" ? (opts.closingDeadline ?? null) : null,
    now(),
    callId,
  );
}

/** Finish a call on ring's own account, telling both sides why. Call inside a transaction. */
export function endCall(db: Database, callId: string, state: "ended" | "dropped", reason: string): void {
  appendMessage(db, callId, null, "system", `${state} the call: ${reason}.`);
  setState(db, callId, state, { endReason: reason });
}

/** Record that a party is still on the line. */
export function touch(db: Database, handle: string): void {
  db.query("UPDATE parties SET last_seen_at = ? WHERE handle = ?").run(now(), handle);
}

/** The state and why, in one line: a hangup reason can be long, and is in the transcript in full. */
export function describeState(call: Call): string {
  return call.end_reason ? `${call.state}: ${oneLine(call.end_reason)}` : call.state;
}

export function assertOpen(call: Call): void {
  if (isFinal(call.state)) throw new RingError(`Call ${call.id} is over (${describeState(call)}).`);
}

/** Read the party's unread messages (from the other side or ring) and mark them read. Call inside a transaction. */
export function takeUnreadTx(db: Database, party: Party): Message[] {
  const messages = db
    .query<Message, [string, number, string]>(`${MESSAGE_SELECT} WHERE ${UNREAD_WHERE} ORDER BY m.seq`)
    .all(party.call_id, party.last_read_seq, party.handle);
  const { max } = db
    .query<{ max: number }, [string]>("SELECT COALESCE(MAX(seq), 0) AS max FROM messages WHERE call_id = ?")
    .get(party.call_id)!;
  db.query("UPDATE parties SET last_read_seq = MAX(last_read_seq, ?), last_seen_at = ? WHERE handle = ?").run(
    max,
    now(),
    party.handle,
  );
  return messages;
}

/** Mark everything up to `seq` as read, e.g. after handing it to an agent in its prompt. */
export function markReadUpTo(db: Database, handle: string, seq: number): void {
  const party = getParty(db, handle);
  db.query("UPDATE parties SET last_read_seq = MAX(last_read_seq, ?) WHERE handle = ?").run(seq, party.handle);
}

export function takeUnread(db: Database, handle: string): Message[] {
  return immediate(db, () => takeUnreadTx(db, getParty(db, handle)));
}

/** Unread messages that should wake a waiting party. System notices (e.g. "answered") ride along with the next real message instead. */
export function countWakingUnread(db: Database, handle: string): number {
  return db
    .query<{ n: number }, [string]>(
      `SELECT COUNT(*) AS n FROM messages m JOIN parties p ON p.handle = ?1
       WHERE m.call_id = p.call_id AND m.seq > p.last_read_seq
         AND (m.from_handle IS NULL OR m.from_handle != p.handle) AND m.kind != 'system'`,
    )
    .get(handle)!.n;
}

/** A call's messages in order, from the start or only those after `afterSeq`. */
export function getMessages(db: Database, callId: string, afterSeq = 0): Message[] {
  return db
    .query<Message, [string, number]>(`${MESSAGE_SELECT} WHERE m.call_id = ? AND m.seq > ? ORDER BY m.seq`)
    .all(callId, afterSeq);
}
