import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { dbPath } from "../core/db.ts";
import { formatDuration, parseDuration, RingError } from "../core/index.ts";

/**
 * A specialist is a standing service agents can call by name. Each call starts a fresh agent
 * process from `command`, which talks back through the ring CLI like any other party.
 */
export interface SpecialistDef {
  name: string;
  description: string;
  /** The program and its arguments for one agent session; the prompt is passed per `promptVia`. */
  command: string[];
  /** Working directory for the agent. */
  cwd: string;
  /** "argument": the prompt is appended as the last argument. "stdin": it is piped in. */
  promptVia: "argument" | "stdin";
  maxConcurrent: number;
  maxDurationMs: number;
  /** Role instructions: the markdown body of the definition file. */
  instructions: string;
  /** The file the definition came from. */
  path: string;
}

const NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_DURATION_MS = 60 * 60 * 1000;

/** $RING_SPECIALISTS, else a `specialists` folder next to the database (~/.ring/specialists). */
export function specialistsDir(): string {
  return process.env.RING_SPECIALISTS ?? join(dirname(dbPath()), "specialists");
}

function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

const SHELL_OPERATORS = /[|&;<>]/;

/**
 * Split a command string into program and arguments, the same way everywhere. Words are
 * separated by whitespace; "double" and 'single' quotes group words. There is no shell:
 * pipes, redirects, `;`, `&` and $VARIABLES are not interpreted, so unquoted operators are
 * refused instead of silently doing nothing. Backslashes are literal, except
 * \" inside double quotes.
 */
export function splitCommand(text: string, where = "command"): string[] {
  const args: string[] = [];
  let cur = "";
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (quote === '"' && c === "\\" && text[i + 1] === '"') cur += text[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) args.push(cur);
      cur = "";
      inWord = false;
    } else if (SHELL_OPERATORS.test(c)) {
      throw new RingError(
        `${where}: "${c}" needs a shell, and ring runs the command without one so it behaves the same on every OS. ` +
          `Quote it if it is part of an argument, or put the logic in a script and run that.`,
      );
    } else {
      cur += c;
      inWord = true;
    }
  }
  if (quote) throw new RingError(`${where}: unterminated ${quote} quote.`);
  if (inWord) args.push(cur);
  return args;
}

/** Parse one definition file: YAML frontmatter between --- lines, then the instructions. */
export function parseSpecialistFile(path: string, text: string): SpecialistDef {
  const where = `Specialist file ${path}`;
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new RingError(`${where} must start with a --- frontmatter block.`);
  let front: Record<string, unknown>;
  try {
    front = (Bun.YAML.parse(m[1]!) ?? {}) as Record<string, unknown>;
  } catch (err) {
    throw new RingError(`${where} has invalid frontmatter: ${(err as Error).message}`);
  }
  const str = (key: string) => {
    const v = front[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string" && typeof v !== "number") throw new RingError(`${where}: "${key}" must be a string.`);
    return String(v);
  };

  const name = str("name") ?? basename(path, ".md");
  if (!NAME_RE.test(name)) {
    throw new RingError(`${where}: name "${name}" must be lowercase letters, digits and dashes.`);
  }
  const rawCommand = front.command;
  let command: string[];
  if (Array.isArray(rawCommand)) {
    if (!rawCommand.length || rawCommand.some((a) => (typeof a !== "string" && typeof a !== "number") || a === "")) {
      throw new RingError(
        `${where}: "command" as a list must hold the program and its arguments as non-empty strings.`,
      );
    }
    command = rawCommand.map(String);
  } else if (typeof rawCommand === "string" && rawCommand.trim()) {
    command = splitCommand(rawCommand, `${where}: "command"`);
  } else {
    throw new RingError(`${where}: "command" is required, as a string or a list.`);
  }
  const promptVia = str("prompt_via") ?? "stdin";
  if (promptVia !== "argument" && promptVia !== "stdin") {
    throw new RingError(`${where}: "prompt_via" must be "argument" or "stdin".`);
  }
  const maxConcurrent = Number(str("max_concurrent") ?? DEFAULT_MAX_CONCURRENT);
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new RingError(`${where}: "max_concurrent" must be a whole number of at least 1.`);
  }
  const duration = str("max_duration");
  const instructions = m[2]!.trim();
  if (!instructions) throw new RingError(`${where} needs role instructions after the frontmatter.`);

  return {
    name,
    description: str("description") ?? "",
    command,
    cwd: resolve(dirname(path), expandHome(str("cwd") ?? "~")),
    promptVia,
    maxConcurrent,
    maxDurationMs: duration ? parseDuration(duration) : DEFAULT_MAX_DURATION_MS,
    instructions,
    path,
  };
}

export interface SpecialistFileError {
  path: string;
  message: string;
}

/** All valid specialists, plus errors for files that couldn't be loaded. */
export function loadSpecialists(dir = specialistsDir()): {
  specialists: SpecialistDef[];
  errors: SpecialistFileError[];
} {
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .sort();
  } catch {
    return { specialists: [], errors: [] };
  }
  const specialists: SpecialistDef[] = [];
  const errors: SpecialistFileError[] = [];
  for (const f of files) {
    const path = join(dir, f);
    try {
      const def = parseSpecialistFile(path, readFileSync(path, "utf8"));
      if (specialists.some((n) => n.name === def.name))
        errors.push({ path, message: `Duplicate specialist "${def.name}" in ${path}.` });
      else specialists.push(def);
    } catch (err) {
      errors.push({ path, message: (err as Error).message });
    }
  }
  return { specialists, errors };
}

export function getSpecialist(name: string, dir = specialistsDir()): SpecialistDef {
  const wanted = name.trim().toLowerCase();
  const { specialists, errors } = loadSpecialists(dir);
  const def = specialists.find((n) => n.name === wanted);
  if (def) return def;
  // A file named after the specialist that failed to load explains why it's missing.
  const broken = errors.find((e) => basename(e.path, ".md").toLowerCase() === wanted);
  if (broken) throw new RingError(broken.message);
  const known = specialists.map((n) => n.name).join(", ");
  throw new RingError(
    `No specialist called "${name}". ${known ? `Known specialists: ${known}.` : `No specialists are set up in ${dir}.`} See: ring directory`,
  );
}

export const describeLimits = (n: SpecialistDef) =>
  `up to ${n.maxConcurrent} at once, ${formatDuration(n.maxDurationMs)} per call`;
