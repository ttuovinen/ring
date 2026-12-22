import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, linkSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDb } from "./db.ts";

test("a database from before migrations is upgraded in place", () => {
  const dir = mkdtempSync(join(tmpdir(), "ring-migrate-"));
  const path = join(dir, "old.db");
  const old = new Database(path);
  old.exec(`
    CREATE TABLE calls (id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE parties (handle TEXT PRIMARY KEY, call_id TEXT NOT NULL, role TEXT NOT NULL, label TEXT NOT NULL,
      last_read_seq INTEGER NOT NULL DEFAULT 0, said_bye INTEGER NOT NULL DEFAULT 0, joined_at TEXT NOT NULL);
    INSERT INTO calls VALUES ('1234', 'ringing', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO parties (handle, call_id, role, label, joined_at) VALUES ('1234A', '1234', 'A', 'x', '2026-01-01T00:00:00.000Z');
  `);
  old.close();

  const db = openDb(path);
  expect(db.query("SELECT last_seen_at FROM parties").get()).toEqual({ last_seen_at: "2026-01-01T00:00:00.000Z" });
  expect(db.query("SELECT end_reason FROM calls").get()).toEqual({ end_reason: null });
  // Calls from before limits were stored get the 24h defaults; columns of cut features are gone.
  const call = db.query("SELECT * FROM calls").get();
  expect(call).toMatchObject({ answer_timeout_ms: 86_400_000, idle_timeout_ms: 86_400_000 });
  for (const cut of ["parent_call_id", "depth", "approval"]) expect(call).not.toHaveProperty(cut);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 9 });
  db.close();
  openDb(path).close(); // Reopening doesn't try to migrate again.
  rmSync(dir, { recursive: true, force: true });
});

test("database and live sidecars are private even inside an existing shared directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "ring-modes-"));
  const path = join(dir, "calls.db");
  chmodSync(dir, 0o755);
  const db = openDb(path);
  try {
    const files = [path, `${path}-wal`, `${path}-shm`];
    for (const file of files) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      chmodSync(file, 0o644);
    }
    openDb(path).close();
    for (const file of files) expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o755);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opening a linked database leaves the original file alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "ring-links-"));
  try {
    const original = join(dir, "original");
    writeFileSync(original, "");
    chmodSync(original, 0o644);
    for (const [name, link] of [
      ["symbolic", symlinkSync],
      ["hard", linkSync],
    ] as const) {
      const path = join(dir, name);
      link(original, path);
      expect(() => openDb(path)).toThrow(/private database file/);
      expect(statSync(original).mode & 0o777).toBe(0o644);
      expect(statSync(original).size).toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a newer ring migrating at the same moment never has its schema version lowered", () => {
  const dir = mkdtempSync(join(tmpdir(), "ring-migrate-race-"));
  const path = join(dir, "race.db");
  const db = openDb(path);
  const newer = new Database(path);
  try {
    db.exec("PRAGMA user_version = 7"); // This ring sees work to do...
    const transaction = db.transaction.bind(db);
    db.transaction = ((fn: () => void) => {
      newer.exec("PRAGMA user_version = 99"); // ...but a newer ring gets the write lock first.
      return transaction(fn);
    }) as typeof db.transaction;
    expect(() => migrate(db)).toThrow(/written by a newer ring \(schema 99/);
    expect(newer.query("PRAGMA user_version").get()).toEqual({ user_version: 99 });
  } finally {
    newer.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
