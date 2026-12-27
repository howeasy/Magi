---
status: accepted
---

# Worker slots are host-wide and a full host queues

A headless run takes a slot in the host's ledger (`slots` records, `src/slots.mjs`) for each pool it belongs to: `background` (a run nobody blocks on), `worker` (a run allowed to write) and `lane:<name>`. A run that finds a pool full waits in a queue, also a ledger record, and starts by itself when the runs ahead of it release theirs. The queue is bounded in depth (`MAGI_QUEUE_DEPTH`, 8) and in time (`MAGI_QUEUE_WAIT_MS`, 30 min). `BACKGROUND_LIMIT` appears only when the queue is also full, or when `MAGI_QUEUE_DEPTH=0` asks for the old refusal.

We chose this over keeping the per-process counter because a host runs several harness sessions, each with its own Magi server, and each used to get its own full allowance: the fleet's "two worker seats per host" could not be said in Magi at all. We chose a ledger record per run over a lock-protected counter because a counter outlives a server that died holding it, while a record carries the owner's pid and birth marker, so a dead owner's slot is reaped by the next admission, and the round it owned is closed `INTERRUPTED` in the same pass. We chose queueing over refusal as the default because a controller that is refused has to poll and retry, which is the scheduling Magi must not do; it only has to not lose the request.

## Considered options

Refuse as before but host-wide (rejected as the default: pushes retry loops into every caller; kept as `MAGI_QUEUE_DEPTH=0`). A resident dispatcher process (rejected: Magi keeps none, and a daemon is out of scope). Queueing in the caller's server memory (rejected: lost with the server, invisible to the other servers on the host).

## Consequences

Admission is a SQLite transaction, so it is exact across processes; liveness is the owner's pid and (off Windows) birth marker, the same limit the `workers` table has. A queued run's time limit starts when it starts, not when it was accepted. A queued wait polls the ledger once a second (`MAGI_QUEUE_POLL_MS`) rather than being woken; promotion latency is that interval. A server that exits closes its queued rounds `INTERRUPTED` (work item 5), so a scheduler can requeue within seconds. Pools are first come first served per pool; a run needing two pools can wait behind one that needs only one of them.

Two properties found in review (2026-11-25) are kept on purpose. **Line order is a sequence number the ledger assigns under the admission lock**, not the millisecond clock: two runs that ask in the same millisecond (or from two servers) would otherwise sort by their random keys and start out of order. **A slot's owner is a live process, so a failed release is never left to the reaper**: the ledger gives a write 25 ms, and a release that met a busy ledger used to be dropped, holding the slot until its server exited. It is now remembered and retried at the next reap or queue poll, and a queue poll that finds the ledger busy tries again instead of failing and stranding its place.
