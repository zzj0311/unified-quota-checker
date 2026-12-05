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

function accountPrefix(account) {
  if (account.options.authUser === undefined) return '';
  const index = String(account.options.authUser);
  if (!/^\d+$/.test(index)) throw new ProviderError('Gemini authUser must be a numeric Google account index.');
  return `/u/${index}`;
}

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
  browserEntry: account => `${origin}${accountPrefix(account)}/usage`,
  async collect(account, { env, request, browser, signal }) {
    const cookie = credential(account, env, 'cookieEnv', 'QUOTA_GEMINI_COOKIE');
    const legacy = account.options.source === 'cookie';
    if (legacy && !cookie) throw new ProviderError('Legacy cookie mode needs a configured Gemini session header.');
    const prefix = accountPrefix(account);
    const authUser = prefix ? prefix.slice(3) : null;
    const headers = cookie ? { cookie, referer: `${origin}/usage` } : {};
    const queryPath = `${prefix}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery`;
    async function read(session, observed) {
      let quotas = parseGemini(observed);
      if (quotas.length) return quotas;
      async function query(id) {
        const url = new URL(queryPath, origin);
        url.searchParams.set('query_signature', id);
        url.searchParams.set('variables', JSON.stringify(variables));
        return parseGemini(await session(url, { headers, timeoutMs: 4500 }));
      }
      const attempted = knownSignature;
      quotas = await query(attempted).catch(error => {
        if (/HTTP 40[13]|Sign in again/.test(error.message)) throw error;
        return [];
      });
      if (!quotas.length) {
        const discover = (url, options) => new URL(url).origin === origin ? session(url, options) : request(url, options);
        const fresh = await discoverSignature(discover, headers, authUser).catch(() => null);
        if (fresh && fresh !== attempted) {
          quotas = await query(fresh);
          if (quotas.length) knownSignature = fresh;
        }
      }
      return quotas;
    }
    const quotas = legacy ? await read(request) : await browser.withPage(account,
      `${origin}${prefix}/usage`, async page => read(page.request, await page.response(queryPath, 2100)), signal, [queryPath]);
    if (!quotas.length) throw new ProviderError('Gemini returned no supported limits. Check the signed-in account in Chrome.');
    return { source: 'Gemini usage page', quotas, tokenNote: 'The Gemini web usage response supplies quota percentages and resets.' };
  },
};
