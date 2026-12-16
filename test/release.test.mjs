import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compareVersions, downloadRelease, fetchRelease, installArchive, portableName, selectRelease } from '../src/release.mjs';

const bytes = Buffer.from('synthetic portable archive');
const digest = createHash('sha256').update(bytes).digest('hex');
const tag = 'v0.1.10';
const repository = 'example/quotas';
const name = `${portableName(tag.slice(1))}.zip`;
const url = `https://github.com/${repository}/releases/download/${tag}/${name}`;
const data = { tag_name: tag, draft: false, prerelease: false,
  assets: [{ name, browser_download_url: url, digest: `sha256:${digest}`, size: bytes.length, state: 'uploaded' }] };

test('the updater selects a newer stable x64 asset only when the official GitHub digest is present', () => {
  assert.equal(compareVersions('0.1.10', '0.1.9'), 1);
  assert.equal(compareVersions('1.0.0', '2.0.0'), -1);
  assert.equal(selectRelease(data, '0.1.10', repository), null);
  assert.deepEqual(selectRelease(data, '0.1.9', repository), { version: '0.1.10', url, digest, size: bytes.length });
  assert.throws(() => selectRelease({ ...data, prerelease: true }, '0.1.9', repository), /invalid stable release/);
  assert.throws(() => selectRelease({ ...data, assets: [{ ...data.assets[0], digest: null }] }, '0.1.9', repository), /missing a verified/);
});

test('the updater verifies the exact archive through GitHub redirects and removes invalid downloads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quota-release-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = join(root, 'app.zip');
  const release = selectRelease(data, '0.1.9', repository);
  const asset = 'https://release-assets.githubusercontent.com/archive';
  const fetcher = async request => request.href === url ? Response.redirect(asset) : new Response(bytes);
  await downloadRelease(release, destination, { fetcher });
  assert.deepEqual(await readFile(destination), bytes);
  const invalid = join(root, 'invalid.zip');
  await assert.rejects(downloadRelease({ ...release, digest: 'a'.repeat(64) }, invalid, { fetcher }), /SHA-256/);
  await assert.rejects(access(invalid), { code: 'ENOENT' });
  await assert.rejects(downloadRelease(release, invalid, { fetcher: async () => Response.redirect('https://example.org/archive') }), /unexpected host/);
});

test('the updater can use the public release page and matching SHA-256 asset under the API rate limit', async () => {
  const latest = `https://github.com/${repository}/releases/latest`;
  const fetcher = async request => {
    if (String(request).startsWith('https://api.github.com')) return new Response('{}', { status: 403 });
    if (String(request) === latest) return Response.redirect(`https://github.com/${repository}/releases/tag/${tag}`);
    assert.equal(String(request), `${url}.sha256`);
    return new Response(`${digest}  ${name}\n`);
  };
  assert.deepEqual(await fetchRelease('0.1.9', repository, fetcher), { version: '0.1.10', url, digest, size: null });
});

test('the Windows updater works when the parent has an incompatible PowerShell module path', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'quota-upgrade-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = join(root, 'new');
  const archive = join(root, 'fixture.zip');
  const current = join(root, 'old');
  const output = join(root, 'releases');
  await Promise.all([mkdir(join(fixture, 'src'), { recursive: true }), mkdir(join(fixture, 'runtime'), { recursive: true }), mkdir(current), mkdir(output)]);
  await Promise.all([
    writeFile(join(fixture, 'package.json'), JSON.stringify({ version: '0.1.10' })),
    writeFile(join(fixture, 'portable-release.json'), JSON.stringify({ version: '0.1.10', repository, platform: 'windows-x64' })),
    ...['Start-QuotaTray.vbs', 'QuotaTray.ps1', 'src/cli.mjs', 'runtime/node.exe'].map(path => writeFile(join(fixture, path), 'Fixture only')),
    writeFile(join(current, 'accounts.json'), 'local account configuration'),
    writeFile(join(output, '.quota-active-release'), portableName('0.1.9')),
  ]);
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:QUOTA_FIXTURE, $env:QUOTA_FIXTURE_ZIP)'],
  { env: { ...process.env, QUOTA_FIXTURE: fixture, QUOTA_FIXTURE_ZIP: archive }, timeout: 6000 });
  const sha = createHash('sha256').update(await readFile(archive)).digest('hex');
  const args = { archive, release: { version: '0.1.10', digest: sha }, repository, current, output,
    installer: fileURLToPath(new URL('../scripts/Install-PortableUpdate.ps1', import.meta.url)),
    env: { ...process.env, PSModulePath: join(root, 'nonexistent-module-dir') } };
  const blockedInstaller = join(root, 'Install-PortableUpdate.ps1');
  await copyFile(args.installer, blockedInstaller);
  await writeFile(`${blockedInstaller}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
  await assert.rejects(installArchive({ ...args, installer: blockedInstaller }), {
    code: 'INSTALLER_BLOCKED', message: /PowerShell blocked.*select Unblock/,
  });
  await assert.rejects(access(join(output, portableName('0.1.10'))), { code: 'ENOENT' });
  const install = () => installArchive(args).catch(error => {
    assert.fail(error.cause?.stderr?.trim() || error.cause?.message || error.message);
  });
  const launcher = await install();
  assert.equal(launcher, join(output, portableName('0.1.10'), 'Start-QuotaTray.vbs'));
  assert.equal(await readFile(join(output, portableName('0.1.10'), 'accounts.json'), 'utf8'), 'local account configuration');
  assert.equal(await readFile(join(output, '.quota-active-release'), 'utf8'), portableName('0.1.10'));
  assert.equal(await install(), launcher);
  await writeFile(join(output, portableName('0.1.10'), '.installed-sha256'), 'different digest');
  await assert.rejects(installArchive(args), /A different copy of this version already exists/);
});

test('Windows cleanup selects only older releases whose local files carried over', { skip: process.platform !== 'win32' }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'quota-cleanup-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const setup = async (version, options = {}) => {
    const folder = join(root, portableName(version));
    await Promise.all(['src', 'runtime', 'plugins'].map(path => mkdir(join(folder, path), { recursive: true })));
    await Promise.all([
      writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'unified-quota-checker', version,
        repository: { url: `https://github.com/${repository}.git` } })),
      writeFile(join(folder, 'portable-release.json'), JSON.stringify({ version, repository: options.repository ?? repository, platform: 'windows-x64' })),
      writeFile(join(folder, 'accounts.json'), options.accounts ?? 'migrated accounts'),
      writeFile(join(folder, 'plugins', 'local.mjs'), options.plugin ?? 'migrated extension'),
      ...['QuotaTray.ps1', 'Start-QuotaTray.vbs', 'src/cli.mjs', 'runtime/node.exe'].map(path => writeFile(join(folder, path), 'Fixture only')),
    ]);
    return folder;
  };
  const current = await setup('0.2.11');
  const eligible = await setup('0.2.10');
  const differentAccounts = await setup('0.2.9', { accounts: 'older local configuration' });
  const differentPlugin = await setup('0.2.8', { plugin: 'older local extension' });
  const extraFile = await setup('0.2.7');
  const otherProject = await setup('0.2.5', { repository: 'other/project' });
  const newer = await setup('0.2.12');
  await writeFile(join(extraFile, 'src', 'local-notes.txt'), 'Keep locally added files.');
  await writeFile(join(current, '.installed-sha256'), digest);
  const pointer = join(root, '.quota-active-release');
  await writeFile(pointer, portableName('0.2.10'));
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cleanup = join(current, 'scripts', 'Remove-OldPortableReleases.ps1');
  await mkdir(join(current, 'scripts'));
  await copyFile(fileURLToPath(new URL('../scripts/Remove-OldPortableReleases.ps1', import.meta.url)), cleanup);
  const preview = async () => (await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy',
    'RemoteSigned', '-File', cleanup, '-WhatIf', '-Verbose'], { windowsHide: true, timeout: 10000 })).stdout;
  assert.equal((await preview()).trim(), '');
  await writeFile(pointer, portableName('0.2.11'));
  const selected = await preview();
  assert.ok(selected.includes(basename(eligible)), selected || `Cleanup did not select the eligible release at ${eligible}.`);
  for (const preserved of [current, differentAccounts, differentPlugin, extraFile, otherProject, newer]) {
    assert.ok(!selected.includes(basename(preserved)), selected);
    await access(preserved);
  }
  await access(eligible);

  await t.test('linked directories keep a release in place', async t => {
    const linked = await setup('0.2.6');
    const target = join(current, 'src', 'linked');
    await mkdir(target);
    try {
      await symlink(target, join(linked, 'src', 'linked'), 'junction');
    } catch (error) {
      if (error.code !== 'EPERM') throw error;
      t.skip('The test environment does not allow creating junctions.');
      return;
    }
    assert.ok(!(await preview()).includes(basename(linked)));
  });
});
