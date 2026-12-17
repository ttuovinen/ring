import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, linkSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.ts";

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
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 8 });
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
