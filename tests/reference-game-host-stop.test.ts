import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { stopReferenceGameHost } from '../scripts/reference-game-host-stop.ts';

test('a missing local shutdown key cannot fall back to a user stop', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-cutoff-key-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  await assert.rejects(stopReferenceGameHost({
    inject: async () => { calls++; return { statusCode: 200 }; },
  }, dir), { code: 'ENOENT' });
  assert.equal(calls, 0);
});

test('a rejected native shutdown cannot fall back to pause, retry or expose the control key', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-cutoff-denied-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = Buffer.alloc(32, 0x37);
  await writeFile(join(dir, 'desktop-control.key'), key, { mode: 0o600 });
  let calls = 0;
  const error = await stopReferenceGameHost({
    inject: async (request) => {
      calls++;
      assert.equal(request.url, '/local/native/prepare-shutdown');
      assert.equal(request.headers['x-lightmao-desktop-key'], key.toString('hex'));
      return { statusCode: 403 };
    },
  }, dir).then(() => undefined, (e: Error) => e);
  assert.equal(calls, 1);
  assert.match(error?.message || '', /HTTP 403/u);
  assert(!error?.message.includes(key.toString('hex')));
});
