import type { Database } from "bun:sqlite";
import { formatMessages } from "../core/format.ts";
import * as ring from "../core/index.ts";
import { logPath } from "../specialists/supervisor.ts";
import { defaultWaitSeconds, EXIT, out, partyName, printJson } from "./io.ts";

/**
 * Wait for the other side and print what happened. Used by `wait`, and by `say` and `dial --to`
 * after they send. Exits 0 whatever happened: a quiet line isn't a failure.
 */
export async function waitAndPrint(
  db: Database,
  handle: string,
  timeoutS: number,
  opts: { json: boolean; jsonExtra?: Record<string, unknown> },
): Promise<number> {
  const r = await ring.wait(db, handle, timeoutS * 1000);
  const h = handle.trim();
  // The hint repeats the options the agent chose, so its next wait behaves the same.
  const flags = timeoutS !== defaultWaitSeconds() ? ` --timeout ${timeoutS}` : "";
  if (opts.json) {
    // After a send, the command's own result and the wait result go out as one JSON object.
    printJson(opts.jsonExtra ? { ...opts.jsonExtra, wait: r } : r);
  } else if (r.status === "messages") {
    out(`${formatMessages(r.messages)}\n\n---\n${nextSteps(db, handle)}`);
  } else if (r.status === "timeout") {
    const lines = [
      `No reply ${timeoutS > 0 ? `in ${timeoutS}s` : "yet"}. Call ${r.call.id} is open.`,
      ring.waitingStatus(db, handle),
      `Keep waiting: ring wait ${h}${flags}`,
    ];
    // Nothing wakes an agent that stops waiting, so its user has to know. A specialist has no user.
    const isSpecialist = r.call.specialist !== null && ring.getParty(db, handle).role === "B";
    if (!isSpecialist) lines.push("Stopping? Tell your user the call is still open.");
    out(lines.join("\n"));
  } else {
    out(`Call ${r.call.id} is over (${ring.describeState(r.call)}). Nothing more to read.`);
  }
  return EXIT.ok;
}

/** What to tell an agent that has just answered: the briefing is in, so it speaks first. */
export function answerSteps(db: Database, handle: string): string {
  const party = ring.getParty(db, handle);
  if (ring.getCall(db, party.call_id).state !== "connected") return nextSteps(db, handle);
  return (
    `They can see that you answered. Take your time, then reply when you have an answer or a question:\n` +
    `  ring say ${handle} "<message>"`
  );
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
  const lines = [
    `Reply: ring say ${h} "<message>"`,
    `They'll get back to you? Stay on the line: ring wait ${h}`,
    `Done? ring bye ${h} ["last words"]`,
    `Ring can't wake you if you stop waiting.`,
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
