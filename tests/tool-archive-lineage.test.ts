import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { SubagentProgressTracker } from '../apps/agent/collaboration-policy.ts';

test('a misplaced page receipt can continue the original result without crossing run scope', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-archive-continuation-'));
  const store = new Store(join(dir, 'db'));
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'followup' };
  const prior = { ...scope, runId: 'observation' };
  const at = new Date().toISOString();
  try {
    const archive = new ToolContextArchive(store);
    const remaining = '原始录屏分析尾段：结算未出现在采样帧中。'.padEnd(2005, '后');
    const source = archive.save(
      prior,
      { id: 'result', name: 'get_perception_result', arguments: {} },
      { content: [{ type: 'text', text: '前'.repeat(4000) + remaining }], details: {} },
      false,
      at,
    );
    const reader = archive.reader(scope, new Set([prior.runId, scope.runId]));
    const firstArgs = { ref: source.id, limit: 4000 };
    const first = await reader.execute('page-1', firstArgs);
    const receipt = archive.save(
      scope,
      { id: 'page-1', name: 'read_tool_result', arguments: firstArgs },
      first,
      false,
      at,
    );
    const modelText = archive.modelText(receipt);
    const nextArgs = { ref: source.id, view: 'result', offset: 4000, limit: 4000 };
    assert(modelText.includes(`read_tool_result(${JSON.stringify(nextArgs)})`));
    assert(!modelText.includes(receipt.id));
    const next = await reader.execute('page-2', { ref: receipt.id, offset: 4000 });
    assert.deepEqual(next, await reader.execute('canonical', nextArgs));
    assert(next.content.some((part) => part.type === 'text' && part.text.endsWith(remaining)));
    assert.equal(
      (next.details as { inspection: { archiveRef: string } }).inspection.archiveRef,
      source.id,
    );
    const explicitAudit = await reader.execute('audit', { ref: receipt.id, view: 'archive' });
    assert(
      explicitAudit.content.some((part) => part.type === 'text' && part.text.includes('"arguments"')),
    );
    assert.equal((explicitAudit.details as { inspection?: unknown }).inspection, undefined);
    await assert.rejects(
      archive
        .reader(scope, new Set([scope.runId]))
        .execute('restricted', { ref: receipt.id, offset: 4000 }),
      { statusCode: 404 },
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('archive search finds original full-text evidence without recursively rediscovering its own read pages as new investigation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-archive-lineage-'));
  const store = new Store(join(dir, 'db'));
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
  try {
    const archive = new ToolContextArchive(store);
    const needle = '原始画面里的金色龙环';
    const original = archive.save(
      scope,
      { id: 'observation', name: 'inspect_project', arguments: {} },
      {
        content: [{ type: 'text', text: 'x'.repeat(12000) + needle + 'y'.repeat(12000) }],
        details: {},
      },
      false,
      new Date().toISOString(),
    );
    assert(!original.summary.includes(needle), 'the observed fact is outside the bounded summary');
    archive.save(
      { ...scope, runId: 'different-chat-run' },
      { id: 'private-observation', name: 'inspect_project', arguments: {} },
      { content: [{ type: 'text', text: needle }], details: {} },
      false,
      new Date().toISOString(),
    );
    const reader = archive.reader(scope, new Set([scope.runId]));
    const page = await reader.execute('page', { ref: original.id, query: needle, limit: 512 });
    assert(page.content.some((part) => part.type === 'text' && part.text.includes(needle)));
    assert((page.details as { inspection?: unknown }).inspection);
    const snapshot = {
      files: [],
      totalBytes: 0,
      sha256: 'a'.repeat(64),
      excluded: [],
      excludedCount: 0,
    };
    const progress = new SubagentProgressTracker(
      { maxTurns: 4, checkpointEveryTurns: 4, stopConditions: { maxNoProgressCheckpoints: 3 } },
      snapshot,
    );
    progress.recordToolResult('read_tool_result', { ref: original.id }, page);
    assert.equal(progress.checkpoint(4, snapshot).shouldStop, false);

    let last = archive.save(
      scope,
      {
        id: 'reader-page',
        name: 'read_tool_result',
        arguments: { ref: original.id, query: needle },
      },
      page,
      false,
      new Date().toISOString(),
    );
    for (let index = 1; index <= 12; index++) {
      const nested = await reader.execute('nested-' + index, { ref: last.id, limit: 512 });
      assert(nested.content.length, 'the original audit trail remains readable');
      assert.equal((nested.details as { inspection?: unknown }).inspection, undefined);
      progress.recordToolResult('read_tool_result', { ref: last.id }, nested);
      last = archive.save(
        scope,
        {
          id: 'recursive-page-' + index,
          name: 'read_tool_result',
          arguments: { ref: last.id, query: needle },
        },
        nested,
        false,
        new Date().toISOString(),
      );
      if (index % 4 === 0)
        assert.equal(progress.checkpoint(index + 4, snapshot).shouldStop, index === 12);
    }
    const search = await reader.execute('search', { query: needle });
    const found = JSON.parse(search.content.find((part) => part.type === 'text')!.text);
    assert.deepEqual(
      found.map((item: { ref: string }) => item.ref),
      [original.id],
    );
    const recent = await reader.execute('recent', {});
    assert.deepEqual(
      JSON.parse(recent.content.find((part) => part.type === 'text')!.text).map(
        (item: { ref: string }) => item.ref,
      ),
      [original.id],
    );
    assert(
      archive.list(scope.ownerId, scope.projectId).length > 12,
      'complete raw history is retained',
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
