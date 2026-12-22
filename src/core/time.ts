import { RingError } from "./types.ts";

/** How long a goodbye waits for a reply before the call ends. Fixed: a courtesy, not a policy. */
export const CLOSING_MS = 30_000;

export interface Timeouts {
  /** An unanswered call is dropped this long after it was dialed. */
  ringMs: number;
  /** A connected call is dropped when a party has been inactive this long. */
  idleMs: number;
}

export const SECOND = 1000;

const MINUTE = 60 * SECOND;

const HOUR = 60 * MINUTE;

const DAY = 24 * HOUR;

export const DEFAULT_TIMEOUTS: Timeouts = { ringMs: DAY, idleMs: DAY };

const UNITS: Record<string, number> = { s: SECOND, m: MINUTE, h: HOUR, d: DAY };

/** Parse "90s", "30m", "24h", "2d" (a bare number is seconds). "off" disables the timeout. */
export function parseDuration(text: string): number {
  const t = text.trim().toLowerCase();
  if (t === "off" || t === "never") return Number.POSITIVE_INFINITY;
  const m = /^(\d+(?:\.\d+)?)\s*([smhd]?)$/.exec(t);
  if (!m) throw new RingError(`Can't parse duration "${text}". Use e.g. 90s, 30m, 24h, 2d or off.`);
  const ms = Number(m[1]) * UNITS[m[2] || "s"]!;
  if (ms < MINUTE) throw new RingError(`Duration "${text}" is too short; the minimum is 1m.`);
  return ms;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "off";
  for (const [unit, size] of [
    ["d", DAY],
    ["h", HOUR],
    ["m", MINUTE],
  ] as const) {
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${Math.round(ms / SECOND)}s`;
}

/** "40s", "3m", "2h", "1d": how long ago, compactly. */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / SECOND));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** The limits for a new call, from the caller's $RING_ANSWER_TIMEOUT and $RING_IDLE_TIMEOUT. */
export function timeoutsFromEnv(env: Record<string, string | undefined> = process.env): Timeouts {
  const pick = (name: string, fallback: number) => (env[name] ? parseDuration(env[name]!) : fallback);
  return {
    ringMs: pick("RING_ANSWER_TIMEOUT", DEFAULT_TIMEOUTS.ringMs),
    idleMs: pick("RING_IDLE_TIMEOUT", DEFAULT_TIMEOUTS.idleMs),
  };
}
