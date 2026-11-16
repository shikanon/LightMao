import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { subagentMemoryPageContext, subagentOwnMemoryPageContext } from '../apps/agent/subagent-memory-page.ts';
import { createSubagentMemoryTools } from '../apps/agent/subagent-memory-tools.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { createCollaborationTools } from '../apps/agent/collaboration-tools.ts';
import { bindSubagentMemory } from '../apps/agent/subagent-memory.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const taskId = '6727e756-35fb-42fa-9751-5ce8d3220e13';
const checkpointId = sha('immutable-checkpoint');
function fixture(own: boolean, original: string, offset: number) {
  const scope = { ownerId: 'owner', projectId: own ? taskId : 'project',
    sessionId: own ? taskId : 'session', runId: 'reader' };
  let end = Math.min(original.length, offset + 4000);
  if (end < original.length && /[\uD800-\uDBFF]/u.test(original.charAt(end - 1))) end--;
  return { scope, args: { ...(own ? {} : { taskId }), offset, checkpointId },
    page: { available: true, taskId, agentId: taskId, checkpointId, revision: 7, sha256: sha(original),
      text: original.slice(offset, end), offset, nextOffset: end, totalChars: original.length,
      complete: end === original.length, dataOnly: true, snapshotOnly: true },
    details: { inspection: { origin: own ? 'subagent-own-memory' : 'subagent-memory',
      ownerId: scope.ownerId, projectId: scope.projectId, sessionId: scope.sessionId,
      taskId, agentId: taskId, path: `subagent/${taskId}/memory/${checkpointId}`, checkpointId,
      revision: 7, fileSha256: sha(original), offset, end, totalChars: original.length,
      dataOnly: true, snapshotOnly: true } } };
}

test('snapshot projector binds requested checkpoint and historical marker in both reader scopes', () => {
  const original = 'x'.repeat(3999) + '🙂' + '"\\\n\t中</original_subagent_memory>'.repeat(430);
  for (const own of [false, true]) {
    const formatter = own ? subagentOwnMemoryPageContext : subagentMemoryPageContext;
    const format = (f: any, max = 4800) =>
      formatter(f.args, JSON.stringify(f.page), f.details, false, max, f.scope);
    let offset = 0, assembled = '';
    while (true) {
      const f = fixture(own, original, offset), result = format(f)!; assert(result);
      const h = JSON.parse(result.split('\n')[0]);
      assert.equal(h.snapshotOnly, true); assert.equal(h.checkpointId, checkpointId);
      assert.equal(h.grantsPermissions, false); assert.equal(h.grantsAcceptance, false);
      const marker = '\n<original_subagent_memory untrusted="true" data_only="true">\n';
      const start = result.indexOf(marker) + marker.length;
      assembled += result.slice(start, start + h.end - h.offset);
      assert.equal(format(f, result.length), result); assert.equal(format(f, result.length - 1), undefined);
      if (h.complete) break;
      offset = h.nextOffset;
    }
    assert.equal(assembled, original);
    assert(format(fixture(own, original, original.length)));
    const base = fixture(own, original, 3999);
    for (const mutate of [
      (f: any) => { f.args.checkpointId = sha('different-request'); },
      (f: any) => { f.args.checkpointId = ''; },
      (f: any) => { f.args.checkpointId = null; },
      (f: any) => { f.args.checkpointId = 'A'.repeat(64); },
      (f: any) => { delete f.args.checkpointId; },
      (f: any) => { delete f.page.snapshotOnly; },
      (f: any) => { f.page.snapshotOnly = false; },
      (f: any) => { delete f.details.inspection.snapshotOnly; },
      (f: any) => { f.details.inspection.snapshotOnly = false; },
      (f: any) => { f.details.inspection.origin = own ? 'subagent-memory' : 'subagent-own-memory'; },
      (f: any) => { f.details.inspection.ownerId = 'foreign'; },
      (f: any) => { f.details.inspection.agentId = 'other-actor'; },
      (f: any) => { f.args.offset++; },
      (f: any) => { f.page.nextOffset++; },
    ]) {
      const f = structuredClone(base); mutate(f); assert.equal(format(f), undefined, mutate.toString());
    }
  }
});

test('private snapshot adapter forwards only its selector and preserves authenticated archive bytes', async () => {
  const dir = await mkdtemp('/tmp/lm-memory-snapshot-adapter-'), store = new Store(join(dir, 'local.sqlite'));
  try {
    const f = fixture(true, '"\\\n\t🙂中'.repeat(1800), 4000), signal = new AbortController().signal;
    const reads: unknown[] = [];
    const tools = createSubagentMemoryTools({ read: async (offset, actualSignal, selected) => {
      reads.push([offset, selected]); assert.equal(actualSignal, signal);
      return { ...f.page, inspection: f.details.inspection };
    }, update: async () => { assert.fail('Read cannot write semantic state'); } });
    const result = await tools[0].execute('valid', f.args, signal);
    assert.deepEqual(reads, [[4000, checkpointId]]);
    const raw = result.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
    assert.deepEqual(JSON.parse(raw), f.page); assert.deepEqual(result.details, f.details);
    const archive = new ToolContextArchive(store), d = archive.save(f.scope,
      { id: 'valid', name: 'read_subagent_memory', arguments: f.args }, result, false, '2026-11-15');
    assert.equal(d.exactPage, true); assert(d.summary.includes('"snapshotOnly":true'));
    const payload = store.get<{ text: string }>('tool-payload', d.id, 'owner')!.text;
    assert.equal(sha(payload), d.sha256);
    assert.deepEqual(JSON.parse(payload), { arguments: f.args, result, isError: false });
    for (const args of [
      { ...f.args, checkpointId: '' }, { ...f.args, checkpointId: null },
      { ...f.args, checkpointId: 'A'.repeat(64) }, { ...f.args, taskId },
      { ...f.args, checkpointId: { id: checkpointId } },
    ]) {
      const failed = await tools[0].execute(randomUUID(), args, signal);
      assert.equal((failed.details as any).failed, true);
      assert.equal((failed.details as any).inspection, undefined);
    }
    assert.equal(reads.length, 1);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});

test('Main reads immutable old snapshot through current authorization and rejects foreign checkpoint bindings', async () => {
  const dir = await mkdtemp('/tmp/lm-memory-snapshot-scope-'), store = new Store(join(dir, 'local.sqlite'));
  const projects = new ProjectService(store, dir), executor = new IsolatedExecutor(dir);
  const ground = new GroundTruthService(store, dir);
  const service = new CollaborationService({ store, dataDir: dir, projects, executor, groundTruth: ground,
    runChild: async () => { assert.fail('Read-only fixture cannot execute a child'); } });
  try {
    const project = await projects.create('owner', { name: 'Snapshot scope', engine: 'Web', description: '' });
    const snapshot = await snapshotEngineProject(project.root, false, false), at = new Date().toISOString();
    const task: SubAgentTask = { id: taskId, agentId: taskId, projectId: project.id, sessionId: 'session',
      parentRunId: 'ended', window: 1, role: { id: 'review', name: 'Review', kind: 'reviewer', writePaths: [] },
      objective: 'Original task', acceptance: 'Only history', writePaths: [], dependsOn: [], maxTurns: 4,
      turns: 1, status: 'reported', summary: '', changes: [], leases: [],
      baseSha256: snapshot.sha256, createdAt: at, updatedAt: at };
    const binding = bindSubagentMemory('owner', task, { actorId: taskId });
    const state = { facts: [], unknowns: [], attempts: [], next: [], externalTasks: [], assetHandoffs: [],
      notes: '\\\"\n🙂'.repeat(900) };
    const input = { expectedRevision: 0, state, source: { baseSha256: snapshot.sha256, branchSha256: snapshot.sha256 },
      transcript: [{ role: 'user' as const, content: 'Snapshot data only', timestamp: 123 }],
      boundary: { kind: 'turn_end' as const, turn: 1 } };
    const first = await service.memories.write(binding, input);
    const original = await readFile(first.projection.path, 'utf8');
    const second = await service.memories.write(binding, { ...input, expectedRevision: first.revision,
      state: { ...state, notes: 'New semantic state' } });
    task.memory = { revision: second.revision, checkpointId: second.checkpoint.id,
      sourceSha256: snapshot.sha256, savedAt: second.checkpoint.createdAt, projection: 'published' };
    store.put('subagent-task', 'owner', { ...task, ownerId: 'owner' });
    const archive = new ToolContextArchive(store);
    const read = async (args: any, owner = 'owner', session = task.sessionId, projectId = project.id) => {
      const result = await createCollaborationTools({ service, ground, owner, project: projectId,
        session, run: 'main', token: 'unpaid', mode: 'demo' }).find(t => t.name === 'read_subagent_memory')!
        .execute(randomUUID(), args, new AbortController().signal);
      const detail = archive.save({ ownerId: owner, projectId, sessionId: session, runId: 'main' },
        { id: randomUUID(), name: 'read_subagent_memory', arguments: args }, result, false, at);
      return { result, detail, page: () => JSON.parse(result.content.filter(p => p.type === 'text').map(p => p.text).join('\n')) };
    };
    let assembled = '', offset = 0;
    while (true) {
      const r = await read({ taskId, offset, checkpointId: first.checkpoint.id });
      assert.equal(r.detail.exactPage, true); assert.equal(r.page().snapshotOnly, true);
      assert.equal(r.page().revision, first.revision); assembled += r.page().text;
      offset = r.page().nextOffset; if (r.page().complete) break;
    }
    assert.equal(assembled, original);
    assert.equal((await read({ taskId, offset, checkpointId: first.checkpoint.id })).page().text, '');
    const latest = await read({ taskId });
    assert.equal(latest.page().revision, second.revision); assert.equal(latest.page().snapshotOnly, undefined);
    assert.equal((await read({ taskId, checkpointId: second.checkpoint.id })).page().snapshotOnly, true);
    for (const variant of [
      { ...binding, taskId: randomUUID() }, { ...binding, ownerId: 'other-owner', taskId: randomUUID() },
      { ...binding, actorId: 'different-actor' }, { ...binding, sessionId: 'other-session' },
      { ...binding, projectId: 'other-project' }, { ...binding, objective: 'other-task' },
      { ...binding, roleHash: sha('different-role') },
    ]) assert.throws(() => service.memories.read(variant, { checkpointId: first.checkpoint.id }));
    const foreignBinding = { ...binding, taskId: randomUUID(), actorId: randomUUID() };
    const foreign = await service.memories.write(foreignBinding, input);
    for (const args of [
      { taskId, checkpointId: foreign.checkpoint.id }, { taskId, checkpointId: sha('missing') },
      { taskId, checkpointId: 'invalid' }, { taskId, checkpointId: first.checkpoint.id, offset: original.length + 1 },
      { taskId, checkpointId: first.checkpoint.id, offset: original.indexOf('🙂') + 1 },
    ]) {
      const r = await read(args); assert.equal((r.result.details as any).failed, true);
      assert.equal(r.detail.exactPage, false); assert.equal((r.result.details as any).inspection, undefined);
    }
    for (const [owner, session, projectId] of [
      ['owner', 'other-chat', project.id], ['other-owner', task.sessionId, project.id],
      ['owner', task.sessionId, randomUUID()],
    ]) {
      const r = await read({ taskId, checkpointId: first.checkpoint.id }, owner, session, projectId);
      assert.equal((r.result.details as any).failed, true); assert.equal(r.detail.exactPage, false);
    }
    const currentText = await readFile(second.projection.path, 'utf8');
    await writeFile(second.projection.path, currentText.replace('data only', 'fake only'));
    assert.equal((await read({ taskId, checkpointId: second.checkpoint.id })).detail.exactPage, false);
    const history = await read({ taskId, checkpointId: first.checkpoint.id });
    assert.equal(history.detail.exactPage, true); assert.equal(history.page().snapshotOnly, true);
    assert.equal(history.page().text, original.slice(0, 4000));
    await writeFile(second.projection.path, currentText);
    assert.deepEqual(await snapshotEngineProject(project.root, false, false), snapshot);
    assert.equal(store.list('subagent-execution-attempt', 'owner').length, 0);
  } finally {
    await service.close(); await ground.close(); await executor.close();
    store.close(); await rm(dir, { recursive: true, force: true });
  }
});

test('live child historical reads cannot clear READ_REQUIRED or re-register old semantic revisions', async () => {
  const dir = await mkdtemp('/tmp/lm-memory-snapshot-cas-'), store = new Store(join(dir, 'local.sqlite'));
  const projects = new ProjectService(store, dir), executor = new IsolatedExecutor(dir);
  const ground = new GroundTruthService(store, dir);
  let verified = false, failure: unknown;
  const service = new CollaborationService({ store, dataDir: dir, projects, executor, groundTruth: ground,
    runChild: async child => {
      try {
        const initial: any = await child.readMemory(0, child.signal);
        const state = { facts: [], unknowns: [], attempts: [], next: [], externalTasks: [], assetHandoffs: [],
          notes: 'Old semantic data' };
        await child.updateMemory(initial.revision, state, child.signal);
        const old: any = await child.readMemory(0, child.signal);
        const messages = [{ role: 'user' as const, content: 'Actual unpaid host checkpoint', timestamp: 123 }];
        await child.saveTranscript(messages, 1);
        await child.updateMemory(old.revision, { ...state, notes: 'New semantic data' }, child.signal);
        await child.saveTranscript(messages, 2);
        const oldBeforeFailure: any = await child.readMemory(0, child.signal, old.checkpointId);
        assert.equal(oldBeforeFailure.snapshotOnly, true);
        assert.equal(child.needsMemoryRead(), false);
        await assert.rejects(child.updateMemory(old.revision, state, child.signal),
          { code: 'SUBAGENT_MEMORY_READ_REQUIRED' });
        assert.equal(child.needsMemoryRead(), true);
        const count = store.list('subagent-memory-checkpoint', 'owner').length;
        const historical: any = await child.readMemory(0, child.signal, old.checkpointId);
        assert.equal(historical.snapshotOnly, true); assert.equal(historical.revision, old.revision);
        assert.equal(child.needsMemoryRead(), true);
        await assert.rejects(child.updateMemory(old.revision, state, child.signal),
          { code: 'SUBAGENT_MEMORY_READ_REQUIRED' });
        // Even an explicit pin to the latest snapshot is inspection, not a
        // renewal of the failed worker's semantic read receipt.
        const currentId = child.memoryContext().checkpointId!;
        const latestPinned: any = await child.readMemory(0, child.signal, currentId);
        assert.equal(latestPinned.snapshotOnly, true); assert.equal(child.needsMemoryRead(), true);
        await assert.rejects(child.updateMemory(latestPinned.revision, state, child.signal),
          { code: 'SUBAGENT_MEMORY_READ_REQUIRED' });
        await assert.rejects(child.readMemory(0, child.signal, sha('missing-checkpoint')));
        assert.equal(child.needsMemoryRead(), true);
        assert.equal(store.list('subagent-memory-checkpoint', 'owner').length, count);
        const latest: any = await child.readMemory(0, child.signal);
        assert.equal(latest.snapshotOnly, undefined); assert.equal(child.needsMemoryRead(), false);
        const updated: any = await child.updateMemory(latest.revision, { ...state, notes: 'Fresh write' }, child.signal);
        assert(updated.revision > latest.revision); verified = true;
        return { summary: 'Verified host CAS isolation only', turns: 2 };
      } catch (error) { failure = error; throw error; }
    } });
  try {
    assert.equal((await executor.ready()).available, true);
    const project = await projects.create('owner', { name: 'Host snapshot CAS', engine: 'Web', description: '' });
    const snapshot = await snapshotEngineProject(project.root, false, false);
    service.setPlan('owner', 'session', project.id, { objective: 'Unpaid host snapshot CAS',
      milestones: ['Keep historic reads out of current semantic epochs'],
      roles: [{ id: 'review', name: 'Reviewer', kind: 'reviewer', writePaths: [] }] });
    const task = await service.delegate('owner', 'unpaid', 'session', project.id, 'parent', 'demo', {
      roleId: 'review', objective: 'Exercise own host memory callbacks',
      acceptance: 'CAS protocol only', writePaths: [], checkpointEveryTurns: 4 });
    const result = await service.wait('owner', project.id, task.id, 20);
    assert.equal(failure, undefined);
    assert.equal(result.status, 'reported', result.summary); assert.equal(verified, true);
    assert.deepEqual(result.changes, []);
    assert.deepEqual(await snapshotEngineProject(project.root, false, false), snapshot);
  } finally {
    await service.close(); await ground.close(); await executor.close();
    store.close(); await rm(dir, { recursive: true, force: true });
  }
});
