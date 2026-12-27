import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { makeWorkspace, makeFakeBins, fakeEnv, readCalls, startServer, textOf, initGitRepo } from './helpers/harness.mjs';
import { setEmbedder } from '../src/embeddings.mjs';
import * as state from '../src/state.mjs';
import { loadLanes, planLane, laneView, coolProvider, cooldownOf, listCooldowns, clearCooldowns, lanesPath } from '../src/lanes.mjs';
import { admit, release } from '../src/slots.mjs';

const HOUR = 3600_000;
const write = (path, value) => writeFileSync(path, JSON.stringify(value));
const lanesFile = {
  lanes: {
    deepseek: { harness: 'omp', model: 'test/deepseek-model', allowCommands: false, timeoutMs: 900000, concurrency: 2, fallback: ['sol'], note: 'cheap bulk' },
    sol: { harness: 'omp', model: 'test/sol-model', fallback: ['glm'] },
    glm: { harness: 'omp', model: 'test/glm-model' },
    opus: { harness: 'omp', model: 'test/opus-model', onRequest: true },
    gate: { harness: 'claude', model: 'opus' },
  },
};

// --- configuration, offline ------------------------------------------------

test('lanes.json: no file means no lanes; a valid file loads with defaults; the path is in MAGI_HOME beside remotes.json', () => {
  assert.deepEqual(loadLanes(join(makeWorkspace(), 'nope.json')), {});
  const path = join(makeWorkspace(), 'lanes.json');
  write(path, lanesFile);
  const lanes = loadLanes(path);
  assert.deepEqual(Object.keys(lanes), ['deepseek', 'sol', 'glm', 'opus', 'gate']);
  assert.deepEqual([lanes.deepseek.concurrency, lanes.sol.concurrency, lanes.opus.onRequest, lanes.sol.onRequest], [2, null, true, false]);
  assert.equal(lanesPath(), join(process.env.MAGI_HOME, 'lanes.json'));
});

test('lanes.json: every kind of mistake is BAD_REQUEST-grade BAD_CONFIG naming the lane and field, never a partial load', () => {
  const path = join(makeWorkspace(), 'lanes.json');
  const bad = (spec, pattern) => { write(path, spec); assert.throws(() => loadLanes(path), (e) => e.code === 'BAD_CONFIG' && pattern.test(e.message), JSON.stringify(spec)); };
  writeFileSync(path, '{ not json');
  assert.throws(() => loadLanes(path), (e) => e.code === 'BAD_CONFIG' && /not valid JSON/.test(e.message));
  bad({}, /top-level "lanes"/);
  bad({ lanes: { Bad: { harness: 'omp' } } }, /lane name "Bad"/);
  bad({ lanes: { a: { harness: 'gemini' } } }, /lane "a" needs harness/);
  bad({ lanes: { a: { harness: 'omp', timeoutMs: 99999999 } } }, /timeoutMs/);
  bad({ lanes: { a: { harness: 'omp', concurrency: 0 } } }, /concurrency/);
  bad({ lanes: { a: { harness: 'omp', model: '  ' } } }, /model must not be empty/);
  bad({ lanes: { a: { harness: 'omp', fallback: ['nobody'] } } }, /fallback "nobody" is not a lane/);
  bad({ lanes: { a: { harness: 'omp', fallback: ['a'] } } }, /lists itself/);
  bad({ lanes: { a: { harness: 'omp', fallback: ['b'] }, b: { harness: 'omp', onRequest: true } } }, /on-request only/);
});

// --- planning and the breaker, offline ---------------------------------------

test('planLane: unknown lane, a lane of another harness, and an explicit model are each decided up front', () => {
  const path = join(makeWorkspace(), 'lanes.json');
  write(path, lanesFile);
  const lanes = loadLanes(path);
  assert.throws(() => planLane('nope', { peer: 'omp', lanes }), (e) => e.code === 'BAD_REQUEST' && /Unknown lane "nope"/.test(e.message) && /deepseek, sol, glm/.test(e.message));
  assert.throws(() => planLane('gate', { peer: 'omp', lanes }), (e) => e.code === 'BAD_REQUEST' && /send this request to claude_peer, not omp_peer/.test(e.message));
  const plan = planLane('deepseek', { peer: 'omp', lanes });
  assert.deepEqual([plan.lane.name, plan.rest.map((l) => l.name)], ['deepseek', ['sol', 'glm']]);
  const explicit = planLane('deepseek', { peer: 'omp', model: 'x/own', lanes });
  assert.deepEqual([explicit.lane.name, explicit.rest], ['deepseek', []], 'the caller\'s model wins: nothing replaces it');
});

test('a spent limit cools the provider: planning skips it for the fallback, all cooling is LANE_COOLING with the reset time, and it ends on schedule', () => {
  const path = join(makeWorkspace(), 'lanes.json');
  write(path, lanesFile);
  const lanes = loadLanes(path);
  const now = Date.now();
  clearCooldowns();
  const rec = coolProvider({ harness: 'omp', model: 'test/deepseek-model', resetsAt: now + 9 * HOUR, text: '429 OpenCode Go usage limit reached (monthly, resets in 9h)', lane: 'deepseek', now });
  assert.equal(rec.until, now + 9 * HOUR);
  assert.equal(rec.source, 'parsed');
  assert.equal(cooldownOf('omp', 'test/deepseek-model', now + HOUR).key, 'omp|test/deepseek-model');
  assert.equal(cooldownOf('omp', 'test/sol-model', now), null, 'another model is another quota');

  const moved = planLane('deepseek', { peer: 'omp', lanes, now: now + HOUR });
  assert.deepEqual([moved.requested, moved.lane.name, moved.skipped.map((s) => s.lane)], ['deepseek', 'sol', ['deepseek']]);
  assert.deepEqual(moved.rest.map((l) => l.name), ['glm']);

  coolProvider({ harness: 'omp', model: 'test/sol-model', resetsAt: now + 5 * HOUR, text: 'usage limit', now });
  coolProvider({ harness: 'omp', model: 'test/glm-model', resetsAt: now + 7 * HOUR, text: 'usage limit', now });
  assert.throws(() => planLane('deepseek', { peer: 'omp', lanes, now: now + HOUR }), (e) => e.code === 'LANE_COOLING' && e.detail.resetsAt === now + 5 * HOUR && /Nothing was sent/.test(e.message) && /magi lanes clear/.test(e.message));

  // The earliest end comes first: after 5h sol is back.
  assert.equal(planLane('deepseek', { peer: 'omp', lanes, now: now + 5 * HOUR + 1 }).lane.name, 'sol');
  // And after 9h everything is.
  assert.equal(planLane('deepseek', { peer: 'omp', lanes, now: now + 9 * HOUR + 1 }).lane.name, 'deepseek');
  assert.equal(listCooldowns(now + 9 * HOUR + 1).length, 0);
  assert.equal(clearCooldowns(), 3);
});

test('a failure with no reset time cools for the fixed hour, and a longer cooldown is never shortened by a later one', () => {
  clearCooldowns();
  const now = Date.now();
  const rec = coolProvider({ harness: 'omp', model: null, text: 'Credit balance is too low', now });
  assert.equal(rec.until, now + HOUR);
  assert.equal(rec.source, 'default');
  assert.equal(cooldownOf('omp', null, now).key, 'omp|*');
  coolProvider({ harness: 'omp', model: null, resetsAt: now + 30 * HOUR, text: 'weekly limit', now });
  assert.equal(coolProvider({ harness: 'omp', model: null, text: 'again', now: now + 1000 }).until, now + 30 * HOUR);
  clearCooldowns();
});

test('laneView: state, cooling time and what runs host-wide on each lane', () => {
  const path = join(makeWorkspace(), 'lanes.json');
  write(path, lanesFile);
  const lanes = loadLanes(path);
  clearCooldowns();
  const now = Date.now();
  coolProvider({ harness: 'omp', model: 'test/glm-model', resetsAt: now + 3 * HOUR, text: 'usage limit', now });
  const a = admit({ taskId: 'lv-1', pools: { 'lane:deepseek': 2 }, queueDepth: 4, meta: { lane: 'deepseek' } });
  const b = admit({ taskId: 'lv-2', pools: { 'lane:deepseek': 1 }, queueDepth: 4, meta: { lane: 'deepseek' } });
  const view = Object.fromEntries(laneView(now, lanes).map((l) => [l.name, l]));
  assert.deepEqual([view.deepseek.state, view.deepseek.inFlight, view.deepseek.queued], ['ok', 1, 1]);
  assert.deepEqual([view.glm.state, view.glm.stateText.startsWith('cooling until ')], ['cooling', true]);
  assert.equal(view.glm.coolingUntil, now + 3 * HOUR);
  assert.deepEqual([view.opus.onRequest, view.gate.tool], [true, 'claude_peer']);
  for (const x of [a, b]) release(x.key);
  clearCooldowns();
});

// --- through a real server and a fake omp ---------------------------------------

async function isolated(fn, { scenario = 'ok', extraEnv = {} } = {}) {
  const ws = makeWorkspace('lane test');
  initGitRepo(ws);
  // The ledger, the fake CLI and its log live beside the repo, not in it: a worktree check must see only the worker's edits.
  const base = dirname(ws);
  const saved = { ...process.env };
  const { paths } = makeFakeBins(base, ['omp']);
  const { env, logFile } = fakeEnv(base, { scenario });
  Object.assign(env, { MAGI_TEST_HOME: env.MAGI_HOME, HOME: base, USERPROFILE: base, OMP_AGENT_DIR: join(base, 'omp-agent'), OMP_BIN: paths.omp, MAGI_AS: 'claude', MAGI_QUEUE_POLL_MS: '40', ...extraEnv });
  Object.assign(process.env, env);
  setEmbedder(null);
  clearCooldowns();
  try { return await fn({ ws, env, logFile }); }
  finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}
const modelOf = (call) => { const i = call.args.indexOf('--model'); return i >= 0 ? call.args[i + 1] : null; };
const ask = (s, ws, extra) => s.call('omp_peer', { task: 'do the thing', mode: 'DELEGATE', allowWrites: true, delivery: 'headless', workingDirectory: ws, wait: true, timeoutMs: 120000, ...extra });
async function eventually(check, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail('condition did not become true before deadline');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('lane:"deepseek" runs on the lane\'s model with no model argument, changing lanes.json changes the routing, and the card shows the lane', () => isolated(async ({ ws, env, logFile }) => {
  write(join(env.MAGI_HOME, 'lanes.json'), lanesFile);
  const s = await startServer('omp', { cwd: ws, as: 'claude', env });
  try {
    const first = await ask(s, ws, { lane: 'deepseek' });
    assert.equal(first.isError, undefined, textOf(first));
    assert.equal(modelOf(readCalls(logFile)[0]), 'test/deepseek-model');
    assert.match(textOf(first), /lane deepseek, model test\/deepseek-model/);
    const card = state.readTask(first.structuredContent.taskId);
    assert.deepEqual(card.rounds[0].lane, { name: 'deepseek', model: 'test/deepseek-model' });

    // The lane's own timeout and allowCommands default apply; the caller's model still wins.
    const own = await ask(s, ws, { lane: 'deepseek', model: 'test/caller-model' });
    assert.equal(own.isError, undefined, textOf(own));
    assert.equal(modelOf(readCalls(logFile)[1]), 'test/caller-model');

    // No code change: the file says glm now.
    write(join(env.MAGI_HOME, 'lanes.json'), { lanes: { deepseek: { harness: 'omp', model: 'test/other-model' } } });
    const third = await ask(s, ws, { lane: 'deepseek' });
    assert.equal(third.isError, undefined, textOf(third));
    assert.equal(modelOf(readCalls(logFile)[2]), 'test/other-model');

    // kind:"lanes" lists them with their state, without a model lookup.
    const view = await s.call('omp_peer', { kind: 'lanes' });
    assert.equal(view.isError, undefined, textOf(view));
    assert.deepEqual(view.structuredContent.lanes.map((l) => [l.name, l.state, l.model, l.tool]), [['deepseek', 'ok', 'test/other-model', 'omp_peer']]);
    assert.match(textOf(view), /deepseek: omp test\/other-model, ok, 0 running/);
  } finally { await s.close(); }
}));

test('an unknown lane, a lane for another harness, or lane with a live peer is refused with what to do, and nothing runs', () => isolated(async ({ ws, env, logFile }) => {
  write(join(env.MAGI_HOME, 'lanes.json'), lanesFile);
  const s = await startServer('omp', { cwd: ws, as: 'claude', env });
  try {
    const unknown = await ask(s, ws, { lane: 'nope' });
    assert.equal(unknown.isError, true);
    assert.match(textOf(unknown), /BAD_REQUEST: Unknown lane "nope"\. Lanes here: deepseek, sol, glm, opus, gate/);
    assert.match(textOf(await ask(s, ws, { lane: 'gate' })), /send this request to claude_peer, not omp_peer/);
    assert.match(textOf(await ask(s, ws, { lane: 'sol', peer: 'someone' })), /cannot be combined with peer, host or delivery/);
    assert.equal(readCalls(logFile).length, 0);
  } finally { await s.close(); }
}));

test('a spent limit mid-run on a read-write lane that wrote nothing is run again once on the fallback, both attempts are on the card, and the next request skips the cooling lane', () => isolated(async ({ ws, env, logFile }) => {
  write(join(env.MAGI_HOME, 'lanes.json'), lanesFile);
  const s = await startServer('omp', { cwd: ws, as: 'claude', env });
  try {
    const res = await ask(s, ws, { lane: 'deepseek', ref: 'PR#11285' });
    assert.equal(res.isError, undefined, textOf(res));
    assert.deepEqual(readCalls(logFile).map(modelOf), ['test/deepseek-model', 'test/sol-model']);
    assert.match(textOf(res), /Lane "deepseek" had spent its usage limit/);
    assert.match(textOf(res), /started again on lane "sol"/);
    const card = state.readTask(res.structuredContent.taskId);
    assert.equal(card.ref, 'PR#11285');
    assert.deepEqual(card.rounds[0].attempts.map((x) => [x.lane, x.outcome, x.code ?? null]), [['deepseek', 'failed', 'QUOTA_SPENT'], ['sol', 'ok', null]]);
    assert.ok(card.rounds[0].attempts[0].resetsAt > Date.now() + 9 * 86400_000, 'the reset time came from the failure text (retry-after-ms)');

    const cool = cooldownOf('omp', 'test/deepseek-model');
    assert.ok(cool, 'the provider is cooling');
    assert.equal(cool.source, 'parsed');

    // The next request on the lane goes straight to the fallback, and says why.
    const next = await ask(s, ws, { lane: 'deepseek' });
    assert.equal(next.isError, undefined, textOf(next));
    assert.deepEqual(readCalls(logFile).map(modelOf), ['test/deepseek-model', 'test/sol-model', 'test/sol-model']);
    assert.match(textOf(next), /lane sol \(took over from deepseek, cooling until /);
    const view = await s.call('omp_peer', { kind: 'lanes' });
    assert.match(textOf(view), /deepseek: omp test\/deepseek-model, cooling until /);
  } finally { await s.close(); }
}, { extraEnv: { FAKE_CLI_SPENT_MODELS: 'test/deepseek-model' } }));

test('a spent limit after the worker wrote something is not retried: the round closes failed with QUOTA_SPENT, naming the tree', () => isolated(async ({ ws, env, logFile }) => {
  write(join(env.MAGI_HOME, 'lanes.json'), lanesFile);
  const s = await startServer('omp', { cwd: ws, as: 'claude', env });
  try {
    const res = await ask(s, ws, { lane: 'deepseek' });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /QUOTA_SPENT/);
    assert.match(textOf(res), /Not retried: the worker may have changed files/);
    assert.equal(readCalls(logFile).length, 1, 'no second worker was started');
    assert.ok(existsSync(join(ws, 'worker-edit.txt')), 'what the first worker wrote is still there');
    const card = state.listTasks().find((t) => t.rounds[0].lane?.name === 'deepseek');
    assert.deepEqual([card.rounds[0].closeReason, card.rounds[0].closeCode], ['delivery_failed', 'QUOTA_SPENT']);
    assert.equal(card.rounds[0].attempts.length, 1);
    assert.ok(cooldownOf('omp', 'test/deepseek-model'), 'the lane still cools');
  } finally { await s.close(); }
}, { extraEnv: { FAKE_CLI_SPENT_MODELS: 'test/deepseek-model', FAKE_CLI_WRITE_FILE: 'worker-edit.txt' } }));

test('with every lane in the chain cooling, a request fails fast with LANE_COOLING and the reset time, and starts no worker', () => isolated(async ({ ws, env, logFile }) => {
  write(join(env.MAGI_HOME, 'lanes.json'), { lanes: { solo: { harness: 'omp', model: 'test/solo-model' } } });
  const until = Date.now() + 5 * HOUR;
  coolProvider({ harness: 'omp', model: 'test/solo-model', resetsAt: until, text: 'weekly limit' });
  const s = await startServer('omp', { cwd: ws, as: 'claude', env });
  try {
    const res = await ask(s, ws, { lane: 'solo' });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /LANE_COOLING: Lane "solo" spent its usage limit; the earliest resets \d{4}-\d\d-\d\dT\d\d:\d\dZ/);
    assert.match(textOf(res), new RegExp(new Date(until).toISOString().slice(0, 16)));
    assert.equal(readCalls(logFile).length, 0);
    assert.equal(state.listTasks().length, 0, 'no card was opened for a request that could not be sent');
  } finally { await s.close(); }
}));

test('the example lanes file for the fleet hosts is valid and keeps the on-request lanes out of every fallback list', () => {
  const lanes = loadLanes(new URL('../deploy/lanes.example.json', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  assert.deepEqual(Object.keys(lanes), ['deepseek', 'sol', 'glm', 'claude-opus', 'gpt-astra']);
  assert.deepEqual(['glm', 'claude-opus', 'gpt-astra'].map((n) => lanes[n].onRequest), [true, true, true]);
  assert.deepEqual(lanes.deepseek.fallback, ['sol']);
});
