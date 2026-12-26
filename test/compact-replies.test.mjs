import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { makeWorkspace, textOf, ROOT } from './helpers/harness.mjs';
import { makeEngine } from '../src/peer.mjs';
import * as state from '../src/state.mjs';
import { setRecord } from '../src/store.mjs';
import { summarize, storeReply, packReply, pointerChars, repliesDir, POINTER_CHARS_DEFAULT } from '../src/replies.mjs';
import { usageByRef } from '../src/usage.mjs';
import { composeReply } from '../src/protocol.mjs';

const MAGI = join(ROOT, 'bin', 'magi.mjs');
const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
const eventually = async (check, timeout = 10000) => {
  const end = Date.now() + timeout;
  let v;
  while (!(v = await check())) { if (Date.now() > end) assert.fail('condition did not become true'); await new Promise((r) => setTimeout(r, 20)); }
  return v;
};

// A worker's long, structured final message.
const longReply = (extra = 60000) => `STATUS: RESOLVED parser change merged locally\n\nSUMMARY\nRenamed the combinator and updated 14 call sites; all focused tests pass.\n\nFINDINGS\n${'detail line that only matters if you read it\n'.repeat(Math.ceil(extra / 45))}\nTESTS / VERIFICATION\ncargo nextest run -p engine: 412 passed`;

// Each engine is one controller session: reconciliation debt is per session, so a test's cards do not count against another's.
function engineFor({ reply, replies = [], sentinel = { n: 0 }, session = `ctl-${randomUUID().slice(0, 8)}` }) {
  return makeEngine({
    orchestrator: 'claude', peerName: 'omp', replyTool: 'claude_peer',
    resolveOrigin: async () => ({ target: { agent: 'claude', id: session, name: 'controller' }, replyTo: null, identityVerified: true }),
    pickDelivery: async () => ({ mode: 'headless' }),
    deliverHeadless: async () => ({ inlineReply: reply, via: 'headless', threadId: `thread-${++sentinel.n}`, model: 'test/worker-model', usage: { costUsd: null, inputTokens: 1000 * sentinel.n, outputTokens: 100 } }),
    deliverReply: async (o) => { replies.push(o); return { via: 'test', deliveryStatus: 'received' }; },
  });
}
const req = (ws, extra = {}) => ({ task: 'rename the combinator', mode: 'DELEGATE', allowWrites: true, delivery: 'headless', workingDirectory: ws, ...extra });

test('summarize: the STATUS line and SUMMARY section when the worker wrote them, else the start; always within the cap', () => {
  const s = summarize(longReply(), 2000);
  assert.match(s, /^STATUS: RESOLVED parser change merged locally\n\nSUMMARY\nRenamed the combinator/);
  assert.ok(!s.includes('detail line'), 'findings stay in the file');
  assert.ok(s.length <= 2000);
  const plain = summarize('a'.repeat(5000), 300);
  assert.equal(plain.length, 300);
  assert.ok(plain.endsWith('…'));
  assert.equal(summarize('short answer', 300), 'short answer');
});

test('pointerChars: 2000 by default, MAGI_POINTER_CHARS within 200..20000, anything else ignored', () => {
  const saved = process.env.MAGI_POINTER_CHARS;
  try {
    delete process.env.MAGI_POINTER_CHARS;
    assert.equal(pointerChars(), POINTER_CHARS_DEFAULT);
    process.env.MAGI_POINTER_CHARS = '500';
    assert.equal(pointerChars(), 500);
    for (const bad of ['5', '99999', 'lots', '12.5']) { process.env.MAGI_POINTER_CHARS = bad; assert.equal(pointerChars(), POINTER_CHARS_DEFAULT, bad); }
  } finally { if (saved === undefined) delete process.env.MAGI_POINTER_CHARS; else process.env.MAGI_POINTER_CHARS = saved; }
});

test('storeReply: the hash is of the bytes in the file, the name is safe for any task id', () => {
  const stored = storeReply({ taskId: '../../escape me', round: 2, text: 'héllo\nworld' });
  assert.ok(stored.path.startsWith(repliesDir()), 'stays under MAGI_HOME/replies');
  assert.equal(readFileSync(stored.path, 'utf8'), 'héllo\nworld');
  assert.equal(stored.sha256, sha('héllo\nworld'));
  assert.equal(stored.chars, 11);
});

test('pointer mode, blocking: a long DELEGATE reply comes back as a summary under the cap with a working path and hash; the ledger keeps the whole', async () => {
  const ws = makeWorkspace('pointer inline');
  const reply = longReply();
  const engine = engineFor({ reply });
  const res = await engine.handleRequest(req(ws, { wait: true, pointer: true, ref: 'PR#11285' }));
  assert.equal(res.isError, undefined, textOf(res));
  const text = textOf(res);
  assert.ok(text.length < 3000, `${text.length} chars returned for a ${reply.length}-char reply`);
  assert.match(text, /STATUS: RESOLVED parser change merged locally/);
  assert.ok(!text.includes('detail line'));
  const m = /Full reply: (\d+) chars, sha256 ([0-9a-f]{64}), at (.+?)\. This is its summary/.exec(text);
  assert.ok(m, text);
  const file = readFileSync(m[3], 'utf8');
  assert.equal(sha(file), m[2], 'sha256sum of the file is the hash in the reply');
  assert.equal(file.length, Number(m[1]));
  assert.ok(file.includes('detail line') && file.includes('412 passed'), 'the file is the whole reply');
  const card = state.readTask(res.structuredContent.taskId);
  assert.deepEqual(card.rounds[0].replyFile, { path: m[3], sha256: m[2], chars: file.length });
  assert.equal(card.ref, 'PR#11285');
  assert.ok(state.readExchange(card.taskId).find((e) => e.kind === 'reply').text.length > 10000, 'the exchange record is unchanged');
});

test('pointer mode, background: the PEER REPLY turn carries the summary, the header and footer are intact, and the file matches', async () => {
  const ws = makeWorkspace('pointer bg');
  const replies = [];
  const engine = engineFor({ reply: longReply(), replies });
  const res = await engine.handleRequest(req(ws, { wait: false, pointer: true }));
  assert.equal(res.isError, undefined, textOf(res));
  const turn = (await eventually(() => replies[0])).text;
  assert.match(turn, /^PEER REPLY magi\/1 task_id=magi-/);
  assert.ok(turn.length < 3300, `${turn.length} chars`);
  assert.match(turn, /Check each material finding against the source\./);
  const m = /sha256 ([0-9a-f]{64}), at (.+?)\. This is its summary/.exec(turn);
  assert.equal(sha(readFileSync(m[2], 'utf8')), m[1]);
});

test('the default is unchanged: no pointer, the whole reply inline and no file', async () => {
  const ws = makeWorkspace('pointer off');
  const reply = longReply(5000);
  const res = await engineFor({ reply }).handleRequest(req(ws, { wait: true }));
  assert.ok(textOf(res).includes('detail line'));
  assert.ok(!/Full reply:/.test(textOf(res)));
  assert.equal(state.readTask(res.structuredContent.taskId).rounds[0].replyFile, undefined);
});

test('a lane can make pointer mode its default, and the request still wins', async () => {
  const ws = makeWorkspace('pointer lane');
  writeFileSync(join(process.env.MAGI_HOME, 'lanes.json'), JSON.stringify({ lanes: { bulk: { harness: 'omp', model: 'test/m', pointer: true } } }));
  try {
    const engine = engineFor({ reply: longReply(8000) });
    const viaLane = await engine.handleRequest(req(ws, { wait: true, lane: 'bulk' }));
    assert.match(textOf(viaLane), /Full reply: \d+ chars, sha256/);
    const off = await engine.handleRequest(req(ws, { wait: true, lane: 'bulk', pointer: false }));
    assert.ok(!/Full reply:/.test(textOf(off)) && textOf(off).includes('detail line'));
  } finally { rmSync(join(process.env.MAGI_HOME, 'lanes.json'), { force: true }); }
});

test('a reply that fits is still pointed to and says it is whole; a store that fails costs the pointer, never the reply', () => {
  const small = packReply({ taskId: 'pk-small', round: 1, text: 'STATUS: RESOLVED fine\n\nSUMMARY\nall good' });
  assert.match(small.body, /This is the whole reply\./);
  // A file where the replies directory should be: the store cannot be made.
  rmSync(repliesDir(), { recursive: true, force: true });
  writeFileSync(repliesDir(), 'in the way');
  try {
    const failed = packReply({ taskId: 'pk-fail', round: 1, text: 'the full answer' });
    assert.equal(failed.replyFile, null);
    assert.ok(failed.body.startsWith('the full answer'));
    assert.match(failed.body, /Pointer mode could not keep the reply in a file/);
  } finally { rmSync(repliesDir(), { force: true }); }
});

// --- boilerplate -------------------------------------------------------------------

// The fixed protocol text a background card cost at cd4695b, as that code wrote it. The baseline for each
// measured card is the same card with these strings swapped in, so the wrapper's own fields (caller
// identity, debt list) weigh the same on both sides of the comparison.
const OLD_GUIDE = 'You are not blocking on this. The reply comes back by itself as a PEER REPLY turn; do not poll. Continue the card with kind:"request" and taskId; talk during it with kind:"note". When it ends, check its answered turns and record one kind:"outcome". Delivery is not peer receipt or completion.';
const OLD_RUNNING = (peer, min) => `A fresh headless ${peer} is running in the background (up to ${min} min); \`magi mail\` holds its reply if delivery fails.`;
const OLD_FOOTER = (id) => `Check each material finding against the source. Continue this card with kind="request" taskId="${id}", or talk during it with kind="note" taskId="${id}". When the card ends, record one kind="outcome" taskId="${id}" covering every answered turn (accepted = checked and held, rejected = checked and disproved, open = unchecked or unresolved, named in body).`;

test('boilerplate per card: the first card of a session carries the shortened guidance, later ones the one-line form, both measured against the old text', async () => {
  const ws = makeWorkspace('boilerplate');
  const body = 'STATUS: RESOLVED fine\n\nSUMMARY\n' + 'x'.repeat(4000);
  const replies = [];
  const engine = engineFor({ reply: body, replies });
  const measure = async (n) => {
    const res = await engine.handleRequest(req(ws, { wait: false, task: `card ${n}` }));
    assert.equal(res.isError, undefined, textOf(res));
    const taskId = res.structuredContent.taskId;
    const turn = (await eventually(() => replies[n - 1])).text;
    const footer = turn.slice(turn.indexOf('Check each material finding'));
    // The receipt is what Claude Code shows (structuredContent only), plus the reply turn minus its body.
    const after = { receipt: JSON.stringify(res.structuredContent).length, reply: turn.length - body.length };
    const [, , ...rest] = res.structuredContent.next.split('\n');
    const oldNext = [OLD_GUIDE, OLD_RUNNING('omp', 40), ...rest].join('\n');
    const before = { receipt: JSON.stringify({ ...res.structuredContent, next: oldNext }).length, reply: after.reply - footer.length + OLD_FOOTER(taskId).length };
    return { after: after.receipt + after.reply, before: before.receipt + before.reply, parts: { after, before } };
  };
  const first = await measure(1);
  const second = await measure(2);
  assert.ok(first.after <= first.before * 0.85, `first card: ${first.after} vs ${first.before} before`);
  assert.ok(second.after <= second.before * 0.7, `later card: ${second.after} vs ${second.before} before`);
  assert.ok(second.after < first.after, 'a session that has read the guidance gets the short form');
  console.log(`# boilerplate chars per card (receipt structuredContent + PEER REPLY header and footer): first card ${first.before} -> ${first.after} (-${Math.round(100 * (1 - first.after / first.before))}%); later cards ${second.before} -> ${second.after} (-${Math.round(100 * (1 - second.after / second.before))}%)`);
});

test('the reply footer keeps the sentence the magi-view mod cuts at, in both forms', () => {
  for (const terse of [false, true]) {
    const text = composeReply({ taskId: 'magi-1', round: 1, from: 'omp', body: 'the answer', terse });
    assert.match(text, /\n\nCheck each material finding against the source\. Continue with kind="request" taskId="magi-1"/);
    assert.match(text, /kind="outcome" taskId="magi-1"/);
  }
});

// --- ref and per-ref usage ---------------------------------------------------------------

test('ref: stored on the card, set by an outcome, shown by the log summary, and refused when it is not one line', async () => {
  const ws = makeWorkspace('ref');
  const engine = engineFor({ reply: 'STATUS: RESOLVED ok' });
  const res = await engine.handleRequest(req(ws, { wait: true, ref: 'fleet-task-77' }));
  const id = res.structuredContent.taskId;
  assert.equal(state.readTask(id).ref, 'fleet-task-77');
  assert.equal(state.taskSummary(state.readTask(id)).ref, 'fleet-task-77');
  await engine.handleOutcome({ taskId: id, accepted: 1, rejected: 0, open: 0, ref: 'PR#9' });
  assert.equal(state.readTask(id).ref, 'PR#9', 'an outcome can set or correct it');
  for (const bad of ['two\nlines', ' ', 'x'.repeat(121)]) {
    const r = await engine.handleRequest(req(ws, { wait: true, ref: bad }));
    assert.equal(r.isError, true, JSON.stringify(bad));
    assert.match(textOf(r), /BAD_REQUEST: ref must be one non-empty line/);
  }
});

test('usageByRef sums tokens, cost and rounds per ref over every card, and groups the untagged', () => {
  const card = (taskId, ref, rounds) => ({ taskId, ref, rounds: rounds.map((u, i) => ({ round: i + 1, usage: u, lane: { name: 'deepseek' }, model: 'm/ds' })) });
  const rows = usageByRef([
    card('a', 'PR#1', [{ inputTokens: 1000, outputTokens: 100, costUsd: 0.01 }, { inputTokens: 500, outputTokens: 50, costUsd: 0.005 }]),
    card('b', 'PR#1', [{ inputTokens: 2000, outputTokens: 200, costUsd: null }]),
    card('c', 'PR#2', [{ inputTokens: 10, outputTokens: 5 }]),
    card('d', undefined, [{ inputTokens: 7, outputTokens: 3 }]),
  ]);
  const by = Object.fromEntries(rows.map((r) => [r.ref ?? 'none', r]));
  assert.deepEqual([by['PR#1'].cards, by['PR#1'].rounds, by['PR#1'].inputTokens, by['PR#1'].outputTokens, by['PR#1'].tokens], [2, 3, 3500, 350, 3850]);
  assert.equal(Number(by['PR#1'].costUsd.toFixed(3)), 0.015);
  assert.equal(by['PR#2'].costUsd, null, 'no price recorded is not a zero price');
  assert.deepEqual([by.none.tokens, by.none.cards], [10, 1]);
  assert.deepEqual(rows.map((r) => r.ref), ['PR#1', 'PR#2', null], 'biggest first: PR#1 3,850, PR#2 15, untagged 10');
  assert.deepEqual(by['PR#1'].lanes, ['deepseek']);
});

test('magi usage --by-ref reports the recorded tokens for tagged cards', () => {
  mkdirSync(process.env.MAGI_HOME, { recursive: true });
  const open = (taskId, ref) => state.openRound({ taskId, orchestrator: 'claude', peer: 'omp', mode: 'DELEGATE', round: 1, maxRounds: 2, cwd: '/w', task: 'x', snapshot: null, ref });
  open('ur-1', 'PR#byref-1'); open('ur-2', 'PR#byref-1'); open('ur-3', 'PR#byref-2');
  state.recordReply({ taskId: 'ur-1', from: 'omp', round: 1, payload: { body: 'done', at: Date.now() }, statusFrom: 'done', usage: { costUsd: null, inputTokens: 40000, outputTokens: 2500 }, model: 'm/x' });
  state.recordReply({ taskId: 'ur-2', from: 'omp', round: 1, payload: { body: 'done', at: Date.now() }, statusFrom: 'done', usage: { costUsd: null, inputTokens: 10000, outputTokens: 500 } });
  state.recordReply({ taskId: 'ur-3', from: 'omp', round: 1, payload: { body: 'done', at: Date.now() }, statusFrom: 'done', usage: { costUsd: 0.25, inputTokens: 5, outputTokens: 5 } });
  const run = (...args) => spawnSync(process.execPath, [MAGI, 'usage', '--by-ref', ...args], { env: process.env, encoding: 'utf8' });
  const json = JSON.parse(run('--json').stdout);
  const row = json.rows.find((r) => r.ref === 'PR#byref-1');
  assert.deepEqual([row.cards, row.inputTokens, row.outputTokens, row.tokens], [2, 50000, 3000, 53000]);
  const table = run().stdout;
  assert.match(table, /PR#byref-1 +2 +2 +53\.0k +50\.0k +3\.0k +- /);
  assert.match(table, /PR#byref-2 .*\$0\.25/);
});
