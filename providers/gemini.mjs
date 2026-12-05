import { credential } from '../src/http.mjs';
import { fractionToPercent, ProviderError, quota } from '../src/model.mjs';

const signature = '2/dWbCvkVB0X16r9NPnxifeOAAqdCqMf0xeWvau9yPy7g=';
const variables = {
  g1Request: { entrypoints: ['GEMINI_USAGE_SETTINGS_UPGRADE_BANNER'] },
  workspaceRequest: { recommendationsForSurfaceRequests: [] },
};
const periods = { GXU_FIVE_HOURLY: ['5-hour', 300], GXU_WEEKLY: ['Weekly', 10080] };
const origin = 'https://gemini.google.com';
let knownSignature = signature;

export function parseGemini(data) {
  const pools = (Array.isArray(data) ? data : [data])
    .map(entry => entry?.data?.viewer?.rpcs?.getUsageInfo?.pools).find(Array.isArray);
  if (!Array.isArray(pools)) return [];
  return pools.flatMap(entry => {
    const key = entry?.poolType ?? entry?.type ?? entry?.poolId ?? entry?.id;
    if (!Object.hasOwn(periods, key)) return [];
    const [window, durationMinutes] = periods[key];
    const used = fractionToPercent(entry.percentageUsed ?? entry.gxu?.percentageUsed);
    const resetAt = entry.gxu?.windowRefreshesAt ?? entry.windowRefreshesAt;
    if (used === null && !resetAt) return [];
    return [quota({ id: key, pool: 'Gemini web', window, durationMinutes, resetAt, remainingPercent: used === null ? null : 100 - used })];
  });
}

async function discoverSignature(request, headers, authUser) {
  const app = new URL(authUser === null ? '/app' : `/u/${authUser}/app`, origin);
  const html = await request(app, { headers, asText: true, timeoutMs: 3500 });
  const pattern = /@messages\/assets\/(UsagePage(?:Surface|Loading)-[\w-]+\.js)/g;
  const bundles = [...new Set([...html.matchAll(pattern)].map(match => match[1]))].slice(0, 3);
  const results = await Promise.allSettled(bundles.map(bundle => request(
    `https://www.gstatic.com/bg3/boq-bard-web/islands/assets/${bundle}`, { asText: true, timeoutMs: 3500 },
  )));
  for (const result of results) {
    const id = /\bid:\s*["'`](2\/[\w+/=-]+)["'`]\s*,\s*metadata:\s*\{[^}]*\}\s*,\s*name:\s*["'`]UsagePageQuery["'`]/.exec(result.value ?? '')?.[1];
    if (id) return id;
  }
  return null;
}

export default {
  apiVersion: 1, id: 'gemini', label: 'Gemini web',
  async collect(account, { env, request }) {
    const cookie = credential(account, env, 'cookieEnv', 'QUOTA_GEMINI_COOKIE');
    if (!cookie) throw new ProviderError('Set QUOTA_GEMINI_COOKIE from your signed-in Gemini usage page.');
    const authUser = account.options.authUser === undefined ? null : String(account.options.authUser);
    if (authUser !== null && !/^\d+$/.test(authUser)) throw new ProviderError('Gemini authUser must be a numeric Google account index.');
    const headers = { cookie, referer: `${origin}/usage` };
    async function query(id) {
      const prefix = authUser === null ? '' : `/u/${authUser}`;
      const url = new URL(`${prefix}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery`, origin);
      url.searchParams.set('query_signature', id);
      url.searchParams.set('variables', JSON.stringify(variables));
      return parseGemini(await request(url, { headers, timeoutMs: 4500 }));
    }
    const attempted = knownSignature;
    let quotas = await query(attempted).catch(error => {
      if (error.message.includes('HTTP 401') || error.message.includes('HTTP 403')) throw error;
      return [];
    });
    if (!quotas.length) {
      const fresh = await discoverSignature(request, headers, authUser).catch(() => null);
      if (fresh && fresh !== attempted) {
        quotas = await query(fresh);
        if (quotas.length) knownSignature = fresh;
      }
    }
    if (!quotas.length) throw new ProviderError('Gemini returned no supported limits. Check the signed-in account or refresh its session cookie.');
    return { source: 'Gemini usage page', quotas, tokenNote: 'The Gemini web usage response supplies quota percentages and resets.' };
  },
};
