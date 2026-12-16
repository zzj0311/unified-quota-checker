import { makeTokenUsage, quota } from './model.mjs';

export function demoSnapshot(now = Date.now(), accountId) {
  const window = (id, pool, name, percent, hours) => quota({ id, pool, window: name, remainingPercent: percent, resetAt: now + hours * 3600_000 });
  const tokens = (scope, input, output, cacheRead, cacheWrite) => makeTokenUsage({ scope, startAt: now - 7 * 86_400_000, endAt: now,
    rows: [{ input, output, cacheRead, cacheWrite }] });
  const accounts = [
    { id: 'chatgpt', label: 'Codex', source: 'Codex app server', quotas: [
      { ...window('codex-primary', 'Codex', '5-hour', 71, 3.5), estimatedTotalTokens: 412000, estimatePartial: true },
      { ...window('codex-secondary', 'Codex', 'Weekly', 39, 70), estimatedTotalTokens: 1480000, estimatePartial: true },
    ], tokenUsage: tokens('Local Codex session logs', 124381, 28151, 731691, null) },
    { id: 'antigravity', label: 'Antigravity', source: 'Antigravity CLI /usage', quotas: [
      window('gemini-5h', 'Gemini models', '5-hour', 83, 4.2), window('gemini-weekly', 'Gemini models', 'Weekly', 54, 32),
      window('3p-5h', 'Claude + GPT', '5-hour', 32, 2.2), window('3p-weekly', 'Claude + GPT', 'Weekly', 18, 61),
    ], tokenUsage: tokens('Local Antigravity conversation databases', 83019, 9572, 183405, 4882) },
    { id: 'gemini', label: 'Gemini web', source: 'Gemini usage page', quotas: [
      window('5h', 'Gemini web', '5-hour', 61, 2.8), window('weekly', 'Gemini web', 'Weekly', 91, 95),
    ], tokenNote: 'The Gemini web usage response supplies quota percentages and resets.' },
    { id: 'cursor', label: 'Cursor', source: 'Cursor dashboard', quotas: [
      { ...window('plan', 'Included plan', 'Billing cycle', 44, 420), estimatedTotalTokens: 1670000 },
      { ...window('grok-bot', 'Grok Bot', 'Weekly', 0, 27), estimatedTotalTokens: 870000 },
    ], tokenUsageGroups: [
      { label: 'Cursor plan', tokenUsage: { ...tokens('Cursor dashboard usage events', 183643, 45513, 630192, 75000), dashboardTotalTokens: 934348 } },
      { label: 'Grok Bot', tokenUsage: { ...tokens('Cursor dashboard usage events', 160000, 37500, 672500, null), dashboardTotalTokens: 870000 } },
    ] },
    { id: 'kimi', label: 'Kimi', source: 'Kimi membership', quotas: [
      window('monthly', 'Kimi membership', 'Monthly total', 64, 330),
    ], tokenUsage: tokens('Local Kimi Code session logs', 94816, 12063, 183606, 0) },
    { id: 'kimi-cn-balance', label: 'Kimi China', kind: 'balance', quotas: [], balances: [
      { currency: 'CNY', total: '49.58894', components: [{ label: 'Cash', amount: '-3.00001' }, { label: 'Vouchers', amount: '49.58894' }] },
    ] },
    { id: 'deepseek-balance', label: 'DeepSeek', kind: 'balance', quotas: [], apiAvailable: true, balances: [
      { currency: 'CNY', total: '110.00', components: [{ label: 'Topped up', amount: '100.00' }, { label: 'Granted', amount: '10.00' }] },
      { currency: 'USD', total: '0.00', components: [{ label: 'Topped up', amount: '0.00' }, { label: 'Granted', amount: '0.00' }] },
    ] },
  ];
  const date = new Date(now).toISOString();
  return { demo: true, generatedAt: date, accounts: accounts.filter(a => !accountId || a.id === accountId)
    .map(a => ({ ...a, provider: a.id, checkedAt: date, status: 'ok' })) };
}
