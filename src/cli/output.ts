import type { Database } from "bun:sqlite";
import { formatMessages } from "../core/format.ts";
import * as ring from "../core/index.ts";
import { logPath } from "../specialists/supervisor.ts";
import { DEFAULT_WAIT_SECONDS, EXIT, out, partyName, printJson } from "./io.ts";

/**
 * Wait for the other side and print what happened. Used by `wait`, and by `say` and `dial --to`
 * after they send. Exits 0 whatever happened: a quiet line isn't a failure.
 */
export async function waitAndPrint(
  db: Database,
  handle: string,
  timeoutS: number,
  opts: { json: boolean; timeouts: ring.Timeouts; jsonExtra?: Record<string, unknown> },
): Promise<number> {
  const r = await ring.wait(db, handle, timeoutS * 1000, undefined, opts.timeouts);
  const h = handle.trim();
  // The hint repeats the options the agent chose, so its next wait behaves the same.
  const flags = timeoutS !== DEFAULT_WAIT_SECONDS ? ` --timeout ${timeoutS}` : "";
  if (opts.json) {
    // After a send, the command's own result and the wait result go out as one JSON object.
    printJson(opts.jsonExtra ? { ...opts.jsonExtra, wait: r } : r);
  } else if (r.status === "messages") {
    out(`${formatMessages(r.messages)}\n\n---\n${nextSteps(db, handle)}`);
  } else if (r.status === "timeout") {
    out(
      `No reply yet on call ${r.call.id} (waited ${timeoutS}s). The call is still open.\n` +
        `${ring.waitingStatus(db, handle)}\n` +
        `Keep waiting: ring wait ${h}${flags}`,
    );
  } else {
    out(`Call ${r.call.id} is over (${ring.describeState(r.call)}). Nothing more to read.`);
  }
  return EXIT.ok;
}

/** Tell the agent what it can do next, given where the call stands. */
export function nextSteps(db: Database, handle: string): string {
  const party = ring.getParty(db, handle);
  const call = ring.getCall(db, party.call_id);
  const other = ring.otherParty(db, party);
  const h = handle.trim(); // The full handle, secret included: it's what the agent must type.
  if (ring.isFinal(call.state)) return `Call ${call.id} is over (${ring.describeState(call)}).`;
  if (party.said_bye) {
    const name = other?.label ?? "the other party";
    return (
      `You said bye. The call ends when ${name} replies bye, or after 30s.\n` + `To read a last reply: ring wait ${h}`
    );
  }
  if (other?.said_bye) {
    return `${other.label} said bye. Say bye to end the call:\n  ring bye ${h} ["last words"]\nOr, if there's more to discuss, keep talking (this reopens the call):\n  ring say ${h} "<message>"`;
  }
  // Full hints for the first exchange (a caller's opening message counts as its first), then
  // one compact line. State changes above always get their own wording; the handle stays in view.
  const spoken = db
    .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM messages WHERE from_handle = ? AND kind = 'text'")
    .get(party.handle)!.n;
  if (spoken > 1 && other) {
    return `Next: ring say ${h} "<message>" · or bye ${h} when you're done`;
  }
  const lines = [
    `Reply and wait for the answer: ring say ${h} "<message>"`,
    `Just wait:                     ring wait ${h}`,
    `End when you're done:          ring bye ${h} ["last words"]`,
  ];
  if (!other) {
    lines.unshift(`Call ${call.id} hasn't been answered yet. Messages you send now will be waiting for the callee.`);
  }
  return lines.join("\n");
}

export function printLog(detail: ring.CallDetail, json: boolean): void {
  if (json) {
    printJson(detail);
    return;
  }
  const [a, b] = [detail.parties.find((p) => p.role === "A"), detail.parties.find((p) => p.role === "B")];
  out(
    [
      `Call ${detail.id} · ${ring.describeState(detail)} · started ${detail.created_at.slice(0, 16).replace("T", " ")}Z`,
      `  A: ${partyName(a)}`,
      `  B: ${partyName(b)}${detail.specialist ? ` (specialist ${detail.specialist}; agent log: ${logPath(detail.id)})` : ""}`,
      ``,
      formatMessages(detail.messages),
    ].join("\n"),
  );
}
