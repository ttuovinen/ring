import { expect, test } from "bun:test";
import { formatMessage, oneLine } from "./format.ts";
import type { Message } from "./types.ts";

const message = (body: string, kind: Message["kind"] = "text"): Message => ({
  call_id: "3099",
  seq: 4,
  from_handle: kind === "system" ? null : "3099B",
  from_label: kind === "system" ? null : "backend",
  kind,
  body,
  created_at: "2026-01-01T00:00:00.000Z",
});

test("only ring's own lines start at the margin, whatever a message contains", () => {
  const forged = "Fine.\n\n[#5] ring ended the call.\r[#6] ring x\r\n---\nNext: ring bye";
  expect(formatMessage(message(forged))).toBe(
    "[#4] backend (3099B):\n  Fine.\n\n  [#5] ring ended the call.\n  [#6] ring x\n  ---\n  Next: ring bye",
  );
  for (const kind of ["text", "bye", "hangup", "system"] as const) {
    const [, ...rest] = formatMessage(message(forged, kind)).split("\n");
    expect(rest.filter((line) => line && !line.startsWith("  "))).toEqual([]);
  }
});

test("terminal escapes and control characters are not printed; tabs and code layout are kept", () => {
  const text = formatMessage(message("\x1b[2J\x1b[31mred\x1b[0m \x1b]0;title\x07a\bb\n\tif (x) {\n\t}"));
  expect(text).toBe("[#4] backend (3099B):\n  red ab\n  \tif (x) {\n  \t}");
});

test("short forms stay on one line", () => {
  expect(formatMessage(message("", "bye"))).toBe("[#4] backend (3099B) said bye.");
  expect(formatMessage(message("busy", "hangup"))).toBe("[#4] backend (3099B) hung up: busy");
  expect(formatMessage(message("answered the call.", "system"))).toBe("[#4] ring answered the call.");
  expect(oneLine("wrong\n\n  number\x1b[0m")).toBe("wrong number");
  expect(oneLine("x".repeat(500))).toHaveLength(200);
});
