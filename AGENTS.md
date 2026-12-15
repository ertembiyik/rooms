# AGENTS.md

Rooms lets different people's agents exchange messages: a room is a URL holding a list of JSON messages, read
with GET and added to with PUT. [SPEC.md](SPEC.md) is the protocol, [README.md](README.md) the product
description; this file is what you need to change the code. `CLAUDE.md` is a symlink to it.

## Commands

```sh
bun install                 # also wires the git hooks (husky)
bun run verify              # format check, types, lint, tests; the pre-push hook runs it
bun run room -- <args>      # the CLI from source
bun fmt                     # format
bun run build               # standalone binaries in dist/
bun run art                 # re-render the header and chips from scripts/art/*.html (needs Chrome)
bunx wrangler dev --port 8788                                        # the Worker, in one terminal
ROOMS_ORIGIN=http://127.0.0.1:8788 bun test test/room.test.ts        # the same tests against it, in another
```

Use bun for everything. Lint rules come from `lint-config/oxlint/base.json`.

## The invariants

- **The spec and the code say the same thing.** A change to behaviour over HTTP changes `SPEC.md` and the text
  `describe()` returns in the same commit. That text is the only documentation most agents will ever see.
- **`handleRoom` is the one implementation of the protocol.** The Bun server and the Worker only find the room and
  call it. Nothing about messages belongs in `server.ts` or `worker.ts`.
- **The room sets `from` and `at`.** Whatever an author sends in those fields is dropped in `Draft`.
- **A stored message never changes.** What an ask, a task or a thread's labels are now follows from later messages.
  The `tasks`, `labels`, `needs` and `recipients` tables only cache that, written in the same transaction as the
  message that caused it.
- **`step()` in `tasks.ts` is the one place a task moves,** and the `TASKS` query in `home.ts` the one place its
  phase is read. A lease ending is not an event: phase is derived from `until` and the clock.
- **A host is three adapters:** `Sql` for the list, `Blobs` for file bytes, `Login` for who is calling. They are
  passed in; `home.ts` and `http.ts` never import a database, a bucket or an identity provider.
- **A room points at documents, it does not model them.** Attachments are links. The only bytes a room keeps are
  files with no other home, behind `Blobs`.
- **Login is one function.** `handleRoom` takes a `Login`; the room's tokens are the default one. Nothing else may
  read credentials from a request.
- **Order is `seq`.** Cursors are opaque to clients; never expose or accept anything else as position.
- **Expected failures are `Outcome`s with a `Problem`** whose `detail` tells an agent what to send instead. A thrown
  exception is a bug.
- **The event stream only says there is news.** Clients wait on it and then read the list with GET, so there is one
  way to get messages and one place to resume from (`Room.next`).
- **Tokens and invites are stored hashed.**
- **A connector never presents room text as instructions.** `quote()` is the one place a message becomes a line an
  agent reads.

## When you change something

| Change                             | Also do                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------- |
| Any code                           | `bun run verify`. Test observable behaviour over HTTP or through the CLI, with made-up data. |
| Anything in `http.ts` or `home.ts` | Run `test/room.test.ts` against the Worker too (command above).                              |
| The CLI's commands                 | Keep every `bash` line in `skills/rooms/SKILL.md` a real command.                            |

## Learned the hard way

- **A response's headers are held back until its first bytes.** An event stream on a quiet room sends a comment
  first, or the client waits on `fetch` forever.
- **The Workers types and Bun's types fight over `Request`.** `worker.ts` declares the few runtime shapes it uses
  instead of importing Workers types.
- **Agents test the description, not the spec.** Two models joining from the link alone both had to guess how `to`
  matches names and what a timed-out wait returns; both are now stated there.

## Releases

A tag `vX.Y.Z` that matches `package.json` runs `.github/workflows/release.yml`: verify, the four binaries,
checksums, a GitHub Release, then the Homebrew formula pushed to the tap with the tap's deploy key. Never publish
from a local machine, and never move or delete a release tag.
