// `magi deploy-check`: do the Magi copies on the hosts match this checkout?
// Hosts deployed by copy hold plain copies of the files, not git checkouts, so nothing
// else says which are behind. Each side hashes the same files (line endings
// normalised, so a Windows working copy compares equal to its LF copy on a
// host) and this side lists the difference. Read-only on every machine and
// never a sync: it prints what differs and what to copy, and copies nothing.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli, BridgeError } from './exec.mjs';
import { readRemotes, sshArgs, remoteNodeCommand } from './remote.mjs';

// What runs on a host, and what the installers copy: the CLI and its modules,
// the omp extension, the skills, the deploy helpers and the dependency pins.
export const MANIFEST_DIRS = ['bin', 'src', 'omp', 'skills', 'deploy'];
export const MANIFEST_FILES = ['package.json', 'package-lock.json'];
export const HOST_TIMEOUT_MS = 30000;

// Self-contained on purpose: the same source is sent to a host and run there
// by its own node, so it needs nothing from this checkout or the host's Magi.
export function computeManifest(root, dirs, files, req) {
  const { createHash } = req('node:crypto');
  const { readdirSync, readFileSync, statSync, existsSync } = req('node:fs');
  const { join } = req('node:path');
  const out = {};
  const hash = (path) => createHash('sha256').update(Buffer.from(readFileSync(path).toString('latin1').replace(/\r\n/g, '\n'), 'latin1')).digest('hex');
  const walk = (rel) => {
    const abs = join(root, rel);
    for (const name of readdirSync(abs).sort()) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const r = `${rel}/${name}`;
      if (statSync(join(root, r)).isDirectory()) walk(r);
      else out[r] = hash(join(root, r));
    }
  };
  for (const d of dirs) if (existsSync(join(root, d))) walk(d);
  for (const f of files) if (existsSync(join(root, f))) out[f] = hash(join(root, f));
  let head = null;
  try {
    const git = (a) => req('node:child_process').execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    head = `${git(['rev-parse', '--short', 'HEAD'])}${git(['status', '--porcelain']) ? '-dirty' : ''}`;
  } catch { /* not a git checkout: a host deployed by copy */ }
  return { head, files: out };
}

// `req` is `require` where this runs on a host, and a lookup of the modules imported above here.
const localRequire = (name) => ({ 'node:crypto': { createHash }, 'node:fs': { readdirSync, readFileSync, statSync, existsSync }, 'node:path': { join }, 'node:child_process': { execFileSync } })[name];

function remoteScript(root) {
  return [
    "import { createRequire } from 'node:module';",
    computeManifest.toString(),
    `console.log(JSON.stringify(computeManifest(${JSON.stringify(root)}, ${JSON.stringify(MANIFEST_DIRS)}, ${JSON.stringify(MANIFEST_FILES)}, createRequire(import.meta.url))));`,
  ].join('\n');
}

/** This checkout's manifest. */
export function localManifest(root) {
  return computeManifest(root, MANIFEST_DIRS, MANIFEST_FILES, localRequire);
}

export function defaultRoot() {
  return join(dirname(fileURLToPath(import.meta.url)), '..');
}

/** The difference between two manifests: what each side has that the other lacks or holds differently. */
export function compareManifests(local, host) {
  const changed = [];
  const missingOnHost = [];
  const extraOnHost = [];
  for (const [path, sha] of Object.entries(local.files)) {
    if (!(path in host.files)) missingOnHost.push(path);
    else if (host.files[path] !== sha) changed.push(path);
  }
  for (const path of Object.keys(host.files)) if (!(path in local.files)) extraOnHost.push(path);
  const files = Object.keys(local.files).length;
  return { files, same: files - changed.length - missingOnHost.length, changed, missingOnHost, extraOnHost, drift: Boolean(changed.length || missingOnHost.length || extraOnHost.length) };
}

// The host's Magi root from remotes.json's path to bin/magi.mjs.
export function remoteRoot(remote) {
  const m = /^(.*)[\\/]bin[\\/]magi\.mjs$/.exec(remote.magi);
  if (!m) throw new BridgeError('BAD_CONFIG', `Remote "${remote.name}"'s "magi" is ${remote.magi}, which does not end in bin/magi.mjs, so its Magi root cannot be derived. Pass --root-on ${remote.name}=<dir>.`);
  return m[1];
}

/**
 * Compare every named remote (default: all) with the checkout at `root`.
 * Returns {root, head, hosts:[{host, reachable, drift, ...}], drift}.
 */
export async function deployCheck({ hosts = null, root = defaultRoot(), rootOn = {}, timeoutMs = HOST_TIMEOUT_MS, run = runCli } = {}) {
  const all = readRemotes();
  const names = hosts ?? Object.keys(all);
  const unknown = names.filter((n) => !all[n]);
  if (unknown.length) throw new BridgeError('UNKNOWN_HOST', `No remote named ${unknown.map((n) => `"${n}"`).join(', ')} in remotes.json${Object.keys(all).length ? `; configured: ${Object.keys(all).join(', ')}` : ''}.`);
  if (!existsSync(root)) throw new BridgeError('BAD_REQUEST', `The local checkout ${root} does not exist; pass --root <dir>.`);
  const local = localManifest(root);
  const results = await Promise.all(names.map(async (name) => {
    const remote = all[name];
    let hostRoot;
    try { hostRoot = rootOn[name] ?? remoteRoot(remote); } catch (e) { return { host: name, reachable: true, error: e.code, message: e.message, drift: null }; }
    let res;
    try {
      res = await run('ssh', sshArgs(remote, remoteNodeCommand(remote, ['--input-type=module', '-'])), { stdin: remoteScript(hostRoot), timeoutMs });
    } catch (e) {
      return { host: name, reachable: false, error: e.code === 'TIMEOUT' ? 'TIMEOUT' : e.code ?? 'REMOTE_FAILED', message: String(e.message).slice(0, 300), drift: null };
    }
    if (res.exitCode === 255) return { host: name, reachable: false, error: 'REMOTE_UNREACHABLE', message: String(res.stderr).trim().split('\n').at(-1)?.slice(0, 300) || 'ssh could not connect', drift: null };
    let manifest;
    try { manifest = JSON.parse(res.stdout.trim().split('\n').filter(Boolean).at(-1) ?? ''); } catch { manifest = null; }
    if (res.exitCode !== 0 || !manifest?.files) return { host: name, reachable: true, error: 'CHECK_FAILED', message: String(res.stderr).trim().slice(0, 300) || `exit ${res.exitCode}`, drift: null };
    return { host: name, reachable: true, root: hostRoot, head: manifest.head, ...compareManifests(local, manifest) };
  }));
  return { root, head: local.head, hosts: results, drift: results.some((h) => h.drift === true), unchecked: results.some((h) => h.drift === null) };
}

const list = (label, paths, max = 15) => (paths.length ? [`    ${label} (${paths.length}):`, ...paths.slice(0, max).map((p) => `      ${p}`), ...(paths.length > max ? [`      ... and ${paths.length - max} more`] : [])] : []);

/** The result as text. It names what to copy and copies nothing. */
export function renderDeployCheck(r) {
  const out = [`local ${r.root}${r.head ? ` (${r.head})` : ''}`];
  for (const h of r.hosts) {
    if (h.drift === null) { out.push(`${h.host.padEnd(10)} ${h.reachable ? 'NOT CHECKED' : 'UNREACHABLE'}  ${h.message ?? h.error}`); continue; }
    out.push(`${h.host.padEnd(10)} ${h.drift ? 'DRIFT' : 'in sync'}  ${h.same}/${h.files} files match${h.head ? `, host copy at ${h.head}` : ''}  (${h.root})`);
    out.push(...list('differ', h.changed), ...list('missing on the host', h.missingOnHost), ...list('only on the host', h.extraOnHost));
    if (h.drift && (h.changed.length || h.missingOnHost.length)) out.push(`    to bring it level (not run): rsync -R <those paths from ${r.root}> ${h.host}:${h.root}/`);
  }
  return out.join('\n');
}
