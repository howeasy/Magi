// The bubblewrap launch wrapper (deploy/magi-bwrap-wrapper.mjs): the policy it
// builds is pinned offline; a live run is made only where bwrap works (the
// fleet's Linux hosts), and is skipped elsewhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeWorkspace, initGitRepo } from './helpers/harness.mjs';
import { parseArgv, buildBwrap, WrapperError, DEFAULT_HIDE } from '../deploy/magi-bwrap-wrapper.mjs';

const WRAPPER = join(dirname(fileURLToPath(import.meta.url)), '..', 'deploy', 'magi-bwrap-wrapper.mjs');

// A fake $HOME with what a fleet host has in it.
function fixture() {
  const base = makeWorkspace('bwrap');
  const home = join(base, 'home');
  for (const d of ['.omp/agent', '.claude', '.codex', '.cargo/bin', '.cargo/registry', '.ssh', '.config/gh', '.rustup']) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, '.claude.json'), '{}');
  const cwd = join(base, 'worktree');
  mkdirSync(cwd);
  return { base, home, cwd };
}
const pairs = (args, flag) => { const out = []; args.forEach((a, i) => { if (a === flag) out.push(args.slice(i + 1, i + 3)); }); return out; };

test('parseArgv: options before --, the worker after; a missing or unknown piece is refused', () => {
  const { opts, worker } = parseArgv(['--rw', '/run/x', '--hide', '/h', '--unset', 'FOO', '--git', 'ro', '--no-network', '--no-default-hide', '--dry-run', '--bwrap', '/b', '--', 'omp', '--mode', 'rpc']);
  assert.deepEqual(opts, { rw: ['/run/x'], hide: ['/h'], unset: ['FOO'], defaultHide: false, git: 'ro', network: false, bwrap: '/b', dryRun: true });
  assert.deepEqual(worker, ['omp', '--mode', 'rpc']);
  assert.throws(() => parseArgv(['--rw', '/x']), WrapperError);
  assert.throws(() => parseArgv(['--', ]), WrapperError);
  assert.throws(() => parseArgv(['--nonsense', '--', 'x']), /unknown option --nonsense/);
  assert.throws(() => parseArgv(['--git', 'both', '--', 'x']), /ro or rw/);
  assert.throws(() => parseArgv(['--rw']), /expected/);
});

test('the policy: read-only root, writable only in the worktree, target dir, cargo (bin read-only), MAGI_HOME, harness state and named dirs; credentials masked', () => {
  const { base, home, cwd } = fixture();
  const target = join(base, 'targets', 'job-1');
  const magiHome = join(base, 'magi-home');
  const config = join(base, 'overlay', 'omp-config.yml');
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, 'x');
  const { opts, worker } = parseArgv(['--rw', join(base, 'locks'), '--', 'omp', '--mode', 'rpc']);
  const plan = buildBwrap({ opts, worker, home, env: { MAGI_WORKER_CWD: cwd, CARGO_TARGET_DIR: target, MAGI_HOME: magiHome, MAGI_WORKER_CONFIG: config } });
  const a = plan.args;
  const real = (p) => (existsSync(p) ? realpathSync(p) : p);

  assert.deepEqual(a.slice(0, 5), ['--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session']);
  assert.ok(!a.includes('--unshare-net'), 'the network stays: workers call model APIs and crates.io');
  const root = a.indexOf('--ro-bind');
  assert.deepEqual(a.slice(root, root + 3), ['--ro-bind', '/', '/'], 'the whole filesystem is read-only first');
  assert.deepEqual(pairs(a, '--tmpfs').map((p) => p[0]).filter((p) => p === '/tmp'), ['/tmp'], 'a private /tmp');

  // The complete set of writable destinations: nothing else is.
  const writable = pairs(a, '--bind').map((p) => p[1]).sort();
  const expected = [real(cwd), target, join(home, '.cargo'), magiHome, join(home, '.omp'), join(home, '.claude'), join(home, '.claude.json'), join(home, '.codex'), join(base, 'locks')].sort();
  assert.deepEqual(writable, expected);
  // The target dir, MAGI_HOME and the --rw dir did not exist: the wrapper creates them before bwrap runs.
  assert.deepEqual(plan.create.sort(), [target, magiHome, join(base, 'locks')].sort());

  // ~/.cargo is writable for its caches but its launchers are not: the read-only bind comes after.
  const cargoRw = a.findIndex((x, i) => x === '--bind' && a[i + 1] === join(home, '.cargo'));
  const cargoBin = a.findIndex((x, i) => x === '--ro-bind' && a[i + 1] === join(home, '.cargo', 'bin'));
  assert.ok(cargoRw > 0 && cargoBin > cargoRw);

  // Credentials are masked with an empty tmpfs, and their environment variables are removed.
  const masked = pairs(a, '--tmpfs').map((p) => p[0]).filter((p) => p !== '/tmp').sort();
  assert.deepEqual(masked, [join(home, '.ssh'), join(home, '.config/gh')].sort(), 'only those that exist');
  assert.deepEqual(pairs(a, '--unsetenv').map((p) => p[0]), ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN']);
  assert.ok(DEFAULT_HIDE.includes('.aws') && DEFAULT_HIDE.includes('.gnupg'));

  // The overlay omp refuses to start without is bound in, read-only, at the same path.
  assert.ok(a.some((x, i) => x === '--ro-bind' && a[i + 1] === config && a[i + 2] === config));
  // And the worker runs where Magi said, with its own argv after `--`.
  assert.deepEqual(a.slice(a.indexOf('--chdir')), ['--chdir', real(cwd), '--', 'omp', '--mode', 'rpc']);
});

test('--no-default-hide, --hide, --unset and --no-network change exactly that', () => {
  const { base, home, cwd } = fixture();
  const extra = join(base, 'secrets');
  mkdirSync(extra);
  const { opts, worker } = parseArgv(['--no-default-hide', '--hide', extra, '--unset', 'MY_TOKEN', '--no-network', '--', 'true']);
  const a = buildBwrap({ opts, worker, home, env: { MAGI_WORKER_CWD: cwd } }).args;
  assert.ok(a.includes('--unshare-net'));
  assert.deepEqual(pairs(a, '--tmpfs').map((p) => p[0]).filter((p) => p !== '/tmp'), [extra]);
  assert.deepEqual(pairs(a, '--unsetenv').map((p) => p[0]), ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN', 'MY_TOKEN']);
});

test('a linked worktree\'s git directories are writable so it can commit, unless --git ro', () => {
  const { base, home } = fixture();
  const main = join(base, 'main');
  mkdirSync(main);
  initGitRepo(main);
  const wt = join(base, 'wt');
  execFileSync('git', ['worktree', 'add', '-q', wt, '-b', 'task'], { cwd: main });
  const run = (extra) => { const { opts, worker } = parseArgv([...extra, '--', 'true']); return pairs(buildBwrap({ opts, worker, home, env: { MAGI_WORKER_CWD: wt } }).args, '--bind').map((p) => p[1]); };
  const dirs = run([]);
  // .native expands a Windows short name (RUNNER~1): git records the long path, the temp folder may be named by the short one.
  const long = (p) => (existsSync(p) ? realpathSync.native(p) : p);
  const gitdir = join(main, '.git', 'worktrees', 'wt');
  assert.ok(existsSync(gitdir));
  assert.ok(dirs.some((d) => long(d) === long(gitdir)), 'the worktree\'s own git directory');
  assert.ok(dirs.some((d) => long(d) === long(join(main, '.git'))), 'the main repository\'s, where objects and refs go');
  const ro = run(['--git', 'ro']);
  assert.ok(!ro.some((d) => d.includes('.git')), '--git ro leaves them read-only');
});

test('a worker with no working directory, or one that is missing, is refused before anything runs', () => {
  const { home } = fixture();
  const { opts, worker } = parseArgv(['--', 'true']);
  assert.throws(() => buildBwrap({ opts, worker, home, env: {} }), /MAGI_WORKER_CWD is not set to an absolute path/);
  assert.throws(() => buildBwrap({ opts, worker, home, env: { MAGI_WORKER_CWD: join(home, 'nope') } }), /does not exist/);
});

test('--dry-run prints the bwrap command and runs nothing', () => {
  const { base, cwd } = fixture();
  const r = spawnSync(process.execPath, [WRAPPER, '--dry-run', '--bwrap', '/usr/bin/bwrap', '--', 'echo', 'hi'], { env: { ...process.env, MAGI_WORKER_CWD: cwd, MAGI_HOME: join(base, 'mh') }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const argv = JSON.parse(r.stdout);
  assert.equal(argv[0], '/usr/bin/bwrap');
  assert.deepEqual(argv.slice(-3), ['--', 'echo', 'hi']);
  assert.ok(existsSync(join(base, 'mh')), 'a missing MAGI_HOME is created (by the unsandboxed wrapper) so it can be bound writable');
  const bad = spawnSync(process.execPath, [WRAPPER, '--', 'echo'], { env: { ...process.env, MAGI_WORKER_CWD: '' }, encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /MAGI_WORKER_CWD/);
});

// A real sandbox, where there is one: `bwrap --ro-bind / / true` must work (unprivileged user namespaces).
const bwrapWorks = process.platform === 'linux' && spawnSync('bwrap', ['--ro-bind', '/', '/', 'true']).status === 0;
test('live: the worker writes in its worktree, its cargo cache and a private /tmp and nowhere else, cannot see credentials or the agent', { skip: !bwrapWorks && 'bwrap is not usable here' }, () => {
  const { base, home, cwd } = fixture();
  writeFileSync(join(home, '.ssh', 'id_test'), 'PRIVATE');
  const outside = join(base, 'outside');
  mkdirSync(outside);
  const script = [
    'echo ok > in-worktree.txt && echo WROTE_WORKTREE',
    `(echo no > ${outside}/x) 2>/dev/null; (echo no > ${home}/x) 2>/dev/null`,
    `ls ${home}/.ssh | wc -l`,
    '[ -z "$SSH_AUTH_SOCK" ] && echo NO_AGENT',
    `(echo cache > ${home}/.cargo/registry/c) && echo WROTE_CARGO_CACHE`,
    `(echo bad > ${home}/.cargo/bin/planted) 2>/dev/null && echo PLANTED || echo CARGO_BIN_READONLY`,
    '(echo t > /tmp/t) && echo WROTE_TMP',
  ].join('; ');
  const r = spawnSync(process.execPath, [WRAPPER, '--', 'sh', '-c', script], { cwd, env: { ...process.env, HOME: home, MAGI_WORKER_CWD: cwd, MAGI_HOME: join(base, 'mh'), SSH_AUTH_SOCK: '/tmp/agent.sock' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const line of ['WROTE_WORKTREE', 'NO_AGENT', 'WROTE_CARGO_CACHE', 'CARGO_BIN_READONLY', 'WROTE_TMP']) assert.match(r.stdout, new RegExp(`^${line}$`, 'm'), r.stdout);
  assert.match(r.stdout, /^0$/m, 'the masked ~/.ssh is empty');
  assert.ok(existsSync(join(cwd, 'in-worktree.txt')), 'the worktree write reached the real directory');
  assert.ok(existsSync(join(home, '.cargo', 'registry', 'c')), 'so did the cargo cache write');
  assert.ok(!existsSync(join(home, '.cargo', 'bin', 'planted')));
  // A fixture under /tmp lands in the sandbox's private tmpfs, where a write "succeeds"; nothing reached the host.
  assert.ok(!existsSync(join(outside, 'x')) && !existsSync(join(home, 'x')), 'nothing outside the writable set changed on the host');
});
