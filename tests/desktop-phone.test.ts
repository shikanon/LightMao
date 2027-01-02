import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { request } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { androidPreviewArgs, androidPreviewForBuild, startPhone } =
  createRequire(import.meta.url)('../apps/desktop/phone.cjs');

test('APK preview requires a valid checkout path or explicit packaging opt-in', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lightmao-apk-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(androidPreviewArgs(false, root), []);
  assert.throws(() => androidPreviewForBuild(root, ['--android-preview']), /android-preview.txt/);
  mkdirSync(join(root, '.lightmao'));
  const file = join(root, '.lightmao', 'android-preview.txt');
  for (const version of ['0.2.1', '0.2.4', '0.1.10']) {
    writeFileSync(file, version + '/' + 'a'.repeat(32));
    assert.deepEqual(androidPreviewArgs(false, root), []);
  }
  const path = '0.2.10/' + 'a'.repeat(32);
  writeFileSync(file, path + '\r\n');
  assert.deepEqual(androidPreviewArgs(false, root), ['--lightmao-android-preview=' + path]);
  assert.deepEqual(androidPreviewArgs(true, root), []);
  assert.equal(androidPreviewForBuild(root, []), undefined);
  const pinned = androidPreviewForBuild(root, ['--android-preview']);
  assert.equal(pinned, path);
  for (const invalid of ['https://example.org/' + path, '../' + path, path + '?x', path.slice(1)]) {
    writeFileSync(file, invalid);
    assert.deepEqual(androidPreviewArgs(false, root), []);
    assert.throws(() => androidPreviewForBuild(root, ['--android-preview']));
    assert.deepEqual(androidPreviewArgs(true, root, invalid), []);
    assert.deepEqual(androidPreviewArgs(true, root, pinned), ['--lightmao-android-preview=' + path]);
  }
});

test('desktop pairing is single-use, scoped and revocable', async (t) => {
  const calls: string[] = [];
  const bridge = await startPhone('127.0.0.1', async (msg: { action: string }) => {
    calls.push(msg.action);
    return { projects: [] };
  });
  t.after(() => bridge.close());
  const [version, address, pin, invite] = bridge.status().code.split('|');
  assert.equal(version, 'LM1');
  function call(action: string, secret: string, origin?: string) {
    return new Promise<{ status: number; token?: string }>((resolve, reject) => {
      const req = request(
        'https://' + address + '/v1',
        {
          method: 'POST',
          agent: false,
          // Isolated loopback fixture. Check the generated pin before sending the request.
          rejectUnauthorized: false,
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + secret,
            ...(origin ? { Origin: origin } : {}),
          },
        },
        async (res) => {
          let body = '';
          for await (const chunk of res) body += chunk;
          resolve({ status: res.statusCode!, ...JSON.parse(body) });
        },
      );
      req.on('error', reject);
      req.on('socket', (socket) =>
        socket.once('secureConnect', () => {
          const peer = (socket as TLSSocket).getPeerCertificate();
          if (peer.fingerprint256.replaceAll(':', '').toLowerCase() !== pin)
            return req.destroy(Error('Wrong certificate'));
          req.end(JSON.stringify({ action }));
        }),
      );
    });
  }

  assert.equal((await call('projects', invite)).status, 401);
  assert.equal((await call('pair', 'wrong')).status, 401);
  const paired = await call('pair', invite);
  assert.equal(paired.status, 200);
  assert.ok(paired.token);
  assert.equal(bridge.status().code, undefined);
  assert.equal((await call('pair', invite)).status, 401);
  assert.equal((await call('projects', paired.token, 'https://example.org')).status, 404);
  assert.equal((await call('/local/bootstrap', paired.token)).status, 400);
  assert.equal((await call('projects', paired.token)).status, 200);
  assert.equal((await call('preview', paired.token)).status, 200);
  assert.equal((await call('voiceTicket', paired.token)).status, 400);
  assert.equal((await call('voice', paired.token)).status, 200);
  assert.equal((await call('upload', paired.token)).status, 200);
  assert.deepEqual(calls, ['projects', 'preview', 'voice', 'upload']);
  const cardActions = ['cardAttach', 'cardCommand', 'cardQuery', 'cardDetach', 'cardAssistant', 'cardAssistantQuery', 'cardAssistantCancel'];
  for (const action of cardActions) assert.equal((await call(action, paired.token)).status, 200);
  assert.deepEqual(calls.slice(-cardActions.length), cardActions);
  assert.equal((await call('disconnect', paired.token)).status, 200);
  assert.deepEqual(bridge.status(), {});
  await assert.rejects(call('projects', paired.token));
});
