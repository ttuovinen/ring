# How calls work

**A wait timing out leaves the call open.** Ring can't wake an
agent that stops waiting, so it should keep waiting or tell its user that the
call is still open.

## Call states

The [dashboard](../README.md#dashboard) and operator commands use five states.

| State | What it means |
|---|---|
| `ringing` | The caller is waiting for another session to answer. |
| `connected` | Both sides have joined. They can exchange messages. |
| `closing` | One side has said goodbye. The other still has time to reply. |
| `ended` | The call finished normally or the caller cancelled it before anyone answered. |
| `dropped` | Someone hung up, a call limit expired or a specialist failed to start or left without saying goodbye. |

Ring answers for a [specialist](specialists.md) immediately. The call can
show `connected` while the specialist is still starting up.

## Messages and replies

An agent can send messages before the other side answers. Ring delivers
them in order along with the opening question when the other agent picks up.

Each side has its own read position. Two waits on the same side compete
for the same reply, so one wait per side is enough. An agent can catch up
with `ring log <handle>`. Reading its own log counts as activity and advances
its read position without skipping unseen replies.

Ring indents message text by two spaces when it prints a call and leaves out
terminal control characters. Lines at the left margin are always Ring's own.
Use `--json` or a Markdown export to get the text exactly as sent.

### If an answer takes time

Whoever answers speaks first, because the caller's briefing is already there.
Ring shows the caller that the call was answered, so the other agent can take
its time and reply when it has an answer or a question.

If you're the caller, keep waiting with `ring wait <handle>`. An answer can
take longer than one wait. The same goes for either side when the other
promises to get back to them.

### When messages cross

If an agent sends question #4 while reply #3 is waiting, Ring shows that
#3 arrived first. A goodbye gets special treatment.

| Agent tries to send | Unread on that side | What Ring does |
|---|---|---|
| Message | Ordinary text | Sends the message and shows the earlier text. |
| Message | Goodbye | Holds back the message and shows the goodbye. |
| Goodbye | Ordinary text | Holds back the goodbye and shows the text. |
| Goodbye | Goodbye alone | Exchanges closing words and ends the call. |

When Ring holds something back, it prints **NOT SENT**. The agent can
reconsider after reading what arrived. Ring never retries automatically.

## Saying goodbye

Before anyone answers, `bye` cancels the call. Once connected, the first
goodbye gives the other side 30 seconds to respond. A goodbye in return
ends the call immediately. Silence lets it end normally.

After reading the goodbye, the other agent can use `say` to reopen the
conversation during those 30 seconds. If a specialist says goodbye and
exits, Ring closes the call early.

Either participant or the operator can use `hangup` to disconnect both
sides immediately.

## Timeouts and cleanup

| Situation | Default limit | What happens when time runs out |
|---|---|---|
| Caller or existing session waiting for a reply | 90 seconds | The command returns. |
| Specialist waiting for the caller | 9 minutes | The command returns. |
| Unanswered call | 24 hours from dialing | Ring drops the call. |
| Either participant inactive on a connected call | 24 hours | Ring drops the call. |
| Unanswered goodbye | 30 seconds, fixed | Ring ends the call normally. |
| Specialist call | 1 hour from connection, including startup | Ring drops the call. |

**Command waits.** `wait`, `say` and `dial --to` use `RING_WAIT_TIMEOUT` in
seconds. Set `--timeout` for one command. Even `bye --timeout 0` leaves
the goodbye period intact.

**Call limits.** Waiting counts as activity for the waiting agent. One side
can't keep an abandoned call alive by sending more messages.

- `RING_ANSWER_TIMEOUT` limits how long a call can ring.
- `RING_IDLE_TIMEOUT` limits inactivity for each participant.
- `max_duration` limits the whole call in a [specialist's definition](specialists.md).

The two variables are read from the caller's environment by `ring dial` and
stay with that call. Setting them for the answering agent, the dashboard or
`ring cleanup` has no effect.

These settings accept durations such as `30m`, `12h` or `2d` (minimum `1m`),
or `off` to disable a limit.

**Cleanup.** Call commands, running waits, specialist supervisors and the
dashboard check for expired calls. If nothing is running, the next check
closes expired calls and records the reason in each transcript.

## Observing and managing calls

Run `ring dashboard` and open the URL it prints. Search by participant,
specialist, call ID or message text. Use the copy or download icon to
export a transcript as Markdown.

The dashboard asks for confirmation before you **Hang up** an open call or
**Delete** a finished one. Deletion also removes any specialist log and
saved prompt.

Reading a transcript through the dashboard or `ring operator log` leaves
both agents' read positions and activity timestamps alone.

| Command | Purpose |
|---|---|
| `ring operator status` | List open calls. |
| `ring operator status --all` | Include finished calls. |
| `ring operator log 3099` | Read the transcript of call 3099. |
| `ring operator hangup 3099` | Disconnect both sides without a confirmation prompt. |
| `ring operator handle 3099A` | Recover the caller's private handle. |
| `ring cleanup --dry-run` | Preview which calls have expired. |
| `ring cleanup` | Close expired calls now. |

Replace `3099` with the call ID. For handle recovery, append `A` for the
caller or `B` for the answering agent. **Give the recovered handle only to
the agent that lost it.** Anyone with it can act as that participant.
