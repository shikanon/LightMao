import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { withStableFunctionalSliceSource } from '../apps/agent/game-functional-slice-source.ts';

for (const scenario of ['unchanged', 'native-gdignore', 'non-runtime-change', 'restored-write', 'foreign-source', 'excluded', 'host-record-change']) {
  test('actual native complete slice source boundary: ' + scenario,
    { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
      const directory = await mkdtemp('/tmp/lm-slice-source-'), root = join(directory, 'project');
      await mkdir(root);
      await writeFile(join(root, 'index.html'), '<!doctype html><title>Free source boundary</title>');
      await writeFile(join(root, 'analysis.md'), 'original full non-runtime document\n');
      if (scenario === 'native-gdignore') await writeFile(join(root, '.gdignore'), 'Native allowed special file\n');
      if (scenario === 'excluded') await writeFile(join(root, '.ignored-metadata'), 'excluded file\n');
      const executor = new IsolatedExecutor(directory);
      let recordRevision = 1, reads = 0, fences = 0;
      try {
        assert((await executor.ready()).available);
        const original = await executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {});
        const originalBytes = JSON.stringify(original);
        const readerValue = { observed: 'unaccepted original evidence', sourceVersion: original.sha256 };
        const work = () => withStableFunctionalSliceSource({
          executor, root,
          expectedSourceSha256: scenario === 'foreign-source' ? 'f'.repeat(64) : original.sha256,
          assertRecordsCurrent: () => {
            fences++;
            assert.equal(recordRevision, 1, 'Pinned host record changed');
          },
          read: async source => {
            reads++;
            assert.equal(JSON.stringify(source), originalBytes);
            if (['non-runtime-change', 'restored-write'].includes(scenario)) {
              await executor.file(root, true, 'write_file', { path: 'analysis.md', content: 'changed document\n' });
              if (scenario === 'restored-write') await executor.file(root, true, 'write_file', {
                path: 'analysis.md', content: 'original full non-runtime document\n',
              });
            }
            if (scenario === 'host-record-change') recordRevision++;
            return readerValue;
          },
        });
        if (['unchanged', 'native-gdignore'].includes(scenario)) {
          const result = await work();
          assert.equal(result.value, readerValue);
          assert.equal(JSON.stringify(result.source.before), originalBytes);
          assert.equal(JSON.stringify(result.source.after), originalBytes);
          assert.equal(result.grantsAcceptance, false);
          assert.equal(result.grantsPermissions, false);
          assert.equal(reads, 1); assert.equal(fences, 3);
        } else {
          await assert.rejects(work, scenario === 'host-record-change' ? /Pinned host record changed/u :
            (error: any) => error.code === 'GAME_FUNCTIONAL_SLICE_SOURCE_CHANGED' && error.grantsAcceptance === false);
          assert.equal(reads, ['foreign-source', 'excluded'].includes(scenario) ? 0 : 1);
          if (scenario === 'restored-write') {
            const restored = await executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {});
            assert.equal(restored.sha256, original.sha256, 'Actual bytes restored; native activity must still reject');
          }
        }
        assert.equal(JSON.stringify(original), originalBytes);
      } finally { await executor.close(); await rm(directory, { recursive: true, force: true }); }
    });
}
