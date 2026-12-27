// Declarative lanes: a name that stands for harness, model, limits and a
// fallback order, kept in <MAGI_HOME>/lanes.json (beside remotes.json, the
// other per-host routing file) so changing where work goes is an edit on the
// host, not a code change or a model string every caller must look up.
//
//   { "lanes": { "<name>": { "harness": "omp", "model": "<selector>",
//       "allowCommands": true, "timeoutMs": 2400000, "concurrency": 2,
//       "fallback": ["<other lane>"], "onRequest": false, "note": "..." } } }
//
// The same module keeps the circuit breaker's state: a spent usage limit puts
// the provider (harness plus model) into a cooldown shared by every Magi
// server on the host, and lane planning skips a cooling lane for its fallback.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { BridgeError } from './exec.mjs';
import { magiHome, withStateLock } from './state.mjs';
import { getRecord, setRecord, removeRecord, listRecords } from './store.mjs';
import { listSlots } from './slots.mjs';
import { DEFAULT_COOLDOWN_MS, stamp } from './quota.mjs';
import { redact } from './protocol.mjs';

export const LANES_FILE = 'lanes.json';
const HARNESSES = ['omp', 'codex', 'claude'];
const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_TIMEOUT_MS = 3600000;

export function lanesPath() { return join(magiHome(), LANES_FILE); }

/**
 * The configured lanes by name ({} when there is no file). A file that is not
 * valid is BAD_CONFIG naming the lane and the field, never a partial load: a
 * misspelt fallback silently dropped would send work somewhere unintended.
 */
export function loadLanes(path = lanesPath()) {
  if (!existsSync(path)) return {};
  const bad = (why) => new BridgeError('BAD_CONFIG', `${path}: ${why}. Fix the file (docs/usage.md, "Lanes") and retry; no request was sent.`);
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { throw bad(`not valid JSON (${e.message})`); }
  const table = raw?.lanes;
  if (!table || typeof table !== 'object' || Array.isArray(table)) throw bad('needs a top-level "lanes" object');
  const lanes = {};
  for (const [name, spec] of Object.entries(table)) {
    if (!NAME_RE.test(name)) throw bad(`lane name "${name}" must be a-z, 0-9, _ or - (at most 32 characters, starting with a letter)`);
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw bad(`lane "${name}" must be an object`);
    if (!HARNESSES.includes(spec.harness)) throw bad(`lane "${name}" needs harness ${HARNESSES.join(', ')} (got ${JSON.stringify(spec.harness)})`);
    for (const [field, type] of [['model', 'string'], ['allowCommands', 'boolean'], ['onRequest', 'boolean'], ['pointer', 'boolean'], ['note', 'string']]) {
      if (spec[field] !== undefined && typeof spec[field] !== type) throw bad(`lane "${name}": ${field} must be a ${type}`);
    }
    if (spec.model !== undefined && !spec.model.trim()) throw bad(`lane "${name}": model must not be empty (omit it for the harness's own default)`);
    if (spec.timeoutMs !== undefined && !(Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0 && spec.timeoutMs <= MAX_TIMEOUT_MS)) throw bad(`lane "${name}": timeoutMs must be a positive number of at most ${MAX_TIMEOUT_MS} (60 minutes)`);
    if (spec.concurrency !== undefined && !(Number.isInteger(spec.concurrency) && spec.concurrency > 0)) throw bad(`lane "${name}": concurrency must be a positive whole number`);
    if (spec.fallback !== undefined && !(Array.isArray(spec.fallback) && spec.fallback.every((f) => typeof f === 'string'))) throw bad(`lane "${name}": fallback must be a list of lane names`);
    lanes[name] = {
      name, harness: spec.harness, model: spec.model?.trim() ?? null,
      allowCommands: spec.allowCommands, timeoutMs: spec.timeoutMs, concurrency: spec.concurrency ?? null,
      fallback: spec.fallback ?? [], onRequest: spec.onRequest === true, pointer: spec.pointer, note: spec.note ?? null,
    };
  }
  for (const lane of Object.values(lanes)) {
    for (const f of lane.fallback) {
      if (!lanes[f]) throw bad(`lane "${lane.name}": fallback "${f}" is not a lane in this file`);
      if (f === lane.name) throw bad(`lane "${lane.name}" lists itself as its fallback`);
      if (lanes[f].onRequest) throw bad(`lane "${lane.name}": fallback "${f}" is on-request only; work is never moved to it automatically. Remove it from the fallback list`);
    }
  }
  return lanes;
}

// --- cooldowns --------------------------------------------------------------
// Keyed by provider identity, not lane name: two lanes on one model share one
// quota, and a run made with `model` and no lane spends it too.

const NS = 'cooldowns';
export const cooldownKey = (harness, model) => `${harness}|${model || '*'}`;

function cooldownMs() {
  const n = Number(process.env.MAGI_QUOTA_COOLDOWN_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_COOLDOWN_MS;
}

/** Put a provider into cooldown after a spent limit. Returns the record. The later of two ends wins. */
export function coolProvider({ harness, model = null, resetsAt = null, text = '', lane = null, now = Date.now() }) {
  const key = cooldownKey(harness, model);
  return withStateLock('cooldowns', () => {
    const had = getRecord(magiHome(), NS, key);
    const until = resetsAt ?? now + cooldownMs();
    const rec = {
      key, harness, model: model || null, lane, since: had && had.until > now ? had.since : now, until: Math.max(until, had && had.until > now ? had.until : 0),
      resetsAt, source: resetsAt ? 'parsed' : 'default', reason: redact(String(text)).text.replace(/\s+/g, ' ').trim().slice(0, 240),
    };
    setRecord(magiHome(), NS, key, rec);
    return rec;
  });
}

/** The active cooldown on a provider, or null. Read only: an expired one is simply not returned. */
export function cooldownOf(harness, model = null, now = Date.now()) {
  const rec = getRecord(magiHome(), NS, cooldownKey(harness, model));
  return rec && rec.until > now ? rec : null;
}

export function listCooldowns(now = Date.now()) {
  return listRecords(magiHome(), NS).filter((r) => r?.until > now).sort((a, b) => a.until - b.until);
}

/** Lift one (by key, `harness|model`) or every cooldown: for an operator who has topped a quota up. */
export function clearCooldowns(key = null) {
  return withStateLock('cooldowns', () => {
    let n = 0;
    for (const r of listRecords(magiHome(), NS)) if (r && (!key || r.key === key)) { removeRecord(magiHome(), NS, r.key); n++; }
    return n;
  });
}

// --- planning ---------------------------------------------------------------

const toolFor = (harness) => `${harness}_peer`;

function known(lanes) {
  const names = Object.keys(lanes);
  return names.length ? `Lanes here: ${names.join(', ')} (kind:"lanes" shows their state).` : `No lanes are configured on this host (${lanesPath()}).`;
}

/** The lane named, or BAD_REQUEST naming the lanes there are, or the tool that serves it. */
export function resolveLane(name, { peer, lanes = loadLanes() } = {}) {
  const lane = lanes[name];
  if (!lane) throw new BridgeError('BAD_REQUEST', `Unknown lane "${name}". ${known(lanes)} Drop lane, or name one of them.`);
  if (peer && lane.harness !== peer) throw new BridgeError('BAD_REQUEST', `Lane "${name}" runs on ${lane.harness}; send this request to ${toolFor(lane.harness)}, not ${toolFor(peer)}.`);
  return lane;
}

/**
 * Where a request for `name` goes now: the lane itself, or the first lane of
 * its fallback chain that is not cooling, with the rest of the chain kept for a
 * failure during the run. A fallback on another harness is skipped (this tool
 * cannot run it). Every lane cooling is LANE_COOLING, carrying the earliest
 * reset, so the caller can wait or choose instead of spending a run to learn it.
 * An explicit `model` on the request wins over the lane's: the lane then only
 * lends its limits, and nothing replaces the model the caller named.
 */
export function planLane(name, { peer, model = null, now = Date.now(), lanes = loadLanes() } = {}) {
  const first = resolveLane(name, { peer, lanes });
  const cooling = (skipped) => {
    const until = Math.min(...skipped.map((s) => s.until));
    return new BridgeError('LANE_COOLING',
      `Lane "${name}"${skipped.length > 1 ? ` and its fallbacks (${skipped.slice(1).map((s) => s.lane).join(', ')})` : ''} spent ${skipped.length > 1 ? 'their' : 'its'} usage limit; the earliest resets ${stamp(until)}. Nothing was sent. Wait until then, name another lane, or run "magi lanes clear" if the quota was topped up.`,
      { resetsAt: until, lane: name, cooling: skipped });
  };
  if (model) {
    const cool = cooldownOf(first.harness, model, now);
    if (cool) throw cooling([{ lane: name, until: cool.until }]);
    return { requested: name, lane: first, rest: [], skipped: [] };
  }
  const chain = [];
  const seen = new Set();
  const walk = (lane) => {
    if (seen.has(lane.name)) return;
    seen.add(lane.name);
    if (!peer || lane.harness === peer) chain.push(lane);
    for (const f of lane.fallback) walk(lanes[f]);
  };
  walk(first);
  const skipped = [];
  for (let i = 0; i < chain.length; i++) {
    const cool = cooldownOf(chain[i].harness, chain[i].model, now);
    if (cool) { skipped.push({ lane: chain[i].name, until: cool.until }); continue; }
    return { requested: name, lane: chain[i], rest: chain.slice(i + 1), skipped };
  }
  throw cooling(skipped);
}

/**
 * Every lane as `kind:"lanes"` and `magi lanes` show it: its state, and what
 * is running or queued on it host-wide (from the slots every server shares).
 */
export function laneView(now = Date.now(), lanes = loadLanes()) {
  const slots = listSlots();
  return Object.values(lanes).map((lane) => {
    const cool = cooldownOf(lane.harness, lane.model, now);
    const mine = (e) => e.pools.includes(`lane:${lane.name}`);
    return {
      name: lane.name, harness: lane.harness, tool: toolFor(lane.harness), model: lane.model, onRequest: lane.onRequest,
      allowCommands: lane.allowCommands ?? null, pointer: lane.pointer ?? null, timeoutMs: lane.timeoutMs ?? null, concurrency: lane.concurrency, fallback: lane.fallback,
      state: cool ? 'cooling' : 'ok', coolingUntil: cool?.until ?? null,
      stateText: cool ? `cooling until ${stamp(cool.until)}` : 'ok',
      inFlight: slots.running.filter(mine).length, queued: slots.queued.filter(mine).length,
      ...(lane.note ? { note: lane.note } : {}),
    };
  });
}
