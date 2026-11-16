import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrontendEngineTools } from '../apps/agent/frontend-engine-tools.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';

test('a file-only private renderer does not declare a library installer it cannot execute', () => {
  const input = {
    root: '/unused-fixture', allowed: ['prepare_frontend_engine'],
    executor: {} as IsolatedExecutor, beforeCommit: async () => { throw Error('Must not execute'); },
  };
  assert.equal(createFrontendEngineTools(input).length, 1, 'Main retains the actual installer');
  assert.equal(createFrontendEngineTools({ ...input, writePaths: [
    'runtime/renderer.js', 'runtime/assets.js', 'runtime/audio.js',
  ] }).length, 0);
  const assigned = createFrontendEngineTools({ ...input, writePaths: ['runtime/'] });
  assert.equal(assigned.length, 1, 'A legacy directory role retains its scoped installer');
  assert(assigned[0].description.includes('["runtime/"]'));
  assert.equal(createFrontendEngineTools({ ...input, allowed: [], writePaths: ['runtime/'] }).length, 0);
});

test('an installer with a directory grant rejects sibling output before reading or writing bundle bytes', async () => {
  let calls = 0;
  const tool = createFrontendEngineTools({
    root: '/unused-fixture', allowed: ['prepare_frontend_engine'], writePaths: ['runtime/'],
    executor: { file: async () => { calls++; } } as unknown as IsolatedExecutor,
    beforeCommit: async () => { calls++; },
  })[0];
  await assert.rejects(() => tool.execute('scope-fixture',
    { engine: 'threejs', outputDir: 'runtime-sibling/vendor' }, new AbortController().signal),
  /超出当前角色写入范围/);
  assert.equal(calls, 0);
});
