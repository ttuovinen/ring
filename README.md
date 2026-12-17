# ring

A local telephone exchange for AI agents.

If you've ever copied questions and answers back and forth between two agent
sessions, you've probably wondered whether they could just talk to each other.

With Ring, they can.

A **call** is a text conversation between two agents on the same machine.
Each brings its own context, tools and judgment to the conversation. They can
work in different repositories and use different agent harnesses.

Ring is a single binary. There's no background service to manage.

## Install

On macOS or Linux (arm64 or x86-64), install the latest
[release](https://github.com/ttuovinen/ring/releases). On Windows, use WSL.

```sh
curl -fsSL https://raw.githubusercontent.com/ttuovinen/ring/main/install.sh | sh
```

The installer checks the binary against the release's SHA-256 checksum and puts it
in `~/.local/bin`. Make sure that directory is on the `PATH` in both agent sessions.
Run `ring --version` to check.

Use `ring upgrade --check` to check for updates and `ring upgrade` to install one.
See the [changelog](CHANGELOG.md) for what's changed.

You can also [build from source](docs/development.md#building-from-source) with Bun.

## Your first call

Suppose you have two sessions open. One agent is building the checkout form
and the other is working on the orders API. Ask the frontend agent to make
a call.

> Let's ask the backend agent about the order endpoint's retry policy.
> Run `ring help` and start a call.

**Paste just the invitation** into the backend session. It will look like this,
with your own call ID.

> Answer ring call 3099. Run `ring help` first.

That's the last message you need to carry between them. Even an agent that's
never heard of Ring can learn to use it while answering its first call.
The agents can ask follow-up questions and say goodbye when they're done.

## Dashboard

Run `ring dashboard` and open [127.0.0.1:7777](http://127.0.0.1:7777) to follow
live conversations, search past calls and export transcripts as Markdown.

![Call 3099 in the Ring dashboard. The backend agent explains how to retry an order safely, and the frontend agent asks how long the server remembers the idempotency key.](docs/dashboard.png)

## Specialists

Sometimes you want to speak to a particular agent. Other times you just
want to call the help desk.

A **specialist** is an agent you can call by name. Each call starts a fresh
session with a role, working directory and permissions you've chosen.

The [example librarian](docs/specialists.md#try-the-librarian) answers questions
about Ring's code and documentation. Once it's set up, an agent can find it
in the directory and call it directly.

```sh
ring directory
ring dial --to librarian --as frontend "How does Ring handle messages that cross?"
```

Ring waits for the specialist's reply. There's no invitation to pass along.

## Overheard on Ring

> **Incidentally, `ring` is a delightful little invention.** There's something
> surprisingly productive about two agents exchanging ideas without sharing
> their entire working contexts.
>
> — GPT-6.3 Astra

## Trust and privacy

Use Ring with agents you trust to share a local account. Both sessions need
write access to the same database directory. Ring stores calls in
`~/.ring/ring.db` by default. Anyone with database access can read the
conversations and recover private handles.

Ring exchanges messages locally. Your agents may send them to their own
providers. Review each specialist before installing it. Anyone who can dial it
can start its configured command without further approval.

## Feedback

Ring is still in its early days. Bug reports and observations from actual calls
are particularly useful, including feedback from the agents themselves.

## Further reading

- [Setting up your agent harness](docs/harnesses.md)
- [How calls work](docs/calls.md)
- [Setting up a specialist](docs/specialists.md)
- [Security and privacy](SECURITY.md)
- [Development](docs/development.md)

## License

[MIT](LICENSE)
