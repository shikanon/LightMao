import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import type { CloudBootstrap } from '../packages/shared/types.ts';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { WorkflowService, workflowTools } from '../apps/agent/workflows.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { GoalObserver } from '../apps/agent/goal-observer.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';

const owner = 'note-owner',
  session = 'note-session',
  project = 'note-project',
  run = 'note-main-run';
const cloud: CloudBootstrap = {
  user: {
    id: owner,
    name: 'Fixture',
    email: 'notes@example.test',
    role: 'member',
    status: 'active',
    createdAt: '2026-11-03T00:00:00.000Z',
  },
  permissions: { mode: 'full', revision: 1 },
  plugins: [],
  skills: [],
  assets: [],
  model: { alias: 'ark', label: 'Fixture', modelId: 'not-invoked', enabled: true, revision: 1 },
  arkConfigured: false,
  demoAllowed: false,
};
const data = {
  summary: '已回读实际文件；画面差距仍需验证，未完成目标。',
  gaps: ['标题层级仍需实际截图对照'],
  evidenceRefs: [{ kind: 'file', ref: 'index.html' }],
  unknowns: ['尚未验证完整战斗和音频'],
};
async function fixture(
  fn: (f: {
    store: Store;
    service: WorkflowService;
    root: string;
    advance: () => void;
    tool: () => AgentTool;
  }) => Promise<void>,
) {
  const folder = await mkdtemp(join(tmpdir(), 'lm-progress-note-')),
    root = join(folder, 'project'),
    store = new Store(join(folder, 'private.sqlite'));
  const previousTemp = process.env.TMPDIR;
  if (!previousTemp) process.env.TMPDIR = folder;
  await mkdir(root);
  await writeFile(join(root, 'index.html'), '<!doctype html><canvas id="game"></canvas>');
  let clock = Date.parse('2026-11-03T12:00:00.000Z');
  const service = new WorkflowService(store, () => clock);
  store.put('project', owner, { id: project, root, access: 'write', status: 'active' });
  store.put('session', owner, { id: session, projectId: project });
  const tool = () => {
    const item = workflowTools(service, owner, session, project, false, [], async () => {
      assert.fail('Recording a note must never run the completion verifier');
    }).find((value) => value.name === 'record_progress');
    assert(item);
    return item;
  };
  try {
    await fn({
      store,
      service,
      root,
      advance: () => {
        clock += 60000;
      },
      tool,
    });
  } finally {
    store.close();
    if (previousTemp === undefined) delete process.env.TMPDIR;
    await rm(folder, { recursive: true, force: true });
  }
}
const decode = (result: Awaited<ReturnType<AgentTool['execute']>>) =>
  JSON.parse((result.content[0] as { text: string }).text);
const invoke = (tool: AgentTool, args: unknown, call = 'note-call') =>
  tool.execute(call, args, new AbortController().signal);
const nonNotes = (store: Store) =>
  store.db
    .prepare("SELECT kind,id,owner,data FROM records WHERE kind!='progress-note' ORDER BY kind,id")
    .all();

test('actual record_progress execute preserves real source hashes and current evidence; host observation counts notes only as non-progress operations', () =>
  fixture(async ({ service, store, root, tool, advance }) => {
    const created = service.create(owner, session, project, '完成实际可验收的作品', 'ark', {
      evidencePolicy: 'artifact',
    });
    const goal = service.begin(owner, created.id, run);
    const plan = service.plan(owner, session, project, {
      steps: [
        {
          id: 'repair',
          text: '实际修复与验证',
          status: 'in_progress',
          acceptance: '当前文件及实际运行证据',
        },
      ],
    });
    const traces = new TraceService(store);
    traces.start({ owner, session, project, run }, { goalId: goal.id });
    // The actual snapshot implementation reads only this private test project;
    // no model, live worker or live game is involved.
    const executor = {
      async file<T>(
        path: string,
        writable: boolean,
        operation: string,
        args: unknown,
        signal: AbortSignal,
      ): Promise<T> {
        assert.equal(path, root);
        assert.equal(writable, false);
        assert.equal(operation, 'fingerprint_project');
        assert.deepEqual(args, {});
        signal.throwIfAborted();
        return (await snapshotEngineProject(root, false, false)) as T;
      },
    } as IsolatedExecutor;
    const observer = new GoalObserver({
      owner,
      session,
      projectRevision: 1,
      run,
      goal,
      root,
      backend: 'https://fixture.example.test',
      executor,
      workflows: service,
      traces,
      signal: new AbortController().signal,
      stop: () => {},
      collaboration: () => ({
        unresolvedChildren: 0,
        conflictedLeases: 0,
        contradictedChildren: 0,
      }),
    });
    try {
      await observer.start(cloud);
      const original = await snapshotEngineProject(root, false, false);
      await observer.acceptance(
        [
          {
            kind: 'file',
            ref: 'index.html',
            sha256: original.files[0].sha256,
            summary: 'Actual private fixture file bytes, independently read by snapshot',
          },
        ],
        cloud,
      );
      const before = service.goal(owner, session)!;
      const refs = {
        ...data,
        evidenceRefs: [
          {
            kind: 'file',
            ref: 'index.html',
            sha256: original.files[0].sha256,
            sourceVersion: original.sha256,
          },
        ],
      };
      const actualTool = tool();
      const recordsBefore = nonNotes(store);
      assert.equal((await observer.before(actualTool.name, refs, cloud)).allowed, true);
      const first = await invoke(actualTool, refs);
      assert.equal((first.details as { failed?: boolean }).failed, undefined);
      const saved = decode(first);
      assert.match(saved.noteId, /^[a-f0-9]{64}$/);
      assert.equal(saved.countsAsProgress, false);
      assert.equal(saved.changesSource, false);
      assert.equal(saved.evidenceStatus, 'reported-unverified');
      assert.equal(saved.goalId, goal.id);
      assert.equal(saved.contractHash, goal.contractHash);
      assert.deepEqual(
        nonNotes(store),
        recordsBefore,
        'The tool itself writes only the private note',
      );
      assert.deepEqual(service.goal(owner, session), before);
      assert.deepEqual(await snapshotEngineProject(root, false, false), original);
      assert.deepEqual(await readdir(root), ['index.html']);
      const note = service.progressNote(owner, session, project, saved.noteId);
      assert.equal(note.firstRunId, run);
      assert.equal(note.observedSourceVersion, original.sha256);
      assert.deepEqual(note.evidenceRefs, refs.evidenceRefs);
      assert.deepEqual(note.unknowns, data.unknowns);
      assert.equal(note.evidenceStatus, 'reported-unverified');
      assert(!('verifiedEvidence' in note));
      await observer.after(actualTool.name, refs, true, undefined, [], false, goalDigest(saved));
      const observed = service.goal(owner, session)!;
      assert.equal(observed.runtime!.sourceVersion, original.sha256);
      assert.deepEqual(observed.runtime!.verifiedEvidence, before.runtime!.verifiedEvidence);
      assert.equal(
        observed.runtime!.noProgressCheckpoints,
        before.runtime!.noProgressCheckpoints + 1,
      );
      assert.equal(
        observed.runtime!.lastProgressCheckpointId,
        before.runtime!.lastProgressCheckpointId,
      );
      assert.equal(observed.status, 'active');
      assert.equal(service.view(owner, session).plan!.revision, plan.revision);
      assert.equal(observed.completion, undefined);
      advance();
      const second = decode(await invoke(actualTool, refs, 'repeat-call'));
      assert.deepEqual(
        second,
        saved,
        'Time and tool-call ID do not manufacture new note identities',
      );
      assert.equal(store.list('progress-note', owner).length, 1);
      await observer.after(actualTool.name, refs, true, undefined, [], false, goalDigest(second));
      const beforeNew = service.goal(owner, session)!;
      const changed = { ...refs, summary: '新增一项仍需验证的差距；没有实际源码修改。' };
      const third = decode(await invoke(actualTool, changed, 'new-note-call'));
      assert.notEqual(third.noteId, saved.noteId);
      await observer.after(actualTool.name, changed, true, undefined, [], false, goalDigest(third));
      const afterNew = service.goal(owner, session)!;
      assert.equal(
        afterNew.runtime!.noProgressCheckpoints,
        beforeNew.runtime!.noProgressCheckpoints + 1,
      );
      assert.deepEqual(afterNew.runtime!.verifiedEvidence, before.runtime!.verifiedEvidence);
      assert.equal(
        afterNew.runtime!.lastProgressCheckpointId,
        before.runtime!.lastProgressCheckpointId,
      );
      assert.equal((await snapshotEngineProject(root, false, false)).sha256, original.sha256);
    } finally {
      observer.dispose();
      traces.close();
    }
  }));

test('ordinary private notes are scoped, immutable and idempotent across service instances; Plan does not expose the tool', () =>
  fixture(async ({ service, store, tool, advance }) => {
    const before = nonNotes(store);
    const first = decode(await invoke(tool(), { summary: '  私有记录  ' }));
    advance();
    const second = decode(
      await invoke(tool(), { summary: '私有记录', gaps: [], unknowns: [], evidenceRefs: [] }),
    );
    assert.deepEqual(second, first);
    const note = service.progressNote(owner, session, project, first.noteId);
    assert.equal(note.goalId, undefined);
    assert.equal(note.contractHash, undefined);
    assert.equal(note.ownerId, owner);
    const { sha256, ...body } = note;
    assert.equal(goalDigest(body), sha256);
    assert.deepEqual(nonNotes(store), before);
    const restarted = new WorkflowService(store);
    assert.deepEqual(
      restarted.recordProgress(owner, session, project, { summary: '私有记录' }),
      note,
    );
    assert.throws(
      () => store.put('progress-note', owner, { ...note, summary: 'Overwrite' }),
      /immutable progress note/,
    );
    assert.throws(() => store.remove('progress-note', note.id, owner), /immutable progress note/);
    assert.throws(() => service.progressNote('foreign-owner', session, project, note.id), /不存在/);
    assert.throws(() => service.progressNote(owner, 'another-session', project, note.id), /不存在/);
    assert.throws(() => service.progressNote(owner, session, 'another-project', note.id), /不存在/);
    assert.equal(store.get('progress-note', note.id, 'foreign-owner'), undefined);
    assert(
      !workflowTools(service, owner, session, project, true, [], async () => []).some(
        (t) => t.name === 'record_progress',
      ),
    );
    store.put('project', 'another-owner', { id: 'another-project' });
    store.put('session', 'another-owner', { id: 'another-session', projectId: 'another-project' });
    const other = service.recordProgress('another-owner', 'another-session', 'another-project', {
      summary: '私有记录',
    });
    assert.notEqual(
      other.id,
      note.id,
      'The globally unique record key includes its real owner scope',
    );
    assert.equal(store.get('progress-note', other.id, owner), undefined);
    assert.deepEqual(service.progressNote(owner, session, project, note.id), note);
  }));

test('captured Goal contracts reject stale tools and explicit wrong hashes without changing notes, plan or Goal state', () =>
  fixture(async ({ service, store, tool }) => {
    const original = service.create(owner, session, project, '保留用户原始目标', 'ark', {});
    const stale = tool();
    service.amend(owner, session, '增加真实截图验收条件', 'actual-user-message');
    const current = service.goal(owner, session)!;
    const before = nonNotes(store);
    const rejected = await invoke(stale, { ...data, contractHash: current.contractHash });
    assert.equal((rejected.details as { failed?: boolean }).failed, true);
    assert.match(decode(rejected).error, /契约已变化/);
    const wrong = await invoke(tool(), { ...data, contractHash: original.contractHash });
    assert.equal((wrong.details as { failed?: boolean }).failed, true);
    assert.equal(store.list('progress-note', owner).length, 0);
    assert.deepEqual(nonNotes(store), before);
    const saved = decode(await invoke(tool(), data));
    const note = service.progressNote(owner, session, project, saved.noteId);
    assert.equal(note.goalId, current.id);
    assert.equal(note.contractHash, current.contractHash);
    assert.notEqual(note.contractHash, original.contractHash);
    assert.deepEqual(nonNotes(store), before);
    assert.throws(
      () =>
        service.recordProgress(owner, session, project, data, {
          goalId: 'foreign-goal',
          contractHash: current.contractHash!,
        }),
      /契约已变化/,
    );
  }));

test('a tool created without a Goal cannot silently attach an old report to a newly created Goal; model-supplied authority and foreign scopes are rejected', () =>
  fixture(async ({ service, store, tool }) => {
    const ordinary = tool();
    service.create(owner, session, project, '新的用户目标', 'ark', {});
    const before = nonNotes(store);
    const stale = await invoke(ordinary, data);
    assert.equal((stale.details as { failed?: boolean }).failed, true);
    for (const injected of [
      { ownerId: 'foreign' },
      { goalId: 'foreign' },
      { status: 'completed' },
      { verifiedEvidence: [] },
      { sourceVersion: goalDigest('forged') },
    ]) {
      const result = await invoke(tool(), { ...data, ...injected });
      assert.equal((result.details as { failed?: boolean }).failed, true);
    }
    assert.throws(
      () => service.recordProgress('foreign', session, project, data),
      /会话或工程不存在/,
    );
    assert.throws(
      () => service.recordProgress(owner, 'foreign-session', project, data),
      /会话或工程不存在/,
    );
    assert.throws(
      () => service.recordProgress(owner, session, 'foreign-project', data),
      /会话或工程不存在/,
    );
    assert.equal(store.list('progress-note').length, 0);
    assert.deepEqual(nonNotes(store), before);
  }));

test('cancellation and malformed or oversized reports create no note and do not alter existing authorization or goals', () =>
  fixture(async ({ service, store, tool }) => {
    service.create(owner, session, project, '继续既有任务', 'ark', {});
    const before = nonNotes(store),
      controller = new AbortController();
    controller.abort(new Error('Fixture cancellation'));
    const aborted = await tool().execute('aborted', data, controller.signal);
    assert.equal((aborted.details as { failed?: boolean }).failed, true);
    for (const raw of [
      { summary: '' },
      { summary: 'x'.repeat(4001) },
      { ...data, gaps: Array(13).fill('gap') },
      { ...data, evidenceRefs: [{ kind: 'playtest', ref: 'id', sha256: 'forged' }] },
    ]) {
      const result = await invoke(tool(), raw);
      assert.equal((result.details as { failed?: boolean }).failed, true);
    }
    assert.equal(store.list('progress-note').length, 0);
    assert.deepEqual(nonNotes(store), before);
  }));

test('repeated identical notes cannot clear the existing same-source loop ledger or create a completion candidate', () =>
  fixture(async ({ service, store, tool }) => {
    const goal = service.create(owner, session, project, '用真实实现推进目标', 'ark', {});
    service.begin(owner, goal.id, run);
    const source = goalDigest('unchanged-source'),
      environment = goalDigest('unchanged-environment');
    service.checkpoint(owner, goal.id, run, {
      phase: 'start',
      sourceVersion: source,
      environmentVersion: environment,
    });
    const actualTool = tool();
    for (let i = 0; i < 3; i++) {
      assert.equal(
        service.guard(owner, goal.id, { name: actualTool.name, argsSha256: goalDigest(data) })
          .allowed,
        true,
      );
      const before = service.goal(owner, session)!;
      const saved = decode(await invoke(actualTool, data, 'call-' + i));
      service.checkpoint(owner, goal.id, run, {
        phase: 'tool',
        sourceVersion: source,
        environmentVersion: environment,
        operation: {
          name: actualTool.name,
          argsSha256: goalDigest(data),
          resultSha256: goalDigest(saved),
          succeeded: true,
        },
      });
      const after = service.goal(owner, session)!;
      assert.equal(after.runtime!.noProgressCheckpoints, before.runtime!.noProgressCheckpoints + 1);
      assert.equal(
        after.runtime!.lastProgressCheckpointId,
        before.runtime!.lastProgressCheckpointId,
      );
    }
    assert.equal(store.list('progress-note', owner).length, 1);
    const current = service.goal(owner, session)!;
    assert.equal(current.runtime!.repeatedOperation, 3);
    assert.equal(current.runtime!.action, 'change_strategy');
    assert.equal(
      service.guard(owner, goal.id, { name: actualTool.name, argsSha256: goalDigest(data) })
        .allowed,
      false,
    );
    assert.equal(current.supervision?.candidate, undefined);
    assert.equal(current.completion, undefined);
    assert.equal(current.runtime!.verifiedEvidence.length, 0);
  }));
