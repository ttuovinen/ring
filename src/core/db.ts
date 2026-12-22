import { Database } from "bun:sqlite";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { RingError } from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (
  id         TEXT PRIMARY KEY,
  state      TEXT NOT NULL CHECK (state IN ('ringing', 'connected', 'closing', 'ended', 'dropped')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS parties (
  handle        TEXT PRIMARY KEY,
  call_id       TEXT NOT NULL REFERENCES calls (id),
  role          TEXT NOT NULL CHECK (role IN ('A', 'B')),
  label         TEXT NOT NULL,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  said_bye      INTEGER NOT NULL DEFAULT 0,
  joined_at     TEXT NOT NULL,
  UNIQUE (call_id, role)
);

CREATE TABLE IF NOT EXISTS messages (
  call_id     TEXT NOT NULL REFERENCES calls (id),
  seq         INTEGER NOT NULL,
  from_handle TEXT REFERENCES parties (handle),
  kind        TEXT NOT NULL CHECK (kind IN ('text', 'bye', 'hangup', 'system')),
  body        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  PRIMARY KEY (call_id, seq)
);

CREATE INDEX IF NOT EXISTS calls_by_update ON calls (updated_at);
`;

/** Schema changes after the base schema. Entry i upgrades user_version i to i + 1. */
const MIGRATIONS: string[] = [
  // 1: liveness tracking and end reasons, for cleaning up stuck calls.
  `ALTER TABLE parties ADD COLUMN last_seen_at TEXT;
   ALTER TABLE calls ADD COLUMN end_reason TEXT;
   UPDATE parties SET last_seen_at = joined_at;`,
  // 2: calls placed to a specialist from the directory.
  `ALTER TABLE calls ADD COLUMN number TEXT;
   CREATE INDEX IF NOT EXISTS calls_by_number ON calls (number, state);`,
  // 3: a hard end time for calls to specialists, enforced by the sweep even if the supervisor dies.
  `ALTER TABLE calls ADD COLUMN deadline_at TEXT;`,
  // 4: secret handles, call chains and operator approval. Parties from before this have no
  // secret and keep working with their bare handles.
  `ALTER TABLE parties ADD COLUMN secret TEXT;
   ALTER TABLE calls ADD COLUMN parent_call_id TEXT;
   ALTER TABLE calls ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE calls ADD COLUMN approval TEXT;`,
  // 5: the specialist's process, so waiting callers can be told what's observably happening.
  `ALTER TABLE calls ADD COLUMN agent_pid INTEGER;
   ALTER TABLE calls ADD COLUMN agent_started_at TEXT;
   ALTER TABLE calls ADD COLUMN agent_exited_at TEXT;`,
  // 6: a persisted courtesy deadline after the first goodbye, and the specialist's execution budget,
  // so the deadline can start when the call connects (after any operator approval).
  `ALTER TABLE calls ADD COLUMN closing_deadline_at TEXT;
   ALTER TABLE calls ADD COLUMN max_duration_ms INTEGER;
   UPDATE calls SET max_duration_ms = CAST((julianday(deadline_at) - julianday(created_at)) * 86400000 AS INTEGER)
     WHERE deadline_at IS NOT NULL;`,
  // 7: IDs of calls the operator deleted, so a new call never reuses one and inherits stale handles.
  `CREATE TABLE IF NOT EXISTS deleted_calls (id TEXT PRIMARY KEY, deleted_at TEXT NOT NULL);`,
  // 8: keep existing call history when renaming directory entries to specialists.
  `ALTER TABLE calls RENAME COLUMN number TO specialist;
   DROP INDEX IF EXISTS calls_by_number;
   CREATE INDEX calls_by_specialist ON calls (specialist, state);`,
  // 9: each call keeps the limits it was dialed with (null: off), so no other process's settings can
  // drop it. Calls from before this get the defaults. Columns of features cut before 0.1.0 go.
  `ALTER TABLE calls ADD COLUMN answer_timeout_ms INTEGER DEFAULT 86400000;
   ALTER TABLE calls ADD COLUMN idle_timeout_ms INTEGER DEFAULT 86400000;
   ALTER TABLE calls DROP COLUMN parent_call_id;
   ALTER TABLE calls DROP COLUMN depth;
   ALTER TABLE calls DROP COLUMN approval;`,
];

/** The database's schema version. Refuses one this ring is too old to understand. */
function schemaVersion(db: Database): number {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  if (version > MIGRATIONS.length) {
    throw new RingError(
      `This database was written by a newer ring (schema ${version}; this ring understands up to ${MIGRATIONS.length}). Run: ring upgrade`,
    );
  }
  return version;
}

/** Bring the schema up to date. Exported for tests. */
export function migrate(db: Database): void {
  if (schemaVersion(db) === MIGRATIONS.length) return;
  db.transaction(() => {
    // Re-check inside the write lock: another process, maybe a newer ring, may have migrated meanwhile.
    for (let v = schemaVersion(db); v < MIGRATIONS.length; v++) db.exec(MIGRATIONS[v]!);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
  }).immediate();
}

export const defaultDb = () => join(homedir(), ".ring", "ring.db");

/** Where ring lives: $RING_DB, else ~/.ring/ring.db. */
export function dbPath(): string {
  // Absolute, so child processes in other folders (a specialist) find the same database.
  return resolve(process.env.RING_DB ?? defaultDb());
}

/**
 * Switch a fresh database to WAL. SQLite doesn't always honor busy_timeout for this one pragma
 * when several processes create the file at once, so retry briefly on lock errors.
 */
function enableWal(db: Database): void {
  const deadline = Date.now() + 5000;
  for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return;
    } catch (err) {
      if (!/locked|busy/i.test(String(err)) || Date.now() > deadline) throw err;
      Bun.sleepSync(delay + Math.random() * delay);
    }
  }
}

// Only tighten Ring's own directories. A custom database may live in a shared parent.
export function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory()) throw new RingError(`Expected a directory at ${path}.`);
  if (stat.mode & 0o077) chmodSync(path, 0o700);
}

function protectExisting(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw new RingError(`Expected a private database file at ${path}.`);
  if (stat.mode & 0o077) {
    try {
      chmodSync(path, stat.mode & 0o700);
    } catch (err) {
      // SQLite can remove a sidecar when another process closes.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

/** Open (and create if needed) the ring database. Safe to use from many processes at once. */
export function openDb(path: string = dbPath()): Database {
  try {
    if (dirname(path) === dirname(defaultDb())) privateDir(dirname(path));
    else mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // SQLite derives new WAL and SHM permissions from the database file.
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      protectExisting(path);
    }
    protectExisting(`${path}-wal`);
    protectExisting(`${path}-shm`);
    return openAt(path);
  } catch (err) {
    if (err instanceof RingError) throw err;
    const why = (err as Error).message.replace(/^SQLiteError: /, "");
    throw new RingError(
      `Can't use the ring database at ${path}: ${why}. Check that the folder is writable, or point RING_DB at another file.`,
    );
  }
}

function openAt(path: string): Database {
  const db = new Database(path, { readwrite: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  enableWal(db);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  migrate(db);
  return db;
}
