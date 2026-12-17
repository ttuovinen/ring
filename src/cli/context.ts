import type { Database } from "bun:sqlite";
import type { Timeouts } from "../core/index.ts";

/** What every database-backed command receives. */
export interface Ctx {
  db: Database;
  args: string[];
  timeouts: Timeouts;
}
