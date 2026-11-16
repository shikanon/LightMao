import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';

test('a verified historical text page survives main-tool compression without its JSON escaping consuming the source budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-historical-page-'));
  const store = new Store(join(dir, 'local.sqlite'));
  try {
    const archive = new ToolContextArchive(store),
      scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
    const text =
      'const old = "quoted";\n'.repeat(180).slice(0, 3900) + '\nEXACT_END_OF_HISTORICAL_PAGE';
    assert(text.length <= 4000);
    const fileSha256 = 'a'.repeat(64),
      sourceSha256 = 'b'.repeat(64),
      ref = 'c'.repeat(64);
    const value = {
      status: 'available',
      mode: 'text',
      verification: 'file-bytes',
      historicalReferenceOnly: true,
      playtestId: 'old-playtest',
      sourceSha256,
      sourceRelation: 'different_source',
      file: { path: 'src/render.js', sha256: fileSha256, bytes: 20000 },
      text,
      offset: 4000,
      totalChars: 20000,
      nextOffset: 4000 + text.length,
      inspection: {
        origin: 'tool-archive',
        path: 'archive/' + ref,
        archiveRef: ref,
        fileSha256,
        offset: 4000,
        end: 4000 + text.length,
        totalChars: 20000,
      },
    };
    const original = JSON.stringify(value);
    const detail = archive.save(
      scope,
      {
        id: 'history-read',
        name: 'read_game_version',
        arguments: { playtestId: 'old-playtest', path: 'src/render.js', offset: 4000, limit: 4000 },
      },
      { content: [{ type: 'text', text: original }], details: value },
      false,
      new Date().toISOString(),
    );
    assert.equal(detail.exactPage, true);
    assert(detail.summary.includes(text));
    assert(detail.summary.includes('EXACT_END_OF_HISTORICAL_PAGE'));
    assert(detail.summary.includes('different_source'));
    assert(detail.summary.includes('不是当前验收'));
    assert(detail.summary.length <= TOOL_CONTEXT_LIMITS.page + 800);
    let archived = '',
      offset: number | null = 0;
    while (offset !== null) {
      const page = archive.read(scope.ownerId, scope.projectId, detail.id, { offset, limit: 4000 });
      archived += page.text;
      offset = page.nextOffset;
    }
    assert.equal(JSON.parse(archived).result.content[0].text, original);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
