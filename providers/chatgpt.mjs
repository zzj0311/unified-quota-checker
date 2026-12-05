import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { count, makeTokenUsage, ProviderError, quota, usedToRemaining, windowLabel } from '../src/model.mjs';
import { childEnvironment, codexRpc } from '../src/process.mjs';
import { eventTime, historyRange, readHistory } from '../src/history.mjs';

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
    return {
      timestamp,
      input: deltas.input_tokens === null || cacheRead === null ? null : Math.max(0, deltas.input_tokens - cacheRead),
      output: deltas.output_tokens, cacheRead, cacheWrite: deltas.cache_write_input_tokens,
    };
  };
}

export function codexRecordedLimits(event, now) {
  if (event?.type !== 'event_msg' || event.payload?.type !== 'token_count') return null;
  const timestamp = eventTime(event.timestamp);
  const raw = event.payload.rate_limits;
  if (timestamp === null || timestamp > now || now - timestamp > 7 * 86_400_000 || !raw) return null;
  if (raw.limit_id && raw.limit_id !== 'codex') return null;
  const convert = item => item && ({ usedPercent: item.used_percent, windowDurationMins: item.window_minutes, resetsAt: item.resets_at });
  const quotas = parseLimits({ rateLimits: { primary: convert(raw.primary), secondary: convert(raw.secondary) } });
  if (!quotas.some(row => row.remainingPercent !== null)) return null;
  return { timestamp, quotas };
}

export default {
  apiVersion: 1, id: 'chatgpt', label: 'Codex',
  async collect(account, { env, now, signal }) {
    const home = resolve(account.options.home ?? env.CODEX_HOME ?? join(homedir(), '.codex'));
    const executable = account.options.executable ?? env.QUOTA_CODEX_EXE ?? env.QUOTA_BUNDLED_CODEX_EXE ?? 'codex';
    const range = historyRange(account, now);
    let recorded;
    const [rpc, usage] = await Promise.allSettled([
      codexRpc(executable, { env: childEnvironment(env, { CODEX_HOME: home }) }, AbortSignal.any([signal, AbortSignal.timeout(12_000)])),
      readHistory({ roots: ['sessions', 'archived_sessions'].map(dir => join(home, dir)), matches: file => /[/\\]rollout-.*\.jsonl$/i.test(file),
        makeReader: codexHistoryReader, range, scope: 'Local Codex session logs', signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
        inspect(event) {
          const snapshot = codexRecordedLimits(event, now);
          if (snapshot && (!recorded || recorded.timestamp < snapshot.timestamp)) recorded = snapshot;
        } }),
    ]);
    const quotas = rpc.status === 'fulfilled' ? parseLimits(rpc.value.limits) : [];
    let tokenUsage = usage.status === 'fulfilled' ? usage.value : null;
    const lifetimeTokens = count(rpc.value?.activity?.summary?.lifetimeTokens);
    if (!tokenUsage && lifetimeTokens !== null) tokenUsage = makeTokenUsage({ scope: 'Codex account activity (lifetime)', aggregateTokens: lifetimeTokens });
    if (!quotas.length && recorded) return {
      source: 'Local Codex session logs', quotas: recorded.quotas, quotaRecordedAt: new Date(recorded.timestamp).toISOString(), tokenUsage,
      message: 'Live Codex quota is unavailable. Showing the last reading recorded by Codex.',
    };
    if (!quotas.length && !tokenUsage) throw rpc.reason ?? new ProviderError('Codex returned no supported subscription windows.');
    return {
      source: 'Codex app server', quotas, tokenUsage,
      message: quotas.length ? undefined : rpc.reason instanceof ProviderError ? rpc.reason.message : 'Subscription limits are unavailable.',
      tokenNote: tokenUsage ? undefined : 'No recent local token records are available.',
    };
  },
};
