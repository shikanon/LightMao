import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { GroundTruthEvidence } from '../packages/shared/collaboration.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { applySubagentChanges } from '../apps/agent/subagent-apply.ts';

const native = { skip: process.platform !== 'darwin', timeout: 30000 };
const path = 'gameplay/module.js';
const before = 'export const revision = "main-original";\n';
const after = 'export const revision = "private-child-change";\n';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function barrier() {
  let enter!: () => void, release!: () => void;
  return {
    entered: new Promise<void>((resolve) => {
      enter = resolve;
    }),
    released: new Promise<void>((resolve) => {
      release = resolve;
    }),
    enter: () => enter(),
    release: () => release(),
  };
}

async function fixture(
  t: TestContext,
  monitor: 'none' | 'explicit' | 'protected' = 'none',
  options: { childMutation?: 'write' | 'delete' } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-subagent-apply-'));
  const store = new Store(join(dir, 'local.sqlite')),
    projects = new ProjectService(store, dir),
    executor = new IsolatedExecutor(dir),
    ground = new GroundTruthService(store, dir),
    owner = randomUUID(),
    session = randomUUID();
  const service = new CollaborationService({
    store,
    projects,
    executor,
    groundTruth: ground,
    dataDir: dir,
    runChild: async (ctx) => {
      await ctx.assertLive();
      if (options.childMutation === 'delete') {
        await executor.file(
          ctx.project.root,
          true,
          'delete_file',
          { path },
          ctx.signal,
        );
      } else {
        await executor.file(
          ctx.project.root,
          true,
          'write_file',
          { path, content: after },
          ctx.signal,
        );
      }
      return {
        summary: 'Real private source only; no Main integration or quality acceptance.',
        turns: 6,
      };
    },
  });
  t.after(async () => {
    await service.close();
    await ground.close();
    await executor.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert((await executor.ready()).available);
  const project = await projects.create(owner, {
    name: 'Apply freshness fixture',
    engine: 'Web',
    description: '',
  });
  await mkdir(join(project.root, 'gameplay'));
  await writeFile(join(project.root, path), before);
  const at = new Date().toISOString(),
    firstRunId = randomUUID();
  const goal: AgentGoal = {
    id: randomUUID(),
    projectId: project.id,
    sessionId: session,
    objective: 'Merge independently inspected source without losing current constraints.',
    contractHash: 'a'.repeat(64),
    provider: 'demo',
    status: 'active',
    evidencePolicy: 'artifact',
    currentRunId: firstRunId,
    maxRounds: 12,
    rounds: 1,
    noProgressRounds: 0,
    revision: 1,
    evidence: [],
    createdAt: at,
    updatedAt: at,
  };
  const run: Run = {
    id: firstRunId,
    projectId: project.id,
    sessionId: session,
    goalId: goal.id,
    mode: 'demo',
    workMode: 'goal',
    status: 'running',
    startedAt: at,
    prompt: goal.objective,
    text: '',
  };
  store.put('agent-goal', owner, goal);
  store.put('run', owner, run);
  const source =
    monitor === 'none'
      ? undefined
      : ground.register(owner, project.id, {
          name: 'Trusted metadata test boundary, not a native screenshot capture',
          pageUrl: 'http://127.0.0.1:9999/',
          healthUrl: 'http://127.0.0.1:9999/health',
          checks: [{ path: 'healthy', op: 'equals', value: true }],
          ...(monitor === 'protected' ? { protectedPaths: ['gameplay/'] } : {}),
          maxAgeSeconds: 30,
        });
  service.setPlan(owner, session, project.id, {
    objective: goal.objective,
    milestones: ['Inspect private diff then merge source'],
    roles: [
      {
        id: 'gameplay',
        name: 'Implementation',
        kind: 'implementer',
        writePaths: ['gameplay/'],
        capabilities: ['project'],
      },
    ],
  });
  const task = await service.delegate(
    owner,
    'unbilled-fixture',
    session,
    project.id,
    firstRunId,
    'demo',
    {
      roleId: 'gameplay',
      objective: 'Implement private source.',
      acceptance: 'Main verifies the actual source, not the text report.',
      writePaths: ['gameplay/'],
      ...(monitor === 'explicit' ? { monitorSourceId: source!.id } : {}),
    },
  );
  const reported = await service.wait(owner, project.id, task.id, 25);
  assert.equal(reported.status, 'reported', reported.summary);
  let currentRunId = firstRunId;
  // These are host receipt fixtures for the real GroundTruthService guards.
  // No browser/screenshot/vision-quality claim is made; native collection has
  // separate collaboration tests. This suite verifies run/delivery/TTL/health.
  const evidence = (
    runId: string,
    flags: { delivered?: boolean; expired?: boolean; healthy?: boolean } = {},
  ) => {
    assert(source);
    const e: GroundTruthEvidence = {
      id: randomUUID(),
      sourceId: source.id,
      projectId: project.id,
      sessionId: session,
      runId,
      capturedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + (flags.expired ? -1 : 30000)).toISOString(),
      screenshotSha256: 'f'.repeat(64),
      healthy: flags.healthy ?? true,
      checks: [
        {
          name: 'Host metadata fixture',
          passed: flags.healthy ?? true,
          actual: 'synthetic boundary only',
        },
      ],
      pageErrors: [],
    };
    store.put('ground-truth', owner, e);
    if (flags.delivered !== false && !flags.expired)
      ground.delivered(owner, project.id, runId, e.id);
    return e.id;
  };
  return {
    store,
    projects,
    executor,
    ground,
    service,
    owner,
    session,
    project,
    goal,
    taskId: task.id,
    firstRunId,
    evidence,
    current: () => service.get(owner, project.id, task.id),
    verify: () =>
      service.verify(
        owner,
        project.id,
        currentRunId,
        task.id,
        source ? evidence(currentRunId) : undefined,
      ),
    nextRun: () => {
      store.put('run', owner, {
        ...store.get<Run>('run', currentRunId, owner)!,
        status: 'completed',
        endedAt: new Date().toISOString(),
      });
      currentRunId = randomUUID();
      store.put('run', owner, { ...run, id: currentRunId });
      store.put('agent-goal', owner, {
        ...store.get<AgentGoal>('agent-goal', goal.id, owner)!,
        currentRunId,
        lastRunId: firstRunId,
        revision: 2,
        rounds: 2,
      });
      return currentRunId;
    },
    apply: (
      extra: {
        evidenceId?: string;
        signal?: AbortSignal;
        owner?: string;
        session?: string;
        run?: string;
      } = {},
    ) =>
      applySubagentChanges({
        service,
        owner: extra.owner ?? owner,
        project: project.id,
        session: extra.session ?? session,
        run: extra.run ?? currentRunId,
        taskId: task.id,
        evidenceId: extra.evidenceId,
        signal: extra.signal ?? new AbortController().signal,
      }),
  };
}

test(
  'a verified file task crosses Main A→B by host renewal and original verification archive remains exact',
  native,
  async (t) => {
    const f = await fixture(t),
      verified = await f.verify();
    const archive = new ToolContextArchive(f.store);
    const detail = archive.save(
      { ownerId: f.owner, projectId: f.project.id, sessionId: f.session, runId: f.firstRunId },
      {
        id: 'original-main-verify-tool',
        name: 'verify_subagent_result',
        arguments: { taskId: f.taskId },
      },
      { content: [{ type: 'text', text: JSON.stringify(verified) }], details: {} },
      false,
      new Date().toISOString(),
    );
    const original = {
      detail: f.store.get('tool-detail', detail.id, f.owner),
      payload: f.store.get('tool-payload', detail.id, f.owner),
    };
    const run = f.nextRun(),
      result = await f.apply();
    assert.equal(result.id, f.taskId);
    assert.equal(result.status, 'merged');
    assert.deepEqual(result.verificationRenewed, {
      fromRunId: f.firstRunId,
      toRunId: run,
      qualityAccepted: false,
    });
    assert.equal(await readFile(join(f.project.root, path), 'utf8'), after);
    assert.equal(f.current().verifiedRunId, run);
    assert.equal(
      hash({
        detail: f.store.get('tool-detail', detail.id, f.owner),
        payload: f.store.get('tool-payload', detail.id, f.owner),
      }),
      hash(original),
    );
    const point = f.store.get<any>('shared-checkpoint', result.checkpointId!, f.owner)!;
    assert.equal(point.status, 'applied');
    assert.equal(point.files[0].before, before);
    assert.equal(f.service.leases.list(f.owner, f.project.id).length, 0);
  },
);

test(
  'a same-run verified task uses the existing merge without an extra verification; reported and foreign scopes are never promoted',
  native,
  async (t) => {
    const f = await fixture(t);
    await assert.rejects(f.apply(), /本轮核验/);
    assert.equal(f.current().status, 'reported');
    assert.equal(f.current().verifiedRunId, undefined);
    await f.verify();
    await assert.rejects(f.apply({ owner: 'foreign-owner' }));
    await assert.rejects(f.apply({ session: 'foreign-session' }), /当前会话/);
    await assert.rejects(f.apply({ run: 'foreign-run' }), /当前主运行/);
    f.service.verify = async () => {
      throw Error('same-run apply must not renew');
    };
    const result = await f.apply();
    assert.equal(result.status, 'merged');
    assert.equal(result.verificationRenewed, undefined);
  },
);

for (const drift of ['main-source', 'private-source', 'goal-contract', 'write-permission'] as const)
  test(
    `cross-run renewal refuses ${drift} drift and preserves current bytes`,
    native,
    async (t) => {
      const f = await fixture(t);
      await f.verify();
      f.nextRun();
      let expected = before;
      if (drift === 'main-source') {
        expected = 'EXTERNAL_MAIN_NEWER_SOURCE';
        await writeFile(join(f.project.root, path), expected);
      } else if (drift === 'private-source')
        await writeFile(
          join(f.projects.get(f.taskId, f.owner).root, path),
          'EXTERNAL_PRIVATE_NEWER_SOURCE',
        );
      else if (drift === 'goal-contract')
        f.store.put('agent-goal', f.owner, {
          ...f.store.get<AgentGoal>('agent-goal', f.goal.id, f.owner)!,
          contractHash: 'b'.repeat(64),
        });
      else
        f.store.put('project', f.owner, {
          ...f.projects.get(f.project.id, f.owner),
          access: 'read',
          revision: 2,
        });
      await assert.rejects(f.apply());
      assert.equal(await readFile(join(f.project.root, path), 'utf8'), expected);
      assert.notEqual(f.current().status, 'merged');
    },
  );

for (const observation of [
  'missing',
  'old-run',
  'undelivered',
  'expired',
  'unhealthy',
  'fresh',
] as const)
  test(
    `explicit monitor freshness across Main checkpoints: ${observation} current-run receipt`,
    native,
    async (t) => {
      const f = await fixture(t, 'explicit');
      await f.verify();
      const oldEvidence = f.current().evidenceId!,
        run = f.nextRun();
      const id =
        observation === 'missing'
          ? undefined
          : observation === 'old-run'
            ? oldEvidence
            : f.evidence(run, {
                delivered: observation !== 'undelivered',
                expired: observation === 'expired',
                healthy: observation !== 'unhealthy',
              });
      if (observation === 'fresh') {
        const result = await f.apply({ evidenceId: id });
        assert.equal(result.status, 'merged');
        assert.equal(result.evidenceId, id);
        assert.equal(result.verificationRenewed!.qualityAccepted, false);
      } else {
        await assert.rejects(f.apply({ evidenceId: id }), /截图|查验|过期|健康/);
        assert.equal(await readFile(join(f.project.root, path), 'utf8'), before);
        assert.notEqual(f.current().status, 'merged');
      }
    },
  );

for (const fresh of [false, true])
  test(
    `protectedPaths applies without task.monitorSourceId and requires ${fresh ? 'fresh' : 'missing'} B evidence`,
    native,
    async (t) => {
      const f = await fixture(t, 'protected');
      await f.verify();
      const run = f.nextRun();
      assert.equal(f.current().monitorSourceId, undefined);
      if (fresh) {
        f.evidence(run);
        assert.equal((await f.apply()).status, 'merged');
      } else {
        await assert.rejects(f.apply(), /截图/);
        assert.equal(await readFile(join(f.project.root, path), 'utf8'), before);
      }
    },
  );

test(
  'cancellation while the renewed merge reads its private file never revives it or issues a source write',
  native,
  async (t) => {
    const f = await fixture(t),
      gate = barrier();
    t.after(() => gate.release());
    await f.verify();
    f.nextRun();
    const originalFile = f.executor.file.bind(f.executor);
    let applyCalls = 0,
      held = false;
    f.executor.file = (async (...args: Parameters<IsolatedExecutor['file']>) => {
      if (args[2] === 'apply_changes') applyCalls++;
      const result = await originalFile(...args);
      if (
        !held &&
        args[2] === 'read_file' &&
        args[0] === f.projects.get(f.taskId, f.owner).root &&
        args[3].path === path
      ) {
        held = true;
        gate.enter();
        await gate.released;
      }
      return result;
    }) as IsolatedExecutor['file'];
    const applying = f.apply();
    await gate.entered;
    await f.service.cancel(f.owner, f.project.id, f.taskId, {
      origin: 'user',
      code: 'USER_CANCELLED',
    });
    gate.release();
    await assert.rejects(applying);
    assert.equal(f.current().status, 'cancelled');
    assert.equal(applyCalls, 0);
    assert.equal(await readFile(join(f.project.root, path), 'utf8'), before);
  },
);

test(
  'real apply_changes CAS preserves an external write after renewal preflight instead of rolling it back',
  native,
  async (t) => {
    const f = await fixture(t);
    await f.verify();
    f.nextRun();
    const originalFile = f.executor.file.bind(f.executor);
    let raced = false;
    f.executor.file = (async (...args: Parameters<IsolatedExecutor['file']>) => {
      if (!raced && args[2] === 'apply_changes') {
        raced = true;
        await writeFile(join(f.project.root, path), 'EXTERNAL_WRITE_AFTER_PREFLIGHT');
      }
      return originalFile(...args);
    }) as IsolatedExecutor['file'];
    await assert.rejects(f.apply(), /版本|变化|覆盖/);
    assert(raced);
    assert.equal(
      await readFile(join(f.project.root, path), 'utf8'),
      'EXTERNAL_WRITE_AFTER_PREFLIGHT',
    );
    assert.notEqual(f.current().status, 'merged');
    assert.equal(
      f.store.get<any>('shared-checkpoint', f.current().checkpointId!, f.owner)?.status,
      'unknown',
    );
  },
);

test(
  'an already cancelled task or aborted request is not renewed into verified/merged',
  native,
  async (t) => {
    const f = await fixture(t);
    await f.verify();
    f.nextRun();
    const controller = new AbortController();
    controller.abort(Error('explicit request stopped'));
    await assert.rejects(f.apply({ signal: controller.signal }), /explicit request stopped/);
    assert.equal(f.current().verifiedRunId, f.firstRunId);
    await f.service.cancel(f.owner, f.project.id, f.taskId, {
      origin: 'user',
      code: 'USER_CANCELLED',
    });
    const stopped = f.current();
    await assert.rejects(f.apply(), /本轮核验/);
    assert.deepEqual(f.current(), stopped);
    assert.equal(await readFile(join(f.project.root, path), 'utf8'), before);
  },
);

test(
  'a child delete of an existing file seals as a net delete, merges with CAS and rollback restores it',
  native,
  async (t) => {
    const f = await fixture(t, 'none', { childMutation: 'delete' });
    const reported = f.current();
    assert.equal(reported.status, 'reported');
    assert.deepEqual(reported.changes, [{ path, before: createHash('sha256').update(before).digest('hex'), after: null }]);
    assert.equal(reported.deletedFiles?.[0]?.path, path);
    assert.equal(reported.deletedFiles?.[0]?.beforeLines, 1);
    // Sealing only touches the private copy: Main still holds the original.
    assert.equal(await readFile(join(f.project.root, path), 'utf8'), before);

    await f.verify();
    const merged = await f.apply();
    assert.equal(merged.status, 'merged');
    await assert.rejects(readFile(join(f.project.root, path)), { code: 'ENOENT' });
    assert.equal(merged.deletedFiles?.[0]?.path, path);
    assert.equal(merged.deletedFiles?.[0]?.beforeLines, 1);

    // Rollback recreates the deleted pre-image atomically (create-only CAS).
    const checkpointId = f.current().checkpointId!;
    const rolled = await f.service.rollback(f.owner, f.project.id, checkpointId);
    assert.equal(rolled.status, 'rolled_back');
    assert.equal(await readFile(join(f.project.root, path), 'utf8'), before);
  },
);

test(
  'concurrent Main modification after verify blocks the child delete and preserves the new bytes',
  native,
  async (t) => {
    const f = await fixture(t, 'none', { childMutation: 'delete' });
    await f.verify();
    // Another actor edits the Main file after verification but before merge.
    const concurrent = before + '// concurrent main edit\n';
    await writeFile(join(f.project.root, path), concurrent);
    await assert.rejects(f.apply(), /变化|MODIFY_DELETE_CONFLICT/);
    assert.equal(await readFile(join(f.project.root, path), 'utf8'), concurrent);
  },
);
