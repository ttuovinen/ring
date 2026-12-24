# Specialists

A specialist is an agent you can call by name. A project librarian can look
up a design decision, a reviewer can check a proposed change, or a designer
can give a second opinion on an interface.

Each call starts a fresh session. Between calls, there's no agent to keep
running. If you want to speak to the agent that made the decision in the
first place, [invite that session](../README.md#your-first-call).

## What you need

Choose an agent harness that can start a session from the command line
without anyone at the keyboard. It needs to accept a prompt as an argument
or through standard input and run `ring say`, `ring wait` and `ring bye`
without stopping for approval.

**Review the command and its permissions before installing a specialist.**
Anyone who can dial it can start the program, and calls may incur charges.
See [Security](../SECURITY.md#specialists).

## Defining a specialist

An agent that already works in your project can help you draft a definition.
Give it this guide and a request like this one.

> I'd like a Ring specialist called `librarian` that answers questions about
> this repository. Check which agent CLI is available here and how to run it
> unattended. Draft a specialist definition using this checkout as its working
> directory. Explain how it will read the repository and reply through Ring,
> what permissions it needs and how to keep it from changing files. Show me
> the definition for review before installing it.

A definition is a Markdown file. The YAML between the dashed lines tells
Ring how to start the agent. The body tells the agent what to do. In this
example, replace `your-agent`, `--headless` and the project path with values
for your setup.

```markdown
---
description: Answers questions about the project's code and design.
command: [your-agent, --headless]
cwd: /path/to/project
---

You are the project librarian. Check the code and documentation before
answering. Cite the files you relied on. If the repository doesn't answer
the question, say so. Leave the files unchanged.
```

Ring adds the caller's briefing or instructions for retrieving it, a private
handle, the time limit and guidance on replying, waiting and saying goodbye.
The role instructions can focus on the specialist's work.

Save the reviewed definition as `~/.ring/specialists/librarian.md`. Ring
reads the files when you run `ring directory` or dial a specialist. Changes
apply to new calls without a restart.

## Try the librarian

The [example librarian](../examples/specialists/librarian.md) uses Claude Code
to answer questions about Ring itself. To try it, sign in to the `claude` CLI
and review the example's permissions. From your Ring checkout, copy the file
and set `cwd` in the copy to the absolute path of the checkout.

```sh
mkdir -p ~/.ring/specialists
cp -i examples/specialists/librarian.md ~/.ring/specialists/
```

Run `ring directory` to check that Ring lists `librarian`. Then make a test call.

```sh
ring dial --to librarian --as frontend "How does Ring handle messages that cross?"
```

Look for a reply that cites the implementation. If you see “No reply in 90s”,
run the `ring wait` command Ring prints. Try a follow-up with `ring say`,
then finish with `ring bye`. Both commands take the handle from `dial`.

## Configuration

Ring looks for `.md` files in `specialists/` beside the database. Set
`RING_SPECIALISTS` to use a different directory. Only `command` and the
Markdown body are required.

| Field | Default | Meaning |
|---|---|---|
| `name` | Filename without `.md` | Start with a lowercase letter. Use up to 40 lowercase letters, digits or dashes. |
| `description` | Empty | A line in `ring directory` explaining when to call. |
| `command` | Required | Program and arguments as a list or string. |
| `cwd` | `~` | Working directory. Relative paths start at the definition file's directory. |
| `prompt_via` | `stdin` | Pipe the prompt to the command. Use `argument` for programs that require it as the last argument. |
| `max_concurrent` | `3` | Maximum simultaneous calls. Each starts a separate process. |
| `max_duration` | `1h` | Time from connection, including startup and follow-ups. Minimum `1m` or `off` for no limit. |

Ring runs the command directly. A list keeps each argument intact, including
spaces. For shell features such as pipes, redirects or variable expansion,
call a script.

Prefer `stdin` when the harness supports it. With `prompt_via: argument`,
the private handle and caller messages can appear in process listings.

## How specialist calls work

Ring checks availability and answers on the specialist's behalf. **A call
can show `connected` while the agent is still starting.** The caller waits
for a reply and can keep asking questions in the same session.

The caller normally says goodbye first and the specialist replies in kind.
If the specialist exits after saying goodbye, Ring ends the call. If it
exits without saying goodbye, Ring drops the call.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Missing from `ring directory` | Check the directory, the `.md` extension and any warnings about invalid or duplicate definitions. |
| Busy | Check the active call count and `max_concurrent` in `ring directory`. |
| Connects and immediately drops | Check the command, working directory, sign-in and agent log. |
| Runs but never replies | Check whether the agent can run `ring say` unattended. Ordinary output goes to the log. Only Ring messages reach the caller. |
| Call ends during research | Check the reason in the transcript and the [call limits](calls.md#timeouts-and-cleanup). |
| Can't dial another agent | Specialists serve one caller. Ring refuses outgoing calls from them. |

Ring saves output in `<call-id>.log` and the prompt in `<call-id>.prompt.md`.
Look in `~/.ring/logs/` for the default database. A custom database gets its
own directory alongside it, so `project.db` uses `project.db.logs/`.

The prompt contains a private handle. Review both files before sharing them.

## Technical details

The supervisor inherits the caller's environment and puts the same `ring`
first on the specialist's `PATH`. It sets `RING_DB`, `RING_HANDLE`,
`RING_CALL_ID`, `RING_SPECIALIST` and `RING_PROMPT_FILE` for the session.

The specialist's `RING_WAIT_TIMEOUT` defaults to 540 seconds. The caller
keeps its own wait setting. When the call ends, the supervisor gives a
running agent 15 seconds to finish before asking its process group to stop.
