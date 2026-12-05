import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseAntigravity, parseDesktopAntigravity } from '../providers/antigravity.mjs';
import codex, { codexHistoryReader, codexRecordedLimits, parseLimits } from '../providers/chatgpt.mjs';
import cursor, { parseGrok } from '../providers/cursor.mjs';
import gemini from '../providers/gemini.mjs';
import kimi, { parseKimi, kimiHistoryReader } from '../providers/kimi.mjs';
import { antigravityHistory } from '../src/antigravity-history.mjs';
import { createChecker } from '../src/checker.mjs';
import { ProviderError, quota } from '../src/model.mjs';
import { codexRpc } from '../src/process.mjs';
import { loadProviders } from '../src/registry.mjs';

const start = Date.parse('2026-12-01T00:00:00Z');
const now = start + 1000;
const sessionReset = '2026-12-01T04:00:00Z';
const weeklyReset = '2026-12-04T23:00:00Z';
const account = (id, options = {}) => ({ id, provider: id, label: id, options });

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'quota-check-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('Codex RPC negotiates stdio, prioritizes the multi-bucket response and keeps a missing counter unknown', async t => {
  const root = await temporary(t);
  const program = join(root, 'fake-codex.mjs');
  const limits = { rateLimits: { limitId: 'codex', primary: { usedPercent: 99 } }, rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: Date.parse(sessionReset) / 1000 } },
    feature: { limitName: 'Extra feature', secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: Date.parse(weeklyReset) / 1000 } },
  } };
  await writeFile(program, `import {createInterface} from 'node:readline';
    let initialized = false;
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method} = JSON.parse(line);
      if (method === 'initialized') { initialized = true; continue; }
      const result = method === 'initialize' ? {} : initialized && method === 'account/rateLimits/read' ? ${JSON.stringify(limits)} : {summary:{lifetimeTokens:0}};
      console.log(JSON.stringify({id,result}));
    }`);
  const res = await codexRpc(process.execPath, {}, AbortSignal.timeout(5000), [program]);
  assert.equal(res.activity.summary.lifetimeTokens, 0);
  assert.deepEqual(parseLimits(res.limits).map(row => [row.pool, row.remainingPercent]), [['Codex', 78], ['Extra feature', 0]]);
  const read = codexHistoryReader();
  const record = { type: 'event_msg', timestamp: new Date(start).toISOString(), payload: { type: 'token_count',
    info: { total_token_usage: { input_tokens: 27, cached_input_tokens: 17, output_tokens: 4 } },
    rate_limits: { primary: { used_percent: 99, resets_at: Date.parse(sessionReset) / 1000, window_minutes: 300 } },
  } };
  assert.deepEqual(read(record), { timestamp: start, input: 10, output: 4, cacheRead: 17, cacheWrite: null,
    tokensForEstimate: 31, primaryReset: Date.parse(sessionReset), secondaryReset: null });
  assert.equal(read(record), null);
  assert.equal(codexRecordedLimits(record, now).quotas[0].remainingPercent, 1);
});

test('Codex estimates each active window from matching local subscription records', async t => {
  const home = await temporary(t);
  const sessions = join(home, 'sessions');
  await mkdir(sessions);
  await writeFile(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fake-token' } }));
  const shortReset = Date.parse(sessionReset) / 1000;
  const weekReset = Date.parse(weeklyReset) / 1000;
  const tokenRecord = (timestamp, input, output, short, weekly, limitId = 'codex') => ({
    type: 'event_msg', timestamp, payload: { type: 'token_count', info: { last_token_usage: {
      input_tokens: input, cached_input_tokens: 50, output_tokens: output, cache_write_input_tokens: 20,
    } }, rate_limits: { limit_id: limitId, primary: { resets_at: short }, secondary: { resets_at: weekly } } },
  });
  const events = [
    tokenRecord('2026-11-29T12:00:00Z', 100, 25, shortReset - 172800, weekReset),
    tokenRecord('2026-11-30T23:20:00Z', 200, 50, shortReset, weekReset),
    tokenRecord('2026-11-30T23:25:00Z', 1000, 300, shortReset + 60, weekReset + 60),
    tokenRecord('2026-11-30T23:30:00Z', 2000, 500, shortReset, weekReset, 'feature'),
  ];
  await writeFile(join(sessions, 'rollout-estimates.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const result = await codex.collect(account('chatgpt', { home, historyDays: 1 }), {
    env: {}, now, signal: AbortSignal.timeout(4000), request: async () => ({
      rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: shortReset },
        secondary_window: { used_percent: 50, limit_window_seconds: 604800, reset_at: weekReset } },
      additional_rate_limits: [{ limit_id: 'feature', rate_limit: { primary_window: {
        used_percent: 10, limit_window_seconds: 18000, reset_at: shortReset,
      } } }],
    }),
  });
  const byId = new Map(result.quotas.map(item => [item.id, item]));
  assert.equal(byId.get('codex-primary').estimatedTotalTokens, 1000);
  assert.equal(byId.get('codex-secondary').estimatedTotalTokens, 750);
  assert.equal(byId.get('codex-secondary').estimatePartial, true);
  assert.equal(byId.get('feature-primary').estimatedTotalTokens, undefined);
  assert.equal(result.tokenUsage.output, 850);
});

test('Antigravity keeps the model groups and per-bucket resets distinct', () => {
  const report = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [{ id: 'gemini-5h', remaining_fraction: 0, reset_time: sessionReset }] },
    { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', remaining_fraction: 0.75, reset_time: weeklyReset }] },
  ] } } };
  const rows = parseAntigravity(report);
  assert.deepEqual(rows.map(item => [item.id, item.remainingPercent, item.durationMinutes, Date.parse(item.resetAt)]), [
    ['gemini-5h', 0, 300, Date.parse(sessionReset)], ['3p-weekly', 75, 10080, Date.parse(weeklyReset)],
  ]);
  const desktop = parseDesktopAntigravity({ response: { groups: [
    { displayName: 'Gemini Models', buckets: [
      { bucketId: 'gemini-weekly', remaining: { remainingFraction: 0, resetTime: weeklyReset } },
    ] },
    { displayName: 'Claude and GPT models', buckets: [
      { bucketId: '3p-5h', window: '5h', remainingFraction: 0.5, resetTime: sessionReset },
    ] },
  ] } });
  assert.deepEqual(desktop.map(item => [item.pool, item.remainingPercent, item.durationMinutes, Date.parse(item.resetAt)]), [
    ['Gemini Models', 0, 10080, Date.parse(weeklyReset)], ['Claude and GPT models', 50, 300, Date.parse(sessionReset)],
  ]);
});

test('Antigravity SQLite history decodes token counts and deduplicates response IDs', async t => {
  const root = await temporary(t);
  const db = new DatabaseSync(join(root, 'fixture.db'));
  db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
  const usage = Buffer.from([16, 41, 24, 12, 32, 3, 40, 23, 90, 1, 114]);
  const model = Buffer.concat([Buffer.from([34, usage.length]), usage]);
  const row = Buffer.concat([Buffer.from([10, model.length]), model]);
  const statement = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
  statement.run(0, row);
  statement.run(1, row);
  db.close();
  const history = await antigravityHistory({ roots: [root], range: { start: Date.now() - 60_000, end: Date.now() + 1000 }, signal: AbortSignal.timeout(2000) });
  assert.deepEqual([history.input, history.output, history.cacheRead, history.cacheWrite], [41, 12, 23, 3]);
  assert.equal(history.partial, true);
});

test('Gemini parses the XSSI envelope and account-scoped 0–1 quota windows', async () => {
  const entry = { data: { viewer: { rpcs: { getUsageInfo: { pools: [
    { poolType: 'GXU_FIVE_HOURLY', percentageUsed: 0.02, gxu: { windowRefreshesAt: sessionReset } },
    { poolType: 'GXU_WEEKLY', percentageUsed: 0, gxu: { windowRefreshesAt: weeklyReset } },
  ] } } } } };
  const check = createChecker({ providers: new Map([['gemini', gemini]]), accounts: [account('gemini', { authUser: 1, source: 'cookie' })],
    now: () => now, env: { QUOTA_GEMINI_COOKIE: 'demo=1' }, fetcher: async (url, options) => {
      assert.equal(url.origin, 'https://gemini.google.com');
      assert.match(url.pathname, /^\/u\/1\//);
      assert.equal(options.headers.cookie, 'demo=1');
      assert.equal(options.redirect, 'error');
      return new Response(")]}'\n" + JSON.stringify([entry]));
    },
  });
  const [result] = (await check()).accounts;
  assert.deepEqual(result.quotas.map(row => row.remainingPercent), [98, 100]);
  assert.equal(result.tokenUsage, undefined);
});

test('Cursor estimates separate allowances using included tokens from the matching periods', async () => {
  const billingStart = '2026-11-20T00:00:00Z';
  const grokStart = Date.parse(weeklyReset) - 7 * 86_400_000;
  const request = async (url, options) => {
    assert.equal(options.headers.origin, 'https://cursor.com');
    if (url.endsWith('usage-summary')) return { billingCycleStart: billingStart, billingCycleEnd: '2026-12-20T00:00:00Z',
      individualUsage: { plan: { totalPercentUsed: 25, autoPercentUsed: 0.5 } } };
    if (url.endsWith('get-sand-usage-status')) return { usagePercent: 50, includedLimitZero: false, nextResetTimestampUtc: weeklyReset };
    if (url.endsWith('get-unified-me')) return {};
    assert.equal(options.body.page, 1);
    if (options.body.startDate === Date.parse(billingStart)) {
      assert.equal(options.body.endDate, grokStart);
      return { totalUsageEventsCount: 2, usageEventsDisplay: [
        { model: 'grok-4.6', usageType: 'included', timestamp: grokStart - 1000,
          tokenUsage: { inputTokens: 14, outputTokens: 8, cacheReadTokens: 23, cacheWriteTokens: 0 } },
        { model: 'grok-bot-automation', usageType: 'included', timestamp: grokStart - 2000, tokenUsage: { inputTokens: 900 } },
      ] };
    }
    assert.equal(options.body.startDate, grokStart);
    return { totalUsageEventsCount: 2, usageEventsDisplay: [
      { model: 'grok-bot-cua', usageType: 'included', timestamp: grokStart + 1000, tokenUsage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 50 } },
      { model: 'composer', usageType: 'on-demand', timestamp: grokStart + 2000, tokenUsage: { inputTokens: 10 } },
    ] };
  };
  const data = await cursor.collect(account('cursor', { source: 'cookie' }), { env: { QUOTA_CURSOR_COOKIE: 'demo=1' }, now, request });
  assert.deepEqual(data.quotas.map(q => [q.remainingPercent, q.estimatedTotalTokens]), [[75, 180], [99.5, undefined], [50, 400]]);
  assert.equal(Date.parse(data.quotas.at(-1).resetAt), Date.parse(weeklyReset));
  const [regular, bot] = data.tokenUsageGroups.map(group => group.tokenUsage);
  assert.deepEqual([regular.input, regular.output, regular.cacheRead, regular.cacheWrite], [24, 8, 23, 0]);
  assert.equal(bot.input, 120);
  assert.equal(Date.parse(bot.startAt), grokStart);
  const trial = parseGrok({ usagePercent: 60, includedLimitZero: true, hasNonZeroIncludedLimit: true, sandTrialExpiresAt: weeklyReset }, now);
  assert.equal(trial.resetAt, null);
  assert.equal(Date.parse(trial.expiresAt), Date.parse(weeklyReset));
});

test('Cursor keeps token totals when a later page fails', async () => {
  let historyPages = 0;
  const request = async (url, { body, timeoutMs }) => {
    if (url.endsWith('usage-summary')) return { billingCycleStart: now - 7 * 86_400_000, billingCycleEnd: weeklyReset,
      individualUsage: { plan: { totalPercentUsed: 20 } } };
    if (url.endsWith('get-sand-usage-status')) return {};
    if (url.endsWith('get-unified-me')) return {};
    assert.equal(body.page, ++historyPages);
    assert.ok(timeoutMs > 0 && timeoutMs <= 4000);
    if (historyPages === 2) throw new ProviderError('Usage request timed out.');
    return { totalUsageEventsCount: 1001, usageEventsDisplay: Array.from({ length: body.pageSize }, (_, id) => ({
      usageEventId: String(id), usageType: 'included', tokenUsage: id === 0 ? { inputTokens: 36, cacheReadTokens: 5 } : { totalCents: 0 },
    })) };
  };
  const result = await cursor.collect(account('cursor', { source: 'cookie' }), { env: { QUOTA_CURSOR_COOKIE: 'demo=1' }, now, request });
  assert.equal(historyPages, 2);
  assert.equal(result.quotas[0].remainingPercent, 80);
  assert.equal(result.quotas[0].estimatedTotalTokens, undefined);
  const tokens = result.tokenUsageGroups[0].tokenUsage;
  assert.equal(tokens.input, 36);
  assert.equal(tokens.cacheRead, 5);
  assert.equal(tokens.cacheWrite, null);
  assert.equal(tokens.partial, true);
});

test('Cursor uses product totals and included usage from the dashboard despite incomplete events', async () => {
  const billingStart = '2026-11-20T00:00:00Z';
  const grokStart = Date.parse(weeklyReset) - 7 * 86_400_000;
  const request = async (url, { body }) => {
    if (url.endsWith('usage-summary')) return { billingCycleStart: billingStart, billingCycleEnd: '2026-12-20T00:00:00Z',
      individualUsage: { plan: { totalPercentUsed: 25 } } };
    if (url.endsWith('get-sand-usage-status')) return { usagePercent: 50, includedLimitZero: false, nextResetTimestampUtc: weeklyReset };
    if (url.endsWith('get-unified-me')) return { dashboard: { userId: 120 } };
    if (url.endsWith('get-daily-spend-by-category')) {
      assert.equal(body.userId, 120);
      const cursorProduct = body.products[0] === 'cursor';
      assert.deepEqual(body.products, [cursorProduct ? 'cursor' : 'sand']);
      assert.equal(body.periodStartMs, cursorProduct ? Date.parse(billingStart) : grokStart);
      const included = body.spendType === 2;
      const counts = cursorProduct ? [included ? '300000000' : '325603530'] : ['2400', '600'];
      return { dailySpend: counts.map(totalTokens => ({ totalTokens })) };
    }
    return { totalUsageEventsCount: 2000, usageEventsDisplay: [{
      usageEventId: 'usage1', model: 'grok-4.7', timestamp: now - 1000, usageType: 'included', tokenUsage: { inputTokens: 50 },
    }] };
  };
  const result = await cursor.collect(account('cursor', { source: 'cookie' }), { env: { QUOTA_CURSOR_COOKIE: 'demo=1' }, now, request });
  assert.deepEqual(result.quotas.map(q => [q.id, q.estimatedTotalTokens, q.estimatePartial]), [
    ['plan', 1200000000, undefined], ['grok-bot', 6000, undefined],
  ]);
  assert.deepEqual(result.tokenUsageGroups.map(g => [g.label, g.tokenUsage.dashboardTotalTokens, g.tokenUsage.partial]), [
    ['Cursor plan', 325603530, true], ['Grok Bot', 3000, true],
  ]);
  assert.equal(result.tokenUsageGroups[0].tokenUsage.input, 50);
});

test('Kimi shows only one shared pool for a monthly-only membership', async t => {
  const root = await temporary(t);
  const raw = { usages: { limit_month_total: { used_ratio: 0.4, reset_time: weeklyReset }, limit_month_code: { used_ratio: 0.1 } } };
  const quotas = parseKimi(raw);
  assert.deepEqual(quotas.map(row => [row.id, row.remainingPercent]), [['monthly', 60]]);
  const result = await kimi.collect(account('kimi', { region: 'international', source: 'web', historyHome: root }), {
    env: { QUOTA_KIMI_WEB_TOKEN: 'example' }, now, signal: AbortSignal.timeout(2000),
    request: async (url, options) => {
      assert.equal(options.headers.authorization, 'Bearer example');
      assert.equal(new URL(url).host, 'www.kimi.ai');
      if (url.endsWith('GetSubscriptionStats')) return { subscriptionBalance: { amountUsedRatio: 0.4, kimiCodeUsedRatio: 0.1, expireTime: weeklyReset } };
      return { usages: [] };
    },
  });
  assert.deepEqual(result.quotas.map(row => row.id), ['monthly']);
  assert.deepEqual(kimiHistoryReader()({ type: 'usage.record', usageScope: 'turn', time: start,
    usage: { inputOther: 9, output: 4, inputCacheRead: 0, inputCacheCreation: 0 } }),
  { timestamp: start, input: 9, output: 4, cacheRead: 0, cacheWrite: 0 });
});

test('Extensions load without core changes and a failed refresh caches the prior successful reading', async t => {
  const root = await temporary(t);
  await writeFile(join(root, 'extra.mjs'), `export default {apiVersion:1,id:'extra',label:'Extra',async collect() {return {quotas:[]}}};`);
  const providers = await loadProviders(root);
  assert.ok(providers.has('extra'));
  let reads = 0;
  providers.get('extra').collect = async () => {
    if (reads++) throw new ProviderError('Offline');
    return { source: 'Demo', quotas: [quota({ id: 'weekly', pool: 'Plan', window: 'Weekly', remainingPercent: 80 })] };
  };
  const check = createChecker({ providers, accounts: [account('extra')] });
  const [first, simultaneous] = await Promise.all([check(), check()]);
  assert.equal(first.accounts[0], simultaneous.accounts[0]);
  const last = (await check({ force: true })).accounts[0];
  assert.equal(last.status, 'stale');
  assert.equal(last.checkedAt, first.accounts[0].checkedAt);
  assert.equal(last.quotas[0].remainingPercent, 80);
  assert.equal(reads, 2);
});
