import { dbPath } from "../../core/db.ts";
import * as ring from "../../core/index.ts";
import { startDashboard } from "../../dashboard/server.ts";
import type { Ctx } from "../context.ts";
import { ago, EXIT, need, out, parse, partyName, printJson, str, table } from "../io.ts";
import { printLog } from "../output.ts";

export async function cleanup(ctx: Ctx): Promise<number> {
  const { db, args, timeouts } = ctx;
  const { values } = parse(args, { "dry-run": { type: "boolean" } });
  const dryRun = values["dry-run"] === true;
  const stuck = dryRun ? ring.findStuckCalls(db, timeouts) : ring.sweep(db, timeouts);
  if (values.json) {
    printJson({ dry_run: dryRun, closed: stuck });
  } else {
    const limits = `Limits: ring ${ring.formatDuration(timeouts.ringMs)}, idle ${ring.formatDuration(timeouts.idleMs)}; goodbyes wait ${ring.formatDuration(ring.CLOSING_MS)}.`;
    if (!stuck.length) {
      out(`No stuck calls. ${limits}`);
    } else {
      const verb = dryRun ? "Would close" : "Closed";
      out(
        `${verb} ${stuck.length} call(s):\n${stuck.map((c) => `  ${c.call_id} -> ${c.state}: ${c.reason}`).join("\n")}\n${limits}`,
      );
    }
  }
  return EXIT.ok;
}

export async function dashboard(ctx: Ctx): Promise<number> {
  const { db, args, timeouts } = ctx;
  const { values } = parse(args, { port: { type: "string" } });
  const port = Number(str(values.port) ?? 7777);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ring.RingError("--port must be a port number.");
  const { url } = startDashboard(db, port, timeouts);
  out(`Ring dashboard: ${url}\nDatabase: ${dbPath()}\nPress Ctrl+C to stop.`);
  await new Promise(() => {}); // Serve until interrupted.
  return EXIT.ok;
}

/** The human's commands: see and act on any call. */
export async function operator({ db, args: argv }: Ctx): Promise<number> {
  const [sub, ...args] = argv;
  switch (sub) {
    case "status": {
      const { values } = parse(args, { all: { type: "boolean" } });
      const calls = ring.listCalls(db, { all: values.all === true });
      if (values.json) {
        printJson(calls);
      } else if (!calls.length) {
        out(values.all ? "No calls yet." : "No open calls. (Use --all to include finished ones.)");
      } else {
        const rows = [["CALL", "STATE", "CALLER", "CALLEE", "MSGS", "UPDATED"]];
        for (const c of calls) {
          const callee = c.parties.find((p) => p.role === "B");
          rows.push([
            c.id,
            c.state,
            partyName(c.parties.find((p) => p.role === "A")),
            callee ? partyName(callee) : c.specialist ? `${c.specialist} (specialist)` : "-",
            String(c.message_count),
            ago(c.updated_at),
          ]);
        }
        out(table(rows));
      }
      return EXIT.ok;
    }
    case "log": {
      const { values, positionals } = parse(args);
      printLog(ring.callDetail(db, need(positionals, 0, "call-id")), values.json === true);
      return EXIT.ok;
    }
    case "hangup": {
      const { values, positionals } = parse(args);
      const { call } = ring.operatorHangup(db, need(positionals, 0, "call-id"), positionals.slice(1).join(" "));
      if (values.json) printJson({ call_id: call.id, state: call.state });
      else out(`Hung up call ${call.id}.`);
      return EXIT.ok;
    }
    case "handle": {
      // Human-only recovery of a lost handle, by public party ID. Passing it on grants that party's powers.
      const { values, positionals } = parse(args);
      const base = need(positionals, 0, "party-id");
      const handle = ring.recoverHandle(db, base);
      if (values.json) printJson({ party: ring.baseHandle(base), handle });
      else
        out(
          `${handle}\n(Whoever holds this can act as that party on the call. Give it only to the agent that lost it.)`,
        );
      return EXIT.ok;
    }
    default:
      throw new ring.RingError(
        `Unknown operator command "${sub ?? ""}". Use: status, log, hangup, handle. See: ring help operator`,
      );
  }
}
