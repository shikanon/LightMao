import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const { createMonitor, readRelease, fetchManifest } = createRequire(import.meta.url)(
  '../apps/desktop/site-updater.cjs',
);
const { installTransport } = createRequire(import.meta.url)('../apps/desktop/transport.cjs');
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const runtime = 'a'.repeat(64);
const native = Buffer.from('fake installer, never run');
function fixture(version: string, compat = runtime) {
  const encoded = (s: string) => Buffer.from(s).toString('base64');
  const web = gzipSync(
    JSON.stringify({
      'index.html': encoded('renderer ' + version),
      'runtime.json': encoded(JSON.stringify({ version, runtime: compat })),
      'assets/view.js': encoded('example'),
    }),
  );
  const file = (suffix: string, data = native) => ({
    name: 'LightMao-' + version + '-' + suffix,
    size: data.length,
    sha256: createHash('sha256').update(data).digest('hex'),
  });
  const payload = JSON.stringify({
    schema: 1,
    version,
    files: {
      'win32-x64': file('win32-x64.zip'),
      'darwin-arm64': file('macos-arm64.dmg'),
      web: { ...file('web.json.gz', web), runtime: compat },
    },
  });
  return {
    envelope: {
      payload,
      signature: sign(null, Buffer.from(payload), privateKey).toString('base64'),
    },
    web,
  };
}
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'lm-monitor-'));
  let now = 1_800_000_000_000;
  const events: string[] = [];
  const urls: string[] = [];
  const server = { ...fixture('0.2.2'), fail: false };
  const settings = {
    dir,
    downloads: join(dir, 'downloads'),
    installed: '0.2.1',
    target: 'win32-x64',
    runtime,
    publicKey,
    now: () => now,
    refresh: () => events.push('reload'),
    progress: (event: { phase: string }) => events.push(event.phase),
    request: async (url: string) => {
      urls.push(url);
      if (url.endsWith('/updates/stable.json')) return Response.json(server.envelope);
      if (server.fail) return new Response(new Uint8Array(native));
      return new Response(new Uint8Array(url.endsWith('.gz') ? server.web : native));
    },
  };
  return {
    dir,
    events,
    urls,
    server,
    settings,
    nextDay: () => (now += 86400000),
    close: () => rm(dir, { recursive: true, force: true }),
  };
}

test('manual check verifies the current manifest without downloading or changing the daily timer', async (t) => {
  const a = await setup();
  t.after(a.close);
  Object.assign(a.server, fixture('0.2.1'));
  const monitor = createMonitor(a.settings);
  await monitor.init();
  await monitor.check();
  Object.assign(a.server, fixture('0.2.2'));
  const result = await fetchManifest(a.settings.request, publicKey);
  assert.equal(result.release.version, '0.2.2');
  assert.equal(monitor.due(), false);
  assert.equal(monitor.pending(), false);
  assert.deepEqual(a.urls, Array(2).fill('https://lightmao.tensorbytes.com/updates/stable.json'));
  a.server.envelope.signature = '';
  await assert.rejects(fetchManifest(a.settings.request, publicKey), /签名/);
  await assert.rejects(fetchManifest(async () => new Response(null, { status: 502 })), /官网/);
});

test('a local build newer than the website skips the download and checks again tomorrow', async (t) => {
  const a = await setup();
  t.after(a.close);
  Object.assign(a.server, fixture('0.2.0'));
  const m = createMonitor(a.settings);
  await m.init();
  await m.check();
  assert.equal(m.due(), false);
  assert.equal(a.urls.length, 1);
  assert.deepEqual(a.events, []);
  a.nextDay();
  assert.equal(m.due(), true);
});

test('signed UI downloads once per day, swaps the live renderer and survives restart', async (t) => {
  const a = await setup();
  t.after(a.close);
  const m = createMonitor(a.settings);
  await m.init();
  await m.check();
  assert.equal(m.pending(), true);
  assert.equal(m.version(), '0.2.1');
  assert.ok(a.urls[1].endsWith('/downloads/v0.2.2/LightMao-0.2.2-web.json.gz'));
  assert.deepEqual(a.events, ['download', 'verify', 'hot']);
  await m.apply();
  assert.equal(a.events.at(-1), 'reload');
  let handle!: (r: Request) => Promise<Response>;
  installTransport({
    session: {
      protocol: {
        handle: (_: string, fn: typeof handle) => {
          handle = fn;
        },
      },
    },
    webRoot: a.dir,
    rendererFiles: m.files,
  });
  const origin = 'https://desktop.lightmao.invalid';
  assert.equal(await (await handle(new Request(origin + '/'))).text(), 'renderer 0.2.2');
  assert.equal((await handle(new Request(origin + '/absent.js'))).status, 404);
  assert.equal((await handle(new Request('https://example.com/'))).status, 403);
  await m.ready('0.2.2');
  const restart = createMonitor(a.settings);
  await restart.init();
  assert.equal(restart.version(), '0.2.2');
  await restart.check();
  assert.equal(a.urls.length, 2);
  a.nextDay();
  await restart.check();
  assert.equal(a.urls.length, 3);
  Object.assign(a.server, fixture('0.2.1'));
  a.nextDay();
  await assert.rejects(restart.check(), /降级/);
});

test('interrupted hot update restores bundled UI and retries as a full download', async (t) => {
  const a = await setup();
  t.after(a.close);
  const m = createMonitor(a.settings);
  await m.init();
  await m.check();
  const restart = createMonitor(a.settings);
  await restart.init();
  assert.equal(restart.version(), '0.2.2');
  await restart.rollback();
  assert.equal(restart.version(), '0.2.1');
  assert.equal(restart.files(), undefined);
  assert.deepEqual(await readFile(await restart.check()), native);
  const second = createMonitor(a.settings);
  assert.ok((await second.init()).endsWith('win32-x64.zip'));
  await second.check();
  assert.equal(a.urls.length, 4);
});

test('refuses bad signatures, corrupt updates and incompatible runtime; Mac gets DMG', async (t) => {
  const a = await setup();
  t.after(a.close);
  const m = createMonitor(a.settings);
  await m.init();
  assert.throws(() => readRelease(a.server.envelope), /签名/);
  a.server.envelope.payload += ' ';
  await assert.rejects(m.check(), /签名/);
  Object.assign(a.server, fixture('0.2.2'), { fail: true });
  await assert.rejects(m.check(true), /校验/);
  assert.equal(m.pending(), false);
  Object.assign(a.server, fixture('0.2.3', 'b'.repeat(64)), { fail: false });
  const mac = createMonitor({ ...a.settings, target: 'darwin-arm64' });
  await mac.init();
  const path = await mac.check(true);
  assert.ok(path.endsWith('macos-arm64.dmg'));
  await writeFile(path, 'broken');
  const restarted = createMonitor({ ...a.settings, target: 'darwin-arm64' });
  assert.equal(await restarted.init(), undefined);
  assert.deepEqual(await readFile(await restarted.check()), native);
});
