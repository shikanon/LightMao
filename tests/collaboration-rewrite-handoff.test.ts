import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SubagentProgressTracker } from '../apps/agent/collaboration-policy.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { Store } from '../packages/shared/store.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import type { ToolDetail } from '../packages/shared/types.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const scene = 'runtime/scene.js';
const snapshot = (files: Record<string, string> = {}): EngineSnapshot => {
  const entries = Object.entries(files).map(([path, content]) => ({
    path,
    bytes: Buffer.byteLength(content),
    sha256: sha(content),
  }));
  return {
    files: entries,
    sha256: sha(JSON.stringify(entries)),
    totalBytes: entries.reduce((n, file) => n + file.bytes, 0),
    excluded: [],
    excludedCount: 0,
  };
};
const output = (value: unknown, failed = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  details: failed ? { failed: true } : {},
});
const write = (tracker: SubagentProgressTracker, path: string, content: string) =>
  tracker.recordToolResult(
    'write_file',
    { path, content },
    output({ path, bytes: Buffer.byteLength(content) }),
  );

test('changing source hashes cannot hide eight full rewrites of one file without new observations; self reads, own archive pages, inventory, plan renames and call UUIDs do not reset the handoff', () => {
  const tracker = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
  for (let i = 1; i <= 8; i++) {
    const text = `export const animation = ${i};\n`;
    write(tracker, scene, text);
    tracker.recordToolResult(
      'read_file',
      { path: scene },
      {
        content: [{ type: 'text', text }],
        details: {
          inspection: {
            origin: 'project-file',
            path: scene,
            fileSha256: sha(text),
            offset: 0,
            end: text.length,
            totalChars: text.length,
          },
        },
      },
    );
    tracker.recordToolResult(
      'read_tool_result',
      { ref: randomUUID() },
      {
        content: [{ type: 'text', text: 'own completed write wrapper' }],
        details: {
          inspection: {
            origin: 'tool-archive',
            path: 'tool/own-write',
            fileSha256: sha('wrapper' + i),
            offset: 0,
            end: 1,
            totalChars: 1,
          },
        },
      },
    );
    tracker.recordToolResult(
      'inspect_project',
      {},
      output({
        sha256: sha(text),
        files: [{ path: scene, bytes: text.length }],
        callId: randomUUID(),
      }),
    );
    tracker.recordToolResult(
      'update_plan',
      { title: randomUUID() },
      output({ status: 'completed', callId: randomUUID() }),
    );
    const decision = tracker.checkpoint(i, snapshot({ [scene]: text }));
    assert.equal(decision.shouldStop, i === 8);
    if (i === 8) {
      assert.equal(decision.reason, 'unobserved_rewrite');
      assert.equal(
        decision.unchangedCheckpoints,
        0,
        'this guard is independent of changing-source stagnation counters',
      );
      assert.equal(decision.handoff?.status, 'needs_parent');
      assert.equal(decision.handoff?.consecutiveWrites, 8);
      assert.equal(decision.handoff?.fileSha256, sha(text));
      assert.equal(decision.handoff?.writeSha256s.length, 8);
    }
  }
});

test('more than 64 module advances or version-bound test iterations can continue; independent failed tests also inform the next rewrite', () => {
  const modules = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
  const files: Record<string, string> = {};
  for (let i = 1; i <= 80; i++) {
    const path = `runtime/module-${i}.js`,
      text = `export const value = ${i};`;
    files[path] = text;
    write(modules, path, text);
    assert.equal(modules.checkpoint(i, snapshot(files)).shouldStop, false);
  }
  const validated = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
  for (let i = 1; i <= 80; i++) {
    const text = `export const revision = ${i};`;
    write(validated, scene, text);
    // This is a host execution-response unit fixture, not a claimed real game
    // acceptance. A new ID alone is excluded from the execution signature.
    validated.recordToolResult(
      'run_browser_playtest',
      {},
      output(
        {
          id: randomUUID(),
          status: i % 2 ? 'failed' : 'passed',
          sourceSha256: snapshot({ [scene]: text }).sha256,
          assertions: [{ field: 'phase', op: 'eq', value: 'won', passed: i % 2 === 0 }],
          error: i % 2 ? 'actual runtime assertion failed' : undefined,
        },
        i % 2 === 1,
      ),
      i % 2 === 1,
    );
    assert.equal(validated.checkpoint(i, snapshot({ [scene]: text })).shouldStop, false);
  }
});

test(
  'a real private child completes 80 validated new read/write iterations without a cumulative turn cutoff or local handoff',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-long-child-observations-'));
    const store = new Store(join(dir, 'local.sqlite')),
      executor = new IsolatedExecutor(dir),
      projects = new ProjectService(store, dir),
      groundTruth = new GroundTruthService(store, dir);
    assert((await executor.ready()).available);
    const archive = new ToolContextArchive(store);
    let writes = 0,
      reads = 0;
    const service = new CollaborationService({
      store,
      dataDir: dir,
      executor,
      projects,
      groundTruth,
      runChild: async (ctx) => {
        const tools = createProjectTools(ctx.project.root, ['write_file', 'read_file'], executor);
        const scope = {
          ownerId: ctx.owner,
          projectId: ctx.project.id,
          sessionId: ctx.task.id,
          runId: ctx.task.id,
        };
        for (let turn = 1; turn <= 80; turn++) {
          await ctx.assertLive();
          const operations: [string, Record<string, unknown>][] = [
            ['write_file', { path: scene, content: `export const observedCase = ${turn};\n` }],
            [
              'read_file',
              { path: 'docs/validation-cases.txt', offset: (turn - 1) * 16, limit: 16 },
            ],
          ];
          for (const [name, args] of operations) {
            const call = { id: randomUUID(), name, arguments: args };
            const result = await tools
              .find((tool) => tool.name === name)!
              .execute(call.id, args, ctx.signal);
            assert(!(result.details as { failed?: boolean }).failed);
            ctx.recordToolResult(name, args, result, false);
            archive.save(scope, call, result, false, new Date().toISOString());
            if (name === 'write_file') writes++;
            else reads++;
          }
          const checkpoint = await ctx.checkpoint(turn);
          assert(!checkpoint.shouldStop, JSON.stringify(checkpoint));
        }
        return { summary: '80轮真实独立规范分页和私有实现，尚未主工程整合或验收。', turns: 80 };
      },
    });
    try {
      const project = await projects.create('owner', {
        name: 'Long private observation iterations',
        engine: 'Web',
        description: '',
      });
      await mkdir(join(project.root, 'docs'));
      await writeFile(
        join(project.root, 'docs/validation-cases.txt'),
        Array.from({ length: 80 }, (_, index) => String(index + 1).padStart(15, '0') + '\n').join(
          '',
        ),
      );
      service.setPlan('owner', 'session', project.id, {
        objective: '持续读取新规范并实现',
        milestones: ['保留每页规范来源'],
        roles: [
          {
            id: 'framework',
            name: '框架',
            kind: 'implementer',
            writePaths: ['runtime/'],
            capabilities: ['project'],
          },
        ],
      });
      const task = await service.delegate(
        'owner',
        'token',
        'session',
        project.id,
        'parent',
        'demo',
        {
          roleId: 'framework',
          objective: '读取每页新的实际规范再迭代',
          acceptance: '私有实现与主验收分开',
          writePaths: ['runtime/'],
        },
      );
      const done = await service.wait('owner', project.id, task.id, 25);
      assert.equal(done.status, 'reported', done.summary);
      assert.equal(done.turns, 80);
      assert.equal(writes, 80);
      assert.equal(reads, 80);
      assert.equal(done.handoff, undefined);
      assert.equal(done.progressCheckpoint?.unchangedCheckpoints, 0);
      assert.equal(done.changes.length, 1);
      assert.equal(done.checkpointId, undefined);
      assert.equal(
        store.list<ToolDetail>('tool-detail', 'owner').filter((detail) => detail.runId === task.id)
          .length,
        160,
      );
      await assert.rejects(readFile(join(project.root, scene), 'utf8'));
    } finally {
      await service.close();
      await groundTruth.close();
      await executor.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('a new independent read page resets the local rewrite streak; repeated old pages, invalid write receipts and random failed-test IDs do not fabricate observations', () => {
  const tracker = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
  const facts = 'reference specification facts';
  const page = () => ({
    content: [{ type: 'text', text: facts }],
    details: {
      inspection: {
        origin: 'project-file',
        path: 'docs/facts.txt',
        fileSha256: sha(facts),
        offset: 0,
        end: facts.length,
        totalChars: facts.length,
      },
    },
  });
  for (let i = 1; i <= 7; i++) {
    write(tracker, scene, '' + i);
    tracker.checkpoint(i, snapshot({ [scene]: '' + i }));
  }
  tracker.recordToolResult('read_file', { path: 'docs/facts.txt' }, page());
  for (let i = 8; i <= 15; i++) {
    const text = '' + i;
    write(tracker, scene, text);
    tracker.recordToolResult('read_file', { path: 'docs/facts.txt', callId: randomUUID() }, page());
    tracker.recordToolResult(
      'run_browser_playtest',
      {},
      output({ id: randomUUID(), error: 'not actually run' }, true),
      true,
    );
    const result = tracker.checkpoint(i, snapshot({ [scene]: text }));
    assert.equal(result.shouldStop, i === 15);
  }
  const malformed = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
  for (let i = 1; i <= 8; i++)
    malformed.recordToolResult(
      'write_file',
      { path: scene, content: 'changed' },
      output({ path: scene, bytes: 999 }),
    );
  assert.equal(malformed.checkpoint(8, snapshot({ [scene]: 'changed' })).handoff, undefined);
});

for (const status of ['failed', 'passed'] as const)
  test(`same-source ${status} execution replays with new job/call IDs cannot excuse repeated unobserved rewrites`, () => {
    const tracker = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
    const testResult = () =>
      output(
        {
          id: randomUUID(),
          status,
          sourceSha256: sha('one-original-run'),
          assertions: [{ field: 'phase', passed: false }],
        },
        status === 'failed',
      );
    tracker.recordToolResult('run_browser_playtest', {}, testResult(), status === 'failed');
    for (let i = 1; i <= 8; i++) {
      write(tracker, scene, 'changing-source-' + i);
      tracker.recordToolResult(
        'run_browser_playtest',
        { callId: randomUUID() },
        testResult(),
        status === 'failed',
      );
      assert.equal(
        tracker.checkpoint(i, snapshot({ [scene]: 'changing-source-' + i })).shouldStop,
        i === 8,
      );
    }
  });

for (const corruptArchive of [false, true])
  test(
    `real private write_file/tool archives produce a partial needs_parent handoff and preserve current source${corruptArchive ? '; corrupted raw evidence is rejected' : ', with eight verified original refs'}`,
    { skip: process.platform !== 'darwin', timeout: 20000 },
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lm-rewrite-handoff-'));
      const store = new Store(join(dir, 'local.sqlite')),
        executor = new IsolatedExecutor(dir),
        projects = new ProjectService(store, dir),
        groundTruth = new GroundTruthService(store, dir);
      assert((await executor.ready()).available);
      const archive = new ToolContextArchive(store);
      let completedWrites = 0;
      const service = new CollaborationService({
        store,
        dataDir: dir,
        projects,
        executor,
        groundTruth,
        runChild: async (ctx) => {
          const writeTool = createProjectTools(ctx.project.root, ['write_file'], executor)[0];
          const scope = {
            ownerId: ctx.owner,
            projectId: ctx.project.id,
            sessionId: ctx.task.id,
            runId: ctx.task.id,
          };
          for (let turn = 1; turn <= 16; turn++) {
            await ctx.assertLive();
            const args = { path: scene, content: `export const currentVersion = ${turn};\n` };
            const call = { id: randomUUID(), name: 'write_file', arguments: args };
            const result = await writeTool.execute(call.id, args, ctx.signal);
            ctx.recordToolResult(call.name, args, result, false);
            const detail = archive.save(scope, call, result, false, new Date().toISOString());
            completedWrites++;
            if (corruptArchive && turn === 7)
              store.put('tool-payload', ctx.owner, { id: detail.id, text: '{"tampered":true}' });
            const checkpoint = await ctx.checkpoint(turn);
            if (checkpoint.shouldStop) {
              assert.equal(turn, 8);
              assert.equal(checkpoint.reason, 'unobserved_rewrite');
              return {
                summary: 'MODEL_SELF_REPORT: declared completed without independent validation',
                turns: turn,
              };
            }
          }
          throw Error('the local rewrite guard failed to request a parent handoff');
        },
      });
      try {
        const project = await projects.create('owner', {
          name: 'Partial handoff',
          engine: 'Web',
          description: '',
        });
        service.setPlan('owner', 'session', project.id, {
          objective: '真实副本局部交接',
          milestones: ['独立观察后再验收'],
          roles: [
            {
              id: 'framework',
              name: '框架',
              kind: 'implementer',
              writePaths: ['runtime/'],
              capabilities: ['project'],
            },
          ],
        });
        const started = await service.delegate(
          'owner',
          'token',
          'session',
          project.id,
          'parent',
          'demo',
          {
            roleId: 'framework',
            objective: '制作私有模块并核验',
            acceptance: '未核验不得宣称完成',
            writePaths: ['runtime/'],
          },
        );
        const done = await service.wait('owner', project.id, started.id, 15);
        assert.equal(done.status, 'reported', done.summary);
        assert.equal(done.turns, 8);
        assert.equal(completedWrites, 8);
        assert.equal(done.handoff?.status, 'needs_parent');
        assert.equal(done.handoff?.reason, 'unobserved_rewrite');
        assert.equal(done.handoff?.archiveIntegrity, corruptArchive ? 'unavailable' : 'verified');
        assert.equal(done.handoff?.archiveRefs.length, corruptArchive ? 0 : 8);
        assert.equal(done.branchSha256, done.handoff?.sourceSha256);
        assert.match(done.summary, /不代表完成或通过验收/);
        assert.equal(
          done.checkpointId,
          undefined,
          'partial work is neither auto-merged nor accepted',
        );
        const privateRoot = join(dir, 'collaboration', 'owner', started.id, 'project');
        assert.equal(
          sha(await readFile(join(privateRoot, scene), 'utf8')),
          done.handoff?.fileSha256,
        );
        await assert.rejects(readFile(join(project.root, scene), 'utf8'));
        for (const ref of done.handoff?.archiveRefs || []) {
          const detail = store.get<ToolDetail>('tool-detail', ref, 'owner')!;
          const raw = store.get<{ text: string }>('tool-payload', ref, 'owner')!;
          assert.equal(sha(raw.text), detail.sha256);
          assert.equal(detail.runId, started.id);
          assert.equal(JSON.parse(raw.text).arguments.path, scene);
        }
      } finally {
        await service.close();
        await groundTruth.close();
        await executor.close();
        store.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
