// The faults the 2026-12-26 retro found, each held by the smallest check that
// fails without its fix (docs/retro-2026-12-26.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeWorkspace, initGitRepo, textOf, ROOT, isWin } from './helpers/harness.mjs';
import { codexWorkerThreads } from '../src/codex-history.mjs';
import { headlessCodexArgs, codexAppServerSession } from '../src/codex-launch.mjs';
import { ompRpcSession, parseOmpJsonl, ompModelSubstitution } from '../src/omp-launch.mjs';
import { ompSessionFile } from '../src/omp-sessions.mjs';
import { claudeStreamSession, BridgeError } from '../src/exec.mjs';
import { looksLikeSpentLimit } from '../src/quota.mjs';
import { repoSnapshot, composeRequest } from '../src/protocol.mjs';
import { loadProjects, projectDefaults, projectsPath } from '../src/projects.mjs';
import { readLines, listFiles, search, gitRead } from '../src/worker-files.mjs';
import { admit, moveToFront, queueRows, release, poolsFor } from '../src/slots.mjs';
import { isRemoteFolder } from '../src/remote.mjs';
import { makeEngine } from '../src/peer.mjs';

const tick = () => new Promise((r) => setImmediate(r));
const said = (text, stopReason, more = {}) => ({ type: 'message_end', message: { role: 'assistant', content: text ? [{ type: 'text', text }] : [], stopReason, ...more } });

// --- omp: a model call that failed and was retried ---------------------------

function ompRun(frames, launch) {
  const sent = [];
  const s = ompRpcSession({ send: async (m) => { sent.push(m); }, finish: () => {}, receipt: () => {} }, launch);
  s.start('go');
  s.line({ type: 'ready' });
  for (const f of frames) s.line(f);
  s.line({ type: 'prompt_result', id: sent.find((m) => m.type === 'prompt').id, status: 'completed', sessionSettled: true });
  assert.equal(s.finished, true);
  return s.result();
}

test('omp: a run that recovered from a dropped connection is an answer, not a failure', () => {
  const r = ompRun([said('', 'error', { errorMessage: 'ECONNRESET' }), said('STATUS: RESOLVED', 'stop')]);
  assert.deepEqual([r.message, r.errors], ['STATUS: RESOLVED', []]);
  const dead = parseOmpJsonl([said('done?', 'stop'), said('', 'error', { errorMessage: 'ECONNRESET' })].map((e) => JSON.stringify(e)).join('\n'));
  assert.deepEqual(dead.errors, ['ECONNRESET'], 'one that ended on the failure still failed');
});

test('omp: an answer cut in half by the failure comes back whole; a new message is not glued to it', () => {
  const cut = said('Evidence: page.tsx:158', 'error', { errorMessage: 'stream closed before a finish_reason' });
  assert.equal(ompRun([cut, said('0-1581 parses', 'stop')]).message, 'Evidence: page.tsx:1580-1581 parses');
  assert.equal(ompRun([cut, said('Evidence: page.tsx:1580 again', 'stop')]).message, 'Evidence: page.tsx:1580 again', 'begun again from the top');
  assert.equal(ompRun([cut, { type: 'message_end', message: { role: 'user', content: 'a note' } }, said('Second', 'stop')]).message, 'Second');
});

test('omp: the model reported is the one that answered, and a fallback is named', () => {
  const on = (model, asked) => ompRun([said('ok', 'stop', { provider: 'p', model })], { model: asked });
  assert.equal(on('m1', 'p/m1:high').modelNote, undefined, 'a thinking level is not a different model');
  assert.equal(on('m1', undefined).model, 'p/m1');
  assert.match(on('m2', 'p/m1').modelNote, /asked for p\/m1, but omp answered on p\/m2/);
  assert.match(ompModelSubstitution('Warning: Default model a/b:high is unavailable (no key). Using c/d.\n'), /a\/b:high was unavailable, so it started on c\/d$/);
});

test('omp: a worker session is found by its id', () => {
  const root = join(makeWorkspace('omp sessions'), 'sessions');
  mkdirSync(join(root, '--x--'), { recursive: true });
  writeFileSync(join(root, '--x--', '2026-01-01T00-00-00-000Z_abcd1234-ef.jsonl'), '{}\n');
  assert.match(ompSessionFile('abcd1234-ef', root), /abcd1234-ef\.jsonl$/);
  assert.equal(ompSessionFile('../abcd1234', root), null);
});

// --- Claude: work that outlives the turn -------------------------------------

function claudeRun() {
  const sent = []; const receipts = []; let finished = 0;
  const s = claudeStreamSession({ send: async (m) => { sent.push(m); }, finish: () => { finished++; }, receipt: (id, st) => receipts.push([id, st]) });
  s.start('go');
  const tasks = (...types) => s.line({ type: 'system', subtype: 'background_tasks_changed', tasks: types.map((task_type, i) => ({ task_id: String(i), task_type })) });
  return { s, sent, receipts, tasks, done: () => finished, request: sent[0].uuid };
}

test('claude: a run is not over while its subagent works, and the later result is the answer', () => {
  const c = claudeRun();
  c.tasks('local_agent');
  c.s.line({ type: 'result', result: 'launched in the background', user_message_uuids: [c.request] });
  assert.equal(c.done(), 0);
  c.tasks();
  c.s.line({ type: 'system', subtype: 'init' });
  c.s.line({ type: 'result', result: 'the real answer', origin: { kind: 'task-notification' } });
  assert.equal(c.done(), 1);
  assert.equal(c.s.result().message, 'the real answer');
});

test('claude: a background shell neither holds the run nor replaces its answer', () => {
  const c = claudeRun();
  c.tasks('local_bash');
  c.s.line({ type: 'result', result: 'FIRST', user_message_uuids: [c.request] });
  assert.equal(c.done(), 1);
  c.tasks();
  c.s.line({ type: 'result', result: 'SECOND', origin: { kind: 'task-notification' } });
  assert.equal(c.s.result().message, 'FIRST');
});

test('claude: a note is queued when it arrives and read when the model takes it, once', () => {
  const c = claudeRun();
  const { id } = c.s.note('also this');
  for (const ev of [{ type: 'command_lifecycle', command_uuid: id, state: 'queued' }, { type: 'command_lifecycle', command_uuid: id, state: 'started' }, { type: 'user', uuid: id },
    { type: 'result', result: 'ok', user_message_uuids: [c.request, id] }]) c.s.line(ev);
  assert.deepEqual(c.receipts, [[id, 'queued_unread'], [id, 'received_mid_turn']]);
  assert.equal(c.done(), 1);
});

// --- Codex -------------------------------------------------------------------

test('codex: a worker gets none of the user\'s connectors, and no shell when commands are withheld', () => {
  const home = makeWorkspace('codex config');
  writeFileSync(join(home, 'config.toml'), '[mcp_servers.pay]\ncommand="x"\n[mcp_servers.pay.env]\nA="1"\n[mcp_servers."quoted-one"]\nurl="y"\n[mcp_servers.magi]\ncommand="z"\n');
  const before = [process.env.CODEX_HOME, process.env.MAGI_CODEX_KEEP_MCP];
  try {
    process.env.CODEX_HOME = home;
    delete process.env.MAGI_CODEX_KEEP_MCP;
    const plain = headlessCodexArgs().join(' ');
    for (const n of ['pay', 'quoted-one', 'magi']) assert.match(plain, new RegExp(`mcp_servers\\.${n}\\.enabled=false`));
    assert.match(plain, /features\.apps=false.*features\.plugins=false/);
    assert.doesNotMatch(plain, /shell_tool/);
    process.env.MAGI_CODEX_KEEP_MCP = 'pay, magi, apps';
    const kept = headlessCodexArgs().join(' ');
    assert.doesNotMatch(kept, /pay\.enabled|features\.apps/);
    assert.match(kept, /mcp_servers\.magi\.enabled=false/, 'the bridge is never kept');
    const withheld = headlessCodexArgs({ withholdCommands: true }).join(' ');
    assert.match(withheld, /pay\.enabled=false/, 'a kept REPL server would be a way to run commands');
    assert.match(withheld, /features\.shell_tool=false.*features\.unified_exec=false.*mcp_servers\.magi_files\.args=\[".*bin\/magi\.mjs","worker-files"\]/);
  } finally {
    for (const [k, v] of [['CODEX_HOME', before[0]], ['MAGI_CODEX_KEEP_MCP', before[1]]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test('codex: worker threads are told apart by thread_source, which thread/list leaves out', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const home = makeWorkspace('codex threads');
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.exec("create table threads (id text, source text, thread_source text); insert into threads values ('worker','vscode','exec'),('person','vscode',null)");
  db.close();
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try { assert.deepEqual([...await codexWorkerThreads()], ['worker']); }
  finally { if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before; }
});

test('codex: a failed turn is named by codexErrorInfo, a dropped stream by its retries', async () => {
  const kindOf = async (info, retried) => {
    const sent = [];
    const s = codexAppServerSession({ send: async (m) => { sent.push(m); }, finish: () => {}, receipt: () => {} }, { cwd: '/r' });
    const answer = async (method, result) => { await tick(); s.line({ id: sent.find((m) => m.method === method).id, result }); await tick(); };
    s.start('go');
    await answer('initialize', {});
    await answer('thread/start', { thread: { id: 't' } });
    await answer('turn/start', { turn: { id: 'u' } });
    if (retried) s.line({ method: 'error', params: { threadId: 't', willRetry: true, error: { message: 'x', codexErrorInfo: retried } } });
    s.line({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'failed', error: { message: 'boom', codexErrorInfo: info } } } });
    s.close();
    return s.result().kind ?? null;
  };
  assert.equal(await kindOf('usageLimitExceeded'), 'spent');
  assert.equal(await kindOf('serverOverloaded'), 'capacity');
  assert.equal(await kindOf('other', { responseStreamDisconnected: { httpStatusCode: null } }), 'dropped');
  assert.equal(await kindOf('modelNotFound', { responseStreamDisconnected: {} }), null, 'a named cause outranks an earlier retry');
});

test('an account out of credit is a spent limit', () => {
  for (const s of ['402 This request requires more credits, or fewer max_tokens', 'Your monthly limit is used up']) assert.ok(looksLikeSpentLimit(s), s);
});

// --- the read-only file server -----------------------------------------------

test('worker files: reads, lists, searches and asks git, and nothing it accepts runs a program', async () => {
  const dir = initGitRepo(makeWorkspace('worker files'));
  writeFileSync(join(dir, 'new.txt'), 'alpha\nbeta needle\n');
  assert.match(JSON.stringify(readLines({ path: 'new.txt', offset: 2 }, dir)), /beta needle/);
  assert.match(JSON.stringify(listFiles({ glob: '*.txt' }, dir)), /new\.txt/);
  assert.match(JSON.stringify(await search({ pattern: 'needle' }, dir)), /new\.txt/);
  assert.match(JSON.stringify(await gitRead({ command: 'log', args: ['-1', '--oneline'] }, dir)), /[0-9a-f]{7}/);
  assert.ok(await gitRead({ command: 'diff', args: ['HEAD~1..HEAD'] }, dir));
  for (const [command, args] of [['commit', ['-m', 'x']], ['diff', ['--output=stolen']], ['diff', ['--ext-diff']], ['log', ['--exec=x']], ['show', ['--textconv']]]) {
    await assert.rejects(async () => gitRead({ command, args }, dir), undefined, `${command} ${args}`);
  }
  assert.equal(existsSync(join(dir, 'stolen')), false);
});

// --- snapshots ---------------------------------------------------------------

const looseObjects = (dir) => Number(/count: (\d+)/.exec(execFileSync('git', ['count-objects', '-v'], { cwd: dir, encoding: 'utf8' }))[1]);

test('a snapshot leaves nothing in the repository\'s object store, or in temp', async () => {
  const dir = initGitRepo(makeWorkspace('snapshot store'));
  writeFileSync(join(dir, 'big.bin'), 'x'.repeat(100_000));
  const before = looseObjects(dir);
  const s = await repoSnapshot(dir, 'worktree');
  assert.match(s.treeSha, /^[0-9a-f]{40}$/);
  assert.equal(looseObjects(dir), before);
  assert.deepEqual(readdirSync(tmpdir()).filter((n) => n.startsWith('magi-index-')), []);
});

test('a snapshot out of time says so and still returns', async () => {
  const dir = initGitRepo(makeWorkspace('snapshot time'));
  process.env.MAGI_SNAPSHOT_MS = '1';
  try {
    const s = await repoSnapshot(dir, 'HEAD~1..HEAD');
    assert.equal(s.treeSha, null);
    assert.match(s.note, /ran out of time.*the diff is not pinned/);
  } finally { delete process.env.MAGI_SNAPSHOT_MS; }
});

// --- project defaults --------------------------------------------------------

test('projects.json: the nearest folder that sets a field wins, "*" is last, and a bad file refuses', () => {
  const root = makeWorkspace('projects');
  const inner = join(root, 'app');
  const projects = { '*': { brief: 'everywhere' }, [root]: { allowCommands: false, models: { omp: 'a/b', 'omp:REVIEW': 'c/d' } }, [inner]: { brief: 'inner' } };
  const at = (cwd, mode = 'DELEGATE', peer = 'omp') => projectDefaults(cwd, { peer, mode, projects });
  assert.deepEqual(at(join(inner, 'src')), { brief: 'inner', allowCommands: false, model: 'a/b' });
  assert.equal(at(root, 'REVIEW').model, 'c/d');
  assert.equal(at(root, 'REVIEW', 'codex').model, undefined);
  assert.deepEqual(at(`${root}-other`), { brief: 'everywhere', allowCommands: undefined, model: undefined }, 'a sibling is not inside');
  const write = (o) => writeFileSync(projectsPath(), typeof o === 'string' ? o : JSON.stringify({ projects: o }));
  for (const [bad, why] of [['{', /not valid JSON/], [{ [root]: { breif: 'x' } }, /unknown field "breif"/], [{ [root]: { allowCommands: true } }, /can only be false/], [{ [root]: { models: { 'omp:NOPE': 'x' } } }, /models key/], [{ relative: {} }, /absolute folder/]]) {
    write(bad);
    assert.throws(() => loadProjects(), (e) => e.code === 'BAD_CONFIG' && why.test(e.message), String(why));
  }
  execFileSync(process.execPath, ['-e', `require('fs').rmSync(${JSON.stringify(projectsPath())})`]);
});

function engineWith(deliverHeadless, more = {}) {
  const session = `ctl-${randomUUID().slice(0, 8)}`;
  return makeEngine({
    orchestrator: 'claude', peerName: 'omp', replyTool: 'claude_peer',
    resolveOrigin: async () => ({ target: { agent: 'claude', id: session }, replyTo: null, identityVerified: true }),
    pickDelivery: async () => ({ mode: 'headless' }), deliverHeadless, deliverReply: async () => ({ via: 'test', deliveryStatus: 'received' }), ...more,
  });
}

test('a project\'s rules reach the worker, its commands are withheld, and asking for them is refused', async () => {
  const ws = makeWorkspace('project engine');
  writeFileSync(projectsPath(), JSON.stringify({ projects: { [ws]: { brief: 'Run no builds here.', allowCommands: false, models: { omp: 'p/m' } } } }));
  try {
    const runs = [];
    const engine = engineWith(async (o) => { runs.push(o); return { inlineReply: 'STATUS: RESOLVED', via: 'headless', threadId: 'w1', model: 'p/m' }; });
    const ask = (more) => engine.handleRequest({ task: 'x', mode: 'DELEGATE', allowWrites: true, workingDirectory: ws, wait: true, ...more });
    const res = await ask({});
    assert.match(runs[0].text, /PROJECT RULES[\s\S]*Run no builds here\./);
    assert.deepEqual([runs[0].withholdCommands, runs[0].allowCommands, runs[0].model], [true, false, 'p/m']);
    assert.match(textOf(res), /Answered on p\/m/);
    assert.match(textOf(await ask({ allowCommands: true })), /BAD_REQUEST: The operator allows no shell commands/);
    await ask({ model: 'q/n' });
    assert.equal(runs[1].model, 'q/n', 'the caller\'s own model wins');
  } finally { writeFileSync(projectsPath(), '{"projects":{}}'); }
});

test('allowCommands:false stays with the card', async () => {
  const runs = [];
  const engine = engineWith(async (o) => { runs.push(o); return { inlineReply: 'ok', via: 'headless', threadId: 'w2' }; });
  const base = { task: 'x', mode: 'DELEGATE', allowWrites: true, workingDirectory: makeWorkspace('withheld'), wait: true };
  const first = await engine.handleRequest({ ...base, allowCommands: false });
  const { taskId } = first.structuredContent;
  await engine.handleRequest({ ...base, taskId });
  assert.deepEqual(runs.map((r) => r.withholdCommands), [true, true]);
});

test('commands withdrawn from a card that had them do not come back', async () => {
  const runs = [];
  const engine = engineWith(async (o) => { runs.push(o); return { inlineReply: 'ok', via: 'headless', threadId: 'w3' }; });
  const base = { task: 'x', mode: 'DELEGATE', allowWrites: true, workingDirectory: makeWorkspace('withdrawn'), wait: true, maxRounds: 4 };
  process.env.MAGI_WORKER_WRAPPER = JSON.stringify([process.execPath]);
  try {
    const { taskId } = (await engine.handleRequest({ ...base, allowCommands: true })).structuredContent;
    await engine.handleRequest({ ...base, taskId, allowCommands: false });
    await engine.handleRequest({ ...base, taskId });
  } finally { delete process.env.MAGI_WORKER_WRAPPER; }
  assert.deepEqual(runs.map((r) => [r.allowCommands, r.withholdCommands]), [[true, false], [false, true], [false, true]]);
});

test('what ties a queued run to this machine is said, and a moved one is asked again as a remote worker without commands', async () => {
  const runs = [];
  const engine = engineWith(async (o) => { runs.push(o); if (o.moveTo) runs.moved = o.moveTo('testhost'); return { inlineReply: 'ok', via: 'headless', threadId: 'w4' }; });
  const repo = makeWorkspace('movable');
  initGitRepo(repo);
  const base = { task: 'x', mode: 'DELEGATE', allowWrites: true, workingDirectory: repo, wait: true, maxRounds: 4 };
  process.env.MAGI_WORKER_WRAPPER = JSON.stringify([process.execPath]);
  try {
    await engine.handleRequest({ ...base, allowCommands: true });
    assert.match(runs.at(-1).fixed, /granted shell commands/);
    await engine.handleRequest({ ...base, workingDirectory: makeWorkspace('no commit') });
    assert.match(runs.at(-1).fixed, /not a git repository/);

    // Commands the server granted by default do not hold it here.
    const { taskId } = (await engine.handleRequest(base)).structuredContent;
    assert.equal(runs.at(-1).allowCommands, true);
    assert.equal(runs.at(-1).fixed, null);
    assert.match(runs.moved.text, /testhost/);
    assert.notEqual(runs.moved.text, runs.at(-1).text);
    const { readTask } = await import('../src/state.mjs');
    assert.equal(readTask(taskId).peerTarget.host, 'testhost');
    assert.equal(readTask(taskId).allowCommands, false, 'or its continuation would be refused there');
  } finally { delete process.env.MAGI_WORKER_WRAPPER; }
});

test('omp: the overlay denies the shell unless commands were granted', async () => {
  const { writeAdvisorOverlay } = await import('../src/omp-advisor.mjs');
  for (const [allowCommands, want] of [[false, { approval: { bash: 'deny', eval: 'deny' } }], [true, undefined]]) {
    const o = await writeAdvisorOverlay(null, { cwd: tmpdir(), query: async () => '[]', allowCommands });
    try { assert.deepEqual(JSON.parse(readFileSync(o.path, 'utf8')).tools, want); } finally { o.cleanup(); }
  }
});

test('a receipt that was unconfirmed is written as received once the receiver has read it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { readTask, roundDeliveries } = await import('../src/state.mjs');
  const asked = [];
  const engine = engineWith(null, { pickDelivery: async () => ({ mode: 'live', target: { id: 's1', name: 'x' } }), deliverLive: async () => ({ via: 'live:x', deliveryStatus: 'unconfirmed', marker: 'm' }), laterReceipt: async (r) => { asked.push(r.marker); return asked.length > 1 ? 'received' : null; } });
  const res = await engine.handleRequest({ task: 'x', mode: 'REVIEW', workingDirectory: makeWorkspace('later'), wait: false });
  const { taskId } = res.structuredContent;
  const status = () => roundDeliveries(readTask(taskId).rounds[0]).omp?.deliveryStatus;
  assert.equal(status(), 'unconfirmed');
  t.mock.timers.tick(30_000);
  await tick();
  assert.equal(status(), 'unconfirmed');
  t.mock.timers.tick(150_000);
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(status(), 'received');
});

test('a failed worker keeps its session, and transcript with its taskId reads it', async () => {
  const read = [];
  const engine = engineWith(async (o) => { o.onSession('sess-9'); throw new BridgeError('PEER_FAILED', 'gone'); }, {
    workerTranscript: async (w) => { read.push(w.id); return [{ role: 'assistant', text: 'halfway there', at: null }]; },
  });
  const ws = makeWorkspace('transcript');
  const failed = await engine.handleRequest({ task: 'x', mode: 'DELEGATE', allowWrites: true, workingDirectory: ws, wait: true });
  assert.match(textOf(failed), /Next: Continue on this taskId/);
  const { taskId } = failed.structuredContent;
  await new Promise((r) => setTimeout(r, 50));
  const t = await engine.handleTranscript({ taskId });
  assert.deepEqual(read, ['sess-9']);
  assert.match(textOf(t), /ended PEER_FAILED[\s\S]*halfway there/);
});

// --- queue and remotes -------------------------------------------------------

test('a queued run can be moved to the front', () => {
  const pools = { [`lane:t-${randomUUID().slice(0, 6)}`]: 1 };
  const ids = ['q-run', 'q-a', 'q-b', 'q-c'];
  const keys = ids.map((taskId) => admit({ taskId, pools, queueDepth: 8 }).key);
  try {
    assert.ok(moveToFront('q-c'));
    assert.equal(moveToFront('q-run'), null, 'a running one is not queued');
    assert.deepEqual(queueRows().filter((r) => ids.includes(r.taskId)).map((r) => r.taskId), ['q-run', 'q-c', 'q-a', 'q-b']);
  } finally { for (const k of keys) release(k); }
});

test('a worker on another machine takes that machine\'s seat, not one here', () => {
  assert.deepEqual(poolsFor({ background: true, allowWrites: true, host: 'far' }, { background: 4, worker: 2, remote: 3 }), { 'host:far': 3 });
});

test('a folder that is on the remote and not here is worked in there', () => {
  assert.equal(isRemoteFolder({ shell: 'posix' }, '/srv/nowhere/app'), true);
  assert.equal(isRemoteFolder({ shell: isWin ? 'powershell' : 'posix' }, makeWorkspace('here')), false);
  const text = composeRequest({ taskId: 't', orchestrator: 'claude', peer: 'omp', mode: 'REVIEW', task: 'x', host: 'far', inPlace: true, replyVia: 'inline' }).text;
  assert.match(text, /a folder on that machine and not a copy/);
});

test('a test process without an isolated home cannot open the real ledger', () => {
  const env = { ...process.env, NODE_TEST_CONTEXT: 'child-v8', HOME: ROOT, USERPROFILE: ROOT };
  for (const k of ['MAGI_HOME', 'MAGI_TEST_HOME', 'CLAUDEX_HOME']) delete env[k];
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', "import('./src/state.mjs').then((s) => s.magiHome())"], { cwd: ROOT, env, encoding: 'utf8' });
  assert.match(r.stderr, /TEST_HOME_REQUIRED|refusing the real one/);
  assert.ok(readFileSync(join(ROOT, 'package.json'), 'utf8').includes('isolated-home.mjs'));
});
