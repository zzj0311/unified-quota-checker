import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import codex from '../providers/chatgpt.mjs';
import cursor from '../providers/cursor.mjs';
import gemini from '../providers/gemini.mjs';
import kimi from '../providers/kimi.mjs';
import { makeChromePipe, profileDir } from '../src/chrome.mjs';
import { createChecker } from '../src/checker.mjs';

test('the private Chrome pipe handles fragmented frames and replies by request ID', async () => {
  const writes = new PassThrough();
  const reads = new PassThrough();
  const client = makeChromePipe(writes, reads);
  const sent = [];
  writes.on('data', frame => sent.push(JSON.parse(frame.toString().slice(0, -1))));
  const one = client.send('Browser.getVersion');
  const two = client.send('Runtime.evaluate', { expression: '1+1' }, 'browser-test');
  assert.equal(sent[1].sessionId, 'browser-test');
  const notice = [];
  client.events.on('Test.event', (data, sessionId) => notice.push([data, sessionId]));
  reads.write(`{"id":${sent[1].id},"result":{"value":2}}\0{"method":"Test.event","sessionId":"test","params":`);
  reads.write(`{"ready":true}}\0{"id":${sent[0].id},"result":{"product":"Chrome"}}\0`);
  assert.deepEqual(await Promise.all([one, two]), [{ product: 'Chrome' }, { value: 2 }]);
  assert.deepEqual(notice, [[{ ready: true }, 'test']]);
  client.close();
  writes.destroy();
  reads.destroy();
});

test('Chrome profile paths are isolated from regular Chrome and named accounts get their own directories', () => {
  const env = { LOCALAPPDATA: join(tmpdir(), 'synthetic-local-appdata') };
  const standard = profileDir({ id: 'gemini', provider: 'gemini' }, env);
  assert.equal(standard, join(env.LOCALAPPDATA, 'UnifiedQuotaChecker', 'ChromeProfiles', 'default'));
  assert.equal(profileDir({ id: 'cursor', provider: 'cursor' }, env), standard);
  assert.notEqual(profileDir({ id: 'gemini-work', provider: 'gemini' }, env), standard);
  assert.throws(() => profileDir({ id: '../default', provider: 'cursor' }, env), /Invalid Chrome/);
});

test('providers read signed-in quota responses through Chrome without manual credentials or CLI execution', async t => {
  const root = await mkdtemp(join(tmpdir(), 'chrome-provider-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = Date.parse('2026-12-05T00:00:00Z');
  const reset = '2026-12-05T04:00:00Z';
  const weekly = '2026-12-09T06:00:00Z';
  const pages = new Map();
  let shutDown = 0;
  const providers = new Map([codex, gemini, cursor, kimi].map(provider => [provider.id, provider]));
  const accounts = [...providers.keys()].map(id => ({ provider: id, id, label: id, options: { historyHome: root } }));
  const check = createChecker({ providers, accounts, now: () => now,
    env: { CODEX_HOME: root, QUOTA_CURSOR_COOKIE: 'legacy=ignored', QUOTA_GEMINI_COOKIE: 'legacy=ignored' },
    fetcher: async () => { throw new Error('No direct authenticated HTTP expected'); },
    openChromeBatch: () => ({
      close: async () => shutDown++,
      withPage: async (entry, url, read, signal, paths = []) => {
        assert.equal(new URL(url).protocol, 'https:');
        assert.equal(signal.aborted, false);
        pages.set(entry.id, url);
        return read({
          response: async path => {
            assert.ok(paths.includes(path));
            if (path.endsWith('/wham/usage')) return { rate_limit: {
              primary_window: { used_percent: 47, reset_at: Date.parse(reset) / 1000, limit_window_seconds: 18000 },
            } };
            if (path.endsWith('executeQuery')) return [{ data: { viewer: { rpcs: { getUsageInfo: { pools: [
              { poolType: 'GXU_FIVE_HOURLY', percentageUsed: 0.12, gxu: { windowRefreshesAt: reset } },
            ] } } } } }];
            if (path.endsWith('GetSubscriptionStats')) return { subscriptionBalance: { amountUsedRatio: 0.5, expireTime: weekly } };
            return null;
          },
          request: async (path, options) => {
            assert.equal(entry.id, 'cursor');
            assert.equal(options.headers, undefined);
            if (path.endsWith('usage-summary')) return { billingCycleEnd: weekly, individualUsage: { plan: { totalPercentUsed: 25 } } };
            if (path.endsWith('get-sand-usage-status')) return { usagePercent: 35, includedLimitZero: false, nextResetTimestampUtc: reset };
            return { totalUsageEventsCount: 1, usageEventsDisplay: [{ usageEventId: 'cursor-fixture',
              timestamp: now - 1000, tokenUsage: { inputTokens: 12, cacheReadTokens: 3 } }] };
          },
        });
      },
    }),
  });
  const result = (await check()).accounts;
  assert.deepEqual(result.map(row => [row.id, row.quotas.map(q => q.remainingPercent)]), [
    ['chatgpt', [53]], ['gemini', [88]], ['cursor', [75, 65]], ['kimi', [50]],
  ]);
  assert.equal(result.find(row => row.id === 'cursor').tokenUsageGroups[0].tokenUsage.cacheRead, 3);
  assert.equal(result.every(row => row.canConnect), true);
  assert.equal(pages.size, 4);
  assert.equal(pages.get('chatgpt'), 'https://chatgpt.com/codex/cloud/settings/analytics#usage');
  assert.equal(shutDown, 1);
});

test('Codex distinguishes missing dashboard data from an actual sign-in prompt', async t => {
  const home = await mkdtemp(join(tmpdir(), 'codex-dashboard-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const account = { id: 'chatgpt', provider: 'chatgpt', label: 'Codex', options: { home } };
  for (const [status, expected, httpStatus] of [
    ['open', /did not return subscription limits/],
    ['signed-out', /Sign in to ChatGPT using Connect with Chrome/],
    ['verification', /complete ChatGPT’s browser verification/],
    ['redirected', /redirected away from the Codex usage page/],
    ['open', /returned HTTP 403 in Chrome/, 403],
  ]) {
    const browser = {
      withPage: async (_account, _url, read, _signal, paths) => {
        assert.deepEqual(paths, ['/backend-api/wham/usage']);
        return read({ response: async () => null, status: async () => ({ status, httpStatus }) });
      },
    };
    await assert.rejects(codex.collect(account, { env: {}, now: Date.now(), signal: new AbortController().signal, browser }), expected);
  }
});

test('Codex reuses the local ChatGPT sign-in and sends it only to the quota endpoint', async t => {
  const home = await mkdtemp(join(tmpdir(), 'codex-auth-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const auth = '{"tokens":{"access_token":"example-access","account_id":"example-workspace","refresh_token":"unused"}}';
  await writeFile(join(home, 'auth.json'), auth);
  const account = { id: 'chatgpt', provider: 'chatgpt', label: 'Codex', options: { home } };
  const options = {
    providers: new Map([[codex.id, codex]]), accounts: [account], env: {},
    openChromeBatch: () => ({ close: async () => {}, withPage: async () => assert.fail('Chrome was opened') }),
    fetcher: async (url, request) => {
      assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
      assert.deepEqual(request.headers, {
        accept: 'application/json', authorization: 'Bearer example-access', 'chatgpt-account-id': 'example-workspace',
      });
      assert.equal(request.method, undefined);
      assert.equal(request.redirect, 'error');
      return Response.json({ rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } } });
    },
  };
  const [row] = (await createChecker(options)()).accounts;
  assert.equal(row.source, 'Codex sign-in');
  assert.equal(row.quotas[0].remainingPercent, 75);
  const [expired] = (await createChecker({ ...options, fetcher: () => new Response(null, { status: 401 }) })()).accounts;
  assert.match(expired.message, /Open Codex to renew/);
});
