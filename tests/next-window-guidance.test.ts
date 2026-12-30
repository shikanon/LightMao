import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { Run } from '../packages/shared/types.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { collaborationOptOut } from '../apps/agent/collaboration-policy.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import {
  nextWindowGuidance,
  type NextWindowGuidanceInput,
} from '../apps/agent/next-window-guidance.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const state = (): NextWindowGuidanceInput => ({
  enabled: true,
  optedOut: false,
  goal: {
    id: 'goal',
    sessionId: 'session',
    projectId: 'project',
    contractHash: hash('canonical user goal'),
    status: 'active',
  },
  plan: { id: 'session', projectId: 'project', window: 2, revision: 7 },
  tasks: [
    {
      id: 'original-task',
      projectId: 'project',
      sessionId: 'session',
      window: 2,
      goalBinding: { goalId: 'goal', contractHash: hash('canonical user goal') },
      orchestrationId: hash('actual automatic dispatch'),
      status: 'cancelled',
      changes: [],
    },
  ],
});

test('known terminal task states guide only new remaining work without mutating the source index', () => {
  for (const status of ['merged', 'cancelled', 'verified'] as const) {
    const input = state();
    input.tasks[0].status = status;
    const before = structuredClone(input);
    const guidance = nextWindowGuidance(input);
    assert.equal(guidance?.recommendation, 'advance_window');
    assert.equal(guidance.window, 2);
    assert.equal(guidance.revision, 7);
    assert(guidance.instruction.includes('advance_subagent_window({"revision":7})'));
    assert(guidance.instruction.includes('复用已完成资产'));
    assert(guidance.instruction.includes('未知回执仍须调和'));
    assert(guidance.instruction.includes('不是自行恢复已取消进程'));
    assert(guidance.instruction.includes('默认分派可独立的素材、表现和验证任务'));
    assert(guidance.instruction.includes('主Agent保留唯一入口'));
    assert.deepEqual(input, before);
  }
});

test('live tasks wait, unmerged work is verified first, and unresolved or foreign states never suggest a new window', () => {
  for (const status of [
    'queued',
    'running',
    'reported',
    'verified',
    'interrupted',
    'stale',
    'contradicted',
    'unknown',
  ] as const) {
    const input = state();
    input.tasks[0].status = status;
    if (status === 'verified')
      input.tasks[0].changes = [{ path: 'runtime.js', before: null, after: 'actual change' }];
    const guidance = nextWindowGuidance(input);
    const expected = ['queued', 'running'].includes(status)
      ? 'continue_current'
      : ['reported', 'verified'].includes(status)
        ? 'verify_and_merge'
        : 'reconcile_current';
    assert.equal(guidance?.recommendation, expected);
    assert(!guidance?.instruction.includes('advance_subagent_window'));
  }
  for (const patch of [
    { projectId: 'foreign-project' },
    { sessionId: 'foreign-session' },
    { goalBinding: { goalId: 'other-goal', contractHash: hash('canonical user goal') } },
    { goalBinding: { goalId: 'goal', contractHash: hash('old contract') } },
  ]) {
    const input = state();
    input.tasks = [...input.tasks, { ...input.tasks[0], id: 'foreign-task', ...patch }];
    assert.equal(nextWindowGuidance(input)?.recommendation, 'reconcile_current');
  }
});

test('disabled collaboration, explicit opt-out, nonactive Goals and unrelated or empty windows do not create delegation guidance', () => {
  const input = state();
  assert(collaborationOptOut([{messageId:'u',action:'collaborate',value:'forbid',quote:'不要再安排子 Agent，保留当前结果'}]));
  for (const value of [
    { ...input, enabled: false },
    { ...input, optedOut: collaborationOptOut([{messageId:'u',action:'collaborate',value:'forbid',quote:'只用主Agent'}]) },
    { ...input, goal: undefined },
    { ...input, plan: undefined },
    { ...input, tasks: [] },
    { ...input, plan: { ...input.plan!, id: 'foreign-session' } },
    { ...input, tasks: [{ ...input.tasks[0], orchestrationId: undefined }] },
    { ...input, tasks: [{ ...input.tasks[0], window: 1 }] },
    ...(['paused', 'blocked', 'interrupted', 'completed', 'reviewing'] as const).map((status) => ({
      ...input,
      goal: { ...input.goal!, status },
    })),
  ])
    assert.equal(nextWindowGuidance(value), undefined);
  const later = {
    ...input,
    tasks: [
      { ...input.tasks[0], window: 1 },
      { ...input.tasks[0], id: 'new-manual-work', orchestrationId: undefined },
    ],
  };
  assert.equal(
    nextWindowGuidance(later)?.recommendation,
    'advance_window',
    'later manually delegated work may reuse the same Goal automatic-collaboration history',
  );
});

test(
  'actual service cancellation, fresh delegation, verification and merge produce policy only, with no automatic dispatch or replay',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-next-window-'));
    const store = new Store(join(root, 'local.sqlite'));
    const executor = new IsolatedExecutor(root),
      projects = new ProjectService(store, root),
      groundTruth = new GroundTruthService(store, root);
    let service: CollaborationService | undefined,
      childCalls = 0;
    try {
      assert((await executor.ready()).available);
      const project = await projects.create('owner', {
        name: 'Window guidance fixture',
        engine: 'Web',
        description: '',
      });
      await mkdir(join(project.root, 'docs'), { recursive: true });
      const contract = '{"fixture":"host source binding"}';
      await writeFile(join(project.root, 'docs/game-contract.json'), contract);
      await writeFile(join(project.root, 'index.html'), '<main>actual fixture</main>');
      const workflows = new WorkflowService(store);
      const goal = workflows.create(
        'owner',
        'session',
        project.id,
        '制作可玩的游戏，继续剩余素材、表现与验证',
        'demo',
        { evidencePolicy: 'artifact' },
      );
      workflows.begin('owner', goal.id, 'parent');
      const parent: Run = {
        id: 'parent',
        goalId: goal.id,
        sessionId: 'session',
        projectId: project.id,
        mode: 'demo',
        workMode: 'goal',
        status: 'running',
        prompt: goal.objective,
        text: '',
        startedAt: goal.createdAt,
      };
      store.put('run', 'owner', parent);
      service = new CollaborationService({
        store,
        dataDir: root,
        projects,
        executor,
        groundTruth,
        runChild: async (ctx) => {
          childCalls++;
          await ctx.assertLive();
          if (ctx.task.objective === 'new read-only verification')
            return { summary: 'Read-only report; no runtime or quality approval.', turns: 1 };
          if (ctx.task.objective === 'new visual module') {
            await executor.file(
              ctx.project.root,
              true,
              'write_file',
              { path: 'runtime.js', content: 'export const visual = true;' },
              ctx.signal,
            );
            return { summary: 'Private text module, pending main verification.', turns: 1 };
          }
          await new Promise<void>((_, reject) => {
            if (ctx.signal.aborted) reject(ctx.signal.reason);
            else
              ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
          });
          return { summary: 'not reached', turns: 0 };
        },
      });
      const roles = [
        { id: 'assets', name: '素材', kind: 'implementer' as const, writePaths: ['assets.json'] },
        { id: 'visual', name: '表现', kind: 'implementer' as const, writePaths: ['runtime.js'] },
        { id: 'verification', name: '验证', kind: 'tester' as const, writePaths: [] },
      ];
      service.setPlan('owner', 'session', project.id, {
        objective: goal.objective,
        milestones: ['已知剩余工作'],
        roles,
      });
      const orchestrationId = hash('actual service host dispatch');
      const baselineRoot = join(
        root,
        'collaboration-baselines',
        'owner',
        orchestrationId,
        'project',
      );
      await mkdir(join(baselineRoot, 'docs'), { recursive: true });
      await writeFile(join(baselineRoot, 'docs/game-contract.json'), contract);
      await writeFile(join(baselineRoot, 'index.html'), '<main>actual fixture</main>');
      const source = await executor.file<{ sha256: string }>(
        project.root,
        false,
        'fingerprint_project',
        {},
        new AbortController().signal,
      );
      const original = [];
      for (const role of roles)
        original.push(
          await service.delegate(
            'owner',
            'unpaid-fixture',
            'session',
            project.id,
            'parent',
            'demo',
            {
              roleId: role.id,
              objective: 'original bounded fixture task',
              acceptance: 'Main must inspect actual work',
              writePaths: role.writePaths,
            },
            undefined,
            {
              orchestrationId,
              baselineRoot,
              sourceBinding: {
                contractPath: 'docs/game-contract.json',
                contractSha256: hash(contract),
                sourceSha256: source.sha256,
              },
            },
          ),
        );
      const current = (): NextWindowGuidanceInput => ({
        enabled: true,
        optedOut: false,
        goal: workflows.goal('owner', 'session'),
        plan: service!.plan('owner', 'session'),
        tasks: service!.tasks('owner', 'session'),
      });
      assert.equal(nextWindowGuidance(current())?.recommendation, 'continue_current');
      for (const task of original) await service.cancel('owner', project.id, task.id);
      assert(service.tasks('owner', 'session').every((task) => task.status === 'cancelled'));
      const before = JSON.stringify(
        store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
      );
      const count = childCalls;
      const next = nextWindowGuidance(current());
      assert.equal(next?.recommendation, 'advance_window');
      assert.equal(childCalls, count);
      assert.equal(
        JSON.stringify(
          store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
        ),
        before,
        'policy generation must not mutate or dispatch anything',
      );
      const plan = service.nextWindow('owner', 'session', next!.revision);
      assert.equal(plan.window, 2);
      assert.equal(
        childCalls,
        count,
        'advancing the host window itself does not restart cancelled workers',
      );
      assert.equal(
        nextWindowGuidance(current()),
        undefined,
        'an empty new window cannot be advanced a second time',
      );
      const reviewer = await service.delegate(
        'owner',
        'unpaid-fixture',
        'session',
        project.id,
        'parent',
        'demo',
        {
          roleId: 'verification',
          objective: 'new read-only verification',
          acceptance: 'Actual current snapshot remains unchanged',
          writePaths: [],
        },
      );
      const report = await service.wait('owner', project.id, reviewer.id, 25);
      assert.equal(report.status, 'reported');
      assert.equal(nextWindowGuidance(current())?.recommendation, 'verify_and_merge');
      await service.verify('owner', project.id, 'parent', reviewer.id);
      assert.equal(nextWindowGuidance(current())?.recommendation, 'advance_window');
      const visual = await service.delegate(
        'owner',
        'unpaid-fixture',
        'session',
        project.id,
        'parent',
        'demo',
        {
          roleId: 'visual',
          objective: 'new visual module',
          acceptance: 'Private module independently read and merged',
          writePaths: ['runtime.js'],
        },
      );
      assert.equal((await service.wait('owner', project.id, visual.id, 25)).status, 'reported');
      await service.verify('owner', project.id, 'parent', visual.id);
      assert.equal(service.get('owner', project.id, visual.id).changes.length, 1);
      assert.equal(nextWindowGuidance(current())?.recommendation, 'verify_and_merge');
      await service.merge('owner', project.id, 'parent', visual.id, new AbortController().signal);
      assert.equal(nextWindowGuidance(current())?.recommendation, 'advance_window');
      assert(
        original.every((task) => service!.get('owner', project.id, task.id).status === 'cancelled'),
        'new work must not restore or overwrite old cancelled tasks',
      );
    } finally {
      await service?.close();
      await groundTruth.close();
      await executor.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
