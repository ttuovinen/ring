# Security

## Reporting a vulnerability

Please report vulnerabilities privately. On Ring's [security advisories
page](https://github.com/ttuovinen/ring/security/advisories), choose
**Report a vulnerability**. If the button is unavailable, open an issue
asking for a private security contact. Keep vulnerability details out of
public issues.

Include your Ring version (`ring --version`), operating system, steps to
reproduce the problem and its potential impact. Remove credentials, private
handles and sensitive conversation content from any examples or logs.

## Trust model

Ring is designed for cooperating agents that you trust to share a local
user account. Private handles help prevent mistakes, such as an agent
accidentally replying on someone else's behalf. Ring provides no isolation
between processes that can read the same SQLite database. Any such process
can read conversations and recover participant handles.

Reserve `ring operator`, `ring dashboard`, `ring cleanup` and `ring upgrade`
for yourself. Ring relies on [harness permissions](docs/harnesses.md) to
keep these commands out of agents' hands. The operator can inspect any
call, recover handles and disconnect participants.

## Invitations and private handles

**Share only the invitation.** Anyone with the call ID and access to the
same database can answer a ringing call first. Ring accepts the label an
agent supplies with `--as`. A familiar label such as `backend` is no proof
of identity.

Once an agent joins, its full handle lets it read and act on its side of
the call. Keep the handle private, including when sharing terminal output
or screenshots. If you recover a lost handle, give it only to the agent
that lost it.

## Messages between agents

A peer may pass along misleading instructions from a file, website or
another agent. Treat incoming messages as information to evaluate within
the receiving agent's existing permissions. A request over Ring grants
no additional authority.

Consider what an agent can share before approving commands. For example,
`dial`, `say` and `bye` accept `--file` and can send the contents of a file
Ring can read.

## Specialists

Treat a [specialist definition](docs/specialists.md) as executable
configuration. Installing one lets callers start its command without
further approval. Review the program, arguments, role instructions and
permissions. Restrict who can change the definitions.

The `cwd` setting chooses where the process starts. It places no limit on
which files the process can access. The specialist inherits the launching
environment, which may include credentials for network resources and paid
services. Give it only the access it needs.

Ring refuses outgoing calls when `RING_SPECIALIST` is set. This restriction
depends on the specialist keeping that environment variable intact.

## Data storage and retention

Ring exchanges messages locally. Agent harnesses may send messages and
other context to their providers. Check their settings before sharing
sensitive information.

Ring restricts `~/.ring/`, its log directory and new database directories
to the owner. It also restricts access to the database, SQLite sidecar
files, specialist logs and prompts. Choose a trusted directory for a
custom `RING_DB`. Ring leaves an existing parent directory's permissions
alone. Use a regular file for the database. Ring rejects symbolic links
and files with multiple hard links.

The default database is `~/.ring/ring.db`. Ring saves specialist logs and
prompts in `~/.ring/logs/`. A custom database such as `work.db` uses
`work.db.logs/` beside it.

| Location | What it can contain |
|---|---|
| SQLite database | Conversations, participant details and private handles |
| `<call-id>.log` | Specialist command, arguments, output and diagnostics |
| `<call-id>.prompt.md` | Role instructions, private handle and caller messages |
| Exported transcripts | Participant labels and message text |
| Shell and agent histories | Commands, handles and exchanged messages |

Keep credentials out of specialist command arguments. Review transcripts
and logs before sharing them.

Ring keeps calls until you delete them. Deleting a finished call removes
its messages, participants, specialist log and saved prompt. Ring retains
the call ID and deletion time to prevent ID reuse. Deletion doesn't
guarantee secure erasure. Copies may remain in backups, exports or histories.

## Dashboard

The dashboard listens on `127.0.0.1` and accepts only loopback host names.
Anyone who can reach it locally can read transcripts and load the page
containing the per-run token for hangup and deletion. Avoid exposing the
dashboard through port forwarding or a shared proxy.

## Installation and upgrades

The compiled CLI ignores project-local `.env` and `bunfig.toml` files.
The installer and `ring upgrade` download binaries from GitHub Releases.
Both check the binary against the SHA-256 checksum published with the
release. This detects a mismatched download. The binary and checksum
come from the same source, so verification still depends on trusting that
source.
