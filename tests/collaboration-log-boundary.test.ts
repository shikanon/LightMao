import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../packages/shared/store.ts';
import type { Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { createCollaborationTools } from '../apps/agent/collaboration-tools.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const taskA = 'ac8dc3a2-97d0-4d70-9228-6ed73fa3ef61',
  taskB = '41f2454d-f316-4814-adca-b34842462c1f';
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'lm-child-log-boundary-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const executor = new IsolatedExecutor(dir),
    projects = new ProjectService(store, dir),
    ground = new GroundTruthService(store, dir);
  const service = new CollaborationService({
    store,
    dataDir: dir,
    projects,
    executor,
    groundTruth: ground,
    runChild: async () => {
      throw Error('No children execute in this read-boundary fixture');
    },
  });
  const time = new Date().toISOString();
  const makeTask = (id: string, sessionId: string): SubAgentTask => ({
    id,
    parentRunId: 'parent',
    sessionId,
    projectId: 'project',
    window: 1,
    role: { id: 'reviewer', name: 'Reviewer', kind: 'reviewer', writePaths: [] },
    objective: 'Read untrusted child evidence',
    acceptance: 'Fresh main verification remains required',
    writePaths: [],
    dependsOn: [],
    maxTurns: 4,
    turns: 9,
    status: 'reported',
    summary: 'A child claim is not accepted evidence',
    changes: [],
    leases: [],
    createdAt: time,
    updatedAt: time,
  });
  store.put('subagent-task', 'owner', makeTask(taskA, 'chat-a'));
  store.put('subagent-task', 'owner', makeTask(taskB, 'chat-b'));
  store.put('subagent-transcript', 'owner', {
    id: taskA,
    messages: [{ role: 'assistant', content: '未核实的原始记录。'.repeat(1400) }],
  });
  const archive = new ToolContextArchive(store);
  const detail = archive.save(
    { ownerId: 'owner', projectId: taskA, sessionId: taskA, runId: taskA },
    { id: 'raw-actual', name: 'read_file', arguments: { path: 'runtime/render.js' } },
    { content: [{ type: 'text', text: 'actual source bytes\n'.repeat(600) }], details: {} },
    false,
    time,
  );
  const tools = createCollaborationTools({
    service,
    ground,
    owner: 'owner',
    project: 'project',
    session: 'chat-a',
    run: 'main-a',
    token: 'fixture',
    mode: 'demo',
  });
  const run = (name: string, args: unknown) =>
    tools
      .find((tool) => tool.name === name)!
      .execute('fixture-call', args, new AbortController().signal);
  return {
    store,
    service,
    detail,
    run,
    tools,
    close: async () => {
      await service.close();
      await ground.close();
      await executor.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('child transcript/tool pages carry exact host full-text hashes and raw archive corruption is rejected', async () => {
  const f = await fixture();
  try {
    const first = f.service.transcript('owner', 'project', taskA),
      second = f.service.transcript('owner', 'project', taskA, 4000);
    assert.equal(first.text.length, 4000);
    assert.equal(first.inspection.origin, 'subagent-log');
    assert.equal(first.inspection.path, `subagent/${taskA}/transcript`);
    assert(!Object.hasOwn(first.inspection, 'archiveRef'));
    assert.equal(second.inspection.fileSha256, first.inspection.fileSha256);
    assert.equal(second.inspection.offset, 4000);
    assert.equal(second.inspection.end, Math.min(second.totalChars, 8000));
    const payload = f.store.get<{ id: string; text: string; sha256?: string }>(
      'tool-payload',
      f.detail.id,
      'owner',
    )!;
    const page = f.service.transcript('owner', 'project', taskA, 4000, f.detail.id);
    assert.equal(page.inspection.path, `subagent/${taskA}/tool/${f.detail.id}`);
    assert.equal(page.inspection.archiveRef, f.detail.id);
    assert.equal(page.inspection.fileSha256, hash(payload.text));
    assert.equal(page.text, payload.text.slice(4000, 8000));
    f.store.put('tool-payload', 'owner', { ...payload, text: payload.text + '\nchanged' });
    assert.throws(
      () => f.service.transcript('owner', 'project', taskA, 0, f.detail.id),
      /哈希不匹配/,
    );
    f.store.put('tool-payload', 'owner', { ...payload, sha256: 'f'.repeat(64) });
    assert.throws(
      () => f.service.transcript('owner', 'project', taskA, 0, f.detail.id),
      /哈希不匹配/,
    );
    f.store.put('tool-payload', 'owner', { ...payload, sha256: hash(payload.text) });
    assert.equal(
      f.service.transcript('owner', 'project', taskA, 0, f.detail.id).sha256,
      f.detail.sha256,
    );
    assert.throws(
      () => f.service.transcript('owner', 'project', taskA, first.totalChars + 1),
      /分页偏移/,
    );
    assert.throws(() => f.service.transcript('owner', 'project', taskB, 0, f.detail.id), /不属于/);
  } finally {
    await f.close();
  }
});

test('requested child log lengths preserve authenticated ranges, defaults and empty tails without mutating originals', async () => {
  const f = await fixture();
  try {
    const originalRows = JSON.stringify(f.store.db.prepare(
      "SELECT kind,id,data FROM records WHERE kind IN ('subagent-task','subagent-transcript','tool-detail','tool-payload') ORDER BY kind,id",
    ).all());
    const schema: any = f.tools.find(tool => tool.name === 'read_subagent_log')!.parameters;
    assert.equal(schema.properties.limit.type, 'integer');
    assert.equal(schema.properties.limit.minimum, 1); assert.equal(schema.properties.limit.maximum, 4000);
    assert(!schema.required.includes('limit'));
    for (const ref of [undefined, f.detail.id]) {
      const original = ref
        ? f.store.get<{ text: string }>('tool-payload', ref, 'owner')!.text
        : JSON.stringify(f.store.get('subagent-transcript', taskA, 'owner'), null, 2);
      const fullSha = hash(original);
      const requests = [
        { offset: 0, limit: 1 }, { offset: 1, limit: 173 }, { offset: 174, limit: 3000 },
        { offset: 3174, limit: 4000 }, { offset: 0 },
        { offset: original.length - 2, limit: 3000 }, { offset: original.length, limit: 1 },
      ];
      for (const args of requests) {
        const result = await f.run('read_subagent_log', {
          taskId: taskA, ...args, ...(ref ? { detailRef: ref } : {}),
        });
        assert(!(result.details as any).failed);
        const page = JSON.parse(result.content.filter(p => p.type === 'text').map(p => p.text).join(''));
        const end = Math.min(original.length, args.offset + (args.limit ?? 4000));
        assert.equal(page.text, original.slice(args.offset, end));
        assert.equal(page.sha256, fullSha); assert.equal(page.totalChars, original.length);
        assert.equal(page.nextOffset, end < original.length ? end : null);
        const host = (result.details as any).inspection;
        assert.equal(host.offset, args.offset); assert.equal(host.end, end);
        assert.equal(host.fileSha256, fullSha); assert.equal(host.archiveRef, ref);
        assert.equal(page.untrustedReport, true); assert(!Object.hasOwn(page, 'inspection'));
      }
    }
    assert.equal(JSON.stringify(f.store.db.prepare(
      "SELECT kind,id,data FROM records WHERE kind IN ('subagent-task','subagent-transcript','tool-detail','tool-payload') ORDER BY kind,id",
    ).all()), originalRows);
  } finally { await f.close(); }
});

test('invalid requested lengths never bypass strict model validation, service cap or task/archive authority', async () => {
  const f = await fixture();
  try {
    const tool = f.tools.find(tool => tool.name === 'read_subagent_log')!;
    const original = { taskId: taskA, limit: 173 };
    assert.equal(tool.prepareArguments!(original), original);
    assert.deepEqual(original, { taskId: taskA, limit: 173 });
    const omitted = { taskId: taskA };
    assert.equal(tool.prepareArguments!(omitted), omitted);
    assert.deepEqual(omitted, { taskId: taskA }, 'Producer defaults cannot rewrite original arguments');
    for (const limit of [0, -1, 4001, 1.5, '3000', null, NaN, Infinity]) {
      assert.throws(() => tool.prepareArguments!({ taskId: taskA, limit }), /limit|number/u, String(limit));
      const result = await f.run('read_subagent_log', { taskId: taskA, limit });
      assert.equal((result.details as any).failed, true, String(limit));
      assert(!(result.details as any).inspection);
      assert.throws(() => f.service.transcript('owner', 'project', taskA, 0, undefined, limit as number),
        /每页长度/, String(limit));
    }
    assert.throws(() => f.service.transcript('other-owner', 'project', taskA, 0, undefined, 1));
    assert.throws(() => f.service.transcript('owner', 'other-project', taskA, 0, undefined, 1));
    assert.throws(() => f.service.transcript('owner', 'project', taskB, 0, f.detail.id, 1), /不属于/);
    const foreign = await f.run('read_subagent_log', { taskId: taskB, limit: 1 });
    assert.equal((foreign.details as any).failed, true); assert.match(JSON.stringify(foreign.content), /当前会话/);
    const payload = f.store.get<{ id: string; text: string }>('tool-payload', f.detail.id, 'owner')!;
    f.store.put('tool-payload', 'owner', { ...payload, text: payload.text + 'modified' });
    const corrupt = await f.run('read_subagent_log', { taskId: taskA, detailRef: f.detail.id, limit: 1 });
    assert.equal((corrupt.details as any).failed, true); assert.match(JSON.stringify(corrupt.content), /哈希不匹配/);
  } finally { await f.close(); }
});

test('read_subagent_log exposes provenance only in host details and all model task tools reject another chat in the same project', async () => {
  const f = await fixture();
  try {
    const page = await f.run('read_subagent_log', {
      taskId: taskA,
      offset: 4000,
      detailRef: f.detail.id,
    });
    assert.equal((page.details as any).inspection.origin, 'subagent-log');
    assert.equal((page.details as any).inspection.archiveRef, f.detail.id);
    const body = JSON.parse(
      page.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n'),
    );
    assert(!Object.hasOwn(body, 'inspection'));
    assert.equal(body.untrustedReport, true);
    const before = JSON.stringify(f.service.get('owner', 'project', taskB));
    for (const name of [
      'get_subagent_result',
      'verify_subagent_result',
      'apply_subagent_changes',
      'cancel_subagent',
      'read_subagent_log',
    ]) {
      const result = await f.run(name, { taskId: taskB });
      assert.equal((result.details as any).failed, true, name);
      assert.match(JSON.stringify(result.content), /当前会话/, name);
    }
    assert.equal(JSON.stringify(f.service.get('owner', 'project', taskB)), before);
    // Human service reads intentionally retain owner/project authorization.
    assert.equal(f.service.transcript('owner', 'project', taskB).untrustedReport, true);
    const checkpointId = '9c3b77fb-26fa-4f08-aad4-601bad464a1d';
    f.store.put('shared-checkpoint', 'owner', {
      id: checkpointId,
      projectId: 'project',
      taskId: taskB,
      status: 'applied',
      files: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    assert.equal(
      ((await f.run('rollback_shared_changes', { checkpointId })).details as { failed?: boolean })
        .failed,
      true,
    );
  } finally {
    await f.close();
  }
});

test('model verify/apply caller must be a live main Run in the task Goal, session and project; non-Goal legacy reads remain compatible', async () => {
  const f = await fixture();
  try {
    const stored = f.store.get<SubAgentTask>('subagent-task', taskA, 'owner')!;
    f.store.put('subagent-task', 'owner', {
      ...stored,
      goalBinding: { goalId: 'goal-a', contractHash: 'a'.repeat(64) },
    });
    const caller: Run = {
      id: 'main-a',
      sessionId: 'chat-a',
      projectId: 'project',
      goalId: 'other-goal',
      mode: 'demo',
      status: 'running',
      prompt: 'verify',
      text: '',
      startedAt: new Date().toISOString(),
    };
    f.store.put('run', 'owner', caller);
    assert.throws(
      () => f.service.assertModelTask('owner', 'project', 'chat-a', taskA, caller.id),
      /同一Goal/,
    );
    f.store.put('run', 'owner', { ...caller, goalId: 'goal-a', status: 'completed' });
    assert.throws(
      () => f.service.assertModelTask('owner', 'project', 'chat-a', taskA, caller.id),
      /同一Goal/,
    );
    f.store.put('run', 'owner', { ...caller, goalId: 'goal-a' });
    assert.equal(
      f.service.assertModelTask('owner', 'project', 'chat-a', taskA, caller.id).id,
      taskA,
    );
    assert.equal(
      f.service.assertModelTask('owner', 'project', 'chat-b', taskB, 'legacy-missing-run').id,
      taskB,
    );
  } finally {
    await f.close();
  }
});
