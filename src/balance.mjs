import { credential } from './http.mjs';
import { ProviderError } from './model.mjs';

export function balanceAmount(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) return value.trim();
  return null;
}

export async function requestBalance(account, { env, request }, keyName, endpoint) {
  const key = credential(account, env, 'apiKeyEnv', keyName);
  if (!key) {
    const name = account.options.apiKeyEnv ?? keyName;
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new ProviderError('Set apiKeyEnv to the name of a local environment variable.');
    }
    throw new ProviderError(`Add ${name} in local settings to check this balance.`);
  }
  try {
    return await request(endpoint, { method: 'GET', headers: { authorization: `Bearer ${key}` } });
  } catch (error) {
    if ([401, 403].includes(error?.status)) throw new ProviderError('The provider rejected the configured API key.');
    throw error;
  }
}
