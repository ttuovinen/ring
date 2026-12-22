import type { Message } from "./types.ts";

/**
 * Text from a participant, safe to print: no terminal escapes or control characters besides
 * newlines and tabs, so a message can't move the cursor or rewrite what is on screen.
 */
function printable(text: string): string {
  return (
    Bun.stripANSI(text)
      .replace(/\r\n?/g, "\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
  );
}

const indent = (text: string) => text.replace(/^(?=.)/gm, "  ");

/** `text` in one short line, for status sentences. */
export function oneLine(text: string, max = 200): string {
  const flat = printable(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Render a message the way agents read it in the CLI. Bodies are indented, so only ring's own lines
 * start at the margin and a message can't pass for a notice or another party's message.
 */
export function formatMessage(m: Message): string {
  const who = m.from_handle ? `${m.from_label ?? "?"} (${m.from_handle})` : "ring";
  const body = printable(m.body);
  /** On the header's line when it fits there, else as an indented block. */
  const trailing = body.includes("\n") ? `:\n${indent(body)}` : `: ${body}`;
  switch (m.kind) {
    case "text":
      return `[#${m.seq}] ${who}:\n${indent(body)}`;
    case "bye":
      return `[#${m.seq}] ${who} said bye${body ? `:\n${indent(body)}` : "."}`;
    case "hangup":
      return `[#${m.seq}] ${who} hung up${body ? trailing : "."}`;
    case "system":
      return `[#${m.seq}] ${who} ${indent(body).trimStart()}`;
  }
}

export const formatMessages = (ms: Message[]) => ms.map(formatMessage).join("\n\n");
