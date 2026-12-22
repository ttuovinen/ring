import type { Database } from "bun:sqlite";
import {
  type Call,
  type CallDetail,
  formatDuration,
  getCall,
  getMessages,
  getParties,
  isFinal,
  type Party,
  RingError,
} from "../core/index.ts";

// Read-only views for the operator's dashboard. Nothing here writes, so viewing a call never
// changes a participant's cursor, activity or the call's state.

export interface CallListItem extends Call {
  parties: Party[];
  message_count: number;
  /** The caller's opening message, flattened and shortened, so calls need no title. */
  preview: string;
}

const PREVIEW_CHARS = 140;

function withSummary(db: Database, calls: Call[]): CallListItem[] {
  const count = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM messages WHERE call_id = ?");
  const first = db.query<{ body: string }, [string]>(
    "SELECT body FROM messages WHERE call_id = ? AND kind = 'text' ORDER BY seq LIMIT 1",
  );
  return calls.map((c) => {
    const text = (first.get(c.id)?.body ?? "").replace(/\s+/g, " ").trim();
    return {
      ...c,
      parties: getParties(db, c.id),
      message_count: count.get(c.id)!.n,
      preview: text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text,
    };
  });
}

/** Every open call (ringing included) with its transcript, however much history there is. */
export function activeCalls(db: Database): CallDetail[] {
  const open = db
    .query<Call, []>("SELECT * FROM calls WHERE state NOT IN ('ended', 'dropped') ORDER BY updated_at DESC, id DESC")
    .all();
  return withSummary(db, open).map(({ message_count: _m, preview: _p, ...c }) => ({
    ...c,
    messages: getMessages(db, c.id),
  }));
}

export interface HistoryPage {
  calls: CallListItem[];
  /** Pass as `before` for the next page; null when there are no more. */
  next: string | null;
}

/** Finished calls, newest first, one bounded page at a time. */
export function historyPage(db: Database, opts: { before?: string; limit?: number } = {}): HistoryPage {
  const wanted = opts.limit ?? 50;
  const limit = Number.isInteger(wanted) ? Math.min(Math.max(wanted, 1), 200) : 50;
  let at = "9999";
  let id = "￿";
  if (opts.before) {
    const [t, i] = opts.before.split("|");
    if (!t || !i) throw new RingError("Bad history cursor.");
    [at, id] = [t, i];
  }
  const rows = db
    .query<Call, [string, string, number]>(
      `SELECT * FROM calls WHERE state IN ('ended', 'dropped') AND (updated_at < ?1 OR (updated_at = ?1 AND id < ?2))
       ORDER BY updated_at DESC, id DESC LIMIT ?3`,
    )
    .all(at, id, limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { calls: withSummary(db, page), next: rows.length > limit && last ? `${last.updated_at}|${last.id}` : null };
}

/** One call with its whole transcript: what the dashboard loads when a call is opened. */
export function callWithMessages(db: Database, callId: string): CallDetail {
  const call = getCall(db, callId);
  return { ...call, parties: getParties(db, call.id), messages: getMessages(db, call.id) };
}

export interface SearchMatch {
  seq: number;
  from: string | null;
  /** The excerpt split around the match, so the page can highlight it without parsing HTML. */
  before: string;
  match: string;
  after: string;
}
export interface SearchHit {
  call: CallListItem;
  matched_on: ("call ID" | "specialist" | "participant" | "message")[];
  matches: SearchMatch[];
}

const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const EXCERPT_CONTEXT = 60;
const MAX_MATCHES_PER_CALL = 3;

/** Search all history by participant, number, call ID and message text, grouped by call. */
export function searchCalls(db: Database, query: string, limit = 30): SearchHit[] {
  const q = query.trim();
  if (q.length < 2) return [];
  const like = likePattern(q);
  const calls = db
    .query<Call, [string, number]>(
      `SELECT * FROM calls c WHERE c.id LIKE ?1 ESCAPE '\\' OR c.specialist LIKE ?1 ESCAPE '\\'
         OR EXISTS (SELECT 1 FROM parties p WHERE p.call_id = c.id AND p.label LIKE ?1 ESCAPE '\\')
         OR EXISTS (SELECT 1 FROM messages m WHERE m.call_id = c.id AND m.body LIKE ?1 ESCAPE '\\')
       ORDER BY c.updated_at DESC, c.id DESC LIMIT ?2`,
    )
    .all(like, Math.min(Math.max(limit, 1), 100));
  const needle = q.toLowerCase();
  return withSummary(db, calls).map((call) => {
    const matched_on: SearchHit["matched_on"] = [];
    if (call.id.toLowerCase().includes(needle)) matched_on.push("call ID");
    if (call.specialist?.toLowerCase().includes(needle)) matched_on.push("specialist");
    if (call.parties.some((p) => p.label.toLowerCase().includes(needle))) matched_on.push("participant");
    const matches: SearchMatch[] = [];
    for (const m of getMessages(db, call.id)) {
      const at = m.body.toLowerCase().indexOf(needle);
      if (at < 0) continue;
      if (!matched_on.includes("message")) matched_on.push("message");
      if (matches.length >= MAX_MATCHES_PER_CALL) continue;
      const start = Math.max(0, at - EXCERPT_CONTEXT);
      const end = Math.min(m.body.length, at + q.length + EXCERPT_CONTEXT);
      const flat = (t: string) => t.replace(/\s+/g, " ");
      matches.push({
        seq: m.seq,
        from: m.from_label,
        before: (start > 0 ? "…" : "") + flat(m.body.slice(start, at)),
        match: m.body.slice(at, at + q.length),
        after: flat(m.body.slice(at + q.length, end)) + (end < m.body.length ? "…" : ""),
      });
    }
    return { call, matched_on, matches };
  });
}

/**
 * A clean Markdown transcript: public participant names, date, duration and messages. No
 * handles, secrets or CLI guidance, and no summary: participants decide what a call meant.
 */
export function transcriptMarkdown(db: Database, callId: string): string {
  const call = callWithMessages(db, callId);
  const a = call.parties.find((p) => p.role === "A");
  const b = call.parties.find((p) => p.role === "B");
  const calleeName = b?.label ?? call.specialist ?? "nobody (unanswered)";
  const duration = isFinal(call.state)
    ? formatDuration(Math.max(1000, Date.parse(call.updated_at) - Date.parse(call.created_at)))
    : "ongoing";
  const lines = [
    `# ${a?.label ?? "Caller"} and ${calleeName}`,
    "",
    `- Date: ${call.created_at.slice(0, 10)}`,
    `- Started: ${call.created_at}`,
    `- Duration: ${duration}`,
    `- Participants: ${a?.label ?? "caller"} (caller), ${calleeName} (${call.specialist ? "specialist" : "callee"})`,
    `- Outcome: ${call.end_reason ? `${call.state}: ${call.end_reason}` : call.state}`,
    "",
  ];
  for (const m of call.messages) {
    const when = m.created_at.slice(11, 19);
    lines.push("---", "");
    if (m.kind === "system" || !m.from_label) {
      lines.push(`*${m.from_label ? `${m.from_label} ` : ""}${m.body} (${when})*`, "");
    } else {
      const tag = m.kind === "bye" ? " (said bye)" : m.kind === "hangup" ? " (hung up)" : "";
      lines.push(`**${m.from_label}**${tag} · ${when}`, "");
      if (m.body) lines.push(m.body, "");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
