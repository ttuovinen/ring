import type { Database } from "bun:sqlite";
import { now } from "./clock.ts";
import { immediate } from "./store.ts";

/**
 * Claim the right to start a specialist: true for exactly one caller, and only while the call
 * is open. A second supervisor for the same call (or one started after a hangup) gets false.
 */
export function claimAgentStart(db: Database, callId: string): boolean {
  return immediate(db, () => {
    const result = db
      .query(
        "UPDATE calls SET agent_started_at = ? WHERE id = ? AND agent_started_at IS NULL AND state IN ('ringing', 'connected', 'closing')",
      )
      .run(now(), callId);
    return result.changes === 1;
  });
}

export function recordAgentStart(db: Database, callId: string, pid: number): void {
  db.query("UPDATE calls SET agent_pid = ?, agent_started_at = ?, agent_exited_at = NULL WHERE id = ?").run(
    pid,
    now(),
    callId,
  );
}

export function recordAgentExit(db: Database, callId: string): void {
  db.query("UPDATE calls SET agent_exited_at = ? WHERE id = ?").run(now(), callId);
}
