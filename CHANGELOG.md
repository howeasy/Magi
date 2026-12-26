# Changelog

Magi has no versioned releases yet; entries are dated. After updating, run
`node bin/magi.mjs install` and restart every harness session.

## 2026-12-26

### Added

- Worker slots shared by every Magi server on a machine, with a queue:
  `magi queue`, `queue first`, `queue move <task> <host>`.
- Lanes (`lanes.json`): named routes with a model, limits and a fallback. A spent
  usage limit rests the model until its reset time.
- `projects.json`: standing rules, default models and a no-commands policy per folder.
- `magi fleet status` and `magi deploy-check` for the machines in `remotes.json`.
- A remote worker can work in a folder that is already on that machine.
- A bubblewrap launch wrapper for Linux, and a live check of a deployment (`deploy/`).
- For unattended use: interrupted runs are closed and reported, a push hook
  (`MAGI_NOTIFY_HOOK`), and pointer-mode replies that keep long answers out of context.
- `kind: "transcript"` with a `taskId` reads what a headless worker did, even after it failed.
- Each headless reply names the model that answered, when the harness reports it.

### Changed

- **Headless Codex workers no longer get your MCP servers, apps or plugins.** They
  run outside Codex's sandbox. Name the ones a worker should keep in
  `MAGI_CODEX_KEEP_MCP`.
- `allowCommands: false` is enforced on Codex: the worker has no shell and reads
  through read-only file tools.
- Repository snapshots run in the background, stop after 30 seconds, and write
  nothing to your repository's object store. Earlier versions left loose objects
  there; `git prune` removes them. It also removes any other unreachable object,
  so look at `git prune -n` first.
- Pushes to a remote host skip your repository's pre-push hooks.

### Fixed

- A finished omp reply was reported as a failure when omp had retried a call on the way.
- A headless Claude worker could be ended while its subagents were still working.
- Requests could go to finished Codex worker threads and never be read.
- An omp advisor whose every call failed was reported as having run.
- A message whose receipt came late stayed `unconfirmed`; it is now checked again.

## 2026-11-10

- A headless run is started again when its provider is at capacity, and is told
  to wrap up shortly before its time limit.
- Fixes from a review: lost and misrouted messages, safer config edits, wrong status text.

## 2026-10-30

- First public version.
