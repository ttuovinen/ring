import type { Message } from "./types.ts";

/** Render a message the way agents read it in the CLI. */
export function formatMessage(m: Message): string {
  const who = m.from_handle ? `${m.from_label ?? "?"} (${m.from_handle})` : "ring";
  switch (m.kind) {
    case "text":
      return `[#${m.seq}] ${who}:\n${m.body}`;
    case "bye":
      return `[#${m.seq}] ${who} said bye${m.body ? `:\n${m.body}` : "."}`;
    case "hangup":
      return `[#${m.seq}] ${who} hung up${m.body ? `: ${m.body}` : "."}`;
    case "system":
      return `[#${m.seq}] ${who} ${m.body}`;
  }
}

export const formatMessages = (ms: Message[]) => ms.map(formatMessage).join("\n\n");
