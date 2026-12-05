import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs, parseEnv } from 'node:util';
import { createChecker } from './checker.mjs';
import { demoSnapshot } from './demo.mjs';
import { ProviderError } from './model.mjs';
import { loadAccounts, loadProviders } from './registry.mjs';

const usage = `Usage
  node src/cli.mjs show [--json] [--account <id>] [--demo]
  node src/cli.mjs providers

Options
  --config <file>    Account configuration (default accounts.json)
  --plugins <dir>    Provider extensions (default plugins)
  --demo             Use sample data without signing in`;

function display(snapshot) {
  if (snapshot.demo) console.log('Sample data');
  for (const account of snapshot.accounts) {
    console.log(`\n${account.label} [${account.status}]`);
    if (account.message) console.log(`  ${account.message}`);
    for (const item of account.quotas) {
      const percent = item.remainingPercent === null ? 'Unknown' : `${Number(item.remainingPercent.toFixed(1))}% remaining`;
      const absolute = item.remaining === null ? '' : ` (${item.remaining} of ${item.limit} ${item.unit})`;
      const reset = item.resetAt ? ` | resets ${new Date(item.resetAt).toLocaleString()}` : '';
      const expires = item.expiresAt ? ` | expires ${new Date(item.expiresAt).toLocaleString()}` : '';
      console.log(`  ${item.pool} / ${item.window}  ${percent}${absolute}${reset}${expires}`);
    }
    const tokens = account.tokenUsage;
    if (tokens) {
      const number = value => value === null || value === undefined ? 'Unavailable' : value.toLocaleString();
      console.log(`  ${tokens.scope}${tokens.partial ? ' (partial)' : ''}`);
      if (tokens.startAt) console.log(`  ${new Date(tokens.startAt).toLocaleString()} through ${new Date(tokens.endAt).toLocaleString()}`);
      console.log(`  Input ${number(tokens.input)} | Output ${number(tokens.output)} | Cache read ${number(tokens.cacheRead)} | Cache write ${number(tokens.cacheWrite)}`);
      if (tokens.aggregateTokens !== null) console.log(`  Total ${number(tokens.aggregateTokens)} tokens`);
      if (tokens.note) console.log(`  ${tokens.note}`);
    } else if (account.tokenNote) console.log(`  ${account.tokenNote}`);
  }
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    json: { type: 'boolean' }, demo: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    account: { type: 'string' }, config: { type: 'string' }, plugins: { type: 'string' },
  } });
  const command = positionals[0] ?? 'show';
  if (values.help) { console.log(usage); return; }
  if (positionals.length > 1 || !['show', 'providers', 'worker'].includes(command)) throw new ProviderError(usage);

  const providers = values.demo && command !== 'providers' ? null : await loadProviders(values.plugins);
  if (command === 'providers') {
    for (const p of providers.values()) console.log(`${p.id}\t${p.label}`);
    return;
  }
  const accounts = providers ? await loadAccounts(providers, values.config) : [];
  const location = process.env.LOCALAPPDATA ?? join(homedir(), '.config');
  const credentialsPath = process.env.QUOTA_ENV_FILE || join(location, 'UnifiedQuotaChecker', 'credentials.env');
  let lastContents;
  let check;
  async function refresh(force) {
    if (values.demo) {
      const snapshot = demoSnapshot(Date.now(), values.account);
      if (!snapshot.accounts.length) throw new ProviderError('Unknown account ID.');
      return snapshot;
    }
    let contents;
    try { contents = await readFile(credentialsPath, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw new ProviderError('The local credential file could not be read.'); }
    if (!check || contents !== lastContents) {
      const env = { ...parseEnv((contents ?? '').replace(/^\uFEFF/, '')), ...process.env };
      check = createChecker({ providers, accounts, env, ttlMs: 240_000 });
      lastContents = contents;
    }
    return check({ accountId: values.account, force });
  }

  if (command === 'worker') {
    const io = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of io) {
      if (line !== 'refresh' && line !== 'cached') continue;
      try { console.log(JSON.stringify(await refresh(line === 'refresh'))); }
      catch (error) { console.log(JSON.stringify({ error: error instanceof ProviderError ? error.message : 'Could not read quota.' })); }
    }
    return;
  }
  const snapshot = await refresh(true);
  if (values.json) console.log(JSON.stringify(snapshot, null, 2));
  else display(snapshot);
  if (snapshot.accounts.every(account => !account.quotas.length)) process.exitCode = 1;
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
