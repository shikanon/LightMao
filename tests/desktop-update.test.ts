import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

const { download } = createRequire(import.meta.url)('../apps/desktop/update.cjs');
test('desktop download reports byte progress, validates release identity and cleans up failed transfers', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lightmao-download-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url =
    'https://github.com/shikanon/LightMao/releases/download/v1.0.0/LightMao-win32-x64.zip';
  const bytes = Buffer.from('test data!');
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const asset = {
    name: 'LightMao-win32-x64.zip',
    size: bytes.length,
    digest,
    browser_download_url: url,
  };
  const metadata = { tag_name: 'v1.0.0', prerelease: false, assets: [asset] };
  const updates: unknown[] = [];
  const input = { version: '1.0.0', target: 'win32-x64', url };
  const options = {
    input,
    platform: 'win32',
    arch: 'x64',
    current: '0.1.0',
    directory,
    progress: (s: unknown) => updates.push(s),
    request: async (path: string) => {
      if (path === 'https://api.github.com/repos/shikanon/LightMao/releases/tags/v1.0.0')
        return Response.json(metadata);
      assert.equal(path, url);
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(bytes.subarray(0, 4));
            c.enqueue(bytes.subarray(4));
            c.close();
          },
        }),
      );
    },
  };
  await assert.rejects(download({ ...options, arch: 'arm64' }));
  await assert.rejects(download({ ...options, current: '1.0.0' }));
  await assert.rejects(
    download({ ...options, input: { ...input, url: 'https://example.com/file.zip' } }),
  );
  metadata.prerelease = true;
  await assert.rejects(download(options));
  metadata.prerelease = false;
  asset.digest = 'sha256:' + 'a'.repeat(64);
  await assert.rejects(download(options), /校验失败/);
  assert.deepEqual(await readdir(directory), []);
  asset.digest = digest;
  updates.length = 0;
  const path = await download(options);
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(updates, [
    { phase: 'download', percent: 40 },
    { phase: 'download', percent: 100 },
    { phase: 'verify' },
  ]);
});
