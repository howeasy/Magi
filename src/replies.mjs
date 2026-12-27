// Pointer mode: a worker's final message can run to 80,000 characters, and a
// controller that delegates dozens of cards pays for each one verbatim in its
// context. With `pointer: true` (or a lane's `pointer`) the controller gets a
// bounded summary and where the full text is kept: a file under
// <MAGI_HOME>/replies with its length and SHA-256, so what it reads later is
// provably what the worker said. The ledger's own copy (`magi mail`,
// `magi exchange`) is unchanged.
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { magiHome } from './state.mjs';
import { parseReply } from './protocol.mjs';

export const POINTER_CHARS_DEFAULT = 2000;
const POINTER_MIN = 200;
const POINTER_MAX = 20000;

/** How many characters of summary a pointer-mode reply carries (MAGI_POINTER_CHARS, default 2000). */
export function pointerChars() {
  const n = Number((process.env.MAGI_POINTER_CHARS ?? '').trim());
  return Number.isInteger(n) && n >= POINTER_MIN && n <= POINTER_MAX ? n : POINTER_CHARS_DEFAULT;
}

export const repliesDir = () => join(magiHome(), 'replies');

const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);

/**
 * Keep the full text where the controller can read it. Returns {path, sha256,
 * chars}. The hash is of the bytes written, so `sha256sum <path>` checks it.
 */
export function storeReply({ taskId, round, text }) {
  const dir = repliesDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${safeName(taskId)}-r${round}.md`);
  const tmp = `${path}.tmp.${process.pid}`;
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* not written */ }
    throw e;
  }
  return { path, sha256: createHash('sha256').update(text, 'utf8').digest('hex'), chars: text.length };
}

/**
 * The part of a reply a controller needs first: the worker's STATUS line and
 * its SUMMARY section when it wrote them, else the start of the text; at most
 * `limit` characters either way.
 */
export function summarize(text, limit = pointerChars()) {
  const parsed = parseReply(text);
  const status = parsed.status ? `STATUS: ${parsed.status.state.toUpperCase()}${parsed.status.reason ? ` ${parsed.status.reason}` : ''}` : '';
  let out = [status, parsed.summary ? `SUMMARY\n${parsed.summary}` : ''].filter(Boolean).join('\n\n');
  if (!out) out = String(text).trim();
  return out.length > limit ? `${out.slice(0, limit - 1).trimEnd()}…` : out;
}

/**
 * The reply as a pointer-mode controller reads it, and the record of where the
 * full text is. A store that fails costs the pointer, never the reply: the full
 * text comes back with a line saying why.
 */
export function packReply({ taskId, round, text }) {
  try {
    const stored = storeReply({ taskId, round, text });
    const shown = summarize(text);
    const note = shown.length < text.trim().length ? 'This is its summary; read the file for the rest.' : 'This is the whole reply.';
    return { body: `${shown}\n\n[magi] Full reply: ${stored.chars} chars, sha256 ${stored.sha256}, at ${stored.path}. ${note}`, replyFile: stored };
  } catch (e) {
    return { body: `${text}\n\n[magi] Pointer mode could not keep the reply in a file (${e.code ?? e.message}); the full text is above.`, replyFile: null };
  }
}
