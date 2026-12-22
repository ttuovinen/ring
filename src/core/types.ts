export type CallState = "ringing" | "connected" | "closing" | "ended" | "dropped";

export type Role = "A" | "B";

export type MessageKind = "text" | "bye" | "hangup" | "system";

export interface Call {
  id: string;
  state: CallState;
  created_at: string;
  updated_at: string;
  /** Why the call ended or was dropped; null while it's open. */
  end_reason: string | null;
  /** The directory specialist this call was placed to, or null for an ad-hoc call. */
  specialist: string | null;
  /** For calls to specialists: when ring drops the call regardless of activity. */
  deadline_at: string | null;
  /** For calls to specialists: the agent process the supervisor started, and when it started and exited. */
  agent_pid: number | null;
  agent_started_at: string | null;
  agent_exited_at: string | null;
  /** While a goodbye is waiting for a reply: when the call ends if nobody answers it. */
  closing_deadline_at: string | null;
  /** For calls to specialists: the execution budget, which starts when the call connects. */
  max_duration_ms: number | null;
  /** How long the call may ring unanswered, set when it was dialed; null for no limit. */
  answer_timeout_ms: number | null;
  /** How long either party may be inactive once connected, set when it was dialed; null for no limit. */
  idle_timeout_ms: number | null;
}

export interface Party {
  handle: string;
  call_id: string;
  role: Role;
  label: string;
  last_read_seq: number;
  said_bye: number;
  joined_at: string;
  /** Last time this party ran any command on the call, including waiting on it. */
  last_seen_at: string | null;
}

export interface Message {
  call_id: string;
  seq: number;
  from_handle: string | null;
  from_label: string | null;
  kind: MessageKind;
  body: string;
  created_at: string;
}

export interface CallSummary extends Call {
  parties: Party[];
  message_count: number;
}

export interface CallDetail extends Call {
  parties: Party[];
  messages: Message[];
}

export type WaitResult =
  | { status: "messages"; call: Call; messages: Message[] }
  | { status: "timeout"; call: Call }
  | { status: "over"; call: Call };

/** An error meant for the agent using the CLI: the message says what went wrong and what to do. */
export class RingError extends Error {}

export const isFinal = (state: CallState) => state === "ended" || state === "dropped";
