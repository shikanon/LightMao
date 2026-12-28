import test from 'node:test';
import assert from 'node:assert/strict';
import type { SessionView } from '../packages/shared/types.ts';

test('phone preview only serves the assistant manifest and binds chunks to one session and snapshot', async (t) => {
  const root = 'D:\\轻喵';
  const dir = 'deliverables/voiceover_60s/';
  const session = {
    id: 'chat', projectId: 'workspace', messages: [
      { id: 'u', role: 'user', text: '`private.txt`' },
      { id: 'a', role: 'assistant', runId: 'run', text: [
        '**成品位置**：`D:\\轻喵\\deliverables\\voiceover_60s\\`',
        '- `full.wav`\n- `segments\\01_hook.wav` … `03_outro.wav`',
        '`../outside.md` [remote](https://example.org/file.md)',
        '~~~\n`example.wav`\n~~~',
      ].join('\n\n') },
    ],
  } as SessionView;
  const original = new Map<string, PropertyDescriptor | undefined>();
  function stub(name: string, value: unknown) {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  t.after(() => {
    for (const [name, descriptor] of original)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
  });
  stub('sessionStorage', { getItem: () => null });
  stub('FileReader', class {
    result = '';
    onload!: () => void;
    async readAsDataURL(blob: Blob) {
      this.result = 'data:;base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
      this.onload();
    }
  });
  const data = Buffer.alloc(2_000_000, 91);
  let snapshots = 0;
  stub('fetch', async (url: string, init: RequestInit) => {
    if (url === '/local/bootstrap') return Response.json({ projects: [{ id: 'workspace', root }] });
    if (url === '/local/sessions/chat/activity')
      return Response.json([{ id: 'run', results: { files: [{ path: dir + 'script.md' }] } }]);
    if (url.startsWith('/local/projects/workspace/files?')) {
      assert.equal(new URL(url, 'https://test').searchParams.get('path'), dir + 'segments');
      return Response.json(['01_hook.wav', '02_story.wav', '03_outro.wav', 'notes.txt', '09_tail.wav']
        .map(name => ({ name, type: 'file' })));
    }
    if (url === '/local/projects/workspace/artifacts') {
      snapshots++;
      assert.deepEqual(JSON.parse(String(init.body)), { path: dir + 'full.wav', sessionId: 'chat' });
      return Response.json({ id: 'snapshot', bytes: data.length });
    }
    assert.equal(url, '/local/artifacts/snapshot/content');
    return new Response(data);
  });
  const { PhoneFiles } = await import('../apps/web/src/features/phone-files.ts');
  const files = new PhoneFiles();
  const manifest = await files.list(session);
  assert.deepEqual(manifest.get('a')?.sort(), [
    'full.wav', 'script.md', 'segments/01_hook.wav', 'segments/02_story.wav', 'segments/03_outro.wav',
  ].map(p => dir + p));
  assert.equal(manifest.has('u'), false);
  const query = { path: dir + 'full.wav', message: 'a', offset: '0' };
  for (const path of ['private.txt', '../outside.md', dir + 'segments/09_tail.wav'])
    await assert.rejects(files.preview(session, { ...query, path }), /失效/);
  assert.equal(snapshots, 0);
  const first = await files.preview(session, query);
  const bytes = Buffer.from(first.data, 'base64');
  const more = { ...query, offset: String(bytes.length), token: first.token };
  await assert.rejects(files.preview(session, { ...more, token: 'wrong' }), /过期/);
  await assert.rejects(files.preview({ ...session, id: 'other' }, more), /过期/);
  const last = await files.preview(session, more);
  assert.deepEqual(Buffer.concat([bytes, Buffer.from(last.data, 'base64')]), data);
  assert.equal(snapshots, 1);
  await assert.rejects(files.preview(session, more), /过期/);
});
