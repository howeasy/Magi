// `magi fleet status` and `magi deploy-check`: read-only reports over the same
// ssh the relay uses. The per-host report is run for real through a fake ssh;
// the fan-out's handling of a host that is slow, down or old is pinned with an
// injected runner.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { makeWorkspace, ROOT } from './helpers/harness.mjs';
import * as state from '../src/state.mjs';
import { setRecord, statement } from '../src/store.mjs';
import { admit, release } from '../src/slots.mjs';
import { coolProvider, clearCooldowns } from '../src/lanes.mjs';
import { hostReport, fleetStatus, renderFleet, FLEET_SCHEMA } from '../src/fleet-status.mjs';
import { deployCheck, compareManifests, localManifest, renderDeployCheck, remoteRoot } from '../src/deploy-check.mjs';

const FAKE_SSH = join(ROOT, 'test', 'helpers', 'fake-ssh.mjs');
const MAGI = join(ROOT, 'bin', 'magi.mjs');
const HOUR = 3600_000;

function withEnv(env, fn) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  return Promise.resolve(fn()).finally(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });
}
const writeRemotes = (hosts) => writeFileSync(join(process.env.MAGI_HOME, 'remotes.json'), JSON.stringify(Object.fromEntries(hosts.map((h) => [h, { ssh: [h], node: process.execPath, magi: MAGI, path: [] }]))));
const dump = () => ['records', 'exchanges', 'mail', 'questions', 'waiters'].map((t) => [t, JSON.stringify(statement(process.env.MAGI_HOME, `SELECT * FROM ${t} ORDER BY 1,2`).all())]);

test('hostReport: workers with lane/model/ref/age, the queue in order, cooldowns, failures by reason, usage; and it writes nothing', () => {
  mkdirSync(process.env.MAGI_HOME, { recursive: true });
  clearCooldowns();
  const now = Date.now();
  const open = (taskId, extra = {}) => state.openRound({ taskId, orchestrator: 'claude', peer: 'omp', mode: 'DELEGATE', round: 1, maxRounds: 2, cwd: '/w/' + taskId, task: 'x', snapshot: null, allowWrites: true, ...extra });
  open('fs-run', { lane: { name: 'deepseek', model: 'm/ds' }, ref: 'PR#11285' });
  open('fs-q1', { lane: { name: 'deepseek', model: 'm/ds' }, ref: 'PR#11280' });
  open('fs-q2', { ref: 'PR#11273' });
  state.markRoundQueued('fs-q1', 1, { ahead: 1 });
  const a = admit({ taskId: 'fs-run', pools: { worker: 1, 'lane:deepseek': 2 }, queueDepth: 4, meta: { harness: 'omp', lane: 'deepseek', model: 'm/ds', ref: 'PR#11285' } });
  const b = admit({ taskId: 'fs-q1', pools: { worker: 1 }, queueDepth: 4, meta: { harness: 'omp', lane: 'deepseek', model: 'm/ds' } });
  const c = admit({ taskId: 'fs-q2', pools: { worker: 1 }, queueDepth: 4, meta: { harness: 'omp' } });
  // Failures: two inside the window, one outside; a manual close is not one.
  for (const [id, reason, code, ago] of [['fs-f1', 'delivery_failed', 'QUOTA_SPENT', 1], ['fs-f2', 'interrupted', 'INTERRUPTED', 2], ['fs-old', 'timed_out', 'TIMEOUT', 30], ['fs-man', 'abandoned', undefined, 1]]) {
    open(id, { ref: 'PR#' + id });
    state.closeRound({ taskId: id, round: 1, reason, code, detail: 'because' });
    // age it by rewriting the close time
    const rec = state.readTask(id); rec.rounds[0].closedAt = now - ago * HOUR; setRecord(process.env.MAGI_HOME, 'tasks', id, rec);
  }
  coolProvider({ harness: 'omp', model: 'm/ds', resetsAt: now + 5 * HOUR, text: 'usage limit', now });
  setRecord(process.env.MAGI_HOME, 'usage-claude', 'cafe0000-1111', { sessionId: 'cafe0000-1111', at: Date.now(), rateLimits: { five_hour: { used_percentage: 41, resets_at: Math.floor(now / 1000) + 3600 }, seven_day: { used_percentage: 77, resets_at: Math.floor(now / 1000) + 86400 } } });
  // A dead worker's row stays: a report must not prune.
  setRecord(process.env.MAGI_HOME, 'workers', 'ghost', { taskId: 'ghost', pid: 2 ** 22 - 3, startedAt: now });

  const before = dump();
  const r = hostReport({ now });
  assert.deepEqual(dump(), before, 'a report changes no ledger row');

  assert.equal(r.schema, FLEET_SCHEMA);
  assert.deepEqual([r.inFlight.worker, r.inFlight.total, r.limits.worker], [1, 1, 2]);
  assert.deepEqual(r.workers.map((w) => [w.taskId, w.lane, w.model, w.ref, w.state, w.mode, w.cwd]), [['fs-run', 'deepseek', 'm/ds', 'PR#11285', 'running', 'DELEGATE', '/w/fs-run']]);
  assert.ok(Number.isInteger(r.workers[0].ageSec) && r.workers[0].ageSec >= 0);
  assert.deepEqual(r.queued.map((q) => [q.taskId, q.position, q.lane, q.ref, q.state]), [['fs-q1', 1, 'deepseek', 'PR#11280', 'queued'], ['fs-q2', 2, null, 'PR#11273', 'queued']]);
  assert.deepEqual(r.cooldowns.map((x) => [x.key, x.until]), [['omp|m/ds', now + 5 * HOUR]]);
  assert.deepEqual(r.failures.byReason, { QUOTA_SPENT: 1, INTERRUPTED: 1 });
  assert.deepEqual(r.failures.recent.map((f) => [f.taskId, f.code, f.ref]), [['fs-f1', 'QUOTA_SPENT', 'PR#fs-f1'], ['fs-f2', 'INTERRUPTED', 'PR#fs-f2']]);
  assert.deepEqual(r.usage.claude.windows.map((w) => [w.label, w.usedPercent]), [['7d', 77]]);
  assert.equal(r.lanes.length, 0, 'no lanes file here');
  for (const x of [a, b, c]) release(x.key);
  clearCooldowns();
});

test('the fleet document: ok hosts, a timeout, ssh failure, an old Magi and garbage are each marked, in parallel, and nothing throws', async () => {
  await withEnv({}, async () => {
    writeRemotes(['up', 'slow', 'down', 'old', 'junk']);
    const good = { schema: 1, host: 'devbox-up', observedAt: 1, limits: { worker: 2 }, inFlight: { worker: 1, background: 0, total: 1 }, workers: [{ taskId: 't1', round: 1, state: 'running', ageSec: 5, lane: 'deepseek', model: 'm', ref: 'PR#1' }], queued: [{ taskId: 't2', round: 1, state: 'queued', ageSec: 2, position: 1 }], lanes: [], cooldowns: [{ key: 'omp|m', until: 5 }], failures: { windowHours: 24, total: 1, byReason: { QUOTA_SPENT: 1 }, recent: [] }, usage: { claude: { windows: [{ label: '5h', usedPercent: 10 }], at: 1 } } };
    const starts = [];
    const run = async (bin, args, { timeoutMs }) => {
      const dest = args.at(-2); // ... <ssh dest> <command>
      starts.push([dest, Date.now()]);
      await new Promise((r) => setTimeout(r, 150));
      const host = args.find((a) => ['up', 'slow', 'down', 'old', 'junk'].includes(a));
      assert.equal(timeoutMs, 15000, 'fifteen seconds per host');
      if (host === 'up') return { exitCode: 0, stdout: JSON.stringify(good) + '\n', stderr: '' };
      if (host === 'slow') throw Object.assign(new Error('timed out'), { code: 'TIMEOUT' });
      if (host === 'down') return { exitCode: 255, stdout: '', stderr: 'ssh: connect to host down port 22: Connection refused\n' };
      if (host === 'old') return { exitCode: 2, stdout: 'magi - peer collaboration between Claude Code and Codex CLI\n', stderr: '' };
      return { exitCode: 0, stdout: 'not json\n', stderr: '' };
    };
    const t0 = Date.now();
    const doc = await fleetStatus({ run });
    assert.ok(Date.now() - t0 < 600, 'hosts are asked at once, not one after another');
    const by = Object.fromEntries(doc.hosts.map((h) => [h.host, h]));
    assert.deepEqual([by.up.reachable, by.up.error, by.up.hostname, by.up.workers.length, by.up.queued.length], [true, null, 'devbox-up', 1, 1]);
    assert.deepEqual([by.slow.reachable, by.slow.error], [false, 'TIMEOUT']);
    assert.deepEqual([by.down.reachable, by.down.error], [false, 'REMOTE_UNREACHABLE']);
    assert.match(by.down.message, /Connection refused/);
    assert.deepEqual([by.old.reachable, by.old.error], [true, 'REMOTE_UNSUPPORTED']);
    assert.deepEqual([by.junk.reachable, by.junk.error], [true, 'REPORT_FAILED']);
    assert.deepEqual(doc.summary, { hosts: 5, reachable: 3, unreachable: 2, workers: 1, queued: 1, cooling: 1 });
    assert.equal(doc.schema, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(doc)), doc, 'plain JSON');
    const text = renderFleet(doc);
    assert.match(text, /slow +UNREACHABLE/);
    assert.match(text, /old +REMOTE_UNSUPPORTED/);
    assert.match(text, /1 running, 1 queued/);
    await assert.rejects(fleetStatus({ hosts: ['nobody'], run }), (e) => e.code === 'UNKNOWN_HOST');
  });
});

test('through a fake ssh, the real `fleet report` answers for the remote ledger and the command is quoted for its shell', async () => {
  const ws = makeWorkspace('fleet e2e');
  const remoteHome = join(ws, 'remote-home');
  mkdirSync(remoteHome, { recursive: true });
  // The remote's ledger, written as that machine's Magi would.
  const saved = process.env.MAGI_HOME;
  process.env.MAGI_HOME = remoteHome;
  state.openRound({ taskId: 'e2e-1', orchestrator: 'claude', peer: 'omp', mode: 'DELEGATE', round: 1, maxRounds: 2, cwd: '/w', task: 'x', snapshot: null, ref: 'PR#7', lane: { name: 'sol', model: 'm/sol' } });
  const slot = admit({ taskId: 'e2e-1', pools: { worker: 1 }, queueDepth: 2, meta: { harness: 'omp', lane: 'sol', model: 'm/sol' } });
  process.env.MAGI_HOME = saved;
  try {
    await withEnv({ SSH_BIN: FAKE_SSH, FAKE_SSH_MAGI_HOME: remoteHome }, async () => {
      writeRemotes(['testhost']);
      const doc = await fleetStatus({ hosts: ['testhost'], timeoutMs: 20000 });
      const h = doc.hosts[0];
      assert.deepEqual([h.reachable, h.error], [true, null], JSON.stringify(h));
      assert.deepEqual(h.workers.map((w) => [w.taskId, w.lane, w.ref]), [['e2e-1', 'sol', 'PR#7']]);
      assert.equal(h.limits.worker, 2);
    });
  } finally { release(slot.key); }
});

test('a host that never answers costs its timeout, not the run: the document still comes back, the host marked unreachable', async () => {
  await withEnv({ SSH_BIN: FAKE_SSH, FAKE_SSH_HANG: '1' }, async () => {
    writeRemotes(['hung']);
    const t0 = Date.now();
    const doc = await fleetStatus({ timeoutMs: 800 });
    assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
    assert.deepEqual([doc.hosts[0].reachable, doc.hosts[0].error], [false, 'TIMEOUT']);
    assert.equal(doc.summary.unreachable, 1);
  });
});

test('the command line: `magi fleet status --json` is valid JSON and exits 0 with a host down', () => {
  const ws = makeWorkspace('fleet cli');
  const home = join(ws, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'remotes.json'), JSON.stringify({ gone: { ssh: ['gone'], node: process.execPath, magi: MAGI, path: [] } }));
  const r = spawnSync(process.execPath, [MAGI, 'fleet', 'status', '--json', '--timeout-ms', '5000'], { env: { ...process.env, MAGI_HOME: home, MAGI_TEST_HOME: home, SSH_BIN: FAKE_SSH, FAKE_SSH_DOWN: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.deepEqual([doc.hosts[0].host, doc.hosts[0].reachable, doc.summary.unreachable], ['gone', false, 1]);
  const bad = spawnSync(process.execPath, [MAGI, 'fleet', 'nonsense'], { env: { ...process.env, MAGI_HOME: home, MAGI_TEST_HOME: home }, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /usage: magi fleet status/);
});

// --- deploy-check -----------------------------------------------------------------

function tree(root, files) {
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); }
}

test('compareManifests lists exactly what differs, is missing, or is extra', () => {
  const c = compareManifests({ files: { a: '1', b: '2', c: '3', d: '4' } }, { files: { a: '1', b: 'X', c: '3', e: '5' } });
  assert.deepEqual([c.changed, c.missingOnHost, c.extraOnHost, c.same, c.files, c.drift], [['b'], ['d'], ['e'], 2, 4, true]);
  assert.equal(compareManifests({ files: { a: '1' } }, { files: { a: '1' } }).drift, false);
});

test('remoteRoot derives the host checkout from the path to bin/magi.mjs, and refuses what it cannot', () => {
  assert.equal(remoteRoot({ name: 'h', magi: '/srv/magi/bin/magi.mjs' }), '/srv/magi');
  assert.equal(remoteRoot({ name: 'h', magi: 'C:\\Magi\\bin\\magi.mjs' }), 'C:\\Magi');
  assert.throws(() => remoteRoot({ name: 'h', magi: '/opt/magi' }), (e) => e.code === 'BAD_CONFIG' && /--root-on h=/.test(e.message));
});

test('deploy-check through a fake ssh: drift is listed per host, line endings do not count, nothing is copied', async () => {
  const ws = makeWorkspace('deploy check');
  const local = join(ws, 'local');
  const host = join(ws, 'host');
  const files = { 'bin/magi.mjs': '#!/usr/bin/env node\nmain();\n', 'src/a.mjs': 'export const a = 1;\n', 'src/b.mjs': 'export const b = 2;\n', 'src/new.mjs': 'export const n = 1;\n', 'skills/PROTOCOL.md': '# p\n\ntext\n', 'package.json': '{"name":"magi"}\n' };
  tree(local, files);
  tree(host, { ...files, 'src/a.mjs': 'export const a = 999;\n', 'src/stale.mjs': 'old\n', 'skills/PROTOCOL.md': '# p\r\n\r\ntext\r\n' });
  unlinkSync(join(host, 'src/new.mjs'));
  mkdirSync(join(host, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(host, 'node_modules', 'x', 'i.js'), 'ignored');
  const before = JSON.stringify(localManifest(host));
  await withEnv({ SSH_BIN: FAKE_SSH, FAKE_SSH_MAGI_HOME: process.env.MAGI_HOME }, async () => {
    writeFileSync(join(process.env.MAGI_HOME, 'remotes.json'), JSON.stringify({ devbox: { ssh: ['devbox'], node: process.execPath, magi: join(host, 'bin', 'magi.mjs'), path: [] } }));
    const r = await deployCheck({ root: local, timeoutMs: 20000 });
    const h = r.hosts[0];
    assert.equal(h.drift, true, JSON.stringify(h));
    assert.deepEqual(h.changed, ['src/a.mjs']);
    assert.deepEqual(h.missingOnHost, ['src/new.mjs']);
    assert.deepEqual(h.extraOnHost, ['src/stale.mjs']);
    assert.equal(h.files - h.same, 2, 'the CRLF copy of PROTOCOL.md counts as the same file');
    assert.equal(r.drift, true);
    const text = renderDeployCheck(r);
    assert.match(text, /devbox +DRIFT/);
    assert.match(text, /to bring it level \(not run\)/);
    // And an unreachable host is unchecked, not drift.
    process.env.FAKE_SSH_DOWN = '1';
    const down = await deployCheck({ root: local, timeoutMs: 20000 });
    delete process.env.FAKE_SSH_DOWN;
    assert.deepEqual([down.hosts[0].reachable, down.hosts[0].drift, down.drift, down.unchecked], [false, null, false, true]);
  });
  assert.equal(JSON.stringify(localManifest(host)), before, 'the host copy was not touched');
});
