import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';

test('the model reads actual result text before large arguments; result and original archive have independent exact cursors, hashes and access checks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-result-body-')),
    store = new Store(join(root, 'db'));
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  try {
    const archive = new ToolContextArchive(store),
      body = Array.from({ length: 400 }, (_, i) => `观察 ${i}: "真龙领域" 从画面上方进入\n`).join(
        '',
      );
    const detail = archive.save(
      scope,
      {
        id: 'call',
        name: 'get_perception_result',
        arguments: { jobId: 'job', verboseInput: 'large arguments '.repeat(9000) },
      },
      { content: [{ type: 'text', text: body }], details: {} },
      false,
      new Date().toISOString(),
    );
    const original = store.get<{ text: string }>('tool-payload', detail.id, scope.ownerId)!.text;
    const reader = archive.reader(scope, new Set(['run']));
    const first = await reader.execute('read', { ref: detail.id, limit: 4000 });
    assert(first.content[0].type === 'text');
    assert(first.content[0].text.includes('观察 0: "真龙领域"'));
    assert(!first.content[0].text.includes('verboseInput'));
    assert.match(first.content[0].text, /"view": "result"/);
    const inspection = (first.details as any).inspection;
    assert.equal(inspection.path, 'archive/' + detail.id + '/result');
    assert.equal(inspection.fileSha256, hash(body));
    let text = '',
      offset: number | null = 0;
    while (offset !== null) {
      const page = archive.read(scope.ownerId, scope.projectId, detail.id, {
        view: 'result',
        offset,
        limit: 1000,
      });
      assert.equal(page.textSha256, hash(body));
      text += page.text;
      offset = page.nextOffset;
    }
    assert.equal(text, body);
    const raw = archive.read(scope.ownerId, scope.projectId, detail.id, { limit: 4000 });
    assert.equal(
      raw.text,
      original.slice(0, 4000),
      'Existing raw read API retains its exact archive default',
    );
    assert.equal(raw.textSha256, detail.sha256);
    assert.equal(
      store.get<{ text: string }>('tool-payload', detail.id, scope.ownerId)!.text,
      original,
    );
    assert.throws(() => archive.read('other', scope.projectId, detail.id, { view: 'result' }));
    assert.throws(() => archive.read(scope.ownerId, 'other', detail.id, { view: 'result' }));
    await assert.rejects(
      archive.reader(scope, new Set(['other-run'])).execute('foreign', { ref: detail.id }),
    );
    store.put('tool-payload', scope.ownerId, { id: detail.id, text: original + ' ' });
    assert.throws(() =>
      archive.read(scope.ownerId, scope.projectId, detail.id, { view: 'result' }),
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
