import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeWorkspace, makeFakeBins, fakeEnv, readCalls, startServer, textOf, initGitRepo } from './helpers/harness.mjs';
import { setRecord } from '../src/store.mjs';
import { setEmbedder } from '../src/embeddings.mjs';
import * as state from '../src/state.mjs';
import { listSlots } from '../src/slots.mjs';
import { outputSections } from '../src/protocol.mjs';

// Two Magi servers on one host (two harness sessions) share one set of worker
// slots; a third request queues, and starts when a slot frees.
async function isolated(fn) {
  const ws = makeWorkspace('host slots');
  const saved = { ...process.env };
  const { paths } = makeFakeBins(ws, ['omp']);
  const { env, logFile } = fakeEnv(ws, { scenario: 'hang' });
  Object.assign(env, { MAGI_TEST_HOME: env.MAGI_HOME, HOME: ws, USERPROFILE: ws, OMP_AGENT_DIR: join(ws, 'omp-agent'), OMP_BIN: paths.omp, MAGI_AS: 'claude', MAGI_MAX_WORKERS: '2', MAGI_QUEUE_DEPTH: '1', MAGI_QUEUE_POLL_MS: '40' });
  Object.assign(process.env, env);
  setEmbedder(null);
  try { return await fn({ ws, env, logFile }); }
  finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}
async function eventually(check, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail('condition did not become true before deadline');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const stop = (pid) => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } };
const delegate = (server, ws, n) => server.call('omp_peer', { task: `job ${n}`, mode: 'DELEGATE', allowWrites: true, delivery: 'headless', workingDirectory: ws, wait: false, timeoutMs: 120000 });

test('two servers share the host cap; a third DELEGATE queues, a fourth is refused, and the queued one starts when a slot frees', () => isolated(async ({ ws, env, logFile }) => {
  const a = await startServer('omp', { cwd: ws, as: 'claude', env });
  const b = await startServer('omp', { cwd: ws, as: 'claude', env });
  try {
    const first = await delegate(a, ws, 1);
    const second = await delegate(b, ws, 2);
    assert.equal(first.isError, undefined, textOf(first));
    assert.equal(second.isError, undefined, textOf(second));
    assert.equal(first.structuredContent.deliveryStatus, 'running');
    assert.equal(second.structuredContent.deliveryStatus, 'running');
    await eventually(() => readCalls(logFile).length === 2);

    const third = await delegate(a, ws, 3);
    assert.equal(third.isError, undefined, textOf(third));
    assert.equal(third.structuredContent.deliveryStatus, 'queued');
    assert.equal(third.structuredContent.queued, true);
    assert.equal(third.structuredContent.queueAhead, 2);
    assert.match(textOf(third), /QUEUED: this host's worker slots are full/);
    assert.equal(state.taskSummary(state.readTask(third.structuredContent.taskId)).status, 'queued');

    const fourth = await delegate(b, ws, 4);
    assert.equal(fourth.isError, true);
    assert.match(textOf(fourth), /BACKGROUND_LIMIT.*queue of 1 is full/s);
    assert.equal(readCalls(logFile).length, 2, 'neither the queued nor the refused run started a worker');

    stop(readCalls(logFile)[0].pid);
    await eventually(() => readCalls(logFile).length === 3);
    assert.equal(state.readTask(third.structuredContent.taskId).rounds[0].queued, undefined, 'a started round is no longer queued');
  } finally {
    await a.close();
    await b.close();
    for (const call of readCalls(logFile)) stop(call.pid);
  }
}));

const MAGI = fileURLToPath(new URL('../bin/magi.mjs', import.meta.url));
const magi = (...args) => { const r = spawnSync(process.execPath, ['--no-warnings', MAGI, ...args], { encoding: 'utf8', env: process.env }); return { code: r.status, text: r.stdout + r.stderr }; };

test('queue move sends a waiting run to another machine: it finishes there while the run ahead of it still holds the slot here', { timeout: 90000 }, () => isolated(async ({ ws, env, logFile }) => {
  const repo = join(ws, 'repo');
  mkdirSync(repo);
  initGitRepo(repo);
  mkdirSync(env.MAGI_HOME, { recursive: true });
  writeFileSync(join(env.MAGI_HOME, 'remotes.json'), JSON.stringify({ testhost: { ssh: ['testhost'], node: process.execPath, magi: MAGI, path: [] } }));
  Object.assign(env, { MAGI_MAX_WORKERS: '1', MAGI_QUEUE_DEPTH: '4', SSH_BIN: fileURLToPath(new URL('./helpers/fake-ssh.mjs', import.meta.url)), FAKE_SSH_MAGI_HOME: join(ws, 'remote-home'), FAKE_SSH_ENV: JSON.stringify({ FAKE_CLI_SCENARIO: 'ok', FAKE_CLI_WRITE_FILE: 'worker.txt' }) });
  Object.assign(process.env, env);
  const a = await startServer('omp', { cwd: repo, as: 'claude', env });
  try {
    const first = (await delegate(a, repo, 1)).structuredContent.taskId;
    await eventually(() => readCalls(logFile).length === 1);
    const queued = await delegate(a, repo, 2);
    const second = queued.structuredContent.taskId;
    const third = (await delegate(a, repo, 3)).structuredContent.taskId;
    assert.match(textOf(queued), new RegExp(`magi queue move ${second} <host>`));

    assert.match(magi('queue', 'move', first, 'testhost').text, /has no queued run: it is already running/);
    assert.match(magi('queue', 'move', second, 'nowhere').text, /configured: testhost/);
    const asked = magi('queue', 'move', second, 'testhost');
    assert.equal(asked.code, 0, asked.text);
    assert.match(asked.text, new RegExp(`come back as branch magi/${second}`));

    await eventually(() => state.readTask(second).rounds[0].replied, 60000);
    assert.equal(state.readTask(second).peerTarget.host, 'testhost', 'a continuation follows it there');
    assert.equal(execFileSync('git', ['-C', repo, 'show', `magi/${second}:worker.txt`], { encoding: 'utf8' }).length > 0, true);
    const { running, queued: waiting } = listSlots();
    assert.deepEqual(running.map((r) => r.taskId), [first], 'the run here still holds its slot');
    assert.deepEqual(waiting.map((r) => r.taskId), [third], 'and the one behind still waits for it');

    // A record from a server that knows nothing of moves.
    const { fixed, ...old } = waiting[0];
    setRecord(env.MAGI_HOME, 'slots', old.key, old);
    assert.match(magi('queue', 'move', third, 'testhost').text, /older Magi; close the card and send the request again with host "testhost"/);
    const closed = await a.call('omp_peer', { kind: 'close', taskId: third });
    assert.equal(closed.isError, undefined, textOf(closed));
    await eventually(() => listSlots().queued.length === 0);
    assert.equal(state.readTask(third).rounds[0].closeReason, 'abandoned');
    assert.equal(state.readTask(third).peerTarget.host, undefined, 'a refused move moved nothing');
  } finally {
    await a.close();
    for (const call of readCalls(logFile)) stop(call.pid);
  }
}));

test('closing a queued card takes it out of the queue: it never starts when a slot frees', () => isolated(async ({ ws, env, logFile }) => {
  const a = await startServer('omp', { cwd: ws, as: 'claude', env });
  const b = await startServer('omp', { cwd: ws, as: 'claude', env });
  try {
    await delegate(a, ws, 1);
    await delegate(a, ws, 2);
    await eventually(() => readCalls(logFile).length === 2);
    for (const [n, extra] of [[3, {}], [4, { stop: true }]]) {
      const queued = await delegate(a, ws, n);
      assert.equal(queued.structuredContent.deliveryStatus, 'queued');
      assert.match(textOf(queued), /Queued, not started yet/);
      assert.doesNotMatch(textOf(queued), /Running in the background/);
      const { taskId } = queued.structuredContent;
      // From the other server: the one holding the queued run only reads the ledger.
      const closed = await b.call('omp_peer', { kind: 'close', taskId, workingDirectory: ws, ...extra });
      assert.equal(closed.isError, undefined, textOf(closed));
      assert.match(textOf(closed), /queued for a worker slot and will not start/);
      await eventually(() => !listSlots().queued.some((e) => e.taskId === taskId));
    }
    for (const call of readCalls(logFile)) stop(call.pid);
    await eventually(() => listSlots().running.length === 0);
    assert.equal(readCalls(logFile).length, 2, 'neither closed card started a worker');
  } finally {
    await a.close();
    await b.close();
    for (const call of readCalls(logFile)) stop(call.pid);
  }
}));

test('a writing run is told of another writing run in the same folder, and the reply contract asks for commands and exit codes', () => isolated(async ({ ws, env, logFile }) => {
  const a = await startServer('omp', { cwd: ws, as: 'claude', env });
  try {
    const first = await delegate(a, ws, 1);
    assert.doesNotMatch(textOf(first), /another writing run/);
    const second = await delegate(a, ws, 2);
    assert.ok(textOf(second).includes(`another writing run is already in this folder (${first.structuredContent.taskId} running)`), textOf(second));
    assert.match(second.structuredContent.warning, /another writing run/);
    const readOnly = await a.call('omp_peer', { task: 'look', mode: 'REVIEW', delivery: 'headless', workingDirectory: ws, wait: false });
    assert.doesNotMatch(textOf(readOnly), /another writing run/);
    const elsewhere = await delegate(a, makeWorkspace('other folder'), 3);
    assert.doesNotMatch(textOf(elsewhere), /another writing run/);
    assert.match(outputSections('DELEGATE').join(' '), /exact command and its exit code/);
  } finally {
    await a.close();
    for (const call of readCalls(logFile)) stop(call.pid);
  }
}));
