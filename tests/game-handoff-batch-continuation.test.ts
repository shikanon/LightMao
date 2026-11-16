import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import {
  claimGameAssetHandoffFocus, gameAssetHandoffFocus, gameAssetHandoffImportArguments,
} from '../apps/agent/game-asset-handoff-focus.ts';
import type { GenerationJob } from '../packages/shared/types.ts';
import type { SubagentSourceDeliveryContext } from '../apps/agent/subagent-source-delivery-context.ts';
import type { gameMediaInventory } from '../apps/agent/game-media-inventory.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');

test('mixed-generation batch continues only after owned imports of unchanged original candidates', async () => {
  const dir = await mkdtemp('/tmp/lm-handoff-batch-boundaries-');
  const store = new Store(join(dir, 'boundary.sqlite')), root = join(dir, 'project');
  await mkdir(root); await mkdir(join(root, 'assets/generated/handoff'), { recursive: true });
  try {
    const reference = { assetId: randomUUID(), sha256: sha('explicit reference fixture'), frameId: 'frame-0',
      referenceId: randomUUID(), seconds: 0, crop: null, frameSize: { width: 32, height: 32 } };
    const values = [0, 1, 2].map(index => {
      const bytes = encodePng({ width: 2, height: 2,
        data: Uint8Array.from({ length: 16 }, (_, i) => i % 4 === 3 ? 255 : 30 + index * 60) });
      const asset = { id: randomUUID(), name: 'authored-' + index + '.png', mime: 'image/png',
        size: bytes.length, sha256: sha(bytes), createdAt: '2026-11-14T00:00:00.000Z' };
      const job: GenerationJob = { id: randomUUID(), kind: 'image', status: 'completed', name: asset.name,
        model: 'explicit-unpaid-fixture', projectId: 'project', sessionId: 'session',
        requestId: randomUUID(), createdAt: asset.createdAt, updatedAt: asset.createdAt,
        asset, sourceReferenceAssetId: reference.assetId, sourceReferenceSha256: reference.sha256 };
      const candidate = { name: asset.name, jobId: job.id, assetId: asset.id, sha256: asset.sha256,
        referenceAssetId: reference.assetId, referenceSha256: reference.sha256,
        frameId: reference.frameId, animation: false };
      return { bytes, asset, job, candidate, path: `assets/generated/handoff/${asset.sha256}.png` };
    });
    const manifestPath = 'handoffs/assets/mixed/manifest.json', manifestSha256 = sha('sealed-fixture-batch');
    const delivery = { status: 'available', taskId: 'task', goalId: 'goal', contractHash: sha('contract'),
      taskSha256: sha('task'), relationCounts: { conflict: 0 }, gameAssetHandoffIssues: [],
      files: [{ path: manifestPath, afterSha256: manifestSha256, mainRelation: 'matches_before' }],
      gameAssetHandoffs: [{ path: manifestPath, sha256: manifestSha256,
        candidates: values.map(v => v.candidate), omitted: 0 }],
    } as unknown as SubagentSourceDeliveryContext;
    type Receipt = NonNullable<ReturnType<ReturnType<typeof gameMediaInventory>['scopedImport']>>;
    const receipts = new Map<string, Receipt>();
    const input = async () => {
      const source = await snapshotEngineProject(root, false, false);
      return { store, owner: 'owner', goalId: 'goal', contractHash: sha('contract'), source,
        inventory: { sourceSha256: source.sha256,
          scopedGeneration: (id: string) => values.find(v => v.job.id === id)?.job,
          scopedImport: (path: string) => receipts.get(path) },
        deliveries: [delivery], tools: ['import_generated_asset'], readReference: () => reference,
        canImport: () => true };
    };
    const land = async (index: number) => {
      const v = values[index];
      await writeFile(join(root, v.path), v.bytes);
      receipts.set(v.path, { path: v.path, sha256: v.asset.sha256, jobId: v.job.id, ref: 'owned-import-' + index });
    };
    const first = gameAssetHandoffFocus(await input()); assert(first);
    assert.equal(first.candidates.length, 3);
    assert.deepEqual(gameAssetHandoffImportArguments(first, { assetId: values[0].asset.id }),
      first.candidates[0].importArgs);
    assert(claimGameAssetHandoffFocus(store, 'owner', 'first-run', first));
    assert.equal(gameAssetHandoffFocus(await input()), undefined, 'claim without an import cannot retry');
    await writeFile(join(root, 'unrelated.js'), 'export const changed = 1;');
    assert.equal(gameAssetHandoffFocus(await input()), undefined);
    await writeFile(join(root, values[0].path), values[0].bytes);
    assert.equal(gameAssetHandoffFocus(await input()), undefined, 'matching bytes alone are not an owned import');
    const v = values[0];
    receipts.set(v.path, { path: v.path, sha256: v.asset.sha256, jobId: values[1].job.id, ref: 'foreign-job' });
    assert.equal(gameAssetHandoffFocus(await input()), undefined);
    receipts.set(v.path, { path: v.path, sha256: sha('wrong'), jobId: v.job.id, ref: 'wrong-sha' });
    assert.equal(gameAssetHandoffFocus(await input()), undefined);
    receipts.set(v.path, { path: v.path, sha256: v.asset.sha256, jobId: v.job.id, layerZIndex: 1, ref: 'wrong-layer' });
    assert.equal(gameAssetHandoffFocus(await input()), undefined);
    await land(0);
    await writeFile(join(root, v.path), Uint8Array.of(1, 2));
    assert.equal(gameAssetHandoffFocus(await input()), undefined, 'current bytes must still match');
    await land(0);
    const secondInput = await input(), second = gameAssetHandoffFocus(secondInput); assert(second);
    assert.equal(second.batchContinuation?.presentCandidateCount, 1);
    assert.deepEqual(second.candidates.map(c => c.assetId), values.slice(1).map(v => v.asset.id));
    assert.notEqual(second.key, first.key);
    assert.equal(gameAssetHandoffFocus({ ...secondInput, canImport: () => false }), undefined);
    assert.equal(gameAssetHandoffFocus({ ...secondInput, deliveries: [{ ...delivery,
      relationCounts: { ...delivery.relationCounts!, conflict: 1 } }] }), undefined);
    assert.equal(gameAssetHandoffFocus({ ...secondInput, inventory: { ...secondInput.inventory,
      sourceSha256: sha('stale') } }), undefined);
    assert.equal(gameAssetHandoffFocus({ ...secondInput, deliveries: [{ ...delivery,
      previousDisposition: { decision: 'defer' } as SubagentSourceDeliveryContext['previousDisposition'] }] }), undefined);
    assert(claimGameAssetHandoffFocus(store, 'owner', 'second-run', second));
    assert.equal(gameAssetHandoffFocus(await input()), undefined, 'unchanged landed set cannot replay');
    await writeFile(join(root, 'unrelated.js'), 'export const changed = 2;');
    assert.equal(gameAssetHandoffFocus(await input()), undefined);
    await land(1);
    const third = gameAssetHandoffFocus(await input()); assert(third);
    assert.equal(third.batchContinuation?.presentCandidateCount, 2);
    assert.equal(third.candidates.length, 1);
    assert.deepEqual(gameAssetHandoffImportArguments(third, {}), third.candidates[0].importArgs);
    assert.throws(() => gameAssetHandoffImportArguments(third, { assetId: values[0].asset.id }));
    assert(claimGameAssetHandoffFocus(store, 'owner', 'third-run', third));
    await land(2);
    assert.equal(gameAssetHandoffFocus(await input()), undefined);
    for (const v of values) assert.equal(sha(await readFile(join(root, v.path))), v.asset.sha256);
    assert.equal(store.list('game-asset-handoff-focus', 'owner').length, 3);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
