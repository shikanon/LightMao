import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';

const require = createRequire(import.meta.url);
const { relay } = require('../deploy/phone-relay/server.cjs');
const { internetPhone } = require('../apps/desktop/phone-internet.cjs');

test('public relay only carries opaque messages, rejects tampering and never replays a command', async (t) => {
  const server: Server = relay(randomBytes(32));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const { ticket } = await (await fetch(base + '/api/phone/v2/open', { method: 'POST' })).json();
  const calls: string[] = [];
  const desktop = await internetPhone(
    ticket,
    async (message: { action: string }) => {
      calls.push(message.action);
      return { ok: true, answer: 'private result' };
    },
    (url: string, options: RequestInit) => fetch(base + new URL(url).pathname, options),
  );
  t.after(() => desktop.close());
  const [version, peer, invite] = desktop.status().code.split('|');
  assert.equal(version, 'LM2');
  const post = (action: string, token: string, body?: Buffer) =>
    fetch(base + '/phone/v2/' + action, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: body && new Uint8Array(body),
    });
  assert.equal((await post('next', peer)).status, 401);
  assert.equal((await post('call', randomBytes(32).toString('hex'), randomBytes(40))).status, 410);
  function seal(key: string, action: string, time = Date.now()) {
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), nonce);
    c.setAAD(Buffer.from('LM2/request'));
    return Buffer.concat([
      nonce,
      c.update(JSON.stringify({ time, action, prompt: 'private request' })),
      c.final(),
      c.getAuthTag(),
    ]);
  }
  async function send(key: string, bytes: Buffer) {
    assert.ok(!bytes.includes('private request'));
    const response = await post('call', peer, bytes);
    assert.equal(response.status, 200);
    const data = Buffer.from(await response.arrayBuffer());
    assert.ok(!data.includes('private result'));
    const c = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), data.subarray(0, 12));
    c.setAAD(Buffer.concat([Buffer.from('LM2/response'), bytes.subarray(0, 12)]));
    c.setAuthTag(data.subarray(-16));
    return JSON.parse(Buffer.concat([c.update(data.subarray(12, -16)), c.final()]).toString());
  }
  const { key } = await send(invite, seal(invite, 'pair'));
  assert.equal(desktop.status().code, undefined);
  await assert.rejects(send(invite, seal(invite, 'pair')), /authenticate/);
  const command = seal(key, 'send');
  const tampered = Buffer.from(command);
  tampered[14] ^= 1;
  await assert.rejects(send(key, tampered), /authenticate/);
  assert.ok((await send(key, seal(key, 'send', Date.now() - 100000))).error);
  assert.ok((await send(key, command)).ok);
  assert.ok((await send(key, command)).error);
  assert.ok((await send(key, seal(key, 'decision'))).ok);
  assert.ok((await send(key, seal(key, 'approve'))).error);
  assert.ok((await send(key, seal(key, 'preview'))).ok);
  assert.ok((await send(key, seal(key, 'voiceTicket'))).error);
  assert.ok((await send(key, seal(key, 'voice'))).ok);
  assert.ok((await send(key, seal(key, 'upload'))).ok);
  assert.deepEqual(calls, ['send', 'decision', 'preview', 'voice', 'upload']);
  const cardActions = ['cardAttach', 'cardCommand', 'cardQuery', 'cardDetach', 'cardAssistant', 'cardAssistantQuery', 'cardAssistantCancel'];
  for (const action of cardActions) assert.ok((await send(key, seal(key, action))).ok);
  assert.deepEqual(calls.slice(-cardActions.length), cardActions);
  assert.ok((await send(key, seal(key, 'disconnect'))).ok);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(desktop.status(), {});
  assert.equal((await post('call', peer, command)).status, 410);
});
