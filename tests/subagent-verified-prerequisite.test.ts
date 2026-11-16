import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import {
  readVerifiedPrerequisite, readConsumedDependencies, verifiedPrerequisiteKind,
} from '../apps/agent/subagent-dependency-delivery.ts';

async function fixture() {
  const dir = await mkdtemp('/tmp/lm-verified-prerequisite-');
  const store = new Store(join(dir, 'local.sqlite'));
  const executor = new IsolatedExecutor(dir), projects = new ProjectService(store, dir),
    groundTruth = new GroundTruthService(store, dir);
  const service = new CollaborationService({ store, dataDir: dir, executor, projects, groundTruth,
    runChild: async ctx => {
      await ctx.assertLive();
      if (ctx.task.role.kind === 'implementer')
        await executor.file(ctx.project.root, true, 'write_file',
          { path: 'output.js', content: 'export const answer = 42;\n' }, ctx.signal);
      else await executor.file(ctx.project.root, false, 'read_file', { path: 'rules.js' }, ctx.signal);
      return { turns: 1, summary: 'Explicit fixture result; no gameplay or quality acceptance.' };
    },
  });
  assert((await executor.ready()).available);
  const project = await projects.create('owner', { name: 'Ordinary prerequisite', engine: 'Web', description: '' });
  await writeFile(join(project.root, 'rules.js'), 'export const rule = "original";\n');
  service.setPlan('owner', 'session', project.id, {
    objective: 'Authenticated ordinary zero-file prerequisite',
    milestones: ['Main verifies the reviewed version before consumption'],
    roles: [
      { id: 'reviewer', name: 'Reviewer', kind: 'reviewer', writePaths: [] },
      { id: 'tester', name: 'Tester', kind: 'tester', writePaths: [] },
      { id: 'builder', name: 'Builder', kind: 'implementer', writePaths: ['output.js'] },
    ],
  });
  return { store, service, project, executor,
    delegate: async (roleId: string, dependsOn: string[] = []) => {
      const task = await service.delegate('owner', 'unbilled-fixture', 'session', project.id, 'main', 'demo',
        { roleId, objective: 'Read actual rules or produce output from the reviewed version',
          acceptance: 'Version evidence only', writePaths: roleId === 'builder' ? ['output.js'] : [], dependsOn });
      await service.wait('owner', project.id, task.id, 25);
      assert.equal(service.get('owner', project.id, task.id).status, 'reported');
      return service.get('owner', project.id, task.id);
    },
    close: async () => {
      await service.close(); await groundTruth.close(); await executor.close(); store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

for (const roleId of ['reviewer', 'tester']) {
  test(`ordinary ${roleId} prerequisite permits real consumer edits and CAS integration without a source merge claim`,
    { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
      const f = await fixture();
      try {
        const upstream = await f.delegate(roleId);
        await f.service.verify('owner', f.project.id, 'main', upstream.id);
        const verified = f.service.get('owner', f.project.id, upstream.id);
        const original = readVerifiedPrerequisite(f.store, 'owner', verified);
        assert.equal(verified.integratedDelivery, undefined);
        assert.deepEqual(original.files, []); assert.equal(original.filesApplied, false);
        assert.equal(original.grantsAcceptance, false);
        const consumer = await f.delegate('builder', [upstream.id]);
        const consumed = readConsumedDependencies(f.store, 'owner', consumer);
        assert.deepEqual(consumed.deliveries, [original]);
        await f.service.verify('owner', f.project.id, 'main', consumer.id);
        await f.service.merge('owner', f.project.id, 'main', consumer.id, new AbortController().signal);
        assert.equal(await readFile(join(f.project.root, 'output.js'), 'utf8'), 'export const answer = 42;\n');
        const merged = f.service.get('owner', f.project.id, consumer.id);
        assert.equal(merged.status, 'merged'); assert(merged.integratedDelivery);
        assert.deepEqual(readConsumedDependencies(f.store, 'owner', merged), consumed);
        assert.deepEqual(readVerifiedPrerequisite(f.store, 'owner', verified), original);
      } finally { await f.close(); }
    });
}

test('an unseen Main file before zero-file verification refuses without publishing a prerequisite or promoting the task',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const f = await fixture();
    try {
      const task = await f.delegate('reviewer');
      await writeFile(join(f.project.root, 'unseen.js'), 'export const unseen = true;\n');
      await assert.rejects(f.service.verify('owner', f.project.id, 'main', task.id), /完整审阅基线/);
      assert.equal(f.service.get('owner', f.project.id, task.id).status, 'reported');
      assert.equal(f.store.list(verifiedPrerequisiteKind, 'owner').length, 0);
      assert.equal(f.service.get('owner', f.project.id, task.id).verifiedPrerequisite, undefined);
    } finally { await f.close(); }
  });

test('changing a verified report cannot reuse its receipt and immutable review records reject rewrites',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const f = await fixture();
    try {
      const task = await f.delegate('reviewer');
      await f.service.verify('owner', f.project.id, 'main', task.id);
      const verified = f.service.get('owner', f.project.id, task.id);
      const original = readVerifiedPrerequisite(f.store, 'owner', verified);
      assert.throws(() => f.store.put(verifiedPrerequisiteKind, 'owner', { ...original, resultSha256: '0'.repeat(64) }),
        /immutable dependency delivery/);
      f.store.put('subagent-task', 'owner', { ...verified, summary: 'A different unverified report' });
      await assert.rejects(f.service.delegate('owner', 'unbilled-fixture', 'session', f.project.id, 'main', 'demo',
        { roleId: 'builder', objective: 'Must refuse changed upstream result', acceptance: 'Refusal',
          writePaths: ['output.js'], dependsOn: [task.id] }), /结果或Main核验版本/);
      assert.equal(f.service.tasks('owner', 'session').length, 1);
      assert.deepEqual(f.store.get(verifiedPrerequisiteKind, original.id, 'owner'), original);
    } finally { await f.close(); }
  });
