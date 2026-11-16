import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';

test(
  'truncated child output preserves actual private work but cannot become a normal verified handoff',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-child-output-length-'));
    const store = new Store(join(dir, 'local.sqlite'));
    const projects = new ProjectService(store, dir),
      executor = new IsolatedExecutor(dir);
    const groundTruth = new GroundTruthService(store, dir);
    let calls = 0,
      privateRoot = '';
    const service = new CollaborationService({
      store,
      dataDir: dir,
      projects,
      executor,
      groundTruth,
      runChild: async (ctx) => {
        calls++;
        privateRoot = ctx.project.root;
        await executor.file(
          privateRoot,
          true,
          'write_file',
          { path: 'character.js', content: 'export const partial = true;' },
          ctx.signal,
        );
        await ctx.saveTranscript(
          [{ role: 'user', content: 'Retain the delegated objective.', timestamp: Date.now() }],
          1,
        );
        return {
          summary: 'This reply was cut in the middle of its evidence ',
          turns: 1,
          stopReason: 'length',
        };
      },
    });
    try {
      assert((await executor.ready()).available);
      const project = await projects.create('owner', {
        name: 'Partial child',
        engine: 'Web',
        description: '',
      });
      await writeFile(join(project.root, 'character.js'), 'export const original = true;');
      service.setPlan('owner', 'session', project.id, {
        objective: 'Implement one isolated character module',
        milestones: ['Return tested changes'],
        roles: [{ id: 'artist', name: '角色', kind: 'implementer', writePaths: ['character.js'] }],
      });
      const started = await service.delegate(
        'owner',
        'fixture',
        'session',
        project.id,
        'parent',
        'demo',
        {
          roleId: 'artist',
          objective: 'Implement a character',
          acceptance: 'Current code and actual evidence',
          writePaths: ['character.js'],
        },
      );
      const task = await service.wait('owner', project.id, started.id, 10);
      assert.equal(task.status, 'interrupted');
      assert.equal(task.cancellation?.code, 'SUBAGENT_OUTPUT_TRUNCATED');
      assert.equal(task.cancellation?.origin, 'host');
      assert(task.memory?.checkpointId && task.interruptionRef);
      assert.equal(task.changes[0].path, 'character.js');
      assert.match(task.summary, /输出被截断/);
      assert.equal(
        await readFile(join(privateRoot, 'character.js'), 'utf8'),
        'export const partial = true;',
      );
      assert.equal(
        await readFile(join(project.root, 'character.js'), 'utf8'),
        'export const original = true;',
      );
      assert.equal(service.leases.list('owner', project.id).length, 0);
      await assert.rejects(service.verify('owner', project.id, 'parent', task.id));
      assert.equal(calls, 1, 'no automatic repeat of the truncated request');
    } finally {
      await service.close();
      await groundTruth.close();
      await executor.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
