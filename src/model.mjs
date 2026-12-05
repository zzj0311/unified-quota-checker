export const tokenFields = ['input', 'output', 'cacheRead', 'cacheWrite'];

export class ProviderError extends Error {}

export function number(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

export function count(value) {
  const result = number(value);
  return Number.isSafeInteger(result) && result >= 0 ? result : null;
}

export function within(value, maximum) {
  const result = number(value);
  return result !== null && result >= 0 && result <= maximum ? result : null;
}

export function iso(value) {
  const numeric = number(value);
  const date = numeric !== null
    ? new Date(numeric >= 1e12 ? numeric : numeric * 1000)
    : typeof value === 'string' ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function windowLabel(minutes, fallback = 'Current window') {
  if (minutes === 10080) return 'Weekly';
  if (minutes === 1440) return 'Daily';
  if (minutes > 0 && minutes % 60 === 0) return `${minutes / 60}-hour`;
  return minutes > 0 ? `${minutes}-minute` : fallback;
}

export function quota({ id, pool, window, durationMinutes, resetAt, expiresAt, remainingPercent, unit, remaining, limit }) {
  return {
    id, pool, window,
    durationMinutes: durationMinutes ?? null,
    resetAt: iso(resetAt),
    ...(expiresAt ? { expiresAt: iso(expiresAt) } : {}),
    remainingPercent: within(remainingPercent, 100),
    unit: unit ?? null,
    remaining: number(remaining),
    limit: number(limit),
  };
}

export function makeTokenUsage({ scope, startAt, endAt, rows, aggregateTokens, partial = false, note }) {
  const values = Object.fromEntries(tokenFields.map(field => [field, null]));
  for (const row of rows ?? []) {
    for (const field of tokenFields) {
      const value = count(row[field]);
      if (value !== null) values[field] = (values[field] ?? 0) + value;
    }
  }
  return { scope, startAt: iso(startAt), endAt: iso(endAt), ...values, aggregateTokens: count(aggregateTokens), partial, note };
}

export function usedToRemaining(value) {
  const percent = within(value, 100);
  return percent === null ? null : 100 - percent;
}

export function fractionToPercent(value) {
  const fraction = within(value, 1);
  return fraction === null ? null : fraction * 100;
}

export function estimateTotalTokens(tokensUsed, percentUsed) {
  if (!(tokensUsed > 0 && percentUsed > 0 && percentUsed <= 100)) return null;
  return count(Math.round(Number((tokensUsed * 100 / percentUsed).toPrecision(3))));
}
