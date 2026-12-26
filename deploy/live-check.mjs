#!/usr/bin/env node
// Live checks of the fleet worker layer on THIS host, run after a deploy: real Magi servers over
// stdio, real omp workers, an isolated MAGI_HOME and a throwaway git worktree, both removed at the
// end. The production ledger, slots and cooldowns are not touched. Each omp run costs a few
// thousand tokens (LIVE_CHECK_MODEL).
//
//   node deploy/live-check.mjs A      two servers, one host, the slot limit and the queue
//   node deploy/live-check.mjs B      a spent usage limit, forced by a shim, and lane failover
//   node deploy/live-check.mjs C      kill -9 and SIGTERM mid-run: INTERRUPTED, the hook, no orphans
//   node deploy/live-check.mjs all    A, B and C (about 90 seconds)
//
// C runs the worker under deploy/magi-bwrap-wrapper.mjs, so it needs bwrap. Run it on an idle host:
// it looks for its worker by the throwaway worktree's path. Exit status 1 when any check fails.
// LIVE_CHECK_MODEL (default opencode-go/deepseek-v4.1-flash), LIVE_CHECK_JOBS (where the throwaway
// worktrees go; default ~/.cache), LIVE_CHECK_KEEP=1 (keep them), OMP_BIN.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync, chmodSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir, homedir, hostname } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAGI = join(ROOT, 'bin', 'magi.mjs');
const WRAPPER = join(ROOT, 'deploy', 'magi-bwrap-wrapper.mjs');
const which = (name) => { try { return execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim(); } catch { return ''; } };
const OMP = process.env.OMP_BIN || which('omp') || [join(dirname(process.execPath), 'omp'), join(homedir(), '.local', 'bin', 'omp')].find((p) => existsSync(p)) || '';
const MODEL = process.env.LIVE_CHECK_MODEL || 'opencode-go/deepseek-v4.1-flash';
const JOBS = process.env.LIVE_CHECK_JOBS || join(homedir(), '.cache');
const which_ = (process.argv[2] ?? '').toUpperCase();
if (!['A', 'B', 'C', 'ALL'].includes(which_)) { console.error('usage: node deploy/live-check.mjs A|B|C|all'); process.exit(2); }
if (!OMP) { console.error('omp not found: set OMP_BIN'); process.exit(2); }

const sdk = (file) => import(pathToFileURL(join(ROOT, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client', file)).href);
const { Client } = await sdk('index.js');
const { StdioClientTransport } = await sdk('stdio.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, step = 500) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(step); }
}
const t0 = Date.now();
const results = {};
function check(name, ok, facts) {
  results[name] = ok;
  console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name} (t+${((Date.now() - t0) / 1000).toFixed(0)}s) ${JSON.stringify(facts)}`);
}

// One isolated home and worktree per check.
const made = [];
const servers = [];
let HOME_DIR;
let JOB;
function fresh() {
  const id = Math.random().toString(16).slice(2, 8);
  HOME_DIR = join(tmpdir(), `magi-live-check.${id}`);
  JOB = join(JOBS, `magi-live-check.${id}`);
  for (const dir of [HOME_DIR, JOB]) { mkdirSync(dir, { recursive: true }); made.push(dir); }
  execFileSync('git', ['init', '-q'], { cwd: JOB });
  execFileSync('git', ['-c', 'user.name=live-check', '-c', 'user.email=live-check@localhost', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: JOB });
}

const records = (ns) => {
  if (!existsSync(join(HOME_DIR, 'magi.db'))) return [];
  const db = new DatabaseSync(join(HOME_DIR, 'magi.db'), { readOnly: true });
  try { return db.prepare('SELECT value FROM records WHERE namespace=?').all(ns).map((r) => JSON.parse(r.value)); } finally { db.close(); }
};
const round1 = (ref) => records('tasks').find((t) => t.ref === ref)?.rounds?.[0];
const report = (env = {}) => JSON.parse(execFileSync(process.execPath, [MAGI, 'fleet', 'report', '--json', '--home', HOME_DIR], { encoding: 'utf8', env: { ...process.env, ...env } }));
const textOf = (r) => (r.content ?? []).map((c) => c.text ?? '').join('\n');

async function server(label, env = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAGI, 'serve', 'omp', '--as', 'claude'],
    env: { ...process.env, PATH: [dirname(OMP), dirname(process.execPath), process.env.PATH].filter(Boolean).join(':'), OMP_BIN: OMP, MAGI_HOME: HOME_DIR, MAGI_AS: 'claude', ...env },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', () => {});
  const client = new Client({ name: label, version: '0' });
  await client.connect(transport);
  const s = { label, client, pid: transport.pid };
  servers.push(s);
  return s;
}
const ask = (s, args) => s.client.callTool({ name: 'omp_peer', arguments: { delivery: 'headless', workingDirectory: JOB, ...args } }, undefined, { timeout: 600000 });

// What is running for the throwaway worktree: every process whose command line names it (the
// wrapper's bwrap, omp) and everything below those. bwrap's user namespace hides /proc/<pid>/cwd,
// so the process table is read with ps.
function inJob() {
  const table = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }).split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] }));
  const mine = new Set(table.filter((p) => p.cmd.includes(JOB) && p.pid !== process.pid && !p.cmd.startsWith('ps ')).map((p) => p.pid));
  for (let grew = true; grew;) { grew = false; for (const p of table) if (!mine.has(p.pid) && mine.has(p.ppid)) { mine.add(p.pid); grew = true; } }
  return table.filter((p) => mine.has(p.pid)).map((p) => ({ pid: p.pid, cmd: p.cmd.slice(0, 90) }));
}
const workerUp = () => inJob().some((p) => /omp --mode rpc/.test(p.cmd));
const killJob = () => { for (const p of inJob()) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } } };

async function checkA() {
  fresh();
  const env = { MAGI_MAX_WORKERS: '2', MAGI_QUEUE_DEPTH: '1', MAGI_QUEUE_POLL_MS: '500' };
  const a = await server('A', env);
  const b = await server('B', env);
  const send = (s, ref) => ask(s, { task: `Create a file named ${ref}.txt containing the word hi, then reply DONE.`, mode: 'DELEGATE', allowWrites: true, wait: false, ref });
  const r1 = await send(a, 'A1');
  const r2 = await send(b, 'A2');
  const r3 = await send(a, 'A3');
  const r4 = await send(b, 'A4');
  const receipts = [r1, r2, r3].map((r) => r.structuredContent?.deliveryStatus);
  let maxRunning = 0;
  let maxQueued = 0;
  let mid = null;
  const done = await until(() => {
    const rep = report(env);
    maxRunning = Math.max(maxRunning, rep.inFlight.worker);
    maxQueued = Math.max(maxQueued, rep.queued.length);
    if (!mid && rep.queued.length && rep.workers.length) mid = { running: rep.workers.map((w) => w.ref), queued: rep.queued.map((w) => [w.ref, w.position]) };
    return ['A1', 'A2', 'A3'].every((ref) => round1(ref)?.replied);
  }, 240000, 1000);
  const left = report(env).inFlight.total;
  check('A two servers, one host: the slot limit and the queue',
    receipts.join() === 'running,running,queued' && r4.isError === true && /BACKGROUND_LIMIT/.test(textOf(r4)) && maxRunning <= 2 && maxQueued === 1 && Boolean(done) && left === 0,
    { receipts, fourth: textOf(r4).slice(0, 140), maxRunning, maxQueued, midFlight: mid, allReplied: Boolean(done), slotsLeft: left });
}

async function checkB() {
  fresh();
  const shim = join(HOME_DIR, 'bin', 'omp');
  mkdirSync(dirname(shim), { recursive: true });
  writeFileSync(shim, `#!/bin/sh\ncase "$*" in *test-spent/model*) echo "429 usage limit reached (monthly, resets in 9d 14h) retry-after-ms=829011000" >&2; exit 1;; esac\nexec ${JSON.stringify(OMP)} "$@"\n`);
  chmodSync(shim, 0o755);
  writeFileSync(join(HOME_DIR, 'lanes.json'), JSON.stringify({ lanes: { spent: { harness: 'omp', model: 'test-spent/model', fallback: ['real'] }, real: { harness: 'omp', model: MODEL } } }));
  const s = await server('B', { OMP_BIN: shim });
  const first = await ask(s, { task: 'Reply with the single word DONE.', mode: 'REVIEW', lane: 'spent', wait: true, ref: 'LIVE-B1' });
  const attempts = (round1('LIVE-B1')?.attempts ?? []).map((x) => `${x.lane} ${x.outcome}${x.code ? ' ' + x.code : ''}`);
  const rep = report({ OMP_BIN: shim });
  const cooling = rep.cooldowns.find((c) => c.key === 'omp|test-spent/model');
  const second = await ask(s, { task: 'Reply with the single word DONE.', mode: 'REVIEW', lane: 'spent', wait: true, ref: 'LIVE-B2' });
  const secondAttempts = round1('LIVE-B2')?.attempts ?? [];
  const laneStates = report({ OMP_BIN: shim }).lanes.map((l) => `${l.name}:${l.state}`);
  check('B a spent limit fails over, then the cooldown routes the next request straight to the fallback',
    attempts.join(' | ') === 'spent failed QUOTA_SPENT | real ok' && cooling?.source === 'parsed' && !first.isError && !second.isError
      && /took over from spent/.test(textOf(second)) && secondAttempts.length === 0 && laneStates.includes('spent:cooling'),
    { attempts, cooldown: cooling && { key: cooling.key, source: cooling.source, until: new Date(cooling.until).toISOString() }, secondTookOver: /took over from spent/.test(textOf(second)), secondAttempts: secondAttempts.length, laneStates });
}

async function checkC() {
  fresh();
  const events = join(HOME_DIR, 'hook-events.jsonl');
  const hook = join(HOME_DIR, 'hook.mjs');
  writeFileSync(hook, `import { appendFileSync } from 'node:fs'; let b = ''; process.stdin.on('data', (d) => { b += d; }).on('end', () => appendFileSync(${JSON.stringify(events)}, b.trim() + '\\n'));\n`);
  const hookEvents = () => (existsSync(events) ? readFileSync(events, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const env = { MAGI_NOTIFY_HOOK: JSON.stringify([process.execPath, hook]), MAGI_WORKER_WRAPPER: JSON.stringify([process.execPath, WRAPPER]), MAGI_MAX_WORKERS: '2' };
  const command = { task: 'Run exactly this shell command and wait for it to finish: sleep 100   Then reply DONE.', mode: 'DELEGATE', allowWrites: true, allowCommands: true, wait: false };
  await server('witness', env); // stays alive: its reaper closes what a killed server cannot
  const victim = await server('victim', env);

  await ask(victim, { ...command, ref: 'LIVE-KILL9' });
  const up = await until(workerUp, 120000);
  await sleep(15000); // past startup, inside the command
  const running = workerUp();
  const killedAt = Date.now();
  process.kill(victim.pid, 'SIGKILL');
  const closed = await until(() => (round1('LIVE-KILL9')?.closeReason === 'interrupted' ? round1('LIVE-KILL9') : null), 60000, 250);
  const closedAfter = (Date.now() - killedAt) / 1000;
  const fired = await until(() => hookEvents().find((e) => e.event === 'round_interrupted' && e.ref === 'LIVE-KILL9'), 10000, 250);
  const slots = report(env).inFlight.total;
  await sleep(2000);
  const orphans = inJob();
  killJob();
  check('C kill -9 mid-run: the reaper closes the round INTERRUPTED, the hook fires, nothing is left running',
    Boolean(up && running && closed && closedAfter <= 30 && fired && fired.code === 'INTERRUPTED' && slots === 0 && orphans.length === 0),
    { workerRanUnderWrapper: Boolean(up), runningAtKill: running, closedAfterSec: closed ? closedAfter.toFixed(1) : null, closeCode: closed?.closeCode, hook: fired && { event: fired.event, ref: fired.ref, code: fired.code, host: fired.host }, slotsLeft: slots, orphans: orphans.map((p) => p.cmd.slice(0, 50)) });

  const term = await server('term', env);
  await ask(term, { ...command, ref: 'LIVE-TERM' });
  const up2 = await until(workerUp, 120000);
  await sleep(15000);
  const termAt = Date.now();
  process.kill(term.pid, 'SIGTERM');
  const closed2 = await until(() => (round1('LIVE-TERM')?.closeReason === 'interrupted' ? round1('LIVE-TERM') : null), 30000, 250);
  const closedAfter2 = (Date.now() - termAt) / 1000;
  const fired2 = await until(() => hookEvents().find((e) => e.event === 'round_interrupted' && e.ref === 'LIVE-TERM'), 10000, 250);
  const noticed = records('notices').some((n) => /INTERRUPTED/.test(JSON.stringify(n)));
  const slots2 = report(env).inFlight.total;
  await sleep(2000);
  const orphans2 = inJob();
  killJob();
  check('C SIGTERM mid-run: the exit hook closes the round INTERRUPTED at once, files a notice, nothing is left running',
    Boolean(up2 && closed2 && closedAfter2 <= 10 && fired2 && noticed && slots2 === 0 && orphans2.length === 0),
    { closedAfterSec: closed2 ? closedAfter2.toFixed(1) : null, hook: Boolean(fired2), noticeFiled: noticed, slotsLeft: slots2, orphans: orphans2.map((p) => p.cmd.slice(0, 50)) });
}

try {
  if (which_ === 'A' || which_ === 'ALL') await checkA();
  if (which_ === 'B' || which_ === 'ALL') await checkB();
  if (which_ === 'C' || which_ === 'ALL') await checkC();
} catch (e) {
  check('live-check itself', false, { error: String(e?.stack ?? e).slice(0, 600) });
} finally {
  for (const s of servers) { try { process.kill(s.pid, 'SIGTERM'); } catch { /* gone */ } }
  await sleep(1500);
  if (process.env.LIVE_CHECK_KEEP !== '1') {
    for (const dir of made) rmSync(dir, { recursive: true, force: true });
    const sessions = join(homedir(), '.omp', 'agent', 'sessions');
    if (existsSync(sessions)) for (const name of readdirSync(sessions)) if (name.includes('magi-live-check')) rmSync(join(sessions, name), { recursive: true, force: true });
  } else console.log(`kept: ${made.join(' ')}`);
}
const failed = Object.entries(results).filter(([, ok]) => !ok).map(([name]) => name);
console.log(`SUMMARY ${hostname()}: ${Object.keys(results).length - failed.length}/${Object.keys(results).length} passed${failed.length ? '; FAILED: ' + failed.join('; ') : ''}`);
process.exit(failed.length ? 1 : 0);
