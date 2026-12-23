import type { Database } from "bun:sqlite";
import { type Call, type CallDetail, getMessages, getParties } from "../core/index.ts";
import { CALL_COLUMNS } from "../core/store.ts";
import { activeCalls, type HistoryPage, historyPage } from "./history.ts";

/** How many finished calls the dashboard gets without asking for more. */
export const HISTORY_LIMIT = 50;

/** Everything the page starts from: sent when it connects, and again when it reconnects. */
export interface DashboardSnapshot {
  type: "snapshot";
  generated_at: string;
  active: CallDetail[];
  history: HistoryPage;
}

/** What changed since the previous event. */
export interface DashboardUpdate {
  type: "update";
  /**
   * Open calls that changed, and calls that just finished. `messages` holds only the new ones.
   * After a reconnect it can repeat some, so the page goes by their sequence numbers.
   */
  calls: CallDetail[];
  /** Every call deleted since the previous event, however old: pages may still hold it. */
  gone: string[];
  /** The newest page of finished calls, only when it changed. */
  history: HistoryPage | null;
}

export function dashboardState(db: Database): DashboardSnapshot {
  // One read transaction, so the parts describe the same moment.
  return db.transaction(() => ({
    type: "snapshot" as const,
    generated_at: new Date().toISOString(),
    active: activeCalls(db),
    history: historyPage(db, { limit: HISTORY_LIMIT }),
  }))();
}

/**
 * Follow the database for connected pages. Each call returns what changed since the previous one,
 * or null: heartbeats and read positions are commits too, but nothing the page shows. If reading
 * fails, nothing is recorded as sent, so the next call includes it.
 */
export function trackChanges(db: Database): () => DashboardUpdate | null {
  let sent = new Map<string, { mark: string; seq: number }>();
  let sentHistory = "[]";
  // Deletions are only ever added to this table, so row IDs give their order.
  const deletedSince = db.query<{ at: number; id: string }, [number]>(
    "SELECT rowid AS at, id FROM deleted_calls WHERE rowid > ? ORDER BY rowid",
  );
  let sentDeletion = db.query<{ at: number }, []>("SELECT COALESCE(MAX(rowid), 0) AS at FROM deleted_calls").get()!.at;
  const open = db.query<Call, []>(`SELECT ${CALL_COLUMNS} FROM calls WHERE state NOT IN ('ended', 'dropped')`);
  const byId = db.query<Call, [string]>(`SELECT ${CALL_COLUMNS} FROM calls WHERE id = ?`);
  const lastSeq = db.query<{ seq: number }, [string]>(
    "SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE call_id = ?",
  );
  const newestFinished = db.query<{ id: string; updated_at: string }, [number]>(
    "SELECT id, updated_at FROM calls WHERE state IN ('ended', 'dropped') ORDER BY updated_at DESC, id DESC LIMIT ?",
  );

  const read = db.transaction(() => {
    const next: typeof sent = new Map();
    const calls: CallDetail[] = [];
    const deleted = deletedSince.all(sentDeletion);
    for (const call of open.all()) {
      const seq = lastSeq.get(call.id)!.seq;
      const mark = `${call.state} ${call.updated_at} ${seq}`;
      const before = sent.get(call.id);
      next.set(call.id, { mark, seq });
      if (before?.mark === mark) continue;
      calls.push({ ...call, parties: getParties(db, call.id), messages: getMessages(db, call.id, before?.seq) });
    }
    for (const [id, before] of sent) {
      if (next.has(id)) continue;
      const call = byId.get(id);
      if (call) calls.push({ ...call, parties: getParties(db, id), messages: getMessages(db, id, before.seq) });
    }
    // One more than a page, so that "are there older calls" changing counts as a change too.
    const nextHistory = JSON.stringify(newestFinished.all(HISTORY_LIMIT + 1));
    const history = nextHistory === sentHistory ? null : historyPage(db, { limit: HISTORY_LIMIT });
    const nextDeletion = deleted.at(-1)?.at ?? sentDeletion;
    return { next, nextHistory, nextDeletion, calls, gone: deleted.map((d) => d.id), history };
  });

  return () => {
    const { next, nextHistory, nextDeletion, calls, gone, history } = read();
    sent = next;
    sentHistory = nextHistory;
    sentDeletion = nextDeletion;
    return calls.length || gone.length || history ? { type: "update", calls, gone, history } : null;
  };
}
