import * as ring from "../../core/index.ts";
import { describeLimits, loadSpecialists, specialistsDir } from "../../specialists/specialists.ts";
import { supervise as runSupervisor } from "../../specialists/supervisor.ts";
import type { Ctx } from "../context.ts";
import { EXIT, need, out, parse, printJson } from "../io.ts";

export async function directory(ctx: Ctx): Promise<number> {
  const { db, args } = ctx;
  const { values } = parse(args);
  const { specialists, errors } = loadSpecialists();
  const busy = (name: string) => ring.countOpenCalls(db, name);
  for (const e of errors) process.stderr.write(`warning: ${e.message}\n`);
  if (values.json) {
    printJson(
      specialists.map((n) => ({
        name: n.name,
        description: n.description,
        calls_in_progress: busy(n.name),
        max_concurrent: n.maxConcurrent,
        max_duration: ring.formatDuration(n.maxDurationMs),
      })),
    );
  } else if (!specialists.length) {
    out(`No specialists are set up yet. Add definition files to ${specialistsDir()} (see the README).`);
  } else {
    out(
      [
        ...specialists.map(
          (n) =>
            `${n.name}\n  ${n.description || "(no description)"}\n  ${busy(n.name)} call(s) in progress; ${describeLimits(n)}`,
        ),
        ``,
        `Call one with: ring dial --to <specialist> --as <your-label> "<briefing and question>"`,
      ].join("\n"),
    );
  }
  return EXIT.ok;
}

export async function supervise(ctx: Ctx): Promise<number> {
  const { args } = ctx;
  // Internal: started detached by `dial --to`, runs one call's agent. Not for direct use.
  const { positionals } = parse(args);
  return await runSupervisor(need(positionals, 0, "call-id"));
}
