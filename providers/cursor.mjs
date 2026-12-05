import { credential } from '../src/http.mjs';
import { eventTime, historyRange } from '../src/history.mjs';
import { count, estimateTotalTokens, iso, makeTokenUsage, number, ProviderError, quota, tokenFields } from '../src/model.mjs';

const origin = 'https://cursor.com';
const usagePage = `${origin}/dashboard/usage`;
const dailyTokensPath = '/api/dashboard/get-daily-spend-by-category';
const spendType = { included: 2, total: 3 };
const pageSize = 1000;
const weekMs = 7 * 86_400_000;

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

function includedEvent(event) {
  if (typeof event.usageType === 'string' && event.usageType) return event.usageType.toLowerCase() === 'included';
  return typeof event.kind === 'string' && event.kind ? /^USAGE_EVENT_KIND_INCLUDED(?:_|$)/i.test(event.kind) : null;
}

export async function cursorEvents(request, range, maxPages = 20, deadline = Infinity) {
  const rows = [];
  const seen = new Set();
  let expected = null;
  let received = 0;
  let previousTail;
  let pending = [];
  for (let page = 1; page <= maxPages; page++) {
    if (!pending.length) {
      const timeoutMs = Math.min(4000, deadline - Date.now());
      if (timeoutMs <= 0) break;
      const remainingPages = expected === null ? 1 : Math.ceil((expected - received) / pageSize);
      const batchSize = Math.min(3, remainingPages, maxPages - page + 1);
      pending = await Promise.allSettled(Array.from({ length: batchSize }, async (_, offset) =>
        request('/api/dashboard/get-filtered-usage-events', {
          startDate: range.start, endDate: range.end, page: page + offset, pageSize,
        }, timeoutMs)));
    }
    const result = pending.shift();
    if (result.status === 'rejected') {
      if (!rows.length) throw result.reason;
      break;
    }
    const data = result.value;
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
      const row = { input: count(tokens?.inputTokens), output: count(tokens?.outputTokens),
        cacheRead: count(tokens?.cacheReadTokens), cacheWrite: count(tokens?.cacheWriteTokens) };
      if (Object.values(row).some(value => value !== null)) rows.push({
        ...row, id, at: eventTime(event.timestamp), included: includedEvent(event),
        group: /^grok[-_ ]bot(?:[-_ ]|$)/i.test(event.model ?? '') ? 'grok-bot' : 'plan',
      });
    }
    previousTail = tail;
    if (received === expected) return { rows, complete: true };
    if (received > expected || !chunk.length || chunk.length < pageSize) break;
  }
  return { rows, complete: false };
}

function currentWindow(start, reset, now) {
  if (start === null || reset === null || start >= now || reset < now) return null;
  return { start, end: now };
}

function estimateAllowance(rows, percentUsed, partial) {
  if (!(percentUsed > 0 && percentUsed <= 100)) return undefined;
  let includedTokens = 0;
  for (const row of rows) {
    if (row.included !== true) continue;
    for (const field of tokenFields) includedTokens += row[field] ?? 0;
  }
  const total = estimateTotalTokens(includedTokens, percentUsed);
  if (total === null) return undefined;
  return { estimatedTotalTokens: total, estimatePartial: partial || rows.some(row => row.included === null) };
}

function groupHistory(histories, id, range) {
  const applicable = histories.filter(({ segment }) => segment.start >= range.start);
  const complete = applicable.every(({ history }) => history?.complete);
  const seen = new Set();
  const rows = applicable.flatMap(({ history }) => (history?.rows ?? []).filter(row => {
    if (row.group !== id || (row.at !== null && (row.at < range.start || row.at > range.end)) || (row.id && seen.has(row.id))) return false;
    if (row.id) seen.add(row.id);
    return true;
  }));
  return { rows, complete };
}

function sumDashboardTokens(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (!Object.keys(data).length) return 0;
  if (!Array.isArray(data.dailySpend)) return null;
  let tokens = 0;
  for (const day of data.dailySpend) {
    const total = count(day?.totalTokens);
    if (total === null) return null;
    tokens += total;
  }
  return count(tokens);
}

async function dashboardTokenTotals(get, groups, deadline) {
  const query = async (path, body) => {
    const timeoutMs = Math.min(5000, deadline - Date.now());
    return timeoutMs > 0 ? get(path, body, timeoutMs) : null;
  };
  const me = await query('/api/unified-dashboard/get-unified-me', {}).catch(() => null);
  const userId = count(me?.dashboard?.userId);
  if (!userId) return new Map();
  const results = await Promise.all(groups.map(async ({ id, product, range, estimateRange, used }) => {
    const read = (period, type) => query(dailyTokensPath, {
      userId, groupBy: 1, spendType: type, products: [product], periodStartMs: period.start, periodEndMs: period.end,
    }).then(sumDashboardTokens, () => null);
    const [total, included] = await Promise.all([
      read(range, spendType.total),
      estimateRange && used > 0 ? read(estimateRange, spendType.included) : null,
    ]);
    return [id, { total, included }];
  }));
  return new Map(results);
}

async function cursorTokenGroups(get, account, now, historyDeadline, summary, grok, quotas) {
  const fallback = historyRange(account, now);
  const configured = count(account.options.historyDays) === null ? null : fallback;
  const billing = currentWindow(eventTime(summary?.billingCycleStart), eventTime(summary?.billingCycleEnd), now);
  const grokQuota = quotas.find(item => item.id === 'grok-bot');
  const grokReset = eventTime(grokQuota?.resetAt);
  const week = grokReset === null ? null : currentWindow(grokReset - weekMs, grokReset, now);
  const planPercent = number(summary?.individualUsage?.plan?.totalPercentUsed);
  const groups = [
    { id: 'plan', product: 'cursor', label: 'Cursor plan', range: configured ?? billing ?? fallback, estimateRange: billing, used: planPercent },
    { id: 'grok-bot', product: 'sand', label: 'Grok Bot', range: configured ?? week ?? fallback, estimateRange: week, used: number(grok?.usagePercent) },
  ];
  const starts = [...new Set(groups.flatMap(({ range, estimateRange }) => estimateRange ? [range.start, estimateRange.start] : [range.start]))].sort((a, b) => a - b);
  // Separate the older dates so a busy Grok Bot week cannot fill all pages for the billing cycle.
  const segments = starts.map((start, index) => ({ start, end: starts[index + 1] ?? now }));
  const [histories, totals] = await Promise.all([
    Promise.all(segments.map(async segment => ({ segment,
      history: await cursorEvents(get, segment, Math.floor(20 / segments.length), historyDeadline).catch(() => null),
    }))),
    dashboardTokenTotals(get, groups, historyDeadline),
  ]);
  const estimates = new Map();
  const tokenUsageGroups = groups.map(({ id, label, range, estimateRange, used }) => {
    const reading = groupHistory(histories, id, range);
    const { total = null, included = null } = totals.get(id) ?? {};
    if (estimateRange && used > 0) {
      if (included !== null) {
        const estimatedTotalTokens = estimateTotalTokens(included, used);
        if (estimatedTotalTokens !== null) estimates.set(id, { estimatedTotalTokens });
      } else {
        const sample = range.start === estimateRange.start ? reading : groupHistory(histories, id, estimateRange);
        if (sample.complete) {
          const estimate = estimateAllowance(sample.rows, used, false);
          if (estimate) estimates.set(id, estimate);
        }
      }
    }
    const { rows, complete } = reading;
    if (!rows.length && total === null) return { label, tokenNote: complete ? 'No token-bearing events in this period.' : 'This period’s token history is incomplete.' };
    const tokenUsage = makeTokenUsage({ scope: 'Cursor dashboard usage events', startAt: range.start, endAt: range.end, rows });
    const eventTotal = tokenFields.reduce((sum, field) => sum + (tokenUsage[field] ?? 0), 0);
    tokenUsage.partial = !complete || (total !== null && eventTotal !== total);
    if (total !== null) tokenUsage.dashboardTotalTokens = total;
    if (tokenUsage.partial) tokenUsage.note = total === null ? 'Only the retrieved pages are included.' : 'The event breakdown can differ from the dashboard total.';
    return { label, tokenUsage };
  });
  return { tokenUsageGroups, estimates };
}

async function collectCursor(get, account, now, historyDeadline) {
  const [summary, grok] = await Promise.allSettled([get('/api/usage-summary'), get('/api/dashboard/get-sand-usage-status', {})]);
  const quotas = parseCursorSummary(summary.value);
  const grokQuota = parseGrok(grok.value, now);
  if (grokQuota) quotas.push(grokQuota);
  const tokensEnabled = account.options.tokens !== false;
  const { tokenUsageGroups, estimates } = tokensEnabled
    ? await cursorTokenGroups(get, account, now, historyDeadline, summary.value, grok.value, quotas) : {};
  if (!quotas.length && !tokenUsageGroups?.some(group => group.tokenUsage)) {
    throw summary.reason ?? new ProviderError('Cursor returned no supported quota windows or token events.');
  }
  const issues = [];
  if (summary.status === 'rejected') issues.push('Billing-cycle quota is unavailable.');
  if (grok.status === 'rejected') issues.push('Grok Bot quota is unavailable.');
  return { source: 'Cursor dashboard', quotas: quotas.map(item => ({ ...item, ...estimates?.get(item.id) })),
    tokenUsageGroups, tokenNote: tokensEnabled ? undefined : 'Cursor token history is disabled for this account.',
    message: issues.join(' ') || undefined };
}

export default {
  apiVersion: 1, id: 'cursor', label: 'Cursor', browserEntry: () => usagePage,
  async collect(account, { env, request, now, browser, signal }) {
    const historyDeadline = Date.now() + 14_000;
    const cookie = credential(account, env, 'cookieEnv', 'QUOTA_CURSOR_COOKIE');
    if (account.options.source === 'cookie') {
      if (!cookie) throw new ProviderError('Legacy cookie mode needs a configured Cursor session header.');
      const get = (path, body, timeoutMs) => request(`${origin}${path}`, {
        method: body === undefined ? 'GET' : 'POST', body, timeoutMs, headers: { cookie, origin, referer: `${origin}/dashboard` },
      });
      return collectCursor(get, account, now, historyDeadline);
    }
    return browser.withPage(account, usagePage, page => collectCursor(
      (path, body, timeoutMs) => page.request(path, { method: body === undefined ? 'GET' : 'POST', body, timeoutMs }), account, now, historyDeadline,
    ), signal);
  },
};
