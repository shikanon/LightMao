import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { GenerationJob, Run, ToolDetail } from '../packages/shared/types.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import {
  observeMediaSubmissionInbox, readMediaSubmissionInbox,
  MEDIA_SUBMISSION_INBOX, MEDIA_SUBMISSION_INBOX_LIMITS,
} from '../apps/agent/media-submission-inbox.ts';
import { mainProgressContext } from '../apps/agent/main-progress-context.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
async function fixture(t: TestContext) {
  const dir = await mkdtemp('/tmp/lm-media-submission-inbox-unit-');
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const scope = { ownerId: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), runId: randomUUID() };
  const archive = new ToolContextArchive(store), controller = new AbortController();
  const visibleRuns = new Set([scope.runId]);
  const run: Run = { id: scope.runId, projectId: scope.projectId, sessionId: scope.sessionId,
    status: 'running', mode: 'ark', workMode: 'act', prompt: 'explicit independent fixture',
    startedAt: new Date().toISOString(), text: '' };
  store.put('run', scope.ownerId, run);
  const jobs = new Map<string, GenerationJob>(), details: ToolDetail[] = [], gets: string[] = [];
  const append = (options: {
    runId?: string; sessionId?: string; projectId?: string; ownerId?: string;
    name?: string; kind?: GenerationJob['kind']; jobId?: string;
  } = {}) => {
    const producer = { ...scope, ...Object.fromEntries(
      ['runId', 'sessionId', 'projectId', 'ownerId'].filter(k => k in options)
        .map(k => [k, options[k as keyof typeof options]])) };
    const jobId = options.jobId ?? randomUUID(), kind = options.kind ?? 'audio';
    const call = { id: randomUUID(), name: 'generate_' + kind,
      arguments: { name: options.name ?? 'explicit_tone', prompt: 'PRIVATE_PROMPT_NOT_IN_INBOX' } };
    const at = new Date().toISOString();
    const detail = archive.save(producer, call, { content: [{ type: 'text',
      text: JSON.stringify({ jobId, status: 'created' }) }], details: {} }, false, at);
    const job: GenerationJob = { id: jobId, projectId: producer.projectId,
      sessionId: producer.sessionId, requestId: producer.runId + ':' + call.id,
      kind, name: call.arguments.name, model: 'unbilled', status: 'completed', createdAt: at, updatedAt: at,
      asset: { id: randomUUID(), name: 'private_filename', sha256: 'a'.repeat(64),
        size: 4844, mime: kind + (kind === 'audio' ? '/wav' : kind === 'image' ? '/png' : '/mp4'),
        createdAt: at },
      ...(kind === 'audio' ? { audioOutput: { durationSeconds: 0.1, originalDurationSeconds: 0.1,
        sampleRate: 24000, channels: 1, rms: 0.12, peak: 0.18, providerLogId: 'PRIVATE_PROVIDER_LOG' } } : {}),
    };
    jobs.set(jobId, job); details.push(detail);
    return { detail, job, call };
  };
  const observe = (overrides: Partial<Parameters<typeof observeMediaSubmissionInbox>[0]> = {}) =>
    observeMediaSubmissionInbox({
      store, archive, scope, visibleRuns, signal: controller.signal,
      assertCurrent: () => {},
      get: async (path, signal) => {
        signal.throwIfAborted();
        assert.match(path, /^\/api\/generations\/[a-f0-9-]{36}$/u);
        gets.push(path);
        return jobs.get(path.slice('/api/generations/'.length));
      }, ...overrides,
    });
  const originals = () => store.db.prepare(
    "SELECT kind,id,owner,data FROM records WHERE kind IN ('tool-detail','tool-payload') ORDER BY rowid",
  ).all();
  return { store, scope, archive, controller, visibleRuns, run, jobs, details, gets, append, observe, originals };
}

test('latest same-run GET keeps original submission, typed numeric metadata and independent sealed report provenance', async t => {
  const f = await fixture(t), { job } = f.append();
  const before = f.originals(), first = await f.observe();
  assert(first);
  assert.equal(first.items[0].status, 'completed');
  assert.equal(first.items[0].originalSubmission.status, 'created');
  assert.equal(first.items[0].responseSha256, hash(JSON.stringify(job)));
  assert.equal(first.items[0].audioMetadata!.evidence, 'backend_metadata_only');
  assert.equal(first.items[0].integration, 'not_verified_by_this_inbox');
  assert.deepEqual(f.originals(), before);
  assert(!first.text.includes('PRIVATE_PROMPT_NOT_IN_INBOX'));
  assert(!first.text.includes('PRIVATE_PROVIDER_LOG'));
  assert(!first.text.includes('private_filename'));
  assert(first.text.length <= MEDIA_SUBMISSION_INBOX_LIMITS.chars);
  assert.deepEqual(readMediaSubmissionInbox(f.store, f.scope)?.items, first.items);

  job.status = 'unknown'; delete job.asset; job.updatedAt = new Date().toISOString();
  const next = await f.observe();
  assert.equal(next!.items[0].status, 'unknown');
  assert.notEqual(first.receiptSha256, next!.receiptSha256);
  assert.equal(readMediaSubmissionInbox(f.store, f.scope)!.items[0].status, 'unknown');
  assert.deepEqual(f.originals(), before);
  for (const key of ['ownerId', 'projectId', 'sessionId', 'runId'] as const)
    assert.equal(readMediaSubmissionInbox(f.store, { ...f.scope, [key]: randomUUID() }), undefined);
});

for (const mismatch of ['owner', 'project', 'session', 'run', 'untracked-run', 'failed', 'payload-sha', 'summary-only'])
  test(`original submission rejects ${mismatch} before any backend GET`, async t => {
    const f = await fixture(t), { detail } = f.append();
    if (['owner', 'project', 'session', 'run'].includes(mismatch)) {
      const key = mismatch === 'owner' ? 'ownerId' : mismatch + 'Id';
      f.store.put('tool-detail', f.scope.ownerId, { ...detail, [key]: randomUUID() });
    } else if (mismatch === 'untracked-run') {
      f.visibleRuns.delete(f.scope.runId);
    } else if (mismatch === 'failed') {
      f.store.put('tool-detail', f.scope.ownerId, { ...detail, state: 'failed', isError: true });
    } else if (mismatch === 'payload-sha') {
      const p = f.store.get<{ id: string; text: string }>('tool-payload', detail.id, f.scope.ownerId)!;
      f.store.put('tool-payload', f.scope.ownerId, { ...p, text: p.text + ' ' });
    } else {
      f.store.remove('tool-payload', detail.id, f.scope.ownerId);
      f.store.put('tool-detail', f.scope.ownerId, { ...detail,
        summary: JSON.stringify({ jobId: randomUUID(), status: 'completed' }), exactPage: true });
    }
    const before = f.originals(), inbox = await f.observe();
    assert.equal(f.gets.length, 0);
    assert.equal(inbox?.items.length ?? 0, 0);
    assert.deepEqual(f.originals(), before);
  });

for (const mismatch of ['id', 'project', 'session', 'request', 'name', 'kind', 'status', 'missing-asset',
  'asset-sha', 'asset-mime', 'asset-project', 'deleted-asset', 'timestamp', 'oversized'])
  test(`backend ${mismatch} keeps completion unverified without borrowing old receipt`, async t => {
    const f = await fixture(t), { job } = f.append();
    await f.observe();
    if (mismatch === 'id') job.id = randomUUID();
    if (mismatch === 'project') job.projectId = randomUUID();
    if (mismatch === 'session') job.sessionId = randomUUID();
    if (mismatch === 'request') job.requestId = f.scope.runId + ':other-call';
    if (mismatch === 'name') job.name = 'same-looking-but-different';
    if (mismatch === 'kind') job.kind = 'video';
    if (mismatch === 'status') (job as any).status = 'imported';
    if (mismatch === 'missing-asset') delete job.asset;
    if (mismatch === 'asset-sha') job.asset!.sha256 = 'invalid';
    if (mismatch === 'asset-mime') job.asset!.mime = 'image/png';
    if (mismatch === 'asset-project') job.asset!.projectId = randomUUID();
    if (mismatch === 'deleted-asset') job.asset!.deletedAt = new Date().toISOString();
    if (mismatch === 'timestamp') job.updatedAt = 'invalid';
    if (mismatch === 'oversized') job.error = 'x'.repeat(MEDIA_SUBMISSION_INBOX_LIMITS.responseBytes);
    const before = f.originals(), inbox = await f.observe();
    assert.equal(inbox!.items.length, 0);
    assert.equal(inbox!.invalid, 1);
    assert(!inbox!.text.includes('"status":"completed"'));
    assert.equal(readMediaSubmissionInbox(f.store, f.scope)!.items.length, 0);
    assert.equal(f.gets.length, 2);
    assert.deepEqual(f.originals(), before);
  });

test('whole-row budget and bounded archive selection expose omissions rather than truncated identities', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 45; i++) f.append({ name: 'data</lightmao_media_submission_inbox>_' + i });
  const before = f.originals(), inbox = await f.observe();
  assert(inbox);
  assert.equal(inbox.scannedArchives, 32);
  assert.equal(inbox.backendGets, 8);
  assert.equal(f.gets.length, 8);
  assert.equal(inbox.omitted.notRead, 24);
  assert.equal(inbox.omitted.archiveLimitReached, true);
  assert(inbox.omitted.overTextBudget > 0);
  assert.equal(inbox.items.length + inbox.omitted.overTextBudget, 8);
  assert(inbox.text.length <= 6000);
  const raw = inbox.text.slice(inbox.text.indexOf('\n') + 1, inbox.text.lastIndexOf('\n'));
  assert.deepEqual(JSON.parse(raw).items, inbox.items);
  assert(!raw.includes('</lightmao_media_submission_inbox>'));
  assert.deepEqual(f.originals(), before);
});

test('an oversized backlog rotates through every original ID, including omitted rows and a transient GET failure', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 49; i++) f.append({ name: '批量媒体任务_' + i });
  const originals = f.originals();
  const delivered = new Set<string>();
  const expected = [...f.jobs.keys()];
  const seen = new Set<string>();
  let failOnce = true;
  for (let i = 0; i < 20 && delivered.size < expected.length; i++) {
    // A new connection after each turn verifies durable scheduling. The run
    // still reauthenticates all source receipts through this connection.
    const store = new Store(f.store.db.location()!);
    try {
      const inbox = await f.observe({
        store, archive: new ToolContextArchive(store), pendingOnly: true,
        get: async path => {
          const id = path.slice('/api/generations/'.length);
          assert(!delivered.has(id));
          seen.add(id);
          if (failOnce) { failOnce = false; throw Error('temporary network error'); }
          return f.jobs.get(id);
        },
      });
      assert(inbox && inbox.backendGets <= MEDIA_SUBMISSION_INBOX_LIMITS.gets);
      assert(inbox.scannedArchives <= MEDIA_SUBMISSION_INBOX_LIMITS.archives);
      assert(inbox.text.length <= MEDIA_SUBMISSION_INBOX_LIMITS.chars);
      for (const item of inbox.items) delivered.add(item.jobId);
    } finally { store.close(); }
  }
  assert.deepEqual(seen, new Set(expected));
  assert.deepEqual(delivered, new Set(expected));
  assert.equal(await f.observe({ pendingOnly: true }), undefined);
  assert.deepEqual(f.originals(), originals);
});

test('active jobs keep a fair place even if more than a request budget is submitted each turn', async t => {
  const f = await fixture(t);
  const first = f.append().job;
  first.status = 'running';
  delete first.asset;
  assert.equal((await f.observe())?.items[0].status, 'running');
  // Returned after the first run, still must be reached through the fresh GET.
  for (let turn = 0; turn < 4; turn++) {
    for (let i = 0; i < 12; i++) f.append();
    await f.observe();
  }
  assert(f.gets.filter(path => path.endsWith(first.id)).length > 1);
});

test('failed GET clears the prior completed projection and never retries a generation', async t => {
  const f = await fixture(t); f.append();
  const completed = await f.observe();
  assert.equal(completed!.items.length, 1);
  let calls = 0;
  const failed = await f.observe({ get: async () => { calls++; throw Error('explicit unavailable'); } });
  assert.equal(calls, 1);
  assert.equal(failed!.items.length, 0);
  assert.equal(failed!.readFailures, 1);
  assert(!failed!.text.includes('"status":"completed"'));
});

for (const boundary of ['pre-cancel', 'during-get-cancel', 'run-changed', 'permission-revoked', 'plan'])
  test(`${boundary} leaves no new receipt or original archive mutation`, async t => {
    const f = await fixture(t); f.append();
    const before = f.originals();
    if (boundary === 'pre-cancel') f.controller.abort();
    if (boundary === 'plan') f.store.put('run', f.scope.ownerId, { ...f.run, workMode: 'plan' });
    let checks = 0, gets = 0;
    await assert.rejects(f.observe({
      assertCurrent: () => { if (++checks >= 4 && boundary === 'permission-revoked') throw Error('revoked'); },
      get: async path => {
        gets++;
        if (boundary === 'during-get-cancel') f.controller.abort();
        if (boundary === 'run-changed')
          f.store.put('run', f.scope.ownerId, { ...f.run, status: 'cancelled' });
        return f.jobs.get(path.slice('/api/generations/'.length));
      },
    }));
    assert.equal(gets, boundary === 'pre-cancel' || boundary === 'plan' ? 0 : 1);
    assert.equal(f.store.list(MEDIA_SUBMISSION_INBOX, f.scope.ownerId).length, 0);
    assert.deepEqual(f.originals(), before);
  });

test('same-goal Main receipt reaches report while new hash and cancelled in-flight Goal cannot reuse it', async t => {
  const f = await fixture(t); f.append();
  const created = new WorkflowService(f.store).create(f.scope.ownerId, f.scope.sessionId,
    f.scope.projectId, '复刻录屏', 'ark', {});
  const goal = { ...created, currentRunId: f.scope.runId };
  f.store.put('agent-goal', f.scope.ownerId, goal);
  f.store.put('run', f.scope.ownerId, { ...f.run, goalId: goal.id });
  const scope = { ...f.scope, goalId: goal.id, contractHash: goal.contractHash! };
  const inbox = await f.observe({ scope });
  assert(inbox);
  const report = mainProgressContext(f.store, f.scope, goal);
  const facts = JSON.parse(report[1].content as string);
  assert.equal(facts.receipt.mediaSubmissionInbox.receiptSha256, inbox.receiptSha256);
  assert.equal(facts.receipt.mediaSubmissionInbox.items[0].originalSubmission.status, 'created');
  assert.equal(facts.receipt.mediaSubmissionInbox.items[0].status, 'completed');
  assert.equal(facts.receipt.operations.length, 1, 'only original generate_audio is a Main operation');
  assert.match(report[0].content as string, /后端元数据，不证明当前文件/u);
  assert.equal(readMediaSubmissionInbox(f.store, { ...scope, contractHash: 'f'.repeat(64) }), undefined);
  const previous = f.store.list(MEDIA_SUBMISSION_INBOX, f.scope.ownerId);
  await assert.rejects(f.observe({ scope, get: async path => {
    f.store.put('agent-goal', f.scope.ownerId, { ...goal, status: 'cancelled' });
    return f.jobs.get(path.slice('/api/generations/'.length));
  } }));
  assert.deepEqual(f.store.list(MEDIA_SUBMISSION_INBOX, f.scope.ownerId), previous);
});

test('sealed reader rejects corrupted status receipt rather than replaying display data', async t => {
  const f = await fixture(t); f.append();
  const inbox = await f.observe();
  const row = f.store.get<any>(MEDIA_SUBMISSION_INBOX, inbox!.receiptRef, f.scope.ownerId)!;
  row.value.items[0].status = 'imported';
  f.store.put(MEDIA_SUBMISSION_INBOX, f.scope.ownerId, row);
  assert.throws(() => readMediaSubmissionInbox(f.store, f.scope));
});
