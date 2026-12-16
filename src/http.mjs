import { ProviderError } from './model.mjs';

export async function requestJson(url, { fetcher = fetch, timeoutMs = 7000, headers, body, asText = false, ...options } = {}) {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetcher(url, {
      ...options,
      redirect: 'error',
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      headers: { accept: asText ? '*/*' : 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const reason = [401, 403].includes(response.status) ? ' Sign in again or check the configured credential.' : '';
      const error = new ProviderError(`Usage endpoint returned HTTP ${response.status}.${reason}`);
      error.status = response.status;
      throw error;
    }
    const responseText = await response.text();
    if (asText) return responseText;
    try { return JSON.parse(responseText.replace(/^\)\]\}'\s*/, '')); }
    catch { throw new ProviderError('Usage endpoint returned invalid JSON.'); }
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (['AbortError', 'TimeoutError'].includes(error?.name)) throw new ProviderError('Usage request timed out.');
    throw new ProviderError('Could not reach the usage endpoint.');
  }
}

export function credential(account, env, option, defaultName) {
  const envName = account.options[option] ?? defaultName;
  const value = typeof envName === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(envName) ? env[envName] : null;
  return typeof value === 'string' ? value.trim() || null : null;
}
