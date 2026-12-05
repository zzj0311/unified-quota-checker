import { homedir } from 'node:os';
import { join } from 'node:path';
import { credential } from '../src/http.mjs';
import { eventTime, historyRange, readHistory } from '../src/history.mjs';
import { count, number, ProviderError, quota, windowLabel } from '../src/model.mjs';

const pool = 'Kimi membership';
const week = 10080;
const billingPath = '/apiv2/kimi.gateway.billing.v1.BillingService/GetUsages';
const subscriptionPath = '/apiv2/kimi.gateway.membership.v2.MembershipService/GetSubscriptionStats';

function kimiDomain(account) {
  const region = account.options.region ?? 'china';
  if (!['international', 'china'].includes(region)) throw new ProviderError('Set Kimi region to china or international.');
  return region === 'international' ? 'kimi.ai' : 'kimi.com';
}

function usagePage(account) {
  return `https://www.${kimiDomain(account)}/membership/subscription?tab=quota`;
}

function ratioQuota(id, label, durationMinutes, used, resetAt) {
  const ratio = number(used);
  if (ratio === null || ratio < 0) return null;
  return quota({ id, pool, window: label, durationMinutes, remainingPercent: 100 * Math.max(0, 1 - ratio), resetAt });
}

function requestsQuota(id, durationMinutes, detail) {
  const limit = count(detail?.limit);
  const used = count(detail?.used);
  const left = count(detail?.remaining) ?? (used !== null && limit !== null ? Math.max(0, limit - used) : null);
  if (!limit || left === null || left > limit) return null;
  return quota({ id, pool, window: windowLabel(durationMinutes), durationMinutes, unit: 'requests', remaining: left, limit,
    remainingPercent: (left / limit) * 100, resetAt: detail.resetTime ?? detail.reset_time ?? detail.resetAt });
}

export function parseKimi(data, stats) {
  const rows = new Map();
  const add = row => { if (row) rows.set(row.id, row); };
  const ratios = Array.isArray(data?.usages) ? null : data?.usages;
  for (const [key, id, label, minutes] of [
    ['limit_5h', '5h', '5-hour', 300], ['limit_7d', 'weekly', 'Weekly', week], ['limit_month_total', 'monthly', 'Monthly total', null],
  ]) add(ratioQuota(id, label, minutes, ratios?.[key]?.used_ratio, ratios?.[key]?.reset_time));

  const balance = stats?.subscriptionBalance;
  if (!rows.has('monthly') && [undefined, 'FEATURE_OMNI'].includes(balance?.feature) && [undefined, 'SUBSCRIPTION'].includes(balance?.type)) {
    add(ratioQuota('monthly', 'Monthly total', null, balance?.amountUsedRatio, balance?.expireTime));
  }
  const web = Array.isArray(data?.usages) ? data.usages.find(item => item?.scope === 'FEATURE_CODING') : null;
  const legacy = [requestsQuota('weekly', week, data?.usage ?? web?.detail)];
  const limits = data?.limits ?? web?.limits;
  for (const item of Array.isArray(limits) ? limits : []) {
    const multiplier = { TIME_UNIT_MINUTE: 1, TIME_UNIT_HOUR: 60, TIME_UNIT_DAY: 1440 }[item?.window?.timeUnit];
    const minutes = count(count(item?.window?.duration) * multiplier);
    if (!minutes) continue;
    const id = minutes === 300 ? '5h' : minutes === week ? 'weekly' : `${minutes}m`;
    legacy.push(requestsQuota(id, minutes, item.detail));
  }
  for (const row of legacy.filter(Boolean)) {
    const current = rows.get(row.id);
    const sameWindow = current?.resetAt && row.resetAt && Math.abs(Date.parse(current.resetAt) - Date.parse(row.resetAt)) <= 2000;
    if (!current || (sameWindow && row.remainingPercent < current.remainingPercent)) add(row);
  }
  const weekly = stats?.ratelimitCode7d;
  if (!rows.has('weekly') && weekly?.enabled === true) add(ratioQuota('weekly', 'Weekly', week, weekly.ratio, weekly.resetTime));
  return [...rows.values()];
}

export function kimiHistoryReader() {
  return event => {
    if (event?.type !== 'usage.record' || event.usageScope !== 'turn') return null;
    const timestamp = eventTime(event.time);
    if (timestamp === null || !event.usage) return null;
    const usage = event.usage;
    return { timestamp, input: usage.inputOther, output: usage.output, cacheRead: usage.inputCacheRead, cacheWrite: usage.inputCacheCreation };
  };
}

export default {
  apiVersion: 1, id: 'kimi', label: 'Kimi', browserEntry: usagePage,
  async collect(account, { env, request, now, signal, browser }) {
    const token = credential(account, env, 'webTokenEnv', 'QUOTA_KIMI_WEB_TOKEN');
    const key = credential(account, env, 'apiKeyEnv', 'KIMI_CODE_API_KEY');
    const apiMode = !['web', 'chrome'].includes(account.options.source) && Boolean(key);
    const domain = kimiDomain(account);
    const web = (path, body) => request(`https://www.${domain}${path}`, {
      method: 'POST', body, headers: { authorization: `Bearer ${token}`, 'connect-protocol-version': '1',
        'x-msh-platform': 'web', 'x-language': 'en-US', 'r-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone },
    });
    const tokenMode = !apiMode && token && account.options.source === 'web';
    const browserMode = !apiMode && !tokenMode;
    let quotasTask;
    if (apiMode) {
      quotasTask = request(`https://api.${domain}/coding/v1/usages`, { headers: { authorization: `Bearer ${key}` } })
        .then(data => parseKimi(data));
    } else if (tokenMode) {
      quotasTask = Promise.allSettled([web(billingPath, { scope: ['FEATURE_CODING'] }), web(subscriptionPath, {})])
        .then(([data, stats]) => {
          const quotas = parseKimi(data.value, stats.value);
          if (!quotas.length && (data.reason || stats.reason)) throw data.reason ?? stats.reason;
          return quotas;
        });
    } else {
      quotasTask = browser.withPage(account, usagePage(account), async page => {
        const [data, stats] = await Promise.all([page.response(billingPath), page.response(subscriptionPath)]);
        return parseKimi(data, stats);
      }, signal, [billingPath, subscriptionPath]);
    }
    const range = historyRange(account, now);
    const home = account.options.historyHome ?? env.KIMI_CODE_HOME ?? join(homedir(), '.kimi-code');
    const [data, usage] = await Promise.allSettled([
      quotasTask, readHistory({ root: join(home, 'sessions'), matches: file => /[/\\]wire\.jsonl$/i.test(file),
        makeReader: kimiHistoryReader, range, scope: 'Local Kimi Code session logs', signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]) }),
    ]);
    const quotas = data.value ?? [];
    const tokenUsage = usage.value ?? null;
    const message = data.reason instanceof ProviderError ? data.reason.message
      : browserMode ? 'Chrome did not return Kimi membership quota. Check the sign-in or use a Kimi Code API key.' : 'Kimi membership limits are unavailable.';
    if (!quotas.length && !tokenUsage) throw new ProviderError(message);
    return { source: apiMode ? 'Kimi Code usage endpoint' : browserMode ? 'Kimi membership in Chrome' : 'Kimi membership', quotas, tokenUsage,
      message: quotas.length ? undefined : message, tokenNote: tokenUsage ? undefined : 'No recent local Kimi Code token records are available.' };
  },
};
