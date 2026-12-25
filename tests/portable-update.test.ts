import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { zipSync, strToU8 } from 'fflate';

test('portable unpacker keeps UTF-8 names and refuses traversal', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-utf8-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'test.zip');
  const run = () =>
    new Promise<void>((resolve, reject) => {
      const worker = new Worker(new URL('../apps/desktop/unpack-portable.cjs', import.meta.url), {
        workerData: { archive, destination: dir },
        execArgv: [],
      });
      worker.once('error', reject);
      worker.once('exit', (code) => (code === 0 ? resolve() : reject(Error('worker failed'))));
    });
  const name = 'LightMao/resources/☃️-轻喵.txt';
  await writeFile(archive, zipSync({ [name]: strToU8('lightmao') }));
  await run();
  assert.equal(await readFile(join(dir, name), 'utf8'), 'lightmao');
  await writeFile(archive, zipSync({ 'LightMao/../outside.txt': strToU8('bad') }));
  await assert.rejects(run(), /路径异常/);
});

const { portableUpdates } = createRequire(import.meta.url)('../apps/desktop/portable-update.cjs');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
async function fixture(dir: string) {
  const file = join(dir, 'download.zip');
  const payload = JSON.stringify({
    schema: 1,
    version: '0.2.3',
    portable: hash('fixture-exe'),
    files: {
      'win32-x64': { name: 'LightMao-0.2.3-win32-x64.zip', size: 7, sha256: hash('archive') },
      'darwin-arm64': { name: 'LightMao-0.2.3-macos-arm64.dmg', size: 7, sha256: hash('archive') },
    },
  });
  await writeFile(
    join(dir, 'installer.json'),
    JSON.stringify({
      payload,
      signature: sign(null, Buffer.from(payload), privateKey).toString('base64'),
    }),
  );
  const unzip = async (archive: string, tmp: string) => {
    assert.equal(await readFile(archive, 'utf8'), 'archive');
    await mkdir(join(tmp, 'LightMao/resources/app'), { recursive: true });
    await writeFile(join(tmp, 'LightMao/resources/app/package.json'), '{"version":"0.2.3"}');
    await writeFile(join(tmp, 'LightMao/LightMao.exe'), 'fixture-exe');
  };
  const launcher = portableUpdates(dir, '0.2.1', unzip, publicKey);
  await writeFile(file, 'corrupt');
  await assert.rejects(launcher.stage(file), /校验失败/);
  await writeFile(file, 'archive');
  assert.equal(await launcher.stage(file), true);
  return { launcher, next: portableUpdates(dir, '0.2.3', unzip, publicKey) };
}
test('Windows stages separately, checks executable and keeps confirmed version', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-portable-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { launcher, next } = await fixture(dir);
  const exe = await launcher.boot('original.exe');
  assert.ok(exe.endsWith('LightMao.exe'));
  assert.equal(await next.boot(exe), undefined);
  await next.confirm();
  assert.equal(await launcher.boot('original.exe'), exe);
  await next.confirm();
  await writeFile(exe, 'modified');
  await assert.rejects(launcher.boot('original.exe'), /不匹配/);
});
test('Windows rolls back if the new application never acknowledged startup', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-portable-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { launcher } = await fixture(dir);
  assert.ok(await launcher.boot('original.exe'));
  assert.equal(await launcher.boot('original.exe'), undefined);
  assert.equal(await launcher.stage(join(dir, 'download.zip')), false);
});
