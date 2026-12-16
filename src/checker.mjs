import { ProviderError } from './model.mjs';
import { requestJson } from './http.mjs';
import { chromeBatch } from './chrome.mjs';

export function createChecker({ providers, accounts, env = process.env, fetcher = fetch, now = Date.now, ttlMs = 60_000, openChromeBatch = chromeBatch }) {
  const success = new Map();
  const cache = new Map();
  const inflight = new Map();

  async function collect(account, timestamp, browser) {
    const provider = providers.get(account.provider);
    const base = { id: account.id, provider: provider.id, label: account.label,
      ...(provider.kind === 'balance' && { kind: 'balance' }),
      canConnect: typeof provider.browserEntry === 'function' && Boolean(provider.browserEntry(account)) && !['cli', 'cookie'].includes(account.options.source) };
    const controller = new AbortController();
    const { signal } = controller;
    let timeout;
    try {
      const deadline = new Promise((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new ProviderError('Provider check timed out.'));
        }, 18_000);
      });
      const data = await Promise.race([deadline, provider.collect(account, {
        env, now: timestamp, signal,
        request: (url, options) => requestJson(url, { ...options, fetcher, signal }),
        browser,
      })]);
      const hasBalance = Array.isArray(data?.balances) && data.balances.length > 0;
      if (!data || !Array.isArray(data.quotas) || (!hasBalance && !data.quotas.length && !data.tokenUsage && !data.tokenUsageGroups?.some(group => group.tokenUsage))) {
        throw new ProviderError('The source returned no supported quota or usage data.');
      }
      const { quotaRecordedAt, ...usage } = data;
      const previous = success.get(account.id);
      const usePrevious = previous && ((!hasBalance && !data.quotas.length) || (quotaRecordedAt && quotaRecordedAt < previous.checkedAt));
      if (usePrevious) return { ...previous, status: 'stale', message: data.message,
        tokenUsage: data.tokenUsage ?? previous.tokenUsage, tokenUsageGroups: data.tokenUsageGroups ?? previous.tokenUsageGroups };
      const status = quotaRecordedAt ? 'stale' : data.quotas.length || hasBalance ? 'ok' : 'partial';
      const result = { ...usage, ...base, status, checkedAt: quotaRecordedAt ?? new Date(now()).toISOString() };
      if (status === 'ok') success.set(account.id, result);
      return result;
    } catch (error) {
      const message = error instanceof ProviderError ? error.message : 'Provider check failed.';
      const previous = success.get(account.id);
      if (previous) return { ...previous, status: 'stale', message };
      return { ...base, status: 'unavailable', quotas: [], message, checkedAt: new Date(now()).toISOString() };
    } finally { clearTimeout(timeout); }
  }

  async function get(account, force, browser) {
    const timestamp = now();
    if (inflight.has(account.id)) return inflight.get(account.id);
    const cached = cache.get(account.id);
    if (!force && cached && timestamp < cached.expires) return cached.result;
    const pending = collect(account, timestamp, browser);
    inflight.set(account.id, pending);
    try {
      const result = await pending;
      cache.set(account.id, { result, expires: now() + ttlMs });
      return result;
    } finally { inflight.delete(account.id); }
  }

  return async ({ accountId, force = false } = {}) => {
    const selected = accountId ? accounts.filter(account => account.id === accountId) : accounts;
    if (!selected.length) throw new ProviderError('Unknown account ID.');
    const windowed = await Promise.all(selected.map(account => providers.get(account.provider).browserWindow?.(account, env)));
    const windowedAccounts = selected.filter((_, index) => windowed[index]);
    const chrome = openChromeBatch(env, { windowedAccounts });
    try {
      return { accounts: await Promise.all(selected.map(account => get(account, force, chrome))), generatedAt: new Date(now()).toISOString() };
    } finally { await chrome.close(); }
  };
}
