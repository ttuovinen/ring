import type { Database } from "bun:sqlite";
import { now, nowMs } from "./clock.ts";
import {
  appendMessage,
  assertOpen,
  cleanBody,
  cleanOptionalBody,
  countWakingUnread,
  describeState,
  getCall,
  getMessages,
  getParties,
  getParty,
  immediate,
  MESSAGE_SELECT,
  otherParty,
  partyByBase,
  setState,
  takeUnreadTx,
  touch,
  UNREAD_WHERE,
} from "./store.ts";
import { closingExpiry, sweep } from "./sweep.ts";
import type { Timeouts } from "./time.ts";
import { CLOSING_MS, SECOND, timeoutsFromEnv } from "./time.ts";
import type { Call, Message, Party, WaitResult } from "./types.ts";
import { isFinal, RingError } from "./types.ts";

/** "40s", "3m", "2h", "1d": how long ago, compactly. */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // Exists, just not ours to signal.
  }
}

/**
 * What the party is waiting on, as observable facts: unanswered, whether a specialist's
 * agent process is running, when the other side last ran a ring command or wrote.
 * Deliberately never claims the other side is "working on it".
 */
export function waitingStatus(db: Database, handle: string, nowMs = Date.now()): string {
  const party = getParty(db, handle);
  const call = getCall(db, party.call_id);
  const age = (iso: string | null) => (iso ? formatAge(nowMs - Date.parse(iso)) : "?");
  if (isFinal(call.state)) return `The call is over (${describeState(call)}).`;
  const other = otherParty(db, party);
  if (!other) return `Nobody has answered yet (dialed ${age(call.created_at)} ago).`;

  const facts: string[] = [];
  if (call.specialist && party.role === "A") {
    if (call.agent_exited_at) facts.push(`${other.label}'s agent process has exited`);
    else if (call.agent_pid && processAlive(call.agent_pid)) {
      facts.push(`${other.label}'s agent process is running (started ${age(call.agent_started_at)} ago)`);
    } else if (call.agent_pid) {
      // Its supervisor would have recorded a normal exit, so both were probably killed.
      facts.push(`${other.label}'s agent process is no longer running`);
    } else facts.push(`${other.label}'s agent process hasn't started`);
  }
  facts.push(
    other.last_seen_at
      ? `${other.label} last used ring ${age(other.last_seen_at)} ago`
      : `${other.label} hasn't used ring yet`,
  );
  const lastText = db
    .query<{ at: string | null }, [string]>(
      "SELECT MAX(created_at) AS at FROM messages WHERE from_handle = ? AND kind IN ('text', 'bye')",
    )
    .get(other.handle)!.at;
  facts.push(lastText ? `its last message was ${age(lastText)} ago` : "it hasn't sent a message yet");
  if (other.said_bye) facts.push("it has said bye");
  // Labels stay exactly as the parties wrote them, so the sentence starts with a fixed prefix.
  return `On the other side: ${facts.join("; ")}.`;
}

/** The unread messages a party would receive, without marking anything read. Call inside a transaction. */
function peekUnread(db: Database, party: Party): Message[] {
  return db
    .query<Message, [string, number, string]>(`${MESSAGE_SELECT} WHERE ${UNREAD_WHERE} ORDER BY m.seq`)
    .all(party.call_id, party.last_read_seq, party.handle);
}

/** End a call whose goodbye went unanswered past its deadline. Call inside a transaction. */
function expireClosingTx(db: Database, callId: string): boolean {
  const call = getCall(db, callId);
  if (call.state !== "closing") return false;
  const stuck = closingExpiry(db, call, nowMs());
  if (!stuck) return false;
  appendMessage(db, call.id, null, "system", `ended the call: ${stuck.reason}.`);
  db.query("UPDATE calls SET closing_deadline_at = NULL WHERE id = ?").run(call.id);
  setState(db, call.id, "ended", stuck.reason);
  return true;
}

/**
 * Enforce an expired goodbye before a command acts on the call. Committed on its own so that a
 * command which then fails ("call is over") still leaves the call ended.
 */
function expireClosing(db: Database, callId: string): void {
  const call = getCall(db, callId);
  if (call.state === "closing" && closingExpiry(db, call, nowMs())) immediate(db, () => expireClosingTx(db, callId));
}

export interface SayResult {
  call: Call;
  /** The sent message's sequence number; null when the message was withheld. */
  seq: number | null;
  sent: boolean;
  reopened: boolean;
  /** "goodbye": the other side's goodbye was unread, so nothing was sent. */
  withheld: "goodbye" | null;
  /** Messages the party hadn't read yet, delivered now. All precede the sent message. */
  pending: Message[];
}

/**
 * Send a message. Unread messages are checked in the same transaction as the send:
 * ordinary text is delivered alongside the send; an unread goodbye withholds the send, so the
 * party can read it first and then deliberately reopen or finish. If the other side's goodbye
 * has been read and this party keeps talking, the goodbye is withdrawn ("Oh wait, one more thing...").
 */
export function say(db: Database, handle: string, text: string): SayResult {
  const body = cleanBody(text);
  expireClosing(db, getParty(db, handle).call_id);
  return immediate(db, () => {
    const party = getParty(db, handle);
    const call = getCall(db, party.call_id);
    assertOpen(call);
    if (party.said_bye) {
      throw new RingError(
        `You already said bye on call ${call.id}, so you can't send more messages unless the other side continues the conversation. Read their replies with: ring wait ${party.handle}`,
      );
    }
    if (peekUnread(db, party).some((m) => m.kind === "bye")) {
      const pending = takeUnreadTx(db, party);
      return {
        call: getCall(db, call.id),
        seq: null,
        sent: false,
        reopened: false,
        withheld: "goodbye" as const,
        pending,
      };
    }
    const pending = takeUnreadTx(db, party);
    const other = otherParty(db, party);
    const reopened = call.state === "closing" && !!other?.said_bye;
    if (reopened) {
      db.query("UPDATE parties SET said_bye = 0 WHERE handle = ?").run(other!.handle);
      db.query("UPDATE calls SET closing_deadline_at = NULL WHERE id = ?").run(call.id);
      appendMessage(
        db,
        call.id,
        null,
        "system",
        `${party.label} continued the call, so ${other!.label}'s bye is withdrawn.`,
      );
      setState(db, call.id, "connected");
    }
    const seq = appendMessage(db, call.id, party.handle, "text", body);
    touch(db, party.handle);
    return { call: getCall(db, call.id), seq, sent: true, reopened, withheld: null, pending };
  });
}

/**
 * End a call whose party said bye and then left (e.g. a specialist process exited),
 * so the other side isn't left talking to an empty line. Returns false if nothing to do.
 */
export function leaveAfterBye(db: Database, handle: string): boolean {
  return immediate(db, () => {
    const party = getParty(db, handle);
    const call = getCall(db, party.call_id);
    if (isFinal(call.state) || !party.said_bye) return false;
    const reason = `${party.label} left after saying bye`;
    appendMessage(db, call.id, null, "system", `ended the call: ${reason}.`);
    db.query("UPDATE calls SET closing_deadline_at = NULL WHERE id = ?").run(call.id);
    setState(db, call.id, "ended", reason);
    return true;
  });
}

export interface ByeResult {
  call: Call;
  /** False when the goodbye was withheld because substantive text was unread. */
  sent: boolean;
  /** The call was unanswered, so saying bye cancelled it. */
  cancelled: boolean;
  withheld: "text" | null;
  pending: Message[];
}

/**
 * Say goodbye. Before an answer (including a held call) it cancels the call. On a connected
 * call the first goodbye starts a persisted courtesy period (CLOSING_MS); a reciprocal goodbye
 * ends the call at once. Unread substantive text withholds the goodbye so it can be reconsidered;
 * an unread goodbye alone is delivered, reciprocated and ends the call.
 */
export function bye(db: Database, handle: string, body = ""): ByeResult {
  const closing = cleanOptionalBody(body, "Closing words");
  expireClosing(db, getParty(db, handle).call_id);
  return immediate(db, () => {
    const party = getParty(db, handle);
    const call = getCall(db, party.call_id);
    assertOpen(call);
    if (party.said_bye) throw new RingError(`You already said bye on call ${call.id}.`);
    const other = otherParty(db, party);
    if (!other) {
      const reason = `${party.label} cancelled the call before it was answered`;
      appendMessage(db, call.id, null, "system", `ended the call: ${reason}.`);
      setState(db, call.id, "ended", reason);
      touch(db, party.handle);
      return { call: getCall(db, call.id), sent: true, cancelled: true, withheld: null, pending: [] };
    }
    if (peekUnread(db, party).some((m) => m.kind === "text")) {
      const pending = takeUnreadTx(db, party);
      return { call: getCall(db, call.id), sent: false, cancelled: false, withheld: "text" as const, pending };
    }
    const pending = takeUnreadTx(db, party);
    db.query("UPDATE parties SET said_bye = 1, last_seen_at = ? WHERE handle = ?").run(now(), party.handle);
    appendMessage(db, call.id, party.handle, "bye", closing);
    if (other.said_bye) {
      db.query("UPDATE calls SET closing_deadline_at = NULL WHERE id = ?").run(call.id);
      setState(db, call.id, "ended", "both parties said bye");
    } else {
      db.query("UPDATE calls SET closing_deadline_at = ? WHERE id = ?").run(
        new Date(nowMs() + CLOSING_MS).toISOString(),
        call.id,
      );
      setState(db, call.id, "closing");
    }
    return { call: getCall(db, call.id), sent: true, cancelled: false, withheld: null, pending };
  });
}

/** End the call immediately, without waiting for the other side. */
export function hangup(db: Database, handle: string, reason = ""): { call: Call } {
  const why = cleanOptionalBody(reason, "Reason");
  expireClosing(db, getParty(db, handle).call_id);
  return immediate(db, () => {
    const party = getParty(db, handle);
    const call = getCall(db, party.call_id);
    assertOpen(call);
    appendMessage(db, call.id, party.handle, "hangup", why);
    touch(db, party.handle);
    db.query("UPDATE calls SET closing_deadline_at = NULL WHERE id = ?").run(call.id);
    setState(db, call.id, "dropped", `${party.label} hung up${why ? `: ${why}` : ""}`);
    return { call: getCall(db, call.id) };
  });
}

export interface LogResult {
  call: Call;
  parties: Party[];
  /** The messages shown: everything, or the tail / suffix asked for. */
  messages: Message[];
  /** The party's read cursor after this read. */
  cursor: number;
  /** Set when unread incoming messages remain below what was shown; the cursor stops before them. */
  gap: { first_unread_seq: number; unread_count: number } | null;
  /** Incoming messages this read delivered for the first time (they were unread before it). */
  newly_read: number;
}

/**
 * A participant's view of the transcript. Counts as activity. Shown messages count as received
 * only as far as the cursor can advance without skipping an unseen incoming message, so a partial
 * log never swallows unread text: a gap is reported instead, and reading again repeats rather than skips.
 */
export function readLog(db: Database, handle: string, opts: { last?: number; after?: number } = {}): LogResult {
  expireClosing(db, getParty(db, handle).call_id);
  return immediate(db, () => {
    const party = getParty(db, handle);
    let shown = getMessages(db, party.call_id).filter((m) => m.seq > (opts.after ?? 0));
    if (opts.last !== undefined) shown = shown.slice(-Math.max(0, opts.last));
    const shownSeqs = new Set(shown.map((m) => m.seq));
    const unreadBefore = peekUnread(db, party);
    const unseen = unreadBefore.filter((m) => !shownSeqs.has(m.seq));
    const newlyRead = unreadBefore.filter((m) => m.kind !== "system" && shownSeqs.has(m.seq)).length;
    const maxShown = shown.reduce((mx, m) => Math.max(mx, m.seq), 0);
    const firstUnseen = unseen[0]?.seq;
    const target = firstUnseen === undefined ? maxShown : Math.min(maxShown, firstUnseen - 1);
    const cursor = Math.max(party.last_read_seq, target);
    db.query("UPDATE parties SET last_read_seq = ?, last_seen_at = ? WHERE handle = ?").run(
      cursor,
      now(),
      party.handle,
    );
    const gap = unseen.length ? { first_unread_seq: firstUnseen!, unread_count: unseen.length } : null;
    return {
      call: getCall(db, party.call_id),
      parties: getParties(db, party.call_id),
      messages: shown,
      cursor,
      gap,
      newly_read: newlyRead,
    };
  });
}

/**
 * Block until the other side writes, the call is over, or the timeout passes.
 * A timeout of 0 checks once without waiting.
 */
export async function wait(
  db: Database,
  handle: string,
  timeoutMs: number,
  pollMs = 250,
  timeouts: Timeouts = timeoutsFromEnv(),
): Promise<WaitResult> {
  const party = getParty(db, handle);
  const deadline = Date.now() + timeoutMs;
  let lastHeartbeat = 0;
  while (true) {
    if (Date.now() - lastHeartbeat >= HEARTBEAT_MS) {
      // Waiting counts as being on the line; also clean up stuck calls while we're here.
      touch(db, party.handle);
      sweep(db, timeouts);
      lastHeartbeat = Date.now();
    }
    if (countWakingUnread(db, party.handle) > 0) {
      const messages = immediate(db, () => takeUnreadTx(db, partyByBase(db, party.handle)!));
      if (messages.length) return { status: "messages", call: getCall(db, party.call_id), messages };
    }
    if (getCall(db, party.call_id).state === "closing") expireClosing(db, party.call_id);
    const call = getCall(db, party.call_id);
    if (isFinal(call.state)) {
      // A last message may have landed between the unread check and the state check.
      const messages = immediate(db, () => takeUnreadTx(db, partyByBase(db, party.handle)!));
      return messages.length ? { status: "messages", call, messages } : { status: "over", call };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: "timeout", call };
    await Bun.sleep(Math.min(pollMs, remaining));
  }
}

/** How often a waiting party refreshes its last_seen_at (and sweeps). Must be well below every timeout. */
const HEARTBEAT_MS = 30 * SECOND;
