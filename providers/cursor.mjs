import { credential } from '../src/http.mjs';
import { historyRange } from '../src/history.mjs';
import { count, iso, makeTokenUsage, number, ProviderError, quota } from '../src/model.mjs';

const origin = 'https://cursor.com';
const usagePage = `${origin}/dashboard?tab=usage`;
const pageSize = 1000;

function remaining(value) {
  const percent = number(value);
  return percent !== null && percent >= 0 ? Math.max(0, 100 - percent) : null;
}

export function parseCursorSummary(summary) {
  const quotas = [];
  const resetAt = summary?.billingCycleEnd;
  const plan = summary?.individualUsage?.plan;
  const overall = summary?.individualUsage?.overall ?? summary?.teamUsage?.pooled;
  const add = (id, pool, percent, details) => {
    const used = count(details?.used);
    const limit = count(details?.limit);
    const left = limit > 0 && used !== null ? Math.max(0, limit - used) : null;
    const remainingPercent = remaining(percent) ?? (left === null ? null : left / limit * 100);
    if (remainingPercent === null) return;
    quotas.push(quota({ id, pool, window: 'Billing cycle', resetAt, remainingPercent }));
  };
  add('plan', 'Included plan', plan?.totalPercentUsed, count(plan?.limit) > 0 ? plan : overall);
  add('auto', 'Cursor models', plan?.autoPercentUsed);
  add('api', 'Other models', plan?.apiPercentUsed);
  return quotas;
}

export function parseGrok(data, now) {
  const hasLimit = typeof data?.includedLimitZero === 'boolean' ? !data.includedLimitZero : data?.hasNonZeroIncludedLimit;
  const resetAt = iso(data?.nextResetTimestampUtc);
  const expiresAt = iso(data?.sandTrialExpiresAt);
  const paid = hasLimit === true || (hasLimit === undefined && resetAt && !expiresAt);
  const trial = !paid && expiresAt && Date.parse(expiresAt) > now;
  const remainingPercent = remaining(data?.usagePercent);
  if ((!paid && !trial) || remainingPercent === null) return null;
  return quota({ id: 'grok-bot', pool: 'Grok Bot', window: paid ? 'Weekly' : 'Trial', remainingPercent,
    resetAt: paid ? resetAt : null, expiresAt: trial ? expiresAt : null, durationMinutes: paid ? 10080 : null });
}

export async function cursorEvents(request, range, maxPages = 20) {
  const rows = [];
  const seen = new Set();
  let expected = null;
  let received = 0;
  let previousTail;
  for (let page = 1; page <= maxPages; page++) {
    const data = await request('/api/dashboard/get-filtered-usage-events', {
      startDate: range.start, endDate: range.end, page, pageSize,
    });
    if (!data || typeof data !== 'object' || Array.isArray(data)) break;
    if (!Object.keys(data).length && page === 1) return { rows, complete: true };
    const total = count(data.totalUsageEventsCount);
    if (total === null || (expected !== null && expected !== total)) break;
    expected = total;
    const chunk = data.usageEventsDisplay ?? [];
    if (!Array.isArray(chunk)) break;
    if (chunk.some(event => !event || typeof event !== 'object' || Array.isArray(event))) break;
    const tail = chunk.length ? JSON.stringify(chunk.at(-1)) : undefined;
    let index = 0;
    for (const event of chunk) {
      const isBoundaryRepeat = index++ === 0 && previousTail === JSON.stringify(event);
      const id = event.id ?? event.usageEventId;
      if (isBoundaryRepeat || (id && seen.has(id))) continue;
      if (id) seen.add(id);
      received++;
      const tokens = event.tokenUsage;
      if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) continue;
      rows.push({ input: tokens.inputTokens, output: tokens.outputTokens, cacheRead: tokens.cacheReadTokens, cacheWrite: tokens.cacheWriteTokens });
    }
    previousTail = tail;
    if (received === expected) return { rows, complete: true };
    if (received > expected || !chunk.length || chunk.length < pageSize) break;
  }
  return { rows, complete: false };
}

async function collectCursor(get, account, now) {
    const range = historyRange(account, now);
    const [summary, grok, events] = await Promise.allSettled([
      get('/api/usage-summary'), get('/api/dashboard/get-sand-usage-status', {}),
      account.options.tokens === false ? Promise.resolve(null) : cursorEvents(get, range),
    ]);
    const quotas = parseCursorSummary(summary.value);
    const grokQuota = parseGrok(grok.value, now);
    if (grokQuota) quotas.push(grokQuota);
    let tokenUsage = null;
    let tokenNote = 'Cursor token history is disabled for this account.';
    if (account.options.tokens !== false) {
      const history = events.value;
      if (history?.rows.length) {
        tokenUsage = makeTokenUsage({ scope: 'Cursor account usage events', startAt: range.start, endAt: range.end,
          rows: history.rows, partial: !history.complete, note: history.complete ? undefined : 'Only the retrieved pages are included.' });
      } else tokenNote = history?.complete ? 'Cursor returned no token-bearing events in this period.' : 'Cursor token history could not be loaded.';
    }
    if (!quotas.length && !tokenUsage) throw summary.reason ?? new ProviderError('Cursor returned no supported quota windows.');
    const issues = [];
    if (summary.status === 'rejected') issues.push('Billing-cycle quota is unavailable.');
    if (grok.status === 'rejected') issues.push('Grok Bot quota is unavailable.');
    return { source: 'Cursor dashboard', quotas, tokenUsage, tokenNote, message: issues.join(' ') || undefined };
}

export default {
  apiVersion: 1, id: 'cursor', label: 'Cursor', browserEntry: () => usagePage,
  async collect(account, { env, request, now, browser, signal }) {
    const cookie = credential(account, env, 'cookieEnv', 'QUOTA_CURSOR_COOKIE');
    if (account.options.source === 'cookie') {
      if (!cookie) throw new ProviderError('Legacy cookie mode needs a configured Cursor session header.');
      const get = (path, body) => request(`${origin}${path}`, {
        method: body === undefined ? 'GET' : 'POST', body, headers: { cookie, origin, referer: `${origin}/dashboard` },
      });
      return collectCursor(get, account, now);
    }
    return browser.withPage(account, usagePage, page => collectCursor(
      (path, body) => page.request(path, { method: body === undefined ? 'GET' : 'POST', body }), account, now,
    ), signal);
  },
};
