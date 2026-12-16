import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdtemp, readFile, rm, rmdir, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const versionPattern = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
const repositoryPattern = /^[a-z\d-]+\/[a-z\d_.-]+$/i;
const assetHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const zipLimit = 220 * 1024 * 1024;

export function compareVersions(left, right) {
  if (!versionPattern.test(left) || !versionPattern.test(right)) throw new Error('Invalid release version.');
  const versions = [left, right].map(version => version.split('.').map(Number));
  for (let index = 0; index < 3; index++) {
    const difference = versions[0][index] - versions[1][index];
    if (difference) return Math.sign(difference);
  }
  return 0;
}

export function portableName(version) {
  return `unified-quota-checker-v${version}-windows-x64`;
}

export function selectRelease(data, version, repository) {
  if (!repositoryPattern.test(repository) || !versionPattern.test(version)) throw new Error('Invalid app release configuration.');
  if (data?.draft !== false || data.prerelease !== false || !/^v/.test(data.tag_name ?? '')) throw new Error('GitHub returned an invalid stable release.');
  const candidate = data.tag_name.slice(1);
  if (compareVersions(candidate, version) <= 0) return null;
  const name = `${portableName(candidate)}.zip`;
  const asset = Array.isArray(data.assets) && data.assets.find(item => item.name === name && item.state === 'uploaded');
  const url = `https://github.com/${repository}/releases/download/v${candidate}/${name}`;
  const digest = /^sha256:([a-f0-9]{64})$/i.exec(asset?.digest ?? '')?.[1]?.toLowerCase();
  if (asset?.browser_download_url !== url || !digest || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > zipLimit) {
    throw new Error('GitHub release is missing a verified Windows x64 archive.');
  }
  return { version: candidate, url, digest, size: asset.size };
}

async function assetResponse(address, fetcher, signal) {
  let url = new URL(address);
  let response;
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !assetHosts.has(url.hostname)) {
      throw new Error('GitHub redirected the update to an unexpected host.');
    }
    response = await fetcher(url, { redirect: 'manual', signal });
    if (response.status < 300 || response.status >= 400) break;
    const target = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (!target) throw new Error('GitHub returned an invalid redirect.');
    url = new URL(target, url);
  }
  if (!response?.ok || !response.body) throw new Error('GitHub did not return the portable archive.');
  return response;
}

export async function downloadRelease(release, destination, { fetcher = fetch, signal = AbortSignal.timeout(180_000) } = {}) {
  const response = await assetResponse(release.url, fetcher, signal);
  const hash = createHash('sha256');
  let total = 0;
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.length;
      if (total > (release.size ?? zipLimit)) return callback(new Error('The update exceeds the permitted download size.'));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(destination, { flags: 'wx' }), { signal });
    if ((release.size !== null && total !== release.size) || hash.digest('hex') !== release.digest) throw new Error('The download failed its GitHub SHA-256 verification.');
  } catch (error) {
    if (error.code !== 'EEXIST') await rm(destination, { force: true }).catch(() => {});
    throw error;
  }
}

async function fetchReleaseFromWebsite(version, repository, fetcher) {
  const origin = `https://github.com/${repository}/releases`;
  const signal = AbortSignal.timeout(12_000);
  const latest = await fetcher(`${origin}/latest`, { redirect: 'manual', signal });
  const location = latest.headers.get('location');
  await latest.body?.cancel().catch(() => {});
  if (!location || ![301, 302, 303, 307, 308].includes(latest.status)) throw new Error('GitHub did not resolve its latest release.');
  const target = new URL(location, origin).href;
  const prefix = `${origin}/tag/v`;
  if (!target.startsWith(prefix)) throw new Error('GitHub returned an unexpected release location.');
  const candidate = target.slice(prefix.length);
  if (compareVersions(candidate, version) <= 0) return null;
  const name = `${portableName(candidate)}.zip`;
  const url = `${origin}/download/v${candidate}/${name}`;
  const checksum = await assetResponse(`${url}.sha256`, fetcher, signal);
  let value = '';
  for await (const chunk of Readable.fromWeb(checksum.body)) {
    value += chunk.toString('utf8');
    if (value.length > 512) throw new Error('The GitHub checksum file is larger than expected.');
  }
  const [digest, filename, extra] = value.trim().split(/\s+/);
  if (!/^[a-f0-9]{64}$/i.test(digest) || filename !== name || extra) throw new Error('Invalid SHA-256 file from the GitHub release.');
  return { version: candidate, url, digest: digest.toLowerCase(), size: null };
}

export async function fetchRelease(version, repository, fetcher = fetch) {
  if (!repositoryPattern.test(repository)) throw new Error('Invalid GitHub repository configuration.');
  const response = await fetcher(`https://api.github.com/repos/${repository}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'unified-quota-checker' },
    redirect: 'error', signal: AbortSignal.timeout(9000),
  }).catch(() => null);
  if (!response || [403, 429].includes(response.status)) {
    await response?.body?.cancel().catch(() => {});
    return fetchReleaseFromWebsite(version, repository, fetcher);
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub update check returned HTTP ${response.status}.`);
  return selectRelease(await response.json(), version, repository);
}

export async function installArchive({ archive, release, repository, current, output, installer, env = process.env }) {
  const powershell = join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // PowerShell 7 passes its own module search path to Node. The installer needs Windows PowerShell's defaults.
  const installerEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'));
  installerEnv.PSModulePath = join(dirname(powershell), 'Modules');
  const expected = resolve(output, portableName(release.version), 'Start-QuotaTray.vbs');
  try {
    await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File',
      installer, '-Archive', archive, '-Sha256', release.digest, '-Version', release.version, '-Repository', repository,
      '-CurrentDirectory', resolve(current), '-OutputDirectory', output],
    { encoding: 'utf8', windowsHide: true, timeout: 35_000, env: installerEnv });
    const marker = await readFile(join(dirname(expected), '.installed-sha256'), 'utf8');
    if (marker !== release.digest || !(await stat(expected)).isFile()) throw new Error('The installed folder does not match the verified release.');
    return expected;
  } catch (error) {
    if (error.killed) throw new Error('Windows PowerShell timed out while extracting the verified update.', { cause: error });
    const stderr = error.stderr?.trim();
    if (/SecurityError:[^\r\n]*\r?\n\s*\+\s*FullyQualifiedErrorId\s*:\s*UnauthorizedAccess\b/.test(stderr ?? '')) {
      const zone = await readFile(`${installer}:Zone.Identifier`, 'utf8').catch(() => '');
      if (/^ZoneId=[34]\s*$/m.test(zone)) {
        const blocked = new Error('Windows PowerShell blocked scripts\\Install-PortableUpdate.ps1. If you downloaded this copy from the official release, open the installer’s Properties, select Unblock, and retry the update.', { cause: error });
        blocked.code = 'INSTALLER_BLOCKED';
        throw blocked;
      }
    }
    const reason = (stderr || error.message).split(/\r?\n(?=At |\s*\+)/, 1)[0].replace(/\s+/g, ' ').slice(0, 400);
    throw new Error(`Could not install the verified update. ${reason}`, { cause: error });
  }
}

async function main() {
  const [command, expectedVersion] = process.argv.slice(2);
  if (!['check', 'install'].includes(command)) throw new Error('Use check or install.');
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  let repository = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\.git$/.exec(pkg.repository?.url ?? '')?.[1];
  let portable = false;
  try {
    const manifest = JSON.parse(await readFile(join(root, 'portable-release.json'), 'utf8'));
    if (manifest.version !== pkg.version || manifest.platform !== 'windows-x64') throw new Error('Invalid portable release configuration.');
    repository = manifest.repository;
    portable = true;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const release = await fetchRelease(pkg.version, repository);
  if (command === 'check') return { current: pkg.version, available: release?.version ?? null };
  if (!release || release.version !== expectedVersion) throw new Error('The available release changed. Check for updates again.');
  const directory = await mkdtemp(join(tmpdir(), 'quota-release-'));
  const archive = join(directory, 'release.zip');
  try {
    await downloadRelease(release, archive);
    const localBuild = 'G:\\build\\unifiedQuotaChecker';
    const hasLocalBuild = await access(localBuild).then(() => true, () => false);
    const output = process.env.QUOTA_RELEASE_HOME ? resolve(process.env.QUOTA_RELEASE_HOME) : portable && basename(root) === portableName(pkg.version)
      ? dirname(root) : hasLocalBuild ? localBuild : join(process.env.LOCALAPPDATA ?? homedir(), 'UnifiedQuotaChecker', 'releases');
    const launcher = await installArchive({ archive, release, repository, current: root, output,
      installer: join(root, 'scripts', 'Install-PortableUpdate.ps1') });
    return { installed: release.version, launcher };
  } finally {
    await rm(archive, { force: true }).catch(() => {});
    await rmdir(directory).catch(() => {});
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) {
  main().then(result => console.log(JSON.stringify(result)), error => {
    console.log(JSON.stringify({ error: error?.message ?? 'The GitHub update failed.', installerBlocked: error?.code === 'INSTALLER_BLOCKED' }));
    process.exitCode = 1;
  });
}
