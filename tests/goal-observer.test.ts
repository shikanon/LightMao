import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, CloudBootstrap, GoalEvidence, Run } from '../packages/shared/types.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { GoalObserver, goalReferencePage } from '../apps/agent/goal-observer.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';

test('completed reference analysis is durable investigation, never game acceptance; repeated coverage still stops', () =>
  fixture(async ({ observer, workflows, stops }) => {
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    for (let i = 0; i < 24; i++) {
      await observer.after(
        'get_perception_result',
        { jobId: id },
        true,
        undefined,
        [],
        false,
        sha('result-' + i),
        undefined,
        {
          referenceObservation: {
            kind: 'reference-perception',
            ref: id,
            purpose: 'vision',
            sourceSha256: sha('video'),
            coverageSha256: sha('actual media coverage ' + i),
            resultSha256: sha('observations ' + i),
          },
        },
      );
    }
    const goal = workflows.goal(owner, session)!;
    assert.equal(goal.status, 'active');
    assert.equal(goal.runtime?.investigationProgress, 24);
    assert.equal(goal.runtime?.noProgressCheckpoints, 24);
    assert.deepEqual(goal.runtime?.verifiedEvidence, []);
    assert.equal(goal.completion, undefined);
    assert.equal(stops.length, 0);
    for (let i = 0; i < 16; i++)
      await observer.after(
        'get_perception_result',
        { jobId: id, nonce: i },
        true,
        undefined,
        [],
        false,
        sha('changed envelope ' + i),
        undefined,
        {
          referenceObservation: {
            kind: 'reference-perception',
            ref: id,
            purpose: 'vision',
            sourceSha256: sha('video'),
            coverageSha256: sha('actual media coverage 23'),
            resultSha256: sha('changed prose ' + i),
          },
        },
      );
    assert.equal(workflows.goal(owner, session)!.status, 'blocked');
    assert.equal(stops.length, 1);
  }));

test('a known preview resource wait creates no fake runtime error or progress, while actual failed execution still does', () =>
  fixture(async ({ observer, workflows }) => {
    const before = workflows.goal(owner, session)!;
    await observer.after(
      'run_browser_playtest',
      {},
      false,
      '预览席位满，未启动',
      [],
      true,
      sha('not-started-resource'),
    );
    const waiting = workflows.goal(owner, session)!;
    assert.equal(waiting.status, 'active');
    assert.deepEqual(waiting.runtime?.activeErrors, before.runtime?.activeErrors);
    assert.deepEqual(waiting.runtime?.verifiedEvidence, before.runtime?.verifiedEvidence);
    assert.equal(waiting.runtime?.repeatedFailure, before.runtime?.repeatedFailure);
    assert.equal(waiting.runtime?.noProgressCheckpoints, before.runtime?.noProgressCheckpoints);
    assert.equal(
      waiting.runtime?.lastProgressCheckpointId,
      before.runtime?.lastProgressCheckpointId,
    );
    await observer.after(
      'run_browser_playtest',
      {},
      false,
      '真实入口加载TypeError',
      [],
      false,
      sha('actual-failed-execution'),
    );
    const failed = workflows.goal(owner, session)!;
    assert.deepEqual(failed.runtime?.activeErrors, ['真实入口加载TypeError']);
    assert.equal(failed.runtime?.repeatedFailure, (waiting.runtime?.repeatedFailure || 0) + 1);
    assert.deepEqual(failed.runtime?.verifiedEvidence, []);
    assert.equal(failed.completion, undefined);
  }));

test('generic errors distinguish tool, target and underlying cause, with a retry ledger independent of limits', () =>
  fixture(async ({ observer, workflows }) => {
    const fail = async (name: string, path: string, cause: string, offset: number) => {
      await observer.after(name, { path, offset }, false, '工具执行失败', [], false,
        sha('envelope-' + offset), undefined, { failureDetailSha256: sha(cause) });
      return workflows.goal(owner, session)!.runtime!;
    };
    const initial = await fail('read_file', 'a', 'denied', 1);
    assert.equal((await fail('read_file', 'b', 'denied', 2)).repeatedFailure, 1);
    assert.equal((await fail('read_file', 'a', 'missing', 3)).repeatedFailure, 1);
    assert.equal((await fail('search_project', 'a', 'denied', 4)).repeatedFailure, 1);
    const retry = await fail('read_file', 'a', 'denied', 5);
    assert.equal(retry.failureSignature, initial.failureSignature);
    assert.equal(retry.repeatedFailure, 2);
    assert.equal(retry.failureCounts?.length, 4);
    assert.equal(retry.action, 'continue');
  }));

test('shell observations invalidate evidence only when source changes and cannot grant acceptance', () =>
  fixture(async ({ observer, workflows, source, cloud }) => {
    await observer.after('run_browser_playtest', {}, true, undefined, [
      { kind: 'playtest', ref: 'prior-version', sha256: source.snapshot().sha256 },
    ]);
    const read = { command: 'pwd' };
    assert.equal((await observer.before('bash', read, cloud)).allowed, true);
    await observer.after('bash', read, true, undefined);
    assert.equal(workflows.goal(owner, session)!.runtime!.verifiedEvidence.length, 1);
    for (const name of ['bash', 'powershell', 'process_write']) {
      const args = name === 'process_write' ? { process_id: 'test-id' } : { command: 'echo ok > ui.gd' };
      assert.equal((await observer.before(name, args, cloud)).allowed, true);
      source.files['ui.gd'] = name;
      const { goal } = await observer.after(name, args, true, undefined);
      assert.equal(goal.runtime!.sourceVersion, source.snapshot().sha256);
      assert.notEqual(goal.runtime!.action, 'rebase');
      assert.deepEqual(goal.runtime!.verifiedEvidence, []);
      assert.equal(goal.completion, undefined);
    }
  }));

for (const name of ['promote_visual_candidate', 'delete_file']) {
  test(name + ' refreshes the real source and invalidates evidence without external drift', () =>
    fixture(async ({ observer, workflows, source, cloud }) => {
      await observer.after('run_browser_playtest', {}, true, undefined, [
        { kind: 'playtest', ref: 'prior-version', sha256: source.snapshot().sha256 },
      ]);
      const previous = workflows.goal(owner, session)!.runtime!;
      assert.equal(previous.verifiedEvidence.length, 1);
      const args = { path: 'ui.gd', action: 'promote', reviewId: 'result' };
      assert.equal((await observer.before(name, args, cloud)).allowed, true);
      if (name === 'delete_file') delete source.files[args.path];
      else source.files[args.path] = 'verified candidate';
      const { goal } = await observer.after(name, args, true, undefined);
      assert.equal(goal.runtime!.sourceVersion, source.snapshot().sha256);
      assert.notEqual(goal.runtime!.sourceVersion, previous.sourceVersion);
      assert.deepEqual(goal.runtime!.verifiedEvidence, []);
      assert.equal(goal.completion, undefined);
      assert.equal((await observer.before('read_file', { path: 'main.gd' }, cloud)).allowed, true);
    }));
}

test('documentation writes update actual source identity without clearing playtest stagnation or failures', () =>
  fixture(async ({ observer, workflows, source, cloud }) => {
    await observer.after('run_browser_playtest', {}, true, undefined, [
      { kind: 'playtest', ref: 'before-note', sha256: source.snapshot().sha256 },
    ]);
    await observer.after('run_browser_playtest', {}, false, 'actual input failure');
    const original = workflows.goal(owner, session)!.runtime!;
    assert.equal(original.verifiedEvidence.length, 1);
    for (const path of ['tmp/gate-probe.txt', 'docs/observed-evidence.md', 'docs/coverage.json']) {
      const previous = workflows.goal(owner, session)!.runtime!;
      const args = { path, content: 'new notes about the same blocked implementation' };
      assert.equal((await observer.before('write_file', args, cloud)).allowed, true);
      source.files[path] = args.content;
      const written = await observer.after('write_file', args, true, undefined);
      const current = written.goal.runtime!;
      assert.notEqual(current.sourceVersion, previous.sourceVersion);
      assert.equal(current.sourceVersion, source.snapshot().sha256);
      assert.equal(current.noProgressCheckpoints, previous.noProgressCheckpoints + 1);
      assert.equal(current.lastProgressCheckpointId, original.lastProgressCheckpointId);
      assert.equal(current.lastProgressAt, original.lastProgressAt);
      assert.equal(current.repeatedFailure, original.repeatedFailure);
      assert.deepEqual(current.activeErrors, ['actual input failure']);
      assert.deepEqual(current.verifiedEvidence, []);
      assert.equal(written.goal.completion, undefined);
    }
    const contract = { path: 'docs/game-contract.json', content: '{"newObservedRule":true}' };
    assert.equal((await observer.before('write_file', contract, cloud)).allowed, true);
    source.files[contract.path] = contract.content;
    const changed = await observer.after('write_file', contract, true, undefined);
    assert.equal(changed.goal.runtime!.noProgressCheckpoints, 0);
    assert.equal(changed.goal.runtime!.lastProgressCheckpointId, changed.checkpoint.id);
    assert.deepEqual(changed.goal.runtime!.activeErrors, ['actual input failure']);
    assert.equal(changed.goal.completion, undefined);
  }));

test('mixed documentation and implementation deltas retain actual source progress', () =>
  fixture(async ({ observer, workflows, source, cloud }) => {
    await observer.after('run_browser_playtest', {}, false, 'actual runtime failure');
    const args = { path: 'docs/observed-evidence.md', content: 'notes alongside repair' };
    assert.equal((await observer.before('write_file', args, cloud)).allowed, true);
    source.files[args.path] = args.content;
    source.files['main.gd'] = 'actual implementation repair';
    const written = await observer.after('write_file', args, true, undefined);
    assert.equal(written.goal.runtime!.noProgressCheckpoints, 0);
    assert.equal(written.goal.runtime!.lastProgressCheckpointId, written.checkpoint.id);
    assert.deepEqual(written.goal.runtime!.activeErrors, ['actual runtime failure']);
    assert.equal(workflows.goal(owner, session)!.completion, undefined);
  }, () => ['docs/observed-evidence.md', 'main.gd']));

test('documentation deliverables still count as progress for artifact Goals', () =>
  fixture(async ({ observer, source, cloud }) => {
    const args = { path: 'docs/report.md', content: 'requested report bytes' };
    assert.equal((await observer.before('write_file', args, cloud)).allowed, true);
    source.files[args.path] = args.content;
    const written = await observer.after('write_file', args, true, undefined);
    assert.equal(written.goal.runtime!.noProgressCheckpoints, 0);
    assert.equal(written.goal.runtime!.lastProgressCheckpointId, written.checkpoint.id);
    assert.equal(written.goal.completion, undefined);
  }, undefined, 'artifact'));

for (const toolName of ['read_file', 'search_project'] as const)
  test(`${toolName} coverage checks the actual file manifest; overlapping snippets and forged metadata never become core progress`, async () =>
    fixture(async ({ observer, workflows, cloud }) => {
      const base = {
        path: 'main.gd',
        fileSha256: sha('original'),
        totalChars: 8,
        archiveRef: 'host-original-archive',
      };
      for (const [index, inspection] of [
        { ...base, offset: 0, end: 4 },
        { ...base, offset: 1, end: 3 },
        { ...base, offset: 4, end: 8, fileSha256: sha('forged other bytes') },
      ].entries()) {
        const args =
          toolName === 'search_project'
            ? { path: '.', query: 'literal-' + index }
            : {
                path: 'main.gd',
                offset: inspection.offset,
                limit: inspection.end - inspection.offset,
              };
        assert.equal((await observer.before(toolName, args, cloud)).allowed, true);
        await observer.after(
          toolName,
          args,
          true,
          undefined,
          [],
          false,
          sha('page-' + index),
          undefined,
          { inspection },
        );
      }
      const goal = workflows.goal(owner, session)!;
      assert.deepEqual(goal.runtime?.readCoverage?.[0].ranges, [[0, 4]]);
      assert.deepEqual(goal.runtime?.readCoverage?.[0].archiveRefs, ['host-original-archive']);
      assert.equal(goal.runtime?.investigationProgress, 1);
      assert.equal(goal.runtime?.noProgressCheckpoints, 3);
      assert.equal(goal.runtime?.lastProgressCheckpointId, undefined);
    }));

test('builtin subagent transcript pages can exceed 64 fresh inspections without a core-completion claim or child filesystem fingerprint', () =>
  fixture(async ({ observer, workflows, cloud, source, stops }) => {
    const taskId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const base = {
      origin: 'subagent-log' as const,
      path: `subagent/${taskId}/transcript`,
      fileSha256: sha('actual complete child transcript'),
      totalChars: 32768,
    };
    const initialFingerprints = source.calls;
    for (let index = 0; index < 128; index++) {
      const args = { taskId, offset: index * 256 };
      assert.equal((await observer.before('read_subagent_log', args, cloud)).allowed, true);
      await observer.after(
        'read_subagent_log',
        args,
        true,
        undefined,
        [],
        false,
        sha('wrapper-' + index),
        undefined,
        { inspection: { ...base, offset: index * 256, end: (index + 1) * 256 } },
      );
    }
    let goal = workflows.goal(owner, session)!;
    assert.equal(goal.status, 'active');
    assert.equal(goal.runtime?.action, 'continue');
    assert.equal(goal.runtime?.investigationProgress, 128);
    assert.equal(goal.runtime?.noProgressCheckpoints, 128);
    assert.equal(goal.runtime?.staleInvestigationCheckpoints, 0);
    assert.deepEqual(goal.runtime?.readCoverage?.[0].ranges, [[0, 32768]]);
    assert.deepEqual(goal.runtime?.verifiedEvidence, []);
    assert.equal(goal.runtime?.lastProgressCheckpointId, undefined);
    assert.equal(goal.completion, undefined);
    assert.equal(
      source.calls,
      initialFingerprints,
      'child logs must not be fingerprinted as files in the main project',
    );
    assert.deepEqual(stops, []);
    for (let index = 0; index < 8; index++)
      await observer.after(
        'read_subagent_log',
        { taskId, offset: index },
        true,
        undefined,
        [],
        false,
        sha('new wrapper same bytes ' + index),
        undefined,
        { inspection: { ...base, offset: index, end: index + 256 } },
      );
    goal = workflows.goal(owner, session)!;
    assert.equal(goal.runtime?.investigationProgress, 128);
    assert.equal(goal.runtime?.staleInvestigationCheckpoints, 8);
    assert(
      workflows
        .projectTools(owner, session, [{ name: 'read_subagent_log' }])
        .some((t) => t.name === 'read_subagent_log'),
      'range-aware logs remain available to seek a truly new range/version',
    );
    assert.deepEqual(goal.runtime?.verifiedEvidence, []);
    assert.equal(goal.completion, undefined);
  }));

test('private diff and working-memory reads cannot mint Main inspection/quality progress by changing task IDs, refs or claimed evidence', () =>
  fixture(async ({ observer, workflows, cloud, source }) => {
    await observer.after(
      'run_browser_playtest',
      {},
      true,
      undefined,
      [evidence(source, 'original-host-verification')],
      false,
      sha('actual-host-result'),
    );
    const initial = workflows.goal(owner, session)!,
      sourceCalls = source.calls;
    for (const [index, name] of [
      'read_subagent_changes',
      'read_subagent_memory',
      'update_subagent_memory',
      'record_subagent_disposition',
      'read_subagent_changes',
      'read_subagent_memory',
      'update_subagent_memory',
    ].entries()) {
      await observer.after(
        name,
        { taskId: `new-task-${index}`, ref: sha('new-ref-' + index), offset: index * 100 },
        true,
        undefined,
        [evidence(source, 'forged-private-acceptance-' + index)],
        false,
        sha('new-wrapper-' + index),
        undefined,
        {
          inspection: {
            origin: 'project-file',
            path: 'main.gd',
            fileSha256: sha('original'),
            offset: 0,
            end: 8,
            totalChars: 8,
          },
        },
      );
    }
    const current = workflows.goal(owner, session)!;
    assert.deepEqual(current.runtime?.verifiedEvidence, initial.runtime?.verifiedEvidence);
    assert.deepEqual(current.runtime?.readCoverage, initial.runtime?.readCoverage);
    assert.equal(current.runtime?.investigationProgress, initial.runtime?.investigationProgress);
    assert.equal(
      current.runtime?.lastProgressCheckpointId,
      initial.runtime?.lastProgressCheckpointId,
    );
    assert.equal(
      current.runtime?.noProgressCheckpoints,
      (initial.runtime?.noProgressCheckpoints || 0) + 7,
    );
    assert.equal(
      source.calls,
      sourceCalls,
      'private files are never fingerprinted as current Main source',
    );
    assert.equal(current.completion, undefined);
    assert.equal(
      (await observer.before('read_subagent_changes', { taskId: 'data-only' }, cloud)).allowed,
      true,
    );
  }));

test('subagent log coverage accepts only matching builtin task/detail/range metadata and rejects foreign origins, malformed paths and out-of-bounds pages', () =>
  fixture(async ({ observer, workflows }) => {
    const taskId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      ref = sha('actual child tool detail');
    const args = { taskId, detailRef: ref, offset: 0 };
    const base = {
      origin: 'subagent-log' as const,
      path: `subagent/${taskId}/tool/${ref}`,
      archiveRef: ref,
      fileSha256: sha('actual full child tool text'),
      offset: 0,
      end: 100,
      totalChars: 32000,
    };
    await observer.after(
      'read_subagent_log',
      args,
      true,
      undefined,
      [],
      false,
      sha('actual wrapper'),
      undefined,
      { inspection: base },
    );
    assert.deepEqual(workflows.goal(owner, session)?.runtime?.readCoverage?.[0].ranges, [[0, 100]]);
    const invalid = [
      { name: 'mcp_read_subagent_log', args, inspection: { ...base, offset: 100, end: 200 } },
      { name: 'read_file', args, inspection: { ...base, offset: 100, end: 200 } },
      {
        name: 'read_subagent_log',
        args: { ...args, taskId: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
        inspection: { ...base, offset: 100, end: 200 },
      },
      {
        name: 'read_subagent_log',
        args: { ...args, detailRef: sha('foreign detail') },
        inspection: { ...base, offset: 100, end: 200 },
      },
      {
        name: 'read_subagent_log',
        args: { ...args, offset: 100 },
        inspection: { ...base, end: 200 },
      },
      { name: 'read_subagent_log', args, inspection: { ...base, end: 32001 } },
      {
        name: 'read_subagent_log',
        args,
        inspection: { ...base, origin: 'project-file', end: 200 },
      },
      {
        name: 'read_subagent_log',
        args,
        inspection: { ...base, origin: 'tool-archive', path: `archive/${ref}`, end: 200 },
      },
      {
        name: 'read_subagent_log',
        args,
        inspection: { ...base, path: 'subagent/not-valid/transcript', end: 200 },
      },
    ];
    for (const [index, value] of invalid.entries())
      await observer.after(
        value.name,
        value.args,
        true,
        undefined,
        [],
        false,
        sha('forged wrapper ' + index),
        undefined,
        { inspection: value.inspection as any },
      );
    const goal = workflows.goal(owner, session)!;
    assert.equal(goal.runtime?.investigationProgress, 1);
    assert.equal(goal.runtime?.readCoverage?.length, 1);
    assert.deepEqual(goal.runtime?.readCoverage?.[0].ranges, [[0, 100]]);
    assert.deepEqual(goal.runtime?.readCoverage?.[0].archiveRefs, [ref]);
    assert.deepEqual(goal.runtime?.verifiedEvidence, []);
    assert.equal(goal.runtime?.lastProgressCheckpointId, undefined);
    assert.equal(goal.completion, undefined);
  }));

const owner = 'observer-owner',
  session = 'session',
  project = 'project',
  run = 'run';
const objective = '实现战中随机选技，五波敌人与Boss，并实际试玩核验';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const bootstrap = (): CloudBootstrap => ({
  user: {
    id: owner,
    name: 'Fixture',
    email: 'fixture@example.test',
    role: 'member',
    status: 'active',
    createdAt: '2026-11-02T00:00:00.000Z',
  },
  permissions: { mode: 'full', revision: 1 },
  plugins: [],
  skills: [],
  assets: [],
  model: {
    alias: 'ark',
    label: 'DeepSeek',
    modelId: 'deepseek-fixture',
    enabled: true,
    revision: 1,
  },
  arkConfigured: false,
  demoAllowed: false,
});

/** Only the isolated read-only fingerprint boundary is fake; workflow and trace persistence are real. */
class Fingerprints {
  files: Record<string, string> = { 'main.gd': 'original', 'ui.gd': 'original UI' };
  calls = 0;
  active = 0;
  maximumActive = 0;
  private gates: { entered: () => void; released: Promise<void> }[] = [];
  snapshot(): EngineSnapshot {
    const files = Object.entries(this.files)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), sha256: sha(text) }));
    return {
      files,
      totalBytes: files.reduce((total, file) => total + file.bytes, 0),
      sha256: sha(JSON.stringify(files)),
      excluded: [],
      excludedCount: 0,
    };
  }
  holdNext() {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.gates.push({ entered, released });
    return { started, release };
  }
  async file<T>(
    _root: string,
    writable: boolean,
    operation: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<T> {
    assert.equal(writable, false, 'observation must never write the project');
    assert.equal(operation, 'fingerprint_project');
    assert.deepEqual(args, {});
    signal.throwIfAborted();
    this.calls++;
    this.active++;
    this.maximumActive = Math.max(this.maximumActive, this.active);
    const snapshot = this.snapshot(),
      gate = this.gates.shift();
    try {
      gate?.entered();
      await gate?.released;
      signal.throwIfAborted();
      return snapshot as T;
    } finally {
      this.active--;
    }
  }
}

async function fixture(
  fn: (context: {
    observer: GoalObserver;
    workflows: WorkflowService;
    archive: ToolContextArchive;
    traces: TraceService;
    source: Fingerprints;
    cloud: CloudBootstrap;
    stops: string[];
    newObserver: (runId: string) => GoalObserver;
  }) => Promise<void>,
  expectedPaths?: (name: string, args: unknown) => string[],
  evidencePolicy: AgentGoal['evidencePolicy'] = 'playtest',
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-goal-observer-'));
  const store = new Store(join(dir, 'db')),
    workflows = new WorkflowService(store),
    traces = new TraceService(store);
  const created = workflows.create(owner, session, project, objective, 'ark', {
    evidencePolicy,
  });
  const goal = workflows.begin(owner, created.id, run);
  const source = new Fingerprints(),
    cloud = bootstrap(),
    stops: string[] = [];
  const observers: GoalObserver[] = [];
  const newObserver = (runId: string) => {
    traces.start({ owner, project, session, run: runId }, { goalId: goal.id });
    const observer = new GoalObserver({
      owner,
      session,
      run: runId,
      goal: workflows.goal(owner, session)!,
      root: join(dir, 'project'),
      backend: 'https://backend.example.test',
      projectRevision: 1,
      executor: source as unknown as IsolatedExecutor,
      workflows,
      traces,
      signal: new AbortController().signal,
      stop: (reason) => {
        stops.push(reason);
      },
      collaboration: () => ({
        unresolvedChildren: 0,
        conflictedLeases: 0,
        contradictedChildren: 0,
      }),
      expectedPaths,
    });
    observers.push(observer);
    return observer;
  };
  const observer = newObserver(run);
  try {
    await observer.start(cloud);
    await fn({ observer, workflows, archive: new ToolContextArchive(store), traces, source, cloud, stops, newObserver });
  } finally {
    for (const observer of observers) observer.dispose();
    traces.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
const evidence = (
  source: Fingerprints,
  ref = 'actual-playtest',
): GoalEvidence & { sha256: string } => ({
  kind: 'playtest',
  ref,
  sha256: source.snapshot().sha256,
  summary: 'Trusted verifier fixture: real inputs and assertions already checked by the caller',
});

for (const nextOperation of [
  'failed-execution',
  'real-source-write',
  'failed-restoration',
  'unverified-restoration',
  'search-restoration',
] as const)
  test(`a resumed Goal saves its rolling plan without replaying old loop guards; ${nextOperation} retains its real classification`, () =>
    fixture(async ({ observer, workflows, traces, source, cloud, stops, newObserver }) => {
      const main = (goal: AgentGoal, id: string, status: Run['status'] = 'completed'): Run => ({
        id,
        goalId: goal.id,
        sessionId: session,
        projectId: project,
        mode: 'ark',
        workMode: 'goal',
        status,
        prompt: goal.objective,
        text: 'Fixture lifecycle only; no claim of completion.',
        startedAt: goal.createdAt,
      });
      const initial = workflows.goal(owner, session)!;
      await observer.after(
        'read_file',
        { path: 'main.gd', offset: 0, limit: 8 },
        true,
        undefined,
        [],
        false,
        sha('read-result'),
        undefined,
        {
          inspection: {
            path: 'main.gd',
            fileSha256: sha('original'),
            offset: 0,
            end: 8,
            totalChars: 8,
            archiveRef: 'original-read-archive',
          },
        },
      );
      const archiveRef = sha('old-runtime-log');
      const archiveInspection = {
        origin: 'tool-archive' as const,
        path: 'archive/' + archiveRef,
        archiveRef,
        fileSha256: sha('old verified log bytes'),
        offset: 0,
        end: 8,
        totalChars: 8,
      };
      await observer.after(
        'read_tool_result',
        { ref: archiveRef, limit: 8 },
        true,
        undefined,
        [],
        false,
        sha('log read'),
        undefined,
        { inspection: archiveInspection },
      );
      workflows.enableSupervision(owner, session);
      workflows.finishRun(owner, main(initial, run));
      const proposal = workflows.startReview(
        owner,
        session,
        workflows.goal(owner, session)!.revision,
      );
      workflows.recordReview(owner, session, proposal.intent.id, {
        action: 'change_strategy',
        summary: '使用实际运行诊断后修复，不再重复读取。',
        alternatives: ['核对实际运行失败，再实施有依据的源码修改。'],
      });
      const failureRun = 'failed-core-run';
      workflows.begin(owner, initial.id, failureRun);
      const failing = newObserver(failureRun);
      await failing.start(cloud);
      for (let index = 0; index < 5; index++) {
        const args = { entry: 'index.html', maxSteps: 30 + index };
        assert.equal((await failing.before('run_browser_playtest', args, cloud)).allowed, true);
        await failing.after('run_browser_playtest', args, false, '工具执行失败');
      }
      let current = workflows.goal(owner, session)!;
      assert.equal(current.status, 'blocked');
      assert.equal(current.runtime?.repeatedFailure, 5);
      workflows.finishRun(owner, main(current, failureRun, 'cancelled'));
      const stoppedReview = workflows.startReview(
        owner,
        session,
        workflows.goal(owner, session)!.revision,
      );
      workflows.recordReview(owner, session, stoppedReview.intent.id, {
        action: 'needs_user',
        summary: '保留失败记录，等待用户明确恢复原目标。',
      });
      current = workflows.goal(owner, session)!;
      assert.equal(current.status, 'blocked');
      assert.equal(workflows.due().length, 0);
      const preserved = structuredClone(current.runtime!);
      const strategyLedger = structuredClone(workflows.strategyAttempts(owner, session));
      assert(strategyLedger.length > 0, 'the actual independent proposal remains durable');
      workflows.control(owner, session, 'resume', current.revision);

      // Reach a later rolling window through real service lifecycle calls; no
      // mutable Goal cache or historical counters are rewritten by the fixture.
      for (let round = 3; round <= 4; round++) {
        const id = `administrative-empty-${round}`;
        workflows.begin(owner, initial.id, id);
        workflows.finishRun(owner, main(initial, id));
        const review = workflows.startReview(
          owner,
          session,
          workflows.goal(owner, session)!.revision,
        );
        workflows.recordReview(owner, session, review.intent.id, {
          action: 'continue',
          summary: '保留原目标，待下一窗口更新计划后执行。',
        });
      }
      const resumedRun = 'resumed-rolling-run';
      workflows.begin(owner, initial.id, resumedRun);
      const resumed = newObserver(resumedRun);
      await resumed.start(cloud);
      assert.deepEqual(
        workflows
          .projectTools(owner, session, [{ name: 'update_plan' }, { name: 'write_file' }])
          .map((tool) => tool.name),
        ['update_plan'],
      );
      assert.equal((await resumed.before('update_plan', {}, cloud)).allowed, true);
      // An invalid first planning response remains a real failure, as in the
      // runtime regression; the following saved plan must not erase it.
      await resumed.after('update_plan', {}, false, '工具执行失败');
      const beforePlan = structuredClone(workflows.goal(owner, session)!.runtime!);
      assert.equal(beforePlan.repeatedFailure, 1, 'a failed plan is not a playtest failure');
      assert(beforePlan.failureCounts?.some(f => f.signature === preserved.failureSignature && f.count === 5));
      const args = {
        contractHash: initial.contractHash,
        steps: [
          {
            id: 'repair',
            text: '根据真实失败实施修复并运行验证',
            status: 'in_progress',
            acceptance: '当前源码经实际交互验证，不以计划或文字代替',
          },
        ],
      };
      assert.equal((await resumed.before('update_plan', args, cloud)).allowed, true);
      const saved = workflows.plan(owner, session, project, args);
      const stopsBeforePlan = stops.length;
      const checkpoint = await resumed.after('update_plan', args, true, undefined);
      current = workflows.goal(owner, session)!;
      assert.equal(current.status, 'active');
      assert.equal(
        stops.length,
        stopsBeforePlan,
        'successful administrative planning must not abort the run',
      );
      assert.equal(checkpoint.checkpoint.input.operation, undefined);
      assert.equal(checkpoint.checkpoint.input.sourceVersion, source.snapshot().sha256);
      assert.equal(checkpoint.checkpoint.input.environmentVersion, beforePlan.environmentVersion);
      for (const key of [
        'noProgressCheckpoints',
        'staleInvestigationCheckpoints',
        'repeatedFailure',
        'repeatedOperation',
        'operationSignature',
        'failureSignature',
        'cycle',
        'readCoverage',
        'observedResults',
        'executionResults',
        'activeErrors',
        'strategyAttempt',
        'lastProgressAt',
        'lastProgressCheckpointId',
      ] as const)
        assert.deepEqual(
          current.runtime?.[key],
          beforePlan[key],
          `${key} must not be reset or incremented by successful planning`,
        );
      assert.deepEqual(
        workflows
          .strategyAttempts(owner, session)
          .map(({ checkpointIds: _, ...proposal }) => proposal),
        strategyLedger.map(({ checkpointIds: _, ...proposal }) => proposal),
        'the immutable proposal and its unexecuted status must be retained',
      );
      const archivedCheckpoints = new Set(
        workflows.checkpoints(owner, session, 100).map((checkpoint) => checkpoint.id),
      );
      for (const proposal of strategyLedger)
        for (const checkpointId of proposal.checkpointIds)
          assert(
            archivedCheckpoints.has(checkpointId),
            'new administrative checkpoints cannot discard historical records',
          );
      assert.deepEqual(current.runtime?.verifiedEvidence, []);
      assert.equal(current.completion, undefined);
      assert.equal(workflows.view(owner, session).plan?.revision, saved.revision);
      assert.equal(
        (
          await resumed.before(
            'update_plan',
            { ...args, steps: [{ ...args.steps[0], text: '仅改计划名称' }] },
            cloud,
          )
        ).allowed,
        false,
        'renaming the current plan cannot wash away execution debt',
      );
      assert(
        workflows
          .projectTools(owner, session, [{ name: 'update_plan' }, { name: 'write_file' }])
          .some((tool) => tool.name === 'write_file'),
      );

      if (nextOperation === 'search-restoration') {
        const query = { path: '.', query: 'original' };
        assert.equal(
          (await resumed.before('search_project', query, cloud, undefined, 'search-source'))
            .allowed,
          true,
        );
        const recovered = await resumed.after(
          'search_project',
          query,
          true,
          undefined,
          [],
          false,
          sha('real source snippet'),
          undefined,
          {
            inspection: {
              origin: 'project-file',
              path: 'main.gd',
              fileSha256: sha('original'),
              offset: 0,
              end: 8,
              totalChars: 8,
            },
          },
          'search-source',
        );
        assert.equal(recovered.goal.status, 'active');
        assert.equal(recovered.checkpoint.input.operation, undefined);
        assert.equal(
          recovered.goal.runtime?.noProgressCheckpoints,
          beforePlan.noProgressCheckpoints,
        );
        assert.equal(
          recovered.goal.runtime?.staleInvestigationCheckpoints,
          beforePlan.staleInvestigationCheckpoints,
        );
        assert.equal(recovered.goal.runtime?.repeatedFailure, beforePlan.repeatedFailure);
        assert.equal(
          recovered.goal.runtime?.lastProgressCheckpointId,
          beforePlan.lastProgressCheckpointId,
        );
        assert.equal(stops.length, stopsBeforePlan);
        assert.equal(
          (await resumed.before('read_file', { path: 'main.gd', offset: 0, limit: 8 }, cloud))
            .allowed,
          false,
          'the searched bytes are already present in this run; a new spelling cannot restore them again',
        );
        const write = { path: 'main.gd', content: 'repair based on the recovered snippet' };
        assert.equal((await resumed.before('write_file', write, cloud)).allowed, true);
        source.files['main.gd'] = write.content;
        const changed = await resumed.after('write_file', write, true, undefined);
        assert.equal(changed.goal.runtime?.lastProgressCheckpointId, changed.checkpoint.id);
        assert.equal(changed.goal.runtime?.repeatedFailure, beforePlan.repeatedFailure);
        assert.equal(changed.goal.completion, undefined);
        return;
      }

      // A long-lived Goal read this source in an earlier run, but the resumed
      // Main no longer has those bytes. Historical loop debt must not prevent
      // restoring the exact source needed for the next repair.
      const reread = { path: 'main.gd', offset: 0, limit: 8 };
      assert.equal(
        (await resumed.before('read_file', reread, cloud, undefined, 'read-original')).allowed,
        true,
      );
      assert.equal(
        (await resumed.before('read_file', reread, cloud, undefined, 'parallel-read')).allowed,
        false,
        'identical parallel requests cannot reserve another restoration',
      );
      const duplicate = await resumed.after(
        'read_file',
        reread,
        false,
        '同一区间正在补读，未启动',
        [],
        false,
        undefined,
        undefined,
        undefined,
        'parallel-read',
      );
      assert.equal(duplicate.checkpoint.input.operation, undefined);
      assert.equal(duplicate.goal.runtime?.repeatedFailure, beforePlan.repeatedFailure);
      assert.equal(stops.length, stopsBeforePlan, 'the duplicate cannot cancel the admitted read');
      const restored = await resumed.after(
        'read_file',
        reread,
        nextOperation !== 'failed-restoration',
        nextOperation === 'failed-restoration' ? '实际读取失败' : undefined,
        [],
        false,
        sha('restored original bytes'),
        undefined,
        {
          inspection: {
            path: 'main.gd',
            fileSha256: sha(
              nextOperation === 'unverified-restoration' ? 'forged bytes' : 'original',
            ),
            offset: 0,
            end: 8,
            totalChars: 8,
          },
        },
        'read-original',
      );
      if (nextOperation === 'failed-restoration' || nextOperation === 'unverified-restoration') {
        assert(
          restored.checkpoint.input.operation,
          'failed or unverified reads are never context restoration',
        );
        assert.equal(
          restored.goal.runtime?.noProgressCheckpoints,
          beforePlan.noProgressCheckpoints + 1,
        );
        assert.deepEqual(restored.goal.runtime?.readCoverage, beforePlan.readCoverage);
        assert.equal(
          restored.goal.runtime?.lastProgressCheckpointId,
          beforePlan.lastProgressCheckpointId,
        );
        assert(
          !traces
            .events(owner, resumedRun)
            .events.some((event) => event.kind === 'goal.context_restored'),
        );
        assert.equal(restored.goal.completion, undefined);
        return;
      }
      assert.equal(restored.goal.status, 'active');
      assert.equal(restored.checkpoint.input.operation, undefined);
      assert.equal(stops.length, stopsBeforePlan);
      for (const key of [
        'noProgressCheckpoints',
        'staleInvestigationCheckpoints',
        'repeatedFailure',
        'repeatedOperation',
        'cycle',
        'readCoverage',
        'lastProgressCheckpointId',
      ] as const)
        assert.deepEqual(restored.goal.runtime?.[key], beforePlan[key], key);
      assert.equal(restored.goal.completion, undefined);
      assert.equal(
        (await resumed.before('read_file', { ...reread, offset: 2, limit: 4 }, cloud)).allowed,
        false,
        'changing the offset cannot replay bytes already restored in this run',
      );
      assert(
        traces
          .events(owner, resumedRun)
          .events.some((event) => event.kind === 'goal.context_restored'),
      );
      const archiveArgs = { ref: archiveRef, limit: 8 };
      assert.equal((await resumed.before('read_tool_result', archiveArgs, cloud)).allowed, true);
      const restoredArchive = await resumed.after(
        'read_tool_result',
        archiveArgs,
        true,
        undefined,
        [],
        false,
        sha('log read again'),
        undefined,
        { inspection: archiveInspection },
      );
      assert.equal(restoredArchive.checkpoint.input.operation, undefined);
      assert.equal(
        restoredArchive.goal.runtime?.noProgressCheckpoints,
        beforePlan.noProgressCheckpoints,
      );
      assert.equal(restoredArchive.goal.runtime?.repeatedFailure, beforePlan.repeatedFailure);
      assert.deepEqual(restoredArchive.goal.runtime?.readCoverage, beforePlan.readCoverage);
      const successfulCheck = await resumed.after(
        'inspect_game_asset_pixels',
        { path: 'existing.png' },
        true,
        undefined,
      );
      assert.equal(
        successfulCheck.goal.status,
        'active',
        'an actually successful tool cannot be stopped solely by old failure count',
      );
      assert.equal(successfulCheck.goal.runtime?.repeatedFailure, beforePlan.repeatedFailure);
      assert.equal(
        successfulCheck.goal.runtime?.noProgressCheckpoints,
        beforePlan.noProgressCheckpoints + 1,
      );
      assert.equal(
        successfulCheck.goal.runtime?.lastProgressCheckpointId,
        beforePlan.lastProgressCheckpointId,
      );
      assert.equal(stops.length, stopsBeforePlan);

      if (nextOperation === 'real-source-write') {
        const write = { path: 'main.gd', content: 'actual repaired source bytes' };
        assert.equal((await resumed.before('write_file', write, cloud)).allowed, true);
        source.files['main.gd'] = write.content;
        const written = await resumed.after('write_file', write, true, undefined);
        current = written.goal;
        assert.equal(current.status, 'active');
        assert.equal(current.runtime?.noProgressCheckpoints, 0);
        assert.equal(current.runtime?.staleInvestigationCheckpoints, 0);
        assert.equal(current.runtime?.lastProgressCheckpointId, written.checkpoint.id);
        assert.equal(
          current.runtime?.repeatedFailure,
          beforePlan.repeatedFailure,
          'a write cannot hide known failures',
        );
        assert.deepEqual(current.runtime?.activeErrors, beforePlan.activeErrors);
        assert.deepEqual(current.runtime?.verifiedEvidence, []);
        assert.equal(current.completion, undefined);
      }
      const retry = { entry: 'index.html', maxSteps: 80 };
      assert.equal((await resumed.before('run_browser_playtest', retry, cloud)).allowed, true);
      const failed = await resumed.after('run_browser_playtest', retry, false, '工具执行失败');
      assert.equal(failed.goal.status, 'blocked');
      assert.equal(failed.goal.runtime?.repeatedFailure, preserved.repeatedFailure + 1);
      assert(failed.goal.runtime?.findings.some((f) => f.code === 'loop_stopped'));
      assert.equal(stops.length, stopsBeforePlan + 1);
      const event = traces
        .events(owner, resumedRun)
        .events.find((event) => event.kind === 'goal.checkpoint' && event.status === 'blocked');
      assert(event, 'the subsequent real failure must still have its own stopping trace');
    }));

test('in-flight writes to their declared paths remain own changes when their observations finish in another order', () =>
  fixture(async ({ observer, workflows, source, cloud, stops }) => {
    const first = { path: './main.gd', content: 'first write' },
      second = { path: 'ui.gd', content: 'second write' };
    assert.equal((await observer.before('write_file', first, cloud)).allowed, true);
    source.files['main.gd'] = first.content;
    assert.equal(
      (await observer.before('write_file', second, cloud)).allowed,
      true,
      'an unfinished own write is not external interference',
    );
    source.files['ui.gd'] = second.content;
    await observer.after('write_file', first, true, undefined);
    await observer.after('write_file', second, true, undefined);
    const goal = workflows.goal(owner, session)!;
    assert.equal(goal.status, 'active');
    assert.equal(goal.runtime?.sourceVersion, source.snapshot().sha256);
    assert(!goal.runtime?.findings.some((value) => value.category === 'environment_drift'));
    assert.equal(observer.rebaseRequested, false);
    assert.deepEqual(stops, []);
  }));

test('rebase allows memory and archive lookup without authorizing a write or clearing the rebase', () =>
  fixture(async ({ observer, workflows, cloud, source }) => {
    source.files['outside.gd'] = 'edited by user';
    assert.equal((await observer.before('write_file', { path: 'main.gd' }, cloud)).action, 'rebase');
    const names = ['project_memory', 'search_archive', 'read_subagent_memory'];
    assert.deepEqual(workflows.projectTools(owner, session,
      [...names, 'write_file'].map(name => ({ name }))).map(t => t.name), names);
    for (const name of names) {
      assert.equal((await observer.before(name, {}, cloud)).allowed, true);
      await observer.after(name, {}, true, undefined, [], false, sha(name), undefined,
        { referencePage: { tool: name, keys: [sha('new ' + name)] } });
    }
    const current = workflows.goal(owner, session)!.runtime!;
    assert.equal(current.action, 'rebase');
    assert.deepEqual(current.readCoverage, []);
    assert.deepEqual(current.verifiedEvidence, []);
    assert.equal((await observer.before('write_file', { path: 'main.gd' }, cloud)).allowed, false);
  }));

test('search_tool_result can investigate a known ref during rebase but cannot renew identical hits or certify source', () =>
  fixture(async ({ observer, workflows, archive, source, cloud }) => {
    source.files['outside.gd'] = 'external edit';
    assert.equal((await observer.before('write_file', { path: 'main.gd' }, cloud)).action, 'rebase');
    const scope = { ownerId: owner, projectId: project, sessionId: session, runId: run, runIds: new Set([run]) };
    const tool = archive.searcher(scope, scope.runIds);
    const text = Array.from({ length: 5 }, (_, index) => ('needle ' + index).padEnd(120)).join('');
    for (const id of ['first', 'another-ref']) {
      const saved = archive.save(scope, { id, name: 'read_file', arguments: { path: 'main.gd' } },
        { content: [{ type: 'text', text }], details: {} }, false, new Date().toISOString());
      for (const offset of [0, 480]) {
        const args = { ref: saved.id, query: 'needle', offset };
        assert.equal((await observer.before(tool.name, args, cloud)).allowed, true);
        const result = await tool.execute(id + offset, args);
        const summary = archive.save(scope, { id: id + offset, name: tool.name, arguments: args },
          result, false, new Date().toISOString()).summary;
        const page = goalReferencePage(tool.name, args, JSON.parse(summary), result.details, summary, scope);
        assert.equal(page?.keys.length, offset ? 1 : 4);
        await observer.after(tool.name, args, true, undefined, [evidence(source, id)], false,
          sha(summary), undefined, { referencePage: page });
      }
    }
    const current = workflows.goal(owner, session)!.runtime!;
    assert.equal(current.investigationProgress, 2);
    assert.equal(current.action, 'rebase');
    assert.deepEqual(current.readCoverage, []);
    assert.deepEqual(current.verifiedEvidence, []);
  }));

test('new reference pages prevent false stalls without certifying work, repeated pages with new IDs still stop', () =>
  fixture(async ({ observer, workflows, archive, stops, source }) => {
    const scope = { ownerId: owner, projectId: project, sessionId: session, runId: run, runIds: new Set([run]) };
    const memory = Array.from({ length: 6 }, (_, i) => ('private page ' + i).padEnd(4000)).join('');
    const read = async (i: number, page: number) => {
      const name = ['project_memory', 'search_archive', 'read_subagent_memory'][i % 3];
      const id = 'ref-' + i, row = Math.floor(page / 3), offset = row * 4000, end = offset + 4000;
      const text = 'distinct visible content ' + page, generation = i < 18 ? 1 : i;
      const taskId = 'ac8dc3a2-97d0-4d70-9228-' + String(generation).padStart(12, '0');
      const checkpointId = sha('checkpoint-' + generation), version = sha('version-' + generation).slice(0, 32);
      const args = name === 'read_subagent_memory' ? { taskId, offset } : { query: 'content', offset: row };
      const data = { dataOnly: true, grantsPermissions: false };
      const value = name === 'project_memory'
        ? { ...data, version, offset: row, nextOffset: row + 1, memories: [{ id, text }] }
        : name === 'search_archive'
        ? { matches: [{ owner, projectId: project, sessionId: session, runId: run,
          ref: sha(id), name: 'read_file', snippet: text }], offset: row }
        : { available: true, taskId, checkpointId, revision: 1, sha256: sha(memory),
          text: memory.slice(offset, end), offset, nextOffset: end, totalChars: memory.length,
          complete: end === memory.length, dataOnly: true };
      const details = name === 'read_subagent_memory' ? { inspection: {
        origin: 'subagent-memory', ownerId: owner, projectId: project, sessionId: session,
        taskId, path: `subagent/${taskId}/memory/${checkpointId}`, checkpointId, revision: 1,
        fileSha256: sha(memory), offset, end, totalChars: memory.length, dataOnly: true,
      } } : data;
      const saved = archive.save(scope, { id, name, arguments: args },
        { content: [{ type: 'text', text: JSON.stringify(value) }], details }, false, new Date().toISOString());
      const referencePage = goalReferencePage(name, args, value, details, saved.summary, scope);
      assert.equal(referencePage?.keys.length, 1, name);
      assert.equal(goalReferencePage(name, args, value, details, 'omitted', scope), undefined);
      if (name !== 'project_memory') assert.equal(goalReferencePage(name, args, value, details,
        saved.summary, { ...scope, ownerId: 'other' }), undefined);
      if (name === 'read_subagent_memory') assert.equal(goalReferencePage(name,
        { ...args, offset: offset + 1 }, value, details, saved.summary, scope), undefined);
      await observer.after(name, args, true, undefined, [evidence(source, id)], false,
        saved.sha256, undefined, { referencePage });
    };
    for (let i = 0; i < 18; i++) await read(i, i);
    const current = workflows.goal(owner, session)!;
    assert.equal(current.status, 'active');
    assert.equal(current.runtime!.staleInvestigationCheckpoints, 0);
    assert.equal(current.runtime!.noProgressCheckpoints, 18);
    assert.equal(current.runtime!.investigationProgress, 18);
    assert.equal(current.runtime!.lastProgressCheckpointId, undefined);
    assert.equal(current.runtime!.observedResults!.length, 18);
    assert.deepEqual(current.runtime!.readCoverage, []);
    assert.deepEqual(current.runtime!.verifiedEvidence, []);
    assert.equal(stops.length, 0);
    for (let i = 18; i < 34; i++) await read(i, i % 3);
    assert.equal(workflows.goal(owner, session)!.status, 'blocked');
    assert.equal(stops.length, 1);
  }));

test('archive hits outside the visible runs, hidden snippets and ID-only changes grant no new reading', () => {
  const scope = { ownerId: owner, projectId: project, sessionId: session, runIds: new Set([run]) };
  const hit = { owner, projectId: project, runId: run, snippet: '{"jobId":"a","status":"〔done〕"}' };
  const page = (matches: typeof hit[], displayed = JSON.stringify({ matches })) =>
    goalReferencePage('search_archive', {}, { matches }, {}, displayed, scope);
  assert.equal(page([{ ...hit, runId: 'other' }]), undefined);
  assert.equal(page([hit], JSON.stringify({ unrelated: hit.snippet })), undefined);
  assert.deepEqual(page([hit]), page([hit, { ...hit, snippet: '{"jobId":"b","status":"done"}' }]));
  assert.equal(page([hit, { ...hit, snippet: 'not delivered' }], JSON.stringify({ matches: [hit] }))?.keys.length, 1);
});

test('an unrelated file changed between tools stops the old path and records the real external version', () =>
  fixture(async ({ observer, workflows, source, cloud, traces }) => {
    source.files['outside.gd'] = 'another application changed the project';
    const guard = await observer.before(
      'write_file',
      { path: 'main.gd', content: 'unsafe old plan' },
      cloud,
    );
    assert.equal(guard.allowed, false);
    assert.equal(guard.action, 'rebase');
    assert.equal(observer.rebaseRequested, true);
    assert.equal(workflows.goal(owner, session)?.runtime?.sourceVersion, source.snapshot().sha256);
    assert.equal(
      (await observer.before('read_file', { path: 'outside.gd' }, cloud)).allowed,
      true,
      'rebase permits investigation',
    );
    assert.equal(
      (await observer.before('write_file', { path: 'main.gd', content: 'still old plan' }, cloud))
        .allowed,
      false,
    );
    const drift = traces
      .events(owner, run)
      .events.find((value) => value.kind === 'environment.checkpoint')!;
    assert(drift);
    assert.equal(
      (traces.payloadValue(owner, run, drift.payloadRef!) as { sourceVersion: string })
        .sourceVersion,
      source.snapshot().sha256,
    );
  }));

test('a subagent merge can change only its exact expected paths without masking an unrelated edit', () =>
  fixture(
    async ({ observer, workflows, source, cloud, traces }) => {
      const args = { taskId: 'verified-child' };
      assert.equal((await observer.before('apply_subagent_changes', args, cloud)).allowed, true);
      source.files['main.gd'] = 'approved child changes';
      source.files['ui.gd'] = 'external application changed this file';
      await observer.after('apply_subagent_changes', args, true, undefined);
      assert.equal(observer.rebaseRequested, true);
      assert.equal(workflows.goal(owner, session)?.runtime?.action, 'rebase');
      const drift = traces
        .events(owner, run)
        .events.find((value) => value.kind === 'environment.checkpoint')!;
      const payload = traces.payloadValue(owner, run, drift.payloadRef!) as {
        expected: string[];
        changedPaths: string[];
      };
      assert.deepEqual(payload.expected, ['main.gd']);
      assert(payload.changedPaths.includes('ui.gd'));
    },
    (name) => (name === 'apply_subagent_changes' ? ['./main.gd'] : []),
  ));

test('the same subagent merge with only the attested paths does not trigger a false environment incident', () =>
  fixture(
    async ({ observer, workflows, source, cloud }) => {
      assert.equal(
        (await observer.before('apply_subagent_changes', { taskId: 'verified-child' }, cloud))
          .allowed,
        true,
      );
      source.files['main.gd'] = 'approved implementation';
      source.files['ui.gd'] = 'approved UI implementation';
      await observer.after('apply_subagent_changes', { taskId: 'verified-child' }, true, undefined);
      assert.equal(observer.rebaseRequested, false);
      assert.equal(workflows.goal(owner, session)?.runtime?.action, 'continue');
    },
    (name) => (name === 'apply_subagent_changes' ? ['main.gd', 'ui.gd'] : []),
  ));

test('overlapping before, after and acceptance requests collect source snapshots serially and preserve current proof', () =>
  fixture(async ({ observer, workflows, source, cloud }) => {
    const gate = source.holdNext();
    const before = observer.before('run_browser_playtest', { entry: 'index.html' }, cloud);
    await gate.started;
    const after = observer.after('run_browser_playtest', { entry: 'index.html' }, true, undefined);
    const acceptance = observer.acceptance([evidence(source)], cloud);
    try {
      await setImmediate();
      assert.equal(source.calls, 2, 'only initial and the held before snapshot may have started');
      assert.equal(
        source.maximumActive,
        1,
        'a slower older snapshot cannot overwrite a newer observation',
      );
    } finally {
      gate.release();
    }
    const [guard, , checked] = await Promise.all([before, after, acceptance]);
    assert.equal(guard.allowed, true);
    assert.equal(source.calls, 4);
    assert.equal(source.maximumActive, 1);
    assert.equal(checked[0].sourceVersion, source.snapshot().sha256);
    assert.equal(
      workflows.complete(owner, session, checked, workflows.goal(owner, session)!.contractHash)
        .status,
      'completed',
    );
  }));

for (const drift of ['permission', 'source', 'project-revision'] as const)
  test(`final ${drift} drift revokes a still-settling completion while retaining its historical receipt`, () =>
    fixture(async ({ observer, workflows, source, cloud }) => {
      const checked = await observer.acceptance([evidence(source)], cloud);
      const accepted = workflows.complete(
        owner,
        session,
        checked,
        workflows.goal(owner, session)!.contractHash,
      );
      assert.equal(accepted.status, 'completed');
      assert.equal(accepted.currentRunId, run);
      const changed = structuredClone(cloud);
      if (drift === 'permission') changed.permissions = { mode: 'custom', revision: 2 };
      if (drift === 'source') source.files['main.gd'] = 'changed after the actual verifier ran';
      await observer.finish(changed, drift === 'project-revision' ? 2 : 1);
      const current = workflows.goal(owner, session)!;
      assert.equal(current.status, 'active');
      assert.equal(current.runtime?.action, 'rebase');
      assert.deepEqual(current.evidence, []);
      assert.deepEqual(current.runtime?.verifiedEvidence, []);
      assert.equal(
        current.completion?.contractHash,
        accepted.contractHash,
        'the older completion is retained as history, not current acceptance',
      );
      assert(current.invalidation?.reason);
      assert.equal(observer.rebaseRequested, true);
      assert.throws(
        () => workflows.complete(owner, session, checked, current.contractHash),
        /重新核对|尚不能|环境/,
      );
    }));

test('asset bundle writes allow only the explicit new output directory, and still detect unrelated changes', () =>
  fixture(async ({ observer, source, cloud }) => {
    const args = { outputDir: 'assets/walk-v1', sourcePath: 'sheet.png' };
    assert.equal((await observer.before('prepare_game_asset', args, cloud)).allowed, true);
    source.files['assets/walk-v1/frame-000.png'] = 'actual frame';
    source.files['assets/walk-v1/manifest.json'] = 'actual manifest';
    await observer.after('prepare_game_asset', args, true, undefined);
    assert.equal(observer.rebaseRequested, false);
    const next = { ...args, outputDir: 'assets/walk-v2' };
    assert.equal((await observer.before('prepare_game_asset', next, cloud)).allowed, true);
    source.files['assets/walk-v2/frame-000.png'] = 'next frame';
    source.files['main.gd'] = 'external change while processing';
    await observer.after('prepare_game_asset', next, true, undefined);
    assert.equal(observer.rebaseRequested, true);
  }));

test('a generated asset quality failure cannot be cleared by unrelated engine success or accepted as finished', () =>
  fixture(async ({ observer, source, cloud, workflows }) => {
    const args = { outputDir: 'assets/invalid-alpha' };
    assert.equal((await observer.before('prepare_game_asset', args, cloud)).allowed, true);
    source.files['assets/invalid-alpha/manifest.json'] = 'qa failed';
    await observer.after('prepare_game_asset', args, true, undefined, [], false, undefined, {
      passed: false,
      key: 'assets/invalid-alpha',
      reason: 'fourth icon has no foreground',
    });
    assert.equal(
      observer.rebaseRequested,
      false,
      'own write with QA failure is not external drift',
    );
    assert(
      workflows
        .goal(owner, session)
        ?.runtime?.activeErrors?.some((e) => e.includes('素材检查未通过')),
    );
    await observer.after('run_godot', {}, true, undefined, [
      { kind: 'engine-job', ref: 'import-only', sha256: source.snapshot().sha256 },
    ]);
    assert(
      workflows
        .goal(owner, session)
        ?.runtime?.activeErrors?.some((e) => e.includes('素材检查未通过')),
      'engine import cannot bless a missing icon',
    );
    assert.throws(
      () => workflows.complete(owner, session, [evidence(source)]),
      /实际错误|验证器|尚不能|环境/,
    );
    await observer.after(
      'prepare_game_asset',
      { outputDir: 'assets/unrelated-sprite' },
      true,
      undefined,
      [],
      false,
      undefined,
      { passed: true, key: 'assets/unrelated-sprite' },
    );
    assert(
      workflows
        .goal(owner, session)
        ?.runtime?.activeErrors?.some((e) => e.includes('assets/invalid-alpha')),
      'a good unrelated asset cannot clear the broken icon',
    );
    await observer.after(
      'prepare_game_asset',
      { outputDir: 'assets/fixed' },
      true,
      undefined,
      [],
      false,
      undefined,
      { passed: true, key: 'assets/fixed', supersedes: 'assets/invalid-alpha' },
    );
    assert.deepEqual(workflows.goal(owner, session)?.runtime?.activeErrors, []);
  }));

test('reads and cosmetic writes preserve runtime errors until an actual verified playtest clears them', () =>
  fixture(async ({ observer, workflows, source, cloud }) => {
    const failure = 'TypeError: actual game input could not resume battle';
    await observer.after('run_browser_playtest', { entry: 'index.html' }, false, failure);
    await observer.after('read_file', { path: 'main.gd' }, true, undefined);
    const args = { path: 'ui.gd', content: 'change a label' };
    assert.equal((await observer.before('edit_file', args, cloud)).allowed, true);
    source.files['ui.gd'] = args.content;
    await observer.after('edit_file', args, true, undefined);
    assert.deepEqual(workflows.goal(owner, session)?.runtime?.activeErrors, [failure]);
    assert.throws(
      () => workflows.complete(owner, session, [evidence(source)]),
      /实际错误|环境|验证器/,
    );

    assert.equal(
      (await observer.before('run_browser_playtest', { entry: 'index.html' }, cloud)).allowed,
      true,
    );
    const passed = evidence(source, 'playtest-after-fix');
    await observer.after('run_browser_playtest', { entry: 'index.html' }, true, undefined, [
      { kind: 'playtest', ref: passed.ref, sha256: passed.sha256! },
    ]);
    assert.deepEqual(workflows.goal(owner, session)?.runtime?.activeErrors, []);
    const checked = await observer.acceptance([passed], cloud);
    assert.equal(
      workflows.complete(owner, session, checked, workflows.goal(owner, session)!.contractHash)
        .status,
      'completed',
    );
  }));
