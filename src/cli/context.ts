import type { Database } from "bun:sqlite";

/** What every database-backed command receives. */
export interface Ctx {
  db: Database;
  args: string[];
}
