import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { access, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ProviderError } from './model.mjs';
import { childEnvironment } from './process.mjs';

const timeout = 5500;
const launchers = new Map();
const signInOrigins = new Set(['https://auth.openai.com', 'https://accounts.google.com']);

function onSignInPage(state, origin) {
  return signInOrigins.has(state?.origin) || (state?.origin === origin &&
    /(?:^|\/)(?:login|signin|sign-in)(?:\/|$)/.test(state.path));
}

export function profileDir(account, env) {
  const id = account.id === account.provider ? 'default' : account.id;
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new ProviderError('Invalid Chrome account profile.');
  return join(env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'UnifiedQuotaChecker', 'ChromeProfiles', id);
}

async function findChrome(env) {
  const locations = [env.ProgramW6432, env.ProgramFiles ?? env.PROGRAMFILES, env['ProgramFiles(x86)'], env.LOCALAPPDATA];
  const candidates = env.QUOTA_CHROME_EXE ? [env.QUOTA_CHROME_EXE]
    : locations.filter(Boolean).map(root => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  for (const file of new Set(candidates)) {
    if (isAbsolute(file) && await access(file).then(() => true, () => false)) return file;
  }
  throw new ProviderError('Chrome was not found. Set QUOTA_CHROME_EXE to an absolute Chrome path.');
}

function argsFor(dir) {
  return [`--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-mode'];
}

export async function connectChrome(account, env, entryUrl) {
  const target = new URL(entryUrl);
  if (target.protocol !== 'https:' || target.username || target.password) throw new ProviderError('Invalid browser sign-in page.');
  const dir = profileDir(account, env);
  const exe = await findChrome(env);
  await mkdir(dir, { recursive: true });
  // This is an ordinary interactive Chrome window. The user enters credentials there.
  const child = spawn(exe, [...argsFor(dir), '--new-window', target.href], {
    detached: true, stdio: 'ignore', env: childEnvironment(env, {}),
  });
  child.on('error', () => {});
  try { await once(child, 'spawn'); }
  catch { throw new ProviderError('Could not open the dedicated Chrome window.'); }
  if (!launchers.has(dir)) {
    launchers.set(dir, child);
    child.once('exit', () => { if (launchers.get(dir) === child) launchers.delete(dir); });
  }
  child.unref();
}

export function makeChromePipe(input, output) {
  const events = new EventEmitter();
  const pending = new Map();
  let pieces = [];
  let bytes = 0;
  let sequence = 0;
  let closed = false;

  function close() {
    closed = true;
    for (const request of pending.values()) request.reject(new ProviderError('Chrome closed the quota session.'));
  }
  input.on('error', close);
  output.on('error', close);
  output.on('end', close);
  output.on('data', chunk => {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(0, start);
      const part = chunk.subarray(start, end === -1 ? undefined : end);
      bytes += part.length;
      if (bytes > 32 * 1024 * 1024) { output.destroy(); close(); return; }
      pieces.push(part);
      if (end === -1) break;
      const raw = Buffer.concat(pieces, bytes);
      start = end + 1;
      pieces = [];
      bytes = 0;
      let message;
      try { message = JSON.parse(raw); } catch { continue; }
      const request = pending.get(message.id);
      if (request) {
        if (message.error) request.reject(new ProviderError(`Chrome could not complete ${request.method}.`));
        else request.resolve(message.result);
      } else if (message.method) events.emit(message.method, message.params, message.sessionId);
    }
  });

  return {
    events, close,
    async send(method, params, sessionId, signal, time = timeout) {
      if (closed || signal?.aborted) throw new ProviderError('Chrome quota check ended.');
      const id = ++sequence;
      let timer;
      let cancel;
      try {
        return await new Promise((resolve, reject) => {
          pending.set(id, { method, resolve, reject });
          cancel = () => reject(new ProviderError('Chrome quota check timed out.'));
          timer = setTimeout(cancel, time);
          signal?.addEventListener('abort', cancel, { once: true });
          input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
        });
      } finally {
        clearTimeout(timer);
        if (cancel) signal?.removeEventListener('abort', cancel);
        pending.delete(id);
      }
    },
  };
}

async function startChrome(dir, env, windowed) {
  if (launchers.has(dir)) throw new ProviderError('Close the dedicated Chrome window after signing in, then refresh.');
  const configured = await access(join(dir, 'Local State')).then(() => true, () => false);
  if (!configured) throw new ProviderError('Use Connect with Chrome in the tray to sign in.');
  const file = await findChrome(env);
  const child = spawn(file, [...argsFor(dir), ...(windowed ? [] : ['--headless']), '--remote-debugging-pipe', 'about:blank'], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true, env: childEnvironment(env, {}),
  });
  const pipe = makeChromePipe(child.stdio[3], child.stdio[4]);
  const exit = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  child.once('exit', pipe.close);
  child.once('error', pipe.close);
  const stop = async () => {
    await pipe.send('Browser.close', undefined, undefined, undefined, 650).catch(() => {});
    const exited = await Promise.race([exit.then(() => true), delay(900, false, { ref: false })]);
    if (!exited && child.pid) child.kill();
    pipe.close();
    child.stdio[3].destroy();
    child.stdio[4].destroy();
  };
  try { await pipe.send('Browser.getVersion'); }
  catch { await stop(); throw new ProviderError('Chrome could not open the quota profile. Close its sign-in window and refresh.'); }
  return { pipe, stop };
}

async function readPage(browser, entryUrl, read, signal, paths = []) {
  const entry = new URL(entryUrl);
  if (entry.protocol !== 'https:' || entry.username || entry.password) throw new ProviderError('Invalid Chrome usage page.');
  const { pipe } = browser;
  const { targetId } = await pipe.send('Target.createTarget', { url: 'about:blank' }, undefined, signal);
  let listener;
  let finished;
  let failed;
  try {
    const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true }, undefined, signal);
    const send = (method, params, time) => pipe.send(method, params, sessionId, signal, time);
    const responses = new Map();
    const payloads = new Map();
    let documentStatus;
    if (paths.length) {
      await send('Network.enable', { maxTotalBufferSize: 5 * 1024 * 1024, maxResourceBufferSize: 2 * 1024 * 1024 });
      listener = ({ requestId, response, type }, session) => {
        if (session !== sessionId) return;
        try {
          const url = new URL(response.url);
          if (url.origin !== entry.origin) return;
          if (type === 'Document' && url.pathname === entry.pathname) documentStatus = response.status;
          if (response.status >= 200 && response.status < 300 && paths.includes(url.pathname)) responses.set(requestId, url.pathname);
        } catch { /* Chrome may report a non-URL resource identifier. */ }
      };
      finished = ({ requestId }, session) => {
        if (session !== sessionId || !responses.has(requestId)) return;
        const path = responses.get(requestId);
        responses.delete(requestId);
        payloads.set(path, send('Network.getResponseBody', { requestId }).then(result => {
          const body = result.base64Encoded ? Buffer.from(result.body, 'base64').toString() : result.body;
          return JSON.parse(body.replace(/^\)\]\}'\s*/, ''));
        }).catch(() => null));
      };
      failed = ({ requestId }, session) => { if (session === sessionId) responses.delete(requestId); };
      pipe.events.on('Network.responseReceived', listener);
      pipe.events.on('Network.loadingFinished', finished);
      pipe.events.on('Network.loadingFailed', failed);
    }
    const navigation = await send('Page.navigate', { url: entry.href }, 8500);
    if (navigation.errorText) throw new ProviderError('Chrome could not reach the provider’s usage page.');
    const evaluate = async expression => {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 8500);
      if (response.exceptionDetails) throw new ProviderError('Chrome could not read the provider’s usage page.');
      return response.result?.value;
    };
    let state;
    for (let retry = 0; retry < 16; retry++) {
      state = await evaluate('({ origin: location.origin, path: location.pathname })').catch(() => null);
      if (state?.origin && state.origin !== 'null') break;
      if (signal?.aborted) break;
      await delay(100);
    }
    if (onSignInPage(state, entry.origin)) {
      throw new ProviderError('Sign in again using Connect with Chrome in the tray.');
    }
    if (state?.origin !== entry.origin) throw new ProviderError('Chrome did not open the provider’s usage page.');
    return await read({
      async status() {
        const state = await evaluate(`({ origin: location.origin, path: location.pathname,
          login: Boolean(document.querySelector('[data-testid="login-button"], [data-testid="composer-login-button"]')),
          verification: Boolean(document.querySelector('#challenge-form, #cf-challenge-running')) || document.title === 'Just a moment…' })`);
        let status = 'open';
        if (onSignInPage(state, entry.origin)) status = 'signed-out';
        else if (state?.origin !== entry.origin) status = 'redirected';
        else if (state.verification) status = 'verification';
        else if (state.login) status = 'signed-out';
        return { status, httpStatus: documentStatus };
      },
      async request(url, { method = 'GET', body, asText = false, timeoutMs = 5000 } = {}) {
        const target = new URL(url, entry.origin);
        if (entry.origin !== target.origin || target.username || target.password) throw new ProviderError('Chrome usage requests must stay on the provider’s site.');
        const args = JSON.stringify({ origin: entry.origin, url: target.href, method, body, asText, timeoutMs });
        const result = await evaluate(`(async ({origin,url,method,body,asText,timeoutMs}) => {
          if (location.origin !== origin) return { error: true };
          try {
            const response = await fetch(url, { method, credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
              headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
            if (!response.ok) return { status: response.status };
            const value = await response.text();
            if (value.length > 8 * 1024 * 1024) return { error: true };
            return { value: asText ? value : JSON.parse(value.replace(/^\\)\\]\\}'\\s*/, '')) };
          } catch { return { error: true }; }
        })(${args})`);
        if ([401, 403].includes(result?.status)) throw new ProviderError('Sign in again using Connect with Chrome in the tray.');
        if (result?.status) throw new ProviderError(`The browser usage endpoint returned HTTP ${result.status}.`);
        if (!result || result.error) throw new ProviderError('Chrome did not receive usable quota data from the provider.');
        return result.value;
      },
      async response(path, waitMs = 4600) {
        if (!paths.includes(path)) throw new ProviderError('Invalid usage response filter.');
        const deadline = Date.now() + waitMs;
        while (!payloads.has(path) && Date.now() < deadline && !signal?.aborted) await delay(100);
        return await payloads.get(path) ?? null;
      },
    });
  } finally {
    if (listener) pipe.events.off('Network.responseReceived', listener);
    if (finished) pipe.events.off('Network.loadingFinished', finished);
    if (failed) pipe.events.off('Network.loadingFailed', failed);
    await pipe.send('Target.closeTarget', { targetId }, undefined, undefined, 750).catch(() => {});
  }
}

export function chromeBatch(env, { windowedAccounts = [] } = {}) {
  const profiles = new Map();
  const windowedProfiles = new Set(windowedAccounts.map(account => profileDir(account, env)));
  return {
    async withPage(account, entryUrl, read, signal, paths) {
      const dir = profileDir(account, env);
      if (!profiles.has(dir)) profiles.set(dir, startChrome(dir, env, windowedProfiles.has(dir)));
      return readPage(await profiles.get(dir), entryUrl, read, signal, paths);
    },
    async close() {
      const browsers = await Promise.allSettled(profiles.values());
      await Promise.all(browsers.flatMap(result => result.status === 'fulfilled' ? [result.value.stop()] : []));
    },
  };
}
