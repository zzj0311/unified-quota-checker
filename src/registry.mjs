import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ProviderError } from './model.mjs';

const builtIns = fileURLToPath(new URL('../providers/', import.meta.url));
const validId = /^[a-z][a-z0-9-]*$/;

export async function loadProviders(pluginDir = 'plugins') {
  const providers = new Map();
  for (const dir of [builtIns, resolve(pluginDir)]) {
    let files;
    try { files = await readdir(dir, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT' && dir !== builtIns) continue; throw error; }
    for (const file of files.filter(entry => entry.isFile() && entry.name.endsWith('.mjs')).sort((a, b) => a.name.localeCompare(b.name))) {
      const { default: plugin } = await import(pathToFileURL(join(dir, file.name)).href);
      if (plugin?.apiVersion !== 1 || !validId.test(plugin.id ?? '') || typeof plugin.label !== 'string' || typeof plugin.collect !== 'function') {
        throw new ProviderError(`Invalid provider extension: ${file.name}.`);
      }
      if (providers.has(plugin.id)) throw new ProviderError(`Duplicate provider ID: ${plugin.id}.`);
      providers.set(plugin.id, plugin);
    }
  }
  return providers;
}

export async function loadAccounts(providers, filename = 'accounts.json') {
  let config;
  try { config = JSON.parse((await readFile(resolve(filename), 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new ProviderError(`Could not read account configuration: ${filename}.`);
    if (filename !== 'accounts.json') throw new ProviderError(`Account configuration was not found: ${filename}.`);
    config = { accounts: [...providers.values()].filter(p => p.defaultAccount !== false).map(p => ({ id: p.id, provider: p.id, label: p.label })) };
  }
  if (!Array.isArray(config?.accounts) || !config.accounts.length) throw new ProviderError('Account configuration needs a nonempty accounts array.');
  const ids = new Set();
  const accounts = config.accounts.map(entry => {
    if (!validId.test(entry?.id ?? '') || !providers.has(entry?.provider) || ids.has(entry.id)) {
      throw new ProviderError('Each configured account needs a unique lowercase ID and a known provider.');
    }
    if (entry.options !== undefined && (!entry.options || Array.isArray(entry.options) || typeof entry.options !== 'object')) {
      throw new ProviderError(`Account options must be an object for ${entry.id}.`);
    }
    ids.add(entry.id);
    return { id: entry.id, provider: entry.provider, label: String(entry.label ?? providers.get(entry.provider).label), options: entry.options ?? {} };
  });
  const configured = new Set(accounts.map(account => account.provider));
  for (const provider of providers.values()) {
    if (provider.kind === 'balance' && provider.defaultAccount !== false && !ids.has(provider.id) && !configured.has(provider.id)) {
      accounts.push({ id: provider.id, provider: provider.id, label: provider.label, options: {} });
    }
  }
  return accounts;
}
