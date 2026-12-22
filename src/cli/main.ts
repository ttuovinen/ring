#!/usr/bin/env bun
import pkg from "../../package.json";
import { openDb } from "../core/db.ts";
import * as ring from "../core/index.ts";
import { cleanup, dashboard, operator } from "./commands/admin.ts";
import { answer, bye, dial, hangup, log, say, wait } from "./commands/call.ts";
import { directory, supervise } from "./commands/specialists.ts";
import { upgrade } from "./commands/upgrade.ts";
import type { Ctx } from "./context.ts";
import { HELP_TOPICS, helpText } from "./help.ts";
import { defaultWaitSeconds, EXIT, out } from "./io.ts";

const COMMANDS: Record<string, (ctx: Ctx) => Promise<number> | number> = {
  dial,
  answer,
  say,
  wait,
  bye,
  hangup,
  log,
  operator,
  directory,
  supervise,
  cleanup,
  dashboard,
};

async function run(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  // Only a help request in command position (or `<cmd> --help` with nothing else), never a
  // "-h" inside a message: `say 4721A -- -h` must send "-h", not print help.
  const isHelp = (a: string | undefined) => a === "help" || a === "--help" || a === "-h";
  if (!cmd || isHelp(cmd) || (args.length === 1 && isHelp(args[0]))) {
    // `help <topic>`; `help <cmd>` and `<cmd> --help` show that command's topic where there is one.
    const topicFor: Record<string, string> = {
      operator: "operator",
      directory: "specialists",
      cleanup: "operator",
      dashboard: "operator",
    };
    const name = isHelp(cmd) ? args[0] : cmd;
    const topic = name && (topicFor[name] ?? (isHelp(cmd) ? name : undefined));
    const text = helpText(topic, pkg.version, defaultWaitSeconds());
    if (text === null) {
      throw new ring.RingError(`No help topic "${topic}". Topics: ${HELP_TOPICS.join(", ")}, all.`);
    }
    out(text);
    return EXIT.ok;
  }
  if (cmd === "--version" || cmd === "version") {
    out(pkg.version);
    return EXIT.ok;
  }

  if (cmd === "upgrade") return await upgrade({ args }); // Needs no database either.

  const db = openDb();
  const timeouts = ring.timeoutsFromEnv();
  // No daemon: every command tidies up stuck calls before doing its own work.
  if (cmd !== "cleanup" && cmd !== "dashboard") ring.sweep(db, timeouts);

  const ctx: Ctx = { db, args, timeouts };
  const handler = COMMANDS[cmd];
  if (handler) return await handler(ctx);
  if (cmd === "status") {
    throw new ring.RingError(
      "There is no status command for agents. Use ring log <handle> or ring wait <handle> on your own call.",
    );
  }
  throw new ring.RingError(`Unknown command "${cmd}". See: ring help`);
}

run(Bun.argv.slice(2)).then(
  // Set exitCode and let the loop drain: process.exit() can cut off stdout still queued on a pipe.
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    const known =
      err instanceof ring.RingError ||
      (err instanceof Error && String((err as { code?: unknown }).code ?? "").startsWith("ERR_PARSE_ARGS"));
    const message = known ? (err as Error).message : err instanceof Error ? (err.stack ?? err.message) : String(err);
    process.stderr.write(`error: ${message}\n`);
    process.exitCode = EXIT.error;
  },
);
