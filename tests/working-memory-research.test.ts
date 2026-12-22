import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { ensureArchiveFts } from '../apps/agent/archive-fts.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { createConsultation } from '../apps/agent/general-consultation.ts';
import { sessionHistoryReader } from '../apps/agent/conversation-context.ts';
import { detailMemoryPage, staleMemoryPage } from '../apps/agent/project-memory-page.ts';
import { seedConversation } from './fixtures/conversation.ts';
import { researchObservation } from '../apps/agent/working-memory-research.ts';
import type { ObservationInput } from '../apps/agent/working-memory-types.ts';

const scope = {
  ownerId: randomUUID(),
  projectId: randomUUID(),
  sessionId: randomUUID(),
  runId: randomUUID(),
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const sensitive = 'private-do-not-reveal 关键字 🙂\n';
const result = (text: string, details = {}) => ({
  content: [{ type: 'text' as const, text }],
  details,
});
const observe = (name: string, args: ObservationInput['args'], data: ObservationInput['result']) =>
  researchObservation({ name, args, result: data, scope });

test('native one-shot consultations are historical references only after every role reported', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-consult-memory-'));
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  let calls = 0;
  let contract = 'initial';
  const consult = createConsultation({
    store,
    owner: scope.ownerId,
    project: scope.projectId,
    session: scope.sessionId,
    run: scope.runId,
    target: () => ({ objective: '评审数据', contract }),
    signal: new AbortController().signal,
    authorize: async () => {},
    complete: async () => {
      if (++calls === 4) throw Error('not settled');
      return {
        text: JSON.stringify({ finding: sensitive, nextCheck: 'review', uncertainty: 'tentative' }),
      };
    },
  });
  const args = { question: 'review?', evidence: sensitive, roles: ['planner', 'reviewer'] };
  const completed = await consult.execute('one', args);
  const observation = observe(consult.name, args, completed)!;
  assert.equal(observation.kind, 'research');
  assert.equal(observation.label, '咨询报告');
  assert.doesNotMatch(JSON.stringify(observation), /private-do-not-reveal/);
  assert(!observe(consult.name, { ...args, roles: ['reviewer'] }, completed));
  assert(!observe(consult.name, args, { ...completed, details: { grantsAcceptance: true } }));
  await assert.rejects(consult.execute('retry', args), /重新计费/);
  assert.equal(calls, 2);
  contract = 'new';
  const partial = await consult.execute('two', args);
  assert(!observe(consult.name, args, partial));
  assert.equal(calls, 4);
});

test('native archive, search and history pages preserve the right ranges without retaining queries or text', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-research-'));
  const store = new Store(join(dir, 'archive.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  ensureArchiveFts(store.db);
  const archive = new ToolContextArchive(store);
  const original = sensitive.repeat(16);
  const ref = archive.save(
    scope,
    { id: 'one', name: 'list_files', arguments: {} },
    result(original),
    false,
    new Date().toISOString(),
  ).id;
  const reader = archive.reader(scope);
  const first = await reader.execute('first', { ref, limit: 60 });
  const seen = observe(reader.name, { ref }, first)!;
  assert.deepEqual(seen.range, [0, 60, original.length]);
  const next = observe(
    reader.name,
    { ref, offset: 60 },
    await reader.execute('next', { ref, offset: 60 }),
  )!;
  assert.equal(next.key, seen.key);
  assert.equal(next.version, seen.version);
  assert.deepEqual(next.range, [60, original.length, original.length]);
  assert.equal(observe(reader.name, { ref: '0'.repeat(64) }, first), undefined);
  assert.equal(observe(reader.name, { ref }, { ...first, details: { private: true } }), undefined);
  const args = { ref, view: 'archive' };
  assert.notEqual(observe(reader.name, args, await reader.execute('raw', args))!.key, seen.key);
  const all = observe(reader.name, {}, await reader.execute('all', {}));
  assert(all && !all.range);
  const query = { query: 'private-do-not-reveal' };
  for (const tool of [
    archive.searcher(scope, new Set([scope.runId])),
    archive.archiveSearcher(scope),
  ]) {
    const request = tool.name === 'search_archive' ? query : { ref, ...query };
    const value = observe(tool.name, request, await tool.execute('search', request));
    assert(value && !value.range);
    assert.doesNotMatch(JSON.stringify(value), /private-do-not-reveal/);
  }
  store.put('session', scope.ownerId, {
    id: scope.sessionId,
    projectId: scope.projectId,
    title: 'History',
    messages: [],
    transcript: [],
    status: 'completed',
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const [seed] = seedConversation(store, scope.ownerId, scope.sessionId, 1, 300, sensitive);
  const sessions = new SessionService({
    store,
    key: Buffer.alloc(32, 1),
    normalize: archive.normalize.bind(archive),
    checkRef: () => {},
  });
  const history = sessionHistoryReader(sessions, scope);
  const messageId = seed.user.id;
  const page = await history.execute('msg', { messageId, limit: 60 });
  const originalRead = observe(history.name, { messageId, limit: 60 }, page)!;
  assert.deepEqual(originalRead.range, [0, 60, seed.user.text.length]);
  const historyIndex = observe(history.name, query, await history.execute('index', query))!;
  assert.notEqual(historyIndex.key, originalRead.key);
  assert.doesNotMatch(
    JSON.stringify([seen, next, all, historyIndex, originalRead]),
    /private-do-not-reveal/,
  );
  assert(
    !observe(
      history.name,
      { messageId },
      result(page.content[0].type === 'text' ? page.content[0].text.slice(0, -1) : ''),
    ),
  );
});

test('project memory previews cannot authorize writes or reuse an out-of-date query', () => {
  const id = randomUUID(),
    details = { dataOnly: true, grantsPermissions: false };
  const lookup = (text: string) =>
    result(detailMemoryPage({ bucket: 'memories', note: { id, text } }, {}).text, details);
  const before = observe('project_memory', { id }, lookup(sensitive))!;
  const after = observe('project_memory', { id }, lookup('new value'))!;
  assert.equal(before.key, after.key);
  assert.notEqual(before.version, after.version);
  assert(!observe('project_memory', { id }, result(staleMemoryPage().text, details)));
  assert(!observe('project_memory', { id }, result('{"unchanged":true}', details)));
  assert(!observe('project_memory', { id, version: 'wrong' }, lookup(sensitive)));
  assert(!observe('propose_project_memory', { id }, lookup(sensitive)));
  assert.doesNotMatch(JSON.stringify(before), /private-do-not-reveal/);
});

test('only a settled report from this scope can be reused; status checks and waits stay live', () => {
  const taskId = randomUUID();
  const activity = {
    workerAttached: false,
    merging: false,
    cancellationRequested: false,
    deliveryStopped: false,
  };
  const host = { source: 'local-collaboration-runtime', activity, settlement: { settled: true } };
  const task = {
    id: taskId,
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    summary: sensitive,
    status: 'verified',
    changes: [],
  };
  const read = (overrides = {}, hostFields = {}, args = {}) =>
    observe(
      'get_subagent_result',
      { taskId, ...args },
      result(
        JSON.stringify({ ...task, ...overrides, hostObservation: { ...host, ...hostFields } }),
      ),
    );
  const seen = read()!;
  assert.equal(seen.kind, 'research');
  assert.doesNotMatch(JSON.stringify(seen), /private-do-not-reveal/);
  assert.deepEqual(seen, read({}, { observedAt: new Date().toISOString() }));
  assert.notEqual(seen.version, read({ summary: 'changed' })!.version);
  assert(read({ status: 'merged', changes: [{}] }));
  for (const status of ['reported', 'queued', 'running', 'stale', 'cancelled', 'interrupted'])
    assert(!read({ status }));
  assert(!read({ sessionId: 'another' }));
  assert(!read({}, {}, { waitSeconds: 10 }));
  assert(!read({}, { matchesCurrentGoal: false }));
  assert(!read({}, { activity: { ...activity, workerAttached: true } }));
  assert(!read({}, { settlement: { settled: false } }));
  assert(!read({ changes: [{}] }));
});

test('only owner-bound private pages with immutable identities produce range hints', () => {
  const taskId = randomUUID(),
    checkpointId = sha('checkpoint');
  const base = { taskId, agentId: taskId, offset: 0, totalChars: sensitive.length };
  const receipt = { ...base, fileSha256: sha(sensitive), end: sensitive.length };
  const page = {
    ...base,
    sha256: sha(sensitive),
    text: sensitive,
    nextOffset: sensitive.length,
    complete: true,
    dataOnly: true,
  };
  const fields = { checkpointId, revision: 1, snapshotOnly: true };
  const snapshot = result(JSON.stringify({ ...page, ...fields, available: true }), {
    inspection: {
      ...base,
      ...fields,
      origin: 'subagent-memory',
      ownerId: scope.ownerId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      ...receipt,
      path: `subagent/${taskId}/memory/${checkpointId}`,
      dataOnly: true,
    },
  });
  assert(observe('read_subagent_memory', { taskId, checkpointId }, snapshot));
  assert(!observe('read_subagent_memory', { taskId }, snapshot));
  assert(!observe('read_subagent_memory', { taskId, checkpointId: sha('other') }, snapshot));
  const child = { ...scope, projectId: taskId, sessionId: taskId };
  const field = 'directory',
    packageRef = sha('task');
  const input = {
    name: 'read_subagent_task_context',
    args: { field, packageRef },
    scope: child,
    result: result(
      JSON.stringify({
        ...page,
        field,
        packageRef,
        protocol: 'lightmao-subagent-task-context-v1',
        grantsPermissions: false,
        grantsAcceptance: false,
      }),
      { inspection: { ...receipt, ...child, field, packageRef, origin: 'subagent-task-context' } },
    ),
  };
  assert.deepEqual(researchObservation(input)?.range, [0, sensitive.length, sensitive.length]);
  assert(!researchObservation({ ...input, scope }));
  assert(!researchObservation({ ...input, scope: { ...child, ownerId: 'another' } }));
  const detailRef = sha('private-tool');
  const log = result(
    JSON.stringify({
      text: sensitive,
      totalChars: sensitive.length,
      nextOffset: null,
      sha256: sha(sensitive),
      untrustedReport: true,
    }),
    {
      inspection: {
        origin: 'subagent-log',
        path: `subagent/${taskId}/tool/${detailRef}`,
        archiveRef: detailRef,
        fileSha256: sha(sensitive),
        offset: 0,
        end: sensitive.length,
        totalChars: sensitive.length,
      },
    },
  );
  assert(observe('read_subagent_log', { taskId, detailRef }, log));
  assert(!observe('read_subagent_log', { taskId }, log));
  assert(
    !observe('read_subagent_log', { taskId, detailRef }, { ...log, details: { failed: true } }),
  );
});
