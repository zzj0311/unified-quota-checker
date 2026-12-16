import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import deepseek from '../providers/deepseek-balance.mjs';
import kimi from '../providers/kimi-cn-balance.mjs';
import { createChecker } from '../src/checker.mjs';
import { loadAccounts, loadProviders } from '../src/registry.mjs';

const providers = new Map([kimi, deepseek].map(provider => [provider.id, provider]));
const accounts = [...providers.values()].map(({ id, label }) => ({ id, provider: id, label, options: {} }));

test('balance checks keep official endpoints, API keys and currencies separate', async () => {
  const check = createChecker({ providers, accounts, env: { MOONSHOT_CN_API_KEY: 'fixture-cn', DEEPSEEK_API_KEY: 'fixture-ds' },
    fetcher: async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      if (url === 'https://api.moonshot.cn/v1/users/me/balance') {
        assert.equal(options.headers.authorization, 'Bearer fixture-cn');
        return Response.json({ code: 0, status: true, data: { available_balance: 12.34567, cash_balance: -2, voucher_balance: 12.34567 } });
      }
      assert.equal(url, 'https://api.deepseek.com/user/balance');
      assert.equal(options.headers.authorization, 'Bearer fixture-ds');
      return Response.json({ is_available: false, balance_infos: [
        { currency: 'CNY', total_balance: '0.00', topped_up_balance: '0.00', granted_balance: '0.00' },
        { currency: 'USD', total_balance: '0.00000', topped_up_balance: '0.00', granted_balance: '0.00' },
      ] });
    },
  });
  const [moonshot, ds] = (await check()).accounts;
  assert.equal(moonshot.status, 'ok');
  assert.equal(moonshot.kind, 'balance');
  assert.equal(moonshot.canConnect, false);
  assert.deepEqual(moonshot.balances, [{ currency: 'CNY', total: '12.34567', components: [
    { label: 'Cash', amount: '-2' }, { label: 'Vouchers', amount: '12.34567' },
  ] }]);
  assert.equal(ds.status, 'ok');
  assert.equal(ds.apiAvailable, false);
  assert.deepEqual(ds.balances.map(({ currency, total }) => [currency, total]), [['CNY', '0.00'], ['USD', '0.00000']]);
  assert.deepEqual(ds.balances[0].components, [{ label: 'Topped up', amount: '0.00' }, { label: 'Granted', amount: '0.00' }]);
});

test('missing keys and rejected refreshes preserve balance status without leaking keys', async () => {
  let called = 0;
  let now = Date.UTC(2026, 11, 16);
  const check = createChecker({ providers, accounts, env: { KIMI_CODE_API_KEY: 'wrong-product', DEEPSEEK_API_KEY: 'fixture-ds' },
    now: () => now,
    fetcher: async url => {
      assert.equal(url, 'https://api.deepseek.com/user/balance');
      if (called++) return new Response('fixture-ds', { status: 401 });
      return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '10.00' }] });
    },
  });
  const [missing, first] = (await check()).accounts;
  assert.equal(missing.kind, 'balance');
  assert.equal(missing.status, 'unavailable');
  assert.match(missing.message, /MOONSHOT_CN_API_KEY/);
  assert.equal(called, 1);
  now += 300_000;
  const [stale] = (await check({ force: true, accountId: deepseek.id })).accounts;
  assert.equal(stale.status, 'stale');
  assert.equal(stale.checkedAt, first.checkedAt);
  assert.equal(stale.balances[0].total, '10.00');
  assert.match(stale.message, /rejected/);
  assert.doesNotMatch(JSON.stringify(stale), /fixture-ds/);
});

test('older account configurations get defaults for unconfigured balance providers', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'quota-balance-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, 'accounts.json');
  await writeFile(config, JSON.stringify({ accounts: [
    { id: 'kimi', provider: 'kimi' }, { id: 'work-deepseek', provider: deepseek.id, options: { apiKeyEnv: 'WORK_DEEPSEEK_KEY' } },
  ] }));
  const loaded = await loadAccounts(await loadProviders(join(directory, 'plugins')), config);
  assert.deepEqual(loaded.map(account => account.id), ['kimi', 'work-deepseek', kimi.id]);
  assert.equal(loaded[1].options.apiKeyEnv, 'WORK_DEEPSEEK_KEY');
});
