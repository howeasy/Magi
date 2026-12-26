---
status: accepted
---

# Lanes are a host file, and a spent quota cools the provider on the host

A lane is a name in `<MAGI_HOME>/lanes.json` for a harness, a model, limits and an ordered fallback list. A failure whose text says the provider's usage limit is spent is its own error (`QUOTA_SPENT`), and it puts the provider (harness plus model) into a cooldown record in the host's ledger until the reset time the text names, or for an hour when it names none. Lane planning skips a cooling lane for its fallback; a whole chain cooling fails fast with `LANE_COOLING` and the reset time. A laned run that hits a spent limit while running is started again once on the next lane, only when it cannot have written anything.

We chose a JSON file beside `remotes.json` over environment variables (a lane is a table, and the operator edits it without restarting every harness session; it is read per request) and over a field in the ledger (the file is the operator's, reviewable and copyable between hosts). We chose to key the cooldown by provider identity, not lane name, because two lanes on one model share one quota and a request that named only `model` spends it too. We chose failure text over a usage API because the omp lanes (OpenCode Go, Codex through omp) have none; 30 spent-limit failures across the five ledgers all carried the text, and the fixtures in `test/fixtures/spent-limit-failures.json` are those strings. We chose "retry only when the git tree is identical" over "retry always" because a worker that wrote half a change and a second model that starts over in the same tree is worse than a failure the scheduler can see.

## Considered options

Parse a provider usage API (rejected: absent for the omp lanes). Retry on the fallback regardless of writes (rejected: duplicate or conflicting edits). A fixed global cooldown (rejected: monthly caps reset in days, weekly in hours; the text says which). Cross-harness fallback from inside one tool (rejected for now: a lane on another harness needs another tool's engine; such an entry is skipped, and `kind:"lanes"` shows which tool serves each lane).

## Consequences

A wrong parse of a reset time costs at most a cooldown too long (`magi lanes clear`) or too short (one more failing run, which then cools it again). A cooldown is host-local, so on four hosts a spent monthly quota is learned four times, one failed run each. A text Magi does not recognise stays `PEER_FAILED` and cools nothing; the fixtures pin the known ones and a new provider message needs one more line there.
