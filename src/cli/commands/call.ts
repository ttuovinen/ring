import { formatMessages } from "../../core/format.ts";
import * as ring from "../../core/index.ts";
import { getSpecialist } from "../../specialists/specialists.ts";
import { startSupervisor } from "../../specialists/supervisor.ts";
import type { Ctx } from "../context.ts";
import { BYE_WAIT_SECONDS, EXIT, need, out, parse, parseTimeout, partyName, printJson, readBody, str } from "../io.ts";
import { nextSteps, printLog, waitAndPrint } from "../output.ts";

export async function dial(ctx: Ctx): Promise<number> {
  const { db, args, timeouts } = ctx;
  const { values, positionals } = parse(args, {
    as: { type: "string" },
    to: { type: "string" },
    file: { type: "string" },
    timeout: { type: "string" },
  });
  // A specialist can't place calls: it is on one call, and chains of agents calling agents get out of hand.
  if (process.env.RING_SPECIALIST) {
    throw new ring.RingError("You can't place calls from here: you're answering one. Answer with what you have.");
  }
  const timeoutS = parseTimeout(str(values.timeout)); // Validate before dialing.
  const body = await readBody(positionals, str(values.file));
  const to = str(values.to);
  const specialist = to ? getSpecialist(to) : undefined;
  const { call, handle } = ring.dial(db, str(values.as) ?? "caller", body, specialist);
  if (specialist) {
    try {
      startSupervisor(call.id);
    } catch (err) {
      ring.hangup(db, ring.calleeHandle(db, call.id), `couldn't start the agent: ${(err as Error).message}`);
      throw new ring.RingError(`Couldn't start ${specialist.name}'s agent: ${(err as Error).message}`);
    }
  }
  // What the human pastes into the other session. It has to work for an agent with no setup.
  const handoff = specialist ? null : `Answer ring call ${call.id}. Run \`ring help\` first.`;
  const summary = {
    call_id: call.id,
    handle,
    state: ring.getCall(db, call.id).state,
    specialist: specialist?.name ?? null,
    handoff,
  };
  // A specialist replies on its own, so dialing one waits; an ad-hoc dial returns the invitation at once.
  const waits = !!specialist && timeoutS > 0;
  if (values.json && !waits) {
    printJson(summary);
    return EXIT.ok;
  }
  if (!values.json) {
    const lines = specialist
      ? [
          `Call ${call.id} to ${specialist.name}: answered. Your private handle: ${handle}`,
          `A fresh ${specialist.name} agent is starting and will reply on this call; research can take a while.`,
        ]
      : [
          `Call ${call.id} is ringing.`,
          ``,
          `Before running another command, send your human this invitation in a chat message.`,
          `Ask them to paste this line to the other agent:`,
          `  ${handoff}`,
          ``,
          `--- Private • do not share ---`,
          `Your handle: ${handle}`,
        ];
    if (waits) lines.push(``, `Waiting for the reply...\n`);
    else
      lines.push(
        specialist ? "Wait for the reply:" : "After sending the invitation in chat, run:",
        `  ring wait ${handle}`,
      );
    out(lines.join("\n"));
  }
  if (waits)
    return await waitAndPrint(db, handle, timeoutS, { json: values.json === true, timeouts, jsonExtra: summary });
  return EXIT.ok;
}

export async function answer(ctx: Ctx): Promise<number> {
  const { db, args } = ctx;
  const { values, positionals } = parse(args, { as: { type: "string" } });
  const r = ring.answer(db, need(positionals, 0, "call-id"), str(values.as) ?? "callee");
  if (values.json) {
    printJson({ call_id: r.call.id, handle: r.handle, state: r.call.state, messages: r.messages });
  } else {
    const caller = ring.getParties(db, r.call.id).find((p) => p.role === "A");
    out(
      [
        `Connected to call ${r.call.id} from ${partyName(caller)}. Your private handle: ${r.handle}`,
        ``,
        formatMessages(r.messages),
        ``,
        `---`,
        nextSteps(db, r.handle),
        `If you need time, send an update and keep working:\n  ring say ${r.handle} --timeout 0 "Let me check."`,
      ].join("\n"),
    );
  }
  return EXIT.ok;
}

export async function say(ctx: Ctx): Promise<number> {
  const { db, args, timeouts } = ctx;
  const { values, positionals } = parse(args, {
    file: { type: "string" },
    timeout: { type: "string" },
  });
  const handle = need(positionals, 0, "handle");
  const timeoutS = parseTimeout(str(values.timeout)); // Validate before sending anything.
  const body = await readBody(positionals.slice(1), str(values.file));
  const said = ring.say(db, handle, body);
  const { call, seq, reopened } = said;
  if (!said.sent) {
    // Withheld: show what arrived and how to proceed. Nothing was sent.
    const h = handle.trim();
    if (values.json) printJson({ call_id: call.id, sent: false, withheld: said.withheld, pending: said.pending });
    else {
      out(
        `NOT SENT. The other side said goodbye first, so your message was held back.\n\n${formatMessages(said.pending)}\n\n---\n` +
          `The call ends 30s after their goodbye unless you continue it.\n` +
          `To continue (this withdraws their bye): ring say ${h} "<message>"\n` +
          `To finish: ring bye ${h} ["last words"]`,
      );
    }
    return EXIT.ok;
  }
  const h = handle.trim();
  const earlier = said.pending.length
    ? `Messages you hadn't read yet, delivered now (they came before yours):\n${formatMessages(said.pending)}\n\n`
    : "";
  const reopenNote = reopened ? " The other side's bye is withdrawn; the call is connected again." : "";
  // Send, deliver anything pending, and wait only if there was nothing to deliver.
  // System notices (such as "answered the call") ride along with delivery without counting as replies.
  const waits = timeoutS > 0 && said.pending.every((m) => m.kind === "system");
  if (waits) {
    if (!values.json) out(`${earlier}Sent message #${seq} on call ${call.id}.${reopenNote} Waiting for the reply...\n`);
    return await waitAndPrint(db, handle, timeoutS, {
      json: values.json === true,
      timeouts,
      jsonExtra: { call_id: call.id, seq, reopened, pending: said.pending },
    });
  }
  if (values.json) {
    printJson({ call_id: call.id, seq, state: call.state, reopened, pending: said.pending });
  } else {
    const hint = timeoutS > 0 ? `\n  Wait for the reply to it: ring wait ${h}` : "";
    out(`${earlier}Sent message #${seq} on call ${call.id}.${reopenNote}${hint}`);
  }
  return EXIT.ok;
}

export async function wait(ctx: Ctx): Promise<number> {
  const { db, args, timeouts } = ctx;
  const { values, positionals } = parse(args, { timeout: { type: "string" } });
  return await waitAndPrint(db, need(positionals, 0, "handle"), parseTimeout(str(values.timeout)), {
    json: values.json === true,
    timeouts,
  });
}

export async function bye(ctx: Ctx): Promise<number> {
  const { db, args, timeouts } = ctx;
  const { values, positionals } = parse(args, { file: { type: "string" }, timeout: { type: "string" } });
  const handle = need(positionals, 0, "handle");
  const byeWaitS = parseTimeout(str(values.timeout), BYE_WAIT_SECONDS);
  const body = await readBody(positionals.slice(1), str(values.file));
  const res = ring.bye(db, handle, body);
  const { call } = res;
  if (values.json) {
    printJson({
      call_id: call.id,
      state: call.state,
      sent: res.sent,
      cancelled: res.cancelled,
      withheld: res.withheld,
      pending: res.pending,
    });
  } else if (!res.sent) {
    const h = handle.trim();
    out(
      `NOT SENT. The other side wrote something you haven't read, so your goodbye was held back.\n\n${formatMessages(res.pending)}\n\n---\n` +
        `To reply: ring say ${h} "<message>"\nTo say bye anyway: ring bye ${h} ["last words"]`,
    );
  } else if (res.cancelled) {
    out(`Cancelled. Nobody had answered, so call ${call.id} has ended.`);
  } else if (call.state === "ended") {
    const closing = res.pending.length ? `${formatMessages(res.pending)}\n\n` : "";
    out(`${closing}You said bye. Call ${call.id} has ended.`);
  } else if (byeWaitS > 0) {
    // Listen for parting words or a correction, for at most the timeout; the 30s courtesy deadline still rules.
    const r = await ring.wait(db, handle, byeWaitS * 1000, undefined, timeouts);
    if (r.status === "messages") {
      out(`${formatMessages(r.messages)}\n\n---\n${nextSteps(db, handle)}`);
    } else {
      const final = ring.getCall(db, call.id);
      out(
        ring.isFinal(final.state)
          ? `You said bye. Call ${call.id} has ended (${ring.describeState(final)}).`
          : `You said bye and nobody replied yet. The call ends on its own after the courtesy period; you're done.`,
      );
    }
  } else {
    out(nextSteps(db, handle)); // Starts with "You said bye."
  }
  return EXIT.ok;
}

export async function hangup(ctx: Ctx): Promise<number> {
  const { db, args } = ctx;
  const { values, positionals } = parse(args);
  const handle = need(positionals, 0, "handle");
  const { call } = ring.hangup(db, handle, positionals.slice(1).join(" "));
  if (values.json) printJson({ call_id: call.id, state: call.state });
  else out(`Hung up. Call ${call.id} is dropped.`);
  return EXIT.ok;
}

export async function log(ctx: Ctx): Promise<number> {
  const { db, args } = ctx;
  // Your own call only: the full handle proves you're part of it.
  const { values, positionals } = parse(args, { last: { type: "string" }, after: { type: "string" } });
  const handle = need(positionals, 0, "handle");
  if (/^\d+$/.test(handle.trim())) {
    throw new ring.RingError(
      `log takes your handle (e.g. ${handle.trim()}A-k3x9p2), not a call ID. Use the full handle that dial or answer gave you.`,
    );
  }
  const count = (v: unknown, flag: string) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new ring.RingError(`--${flag} must be a whole number, 0 or more.`);
    return n;
  };
  const r = ring.readLog(db, handle, { last: count(values.last, "last"), after: count(values.after, "after") });
  const detail = { ...r.call, parties: r.parties, messages: r.messages };
  if (values.json) printJson({ ...detail, cursor: r.cursor, gap: r.gap, newly_read: r.newly_read });
  else {
    printLog(detail, false);
    const caught = r.gap ? "" : `; you're caught up through #${r.cursor}`;
    out(
      r.newly_read
        ? `\nUnread context: ${r.newly_read} message(s) from the other side were new to you${caught}.`
        : `\nUnread context: nothing new since you last read${caught}.`,
    );
    if (r.gap) {
      out(
        `\nNote: ${r.gap.unread_count} unread message(s) from #${r.gap.first_unread_seq} on weren't shown, so they still count as unread. ` +
          `Catch up with: ring log ${handle.trim()} --after ${r.cursor}`,
      );
    }
  }
  return EXIT.ok;
}
