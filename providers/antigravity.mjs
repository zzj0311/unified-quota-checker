import { access, mkdtemp, rmdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { antigravityHistory } from '../src/antigravity-history.mjs';
import { historyRange } from '../src/history.mjs';
import { fractionToPercent, ProviderError, quota } from '../src/model.mjs';
import { childEnvironment, runLocal } from '../src/process.mjs';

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
  async collect(account, { env, now, signal }) {
    const home = account.options.home ?? env.GEMINI_CLI_HOME ?? homedir();
    const roots = ['antigravity', 'antigravity-cli', 'antigravity-ide'].map(dir => join(home, '.gemini', dir, 'conversations'));
    const [report, usage] = await Promise.allSettled([
      cliReport(account, env, signal), antigravityHistory({ roots, range: historyRange(account, now), signal }),
    ]);
    const quotas = parseAntigravity(report.value);
    const message = report.reason instanceof ProviderError ? report.reason.message : 'Antigravity returned no supported quota windows.';
    const tokenUsage = usage.value ?? null;
    if (!quotas.length && !tokenUsage) throw new ProviderError(message);
    return { source: 'Antigravity CLI /usage', quotas, tokenUsage, message: quotas.length ? undefined : message,
      tokenNote: tokenUsage ? undefined : 'No recent local Antigravity token records are available.' };
  },
};
