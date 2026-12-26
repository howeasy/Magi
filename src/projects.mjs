// Standing defaults for the projects on this machine, in <MAGI_HOME>/projects.json
// (beside lanes.json and remotes.json), so a rule every request must carry is
// kept once by the operator instead of being pasted into each request by the
// agent that remembers to:
//
//   { "projects": {
//       "E:/work/app": { "brief": "Run no builds on this machine; ...",
//                        "allowCommands": false,
//                        "models": { "omp": "<selector>", "omp:REVIEW": "<selector>" } },
//       "*": { ... } } }
//
// A folder's settings cover everything under it. The nearest entry that sets a
// field wins, and "*" is under them all. Read per request: an edit is live at once.
import { readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { BridgeError } from './exec.mjs';
import { magiHome } from './state.mjs';
import { MODES } from './protocol.mjs';

const HARNESSES = ['omp', 'codex', 'claude'];
const FIELDS = ['brief', 'allowCommands', 'models'];
// Sent with every new card, so a long one is paid for every time.
const MAX_BRIEF = 4000;

export const projectsPath = () => join(magiHome(), 'projects.json');

const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const covers = (root, dir) => {
  const [r, d] = [fold(resolve(root)), fold(resolve(dir))];
  return d === r || d.startsWith(r.endsWith(sep) ? r : r + sep);
};

/**
 * Every entry, validated; {} when there is no file. A file that is not valid
 * refuses the request (BAD_CONFIG) rather than sending it without its rules.
 */
export function loadProjects(path = projectsPath()) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new BridgeError('BAD_CONFIG', `${path} could not be read (${e.code}). Fix it and retry; no request was sent.`);
  }
  const bad = (why) => new BridgeError('BAD_CONFIG', `${path}: ${why}. Fix the file (docs/usage.md, "Project defaults") and retry; no request was sent.`);
  let raw;
  try { raw = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { throw bad(`not valid JSON (${e.message})`); }
  const isTable = (t) => t && typeof t === 'object' && !Array.isArray(t);
  if (!isTable(raw?.projects)) throw bad('needs a top-level "projects" object');
  for (const [dir, p] of Object.entries(raw.projects)) {
    if (!isTable(p)) throw bad(`"${dir}" must be an object`);
    if (dir !== '*' && resolve(dir) !== resolve('/', dir)) throw bad(`"${dir}" must be an absolute folder, or "*"`);
    for (const field of Object.keys(p)) if (!FIELDS.includes(field)) throw bad(`"${dir}" has an unknown field "${field}" (known: ${FIELDS.join(', ')})`);
    if (p.brief !== undefined && (typeof p.brief !== 'string' || !p.brief.trim() || p.brief.length > MAX_BRIEF)) throw bad(`"${dir}": brief must be text of at most ${MAX_BRIEF} characters`);
    if (p.allowCommands !== undefined && p.allowCommands !== false) throw bad(`"${dir}": allowCommands can only be false here; leave it out to allow what the server allows`);
    if (p.models !== undefined) {
      if (!isTable(p.models)) throw bad(`"${dir}": models must be an object of harness (or harness:MODE) to model`);
      for (const [key, model] of Object.entries(p.models)) {
        const [harness, mode, extra] = key.split(':');
        if (!HARNESSES.includes(harness) || (mode !== undefined && !Object.hasOwn(MODES, mode)) || extra !== undefined) throw bad(`"${dir}": models key "${key}" must be ${HARNESSES.join(', ')}, or one of them with a mode, as in "omp:REVIEW"`);
        if (typeof model !== 'string' || !model.trim()) throw bad(`"${dir}": models "${key}" must be a model name`);
      }
    }
  }
  return raw.projects;
}

/** What applies to a request made in `cwd`: {brief, allowCommands, model}, each undefined when no entry sets it. */
export function projectDefaults(cwd, { peer, mode, projects = loadProjects() } = {}) {
  const chain = Object.entries(projects)
    .filter(([dir]) => dir === '*' || covers(dir, cwd))
    .sort(([a], [b]) => (a === '*') - (b === '*') || resolve(b).length - resolve(a).length)
    .map(([, p]) => p);
  const first = (pick) => { for (const p of chain) { const v = pick(p); if (v !== undefined) return v; } };
  return {
    brief: first((p) => p.brief?.trim()),
    allowCommands: first((p) => p.allowCommands),
    model: first((p) => p.models?.[`${peer}:${mode}`] ?? p.models?.[peer])?.trim(),
  };
}
