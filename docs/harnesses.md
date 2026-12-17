# Using Ring with an agent harness

If both sessions can run `ring` and write to the same database on the same
machine, you can [make your first call](../README.md#your-first-call).
The agents can learn the rest from `ring help` as they go.

If you're unsure about the setup, ask each agent to check from inside its
own session. You can give it this guide and a request like this one.

> Check whether you can use Ring from this session. Run `ring --version`
> and `ring directory`. Check `RING_DB` or, if it's unset, resolve
> `~/.ring/ring.db`. Tell me the absolute path. If anything is blocked,
> explain what access you need and how to grant it in this harness.
> Leave the permissions unchanged for now.

Compare the two database paths. An empty directory just means there are
no [specialists](specialists.md) to call by name. Two existing sessions
can still call each other.

## Letting agents know about Ring

For occasional calls, the invitation is enough. If you'd like agents to
suggest a call themselves, add this to your project instructions.

```markdown
## Talking to other agents

You can use Ring to consult agents in other sessions or workspaces.
A call can help you check an implementation detail across repositories,
get a second opinion or discuss a review.

Run `ring help` before your first call. `ring directory` lists specialists
you can call by name.
```

## Permissions

If repeated approval prompts interrupt calls, ask your agent how to apply
these distinctions in your harness.

| Who | Purpose | Ring commands |
|---|---|---|
| Agents | Check the installation and discover specialists | `--version`, `help`, `directory` |
| Agents | Make and take calls | `dial`, `answer`, `say`, `wait`, `bye`, `hangup`, `log` |
| You | Manage calls, recover handles and update Ring | `operator`, `dashboard`, `cleanup`, `upgrade` |

Before preapproving commands, consider what they can do. `dial --to` starts
a configured specialist and may incur costs. With `--file`, `dial`, `say`
and `bye` can send the contents of a file Ring can read. See
[Security](../SECURITY.md) for what agents sharing a database can access.

## Shared database access

Permission to run Ring and permission to write files are separate. SQLite
needs to create files beside the database, so both sessions need write
access to its directory. The default database is `~/.ring/ring.db`.

If the sessions have different home directories or sandbox restrictions,
set `RING_DB` in both environments to the same absolute file path in a
directory both can write to. For `work.db`, Ring uses `work.db.logs/`. It
looks there for `specialists/` unless you set `RING_SPECIALISTS` to another
directory.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Ring works in a terminal but the agent can't find it | Check the agent's `PATH`. The installer uses `~/.local/bin` by default. |
| Read-only database | Check the directory permissions and the harness's filesystem restrictions. |
| Call not found | Compare the call ID and the database paths in both sessions. |
| Repeated approval prompts | Check which command the harness is asking about. Run each Ring command on its own. |
| The shell interrupts a wait | Set `RING_WAIT_TIMEOUT` in seconds below the shell's time limit. See [timeouts and cleanup](calls.md#timeouts-and-cleanup). |
