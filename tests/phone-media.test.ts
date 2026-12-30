import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import type { SessionView } from '../packages/shared/types.ts';

const { phoneVoice } = createRequire(import.meta.url)('../apps/desktop/phone-voice.cjs');

test('paired voice keeps credentials on desktop, forwards PCM and ignores stale frames', async (t) => {
  const ticket = 'a'.repeat(43);
  const modes: string[] = [];
  const actions: unknown[] = [];
  let emit!: (event: object) => void;
  const bridge = phoneVoice(
    async (q: { action: string; mode: string }) => {
      assert.equal(q.action, 'voiceTicket');
      modes.push(q.mode);
      return { ticket };
    },
    'https://example.invalid',
    (options: { ticket: string; emit: typeof emit }) => {
      assert.equal(options.ticket, ticket);
      emit = options.emit;
      return {
        ready: Promise.resolve(),
        mute: (value: boolean) => actions.push(value),
        audio: (data: Buffer) => actions.push(data),
        cancel: () => actions.push('cancel'),
        close: () => actions.push('closed'),
      };
    },
  );
  t.after(bridge.close);
  const first = await bridge.handle({ op: 'start', mode: 'chat' });
  assert.deepEqual(Object.keys(first), ['id']);
  const pcm = Buffer.alloc(3200, 3);
  const frame = { op: 'frame', id: first.id, data: pcm.toString('base64') };
  emit({ type: 'audio', audio: pcm });
  const result = await bridge.handle(frame);
  assert.deepEqual(result, { ready: true, events: [{ type: 'audio', data: frame.data }] });
  await bridge.handle({ ...frame, muted: '1', cancel: '1' });
  const stale = emit;
  const second = await bridge.handle({ op: 'start', mode: 'dictate' });
  assert.deepEqual(actions, [false, pcm, true, 'cancel', 'closed']);
  assert.deepEqual(modes, ['chat', 'control']);
  assert.ok((await bridge.handle(frame)).error);
  stale({ type: 'audio', audio: pcm });
  const transcript = { type: 'user', text: '收到', final: true };
  emit({ ...transcript, final: false });
  emit(transcript);
  const next = await bridge.handle({ op: 'frame', id: second.id, data: '' });
  assert.deepEqual(next.events, [transcript]);
  await bridge.handle({ op: 'end', id: second.id });
  assert.equal(actions.at(-1), 'closed');
});

test('phone attachment batches bind to a session, enforce order and stage original bytes once', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true, value: { getItem: (key: string) => key === 'lightmao.user' ? 'owner' : null },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
  const { PhoneUploads } = await import('../apps/web/src/features/phone-uploads.ts');
  const batch = new PhoneUploads();
  t.after(() => batch.clear());
  const session = { id: 's', projectId: 'p' } as SessionView;
  const block = Buffer.alloc(65536, 255);
  const q = { name: '春天.png', mime: 'image/png', data: block.toString('base64url'), index: '0', offset: '0', last: '0' };
  assert.throws(() => batch.append('s', { ...q, name: '../unsafe' }));
  assert.throws(() => batch.append('s', { ...q, index: '8' }));
  const { token, offset } = batch.append('s', q);
  const final = { ...q, token, last: '1', data: 'AA==', offset: String(offset) };
  assert.throws(() => batch.append('other', final));
  assert.throws(() => batch.append('s', { ...final, offset: '4' }));
  await assert.rejects(batch.stage(session, token, 'owner'));
  batch.append('s', final);
  assert.throws(() => batch.append('s', final));
  batch.append('s', { ...final, index: '1', offset: '0', name: '二.png' });
  const received: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/local/projects/p/attachments');
    const file = (init.body as FormData).get('file') as File;
    if (!received.length)
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.concat([block, Buffer.alloc(1)]));
    received.push(file.name);
    return Response.json({ id: new Headers(init.headers).get('x-lightmao-upload-intent'), size: file.size });
  });
  await assert.rejects(batch.stage({ ...session, id: 'other' }, token, 'owner'));
  assert.equal((await batch.stage(session, token, 'owner')).length, 2);
  assert.deepEqual(received, ['春天.png', '二.png']);
  await assert.rejects(batch.stage(session, token, 'owner'));
});
