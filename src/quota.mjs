// What a spent usage limit looks like in a failure's text, and when it ends.
// Pure text work, so exec.mjs can classify with it and the tests can pin it to
// real failure strings (test/fixtures/spent-limit-failures.json, from the
// ledgers of the fleet's hosts). The omp lanes have no usage API; the failure
// text is all there is, and it is what this reads.

// A spent limit lasts hours to weeks, so a retry only spends the round. Tight
// on purpose: a cooldown on a false positive blocks a healthy lane, while
// "rate limit exceeded" or "Rate limit reached ... try again in 20s" is
// capacity and is retried by the capacity path. exec.mjs keeps its own broader
// pattern for the opposite job (never retry anything that might be spent).
const SPENT_RE = new RegExp([
  'usage[ _-]?limit',
  'GoUsageLimitError',
  'hit your (?:\\w+ )?limit',
  '\\b(?:weekly|monthly|daily|hourly|5[- ]?hour)\\s+(?:usage\\s+)?limit',
  '\\b(?:usage|plan|spend(?:ing)?|account)\\s+limit\\s+(?:has been\\s+)?reached',
  'credit balance is too low',
  'purchase more credits',
  'requires more credits',
  '\\blimit is used up',
  'insufficient[ _-]?(?:credits?|funds?|quota)',
  '(?:quota|credits?) (?:has been |have been |is |are )?(?:exceeded|exhausted|depleted)',
  'exceeded your (?:current )?quota',
].join('|'), 'i');

export function looksLikeSpentLimit(text) {
  return SPENT_RE.test(text ?? '');
}

/** Cooldown when the failure names no reset time (MAGI_QUOTA_COOLDOWN_MS overrides it). */
export const DEFAULT_COOLDOWN_MS = 60 * 60_000;
const MIN_RESET_MS = 60_000;
const MAX_RESET_MS = 40 * 86_400_000;

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

// The offset of an IANA zone from UTC at an instant, from what Intl says the
// wall clock there reads. Null for a zone this runtime does not know.
function zoneOffsetMs(zone, utcMs) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(utcMs);
    const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(utcMs / 1000) * 1000;
  } catch { return null; }
}

// The instant a wall-clock time falls on in a zone (the host's own when none).
// Two passes settle the offset across a daylight-saving change.
function wallToUtc(zone, y, mo, d, h, mi) {
  if (!zone) return new Date(y, mo - 1, d, h, mi).getTime();
  let at = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 2; i++) {
    const off = zoneOffsetMs(zone, at);
    if (off == null) return null;
    at = Date.UTC(y, mo - 1, d, h, mi) - off;
  }
  return at;
}

// The calendar date it is in a zone right now.
function dateIn(zone, utcMs) {
  if (!zone) { const d = new Date(utcMs); return { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate() }; }
  const off = zoneOffsetMs(zone, utcMs);
  if (off == null) return null;
  const d = new Date(utcMs + off);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

const WALL_RE = /(?:resets?|(?:try|retry)(?:\s+again)?)\s+(?:at\s+|on\s+)?(?:([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*)?(?:(\d{4})[,\s]+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+\-]+)*)\))?/i;
const UNIT_RE = /(\d+)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\b/gi;
const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

/**
 * When the limit named in a failure text ends: {resetsAt (epoch ms) | null,
 * how}. Reads, in this order, a precise server figure (`retry-after-ms`,
 * `resets_in_seconds`, a `resets_at` epoch), a relative "resets in 9d 14h", and
 * a wall-clock "resets Nov 26, 10am (America/Toronto)" or "try again at Nov
 * 12th, 2026 4:07 PM" (the host's own zone when none is named). A figure under
 * a minute or over 40 days is not a quota reset: null, so the caller applies
 * its fixed cooldown.
 */
export function parseReset(text, now = Date.now()) {
  const t = String(text ?? '');
  const within = (at, how) => (Number.isFinite(at) && at >= now + MIN_RESET_MS && at <= now + MAX_RESET_MS ? { resetsAt: at, how } : { resetsAt: null, how: null });
  let m = /retry-after-ms[=:]\s*(\d+)/i.exec(t);
  if (m) return within(now + Number(m[1]), 'retry-after');
  m = /resets?_in_seconds"?\s*[:=]\s*(\d+)/i.exec(t);
  if (m) return within(now + Number(m[1]) * 1000, 'retry-after');
  m = /resets?_at"?\s*[:=]\s*"?(\d{10,13})\b/i.exec(t);
  if (m) return within(m[1].length === 10 ? Number(m[1]) * 1000 : Number(m[1]), 'epoch');
  m = /resets?\s+in\s+((?:\d+\s*[a-z]+[\s,]*)+)/i.exec(t);
  if (m) {
    let ms = 0;
    for (const u of m[1].matchAll(UNIT_RE)) ms += Number(u[1]) * UNIT_MS[u[2][0].toLowerCase()];
    if (ms > 0) return within(now + ms, 'relative');
  }
  m = WALL_RE.exec(t);
  if (m) {
    const [, monthWord, dayWord, yearWord, hourWord, minuteWord, meridiem, zone] = m;
    const month = monthWord ? MONTHS[monthWord.slice(0, 3).toLowerCase()] : null;
    if (monthWord && !month) return { resetsAt: null, how: null };
    const hour = (Number(hourWord) % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
    const minute = minuteWord ? Number(minuteWord) : 0;
    const today = dateIn(zone ?? null, now);
    if (!today) return { resetsAt: null, how: null };
    let at;
    if (month) {
      const day = Number(dayWord);
      const year = yearWord ? Number(yearWord) : today.y;
      at = wallToUtc(zone ?? null, year, month, day, hour, minute);
      // No year given: the date that has not passed (a month-old date means next year).
      if (!yearWord && at != null && at < now - 12 * 3_600_000) at = wallToUtc(zone ?? null, year + 1, month, day, hour, minute);
    } else {
      at = wallToUtc(zone ?? null, today.y, today.mo, today.d, hour, minute);
      if (at != null && at <= now) {
        const next = new Date(Date.UTC(today.y, today.mo - 1, today.d + 1));
        at = wallToUtc(zone ?? null, next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), hour, minute);
      }
    }
    return at == null ? { resetsAt: null, how: null } : within(at, 'wall-clock');
  }
  return { resetsAt: null, how: null };
}

/** The reset as a short UTC stamp for messages: 2026-11-26T15:00Z. */
export function stamp(ms) {
  return new Date(ms).toISOString().slice(0, 16) + 'Z';
}
