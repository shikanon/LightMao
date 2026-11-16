import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { createCollaborationTools } from '../apps/agent/collaboration-tools.ts';
import { bindSubagentMemory } from '../apps/agent/subagent-memory.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
test('Main memory receipts follow real checkpoint bytes and remain private across session, project, owner and file-integrity failures', async () => {
  const dir = await mkdtemp('/tmp/lm-memory-main-boundary-'), store = new Store(join(dir, 'local.sqlite'));
  const projects = new ProjectService(store, dir), executor = new IsolatedExecutor(dir);
  const ground = new GroundTruthService(store, dir);
  let childCalls = 0;
  const service = new CollaborationService({ store, dataDir: dir, projects, executor, groundTruth: ground,
    runChild: async () => { childCalls++; throw Error('No worker may execute in the read boundary fixture'); } });
  try {
    const project = await projects.create('owner', { name: 'Memory scope', engine: 'Web', description: '' });
    const snapshot = await snapshotEngineProject(project.root, false, false);
    const at = new Date().toISOString(), id = randomUUID();
    const task: SubAgentTask = { id, agentId: id, projectId: project.id, sessionId: 'session', parentRunId: 'ended-parent',
      window: 1, role: { id: 'review', name: 'Ended review', kind: 'reviewer', writePaths: [] },
      objective: 'Read saved private task data', acceptance: 'Current verification remains necessary',
      writePaths: [], dependsOn: [], maxTurns: 4, turns: 1, status: 'reported', summary: 'Data only',
      changes: [], leases: [], baseSha256: snapshot.sha256, branchSha256: snapshot.sha256,
      createdAt: at, updatedAt: at };
    const receipt = await service.memories.write(bindSubagentMemory('owner', task, { actorId: id }), {
      expectedRevision: 0, state: { facts: [], unknowns: [], attempts: [], next: [], externalTasks: [], assetHandoffs: [],
        notes: '\\\"\n🙂'.repeat(1100), hostProgress: { hidden: 'HOST_ONLY_READ_BOUNDARY' } },
      source: { baseSha256: snapshot.sha256, branchSha256: snapshot.sha256 },
      transcript: [{ role: 'user', content: 'Saved input', timestamp: 123 }],
      boundary: { kind: 'turn_end', turn: 1 },
    });
    task.memory = { revision: receipt.revision, checkpointId: receipt.checkpoint.id,
      sourceSha256: snapshot.sha256, savedAt: receipt.checkpoint.createdAt, projection: 'published' };
    store.put('subagent-task', 'owner', { ...task, ownerId: 'owner' });
    const original = await readFile(receipt.projection.path, 'utf8'), archive = new ToolContextArchive(store);
    const tools = (owner = 'owner', session = task.sessionId, projectId = task.projectId) =>
      createCollaborationTools({ service, ground, owner, project: projectId, session, run: 'main', token: 'unpaid', mode: 'demo' });
    const read = async (args: any, owner = 'owner', session = task.sessionId, projectId = task.projectId) => {
      const result = await tools(owner, session, projectId).find(t => t.name === 'read_subagent_memory')!
        .execute(randomUUID(), args, new AbortController().signal);
      const detail = archive.save({ ownerId: owner, projectId, sessionId: session, runId: 'main' },
        { id: randomUUID(), name: 'read_subagent_memory', arguments: args }, result, false, at);
      return { result, detail };
    };
    const ok = await read({ taskId: id });
    const page = JSON.parse(ok.result.content.filter(p => p.type === 'text').map(p => p.text).join('\n'));
    assert.equal(page.text, original.slice(0, 4000));
    assert.equal(page.sha256, sha(original)); assert.equal(page.checkpointId, receipt.checkpoint.id);
    assert.equal(ok.detail.exactPage, true); assert(!JSON.stringify(page).includes('inspection'));
    const host = (ok.result.details as any).inspection;
    assert.equal(host.ownerId, 'owner'); assert.equal(host.projectId, project.id); assert.equal(host.sessionId, task.sessionId);
    assert.equal(host.fileSha256, sha(original)); assert(!JSON.stringify(page).includes('HOST_ONLY_READ_BOUNDARY'));
    for (const [owner, session, projectId] of [
      ['owner', 'other-chat', project.id], ['other-owner', task.sessionId, project.id],
      ['owner', task.sessionId, randomUUID()],
    ]) {
      const rejected = await read({ taskId: id }, owner, session, projectId);
      assert.equal((rejected.result.details as any).failed, true);
      assert.equal((rejected.result.details as any).inspection, undefined);
      assert.equal(rejected.detail.exactPage, false);
    }
    await writeFile(receipt.projection.path, original.replace('data only', 'fake only'));
    const damaged = await read({ taskId: id });
    assert.equal((damaged.result.details as any).failed, true);
    assert.equal(damaged.detail.exactPage, false); assert(damaged.detail.summary.includes('不一致'));
    await writeFile(receipt.projection.path, original);
    const missingId = randomUUID();
    store.put('subagent-task', 'owner', { ...task, id: missingId, memory: undefined, ownerId: 'owner' });
    const unavailable = await read({ taskId: missingId });
    assert.equal(unavailable.detail.exactPage, false); assert(unavailable.detail.summary.includes('没有独立记忆检查点'));
    assert.deepEqual(await snapshotEngineProject(project.root, false, false), snapshot);
    assert.equal(childCalls, 0);
    assert.equal(store.list('subagent-execution-attempt', 'owner').length, 0);
  } finally {
    await service.close(); await ground.close(); await executor.close();
    store.close(); await rm(dir, { recursive: true, force: true });
  }
});
