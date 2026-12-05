import { access, mkdtemp, rmdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { antigravityHistory } from '../src/antigravity-history.mjs';
import { historyRange } from '../src/history.mjs';
import { fractionToPercent, ProviderError, quota } from '../src/model.mjs';
import { childEnvironment, runLocal } from '../src/process.mjs';
import { desktopAntigravity } from '../src/antigravity-desktop.mjs';

export function parseAntigravity(report) {
  if (report?.status !== 'SUCCESS' || report.command?.name !== 'usage' || !Array.isArray(report.command.data?.groups)) return [];
  return report.command.data.groups.flatMap((group, groupIndex) => {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    return buckets.flatMap((bucket, index) => {
      if (!bucket || bucket.disabled === true || bucket.enabled === false) return [];
      const remainingPercent = fractionToPercent(bucket.remaining_fraction);
      if (remainingPercent === null && !bucket.reset_time) return [];
      const id = bucket.id ?? `${groupIndex}-${index}`;
      const cadence = bucket.window ?? (String(id).endsWith('-5h') ? '5h' : String(id).endsWith('-weekly') ? 'weekly' : null);
      const durationMinutes = { '5h': 300, weekly: 10080 }[cadence];
      const window = { '5h': '5-hour', weekly: 'Weekly' }[cadence] ?? bucket.name ?? 'Current window';
      return [quota({ id, pool: group.name ?? 'Antigravity', window, durationMinutes, resetAt: bucket.reset_time, remainingPercent })];
    });
  });
}

export function parseDesktopAntigravity(data) {
  const summary = data?.response ?? data?.quotaSummary ?? data?.userQuotaSummary ?? data;
  const groups = Array.isArray(summary?.groups) ? summary.groups : [];
  return parseAntigravity({ status: 'SUCCESS', command: { name: 'usage', data: { groups: groups.map(group => ({
    name: group.displayName ?? group.name,
    buckets: (Array.isArray(group.buckets) ? group.buckets : []).map(bucket => ({
      id: bucket.bucketId ?? bucket.id, name: bucket.displayName ?? bucket.name,
      window: typeof bucket.window === 'string' ? bucket.window : undefined,
      remaining_fraction: bucket.remaining?.remainingFraction ?? bucket.remainingFraction ?? bucket.remaining_fraction,
      reset_time: bucket.remaining?.resetTime ?? bucket.resetTime ?? bucket.reset_time,
      disabled: bucket.disabled, enabled: bucket.enabled,
    })),
  })) } } });
}

async function cliReport(account, env, signal) {
  const defaultPath = env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
  const installed = defaultPath && await access(defaultPath).then(() => defaultPath, () => null);
  const file = account.options.executable ?? env.QUOTA_AGY_EXE ?? (installed || 'agy');
  const cwd = await mkdtemp(join(tmpdir(), 'quota-agy-'));
  try {
    const options = { cwd, signal,
      env: childEnvironment(env, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', GEMINI_CLI_HOME: account.options.home ?? env.GEMINI_CLI_HOME }) };
    const version = await runLocal(file, ['--version'], { ...options, timeout: 3200, json: false });
    const [, major, minor, patch] = /\b(\d+)\.(\d+)\.(\d+)/.exec(version) ?? [];
    if (!major || (+major < 1) || (+major === 1 && (+minor < 1 || (+minor === 1 && +patch < 11)))) {
      throw new ProviderError('Update Antigravity CLI to version 1.1.11 or later for a quota-only JSON report.');
    }
    return await runLocal(file, ['-p', '/usage', '--output-format', 'json'], { ...options, timeout: 12_000 });
  } finally { await rmdir(cwd).catch(() => {}); }
}

export default {
  apiVersion: 1, id: 'antigravity', label: 'Antigravity',
  async collect(account, { env, now, signal, request }) {
    const home = resolve(account.options.home ?? env.GEMINI_CLI_HOME ?? homedir());
    const roots = ['antigravity', 'antigravity-cli', 'antigravity-ide'].map(dir => join(home, '.gemini', dir, 'conversations'));
    const cli = account.options.source === 'cli';
    const [report, usage] = await Promise.allSettled([
      cli ? cliReport(account, env, signal).then(parseAntigravity)
        : account.id === 'antigravity' ? desktopAntigravity({ env, home, signal, request, parse: parseDesktopAntigravity }) : Promise.resolve([]),
      antigravityHistory({ roots, range: historyRange(account, now), signal }),
    ]);
    const quotas = report.value ?? [];
    const message = report.reason instanceof ProviderError ? report.reason.message
      : 'Antigravity returned no supported windows for this profile.';
    const tokenUsage = usage.value ?? null;
    if (!quotas.length && !tokenUsage) throw new ProviderError(message);
    return { source: cli ? 'Antigravity CLI /usage' : 'Antigravity desktop', quotas, tokenUsage, message: quotas.length ? undefined : message,
      tokenNote: tokenUsage ? undefined : 'No recent local Antigravity token records are available.' };
  },
};
