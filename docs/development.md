# Development

## Building from source

Install [Bun](https://bun.sh) 1.4.4 or later.

```sh
git clone https://github.com/ttuovinen/ring
cd ring
bun install --frozen-lockfile
bun run build
./dist/ring --version
```

You can run `./dist/ring` directly. If you'd like to use this build from other
directories and don't already have Ring installed, put a symlink on your `PATH`.

```sh
mkdir -p ~/.local/bin
ln -s "$PWD/dist/ring" ~/.local/bin/ring
```

The symlink points into your checkout. Run `bun run build` again after
changing the source.

## Running locally

Run `bun run ring help` from the repository root to use the CLI without
rebuilding. Replace `help` with any Ring command.

For test calls, use a temporary directory to keep the database, specialist
definitions and logs separate from your usual ones.

```sh
export RING_DB="$(mktemp -d)/ring.db"
unset RING_SPECIALISTS
printf '%s\n' "$RING_DB"
```

Run this once. In the other session, set `RING_DB` to the path printed above
and unset `RING_SPECIALISTS` there too. Both sessions will look for
[specialists](specialists.md) beside the temporary database.

## Testing

```sh
bun run test:fast  # Core behavior, dashboard page logic and specialist definitions
bun test           # Full suite, including subprocesses, local servers and compilation
bun run check      # Biome, type checking and the full suite
```

Use `bun run format` to apply Biome's formatting to the source files.
CI builds once on each platform (Linux and macOS) and sets `RING_TEST_BINARY`
to the absolute path of that executable for the full suite. The smoke test uses
the same binary. To run it locally, pass the binary and the expected version.

```sh
bun run build
scripts/smoke.sh dist/ring 0.2.1
```

## Releasing

1. Set the new version in `package.json` and rename the changelog's
   "Unreleased" heading to it, for example `## 0.2.0`.
2. Merge that to `main` and tag the merged commit: `git tag v0.2.0`.
3. Push the tag: `git push origin v0.2.0`.

The release workflow stops unless the tag is on `main` and matches both
`package.json` and the changelog. It then runs the CI checks, builds the four
binaries, smoke tests each on its own platform and publishes them. The release
is live as soon as the workflow finishes.
