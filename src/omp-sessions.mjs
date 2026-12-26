// omp's own session files: <agent dir>/sessions/<folder key>/<time>_<session id>.jsonl
// (checked on omp 19.8.10).
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * What the advisor did in a session since `since`: {reviews, failed, error?}, or
 * null when omp left no record of it. omp keeps the advisor's own turns beside
 * the session file and says nothing on the worker's stream when they fail; a
 * resumed session appends to the same file, hence `since`.
 */
export function ompAdvisorTurns(id, since = 0, root) {
  const file = ompSessionFile(id, root);
  if (!file) return null;
  let text;
  try { text = readFileSync(join(file.replace(/\.jsonl$/, ''), '__advisor.jsonl'), 'utf8'); } catch { return null; }
  const seen = { reviews: 0, failed: 0 };
  for (const line of text.split('\n')) {
    let m;
    try { m = JSON.parse(line).message; } catch { continue; }
    if (m?.role !== 'assistant' || !((m.timestamp ?? Infinity) >= since)) continue;
    if (m.stopReason === 'error') { seen.failed++; seen.error = String(m.errorMessage ?? 'no reason given'); }
    else if (m.stopReason !== 'aborted') seen.reviews++;
  }
  return seen;
}

/** The file of the omp session with this id, or null. */
export function ompSessionFile(id, root = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.omp', 'agent'), 'sessions')) {
  if (!/^[0-9a-z-]{8,}$/i.test(id ?? '')) return null;
  let dirs;
  try { dirs = readdirSync(root, { withFileTypes: true }); } catch { return null; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    try {
      const file = readdirSync(join(root, d.name)).find((f) => f.endsWith(`_${id}.jsonl`));
      if (file) return join(root, d.name, file);
    } catch { /* removed since */ }
  }
  return null;
}
