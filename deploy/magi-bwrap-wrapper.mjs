// MAGI_WORKER_WRAPPER with real containment: bubblewrap (bwrap) in place of the
// pass-through wrapper. Magi starts every headless worker as
// `node <this file> [options] -- <worker argv...>` and only then honours
// `allowCommands` (docs/security.md, "Commands, and the operator's launch wrapper").
//
// What the worker sees:
//   - the whole filesystem READ-ONLY (so the toolchain, ~/.rustup, ~/.local/bin and
//     the repo are readable but cannot be changed);
//   - WRITABLE: its working directory (MAGI_WORKER_CWD, the task worktree); the git
//     directories of a linked worktree (commits need them; --git ro to refuse);
//     CARGO_TARGET_DIR; ~/.cargo (its bin/ stays read-only, so no planted binary);
//     MAGI_HOME; the harnesses' own state (~/.omp, ~/.claude, ~/.claude.json,
//     ~/.codex); and any directory named with --rw (build-slot lock directories);
//   - a private /tmp (tmpfs) and a private /proc, with a pid namespace of its own;
//   - the network (workers call model APIs and crates.io);
//   - NOT the operator's credentials: ~/.ssh, ~/.gnupg, ~/.aws, ~/.kube and
//     ~/.config/gh are masked by an empty tmpfs, and SSH_AUTH_SOCK, GH_TOKEN and
//     GITHUB_TOKEN are removed from its environment. A worker in omp's yolo mode
//     could otherwise reach every host the operator's ssh keys reach (omp's `read`
//     takes ssh:// paths). --hide adds paths, --no-default-hide drops the defaults.
//
// Options (before `--`), so the whole policy reads from MAGI_WORKER_WRAPPER's argv:
//   --rw <dir>          also writable (repeatable); created when missing
//   --hide <path>       also masked (repeatable)
//   --no-default-hide   do not mask the default credential paths
//   --unset <VAR>       also remove this variable (repeatable)
//   --git ro|rw         the linked worktree's git directories (default rw)
//   --no-network        unshare the network namespace (breaks model calls)
//   --bwrap <path>      the bwrap binary (default /usr/bin/bwrap)
//   --dry-run           print the bwrap argv as JSON and exit, running nothing
//
// MAGI_WORKER_TASK_ID, _ROUND, _HARNESS, _CWD, _COMMANDS and _CONFIG come from
// Magi (src/worker-wrapper.mjs). _CONFIG is a file under the server's temp
// folder that omp refuses to start without; it is bound in read-only.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_HIDE = ['.ssh', '.gnupg', '.aws', '.kube', '.config/gh'];
export const DEFAULT_UNSET = ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN'];
// What each harness keeps its login and sessions in, under $HOME; a worker cannot start without writing them.
export const STATE_PATHS = ['.omp', '.claude', '.claude.json', '.codex'];

export class WrapperError extends Error {}

/** The options before `--`, and the worker argv after it. */
export function parseArgv(argv) {
  const at = argv.indexOf('--');
  if (at < 0 || at === argv.length - 1) throw new WrapperError('expected `-- <worker argv...>` after the options');
  const opts = { rw: [], hide: [], unset: [], defaultHide: true, git: 'rw', network: true, bwrap: '/usr/bin/bwrap', dryRun: false };
  const own = argv.slice(0, at);
  const need = (i, flag) => { if (i + 1 >= own.length) throw new WrapperError(`${flag} needs a value`); return own[i + 1]; };
  for (let i = 0; i < own.length; i++) {
    const a = own[i];
    if (a === '--rw') opts.rw.push(need(i++, a));
    else if (a === '--hide') opts.hide.push(need(i++, a));
    else if (a === '--unset') opts.unset.push(need(i++, a));
    else if (a === '--bwrap') opts.bwrap = need(i++, a);
    else if (a === '--git') {
      opts.git = need(i++, a);
      if (!['ro', 'rw'].includes(opts.git)) throw new WrapperError('--git takes ro or rw');
    } else if (a === '--no-default-hide') opts.defaultHide = false;
    else if (a === '--no-network') opts.network = false;
    else if (a === '--dry-run') opts.dryRun = true;
    else throw new WrapperError(`unknown option ${a}`);
  }
  return { opts, worker: argv.slice(at + 1) };
}

// A linked worktree's `.git` is a file naming its git directory, which names the
// main repository's (`commondir`). A commit writes objects and refs in the main
// one, so both must be writable for the worker to commit; a plain checkout's
// `.git` directory is inside the working directory already.
function gitDirs(cwd) {
  const dot = join(cwd, '.git');
  let st;
  try { st = statSync(dot); } catch { return []; }
  if (!st.isFile()) return [];
  const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'));
  if (!m) return [];
  const gitdir = resolve(cwd, m[1].trim());
  const dirs = [gitdir];
  try {
    const common = readFileSync(join(gitdir, 'commondir'), 'utf8').trim();
    dirs.push(resolve(gitdir, common));
  } catch { /* no commondir: the gitdir is the whole of it */ }
  return dirs.filter((d) => existsSync(d));
}

/**
 * The bwrap argv for one worker, and the directories to create first. Pure
 * apart from reading the worktree's `.git` and checking what exists, so the
 * tests can pin the policy without bwrap.
 */
export function buildBwrap({ opts, worker, env, home = homedir(), exists = existsSync }) {
  const cwdRaw = env.MAGI_WORKER_CWD;
  if (!cwdRaw || !isAbsolute(cwdRaw)) throw new WrapperError('MAGI_WORKER_CWD is not set to an absolute path; this wrapper is for Magi workers');
  if (!exists(cwdRaw)) throw new WrapperError(`the working directory ${cwdRaw} does not exist`);
  const cwd = realpathSync(cwdRaw);
  const create = [];
  const rw = new Map(); // path -> true; later mounts win, so insertion order is mount order
  const addRw = (path, { mustExist = true } = {}) => {
    const p = resolve(path);
    if (!exists(p)) { if (mustExist) return; create.push(p); }
    rw.set(p, true);
  };

  addRw(cwd);
  if (opts.git === 'rw') for (const d of gitDirs(cwd)) addRw(d);
  if (env.CARGO_TARGET_DIR) addRw(env.CARGO_TARGET_DIR, { mustExist: false });
  const cargoHome = env.CARGO_HOME || join(home, '.cargo');
  addRw(cargoHome);
  if (env.MAGI_HOME) addRw(env.MAGI_HOME, { mustExist: false });
  else addRw(join(home, '.magi'), { mustExist: false });
  for (const s of STATE_PATHS) addRw(join(home, s));
  for (const d of opts.rw) addRw(d, { mustExist: false });

  const args = ['--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session'];
  if (!opts.network) args.push('--unshare-net');
  args.push('--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp');
  for (const p of rw.keys()) args.push('--bind', p, p);
  // The toolchain's launchers stay unwritable inside a writable ~/.cargo.
  const cargoBin = join(cargoHome, 'bin');
  if (rw.has(resolve(cargoHome)) && exists(cargoBin)) args.push('--ro-bind', cargoBin, cargoBin);
  const hidden = [...(opts.defaultHide ? DEFAULT_HIDE.map((h) => join(home, h)) : []), ...opts.hide.map((h) => resolve(h))];
  // An empty tmpfs over the path, then read-only: nothing to read, nothing to leave behind.
  for (const h of hidden) if (exists(h)) args.push('--tmpfs', h, '--remount-ro', h);
  // The overlay omp refuses to start without sits in the server's temp folder, which is now a private /tmp;
  // bwrap makes the missing parent directories in that tmpfs.
  if (env.MAGI_WORKER_CONFIG && exists(env.MAGI_WORKER_CONFIG)) args.push('--ro-bind', env.MAGI_WORKER_CONFIG, env.MAGI_WORKER_CONFIG);
  for (const v of [...DEFAULT_UNSET, ...opts.unset]) args.push('--unsetenv', v);
  args.push('--chdir', cwd, '--', ...worker);
  return { args, create, writable: [...rw.keys()], hidden: hidden.filter((h) => exists(h)) };
}

async function main() {
  let parsed;
  try { parsed = parseArgv(process.argv.slice(2)); } catch (e) { console.error(`magi bwrap wrapper: ${e.message}`); process.exit(2); }
  let plan;
  try { plan = buildBwrap({ ...parsed, env: process.env }); } catch (e) { console.error(`magi bwrap wrapper: ${e.message}`); process.exit(2); }
  for (const dir of plan.create) {
    try { mkdirSync(dir, { recursive: true }); } catch (e) { console.error(`magi bwrap wrapper: cannot create ${dir}: ${e.message}`); process.exit(2); }
  }
  // A path created above is writable too: re-plan so its bind is in.
  plan = buildBwrap({ ...parsed, env: process.env });
  if (parsed.opts.dryRun) { console.log(JSON.stringify([parsed.opts.bwrap, ...plan.args])); return; }
  const child = spawn(parsed.opts.bwrap, plan.args, { stdio: 'inherit' });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  child.on('error', (e) => { console.error(`magi bwrap wrapper: cannot run ${parsed.opts.bwrap}: ${e.message}`); process.exit(127); });
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 : 1)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
