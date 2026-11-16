import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GameAssetSlots, createGameAssetSlotTools } from '../apps/agent/game-asset-slots.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import type { GameAssetSlotAction } from '../packages/shared/game-asset-slots.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { Store } from '../packages/shared/store.ts';

test(
  'Agent and project slot operations recover from a lost commit receipt and restore the original bytes',
  { timeout: 30000 },
  async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'lm-asset-slot-test-'));
    const store = new Store(join(dataDir, 'test.sqlite'));
    const executor = new IsolatedExecutor(dataDir);
    t.after(async () => {
      await executor.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    });
    if (!(await executor.ready()).available) {
      t.skip('local file sandbox unavailable');
      return;
    }
    const projects = new ProjectService(store, dataDir);
    const owner = randomUUID();
    const project = await projects.create(owner, {
      name: 'Slot fixture',
      engine: 'Web',
      description: '',
    });
    const slots = new GameAssetSlots(store, dataDir, projects, executor);
    const image = (red: number) =>
      encodePng({ width: 1, height: 1, data: Uint8Array.of(red, 30, 50, 255) });
    const original = image(15),
      alternate = image(180);
    const target = join(project.root, 'hero.png'),
      candidate = join(project.root, 'alternate.png');
    await writeFile(target, original);
    await writeFile(candidate, alternate);

    let released = 0;
    const beforeWrite = async (path: string) => {
      assert.equal(path, 'hero.png');
      return () => {
        released++;
      };
    };
    const options = { service: slots, owner, project: project.id, beforeWrite };
    assert.deepEqual(
      createGameAssetSlotTools({ ...options, allowed: ['edit_game_asset_slot'] }),
      [],
    );
    const [edit] = createGameAssetSlotTools({
      ...options,
      allowed: ['edit_game_asset_slot', 'write_file'],
    });
    const call = (action: GameAssetSlotAction) => edit.execute(randomUUID(), action);
    const originalSlot = await slots.mutate(
      owner,
      project.id,
      { action: 'create', name: 'Hero', path: 'hero.png' },
      beforeWrite,
    );
    const added = await call({
      action: 'add',
      slotId: originalSlot.id,
      revision: 1,
      sourcePath: 'alternate.png',
    });
    assert.equal((added.details as { failed?: boolean }).failed, undefined);
    const [slot] = await slots.list(owner, project.id);
    const apply = { action: 'apply', slotId: slot.id, revision: slot.revision, number: 2 } as const;
    assert.equal(slots.writePath(owner, project.id, apply), 'hero.png');
    assert.equal(slots.writePath(owner, randomUUID(), apply), undefined);
    assert.equal(
      slots.writePath(owner, project.id, {
        action: 'add',
        slotId: slot.id,
        revision: slot.revision,
        sourcePath: 'alternate.png',
      }),
      undefined,
    );
    assert.deepEqual(
      slot.candidates.map((item) => item.number),
      [1, 2],
    );
    assert.equal(slot.active, 1);
    assert.deepEqual(await readFile(target), original);
    await writeFile(candidate, image(250));

    const put = store.put.bind(store);
    store.put = ((kind, userId, value) => {
      if (kind === 'game-asset-slot' && value.id === slot.id && !('pending' in value))
        throw Error('simulated lost database commit');
      return put(kind, userId, value);
    }) as typeof store.put;
    const applied = await call(apply);
    assert.equal((applied.details as { failed?: boolean }).failed, true);
    assert.deepEqual(await readFile(target), alternate);
    assert.equal(released, 1);
    store.put = put;

    const [recovered] = await slots.list(owner, project.id);
    assert.equal(recovered.active, 2);
    assert.equal(recovered.revision, slot.revision + 1);
    assert.equal(recovered.canUndo, true);
    const [list] = createGameAssetSlotTools({ ...options, allowed: ['list_game_asset_slots'] });
    const details = await list.execute('current', { slotId: slot.id });
    const view = JSON.parse((details.content[0] as { text: string }).text);
    assert.deepEqual(view.activeAsset, {
      path: 'hero.png',
      sha256: createHash('sha256').update(alternate).digest('hex'),
    });
    const compact = summarizeToolOutput(list.name, JSON.stringify({
      ...view, candidates: Array.from({ length: 32 }, () => view.candidates[0]),
    }), false);
    assert.deepEqual(JSON.parse(compact).activeAsset, view.activeAsset);
    const undone = await slots.mutate(
      owner,
      project.id,
      {
        action: 'undo',
        slotId: slot.id,
        revision: recovered.revision,
      },
      beforeWrite,
    );
    assert.equal(undone.active, 1);
    assert.equal(undone.canUndo, false);
    assert.deepEqual(await readFile(target), original);
    assert.equal(released, 2);
  },
);
