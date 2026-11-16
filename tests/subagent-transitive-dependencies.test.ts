import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import {
  readConsumedDependencies, readIntegratedDelivery, assertUpstreamSnapshot,
} from '../apps/agent/subagent-dependency-delivery.ts';

async function fixture(review = false) {
  const root = await mkdtemp('/tmp/lm-transitive-dependencies-'), store = new Store(join(root, 'local.sqlite')),
    executor = new IsolatedExecutor(root), projects = new ProjectService(store, root),
    groundTruth = new GroundTruthService(store, root);
  const project = await projects.create('owner', { name: 'Free dependency DAG', engine: 'Web', description: '' });
  await writeFile(join(project.root, 'rules.js'), 'export const rule = 42;\n');
  const service = new CollaborationService({ store, executor, projects, groundTruth, dataDir: root,
    runChild: async ctx => {
      await ctx.assertLive();
      await executor.file(ctx.project.root, false, 'read_file', { path: 'rules.js' }, ctx.signal);
      if (ctx.task.role.kind === 'implementer')
        await executor.file(ctx.project.root, true, 'write_file', {
          path: ctx.task.writePaths[0], content: `export const ${ctx.task.role.id} = 42;\n`,
        }, ctx.signal);
      return { turns: 1, summary: 'Unbilled native host fixture; no whole-game acceptance.' };
    },
  });
  assert((await executor.ready()).available);
  service.setPlan('owner', 'session', project.id, {
    objective: 'Real multilevel consumption and CAS integration', milestones: ['Original dependency DAG is authenticated'],
    roles: ['producer', 'middle', 'sibling', 'consumer'].map(id => ({
      id, name: id, kind: review && id === 'producer' ? 'reviewer' : 'implementer',
      writePaths: review && id === 'producer' ? [] : [id === 'producer' ? 'rules.js' : `${id}.js`],
    })),
  });
  const delegate = async (roleId: string, dependsOn: string[] = []) => {
    const task = await service.delegate('owner', 'unbilled-fixture', 'session', project.id, 'main', 'demo', {
      roleId, objective: 'Read actual upstream source and produce the assigned fixture output',
      acceptance: 'Only the bound source and dependency versions', dependsOn,
      writePaths: review && roleId === 'producer' ? [] : [roleId === 'producer' ? 'rules.js' : `${roleId}.js`],
    });
    await service.wait('owner', project.id, task.id, 25);
    assert.equal(service.get('owner', project.id, task.id).status, 'reported');
    return service.get('owner', project.id, task.id);
  };
  const integrate = async (roleId: string, dependsOn: string[] = []) => {
    const task = await delegate(roleId, dependsOn);
    await service.verify('owner', project.id, 'main', task.id);
    if (task.changes.length)
      await service.merge('owner', project.id, 'main', task.id, new AbortController().signal);
    return service.get('owner', project.id, task.id);
  };
  return { store, executor, projects, project, service, delegate, integrate,
    close: async () => {
      await service.close(); await groundTruth.close(); await executor.close(); store.close();
      await rm(root, { recursive: true, force: true });
    } };
}
const options = { skip: process.platform !== 'darwin', timeout: 60000 };

for (const review of [false, true]) {
  test(`three-level ${review ? 'reviewed' : 'implemented'} dependency permits real downstream writes and integration`,
    options, async () => {
      const f = await fixture(review);
      try {
        const a = await f.integrate('producer'), b = await f.integrate('middle', [a.id]),
          originalB = readIntegratedDelivery(f.store, 'owner', b), c = await f.integrate('consumer', [b.id]);
        assert.equal(c.status, 'merged');
        assert.deepEqual(readConsumedDependencies(f.store, 'owner', c).deliveries, [originalB]);
        assert.equal(await readFile(join(f.project.root, 'consumer.js'), 'utf8'), 'export const consumer = 42;\n');
        const snapshot = await f.executor.file<any>(f.project.root, false, 'fingerprint_project', {});
        assertUpstreamSnapshot(f.store, 'owner', c, snapshot);
        assert.deepEqual(readIntegratedDelivery(f.store, 'owner', b), originalB);
      } finally { await f.close(); }
    });
}

test('a shared ancestor in an authentic diamond is not a cycle and all four actual deliveries integrate', options, async () => {
  const f = await fixture();
  try {
    const a = await f.integrate('producer'), b = await f.integrate('middle', [a.id]),
      d = await f.integrate('sibling', [a.id]), c = await f.integrate('consumer', [b.id, d.id]);
    assert.equal(c.status, 'merged');
    assert.equal(readConsumedDependencies(f.store, 'owner', c).deliveries.length, 2);
    assertUpstreamSnapshot(f.store, 'owner', c,
      await f.executor.file<any>(f.project.root, false, 'fingerprint_project', {}));
  } finally { await f.close(); }
});

for (const fault of ['changed-main', 'rolled-back', 'rehashed-middle-baseline', 'missing-middle-consumption',
  'missing-producer-attempt', 'corrupt-producer-attempt', 'overlap']) {
  test(`transitive ${fault} refuses and keeps original delivery receipts`, options, async () => {
    const f = await fixture();
    try {
      const a = await f.integrate('producer'), b = await f.integrate('middle', [a.id]);
      const originals = f.store.list('subagent-integrated-delivery-v1', 'owner');
      if (fault === 'changed-main') {
        const c = await f.delegate('consumer', [b.id]);
        await writeFile(join(f.project.root, 'rules.js'), 'export const rule = 99;\n');
        await assert.rejects(f.service.verify('owner', f.project.id, 'main', c.id),
          (e: any) => e.code === 'SUBAGENT_DEPENDENCY_INVALID' &&
            e.message.includes(a.id) && e.message.includes(b.id) && e.message.includes('rules.js'));
        assert.equal(f.service.get('owner', f.project.id, c.id).status, 'reported');
      } else {
        if (fault === 'rolled-back') {
          const point: any = f.store.get('shared-checkpoint', a.checkpointId!, 'owner');
          f.store.put('shared-checkpoint', 'owner', { ...point, status: 'rolled_back' });
        } else if (fault === 'rehashed-middle-baseline') {
          const base: any = structuredClone(f.store.get('subagent-base', b.id, 'owner'));
          base.snapshot.files.push({ path: 'unseen.js', sha256: '0'.repeat(64), bytes: 0 });
          const { createHash } = await import('node:crypto');
          base.snapshot.sha256 = createHash('sha256').update(JSON.stringify(base.snapshot.files)).digest('hex');
          f.store.put('subagent-base', 'owner', base);
        } else if (fault === 'missing-middle-consumption') {
          const task: any = f.store.get('subagent-task', b.id, 'owner');
          f.store.put('subagent-task', 'owner', { ...task, consumedDependencies: undefined });
        } else if (fault === 'missing-producer-attempt') {
          // Fault injection into this disposable fixture only. The first
          // attempt proves ordinary SQL cannot remove the immutable original.
          assert.throws(() => f.store.db.prepare('DELETE FROM records WHERE kind=? AND id=?')
            .run('subagent-execution-attempt', a.runtimeAttempt!.id), /immutable subagent attempt/);
          f.store.db.exec('DROP TRIGGER immutable_subagent_attempt_delete');
          f.store.db.prepare('DELETE FROM records WHERE kind=? AND id=?')
            .run('subagent-execution-attempt', a.runtimeAttempt!.id);
        } else if (fault === 'corrupt-producer-attempt') {
          const attempt: any = f.store.get('subagent-execution-attempt', a.runtimeAttempt!.id, 'owner');
          assert.throws(() => f.store.put('subagent-execution-attempt', 'owner',
            { ...attempt, sourceSha256: '0'.repeat(64) }), /immutable subagent attempt/);
          f.store.db.exec('DROP TRIGGER immutable_subagent_attempt_update');
          f.store.put('subagent-execution-attempt', 'owner', { ...attempt, sourceSha256: '0'.repeat(64) });
        }
        await assert.rejects(f.service.delegate('owner', 'unbilled-fixture', 'session', f.project.id, 'main', 'demo', {
          roleId: fault === 'overlap' ? 'producer' : 'consumer', objective: 'Must refuse invalid inherited input',
          acceptance: 'No worker or source side effect', writePaths: [fault === 'overlap' ? 'rules.js' : 'consumer.js'],
          dependsOn: [b.id],
        }), (e: any) => e.code === 'SUBAGENT_DEPENDENCY_INVALID');
        assert.equal(f.service.tasks('owner', 'session').length, 2);
      }
      assert.deepEqual(f.store.list('subagent-integrated-delivery-v1', 'owner'), originals);
      await assert.rejects(readFile(join(f.project.root, 'consumer.js')), { code: 'ENOENT' });
    } finally { await f.close(); }
  });
}

test('a third-level consumer cannot inherit a review after an unrelated unreviewed addition', options, async () => {
  const f = await fixture(true);
  try {
    const a = await f.integrate('producer'), b = await f.integrate('middle', [a.id]),
      c = await f.delegate('consumer', [b.id]);
    await writeFile(join(f.project.root, 'unreviewed.js'), 'export const unknown = true;\n');
    await assert.rejects(f.service.verify('owner', f.project.id, 'main', c.id),
      (e: any) => e.code === 'SUBAGENT_DEPENDENCY_INVALID' && e.message.includes(a.id) && e.message.includes(b.id));
    assert.equal(f.service.get('owner', f.project.id, c.id).status, 'reported');
    await assert.rejects(readFile(join(f.project.root, 'consumer.js')), { code: 'ENOENT' });
  } finally { await f.close(); }
});
