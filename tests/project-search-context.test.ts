import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { projectSearchContext } from '../apps/agent/project-search-context.ts';
import { searchProjectContents, type ProjectSearchResult } from '../apps/agent/project-search.ts';
import {
  ToolContextArchive,
  TOOL_CONTEXT_LIMITS,
  summarizeToolOutput,
} from '../apps/agent/tool-context.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const budget = TOOL_CONTEXT_LIMITS.result - 220;

async function fixture(
  fn: (
    root: string,
    policy: {
      path: (path: string) => Promise<string>;
      blocked: (name: string) => boolean;
    },
  ) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-search-context-'));
  try {
    const root = await realpath(dir);
    const source = Array.from(
      { length: 12 },
      (_, i) =>
        `// 美术构图 ${i}\n${'context '.repeat(70)}\nfunction target${i}() { return ${i}; }\n${'context '.repeat(70)}\n`,
    ).join('\n');
    await writeFile(join(root, 'render.js'), source);
    await fn(root, { path: async (path) => resolve(root, path), blocked: () => false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('actual bounded source-search cursor survives model compression and resumes the real worker without repeating a hit', () =>
  fixture(async (root, policy) => {
    const first = await searchProjectContents(
      root,
      { query: 'function target', glob: '*.js' },
      policy,
    );
    assert.equal(first.truncated, true);
    assert(first.next);
    const raw = JSON.stringify(first);
    assert(raw.length > budget, 'Exercise the old clipped-JSON path');
    const summary = summarizeToolOutput('search_project', raw, false);
    const shown = JSON.parse(summary);
    assert(summary.length <= budget);
    assert.deepEqual(shown.next, first.next);
    assert.equal(shown.complete, first.complete);
    assert.equal(shown.truncated, first.truncated);
    assert.equal(shown.sourceMatches, first.matches.length);
    assert.equal(shown.archivedMatches + shown.displayedMatches, first.matches.length);
    assert.match(shown.paginationMeaning, /archivedMatches remain in this result archive/);
    assert(shown.displayedMatches > 0);
    assert.equal(shown.referenceOnly, true);
    assert.equal(shown.offsetEncoding, 'utf16-code-units');
    for (const [index, match] of shown.matches.entries()) {
      for (const key of ['path', 'line', 'charOffset', 'matchLength', 'fileSha256', 'totalChars'])
        assert.equal(
          match[key],
          first.matches[index][key as keyof ProjectSearchResult['matches'][number]],
        );
    }
    const second = await searchProjectContents(
      root,
      { query: 'function target', glob: '*.js', cursor: shown.next },
      policy,
    );
    assert(second.matches.length > 0);
    assert(second.matches[0].charOffset > first.matches.at(-1)!.charOffset);
    assert.equal(second.scope.resumed, true);
    await assert.rejects(
      searchProjectContents(root, { query: 'different', glob: '*.js', cursor: shown.next }, policy),
      { code: 'SEARCH_CURSOR_STALE' },
    );
  }));

test('the actual tool archive exposes valid bounded pagination while preserving every original snippet and its SHA', () =>
  fixture(async (root, policy) => {
    const result = await searchProjectContents(
      root,
      { query: 'function target', glob: '*.js' },
      policy,
    );
    const raw = JSON.stringify(result);
    const store = new Store(join(root, 'archive.sqlite'));
    try {
      const archive = new ToolContextArchive(store);
      const scope = { ownerId: 'alice', projectId: 'game', sessionId: 'session', runId: 'run' };
      const detail = archive.save(
        scope,
        {
          id: 'search',
          name: 'search_project',
          arguments: { query: 'function target', glob: '*.js' },
        },
        { content: [{ type: 'text', text: raw }], details: { projectSearch: true } },
        false,
        new Date().toISOString(),
      );
      const message = archive.result(detail).content[0];
      assert.equal(message.type, 'text');
      assert(message.type === 'text');
      assert(message.text.length <= TOOL_CONTEXT_LIMITS.result);
      const projection = JSON.parse(
        message.text.slice(message.text.indexOf('{'), message.text.lastIndexOf('\n详情引用 ')),
      );
      assert.deepEqual(projection.next, result.next);
      const payload = store.get<{ text: string }>('tool-payload', detail.id, 'alice')!;
      assert.equal(hash(payload.text), detail.sha256);
      assert.equal(JSON.parse(payload.text).result.content[0].text, raw);
      assert.equal(detail.state, 'completed');
      assert.throws(() => archive.read('other', 'game', detail.id), { statusCode: 404 });
    } finally {
      store.close();
    }
  }));

test('zero hits, a completed scan and diagnostic omissions cannot be turned into project verification', () =>
  fixture(async (root, policy) => {
    const result = await searchProjectContents(root, { query: 'absent', glob: '*.js' }, policy);
    const shown = JSON.parse(projectSearchContext(result, budget)!);
    assert.equal(shown.complete, true);
    assert.equal(shown.truncated, false);
    assert.equal(shown.next, null);
    assert.equal(shown.sourceMatches, 0);
    assert.equal(shown.scanDiagnosticsInArchive, true);
    assert.match(shown.coverage, /not whole-file reading or project verification/);
    assert.equal(shown.referenceOnly, true);
  }));

test('unexpected or inconsistent search metadata never enters the typed cursor projection', () =>
  fixture(async (root, policy) => {
    const result = await searchProjectContents(
      root,
      { query: 'function target', glob: '*.js' },
      policy,
    );
    assert(result.next);
    assert.equal(
      projectSearchContext(
        { ...result, next: { ...result.next, querySha256: 'a'.repeat(64) } },
        budget,
      ),
      undefined,
    );
    assert.equal(projectSearchContext({ ...result, complete: 'yes' }, budget), undefined);
    assert.equal(
      projectSearchContext({ ...result, matches: [{ ...result.matches[0], line: 0 }] }, budget),
      undefined,
    );
    assert.equal(projectSearchContext(result, 100), undefined);
    assert.equal(
      summarizeToolOutput('search_project', 'known tool failure', true),
      'known tool failure',
    );
    assert.equal(
      summarizeToolOutput('search_project', JSON.stringify(result), false, 10000),
      JSON.stringify(result),
    );
  }));
