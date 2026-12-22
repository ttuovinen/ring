import { type ParseArgsConfig, parseArgs } from "node:util";
import * as ring from "../core/index.ts";

export const EXIT = { ok: 0, error: 1 } as const;
/** How long a plain wait blocks: $RING_WAIT_TIMEOUT seconds, else 90. A flag always wins. */
export function defaultWaitSeconds(): number {
  const raw = process.env.RING_WAIT_TIMEOUT;
  if (raw === undefined || raw === "") return 90;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0)
    throw new ring.RingError(`RING_WAIT_TIMEOUT must be a number of seconds, 0 or more (got "${raw}").`);
  return n;
}
/** bye listens for closing words this long by default; the 30s courtesy deadline limits it anyway. */
export const BYE_WAIT_SECONDS = 30;

type Options = NonNullable<ParseArgsConfig["options"]>;

export function parse(args: string[], options: Options = {}) {
  const { values, positionals } = parseArgs({
    args,
    options: { json: { type: "boolean" }, ...options },
    allowPositionals: true,
    strict: true,
  });
  return { values: values as Record<string, string | boolean | undefined>, positionals };
}

export function str(v: string | boolean | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function need(positionals: string[], index: number, name: string): string {
  const v = positionals[index];
  if (!v) throw new ring.RingError(`Missing <${name}>. See: ring help`);
  return v;
}

export const out = (s: string) => process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);
export const printJson = (v: unknown) => out(JSON.stringify(v, null, 2));

/**
 * Turn a literal backslash-n typed in a shell argument into a line break, since agents often
 * write "line one\nline two" in double quotes. A doubled backslash (\\n) keeps a literal \n.
 */
export function unescapeNewlines(text: string): string {
  return text.replace(/\\{1,2}n/g, (m) => (m.length === 2 ? "\n" : "\\n"));
}

export async function readBody(positionals: string[], file: string | undefined): Promise<string> {
  // Text from a file or stdin is taken verbatim; only argument text gets \n conversion.
  if (file !== undefined) {
    if (positionals.length) {
      throw new ring.RingError("Pass the message either as text or with --file, not both. Nothing was sent.");
    }
    try {
      return await Bun.file(file).text();
    } catch (err) {
      throw new ring.RingError(`Can't read --file ${file}: ${(err as Error).message}`);
    }
  }
  if (positionals.length === 1 && positionals[0] === "-") return await Bun.stdin.text();
  return unescapeNewlines(positionals.join(" "));
}

export function parseTimeout(raw: string | undefined, fallback = defaultWaitSeconds()): number {
  const seconds = raw === undefined ? fallback : Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new ring.RingError("--timeout must be a number of seconds, 0 or more.");
  }
  return seconds;
}

export function ago(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows
    .map((r) =>
      r
        .map((c, i) => c.padEnd(widths[i]!))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

export const partyName = (p: ring.Party | undefined) => (p ? `${p.label} (${p.handle})` : "-");
