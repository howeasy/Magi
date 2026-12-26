// An optional push hook for an unattended fleet. Magi has no daemon and nothing
// announces a notice or a dead worker; a scheduler that wants to know sooner
// than its next poll names a command in MAGI_NOTIFY_HOOK, a JSON array argv like
// MAGI_WORKER_WRAPPER's, and Magi runs it once per event with one JSON object on
// stdin. Fire and forget: a short timeout, output discarded, and a hook that is
// missing or fails changes nothing about the round it reports. A webhook is
// `["/usr/bin/curl","-fsS","-m","5","-d","@-","https://..."]`.
import { spawn, spawnSync } from 'node:child_process';
import { hostname } from 'node:os';
import { redactValue } from './protocol.mjs';

export const HOOK_ENV = 'MAGI_NOTIFY_HOOK';
export const HOOK_TIMEOUT_MS = 5000;

let warned = false;
/** The hook's argv, or null when none is configured or the value is unusable (said once on stderr). */
export function hookCommand(raw = process.env[HOOK_ENV]) {
  if (raw == null || String(raw).trim() === '') return null;
  let argv;
  try { argv = JSON.parse(raw); } catch { argv = null; }
  if (Array.isArray(argv) && argv.length && argv.every((x) => typeof x === 'string' && x)) return argv;
  if (!warned) {
    warned = true;
    console.error(`[magi] BAD_CONFIG: ${HOOK_ENV} must be a JSON array of non-empty strings, e.g. ["/usr/local/bin/magi-hook"]; no events are being pushed. Fix it and restart the Magi server.`);
  }
  return null;
}

// Set before any other exit listener of this process runs (this module loads first).
let exiting = false;
process.once('exit', () => { exiting = true; });

/**
 * Run the hook for one event. `sync` is for a process that is exiting (a timer
 * would never fire); otherwise the child is detached and killed after the
 * timeout. Never throws. Returns true when a hook was started.
 */
export function fireHook(event, { sync = false, timeoutMs = HOOK_TIMEOUT_MS } = {}) {
  const argv = hookCommand();
  if (!argv) return false;
  const body = JSON.stringify(redactValue({ magi: 1, at: Date.now(), host: hostname(), ...event }));
  const env = { ...process.env, MAGI_HOOK_EVENT: String(event.event ?? '') };
  try {
    // A process that is exiting (the server's exit hook closing its rounds) gets no
    // later tick to write the child's stdin or to time it out: run it to completion here.
    if (sync || exiting) {
      spawnSync(argv[0], argv.slice(1), { input: body, stdio: ['pipe', 'ignore', 'ignore'], timeout: timeoutMs, env, windowsHide: true });
      return true;
    }
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'ignore', 'ignore'], detached: true, env, windowsHide: true });
    child.on('error', () => { /* a missing hook is not the round's problem */ });
    child.stdin.on('error', () => { /* it exited before reading */ });
    child.stdin.end(body);
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
    child.unref();
    return true;
  } catch {
    return false;
  }
}
