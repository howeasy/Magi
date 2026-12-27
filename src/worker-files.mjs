// Read-only file and git tools for a headless worker that may run no commands.
//
// Codex reads files through its shell, so a Codex worker with the shell taken
// away is blind: it can still edit (apply_patch) but not open a text file
// (codex-cli 0.174.0, probed 2026-12-26). This MCP server is what it reads with
// instead. Nothing here writes, and nothing here runs a program the caller
// names: git is started with a fixed subcommand and options from a list.
//
// Reach: any path the user can read, which is what the read-only Codex sandbox
// allows a command too (briefs name files outside the working directory).
import { execFile } from 'node:child_process';
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const MAX_BYTES = 256 * 1024;
const MAX_LINES = 2000;
const GIT_TIMEOUT_MS = 60_000;
const SKIP = new Set(['.git', 'node_modules', 'target', 'dist', '.venv']);

export class ReadToolError extends Error {}

const clip = (text) => (text.length > MAX_BYTES ? `${text.slice(0, MAX_BYTES)}\n[cut at ${MAX_BYTES} characters; narrow the request]` : text);

export function readLines({ path, offset = 1, limit = MAX_LINES }, cwd) {
  const file = resolve(cwd, path);
  let size;
  try {
    const s = statSync(file);
    if (s.isDirectory()) throw new ReadToolError(`${path} is a directory. List it with list_files.`);
    size = s.size;
  } catch (e) {
    throw e instanceof ReadToolError ? e : new ReadToolError(`Cannot read ${path}: ${e.code ?? e.message}. Check the path with list_files.`);
  }
  // Read in chunks, so a line range deep in a large log costs no more memory than the range.
  const fd = openSync(file, 'r');
  const out = [];
  const last = offset + Math.min(limit, MAX_LINES) - 1;
  let line = 1, carry = Buffer.alloc(0), at = 0, bytes = 0, more = false;
  try {
    const chunk = Buffer.alloc(64 * 1024);
    while (at < size && line <= last) {
      const n = readSync(fd, chunk, 0, chunk.length, at);
      if (!n) break;
      if (at === 0 && chunk.subarray(0, Math.min(n, 8000)).includes(0)) throw new ReadToolError(`${path} is a binary file (${size} bytes).`);
      at += n;
      let buf = Buffer.concat([carry, chunk.subarray(0, n)]);
      let nl;
      while (line <= last && (nl = buf.indexOf(10)) >= 0) {
        if (line >= offset) { const t = buf.subarray(0, nl).toString('utf8').replace(/\r$/, ''); out.push(`${line}\t${t}`); bytes += t.length; }
        buf = buf.subarray(nl + 1);
        line++;
        if (bytes > MAX_BYTES) { more = true; break; }
      }
      carry = Buffer.from(buf);
      if (more) break;
    }
    if (!more && line <= last && line >= offset && carry.length) { out.push(`${line}\t${carry.toString('utf8')}`); line++; carry = Buffer.alloc(0); }
    more ||= at < size || carry.length > 0;
  } finally { closeSync(fd); }
  if (!out.length) return `${path} has fewer than ${offset} lines.`;
  return clip(out.join('\n')) + (more ? `\n[more follows; continue with offset ${offset + out.length}]` : '');
}

// `**` crosses folders, `*` and `?` do not. Everything else is literal.
export function globRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith('**/', i)) { re += '(?:.*/)?'; i += 2; }
    else if (glob.startsWith('**', i)) { re += '.*'; i++; }
    else if (glob[i] === '*') re += '[^/]*';
    else if (glob[i] === '?') re += '[^/]';
    else re += glob[i].replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
}

export function listFiles({ path = '.', glob, limit = 500 }, cwd) {
  const base = resolve(cwd, path);
  // A pattern with no folder in it means "anywhere below", as it does for git and rg.
  const want = glob ? globRegExp(glob.includes('/') ? glob : `**/${glob}`) : null;
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch (e) { if (dir === base) throw new ReadToolError(`Cannot list ${path}: ${e.code ?? e.message}.`); return; }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (out.length > limit) return;
      const full = join(dir, e.name);
      const rel = relative(base, full).replace(/\\/g, '/');
      if (!want) { out.push(e.isDirectory() ? `${rel}/` : rel); continue; }
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(full); }
      else if (want.test(rel)) out.push(rel);
    }
  };
  walk(base);
  const more = out.length > limit;
  return (out.slice(0, limit).join('\n') || 'No files.') + (more ? `\n[more than ${limit}; narrow the pattern]` : '');
}

// Every configured way git runs another program on a read is switched off:
// fsmonitor, external diff, textconv, signature checks, the pager.
const GIT_SAFE = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'];

function git(args, cwd, okCodes = [0]) {
  return new Promise((done, fail) => {
    execFile('git', [...GIT_SAFE, ...args], { cwd, windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_EXTERNAL_DIFF: undefined } }, (e, stdout, stderr) => {
      if (e && !okCodes.includes(e.code)) return fail(new ReadToolError(e.killed ? `git took longer than ${GIT_TIMEOUT_MS / 1000} s; narrow the request.` : e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'git printed too much; narrow the request.' : String(stderr).trim().slice(0, 600) || e.message));
      done(String(stdout));
    });
  });
}

export async function search({ pattern, path = '.', glob, ignoreCase = false, limit = 200 }, cwd) {
  const base = resolve(cwd, path);
  let dir = base, spec = [];
  try { if (!statSync(base).isDirectory()) { dir = resolve(base, '..'); spec = [`:(literal)${relative(dir, base)}`]; } }
  catch (e) { throw new ReadToolError(`Cannot search ${path}: ${e.code ?? e.message}.`); }
  if (glob && !spec.length) spec = [`:(glob)${glob.includes('/') ? glob : `**/${glob}`}`];
  const inRepo = await git(['rev-parse', '--is-inside-work-tree'], dir).then((s) => s.trim() === 'true', () => false);
  const out = await git(['grep', ...(inRepo ? ['--untracked'] : ['--no-index']), '-n', '-I', '--no-color', '-E', ...(ignoreCase ? ['-i'] : []), '-e', pattern, '--', ...spec], dir, [0, 1]);
  const lines = out.split('\n').filter(Boolean).map((l) => (l.length > 400 ? `${l.slice(0, 400)}…` : l));
  if (!lines.length) return 'No matches.';
  return lines.slice(0, limit).join('\n') + (lines.length > limit ? `\n[${lines.length - limit} more matches; narrow the search]` : '');
}

// Listed, not filtered: git accepts any unambiguous prefix of a long option, so
// a ban on --output would miss --outp.
const GIT_OPTION = /^(?:--(?:stat|shortstat|numstat|name-only|name-status|oneline|cached|staged|patch|no-patch|merge-base|first-parent|no-merges|reverse|follow|all|graph|porcelain|short|branch|ignore-all-space|ignore-space-change|function-context)|--(?:max-count|since|until|author|grep|diff-filter|unified)=[^\n]*|-(?:p|s|w|b|W|M|C|i)|-(?:n|U)?\d+|-L\d+,\+?\d+(?::[^\n]*)?|-[SG][^\n]+|--)$/;
export const GIT_READS = ['status', 'diff', 'log', 'show', 'blame'];

export async function gitRead({ command, args = [] }, cwd) {
  if (!GIT_READS.includes(command)) throw new ReadToolError(`command must be one of ${GIT_READS.join(', ')}.`);
  const split = args.indexOf('--');
  const options = split < 0 ? args : args.slice(0, split);
  const bad = options.find((a) => a.startsWith('-') && !GIT_OPTION.test(a));
  if (bad) throw new ReadToolError(`${bad} is not available here; use plain revisions, paths after "--", and options such as --stat, --name-only, --oneline, -20 or -U10.`);
  const safe = ['diff', 'show', 'log'].includes(command) ? ['--no-ext-diff', '--no-textconv'] : command === 'blame' ? ['--no-textconv'] : [];
  return clip(await git([command, ...safe, ...args], cwd)) || '(no output)';
}

/** `magi worker-files`: the server a worker without commands is given. */
export async function serveWorkerFiles({ cwd = process.cwd() } = {}) {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { z } = await import('zod');
  const server = new McpServer({ name: 'magi_files', version: '0.1.0' });
  const add = (name, description, inputSchema, run) => server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }, async (a) => {
    try { return { content: [{ type: 'text', text: await run(a, cwd) }] }; }
    catch (e) { return { isError: true, content: [{ type: 'text', text: e instanceof ReadToolError ? e.message : `Failed: ${e.message}` }] }; }
  });
  const path = z.string().describe('absolute, or relative to the working directory');
  add('read_file', 'Read a text file as numbered lines.', { path, offset: z.number().int().positive().optional().describe('first line, from 1'), limit: z.number().int().positive().max(MAX_LINES).optional() }, readLines);
  add('list_files', 'List a folder, or with glob every matching file below it.', { path: path.optional(), glob: z.string().optional().describe('e.g. *.rs or src/**/*.ts'), limit: z.number().int().positive().max(5000).optional() }, listFiles);
  add('search', 'Search file contents with an extended regular expression; prints file:line:text.', { pattern: z.string().min(1), path: path.optional(), glob: z.string().optional(), ignoreCase: z.boolean().optional(), limit: z.number().int().positive().max(2000).optional() }, search);
  add('git_read', 'Read git state: status, diff, log, show or blame.', { command: z.enum(GIT_READS), args: z.array(z.string()).max(40).optional().describe('revisions, options such as --stat or -20, and paths after "--"') }, gitRead);
  await server.connect(new StdioServerTransport());
}
