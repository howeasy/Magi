// What an agent is told to do next when a run ends badly: for a spent limit the obvious move
// (send it again) fails again, so neither the tool error nor the PEER NOTE may suggest it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { makeWorkspace, textOf } from './helpers/harness.mjs';
import { makeEngine, toolError } from '../src/peer.mjs';
import { BridgeError } from '../src/exec.mjs';

test('each run-failure code names its own next step in the tool error', () => {
  const next = (code) => /Next: (.*)/s.exec(textOf(toolError(new BridgeError(code, 'because'))))?.[1] ?? '';
  assert.match(next('QUOTA_SPENT'), /another lane or model, or wait for the reset time/);
  assert.match(next('LANE_COOLING'), /Nothing was sent.*kind:"lanes"/);
  assert.match(next('INTERRUPTED'), /git status, git diff/);
  assert.match(next('QUEUE_TIMEOUT'), /Nothing ran/);
  assert.match(next('BACKGROUND_LIMIT'), /PEER REPLY of an earlier card/);
  for (const code of ['QUOTA_SPENT', 'LANE_COOLING']) assert.doesNotMatch(next(code), /send (it|the request) again/i, code);
});

async function failedNote(code) {
  const ws = makeWorkspace('failure advice');
  const notes = [];
  const session = `ctl-${randomUUID().slice(0, 8)}`;
  const engine = makeEngine({
    orchestrator: 'claude', peerName: 'omp', replyTool: 'claude_peer',
    resolveOrigin: async () => ({ target: { agent: 'claude', id: session }, replyTo: null, identityVerified: true }),
    pickDelivery: async () => ({ mode: 'headless' }),
    deliverHeadless: async () => { throw new BridgeError(code, 'the provider said no'); },
    deliverReply: async (o) => { notes.push(o.text); return { via: 'test', deliveryStatus: 'received' }; },
  });
  const res = await engine.handleRequest({ task: 'x', mode: 'DELEGATE', allowWrites: true, delivery: 'headless', workingDirectory: ws, wait: false });
  assert.equal(res.isError, undefined, textOf(res));
  const end = Date.now() + 5000;
  while (!notes.length && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return notes[0] ?? '';
}

test('the PEER NOTE for a background run that hit a spent limit does not tell the agent to send it again', async () => {
  const note = await failedNote('QUOTA_SPENT');
  assert.match(note, /PEER NOTE/);
  assert.match(note, /QUOTA_SPENT: the provider said no/);
  assert.match(note, /another lane or model, or wait for the reset time/);
  assert.doesNotMatch(note, /Send the request again/);
});

test('a failed worker is continued, not started over', async () => {
  const note = await failedNote('PEER_FAILED');
  assert.match(note, /Continue on this taskId to resume the worker/);
});
