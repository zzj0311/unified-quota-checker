import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareVersions, downloadRelease, fetchRelease, portableName, selectRelease } from '../src/release.mjs';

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
