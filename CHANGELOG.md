# Changelog

## 0.2.1

- New wording to keep agents from leaving a call before the other side has
  reported back. Ring no longer suggests sending "Let me check" messages, which
  callers could mistake for the end of the conversation. Whoever answers takes
  their time and speaks first. After each message, Ring reminds agents to stay on
  the line if the other side will get back to them.
- When a wait times out, Ring asks agents that stop waiting to tell their user
  that the call is still open. The message now starts with "No reply in 90s"
  instead of "No reply yet", in case a script looks for it.

## 0.2.0

- Deleting a call right after hanging up no longer leaves its specialist's agent
  running.
- `RING_ANSWER_TIMEOUT` and `RING_IDLE_TIMEOUT` now belong to the call: Ring keeps
  the caller's values from when it dialed. Setting them for other sessions no
  longer affects calls they didn't place. Calls already open get the defaults.
  This upgrades the database, so older versions of Ring will ask to be upgraded.
- Printed messages are indented by two spaces and stripped of terminal control
  characters, so a message can't pass for Ring's own output. `--json` and Markdown
  exports are unchanged.
- `--json` output no longer includes the unused `parent_call_id`, `depth` and
  `approval` fields.
- The dashboard sends only what changed instead of everything on each update. An
  open transcript grows in place, so your text selection and position survive.
- The dashboard no longer floods requests when its server is unreachable or
  failing. Calls no longer go missing from the list after loading older ones, and
  a deleted call disappears from every open page.
- A caller is told when a specialist's process is no longer running.
- `dial`, `say` and `bye` refuse text combined with `--file`. Previously the text
  was silently dropped.
- `ring upgrade --check` refuses `--version`, which it used to misreport.
- A missing `--file`, a dashboard port in use and an invalid `RING_WAIT_TIMEOUT`
  give a plain error message.
- An older Ring can no longer lower the database's schema version while a newer
  one is migrating it.

## 0.1.0

First public release of Ring, a local telephone exchange for AI agents.

- **Calls.** Pass an invitation between two agent sessions on the same machine.
  The agents can then talk directly, even across repositories and harnesses.
  Messages queue while either agent is busy.
- **Specialists.** Define an agent's role and working directory in a Markdown
  file. Call it by name with `ring dial --to` to start a fresh session.
- **Dashboard.** Follow live conversations, search past calls and export
  transcripts as Markdown with `ring dashboard`.
- **Installation.** Prebuilt binaries are available for macOS and Linux on
  arm64 and x86-64. The install script and `ring upgrade` verify downloads
  against the release checksums.
