import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPageGuidance } from '../apps/agent/read-coverage.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';

test('page advice locates missed characters without treating changed or cross-run reads as repeats', () => {
  const hint = createPageGuidance();
  const page = (offset: number, end: number, version = 'a') => ({
    path: './style.css',
    fileSha256: version.repeat(64),
    totalChars: 10,
    offset,
    end,
  });
  assert.equal(hint(page(6, 10)), undefined);
  assert.equal(hint(page(6, 10))?.nextUnreadOffset, 0);
  assert.equal(hint(page(0, 3)), undefined);
  assert.equal(hint(page(1, 4))?.nextUnreadOffset, 4);
  assert.equal(hint(page(3, 7))?.newChars, 2);
  assert.equal(hint(page(0, 10))?.nextUnreadOffset, null);
  assert.equal(hint(page(0, 10, 'b')), undefined);
  assert.equal(createPageGuidance()(page(0, 10)), undefined);
});

test('repeated file reads remain exact and missing paths fail with bounded recovery instead of a host path', async () => {
  let calls = 0;
  const executor = {
    async file() {
      if (++calls === 1)
        throw Object.assign(Error('lstat /private/root/game.js'), { code: 'ENOENT' });
      return {
        path: 'game.js',
        offset: 0,
        totalChars: 3,
        sha256: 'a'.repeat(64),
        text: 'abc',
        nextOffset: null,
      };
    },
  } as unknown as IsolatedExecutor;
  const read = createProjectTools('/private/root', ['read_file'], executor)[0];
  const run = () => read.execute('call-' + calls, { path: 'game.js' });
  const missing = await run();
  assert.equal((missing.details as { failed: boolean }).failed, true);
  assert.match(JSON.stringify(missing), /ENOENT.*list_files/);
  assert.doesNotMatch(JSON.stringify(missing), /private/);
  const first = await run();
  const again = await run();
  assert.equal(calls, 3);
  assert.deepEqual(first.details, again.details);
  assert.doesNotMatch(JSON.stringify(first), /readProgress/);
  const source = (again.content[0] as { text: string }).text;
  assert.equal(JSON.parse(source.split('\n')[0]).readProgress.newChars, 0);
  assert.ok(source.endsWith('\nabc\n</file_contents>'));
});
