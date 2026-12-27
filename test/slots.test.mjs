import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

import { admit, release, waitForSlot, reapOrphans, listSlots, poolsFor, slotConfig } from '../src/slots.mjs';
import { openRound, readTask, markRoundQueued, taskSummary } from '../src/state.mjs';
import { setRecord } from '../src/store.mjs';
import { magiHome } from '../src/state.mjs';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const id = () => `slot-${randomUUID().slice(0, 8)}`;
const worker = { worker: 2 };

test('a host admits up to its cap, queues the next, and refuses once the queue is full', () => {
  const a = id(), b = id(), c = id(), d = id();
  assert.equal(admit({ taskId: a, pools: worker, queueDepth: 1 }).state, 'running');
  assert.equal(admit({ taskId: b, pools: worker, queueDepth: 1 }).state, 'running');
  const queued = admit({ taskId: c, pools: worker, queueDepth: 1 });
  assert.equal(queued.state, 'queued');
  assert.equal(queued.ahead, 2);
  assert.throws(() => admit({ taskId: d, pools: worker, queueDepth: 1 }), (e) => e.code === 'BACKGROUND_LIMIT' && /queue of 1 is full/.test(e.message) && /MAGI_MAX_WORKERS/.test(e.message));
  for (const t of [a, b, c]) release(`${t}:1`);
  assert.deepEqual(listSlots(), { running: [], queued: [] });
});

test('queueDepth 0 is the old refusal: BACKGROUND_LIMIT as soon as the host is full', () => {
  const a = id(), b = id();
  assert.equal(admit({ taskId: a, pools: { background: 1 }, queueDepth: 0 }).state, 'running');
  assert.throws(() => admit({ taskId: b, pools: { background: 1 }, queueDepth: 0 }), (e) => e.code === 'BACKGROUND_LIMIT' && /queueing is off/.test(e.message));
  release(`${a}:1`);
});

test('a queued run starts when a slot frees, in the order it asked', async () => {
  const a = id(), b = id(), c = id();
  const pools = { worker: 1 };
  admit({ taskId: a, pools, queueDepth: 4 });
  const bq = admit({ taskId: b, pools, queueDepth: 4 });
  const cq = admit({ taskId: c, pools, queueDepth: 4 });
  assert.deepEqual([bq.state, cq.state], ['queued', 'queued']);
  const started = [];
  const ticks = [];
  const wait = (t, q) => waitForSlot({ key: q.key, pools, waitMs: 5000, pollMs: 10, onTick: (n) => ticks.push([t, n]) }).then(() => started.push(t));
  const wb = wait(b, bq), wc = wait(c, cq);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(started, [], 'nothing starts while the slot is held');
  release(`${a}:1`);
  await wb;
  assert.deepEqual(started, [b], 'the first in line starts first; the second still waits');
  assert.equal(listSlots().running.length, 1);
  release(`${b}:1`);
  await wc;
  assert.deepEqual(started, [b, c]);
  assert.ok(ticks.some(([t, n]) => t === c && n >= 1), 'the waiting run is told how many are ahead');
  release(`${c}:1`);
});

test('a wait that outlasts MAGI_QUEUE_WAIT_MS leaves the queue with QUEUE_TIMEOUT', async () => {
  const a = id(), b = id();
  admit({ taskId: a, pools: { worker: 1 }, queueDepth: 2 });
  const q = admit({ taskId: b, pools: { worker: 1 }, queueDepth: 2 });
  await assert.rejects(waitForSlot({ key: q.key, pools: { worker: 1 }, waitMs: 80, pollMs: 10 }), (e) => e.code === 'QUEUE_TIMEOUT' && /nothing ran/.test(e.message));
  assert.equal(listSlots().queued.length, 0);
  release(`${a}:1`);
});

test('pools are independent: a full lane does not block another lane or an unlaned run', () => {
  const a = id(), b = id(), c = id();
  assert.equal(admit({ taskId: a, pools: { 'lane:x': 1 }, queueDepth: 0 }).state, 'running');
  assert.equal(admit({ taskId: b, pools: { 'lane:y': 1 }, queueDepth: 0 }).state, 'running');
  assert.equal(admit({ taskId: c, pools: { worker: 2 }, queueDepth: 0 }).state, 'running');
  assert.throws(() => admit({ taskId: id(), pools: { 'lane:x': 1 }, queueDepth: 0 }), (e) => /x lane/.test(e.message));
  for (const t of [a, b, c]) release(`${t}:1`);
});

test('poolsFor: only what a run is takes a slot', () => {
  const config = { background: 4, worker: 2 };
  assert.deepEqual(poolsFor({}, config), {});
  assert.deepEqual(poolsFor({ background: true }, config), { background: 4 });
  assert.deepEqual(poolsFor({ background: true, allowWrites: true, lane: 'ds', laneConcurrency: 3 }, config), { background: 4, worker: 2, 'lane:ds': 3 });
});

test('slotConfig: defaults, overrides and a refused bad value naming the variable', () => {
  const saved = { ...process.env };
  try {
    for (const k of ['MAGI_MAX_BACKGROUND', 'MAGI_MAX_WORKERS', 'MAGI_QUEUE_DEPTH', 'MAGI_QUEUE_WAIT_MS']) delete process.env[k];
    const config = slotConfig();
    assert.equal(config.background, 4);
    assert.equal(config.worker, 2);
    assert.equal(config.queueDepth, 8);
    process.env.MAGI_QUEUE_DEPTH = '0';
    assert.equal(slotConfig().queueDepth, 0);
    process.env.MAGI_MAX_WORKERS = 'two';
    assert.throws(() => slotConfig(), (e) => e.code === 'BAD_CONFIG' && /MAGI_MAX_WORKERS/.test(e.message));
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

// The point of host-wide slots: two server processes share the cap.
test('two processes on one host cannot exceed the cap, and a killed one frees its slots', async () => {
  const script = `
    import { admit } from ${JSON.stringify(new URL('../src/slots.mjs', import.meta.url).href)};
    const tag = process.argv[1];
    const out = [];
    for (let i = 0; i < 2; i++) {
      try { out.push(admit({ taskId: tag + i, pools: { worker: 2 }, queueDepth: 0 }).state); }
      catch (e) { out.push(e.code); }
    }
    console.log(JSON.stringify(out));
    process.stdin.resume();
  `;
  const children = [];
  const run = (tag) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, tag], { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
    children.push(child);
    let buf = '';
    child.stdout.on('data', (d) => { buf += d; if (buf.includes('\n')) resolve(JSON.parse(buf)); });
    child.on('error', reject);
  });
  try {
    const first = await run('p1-' + id());
    const second = await run('p2-' + id());
    assert.deepEqual(first, ['running', 'running']);
    assert.deepEqual(second, ['BACKGROUND_LIMIT', 'BACKGROUND_LIMIT'], 'the second server sees the first server\'s slots');
    assert.equal(listSlots().running.length, 2);
    const killed = new Promise((r) => children[0].once('exit', r));
    children[0].kill('SIGKILL');
    await killed;
    // A dead owner holds nothing: the next admission reaps its slots.
    assert.equal(admit({ taskId: id(), pools: { worker: 2 }, queueDepth: 0 }).state, 'running');
  } finally {
    for (const c of children) try { c.kill('SIGKILL'); } catch { /* gone */ }
    await new Promise((r) => setTimeout(r, 100));
    reapOrphans();
  }
});

test('reapOrphans closes the open round a dead server left, as INTERRUPTED, and says where its work is', () => {
  const dead = spawnSync(process.execPath, ['-e', ''], {});
  assert.ok(dead.pid > 0);
  const taskId = id();
  openRound({ taskId, orchestrator: 'claude', peer: 'omp', mode: 'DELEGATE', round: 1, maxRounds: 2, cwd: '/work/tree', task: 'x', snapshot: null, allowWrites: true });
  setRecord(magiHome(), 'slots', `${taskId}:1`, { key: `${taskId}:1`, taskId, round: 1, pools: ['worker'], pid: dead.pid, queuedAt: Date.now(), state: 'running' });
  const closed = reapOrphans();
  assert.deepEqual(closed.map((r) => r.taskId), [taskId]);
  const round = readTask(taskId).rounds[0];
  assert.equal(round.closeReason, 'interrupted');
  assert.equal(round.closeCode, 'INTERRUPTED');
  assert.match(round.closeDetail, /\/work\/tree/);
  assert.equal(taskSummary(readTask(taskId)).status, 'interrupted (INTERRUPTED)');
});

test('a queued round shows as queued on its card and stops being queued when it starts', () => {
  const taskId = id();
  openRound({ taskId, orchestrator: 'claude', peer: 'omp', mode: 'DELEGATE', round: 1, maxRounds: 2, cwd: '/w', task: 'x', snapshot: null });
  markRoundQueued(taskId, 1, { ahead: 2 });
  assert.equal(taskSummary(readTask(taskId)).status, 'queued');
  assert.equal(readTask(taskId).rounds[0].queued.ahead, 2);
  markRoundQueued(taskId, 1, null);
  assert.equal(taskSummary(readTask(taskId)).status, 'open');
});

// A second process that holds the ledger's write lock for `ms`: the busy window a slot call can meet
// when other Magi servers on the host are writing (the transaction's own wait is 25 ms).
function holdLedger(ms) {
  const store = pathToFileURL(join(ROOT, 'src', 'store.mjs')).href;
  const script = `
    const { transaction } = await import(${JSON.stringify(store)});
    transaction(process.env.MAGI_HOME, () => { console.log('held'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms}); });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
  const held = new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
  const done = new Promise((resolve) => child.once('exit', resolve));
  return { held, done };
}

test('a release that meets a busy ledger is finished later, never lost to a live owner', async () => {
  const a = id();
  const key = `${a}:1`;
  admit({ taskId: a, pools: { 'lane:busy-release': 1 }, queueDepth: 2 });
  const lock = holdLedger(500);
  await lock.held;
  release(key);                            // the ledger is busy: this call cannot remove the record now
  await lock.done;
  assert.ok(listSlots().running.some((e) => e.key === key), 'precondition: the busy release removed nothing');
  reapOrphans();                           // the owner is this live process, so only a retried release can free it
  assert.ok(!listSlots().running.some((e) => e.key === key), 'the slot is freed, not held until this server exits');
});

test('a queued run keeps waiting through a busy ledger instead of failing and stranding its place', async () => {
  const a = id(), b = id();
  const pools = { 'lane:busy-poll': 1 };
  admit({ taskId: a, pools, queueDepth: 2 });
  const bq = admit({ taskId: b, pools, queueDepth: 2 });
  const lock = holdLedger(400);
  await lock.held;
  const started = waitForSlot({ key: bq.key, pools, waitMs: 5000, pollMs: 20 }).then(() => 'started');
  await lock.done;
  release(`${a}:1`);
  assert.equal(await started, 'started', 'a poll that finds the ledger busy tries again');
  assert.ok(listSlots().running.some((e) => e.key === `${b}:1`));
  release(`${b}:1`);
});

test('runs that ask in the same millisecond start in the order they asked, not in key order', async () => {
  const pools = { 'lane:fifo-tie': 1 };
  const first = `fifo-holder-${randomUUID().slice(0, 6)}`;
  const asked = ['fifo-c', 'fifo-b', 'fifo-a'].map((p) => `${p}-${randomUUID().slice(0, 6)}`);   // keys sort the opposite way to arrival
  const started = [];
  let queued;
  const clock = mock.method(Date, 'now', () => 1_800_000_000_000);                                // one frozen millisecond for every ask
  try {
    admit({ taskId: first, pools, queueDepth: 4 });
    queued = asked.map((t) => admit({ taskId: t, pools, queueDepth: 4 }));
  } finally {
    clock.mock.restore();                                                                          // the waits below use the real clock, so a regression fails instead of hanging
  }
  try {
    assert.deepEqual(queued.map((q) => q.state), ['queued', 'queued', 'queued']);
    const waits = asked.map((t, i) => waitForSlot({ key: queued[i].key, pools, waitMs: 1500, pollMs: 5 }).then(() => started.push(t)));
    release(`${first}:1`);
    for (let i = 0; i < asked.length; i++) {
      await waits[i];
      assert.deepEqual(started, asked.slice(0, i + 1), 'each starts only after the ones that asked before it');
      release(`${asked[i]}:1`);
    }
  } finally {
    for (const t of [first, ...asked]) release(`${t}:1`);
  }
});
