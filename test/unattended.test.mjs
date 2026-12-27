import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { makeWorkspace, makeFakeBins, fakeEnv, readCalls, startServer, textOf, initGitRepo, ROOT, isWin } from './helpers/harness.mjs';
import { setEmbedder } from '../src/embeddings.mjs';
import * as state from '../src/state.mjs';
import { fireHook, hookCommand } from '../src/hooks.mjs';
import { reapOrphans, listSlots } from '../src/slots.mjs';
import { interruptActiveRuns } from '../src/serve.mjs';
import { makeEngine } from '../src/peer.mjs';
import { encodePayload } from '../src/remote.mjs';
import { relayTo, closeRelays } from '../src/relay.mjs';

const HOOK = `import { appendFileSync } from 'node:fs'; let b = ''; process.stdin.on('data', (d) => { b += d; }); process.stdin.on('end', () => appendFileSync(process.argv[2], b.trim() + '\\n'));`;

async function isolated(fn, { scenario = 'hang', extraEnv = {} } = {}) {
  const ws = makeWorkspace('unattended');
  initGitRepo(ws);
  const base = dirname(ws);
  const saved = { ...process.env };
  const { paths } = makeFakeBins(base, ['omp']);
  const { env, logFile } = fakeEnv(base, { scenario });
  const hookFile = join(base, 'hook-events.jsonl');
  const hookScript = join(base, 'hook.mjs');
  writeFileSync(hookScript, HOOK);
  Object.assign(env, { MAGI_TEST_HOME: env.MAGI_HOME, HOME: base, USERPROFILE: base, OMP_AGENT_DIR: join(base, 'omp-agent'), OMP_BIN: paths.omp, MAGI_AS: 'claude', MAGI_NOTIFY_HOOK: JSON.stringify([process.execPath, hookScript, hookFile]), ...extraEnv });
  Object.assign(process.env, env);
  setEmbedder(null);
  const events = () => (existsSync(hookFile) ? readFileSync(hookFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  try { return await fn({ ws, base, env, logFile, events, hookFile }); }
  finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}
async function eventually(check, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let value;
  while (!(value = await check())) {
    if (Date.now() >= deadline) assert.fail('condition did not become true before deadline');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return value;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const stop = (pid) => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } };
const delegate = (s, ws, extra = {}) => s.call('omp_peer', { task: 'long job', mode: 'DELEGATE', allowWrites: true, delivery: 'headless', workingDirectory: ws, wait: false, timeoutMs: 120000, ref: 'PR#42', ...extra });

// --- the hook -----------------------------------------------------------------

test('the hook gets one JSON object on stdin per event, and a notice, a failed round, a stale round and a BLOCKED reply each fire it', () => isolated(async ({ ws, events }) => {
  // A notice.
  state.putNotice({ from: 'claude', cwd: ws, body: 'decide this: api_key=sk-secret-value and more' });
  // A failed round, a stale round, and a manually closed one (which must not fire).
  const open = (taskId) => state.openRound({ taskId, orchestrator: 'claude', peer: 'omp', mode: 'DELEGATE', round: 1, maxRounds: 2, cwd: ws, task: 'x', snapshot: null, ref: 'PR#9', lane: { name: 'deepseek', model: 'm/x' } });
  open('hk-failed'); open('hk-stale'); open('hk-manual'); open('hk-blocked');
  state.closeRound({ taskId: 'hk-failed', round: 1, reason: 'delivery_failed', code: 'PEER_FAILED', detail: 'boom' });
  state.closeRound({ taskId: 'hk-stale', round: 1, reason: 'abandoned', code: 'STALE', detail: 'no reply in 8h' });
  state.closeRound({ taskId: 'hk-manual', round: 1, reason: 'abandoned', detail: 'closed by the orchestrator' });
  state.recordReply({ taskId: 'hk-blocked', from: 'omp', round: 1, payload: { body: 'STATUS: BLOCKED needs a decision on the schema\nSUMMARY\nx', at: Date.now() }, statusFrom: 'STATUS: BLOCKED needs a decision on the schema' });
  const got = await eventually(() => { const e = events(); return e.length >= 4 ? e : null; });
  await new Promise((r) => setTimeout(r, 300));
  const all = events();
  assert.deepEqual(all.map((e) => e.event).sort(), ['notice', 'reply_blocked', 'round_delivery_failed', 'round_stale'], 'a manual close is not an event');
  const byEvent = Object.fromEntries(all.map((e) => [e.event, e]));
  assert.equal(byEvent.round_delivery_failed.taskId, 'hk-failed');
  assert.deepEqual([byEvent.round_delivery_failed.ref, byEvent.round_delivery_failed.lane, byEvent.round_delivery_failed.model, byEvent.round_delivery_failed.code], ['PR#9', 'deepseek', 'm/x', 'PEER_FAILED']);
  assert.equal(byEvent.reply_blocked.reason, 'needs a decision on the schema');
  assert.ok(byEvent.notice.body.includes('decide this') && !byEvent.notice.body.includes('sk-secret-value'), 'the payload is redacted');
  assert.equal(got[0].magi, 1);
  assert.ok(typeof got[0].host === 'string' && typeof got[0].at === 'number');
}));

test('a hook that is slow does not slow the caller and is killed at its time limit; a missing or malformed one changes nothing', () => isolated(async ({ base }) => {
  const sleeper = join(base, 'sleeper.mjs');
  const pidFile = join(base, 'sleeper.pid');
  writeFileSync(sleeper, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  process.env.MAGI_NOTIFY_HOOK = JSON.stringify([process.execPath, sleeper]);
  const started = Date.now();
  assert.equal(fireHook({ event: 'notice' }, { timeoutMs: 300 }), true);
  assert.ok(Date.now() - started < 250, 'fire and forget');
  const pid = Number(await eventually(() => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8') : null)));
  await eventually(() => !alive(pid), 5000);

  process.env.MAGI_NOTIFY_HOOK = JSON.stringify(['/no/such/hook-binary']);
  assert.doesNotThrow(() => fireHook({ event: 'notice' }));
  const warned = [];
  const orig = console.error;
  console.error = (m) => warned.push(String(m));
  try {
    assert.equal(hookCommand('{ not an array'), null);
    assert.equal(hookCommand('[1, 2]'), null);
  } finally { console.error = orig; }
  assert.equal(warned.length, 1, 'said once');
  assert.match(warned[0], /MAGI_NOTIFY_HOOK must be a JSON array/);
  assert.equal(hookCommand(''), null);
}));

// --- no eight-hour silent death -------------------------------------------------

test('a server that exits mid-run closes its rounds INTERRUPTED within seconds, files a notice, frees its slot, leaves the worktree alone and fires the hook', () => isolated(async ({ ws, env, logFile, events }) => {
  const server = await startServer('omp', { cwd: ws, as: 'claude', env });
  let worker;
  try {
    const receipt = await delegate(server, ws, { lane: undefined });
    assert.equal(receipt.isError, undefined, textOf(receipt));
    const taskId = receipt.structuredContent.taskId;
    await eventually(() => readCalls(logFile).length === 1);
    worker = readCalls(logFile)[0].pid;
    writeFileSync(join(ws, 'half-done.txt'), 'the worker was mid-edit\n');
    assert.equal(listSlots().running.length, 1);

    await server.close(); // stdin closes: the owner's death
    const round = await eventually(() => { const r = state.readTask(taskId).rounds[0]; return r.closeCode === 'INTERRUPTED' ? r : null; }, 10000);
    assert.equal(round.closeReason, 'interrupted');
    assert.match(round.closeDetail, /exited while the worker was running/);
    assert.ok(existsSync(join(ws, 'half-done.txt')), 'the worktree is untouched');
    assert.equal(state.taskSummary(state.readTask(taskId)).status, 'interrupted (INTERRUPTED)');

    const notice = state.listNotices().find((n) => n.taskId === taskId);
    assert.ok(notice, 'a notice says so');
    assert.match(notice.body, /INTERRUPTED/);
    assert.deepEqual(listSlots().running, [], 'its slot is released');
    const heard = await eventually(() => events().find((e) => e.taskId === taskId && e.event === 'round_interrupted'), 5000);
    assert.deepEqual([heard.ref, heard.code, heard.cwd], ['PR#42', 'INTERRUPTED', ws]);
    assert.equal(events().filter((e) => e.event === 'notice').length, 0, 'one event per interrupted round, not two');
    await eventually(() => !alive(worker), 5000);
  } finally {
    await server.close();
    if (worker) stop(worker);
  }
}));

test('a server killed outright cannot close its own rounds: the next reaper pass on the host does, from its slot record', () => isolated(async ({ ws, env, logFile, events }) => {
  const server = await startServer('omp', { cwd: ws, as: 'claude', env });
  let worker;
  try {
    const receipt = await delegate(server, ws);
    const taskId = receipt.structuredContent.taskId;
    await eventually(() => readCalls(logFile).length === 1);
    worker = readCalls(logFile)[0].pid;
    const serverPid = server.client.transport.pid;
    assert.ok(serverPid > 0);
    // This process holds the ledger open before the kill, as a second server on the host would;
    // opening a WAL database that a killed process held is a Windows-only I/O error (Linux recovers).
    assert.equal(state.readTask(taskId).rounds[0].closedAt, undefined);
    stop(serverPid);
    await eventually(() => !alive(serverPid), 5000);
    assert.equal(state.readTask(taskId).rounds[0].closedAt, undefined, 'nothing closed it: SIGKILL runs no hook');
    const closed = reapOrphans();
    assert.deepEqual(closed.map((r) => r.taskId), [taskId]);
    assert.equal(state.readTask(taskId).rounds[0].closeCode, 'INTERRUPTED');
    await eventually(() => events().find((e) => e.taskId === taskId && e.event === 'round_interrupted'), 5000);
  } finally {
    await server.close();
    if (worker) stop(worker);
  }
}));

test('interruptActiveRuns leaves a round that already has its reply alone', () => isolated(async () => {
  state.openRound({ taskId: 'ia-1', orchestrator: 'claude', peer: 'omp', mode: 'DELEGATE', round: 1, maxRounds: 2, cwd: '/w', task: 'x', snapshot: null });
  state.recordReply({ taskId: 'ia-1', from: 'omp', round: 1, payload: { body: 'done', at: Date.now() }, statusFrom: 'done' });
  assert.doesNotThrow(() => interruptActiveRuns());
  assert.equal(state.readTask('ia-1').rounds[0].closedAt, undefined);
}));

// --- the reconcile gate ------------------------------------------------------------

const answered = async (engine, ws, n) => {
  const res = await engine.handleRequest({ task: `card ${n}`, workingDirectory: ws, wait: true });
  return res;
};
const gateEngine = () => makeEngine({
  orchestrator: 'claude', peerName: 'omp', replyTool: 'claude_peer',
  pickDelivery: async () => ({ mode: 'headless' }),
  deliverHeadless: async () => ({ inlineReply: 'STATUS: RESOLVED\nSUMMARY\nfine', via: 'headless' }),
});

test('the interactive default holds the fifth card until outcomes are recorded', () => isolated(async ({ ws }) => {
  delete process.env.MAGI_RECONCILE_GATE;
  const engine = gateEngine();
  for (let i = 1; i <= 4; i++) assert.equal((await answered(engine, ws, i)).isError, undefined, `card ${i}`);
  const fifth = await answered(engine, ws, 5);
  assert.equal(fifth.isError, true);
  assert.match(textOf(fifth), /RECONCILE_FIRST/);
}));

test('MAGI_RECONCILE_GATE=off lets an unattended controller open any number of cards without recording outcomes, and the receipts carry no debt reminder', () => isolated(async ({ ws }) => {
  process.env.MAGI_RECONCILE_GATE = 'off';
  const engine = gateEngine();
  let last;
  for (let i = 1; i <= 7; i++) {
    last = await answered(engine, ws, i);
    assert.equal(last.isError, undefined, `card ${i}: ${textOf(last)}`);
  }
  assert.doesNotMatch(textOf(last), /not reconciled/);
  assert.ok(state.listTasks().length >= 7);
  // Unreconciled cards still expire by the clock, as before (autoReconcile), so nothing piles up for ever.
  delete process.env.MAGI_RECONCILE_GATE;
}));

// --- relay hygiene --------------------------------------------------------------------

function startRelay(home, extra) {
  const payload = encodePayload({ protocol: 4, as: 'test-orchestrator', path: [], home, ...extra });
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'magi.mjs'), 'relay', payload], { env: { ...process.env, MAGI_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  return { child, lines, exited };
}

test('a relay whose owner stops pinging exits by itself; one that is pinged lives; one whose owner never announced a heartbeat is never timed out', () => isolated(async ({ base }) => {
  const home = join(base, 'relay-home');
  mkdirSync(home, { recursive: true });

  const silent = startRelay(home, { heartbeatMs: 150 });
  try {
    await eventually(() => silent.lines.length > 0);
    assert.deepEqual([silent.lines[0].ok, silent.lines[0].heartbeat], [true, true], 'its hello says it answers pings');
    // Pinged: stays up well past four beats.
    const beat = setInterval(() => silent.child.stdin.write(JSON.stringify({ op: 'ping' }) + '\n'), 100);
    await new Promise((r) => setTimeout(r, 1200));
    clearInterval(beat);
    assert.ok(alive(silent.child.pid), 'pinged, it lives');
    assert.ok(silent.lines.some((l) => l.pong), 'and it answers');
    // Then the owner goes quiet without closing the pipe: four missed beats end it.
    const t = Date.now();
    assert.equal(await Promise.race([silent.exited, new Promise((r) => setTimeout(() => r('still running'), 4000))]), 0);
    assert.ok(Date.now() - t < 3000, 'within seconds');
  } finally { stop(silent.child.pid); }

  const oldOwner = startRelay(home, {});
  try {
    await eventually(() => oldOwner.lines.length > 0);
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(alive(oldOwner.child.pid), 'an owner without a heartbeat is not timed out');
  } finally { stop(oldOwner.child.pid); }
}));

test('the near end pings a relay that says it answers: the same relay is still there after many idle beats', () => isolated(async ({ ws, base }) => {
  const remoteHome = join(base, 'remote-home');
  mkdirSync(remoteHome, { recursive: true });
  process.env.SSH_BIN = join(ROOT, 'test', 'helpers', 'fake-ssh.mjs');
  process.env.FAKE_SSH_MAGI_HOME = remoteHome;
  process.env.MAGI_RELAY_HEARTBEAT_MS = '150';
  mkdirSync(process.env.MAGI_HOME, { recursive: true });
  writeFileSync(join(process.env.MAGI_HOME, 'remotes.json'), JSON.stringify({ testhost: { ssh: ['testhost'], node: process.execPath, magi: join(ROOT, 'bin', 'magi.mjs'), path: [] } }));
  try {
    const relay = relayTo('testhost');
    await relay.ready;
    const pid = relay.pid;
    await new Promise((r) => setTimeout(r, 1500)); // ten beats; the far end ends after four silent ones
    assert.equal(relayTo('testhost').pid, pid, 'still the same relay');
    assert.deepEqual(await relay.call('state', { tasks: [] }), []);
  } finally { closeRelays(); }
}));
