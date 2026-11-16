import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentMessage, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import type { Project } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import {
  ToolContextArchive,
  TOOL_CONTEXT_LIMITS,
  summarizeToolOutput,
} from '../apps/agent/tool-context.ts';
import { privateChangePageBinding, inspectionSchema } from '../apps/agent/read-coverage.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const text = (value: Pick<AgentToolResult<unknown>, 'content'>) =>
  value.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
const stamp = Date.parse('2026-11-04T12:00:00Z');
function assistant(call: ToolCall): AssistantMessage {
  return {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'fixture',
    model: 'unbilled',
    timestamp: stamp,
    content: [call],
    stopReason: 'toolUse',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}
async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lm-private-reference-context-'))),
    store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const owner = 'private-owner',
    session = randomUUID(),
    taskId = randomUUID(),
    projects = new ProjectService(store, dir);
  const main = await projects.create(owner, {
    name: 'Private diff archive',
    description: '',
    engine: 'Web',
  });
  await mkdir(join(main.root, 'src'));
  const original = Array.from(
    { length: 200 },
    (_, n) => `export const value_${n} = "原文 ${n}";\n`,
  ).join('');
  const updated = original.replaceAll('原文', '修改后的中文和引号');
  await writeFile(join(main.root, 'src/render.js'), original);
  const base = await snapshotEngineProject(main.root, false, false);
  const branchRoot = join(dir, 'collaboration', owner, taskId, 'project');
  await mkdir(join(branchRoot, '..'), { recursive: true });
  await cp(main.root, branchRoot, { recursive: true });
  await writeFile(join(branchRoot, 'src/render.js'), updated);
  store.put<Project & { internalTaskId: string }>('project', owner, {
    ...main,
    id: taskId,
    internalTaskId: taskId,
    ...(await projects.identity(branchRoot)),
  });
  const branch = await snapshotEngineProject(branchRoot, false, false),
    file = branch.files.find((file) => file.path === 'src/render.js')!;
  const task: SubAgentTask & { ownerId: string; branchProjectId: string } = {
    id: taskId,
    ownerId: owner,
    branchProjectId: taskId,
    parentRunId: randomUUID(),
    sessionId: session,
    projectId: main.id,
    window: 1,
    role: {
      id: 'framework',
      name: 'Framework',
      kind: 'implementer',
      capabilities: ['project'],
      writePaths: ['src/'],
    },
    goalBinding: { goalId: randomUUID(), contractHash: sha('canonical') },
    objective: 'Review the original independent private renderer.',
    acceptance: 'Main must integrate and test.',
    writePaths: ['src/'],
    dependsOn: [],
    maxTurns: 4,
    turns: 20,
    status: 'reported',
    summary: 'Not an acceptance proof.',
    leases: [],
    baseSha256: base.sha256,
    branchSha256: branch.sha256,
    changes: [
      {
        path: 'src/render.js',
        before: base.files.find((file) => file.path === 'src/render.js')!.sha256,
        after: file.sha256,
      },
    ],
    createdAt: new Date(stamp).toISOString(),
    updatedAt: new Date(stamp).toISOString(),
  };
  store.put('subagent-task', owner, task);
  store.put('subagent-base', owner, { id: taskId, snapshot: base });
  const changes = new SubagentChangesService({
    store,
    dataDir: dir,
    projects,
    executor: {
      file: async (root, write, operation) => {
        assert.equal(write, false);
        assert.equal(operation, 'fingerprint_project');
        return (await snapshotEngineProject(root, false, false)) as any;
      },
    },
  });
  const scope = { ownerId: owner, projectId: main.id, sessionId: session, runId: randomUUID() },
    archive = new ToolContextArchive(store);
  return { dir, store, main, task, scope, archive, changes, updated, original };
}

test('actual private diff pages retain every delivered character, original SHA/ref and source bindings in normalized Main context', async (t) => {
  const f = await fixture(t),
    args = {
      taskId: f.task.id,
      path: 'src/render.js',
      view: 'diff' as const,
      offset: 0,
      limit: 4000,
    };
  const page = await f.changes.review({
    ownerId: f.scope.ownerId,
    projectId: f.main.id,
    sessionId: f.scope.sessionId,
    ...args,
  });
  assert(page.inspection);
  assert.equal(page.text.length, 4000);
  const { inspection, ...visible } = page,
    call: ToolCall = {
      type: 'toolCall',
      id: 'actual-private-page',
      name: 'read_subagent_changes',
      arguments: args,
    };
  const result: AgentToolResult<unknown> = {
    content: [{ type: 'text', text: JSON.stringify(visible) }],
    details: { inspection },
  };
  const raw = JSON.stringify({ arguments: args, result, isError: false }, null, 2);
  const detail = f.archive.save(f.scope, call, result, false, new Date(stamp).toISOString());
  assert.equal(detail.exactPage, true);
  assert(detail.summary.includes(page.text));
  for (const value of [page.ref, page.sha256, page.privateSourceSha256, page.mainSourceSha256])
    assert(detail.summary.includes(value));
  assert(detail.summary.includes('不是主工程当前源码'));
  assert(detail.summary.includes('reference_only="true"'));
  assert(detail.summary.length <= TOOL_CONTEXT_LIMITS.page + 1600);
  assert.equal(
    f.store.get<{ text: string }>('tool-payload', detail.id, f.scope.ownerId)!.text,
    raw,
  );
  assert.equal(detail.sha256, sha(raw));
  const tool: ToolResultMessage = {
    role: 'toolResult',
    toolCallId: call.id,
    toolName: call.name,
    content: result.content,
    details: JSON.parse(JSON.stringify({ inspection })),
    isError: false,
    timestamp: stamp,
  };
  const projected = f.archive.normalize(
    [
      { role: 'user', content: 'Read this private source as reference.', timestamp: stamp },
      assistant(call),
      tool,
    ],
    f.scope,
    new Set([f.scope.runId]),
  );
  assert(
    projected.some((message) => message.role === 'toolResult' && text(message).includes(page.text)),
  );
  assert.equal(
    inspectionSchema.safeParse(inspection).success,
    false,
    'private origin is deliberately not GoalFileInspection',
  );
  const readback = await f.archive
    .reader(f.scope, new Set([f.scope.runId]))
    .execute(
      'readback',
      { ref: detail.id, query: 'value_10', limit: 4000 },
      new AbortController().signal,
    );
  assert(text(readback).includes('value_10'));
  assert.equal((readback.details as any).inspection, undefined);
  assert.equal((readback.details as any).referenceOnly, true);
  assert.equal(await readFile(join(f.main.root, 'src/render.js'), 'utf8'), f.original);
});

test('changing args, task, caller scope, view ref, private source or page SHA never promotes a private result to an exact bound page', async (t) => {
  const f = await fixture(t),
    args = {
      taskId: f.task.id,
      path: 'src/render.js',
      view: 'after' as const,
      offset: 0,
      limit: 4000,
    };
  const page = await f.changes.review({
    ownerId: f.scope.ownerId,
    projectId: f.main.id,
    sessionId: f.scope.sessionId,
    ...args,
  });
  const { inspection, ...visible } = page;
  const variants = [
    { args: { ...args, taskId: randomUUID() } },
    { args: { ...args, path: 'src/other.js' } },
    { args: { ...args, offset: 1 } },
    { scope: { ...f.scope, ownerId: 'foreign-owner' } },
    { scope: { ...f.scope, sessionId: randomUUID() } },
    {
      visible: { ...visible, ref: 'a'.repeat(64) },
      inspection: { ...inspection, archiveRef: 'a'.repeat(64) },
    },
    {
      visible: { ...visible, privateSourceSha256: 'b'.repeat(64) },
      inspection: { ...inspection, sourceSha256: 'b'.repeat(64) },
    },
    {
      visible: { ...visible, sha256: 'c'.repeat(64) },
      inspection: { ...inspection, fileSha256: 'c'.repeat(64) },
    },
    { visible: { ...visible, referenceOnly: false } },
    { visible: { ...visible, status: 'not_final' } },
  ];
  for (const [index, variant] of variants.entries()) {
    const request = 'args' in variant ? variant.args : args,
      scope = ('scope' in variant ? variant.scope : undefined) ?? f.scope;
    const output = {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify('visible' in variant ? variant.visible : visible),
        },
      ],
      details: { inspection: 'inspection' in variant ? variant.inspection : inspection },
    };
    const detail = f.archive.save(
      scope,
      { id: 'bad-' + index, name: 'read_subagent_changes', arguments: request },
      output,
      false,
      new Date(stamp + index).toISOString(),
    );
    assert.equal(detail.exactPage, false, 'variant ' + index);
    assert(!detail.summary.includes('<private_subagent_source'));
    assert(
      f.store.get('tool-payload', detail.id, scope.ownerId),
      'raw rejected binding is still archived',
    );
  }
  assert.equal(
    privateChangePageBinding(visible, { ...args, path: '../../outside' }, inspection, f.scope),
    undefined,
  );
});

test('private memory/diff archive readback remains reference-only; actual project archives keep their exact inspection metadata', async (t) => {
  const f = await fixture(t);
  for (const name of [
    'read_subagent_memory',
    'update_subagent_memory',
    'read_subagent_changes',
    'record_subagent_disposition',
    'read_file',
  ]) {
    const call = { id: 'archive-' + name, name, arguments: {} },
      result = {
        content: [{ type: 'text' as const, text: 'EXACT_PRIVATE_OR_PROJECT_DATA' }],
        details: {},
      };
    const detail = f.archive.save(f.scope, call, result, false, new Date(stamp).toISOString());
    const read = await f.archive
      .reader(f.scope, new Set([f.scope.runId]))
      .execute('read-' + name, { ref: detail.id, limit: 4000 }, new AbortController().signal);
    assert(text(read).includes('EXACT_PRIVATE_OR_PROJECT_DATA'));
    if (name === 'read_file') assert.equal((read.details as any).inspection.origin, 'tool-archive');
    else {
      assert.equal((read.details as any).inspection, undefined);
      assert.equal((read.details as any).private, true);
    }
  }
});

test('eight media history rows retain names/status/job and asset IDs plus the full cursor/snapshot, while raw errors remain archived', async (t) => {
  const f = await fixture(t),
    jobs = Array.from({ length: 8 }, (_, index) => ({
      jobId: randomUUID(),
      name: `第${index + 1}个角色素材` + ' 名称'.repeat(20),
      kind: index % 2 ? 'video' : 'image',
      status: index === 7 ? 'unknown' : 'completed',
      assetId: randomUUID(),
      error: 'PRIVATE_FULL_RAW_ERROR_' + index + ' '.repeat(2000),
    }));
  const cursor = 'opaque-next-cursor-' + 'c'.repeat(900),
    page = {
      source: 'existing-ark-generation-tasks',
      total: 8,
      totalMeaning: 'visible_jobs_on_this_page',
      coverage: 'goal-filtered-project-history-page',
      complete: false,
      nextCursor: cursor,
      snapshotRowid: 456,
      snapshot: { id: 'server-snapshot-proof' },
      observedAt: '2026-11-04T12:00:00.000Z',
      jobs,
    };
  const source = JSON.stringify(page),
    detail = f.archive.save(
      f.scope,
      { id: 'media-page', name: 'get_media_job', arguments: {} },
      { content: [{ type: 'text', text: source }], details: {} },
      false,
      new Date(stamp).toISOString(),
    );
  assert.equal(detail.exactPage, true);
  assert(detail.summary.length <= TOOL_CONTEXT_LIMITS.page + 800);
  for (const job of jobs)
    for (const value of [job.jobId, job.name, job.status, job.assetId])
      assert(detail.summary.includes(value));
  for (const value of [
    cursor,
    '"complete":false',
    '"snapshotRowid":456',
    'server-snapshot-proof',
    '"displayedJobs":8',
    '"archivedJobs":0',
  ])
    assert(detail.summary.includes(value));
  assert(detail.summary.includes('imported'));
  assert(detail.summary.includes('QA'));
  assert(detail.summary.includes('displayed'));
  assert(!detail.summary.includes('PRIVATE_FULL_RAW_ERROR_7'));
  const raw = f.store.get<{ text: string }>('tool-payload', detail.id, f.scope.ownerId)!;
  assert(raw.text.includes('PRIVATE_FULL_RAW_ERROR_7'));
  assert.equal(detail.sha256, sha(raw.text));
  const bounded = summarizeToolOutput('get_media_job', source, false);
  assert(bounded.length <= TOOL_CONTEXT_LIMITS.result - 220);
  assert(bounded.includes(cursor));
  assert(
    bounded.includes('archivedJobs'),
    'a smaller summary must disclose omitted rows, not silently sample three',
  );
});

test('larger explicit media pages report omitted display rows honestly without losing backend completion or pagination metadata', async (t) => {
  const f = await fixture(t),
    page = {
      source: 'existing-ark-generation-tasks',
      total: 100,
      coverage: 'goal-filtered-project-history-page',
      complete: true,
      nextCursor: null,
      snapshotRowid: 789,
      jobs: Array.from({ length: 100 }, (_, index) => ({
        jobId: randomUUID(),
        name: 'long-original-name-' + index + 'x'.repeat(90),
        status: 'completed',
        assetId: randomUUID(),
      })),
    };
  const detail = f.archive.save(
    f.scope,
    { id: 'large-media', name: 'get_media_job', arguments: { limit: 100 } },
    { content: [{ type: 'text', text: JSON.stringify(page) }], details: {} },
    false,
    new Date(stamp).toISOString(),
  );
  const metadata = JSON.parse(detail.summary.split('\n')[0]);
  assert.equal(metadata.complete, true);
  assert.equal(metadata.nextCursor, null);
  assert.equal(metadata.snapshotRowid, 789);
  assert(metadata.displayedJobs > 3);
  assert(metadata.archivedJobs > 0);
  assert.equal(metadata.displayedJobs + metadata.archivedJobs, 100);
  assert.equal(metadata.jobs.length, metadata.displayedJobs);
  assert(detail.summary.includes('完整归档'));
  assert(
    f.store
      .get<{ text: string }>('tool-payload', detail.id, f.scope.ownerId)!
      .text.includes(page.jobs[99].jobId),
  );
});
