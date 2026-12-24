import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { copyResults, ResultProse } from '../apps/web/src/features/RunResults.tsx';
import { FileChangeJournal } from '../apps/agent/file-change-journal.ts';
import { patchOutputs, runResultReader } from '../apps/agent/run-results.ts';
import { liveRunResults, missingReview, summarizeResults } from '../packages/shared/run-results.ts';
import { Store } from '../packages/shared/store.ts';
import type { ToolDetail } from '../packages/shared/types.ts';
import {
  emptyArtifactTabs,
  openArtifact,
  readArtifactTabs,
} from '../apps/web/src/features/workspace-tabs.ts';

const owner = 'user';
const scope = { id: 'run', sessionId: 'session', projectId: 'project' };

test('saved results and incomplete review read as prose with inline navigation only', () => {
  const results = summarizeResults([
    receipt('write_file', 'index.html'),
    receipt('write_file', 'qingmei.html'),
    receipt('capture_visual_output', 'qingmei.html'),
  ])!;
  const html = renderToStaticMarkup(
    createElement(ResultProse, {
      results,
      onOpen: () => {},
      onTrace: () => {},
      activity: {
        ...scope,
        status: 'failed',
        error: missingReview,
        mode: 'ark',
        startedAt: '',
        results,
      },
    }),
  );
  assert.match(
    html,
    /^<p>.*>qingmei\.html<\/button>.*>index\.html<\/button>.*<\/p><p>.*没能完成画面检查.*查看执行记录.*<\/p>$/,
  );
  assert.doesNotMatch(html, /<section|<details|<svg|<div|最近一次评审/);
  assert.match(
    copyResults(results, true, true),
    /qingmei\.html.*index\.html[\s\S]*没能完成画面检查/,
  );
  const unavailable = renderToStaticMarkup(createElement(ResultProse, { results }));
  assert.doesNotMatch(unavailable, /<button|直接预览/);
});

test('result links use the actual file name and retain the full subdirectory for navigation and copying', () => {
  const results = summarizeResults([receipt('write_file', '作品/预览 文件/breakout.html')])!;
  const html = renderToStaticMarkup(createElement(ResultProse, { results, onOpen: () => {} }));
  assert.match(html, /class="project-file-link"[^>]*作品\/预览 文件\/breakout\.html[^>]*>breakout\.html<\/button>/);
  assert.match(copyResults(results, false, true), /作品\/预览 文件\/breakout\.html/);
});

function receipt(name: string, path: string, error = ''): ToolDetail {
  return {
    ...scope,
    id: name + path,
    runId: scope.id,
    ownerId: owner,
    name,
    toolCallId: name + path,
    argsSummary: JSON.stringify({ path }),
    summary: error,
    isError: !!error,
    state: error ? 'failed' : 'completed',
    sha256: 'hash',
    version: 1,
    at: '2026-12-22',
    originalChars: 1,
    retainedChars: 1,
    payloadChars: 1,
  };
}

test('show the latest saved page ahead of notes and separate repeated errors from outputs', () => {
  const failure = receipt('inspect_visual_frame', 'old.html', '截图理解需要本机FFmpeg。PRIVATE');
  const result = summarizeResults([
    receipt('write_file', 'index.html'),
    receipt('write_file', 'qingmei.html'),
    receipt('capture_visual_output', 'qingmei.html'),
    receipt('edit_file', 'qingmei.html'),
    receipt('write_file', 'qingmei.html', '文件已存在，未覆盖。PRIVATE'),
    receipt('write_file', 'readme.md'),
    failure,
    failure,
    receipt('review_visual_output', '', 'PRIVATE'),
  ]);
  assert.deepEqual(result?.files, [
    { path: 'qingmei.html', captured: false },
    { path: 'index.html', captured: false },
    { path: 'readme.md', captured: false },
  ]);
  assert.deepEqual(
    result.issues.map((issue) => issue.count),
    [1, 2, 1],
  );
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('no preview from plans, reads, failed or unknown writes, deletions or unsafe paths', () => {
  assert.equal(
    summarizeResults([
      receipt('capture_visual_output', 'old.html'),
      receipt('read_file', 'old.html'),
      receipt('write_file', 'page.html', 'blocked'),
      receipt('write_file', '../escape.html'),
      receipt('write_file', 'https://example.org/secret.html'),
      receipt('write_file', 'C:/secret.html'),
      receipt('write_file', 'temp.html'),
      receipt('delete_file', 'temp.html'),
      { ...receipt('write_file', 'maybe.html'), state: 'unknown' },
      { ...receipt('write_file', 'truncated.html'), argsSummary: '{"path":"secret.html"' },
    ]),
    undefined,
  );
});

test('scoped history respects actual mutations, journal patch deletions and undo', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lightmao-results-'));
  const store = new Store(join(root, 'local.sqlite'));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const journal = new FileChangeJournal(store);
  const read = runResultReader(store, journal);
  const write = receipt('write_file', 'wrong.html');
  write.sourceMutation = {
    ...scope,
    runId: scope.id,
    ownerId: owner,
    protocol: 'project-source-mutation-v1',
    toolCallId: write.toolCallId,
    toolName: write.name,
    toolArgumentsSha256: 'test',
    effects: [
      {
        protocol: 'project-file-effects-v1',
        operation: write.name,
        outcome: 'completed',
        paths: ['actual.html'],
        argumentsSha256: 'test',
        resultSha256: 'test',
      },
    ],
  };
  store.put('tool-detail', owner, write);
  store.put('tool-detail', owner, receipt('capture_visual_output', 'actual.html'));
  for (const key of ['projectId', 'sessionId', 'runId'])
    store.put('tool-detail', owner, { ...receipt('write_file', key + '.html'), [key]: 'other' });
  assert.equal(read('other', scope), undefined);
  assert.deepEqual(read(owner, scope)?.files, [{ path: 'actual.html', captured: true }]);
  const patch = receipt('apply_patch', '');
  store.put('tool-detail', owner, patch);
  journal.save(patch, 'test', 0, {
    status: 'applied',
    files: [
      { path: 'actual.html', before: 'old', after: null },
      { path: 'new.html', before: null, after: 'new' },
    ],
  });
  assert.deepEqual(read(owner, scope)?.files, [{ path: 'new.html', captured: false }]);
  const data = {
    toolCallId: patch.toolCallId,
    name: patch.name,
    detail: patch,
    changes: patchOutputs(journal, patch),
  };
  const event = { id: 'e', runId: scope.id, at: patch.at, type: 'tool.finished', seq: 1, data };
  assert.deepEqual(liveRunResults([event], scope.id), read(owner, scope));
  assert.equal(liveRunResults([event], 'other'), undefined);
  assert.equal(
    liveRunResults([{ ...event, data: { ...data, isError: true } }], scope.id),
    undefined,
  );
  store.db
    .prepare(
      "UPDATE records SET data=json_set(data,'$.status','undone') WHERE kind='text-change-journal'",
    )
    .run();
  assert.deepEqual(read(owner, scope)?.files, [{ path: 'actual.html', captured: true }]);
});

test('previewing the current result refreshes an existing tab without duplicating it', () => {
  const state = openArtifact(emptyArtifactTabs(), 'page.html');
  const next = openArtifact(state, 'page.html', true);
  assert.equal(next.tabs.length, 1);
  assert.equal(next.tabs[0].revision, 1);
  assert.equal(state.tabs[0].revision, 0);
});

test('same path across chats resolves the last applied page for each reply and legacy tab', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lightmao-session-page-'));
  const store = new Store(join(root, 'local.sqlite'));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const journal = new FileChangeJournal(store);
  const project = { id: scope.projectId, revision: 1, root };
  const path = 'index.html';
  const save = (sessionId: string, runId: string, after: string) => {
    const detail = { ...receipt('write_file', path), id: after, sessionId, runId };
    store.put('tool-detail', owner, detail);
    journal.save(detail, root, 1, { status: 'applied', files: [{ path, before: null, after }] });
  };
  save('game', 'first', 'draft');
  save('game', 'last', 'game v1');
  save('game', 'last', 'game v2');
  assert.equal(journal.previewEntry(owner, project, path, 'game'), undefined);
  save('story', 'other', 'phone');
  assert.equal(journal.previewEntry(owner, project, path, 'game'), 'game v2');
  assert.equal(journal.previewEntry(owner, project, path, 'game', 'last'), 'game v2');
  assert.equal(journal.previewEntry(owner, project, path, 'game', 'first'), 'draft');
  assert.equal(journal.previewEntry(owner, project, path, 'story'), undefined);
  assert.equal(journal.previewEntry(owner, project, path, 'story', 'first'), undefined);
  assert.equal(journal.previewEntry('other', project, path, 'game'), undefined);
  assert.equal(journal.previewEntry(owner, { ...project, revision: 2 }, path, 'game'), undefined);
  store.db
    .prepare(
      "UPDATE records SET data=json_set(data,'$.status','undone') WHERE kind='text-change-journal' AND id='game v2'",
    )
    .run();
  assert.equal(journal.previewEntry(owner, project, path, 'game'), 'game v1');
});

test('restoring a result preserves its run and explicitly opening the project file clears that selection', () => {
  const runId = '04eb9263-1008-4d7a-b7c0-dca8bc417f8c';
  const saved = openArtifact(emptyArtifactTabs(), 'index.html', true, runId);
  const restored = readArtifactTabs(JSON.stringify(saved));
  assert.equal(restored.tabs[0].resultRunId, runId);
  const current = openArtifact(restored, 'index.html', false, null);
  assert.equal(current.tabs.length, 1);
  assert.equal(current.tabs[0].revision, 1);
  assert.equal(readArtifactTabs(JSON.stringify(current)).tabs[0].resultRunId, null);
});
