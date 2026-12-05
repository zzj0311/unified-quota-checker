import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { count, estimateTotalTokens, makeTokenUsage, ProviderError, quota, usedToRemaining, windowLabel } from '../src/model.mjs';
import { childEnvironment, codexRpc } from '../src/process.mjs';
import { eventTime, historyRange, readHistoryEvents } from '../src/history.mjs';

const usagePage = 'https://chatgpt.com/codex/cloud/settings/analytics#usage';
const usageResponse = '/backend-api/wham/usage';
const usageEndpoint = new URL(usageResponse, usagePage).href;
const chromeSource = 'Codex usage page in Chrome';
const authSource = 'Codex sign-in';
const weekMs = 7 * 86_400_000;
const historyScope = 'Local Codex session logs';

function codexHome(account, env) {
  return resolve(account.options.home ?? env.CODEX_HOME ?? join(homedir(), '.codex'));
}

function usesAuthFile(account) {
  return account.options.source === 'auth' || (!account.options.source && account.id === 'chatgpt');
}

export function parseLimits(data) {
  const pools = new Map(Object.entries(data?.rateLimitsByLimitId ?? {}).filter(([, value]) => value && typeof value === 'object'));
  if (data?.rateLimits) {
    const key = data.rateLimits.limitId ?? 'codex';
    if (!pools.has(key)) pools.set(key, data.rateLimits);
  }
  return [...pools].flatMap(([key, limits]) => ['primary', 'secondary'].flatMap(window => {
    const entry = limits[window];
    if (!entry) return [];
    const remainingPercent = usedToRemaining(entry.usedPercent);
    const durationMinutes = count(entry.windowDurationMins);
    if (remainingPercent === null && !entry.resetsAt) return [];
    return [quota({
      id: `${key}-${window}`, pool: limits.limitName || (key === 'codex' ? 'Codex' : key),
      window: windowLabel(durationMinutes, window === 'primary' ? 'Primary window' : 'Secondary window'),
      durationMinutes, resetAt: entry.resetsAt, remainingPercent,
    })];
  }));
}

export function parseWebCodex(data) {
  if (!data || typeof data !== 'object') return [];
  const translate = (item, ids) => {
    if (!item) return null;
    const convert = window => window && ({
      usedPercent: window.used_percent,
      windowDurationMins: count(window.limit_window_seconds) === null ? null : Math.round(Number(window.limit_window_seconds) / 60),
      resetsAt: window.reset_at,
    });
    return { ...ids, primary: convert(item.primary_window), secondary: convert(item.secondary_window) };
  };
  const extras = Array.isArray(data.additional_rate_limits) ? data.additional_rate_limits : [];
  const rateLimitsByLimitId = Object.fromEntries(extras.flatMap((item, index) => {
    const id = item?.metered_feature ?? item?.limit_id ?? `codex-feature-${index}`;
    const mapped = translate(item?.rate_limit, { limitName: item?.limit_name, limitId: id });
    return mapped ? [[id, mapped]] : [];
  }));
  return parseLimits({ rateLimits: translate(data.rate_limit, { limitId: 'codex' }), rateLimitsByLimitId });
}

async function browserLimits(account, browser, signal) {
  return browser.withPage(account, usagePage, async page => {
    const quotas = parseWebCodex(await page.response(usageResponse, 8000));
    if (quotas.length) return quotas;
    const { status, httpStatus } = await page.status();
    if (status === 'signed-out') throw new ProviderError('Sign in to ChatGPT using Connect with Chrome in the tray.');
    if (status === 'verification') throw new ProviderError('Open Connect with Chrome and complete ChatGPT’s browser verification, then close that window and refresh.');
    if (status === 'redirected') throw new ProviderError('Chrome was redirected away from the Codex usage page.');
    if (httpStatus >= 400) throw new ProviderError(`The Codex Usage page returned HTTP ${httpStatus} in Chrome. Use Connect with Chrome to check whether the Usage tab opens.`);
    throw new ProviderError('The Codex usage page opened in Chrome but did not return subscription limits.');
  }, signal, [usageResponse]);
}

async function authHeaders(home, signal) {
  let auth;
  try { auth = JSON.parse((await readFile(join(home, 'auth.json'), { encoding: 'utf8', signal })).replace(/^\uFEFF/, '')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new ProviderError('Could not read the existing Codex sign-in file.');
  }
  const { access_token: token, account_id: account } = auth?.tokens ?? {};
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/=-]{1,16384}$/.test(token)) return null;
  if (account != null && account !== '' && (typeof account !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(account))) return null;
  return { authorization: `Bearer ${token}`, ...(account && { 'chatgpt-account-id': account }) };
}

async function liveLimits(account, home, { browser, request, signal }) {
  const source = account.options.source;
  if (usesAuthFile(account)) {
    const headers = await authHeaders(home, signal);
    if (headers) {
      let data;
      try { data = await request(usageEndpoint, { headers }); }
      catch (error) {
        if (/HTTP 401\b/.test(error.message)) throw new ProviderError('ChatGPT rejected the saved sign-in. Open Codex to renew it.');
        if (/HTTP 403\b/.test(error.message)) throw new ProviderError('ChatGPT refused the saved Codex sign-in (HTTP 403).');
        throw error;
      }
      const quotas = parseWebCodex(data);
      if (!quotas.length) throw new ProviderError('The Codex sign-in returned no supported subscription limits.');
      return { quotas, source: authSource };
    }
    if (source === 'auth') throw new ProviderError('No ChatGPT sign-in was found in the configured Codex auth.json.');
  }
  return { quotas: await browserLimits(account, browser, signal), source: chromeSource };
}

export function codexHistoryReader() {
  let last = {};
  return event => {
    if (event?.type !== 'event_msg' || event.payload?.type !== 'token_count') return null;
    const info = event.payload.info;
    const timestamp = eventTime(event.timestamp);
    if (timestamp === null || !info) return null;
    const current = info.total_token_usage ?? {};
    const latest = info.last_token_usage ?? {};
    const deltas = {};
    for (const key of ['input_tokens', 'cached_input_tokens', 'output_tokens', 'cache_write_input_tokens']) {
      const total = count(current[key]);
      if (total !== null && last[key] !== undefined) deltas[key] = total >= last[key] ? total - last[key] : count(latest[key]);
      else deltas[key] = count(latest[key]) ?? total;
      if (total !== null) last[key] = total;
    }
    if (Object.values(deltas).every(value => value === null || value === 0)) return null;
    const cacheRead = deltas.cached_input_tokens;
    const limits = event.payload.rate_limits;
    const mainLimits = !limits?.limit_id || limits.limit_id === 'codex' ? limits : null;
    return {
      timestamp,
      input: deltas.input_tokens === null || cacheRead === null ? null : Math.max(0, deltas.input_tokens - cacheRead),
      output: deltas.output_tokens, cacheRead, cacheWrite: deltas.cache_write_input_tokens,
      tokensForEstimate: (deltas.input_tokens ?? cacheRead ?? 0) + (deltas.output_tokens ?? 0),
      primaryReset: eventTime(mainLimits?.primary?.resets_at),
      secondaryReset: eventTime(mainLimits?.secondary?.resets_at),
    };
  };
}

function estimateCodexQuotas(quotas, rows, now) {
  return quotas.map(item => {
    const resetField = { 'codex-primary': 'primaryReset', 'codex-secondary': 'secondaryReset' }[item.id];
    const reset = eventTime(item.resetAt);
    const remaining = item.remainingPercent;
    if (!resetField || reset === null || !item.durationMinutes || !(remaining > 0 && remaining < 100)) return item;
    const start = reset - item.durationMinutes * 60_000;
    if (now < start || now >= reset) return item;
    const tokensUsed = rows.reduce((sum, row) => row[resetField] === reset && row.timestamp >= start && row.timestamp <= now
      ? sum + row.tokensForEstimate : sum, 0);
    const estimate = estimateTotalTokens(tokensUsed, 100 - remaining);
    if (estimate === null) return item;
    return { ...item, estimatedTotalTokens: estimate, estimatePartial: true,
      estimateNote: 'Based on tokens recorded in local Codex sessions for this window. Activity from other devices or shared ChatGPT usage can also affect the meter.' };
  });
}

export function codexRecordedLimits(event, now) {
  if (event?.type !== 'event_msg' || event.payload?.type !== 'token_count') return null;
  const timestamp = eventTime(event.timestamp);
  const raw = event.payload.rate_limits;
  if (timestamp === null || timestamp > now || now - timestamp > weekMs || !raw) return null;
  if (raw.limit_id && raw.limit_id !== 'codex') return null;
  const convert = item => item && ({ usedPercent: item.used_percent, windowDurationMins: item.window_minutes, resetsAt: item.resets_at });
  const quotas = parseLimits({ rateLimits: { primary: convert(raw.primary), secondary: convert(raw.secondary) } });
  if (!quotas.some(row => row.remainingPercent !== null)) return null;
  return { timestamp, quotas };
}

export default {
  apiVersion: 1, id: 'chatgpt', label: 'Codex',
  browserEntry: account => ['auth', 'cli'].includes(account.options.source) ? null : usagePage,
  async browserWindow(account, env) {
    if (['auth', 'cli'].includes(account.options.source)) return false;
    if (!usesAuthFile(account)) return true;
    return await authHeaders(codexHome(account, env)).then(headers => !headers, () => false);
  },
  async collect(account, { env, now, signal, browser, request }) {
    const home = codexHome(account, env);
    const executable = account.options.executable ?? env.QUOTA_CODEX_EXE ?? 'codex';
    const range = historyRange(account, now);
    let recorded;
    const cli = account.options.source === 'cli';
    const [rpc, usage] = await Promise.allSettled([
      cli ? codexRpc(executable, { env: childEnvironment(env, { CODEX_HOME: home }) }, AbortSignal.any([signal, AbortSignal.timeout(12_000)]))
        : liveLimits(account, home, { browser, request, signal }),
      readHistoryEvents({ roots: ['sessions', 'archived_sessions'].map(dir => join(home, dir)), matches: file => /[/\\]rollout-.*\.jsonl$/i.test(file),
        makeReader: codexHistoryReader, range: { start: Math.min(range.start, now - weekMs), end: now },
        signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
        inspect(event) {
          const snapshot = codexRecordedLimits(event, now);
          if (snapshot && (!recorded || recorded.timestamp < snapshot.timestamp)) recorded = snapshot;
        } }),
    ]);
    const history = usage.value;
    const rows = history?.rows ?? [];
    const quotas = rpc.status === 'fulfilled' ? estimateCodexQuotas(rpc.value.quotas ?? parseLimits(rpc.value.limits), rows, now) : [];
    const displayedRows = rows.filter(row => row.timestamp >= range.start);
    let tokenUsage = displayedRows.length ? makeTokenUsage({ scope: historyScope, startAt: range.start, endAt: range.end,
      rows: displayedRows, partial: history.partial }) : null;
    const lifetimeTokens = count(rpc.value?.activity?.summary?.lifetimeTokens);
    if (!tokenUsage && lifetimeTokens !== null) tokenUsage = makeTokenUsage({ scope: 'Codex account activity (lifetime)', aggregateTokens: lifetimeTokens });
    if (!quotas.length && recorded) return {
      source: 'Local Codex session logs', quotas: recorded.quotas, quotaRecordedAt: new Date(recorded.timestamp).toISOString(), tokenUsage,
      message: rpc.reason instanceof ProviderError ? `${rpc.reason.message} Showing the last reading recorded by Codex.` : 'Showing the last quota reading recorded by Codex.',
    };
    if (!quotas.length && !tokenUsage) throw rpc.reason ?? new ProviderError('Codex returned no supported subscription windows.');
    return {
      source: cli ? 'Codex app server' : rpc.value?.source ?? 'Codex subscription', quotas, tokenUsage,
      message: quotas.length ? undefined : rpc.reason instanceof ProviderError ? rpc.reason.message : 'Subscription limits are unavailable.',
      tokenNote: tokenUsage ? undefined : 'No recent local token records are available.',
    };
  },
};
