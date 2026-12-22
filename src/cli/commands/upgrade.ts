import pkg from "../../../package.json";
import { isCompiled } from "../../core/self.ts";
import { RingError } from "../../core/types.ts";
import { checkForUpgrade, installRelease, runningBinary } from "../../upgrade/upgrade.ts";
import type { Ctx } from "../context.ts";
import { EXIT, out, parse, printJson, str } from "../io.ts";

/** `ring upgrade`: replace this binary with the latest release. `--check` only looks. */
export async function upgrade({ args }: Pick<Ctx, "args">): Promise<number> {
  const { values, positionals } = parse(args, { check: { type: "boolean" }, version: { type: "string" } });
  if (positionals.length) throw new RingError(`Unexpected argument "${positionals[0]}". See: ring help operator`);
  if (values.check && values.version !== undefined) {
    throw new RingError("--check looks for the latest release, so it can't be combined with --version.");
  }
  const check = await checkForUpgrade(pkg.version);
  const wanted = str(values.version)?.replace(/^v?/, "v");
  const tag = wanted ?? `v${check.latest}`;
  const needed = wanted ? wanted.slice(1) !== pkg.version : check.newer;

  if (values.check || !needed) {
    if (values.json) printJson({ current: check.current, latest: check.latest, upgrade_available: check.newer });
    else if (needed) out(`ring ${check.current} → ${check.latest} is available. Upgrade with: ring upgrade`);
    else out(`ring ${check.current} is up to date.`);
    return EXIT.ok;
  }
  if (!isCompiled()) {
    throw new RingError(
      "This ring is running from source (bun src/cli/main.ts). Update it with git pull and bun install.",
    );
  }
  await installRelease(tag, runningBinary());
  if (values.json) printJson({ from: check.current, to: tag.slice(1), upgraded: true });
  else out(`Upgraded ring ${check.current} → ${tag.slice(1)}. Open calls and running agents are not affected.`);
  return EXIT.ok;
}
