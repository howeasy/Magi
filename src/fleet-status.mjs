// `magi fleet status`: one JSON document for a TUI, from every host in
// remotes.json. Each host answers `magi fleet report --json` (hostReport
// below: this machine's workers, queue, cooldowns, failures and Claude usage,
// read from its own ledger and never writing to it); this side runs them in
// parallel over the same ssh the relay uses, each bounded, and joins the
// answers. A host that does not answer is `reachable: false`, not an error:
// a TUI draws the others. Field names are the contract (docs/usage.md,
// "Fleet status"); `schema` moves only when one is removed or changes meaning.
import { hostname } from 'node:os';
import { runCli, BridgeError } from './exec.mjs';
import { readRemotes, sshArgs, remoteMagiCommand } from './remote.mjs';
import { listTasks, magiHome } from './state.mjs';
import { listSlots, slotConfig } from './slots.mjs';
import { laneView, listCooldowns } from './lanes.mjs';
import { claudeUsage } from './usage.mjs';

export const FLEET_SCHEMA = 1;
export const HOST_TIMEOUT_MS = 15000;
const FAILURE_REASONS = new Set(['delivery_failed', 'timed_out', 'interrupted']);
const RECENT_FAILURES = 10;

const sec = (ms) => Math.max(0, Math.round(ms / 1000));

/**
 * This machine's report. Read only: it opens the ledger and reads (no sweep,
 * no reaping, no pruning of dead workers' rows), so it can be run against a
 * host that is doing work, as often as a TUI likes.
 */
export function hostReport({ now = Date.now(), failureHours = 24 } = {}) {
  const tasks = listTasks();
  const byId = new Map(tasks.map((t) => [t.taskId, t]));
  const slots = listSlots();
  const detail = (e) => {
    const card = byId.get(e.taskId);
    const round = card?.rounds.find((r) => r.round === e.round);
    return {
      taskId: e.taskId, round: e.round, harness: e.harness ?? card?.peer ?? null, mode: card?.mode ?? null,
      lane: e.lane ?? round?.lane?.name ?? null, model: round?.model ?? e.model ?? round?.lane?.model ?? null, ref: card?.ref ?? e.ref ?? null,
      cwd: card?.cwd ?? null, orchestrator: card?.orchestrator ?? null,
    };
  };
  const workers = slots.running.map((e) => ({ ...detail(e), state: 'running', ageSec: sec(now - (e.startedAt ?? e.queuedAt)), pools: e.pools, pid: e.pid }));
  const queued = slots.queued.map((e, i) => ({ ...detail(e), state: 'queued', ageSec: sec(now - e.queuedAt), position: i + 1, pools: e.pools }));

  const since = now - failureHours * 3600_000;
  const byReason = {};
  const recent = [];
  for (const t of tasks) {
    for (const r of t.rounds) {
      if (!r.closedAt || r.closedAt < since) continue;
      const stale = r.closeCode === 'STALE';
      if (!FAILURE_REASONS.has(r.closeReason) && !stale) continue;
      const key = r.closeCode ?? r.closeReason;
      byReason[key] = (byReason[key] ?? 0) + 1;
      recent.push({ taskId: t.taskId, round: r.round, code: key, reason: r.closeReason, at: r.closedAt, ref: t.ref ?? null, lane: r.lane?.name ?? null, model: r.model ?? r.lane?.model ?? null, detail: r.closeDetail ?? null });
    }
  }
  recent.sort((a, b) => b.at - a.at);

  let lanes = [];
  let lanesError = null;
  try { lanes = laneView(now); } catch (e) { lanesError = e.code ?? 'BAD_CONFIG'; }
  const config = slotConfig();
  const count = (pool) => slots.running.filter((e) => e.pools.includes(pool)).length;
  const usage = claudeUsage();
  return {
    schema: FLEET_SCHEMA,
    host: hostname(),
    home: magiHome(),
    observedAt: now,
    limits: { background: config.background, worker: config.worker, queueDepth: config.queueDepth },
    inFlight: { background: count('background'), worker: count('worker'), total: workers.length },
    workers,
    queued,
    lanes,
    ...(lanesError ? { lanesError } : {}),
    cooldowns: listCooldowns(now).map((c) => ({ key: c.key, harness: c.harness, model: c.model, until: c.until, source: c.source, reason: c.reason })),
    failures: { windowHours: failureHours, total: recent.length, byReason, recent: recent.slice(0, RECENT_FAILURES) },
    usage: { claude: usage ? { windows: usage.windows, at: usage.at } : null },
  };
}

// One ssh call, as the relay makes them. Exit 255 is ssh's own failure; an old
// Magi without `fleet report` answers with its usage and exit 2.
async function askHost(remote, { timeoutMs, run }) {
  const command = remoteMagiCommand(remote, ['fleet', 'report', '--json', ...(remote.home ? ['--home', remote.home] : [])]);
  let res;
  try {
    res = await run('ssh', sshArgs(remote, command), { timeoutMs });
  } catch (e) {
    return { host: remote.name, reachable: false, error: e.code === 'TIMEOUT' ? 'TIMEOUT' : e.code ?? 'REMOTE_FAILED', message: e.code === 'TIMEOUT' ? `no answer within ${Math.round(timeoutMs / 1000)} s` : String(e.message).slice(0, 300) };
  }
  if (res.exitCode === 255) return { host: remote.name, reachable: false, error: 'REMOTE_UNREACHABLE', message: String(res.stderr).trim().split('\n').at(-1)?.slice(0, 300) || 'ssh could not connect' };
  let report;
  try { report = JSON.parse(res.stdout.trim().split('\n').filter(Boolean).at(-1) ?? ''); } catch { report = null; }
  if (res.exitCode !== 0 || !report || report.schema == null) {
    const unsupported = res.exitCode === 2 || /magi - peer collaboration/.test(res.stdout);
    return { host: remote.name, reachable: true, error: unsupported ? 'REMOTE_UNSUPPORTED' : 'REPORT_FAILED', message: unsupported ? `${remote.name}'s Magi has no \`fleet report\`; bring it to this version (magi deploy-check shows the drift)` : (String(res.stderr).trim().slice(0, 300) || `exit ${res.exitCode}`) };
  }
  const { schema, host, ...rest } = report;
  return { host: remote.name, reachable: true, error: null, hostname: host, schema, ...rest };
}

/**
 * The fleet document. `hosts`: names to ask (default: every remote). `local`:
 * include this machine as the host "local". Never throws for one host's trouble.
 */
export async function fleetStatus({ hosts = null, local = false, timeoutMs = Number(process.env.MAGI_FLEET_TIMEOUT_MS) || HOST_TIMEOUT_MS, run = runCli, now = Date.now() } = {}) {
  const all = readRemotes();
  const names = hosts ?? Object.keys(all);
  const unknown = names.filter((n) => !all[n]);
  if (unknown.length) throw new BridgeError('UNKNOWN_HOST', `No remote named ${unknown.map((n) => `"${n}"`).join(', ')} in remotes.json${Object.keys(all).length ? `; configured: ${Object.keys(all).join(', ')}` : ''}.`);
  const answers = await Promise.all(names.map((n) => askHost(all[n], { timeoutMs, run })));
  if (local) { const { schema, host, ...rest } = hostReport({ now }); answers.unshift({ host: 'local', reachable: true, error: null, hostname: host, schema, ...rest }); }
  const up = answers.filter((h) => h.reachable && !h.error);
  return {
    schema: FLEET_SCHEMA,
    generatedAt: now,
    hosts: answers,
    summary: {
      hosts: answers.length,
      reachable: answers.filter((h) => h.reachable).length,
      unreachable: answers.filter((h) => !h.reachable).length,
      workers: up.reduce((n, h) => n + h.workers.length, 0),
      queued: up.reduce((n, h) => n + h.queued.length, 0),
      cooling: up.reduce((n, h) => n + h.cooldowns.length, 0),
    },
  };
}

const ago = (s) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`);

/** The same document as text, for a person. */
export function renderFleet(doc) {
  const out = [];
  for (const h of doc.hosts) {
    if (!h.reachable) { out.push(`${h.host.padEnd(10)} UNREACHABLE  ${h.message ?? h.error}`); continue; }
    if (h.error) { out.push(`${h.host.padEnd(10)} ${h.error}  ${h.message}`); continue; }
    const claude = h.usage?.claude?.windows?.map((w) => `${w.label} ${w.usedPercent != null ? `${Math.round(w.usedPercent)}%` : '?'}`).join(' ') ?? 'no claude usage';
    out.push(`${h.host.padEnd(10)} ${h.inFlight.total} running, ${h.queued.length} queued (worker ${h.inFlight.worker}/${h.limits.worker}), ${h.cooldowns.length} cooling, ${h.failures.total} failed in ${h.failures.windowHours}h  [${claude}]`);
    for (const w of h.workers) out.push(`  running  ${w.taskId} r${w.round}  ${w.lane ?? w.harness ?? '-'} ${w.model ?? ''}  ${w.ref ?? ''}  ${ago(w.ageSec)}`.trimEnd());
    for (const q of h.queued) out.push(`  queued   ${q.taskId} r${q.round}  ${q.lane ?? q.harness ?? '-'}  ${q.ref ?? ''}  waiting ${ago(q.ageSec)}`.trimEnd());
    for (const c of h.cooldowns) out.push(`  cooling  ${c.key} until ${new Date(c.until).toISOString().slice(0, 16)}Z`);
    for (const [code, n] of Object.entries(h.failures.byReason)) out.push(`  failed   ${code} x${n}`);
  }
  out.push(`${doc.summary.reachable}/${doc.summary.hosts} hosts reachable, ${doc.summary.workers} running, ${doc.summary.queued} queued`);
  return out.join('\n');
}
