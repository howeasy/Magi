// Host-wide run slots. Every Magi server on a machine shares one ledger, so a
// cap kept in a server's memory (the old per-process counter) let two Claude
// agents each start their own full allowance. A slot is a ledger record owned
// by a live process; a run that cannot get one waits in a queue, also a ledger
// record, and starts when the runs ahead of it release theirs.
//
// A run holds one slot per *pool* it belongs to: `background` (a run nobody is
// blocked on), `worker` (a run allowed to write: the fleet's worker seats) and
// `lane:<name>` (a lane's host-wide concurrency). It starts only when every pool
// has room. ponytail: the caps are read per call from the environment and the
// lane file; a table of per-host settings would be the upgrade.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { processStartedAt } from '../omp/process-identity.js';
import { BridgeError } from './exec.mjs';
import { setRecord, removeRecord, listRecords } from './store.mjs';
import { magiHome, withStateLock, ownProcessStartedAt, closeRound, readTask } from './state.mjs';

const NS = 'slots';

function positive(name, fallback, { zero = false } = {}) {
  const raw = (process.env[name] ?? '').trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < (zero ? 0 : 1)) {
    throw new BridgeError('BAD_CONFIG', `${name} must be a ${zero ? 'non-negative' : 'positive'} whole number, got "${raw}". Set it to ${fallback} (or unset it) and restart the Magi server.`);
  }
  return n;
}

/**
 * The host's limits. `background`: runs nobody waits on (MAGI_MAX_BACKGROUND,
 * default 4). `worker`: runs allowed to write (MAGI_MAX_WORKERS, default 2).
 * `remote`: runs on each other machine (MAGI_MAX_REMOTE, default 4).
 * `queueDepth`: how many runs may wait for a slot (MAGI_QUEUE_DEPTH, default 8;
 * 0 restores the old refusal: BACKGROUND_LIMIT at once). `queueWaitMs`: the
 * longest a run waits (MAGI_QUEUE_WAIT_MS, default 30 min).
 */
export function slotConfig() {
  return {
    background: positive('MAGI_MAX_BACKGROUND', 4),
    worker: positive('MAGI_MAX_WORKERS', 2),
    remote: positive('MAGI_MAX_REMOTE', 4),
    queueDepth: positive('MAGI_QUEUE_DEPTH', 8, { zero: true }),
    queueWaitMs: positive('MAGI_QUEUE_WAIT_MS', 30 * 60_000),
    pollMs: positive('MAGI_QUEUE_POLL_MS', 1000),
  };
}

/**
 * The pools a run belongs to and each one's cap. A run in no pool takes no slot.
 * A laned run is always in its lane's pool (uncapped when the lane sets no
 * `concurrency`), so what runs on a lane is visible host-wide.
 */
export function poolsFor({ background = false, allowWrites = false, lane = null, laneConcurrency = null, host = null }, config = slotConfig()) {
  // A worker on another machine costs this one an ssh process, not a seat: it is
  // counted against that machine (MAGI_MAX_REMOTE each, default 4).
  if (host) return { [`host:${host}`]: config.remote };
  const caps = {};
  if (background) caps.background = config.background;
  if (allowWrites) caps.worker = config.worker;
  if (lane) caps[`lane:${lane}`] = laneConcurrency ?? Infinity;
  return caps;
}

// Whether the process that owns a record is still the one that wrote it. A bare
// pid is reused on a host that stays up for weeks, so the birth marker is read
// too where that is cheap (Windows spends a PowerShell call on it).
function ownerAlive(rec) {
  if (!Number.isInteger(rec?.pid) || rec.pid <= 0) return false;
  if (rec.pid === process.pid) return true;
  try { process.kill(rec.pid, 0); } catch (e) { if (e.code === 'ESRCH') return false; }
  if (rec.birth && process.platform !== 'win32') {
    const now = processStartedAt(rec.pid);
    if (now && now !== rec.birth) return false;
  }
  return true;
}

// Line order is the sequence number the ledger gave a run when it asked (assigned under the lock, so two
// runs in the same millisecond, or from two servers, still queue in the order they asked). Records
// without one (written by an older Magi) fall back to the clock, then to the key.
const order = (a, b) => (a.seq != null && b.seq != null ? a.seq - b.seq : 0) || a.queuedAt - b.queuedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const shares = (a, b) => a.pools.some((p) => b.pools.includes(p));

function readAll() { return listRecords(magiHome(), NS).filter((r) => r && Array.isArray(r.pools)); }

// Whether `me` may start now: room in every pool, and no run queued ahead of it
// that wants one of the same pools (first come, first served per pool).
function mayStart(me, entries, caps) {
  for (const pool of me.pools) {
    const cap = caps[pool];
    if (cap == null) continue;
    if (entries.filter((e) => e.state === 'running' && e.key !== me.key && e.pools.includes(pool)).length >= cap) return false;
  }
  return !entries.some((e) => e.state === 'queued' && e.key !== me.key && order(e, me) < 0 && shares(e, me));
}

function blocker(me, entries, caps) {
  for (const pool of me.pools) {
    const cap = caps[pool];
    if (cap != null && entries.filter((e) => e.state === 'running' && e.key !== me.key && e.pools.includes(pool)).length >= cap) return { pool, cap };
  }
  return null;
}

const poolName = (pool) => (pool === 'background' ? 'background headless' : pool === 'worker' ? 'writing worker' : pool.startsWith('host:') ? `${pool.slice(5)}-hosted` : `${pool.slice(5)} lane`);

// Releases that met a busy ledger. The record's owner is this live process, so the
// dead-owner sweep would never free it and the slot would be held until this server
// exits; the next reap or queue poll retries it instead.
const pendingReleases = new Set();
function retryReleases() {
  for (const key of [...pendingReleases]) release(key);
}

/**
 * Drop the slots of processes that are gone and close the rounds they owned:
 * a server that died (SIGKILL, power) never ran its exit hook, and its rounds
 * would otherwise sit open for eight hours. Returns what was closed.
 */
export function reapOrphans() {
  retryReleases();
  const gone = withStateLock('slots', () => {
    const out = [];
    for (const rec of readAll()) if (!ownerAlive(rec)) { removeRecord(magiHome(), NS, rec.key); out.push(rec); }
    return out;
  });
  const closed = [];
  for (const rec of gone) {
    if (!rec.taskId) continue;
    try {
      const card = readTask(rec.taskId);
      const round = card?.rounds.find((r) => r.round === rec.round);
      if (!round || round.replied || round.closedAt) continue;
      closeRound({ taskId: rec.taskId, round: rec.round, reason: 'interrupted', code: 'INTERRUPTED', detail: `its Magi server (pid ${rec.pid}) is gone, so the run was cut off. Partial work may be in ${card.cwd ?? 'its working directory'}; look there before sending it again.` });
      closed.push(rec);
    } catch { /* busy ledger: the next reap closes it */ }
  }
  return closed;
}

/**
 * Take a slot for a run, or queue it. Returns {key, state:'running'|'queued',
 * ahead}. A full host with a full queue refuses with BACKGROUND_LIMIT. `meta`
 * is kept on the record for status (lane, model, ref).
 */
export function admit({ taskId, round = 1, pools, queueDepth, meta = {} }) {
  const caps = pools;
  const key = `${taskId}:${round}`;
  pendingReleases.delete(key);   // a new run on this key (a failover on the same round) must not be undone by a late retry
  try { reapOrphans(); } catch (e) { if (e.code !== 'LEDGER_BUSY') throw e; }   // the transaction below says so if the ledger stays busy
  return withStateLock('slots', () => {
    const entries = readAll();
    const me = { key, taskId, round, pools: Object.keys(caps), pid: process.pid, birth: ownProcessStartedAt(), queuedAt: Date.now(), seq: entries.reduce((m, e) => Math.max(m, e.seq ?? 0), 0) + 1, ...meta };
    if (mayStart(me, entries, caps)) {
      setRecord(magiHome(), NS, key, { ...me, state: 'running', startedAt: Date.now() });
      return { key, state: 'running', ahead: 0 };
    }
    const queued = entries.filter((e) => e.state === 'queued');
    if (queued.length >= queueDepth) {
      const b = blocker(me, entries, caps) ?? { pool: me.pools[0], cap: caps[me.pools[0]] };
      throw new BridgeError('BACKGROUND_LIMIT', `This host already has ${b.cap} ${poolName(b.pool)} run(s) and ${queueDepth ? `its queue of ${queueDepth} is full` : 'queueing is off (MAGI_QUEUE_DEPTH=0)'}. Wait for one to finish, use wait:true, or raise MAGI_QUEUE_DEPTH / ${b.pool === 'worker' ? 'MAGI_MAX_WORKERS' : b.pool === 'background' ? 'MAGI_MAX_BACKGROUND' : b.pool.startsWith('host:') ? 'MAGI_MAX_REMOTE' : 'the lane concurrency'} and restart the harness.`);
    }
    setRecord(magiHome(), NS, key, { ...me, state: 'queued' });
    return { key, state: 'queued', ahead: entries.filter((e) => e.state === 'queued' && order(e, me) < 0 && shares(e, me)).length + entries.filter((e) => e.state === 'running' && shares(e, me)).length };
  });
}

/**
 * Put a card's queued run ahead of every other one on this host. It still waits
 * for a slot to free. Returns the record, or null when no run of it is queued.
 */
export function moveToFront(taskId) {
  return withStateLock('slots', () => {
    const queued = readAll().filter((e) => e.state === 'queued');
    const me = queued.find((e) => e.taskId === taskId);
    if (!me) return null;
    const rec = { ...me, seq: Math.min(...queued.map((e) => e.seq ?? 0)) - 1 };
    setRecord(magiHome(), NS, me.key, rec);
    return rec;
  });
}

/**
 * Ask the server that holds a card's queued run to run it on `host` instead.
 * Only that server can: it has the request, and changing the record's pools from
 * here would start the run at once on this machine, over its caps (mayStart
 * skips a pool the waiter knows no cap for). Returns {ok, reason?, record}.
 */
export function requestMove(taskId, host) {
  return withStateLock('slots', () => {
    const me = readAll().find((e) => e.state === 'queued' && e.taskId === taskId);
    if (!me) return { ok: false, record: null };
    if (me.fixed === undefined) return { ok: false, record: me, reason: `the server that holds it (pid ${me.pid}) runs an older Magi; close the card and send the request again with host "${host}"` };
    if (me.fixed) return { ok: false, record: me, reason: me.fixed };
    const record = { ...me, moveTo: host };
    setRecord(magiHome(), NS, me.key, record);
    return { ok: true, record };
  });
}

/** This host's runs: the ones that hold a slot, then the queue in the order it starts. */
export function queueRows() {
  const all = readAll().filter(ownerAlive);
  return [...all.filter((e) => e.state === 'running').sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)), ...all.filter((e) => e.state === 'queued').sort(order)];
}

/**
 * Wait until a queued run may start; takes its slot. QUEUE_TIMEOUT or CANCELLED
 * remove it, as does `check` throwing: the caller's reason not to run at all.
 * A move asked for with requestMove swaps the pools it waits on for
 * `poolsOn(host)`, keeps its place in line, and tells `onMove(host)`.
 */
export async function waitForSlot({ key, pools, waitMs, pollMs, signal, onTick, check, poolsOn, onMove }) {
  let caps = pools;
  const deadline = Date.now() + waitMs;
  let lastAhead = -1;
  for (;;) {
    if (signal?.aborted) { release(key); throw new BridgeError('CANCELLED', 'The request was cancelled while queued for a worker slot; nothing ran.'); }
    retryReleases();
    try { check?.(); } catch (e) { release(key); throw e; }
    let started = false;
    let moved = null;
    try {
      started = withStateLock('slots', () => {
        const entries = readAll();
        let me = entries.find((e) => e.key === key);
        if (me?.moveTo && poolsOn) {
          const { moveTo, ...rest } = me;
          const there = poolsOn(moveTo);
          me = { ...rest, pools: Object.keys(there), host: moveTo, fixed: `it was already moved to ${moveTo}` };
          setRecord(magiHome(), NS, key, me);
          moved = { host: moveTo, caps: there };
          entries.splice(entries.findIndex((e) => e.key === key), 1, me);
        }
        if (!me) throw new BridgeError('INTERRUPTED', `The queued run ${key} lost its slot record (the host's ledger was cleaned); nothing ran. Send the request again.`);
        if (mayStart(me, entries, moved?.caps ?? caps)) { setRecord(magiHome(), NS, key, { ...me, state: 'running', startedAt: Date.now() }); return true; }
        const ahead = entries.filter((e) => e.key !== key && (e.state === 'running' || order(e, me) < 0) && shares(e, me)).length;
        if (ahead !== lastAhead) { lastAhead = ahead; onTick?.(ahead); }
        return false;
      });
    } catch (e) {
      if (e.code !== 'LEDGER_BUSY') throw e;   // a busy ledger is a poll that did not run: the deadline below still applies
      moved = null;   // rolled back with it
    }
    if (moved) { caps = moved.caps; onMove?.(moved.host); }
    if (started) return;
    if (Date.now() >= deadline) {
      release(key);
      throw new BridgeError('QUEUE_TIMEOUT', `Waited ${Math.round(waitMs / 60000)} min for a free worker slot on this host and none opened; nothing ran. Send the request again later, raise MAGI_QUEUE_WAIT_MS, or use a different lane.`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export function release(key) {
  try {
    withStateLock('slots', () => removeRecord(magiHome(), NS, key));
    pendingReleases.delete(key);
  } catch (e) {
    // A busy ledger must not strand the slot (see pendingReleases). Any other failure is the owner dying, which frees it.
    if (e?.code === 'LEDGER_BUSY') pendingReleases.add(key);
  }
}

/** The live slots on this host, read only: running first, queued in line order. */
export function listSlots() {
  const live = readAll().filter(ownerAlive);
  return {
    running: live.filter((e) => e.state === 'running').sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)),
    queued: live.filter((e) => e.state === 'queued').sort(order),
  };
}

// One folder under any spelling: links resolved, case ignored on Windows.
function canonical(path) {
  let p = resolve(path);
  try { p = realpathSync.native(p); } catch { /* a folder not there yet: compare the spelling */ }
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * The other writing runs on this host, running or queued, that work in `cwd`.
 * Their edits mix, so one's tests can fail on another's changes.
 * ponytail: the same folder only, and only headless runs; comparing git work
 * tree roots and live sessions' cards would catch the rest.
 */
export function writersIn(cwd, { except } = {}) {
  const here = canonical(cwd);
  const { running, queued } = listSlots();
  return [...running, ...queued].filter((e) => {
    if (e.taskId === except || !e.pools.includes('worker')) return false;
    const card = readTask(e.taskId);
    // A run on another machine works in a copy of the tree there.
    if (!card?.cwd || card.rounds.find((r) => r.round === e.round)?.peerTarget?.host) return false;
    return canonical(card.cwd) === here;
  });
}

/** How many live runs hold a pool right now. */
export function poolCount(pool) {
  return listSlots().running.filter((e) => e.pools.includes(pool)).length;
}
