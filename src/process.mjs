import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { ProviderError } from './model.mjs';

const exec = promisify(execFile);
const systemVars = new Set([
  'path', 'pathext', 'home', 'homedrive', 'homepath', 'userprofile', 'appdata', 'localappdata',
  'systemroot', 'windir', 'comspec', 'temp', 'tmp', 'tmpdir', 'lang', 'lc_all', 'username', 'user', 'logname',
  'programdata', 'programfiles', 'programfiles(x86)', 'commonprogramfiles', 'systemdrive',
  'xdg_config_home', 'xdg_data_home', 'xdg_cache_home', 'xdg_state_home', 'xdg_runtime_dir',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'ssl_cert_file', 'ssl_cert_dir',
]);

export function childEnvironment(env, additions) {
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => systemVars.has(key.toLowerCase()))), ...additions };
}

export async function runLocal(file, args, { json = true, ...options }) {
  try {
    const { stdout } = await exec(file, args, { windowsHide: true, maxBuffer: 1024 * 1024, ...options });
    const output = stdout.trim().replace(/^\uFEFF/, '');
    return json ? JSON.parse(output) : output;
  } catch (error) {
    if (error.code === 'ENOENT') throw new ProviderError('Antigravity CLI was not found. Install agy and sign in.');
    throw new ProviderError('Antigravity CLI did not return a usage report. Check its version and sign-in.');
  }
}

export function codexRpc(file, options, signal, args = ['app-server']) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], ...options });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const results = {};
    let completed = false;

    function finish(error) {
      if (completed) return;
      completed = true;
      signal.removeEventListener('abort', finishPending);
      lines.close();
      child.stdin.destroy();
      if (child.pid && child.exitCode === null) child.kill();
      if (error) reject(new ProviderError(error));
      else resolve(results);
    }

    function finishPending() {
      finish(results.limits ? null : 'Codex did not return usage limits. Check its sign-in and connection.');
    }

    function send(method, id, params) {
      child.stdin.write(`${JSON.stringify({ method, id, params })}\n`);
    }

    child.on('error', error => finish(error.code === 'ENOENT' ? 'Codex CLI was not found.' : 'Could not start the Codex app server.'));
    child.stdin.on('error', finishPending);
    child.on('close', finishPending);
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id === 0) {
        if (message.error) return finish('Codex app-server initialization failed.');
        send('initialized');
        send('account/rateLimits/read', 1);
        send('account/usage/read', 2);
      }
      if (message.id === 1) {
        if (message.error || !message.result) return finish('Codex usage is unavailable. Check that Codex is signed in with ChatGPT.');
        results.limits = message.result;
      }
      if (message.id === 2) results.activity = message.result ?? null;
      if (results.limits && 'activity' in results) finish();
    });
    if (signal.aborted) finishPending();
    else {
      signal.addEventListener('abort', finishPending, { once: true });
      send('initialize', 0, { clientInfo: { name: 'unified-quota-checker', version: '0.1.0' } });
    }
  });
}
