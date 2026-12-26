import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { looksLikeSpentLimit, parseReset, DEFAULT_COOLDOWN_MS } from '../src/quota.mjs';
import { looksLikeCapacity, classifyFailure } from '../src/exec.mjs';

const fixtures = JSON.parse(readFileSync(new URL('./fixtures/spent-limit-failures.json', import.meta.url), 'utf8'));
const NOW = Date.UTC(2026, 10, 24, 18, 0, 0); // Tue 24 Nov 2026 18:00Z = 13:00 in New York

test('every real spent-limit failure from the ledgers is recognised, and no capacity, auth or unrelated text is', () => {
  for (const c of fixtures.cases) assert.equal(looksLikeSpentLimit(c.text), true, c.text);
  for (const text of fixtures.notSpent) assert.equal(looksLikeSpentLimit(text), false, text);
});

test('a spent limit is never retried as if it were capacity', () => {
  for (const c of fixtures.cases) assert.equal(looksLikeCapacity(c.text), false, c.text);
  assert.equal(looksLikeCapacity('429 Too Many Requests: rate limit exceeded, retry in a few seconds'), true);
});

test('classifyFailure names a spent limit QUOTA_SPENT and carries its reset time', (t) => {
  // The reset date in the text is read against today; a stale one means unknown.
  t.mock.method(Date, 'now', () => NOW);
  const e = classifyFailure('claude', { stderr: '', exitCode: 1, errors: ["You've hit your weekly limit · resets Nov 26, 10am (America/Toronto)"] });
  assert.equal(e.code, 'QUOTA_SPENT');
  assert.equal(e.detail.resetsAt, Date.UTC(2026, 10, 26, 15, 0, 0));
  assert.match(e.message, /spent its usage limit/);
  assert.match(e.message, /2026-11-26T15:00Z/);
  // Auth stays auth; anything else stays PEER_FAILED.
  assert.equal(classifyFailure('claude', { stderr: 'Not logged in', exitCode: 1 }).code, 'AUTH_REQUIRED');
  assert.equal(classifyFailure('omp', { stderr: 'boom', exitCode: 1 }).code, 'PEER_FAILED');
});

test('retry-after-ms is exact; an OpenCode "resets in 9d 11h" works without it', () => {
  const go = fixtures.cases.find((c) => c.retryAfterMs === 818985000);
  assert.deepEqual(parseReset(go.text, NOW), { resetsAt: NOW + 818985000, how: 'retry-after' });
  const noHeader = parseReset('429 OpenCode Go usage limit reached (monthly, resets in 9d 11h).', NOW);
  assert.deepEqual(noHeader, { resetsAt: NOW + (9 * 24 + 11) * 3600_000, how: 'relative' });
  assert.equal(parseReset('usage limit, resets in 45m', NOW).resetsAt, NOW + 45 * 60_000);
});

test('Claude\'s "resets Nov 26, 10am (America/Toronto)" is that wall time in that zone, standard time', () => {
  assert.equal(parseReset("You've hit your weekly limit · resets Nov 26, 10am (America/Toronto)", NOW).resetsAt, Date.UTC(2026, 10, 26, 15, 0, 0));
});

test('"resets 10am (America/Toronto)" is the next 10am there', () => {
  // 18:00Z is 13:00 in New York, so the next 10am is tomorrow's: 15:00Z on the 25th.
  assert.equal(parseReset("hit your weekly limit · resets 10am (America/Toronto)", NOW).resetsAt, Date.UTC(2026, 10, 25, 15, 0, 0));
  // Before 10am there, today's.
  assert.equal(parseReset("resets 10am (America/Toronto)", Date.UTC(2026, 10, 24, 12, 0, 0)).resetsAt, Date.UTC(2026, 10, 24, 15, 0, 0));
});

test('a date without a year is the next one that has not passed; in summer the offset is daylight time', () => {
  assert.equal(parseReset('resets Jun 3, 10am (America/Toronto)', Date.UTC(2026, 5, 1, 0, 0, 0)).resetsAt, Date.UTC(2026, 5, 3, 14, 0, 0));
  // Across New Year: Jan 2 on Dec 28 is next year's.
  assert.equal(parseReset('resets Jan 2, 10am (America/Toronto)', Date.UTC(2026, 11, 28, 0, 0, 0)).resetsAt, Date.UTC(2027, 0, 2, 15, 0, 0));
  // A date that passed days ago is a stale message, not a reset a year away: unknown.
  assert.equal(parseReset('resets Nov 19, 10am (America/Toronto)', NOW).resetsAt, null);
});

test('Codex "try again at Nov 12th, 2026 4:07 PM" is read in the host\'s own time zone', () => {
  const c = fixtures.cases.find((x) => /Nov 12th/.test(x.text));
  assert.equal(parseReset(c.text, Date.UTC(2026, 10, 10)).resetsAt, new Date(2026, 10, 12, 16, 7).getTime());
});

test('JSON bodies: resets_in_seconds and a resets_at epoch', () => {
  assert.equal(parseReset('{"error":{"type":"usage_limit_reached","resets_in_seconds":7200}}', NOW).resetsAt, NOW + 7200_000);
  assert.equal(parseReset('{"type":"usage_limit_reached","resets_at":1795600000}', NOW).resetsAt, 1795600000_000);
});

test('text with no reset time, or an absurd one, gives null so the fixed cooldown applies', () => {
  for (const c of fixtures.cases.filter((x) => x.noReset)) assert.equal(parseReset(c.text, NOW).resetsAt, null, c.text);
  assert.equal(parseReset('usage limit; resets in 900d', NOW).resetsAt, null);
  assert.equal(parseReset('usage limit; retry-after-ms=5', NOW).resetsAt, null, 'a few ms is not a quota reset');
  assert.equal(DEFAULT_COOLDOWN_MS, 60 * 60_000);
});
