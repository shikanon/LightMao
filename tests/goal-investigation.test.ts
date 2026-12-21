import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectionSchema, mergeReadCoverage } from '../apps/agent/read-coverage.ts';
import { goalDigest, reviewCheckpoint } from '../apps/agent/long-horizon.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { Store } from '../packages/shared/store.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { GoalCheckpointInput, GoalRuntimeState } from '../packages/shared/long-horizon.ts';

const owner = 'inspection-owner',
  session = 'inspection-session',
  project = 'inspection-project';
const source = goalDigest('stable source'),
  environment = goalDigest('stable environment');
const file = goalDigest('actual file bytes');
const inspect = (offset: number, end: number, extra = {}) => ({
  path: 'layout.css',
  fileSha256: file,
  offset,
  end,
  totalChars: 18077,
  ...extra,
});
const page = (path: string, offset: number, limit: number): GoalCheckpointInput => ({
  phase: 'tool',
  sourceVersion: source,
  environmentVersion: environment,
  operation: {
    name: 'read_file',
    argsSha256: goalDigest({ path, offset, limit }),
    resultSha256: goalDigest({ offset, limit, path }),
    succeeded: true,
  },
  inspection: inspect(offset, Math.min(path === 'view.html' ? 5819 : 18077, offset + limit), {
    path,
    fileSha256: goalDigest(path),
    totalChars: path === 'view.html' ? 5819 : 18077,
    archiveRef: goalDigest('archive-' + offset + '-' + limit + '-' + path),
  }),
});
const history = [
  page('layout.css', 0, 4000),
  page('layout.css', 4000, 4000),
  page('layout.css', 8000, 4000),
  page('layout.css', 12000, 4000),
  page('view.html', 0, 4000),
  page('view.html', 4000, 2000),
  page('layout.css', 3000, 2000),
  page('layout.css', 1800, 2000),
  page('layout.css', 5000, 3000),
  page('layout.css', 16000, 3000),
  page('layout.css', 700, 1800),
  page('layout.css', 8000, 4000),
  page('view.html', 0, 4000),
  page('view.html', 4000, 2000),
  page('layout.css', 4000, 1200),
  page('layout.css', 12000, 4000),
];
async function fixture(fn: (service: WorkflowService, store: Store) => void) {
  const root = await mkdtemp(join(tmpdir(), 'lm-investigation-'));
  const store = new Store(join(root, 'db'));
  try {
    fn(new WorkflowService(store), store);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}
function main(goal: AgentGoal, id: string): Run {
  return {
    id,
    goalId: goal.id,
    sessionId: session,
    projectId: project,
    workMode: 'goal',
    mode: 'ark',
    status: 'completed',
    startedAt: goal.createdAt,
    prompt: goal.objective,
    text: 'Only inspection happened; no completion claim.',
  };
}
const steps = [
  {
    id: 'verify',
    text: '实际运行并定点修复',
    status: 'in_progress',
    acceptance: '当前版本真实交互与状态达到原目标',
  },
];

test('file coverage merges exact overlapping ranges, normalizes equivalent paths, and keeps original archives per file hash', () => {
  const first = mergeReadCoverage([], inspect(0, 4000, { archiveRef: 'original-a' }));
  assert.equal(first.newChars, 4000);
  const overlap = mergeReadCoverage(
    first.coverage,
    inspect(2000, 6000, { path: './layout.css', archiveRef: 'original-b' }),
  );
  assert.equal(overlap.newChars, 2000);
  assert.deepEqual(overlap.coverage[0].ranges, [[0, 6000]]);
  const duplicate = mergeReadCoverage(
    overlap.coverage,
    inspect(500, 5500, { archiveRef: 'original-c' }),
  );
  assert.equal(duplicate.newChars, 0);
  assert.deepEqual(duplicate.coverage[0].archiveRefs, ['original-a', 'original-b', 'original-c']);
  const changed = mergeReadCoverage(
    duplicate.coverage,
    inspect(0, 1000, { fileSha256: goalDigest('changed real file') }),
  );
  assert.equal(changed.newChars, 1000);
  assert.equal(changed.coverage.length, 2);
  assert.throws(() => mergeReadCoverage([], inspect(100, 50)));
  assert.throws(() => mergeReadCoverage([], inspect(0, 5, { path: '../private.txt' })));
});

test('historical four-round paged-read pattern accumulates core stagnation even when previously covered bytes use new offsets and limits', () => {
  let state: GoalRuntimeState | undefined;
  for (let index = 0; index < history.length; index++) {
    state = reviewCheckpoint(state, history[index], {
      checkpointId: 'cp-' + index,
      at: new Date().toISOString(),
      planRevision: Math.floor(index / 4),
      evidencePolicy: 'playtest',
    });
    assert.equal(state.noProgressCheckpoints, index + 1);
    assert.equal(state.lastProgressCheckpointId, undefined);
  }
  assert.equal(
    state!.action,
    'continue',
    'core stagnation alone is not a loop verdict while genuine new coverage continues',
  );
  assert.equal(state!.staleInvestigationCheckpoints, 6);
  assert.equal(state!.readCoverage!.length, 2);
  assert.equal(
    state!.investigationProgress,
    7,
    'only actual newly covered ranges count as investigation',
  );
  assert.deepEqual(state!.readCoverage!.find((entry) => entry.path === 'layout.css')!.ranges, [
    [0, 18077],
  ]);
  assert.deepEqual(state!.verifiedEvidence, []);
  for (let index = 0; index < 10; index++)
    state = reviewCheckpoint(state, history[0], {
      checkpointId: 'repeat-' + index,
      at: new Date().toISOString(),
      planRevision: 99 + index,
      evidencePolicy: 'playtest',
    });
  assert.equal(state!.staleInvestigationCheckpoints, 16);
  assert.equal(
    state!.action,
    'blocked',
    'only repeated already-covered data reaches the loop stop',
  );
});

test('more than 32 genuinely new file pages continue without a step or investigation-count cutoff', () => {
  let state: GoalRuntimeState | undefined;
  for (let index = 0; index < 64; index++)
    state = reviewCheckpoint(
      state,
      {
        ...page('large-file.txt', 0, 4000),
        inspection: {
          path: 'large-file.txt',
          fileSha256: goalDigest('large stable file'),
          offset: index * 4000,
          end: (index + 1) * 4000,
          totalChars: 256000,
        },
        operation: {
          name: 'read_file',
          argsSha256: goalDigest(index),
          resultSha256: goalDigest('bytes' + index),
          succeeded: true,
        },
      },
      {
        checkpointId: 'new-page-' + index,
        at: new Date().toISOString(),
        planRevision: 1,
        evidencePolicy: 'playtest',
      },
    );
  assert.equal(state!.noProgressCheckpoints, 64);
  assert.equal(state!.staleInvestigationCheckpoints, 0);
  assert.equal(state!.investigationProgress, 64);
  assert.equal(state!.action, 'continue');
});

test('trusted subagent log pages continue beyond 64 reads on the same SHA, while overlap and new result IDs never become acceptance or core progress', () => {
  const taskId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const path = `subagent/${taskId}/transcript`;
  const inspection = {
    origin: 'subagent-log' as const,
    path,
    fileSha256: goalDigest('actual complete 32KB child transcript'),
    totalChars: 32768,
  };
  let state: GoalRuntimeState | undefined;
  for (let index = 0; index < 128; index++) {
    state = reviewCheckpoint(
      state,
      {
        phase: 'tool',
        sourceVersion: source,
        environmentVersion: environment,
        operation: {
          name: 'read_subagent_log',
          argsSha256: goalDigest({ taskId, offset: index * 256 }),
          resultSha256: goalDigest('host page ' + index),
          succeeded: true,
        },
        inspection: { ...inspection, offset: index * 256, end: (index + 1) * 256 },
      },
      {
        checkpointId: 'child-page-' + index,
        at: new Date().toISOString(),
        planRevision: 1,
        evidencePolicy: 'playtest',
      },
    );
    assert.equal(state.action, 'continue');
  }
  assert.equal(state!.investigationProgress, 128);
  assert.equal(state!.noProgressCheckpoints, 128);
  assert.equal(state!.staleInvestigationCheckpoints, 0);
  assert.equal(state!.lastProgressCheckpointId, undefined);
  assert.deepEqual(state!.verifiedEvidence, []);
  assert.deepEqual(state!.readCoverage![0].ranges, [[0, 32768]]);
  for (let index = 0; index < 16; index++)
    state = reviewCheckpoint(
      state,
      {
        phase: 'tool',
        sourceVersion: source,
        environmentVersion: environment,
        operation: {
          name: 'read_subagent_log',
          argsSha256: goalDigest('changed offset/limit ' + index),
          resultSha256: goalDigest('different result wrapper ' + index),
          succeeded: true,
        },
        inspection: { ...inspection, offset: index, end: index + 256 },
      },
      {
        checkpointId: 'same-old-child-page-' + index,
        at: new Date().toISOString(),
        planRevision: 1,
        evidencePolicy: 'playtest',
      },
    );
  assert.equal(state!.investigationProgress, 128);
  assert.equal(state!.staleInvestigationCheckpoints, 16);
  assert.equal(
    state!.action,
    'blocked',
    'only genuinely repeated already-covered pages stop the read loop',
  );
  assert.deepEqual(state!.verifiedEvidence, []);
});

test('subagent inspection schema requires an exact task UUID, tool archive ref and valid bounds without altering existing project/archive rules', () => {
  const taskId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    ref = goalDigest('real archived child tool');
  const base = {
    origin: 'subagent-log' as const,
    path: `subagent/${taskId}/tool/${ref}`,
    archiveRef: ref,
    fileSha256: goalDigest('actual full child tool payload'),
    offset: 0,
    end: 4000,
    totalChars: 32000,
  };
  assert(inspectionSchema.safeParse(base).success);
  assert(
    inspectionSchema.safeParse({
      ...base,
      path: `subagent/${taskId}/transcript`,
      archiveRef: undefined,
    }).success,
  );
  for (const invalid of [
    { ...base, path: 'subagent/not-a-uuid/transcript' },
    { ...base, path: `subagent/${taskId}/tool/not-a-sha` },
    { ...base, archiveRef: goalDigest('another archive') },
    { ...base, archiveRef: undefined },
    { ...base, path: `subagent/${taskId}/transcript` },
    { ...base, offset: 20, end: 10 },
    { ...base, end: 32001 },
    { ...base, origin: 'invented-child-origin' },
  ])
    assert.equal(inspectionSchema.safeParse(invalid).success, false);
  assert(inspectionSchema.safeParse(inspect(0, 10)).success);
  assert(
    inspectionSchema.safeParse({
      ...inspect(0, 10),
      origin: 'tool-archive',
      path: 'archive/actual-ref',
      archiveRef: 'actual-ref',
    }).success,
  );
});

test('large durable coverage does not discard distinct files or disjoint ranges, and old bytes remain covered', () => {
  let coverage = [] as NonNullable<GoalRuntimeState['readCoverage']>;
  for (let index = 0; index < 160; index++) {
    const result = mergeReadCoverage(
      coverage,
      inspect(0, 5, {
        path: `modules/module-${index}.js`,
        fileSha256: goalDigest('file-' + index),
        totalChars: 10,
      }),
    );
    assert.equal(result.newChars, 5);
    coverage = result.coverage;
  }
  for (let index = 0; index < 160; index++) {
    const result = mergeReadCoverage(
      coverage,
      inspect(index * 2, index * 2 + 1, {
        path: 'fragmented.txt',
        totalChars: 320,
      }),
    );
    assert.equal(result.newChars, 1);
    coverage = result.coverage;
  }
  assert.equal(coverage.length, 161);
  assert.equal(coverage.at(-1)!.ranges.length, 160);
  assert.equal(
    mergeReadCoverage(
      coverage,
      inspect(0, 5, {
        path: 'modules/module-0.js',
        fileSha256: goalDigest('file-0'),
        totalChars: 10,
      }),
    ).newChars,
    0,
  );
  assert.equal(
    mergeReadCoverage(
      coverage,
      inspect(0, 1, {
        path: 'fragmented.txt',
        totalChars: 320,
      }),
    ).newChars,
    0,
  );
});

test('old source observations and execution signatures do not regain novelty after a long sequence of distinct evidence', () => {
  let state: GoalRuntimeState | undefined;
  const observation = (index: number, execution: boolean): GoalCheckpointInput => ({
    phase: 'tool',
    sourceVersion: source,
    environmentVersion: environment,
    operation: {
      name: execution ? 'run_browser_playtest' : 'inspect_project',
      argsSha256: goalDigest('method-' + index),
      resultSha256: goalDigest('actual-result-' + index),
      succeeded: true,
    },
    ...(execution
      ? {
          execution: {
            kind: 'playtest',
            ref: 'actual-job-' + index,
            sourceVersion: source,
            outcome: 'failed',
            signature: goalDigest('distinct-actual-diagnostic-' + index),
          },
        }
      : {}),
  });
  const options = {
    at: new Date().toISOString(),
    planRevision: 1,
    evidencePolicy: 'playtest' as const,
  };
  for (const execution of [false, true]) {
    state = undefined;
    for (let index = 0; index < 160; index++)
      state = reviewCheckpoint(state, observation(index, execution), {
        ...options,
        checkpointId: 'new-' + index,
      });
    const before = state!.investigationProgress;
    state = reviewCheckpoint(state, observation(0, execution), {
      ...options,
      checkpointId: 'old-evidence',
    });
    assert.equal(state.investigationProgress, before);
    assert.equal(state.staleInvestigationCheckpoints, 1);
    if (execution) {
      assert.equal(state.executionResults!.length, 160);
      assert.equal(state.lastProgressCheckpointId, 'new-159');
      assert.equal(state.noProgressCheckpoints, 1);
    } else assert.equal(state.observedResults!.length, 160);
  }
});

test('an interrupted or unconfirmed runtime outcome cannot manufacture progress from a fresh task ID', () => {
  const state = reviewCheckpoint(
    undefined,
    {
      phase: 'tool',
      sourceVersion: source,
      environmentVersion: environment,
      operation: {
        name: 'run_browser_playtest',
        argsSha256: goalDigest('method'),
        succeeded: false,
        error: 'outcome not confirmed',
      },
      execution: {
        kind: 'playtest',
        ref: 'uncertain-task',
        sourceVersion: source,
        outcome: 'interrupted',
        signature: goalDigest('uncertain-observation'),
      },
    },
    {
      checkpointId: 'unknown-outcome',
      at: new Date().toISOString(),
      planRevision: 1,
      evidencePolicy: 'playtest',
    },
  );
  assert.equal(state.noProgressCheckpoints, 1);
  assert.equal(state.lastProgressCheckpointId, undefined);
  assert.deepEqual(state.executionResults, []);
});

test('repeated new-strategy words cannot revive generic reading; a new host-observed diagnostic allows bounded recovery and is linked to its immutable proposal', () =>
  fixture((service, store) => {
    let goal = service.create(
      owner,
      session,
      project,
      '按参考完成可玩的作品并进行真实验收',
      'ark',
      { evidencePolicy: 'playtest', maxRounds: 12 },
    );
    goal = service.enableSupervision(owner, session);
    let lastReview = '';
    for (let round = 0; round < 4; round++) {
      const runId = 'main-' + round;
      service.begin(owner, goal.id, runId);
      for (const input of history.slice(round * 4, round * 4 + 4))
        service.checkpoint(owner, goal.id, runId, input);
      const before = service.goal(owner, session)!;
      service.finishRun(owner, {
        ...main(goal, runId),
        status: before.status === 'blocked' ? 'cancelled' : 'completed',
      });
      const { intent } = service.startReview(
        owner,
        session,
        service.goal(owner, session)!.revision,
      );
      lastReview = intent.id;
      const reviewed = service.recordReview(owner, session, intent.id, {
        action: 'change_strategy',
        summary: '停止只读，按实际证据继续',
        alternatives: ['实际运行，核对错误后定点修复'],
      });
      assert.equal(reviewed.runtime?.noProgressCheckpoints, (round + 1) * 4);
      assert.equal(reviewed.runtime?.strategyAttempt?.status, 'pending');
    }
    const stalled = service.goal(owner, session)!;
    assert.equal(stalled.runtime?.noProgressCheckpoints, 16);
    service.begin(owner, goal.id, 'diagnostic-main');
    service.checkpoint(owner, goal.id, 'diagnostic-main', history[0]);
    service.checkpoint(owner, goal.id, 'diagnostic-main', history[0]);
    assert.equal(
      service
        .projectTools(owner, session, [
          { name: 'read_file' },
          { name: 'read_tool_result' },
          { name: 'write_file' },
          { name: 'run_browser_playtest' },
          { name: 'update_plan' },
        ])
        .map((tool) => tool.name)
        .join(','),
      'update_plan',
      'the expired window first refreshes its plan; this must not reset the stored stagnation or strategy ledger',
    );
    assert.equal(
      service.readAlreadyCovered(
        owner,
        session,
        'read_file',
        { path: 'layout.css', offset: 100, limit: 500 },
        goalDigest('layout.css'),
      ),
      true,
    );
    assert(
      service.nextDirective(owner, session)?.readCoverage.some((entry) => entry.archiveRefs.length),
    );
    assert.equal(service.strategyAttempts(owner, session)[0].status, 'stalled');
    for (let index = 0; index < 3; index++)
      service.plan(owner, session, project, {
        steps: [{ ...steps[0], text: '步骤改名-' + index }],
      });
    assert.equal(service.goal(owner, session)?.runtime?.noProgressCheckpoints, 18);
    const execution = {
      kind: 'playtest' as const,
      ref: 'actual-playtest-a',
      sourceVersion: source,
      outcome: 'failed' as const,
      signature: goalDigest({
        method: 'real-entry',
        error: 'TypeError specific actual observation',
      }),
    };
    const observed = service.checkpoint(owner, goal.id, 'diagnostic-main', {
      phase: 'tool',
      sourceVersion: source,
      environmentVersion: environment,
      operation: {
        name: 'run_browser_playtest',
        argsSha256: goalDigest('run-entry'),
        resultSha256: goalDigest('real-diagnostic'),
        succeeded: false,
        error: 'TypeError specific actual observation',
      },
      execution,
    });
    assert.equal(observed.goal.runtime?.noProgressCheckpoints, 0);
    assert.equal(observed.goal.runtime?.strategyAttempt?.status, 'executed');
    assert.equal(observed.checkpoint.input.strategyReviewId, lastReview);
    assert.equal(
      service.strategyAttempts(owner, session).at(-1)?.executionCheckpointId,
      observed.checkpoint.id,
    );
    assert.equal(service.projectTools(owner, session, [{ name: 'read_file' }]).length, 1);
    const repeated = service.checkpoint(owner, goal.id, 'diagnostic-main', {
      phase: 'tool',
      sourceVersion: source,
      environmentVersion: environment,
      operation: {
        name: 'run_browser_playtest',
        argsSha256: goalDigest('same-test-different-viewport'),
        succeeded: false,
        error: 'TypeError specific actual observation',
      },
      execution: { ...execution, ref: 'new-random-job-id' },
    });
    assert.equal(
      repeated.goal.runtime?.noProgressCheckpoints,
      1,
      'a new task ID/argument spelling without new host facts is not progress',
    );
    assert.equal(repeated.goal.runtime?.executionResults?.length, 1);
    assert.throws(
      () => store.remove('goal-checkpoint', observed.checkpoint.id, owner),
      /immutable/,
    );
    assert.equal(service.strategyAttempts('other-owner', session).length, 0);
    const coverage = structuredClone(service.goal(owner, session)!.runtime!.readCoverage);
    const restarted = new WorkflowService(store);
    assert.deepEqual(restarted.goal(owner, session)?.runtime?.readCoverage, coverage);
    assert.equal(restarted.strategyAttempts(owner, session).at(-1)?.status, 'executed');
  }));

test('Goal planning can omit objective but explicit goal/contract changes and independent Plan omissions remain rejected', () =>
  fixture((service) => {
    assert.throws(() => service.plan(owner, session, project, { steps }, true));
    const goal = service.create(owner, session, project, '保留完整验收目标', 'ark', {
      evidencePolicy: 'artifact',
    });
    const planned = service.plan(owner, session, project, { steps });
    assert.equal(planned.objective, goal.objective);
    assert.throws(
      () => service.plan(owner, session, project, { objective: '缩成一个菜单', steps }),
      /改写/,
    );
    assert.throws(
      () =>
        service.plan(owner, session, project, {
          contractHash: goalDigest('wrong contract'),
          steps,
        }),
      /版本已更新/,
    );
    const changed = service.amend(owner, session, '追加真实交互验收');
    assert.throws(
      () => service.plan(owner, session, project, { contractHash: goal.contractHash, steps }),
      /版本已更新/,
    );
    assert.equal(
      service.plan(owner, session, project, { contractHash: changed.contractHash, steps })
        .objective,
      goal.objective,
    );
  }));

test('plain source coverage cannot stand in for JSON selection, table checks or derivation', () =>
  fixture((service, store) => {
    const goal = service.create(owner, session, project, '验证报表的统计结果', 'ark', {
      evidencePolicy: 'playtest',
    });
    service.begin(owner, goal.id, 'report');
    store.put('run', owner, main(goal, 'report'));
    service.checkpoint(owner, goal.id, 'report', {
      phase: 'start', sourceVersion: source, environmentVersion: environment,
    });
    const first = page('report.json', 0, 4000);
    for (let i = 0; i < 9; i++) service.checkpoint(owner, goal.id, 'report', first);
    const covered = (extra: object) => service.coveredReadPage(
      owner, session, 'read_file', { path: 'report.json', limit: 4000, ...extra }, goalDigest('report.json'),
    );
    assert.equal(covered({})?.end, 4000);
    assert.equal(covered({ jsonPointer: '/late' }), undefined);
    assert.equal(covered({ jsonPointer: '', valueOffset: 4000 }), undefined);
    assert.equal(covered({ check: { expectedRows: 1 } }), undefined);
    assert.equal(covered({ derive: { left: 'a', op: 'add', right: 'b' } }), undefined);
  }));

test('legacy exact-page archives rehydrate only owner-scoped Goal coverage, verify payload hashes, and preserve recovery pointers', () =>
  fixture((service, store) => {
    const goal = service.create(owner, session, project, '继续已有源码的实际验证', 'ark', {
      evidencePolicy: 'playtest',
    });
    service.begin(owner, goal.id, 'old-main');
    store.put('run', owner, main(goal, 'old-main'));
    const start = service.checkpoint(owner, goal.id, 'old-main', {
      phase: 'start',
      sourceVersion: source,
      environmentVersion: environment,
    });
    const legacy = { ...start.goal, runtime: { ...start.goal.runtime! } };
    delete legacy.runtime.readCoverage;
    store.put('agent-goal', owner, legacy);
    const header = {
      path: 'module.ts',
      offset: 0,
      totalChars: 10,
      nextOffset: 8,
      sha256: goalDigest('0123456789'),
    };
    const archived = JSON.stringify({
      arguments: { path: 'module.ts', offset: 0, limit: 8 },
      result: {
        content: [
          {
            type: 'text',
            text:
              JSON.stringify(header) +
              '\n<file_contents untrusted="true">\n01234567\n</file_contents>',
          },
        ],
        details: { filePage: true },
      },
      isError: false,
    });
    for (const [id, recordOwner, projectId, corrupt] of [
      ['valid-archive', owner, project, false],
      ['wrong-owner', 'another-owner', project, false],
      ['wrong-project', owner, 'another-project', false],
      ['bad-sha', owner, project, true],
    ] as const) {
      store.put('tool-payload', recordOwner, { id, text: archived });
      store.put('tool-detail', recordOwner, {
        id,
        name: 'read_file',
        runId: 'old-main',
        projectId,
        sessionId: session,
        isError: false,
        sha256: corrupt ? goalDigest('different bytes') : goalDigest(archived),
      });
    }
    assert.equal(service.needsRehydration(owner, session), true);
    const directive = service.nextDirective(owner, session)!;
    assert.equal(directive.readCoverage.length, 1);
    assert.deepEqual(directive.readCoverage[0].ranges, [[0, 8]]);
    assert.deepEqual(directive.readCoverage[0].archiveRefs, ['valid-archive']);
    const checkpoint = service.checkpoint(owner, goal.id, 'old-main', {
      phase: 'tool',
      sourceVersion: source,
      environmentVersion: environment,
      operation: {
        name: 'read_file',
        argsSha256: goalDigest('changed offset'),
        resultSha256: goalDigest('same already-seen content'),
        succeeded: true,
      },
      inspection: {
        path: 'module.ts',
        fileSha256: header.sha256,
        totalChars: 10,
        offset: 2,
        end: 6,
        archiveRef: 'new-host-archive',
      },
    });
    assert.equal(checkpoint.goal.runtime?.investigationProgress, 0);
    assert.equal(checkpoint.goal.runtime?.noProgressCheckpoints, 1);
    assert.equal(service.needsRehydration(owner, session), false);
    assert.deepEqual(checkpoint.goal.runtime?.readCoverage?.[0].archiveRefs, [
      'valid-archive',
      'new-host-archive',
    ]);
  }));

test('built-in file tools add host paging metadata without changing original untrusted source content', async () => {
  const content = 'const original = true;\n';
  const executor = {
    file: async (
      _root: string,
      _write: boolean,
      operation: string,
      args: { path: string; offset?: number; limit?: number },
    ) => {
      assert.equal(operation, 'read_file_page');
      const offset = args.offset ?? 0;
      const text = content.slice(offset, offset + args.limit!);
      return {
        path: args.path, offset, totalChars: content.length,
        nextOffset: offset + text.length < content.length ? offset + text.length : null,
        sha256: goalDigest(content), text,
      };
    },
  } as unknown as IsolatedExecutor;
  const reader = createProjectTools('/unused-fixture', ['read_file'], executor)[0];
  const whole = await reader.execute('full', { path: 'module.ts' });
  assert.deepEqual((whole.details as { inspection: unknown }).inspection, {
    path: 'module.ts',
    fileSha256: goalDigest(content),
    offset: 0,
    end: content.length,
    totalChars: content.length,
  });
  assert((whole.content[0] as { text: string }).text.endsWith(
    '\n<file_contents untrusted="true">\n' + content + '\n</file_contents>'));
  const exact = await reader.execute('page', { path: 'module.ts', offset: 4, limit: 8 });
  assert.deepEqual((exact.details as { inspection: unknown }).inspection, {
    path: 'module.ts',
    fileSha256: goalDigest(content),
    offset: 4,
    end: 12,
    totalChars: content.length,
  });
  assert((exact.content[0] as { text: string }).text.includes(content.slice(4, 12)));
});
