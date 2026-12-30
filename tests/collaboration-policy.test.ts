import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
import {
  collaborationIntent,
  collaborationInstructions,
  defaultGameCollaborationPlan,
  subagentToolNames,
  SubagentProgressTracker,
} from '../apps/agent/collaboration-policy.ts';
import {
  CollaborationService,
  collaborationPlanInput,
  delegateInput,
} from '../apps/agent/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { inspectGridAlpha } from '../apps/agent/game-asset-pixels.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const snapshot = (content = 'game-v1', plan = 'plan-v1'): EngineSnapshot => ({
  files: [
    { path: 'gameplay/combat.js', sha256: sha(content), bytes: content.length },
    { path: 'PLAN.md', sha256: sha(plan), bytes: plan.length },
  ],
  totalBytes: content.length + plan.length,
  sha256: sha(content + plan),
  excluded: [],
  excludedCount: 0,
});
const readResult = (path: string, offset: number, end: number, totalChars = 24000) => ({
  content: [{ type: 'text', text: 'actual host-delivered file page' }],
  details: {
    inspection: { path, fileSha256: sha(path + '-complete-file'), offset, end, totalChars },
  },
});

test('workbench tools do not decide whether the model selected a complex game workflow', () => {
  const pool = ['read_file', 'write_file', 'plan_subagents', 'delegate_subagent'].map((name) => ({
    name,
  })) as AgentTool[];
  for (const objective of [
    '复刻这个视频游戏',
    '帮我还原参考录屏里的Godot游戏',
    '开发一个游戏，包括角色素材、技能构筑和试玩验证',
  ]) {
    const constraints = [{action:'playtest', value:'require', messageId:'1',quote:objective}] as const;
    assert.equal(collaborationIntent(constraints), 'complex_game');
    assert(
      capabilityLoader(pool, objective, false, undefined, { gameTeamActive: true })
        .select()
        .some((t) => t.name === 'delegate_subagent'),
    );
    assert.match(collaborationInstructions({ objective, constraints }), /先由主 Agent.*理解参考视频/);
  }
  assert(
    capabilityLoader(pool, '开发完整可玩的浏览器游戏', false, undefined, { goal: true, gameTeamActive: true })
      .select()
      .some((t) => t.name === 'delegate_subagent'),
  );
  for (const objective of [
    '把游戏按钮颜色改成蓝色',
    '修复游戏中的一个按钮',
    '生成一张游戏图标',
    '只分析如何复刻这个游戏',
    '不要使用子Agent复刻视频游戏',
  ]) {
    assert.equal(collaborationIntent([]), undefined, objective);
    assert.equal(collaborationInstructions({objective}), '', objective);
  }
  assert(
    !capabilityLoader(pool, '复刻这个视频游戏', true, undefined, { gameTeamActive: true })
      .select()
      .some((t) => t.name === 'delegate_subagent'),
  );
  assert.equal(collaborationInstructions({ objective: '复刻这个视频游戏', planning: true }), '');
});

test('named artist requests expose scoped collaboration without widening asset work or bypassing opt-out and permissions', () => {
  const pool = ['read_file', 'write_file', 'plan_subagents', 'delegate_subagent']
    .map((name) => ({ name })) as AgentTool[];
  for (const objective of [
    '请根据游戏录屏8到14秒，使用动画视频生成能力和美术Agent制作一项攻击动作素材，并在浏览器预览。',
    '让美术 Agent生成一套游戏技能图标',
    'Ask an artist agent to generate game character attack animations',
  ]) {
    const constraints = (['gameAssets','collaborate'] as const).map(action => ({
      messageId:'1', action, value:'require' as const, quote:objective,
    }));
    assert.equal(collaborationIntent(constraints, { goal: true }), 'explicit', objective);
    assert.equal(collaborationIntent(constraints, { goal: true, autoOnly: true }), undefined);
    assert(capabilityLoader(pool, objective, false, undefined, { goal: true, gameTeamActive: true })
      .select().some((tool) => tool.name === 'delegate_subagent'), objective);
    const instructions = collaborationInstructions({ objective, goal: true, constraints });
    assert.match(instructions, /不自动添加玩法/);
    assert(!instructions.includes('默认规划参考'), 'An artist request must not acquire gameplay/framework roles');
    assert(!capabilityLoader(pool, objective, true, undefined, { gameTeamActive: true }).select()
      .some((tool) => tool.name === 'delegate_subagent'));
    assert(!capabilityLoader(pool, objective, false,
      (tools) => tools.filter((tool) => tool.name === 'read_file'), { gameTeamActive: true })
      .select().some((tool) => tool.name === 'delegate_subagent'));
  }
  for (const objective of [
    '不用美术Agent，直接生成游戏技能图标',
    '禁止使用美术 Agent制作游戏攻击动画',
    "Don't use artist agents to generate game sprites",
    "Don't use an artist agent to generate game sprites",
    '只用主Agent生成游戏角色，不需要美术Agent',
  ]) {
    const constraints = [{messageId:'1',action:'collaborate',value:'forbid',quote:objective}] as const;
    assert.equal(collaborationIntent(constraints), undefined, objective);
    assert.equal(collaborationInstructions({selected:true,objective,constraints}), '');
  }
});

test('default web/Godot handoff owns disjoint modules and capabilities never grant recursion, Goal completion or writes to reviewers', () => {
  for (const engine of ['web', 'godot'] as const) {
    const plan = collaborationPlanInput.parse(
      defaultGameCollaborationPlan({ objective: '复刻视频游戏', engine }),
    );
    assert.equal(plan.roles.length, 3);
    assert.equal(new Set(plan.roles.flatMap((r) => r.writePaths)).size, 3);
    assert.deepEqual(plan.roles[0].writePaths, ['handoffs/assets/']);
    assert(plan.roles.every((r) => r.responsibility && r.deliveryContract));
    const assetTools = subagentToolNames(plan.roles[0]);
    for (const tool of [
      'generate_image',
      'decompose_reference_image',
      'generate_video',
      'analyze_attachment',
      'analyze_reference',
      'get_perception_result',
    ])
      assert(assetTools.includes(tool));
    for (const tool of [
      'plan_subagents',
      'delegate_subagent',
      'complete_goal',
      'import_generated_asset',
      'import_reference_frame',
      'prepare_game_asset',
      'evaluate_game_visuals',
      'inspect_playtest_capture',
    ])
      assert(!assetTools.includes(tool));
    assert.match(plan.roles[0].deliveryContract!, /二进制不经文本合并/);
    const unsafeReviewer = { ...plan.roles[0], kind: 'reviewer' as const, writePaths: [] };
    assert(!collaborationPlanInput.safeParse({ ...plan, roles: [unsafeReviewer] }).success);
    const restricted = subagentToolNames(unsafeReviewer);
    assert(!restricted.includes('write_file') && !restricted.includes('generate_image'));
    const tester = subagentToolNames({
      id: 'test',
      name: 'Tester',
      kind: 'tester',
      writePaths: [],
      capabilities: ['game', 'perception'],
    });
    assert(tester.includes('run_browser_playtest') && tester.includes('inspect_playtest_capture'));
    assert(!tester.includes('write_file') && !tester.includes('generate_video'));
    assert(
      !collaborationPlanInput.safeParse({
        ...plan,
        roles: [plan.roles[0], { ...plan.roles[1], writePaths: ['handoffs/'] }],
      }).success,
    );
  }
  const old = delegateInput.parse({
    roleId: 'legacy',
    objective: 'work',
    acceptance: 'verify',
    maxTurns: 3,
  });
  assert.equal(old.maxTurns, 3);
  assert.equal(old.checkpointEveryTurns, undefined, 'persisted legacy frequency remains readable');
});

test('actual source hashes and fresh host read coverage allow work beyond four turns without a cumulative turn/time cap', () => {
  const progress = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
  for (let turn = 1; turn <= 48; turn++) {
    progress.recordToolResult(
      'read_file',
      { path: 'design.md', offset: turn * 400 },
      readResult('design.md', turn * 400, (turn + 1) * 400),
    );
    const decision = progress.checkpoint(turn, snapshot());
    assert.equal(decision.checkpoint, turn % 4 === 0);
    if (decision.checkpoint)
      assert.equal(
        decision.sourceSha256,
        snapshot().sha256,
        'audit source SHA remains the complete actual snapshot hash',
      );
    assert.equal(
      decision.shouldStop,
      false,
      'new actual read coverage is progress even without changed source',
    );
  }
  assert.equal(
    progress.checkpoint(52, snapshot('game-v2')).shouldStop,
    false,
    'actual source change is progress',
  );
});

test('plan renames, same pages, new call UUIDs/timestamps, failures and model progress strings do not reset stagnation', () => {
  const progress = new SubagentProgressTracker(
    { maxTurns: 3, stopConditions: { maxNoProgressCheckpoints: 2 } },
    snapshot(),
  );
  for (let turn = 1; turn <= 9; turn++) {
    progress.recordToolResult(
      'update_plan',
      { id: `new-plan-${turn}`, objective: `phase-${turn}` },
      { id: `uuid-${turn}` },
    );
    progress.recordToolResult(
      'read_file',
      { path: 'PLAN.md' },
      { content: [{ type: 'text', text: `PLAN ${turn}` }] },
    );
    progress.recordToolResult(
      'generate_image',
      {},
      { details: { failed: true }, content: [{ type: 'text', text: `failure-${turn}` }] },
    );
    progress.recordToolResult(
      'get_media_job',
      { jobId: `guess-${turn}` },
      { error: `Not found ${turn}` },
      true,
    );
    progress.recordToolResult(
      'read_file',
      { path: 'gameplay/combat.js', requestId: `model-${turn}`, offset: turn, limit: 4000 - turn },
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              text: 'same content',
              updatedAt: `clock-${turn}`,
              requestId: `request-${turn}`,
            }),
          },
        ],
        details: {
          ...readResult('gameplay/combat.js', 0, 100).details,
          toolCallId: `call-${turn}`,
          elapsedMs: turn,
        },
      },
    );
    const decision = progress.checkpoint(turn, snapshot('game-v1', `plan-${turn}`));
    if (turn === 3) assert.equal(decision.unchangedCheckpoints, 0);
    if (turn === 6) assert.equal(decision.unchangedCheckpoints, 1);
    if (turn === 9) {
      assert.equal(decision.shouldStop, true);
      assert.equal(decision.reason, 'no_progress');
    }
  }
});

test('host byte coverage coalesces overlapping/contained pages and continues beyond 2048 fresh pages without counting unsupported summaries', () => {
  const progress = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
  for (let page = 0; page < 2300; page++) {
    progress.recordToolResult(
      'read_file',
      { path: 'long.md', offset: `model-${page}` },
      readResult('long.md', page * 4, page * 4 + 4),
    );
    const decision = progress.checkpoint((page + 1) * 4, snapshot());
    assert.equal(
      decision.shouldStop,
      false,
      `fresh page ${page} must not hit a static result-count cutoff`,
    );
    assert.equal(decision.coverageCount, page + 1);
  }
  // This is already inside the coalesced 0..9200 range; moving offsets/limits is not progress.
  for (let round = 1; round <= 3; round++) {
    progress.recordToolResult(
      'read_file',
      { path: 'long.md', offset: round, limit: 4000 },
      readResult('long.md', round, 4000 + round),
    );
    progress.recordToolResult(
      'read_file',
      { path: 'new.md' },
      { content: [{ type: 'text', text: `claimed new content ${round}` }] },
    );
    const decision = progress.checkpoint(9200 + round * 4, snapshot());
    assert.equal(decision.coverageCount, 2300);
    assert.equal(decision.unchangedCheckpoints, round);
    assert.equal(decision.shouldStop, round === 3);
  }
  const statuses = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
  for (let job = 1; job <= 2300; job++) {
    statuses.recordToolResult(
      'get_media_job',
      { jobId: `actual-backend-job-${job}` },
      { id: `actual-backend-job-${job}`, status: 'succeeded' },
    );
    assert.equal(statuses.checkpoint(job * 4, snapshot()).shouldStop, false);
  }
});

test('repeat pixel inspections use actual bytes and geometry rather than timestamps or tile labels', () => {
  const progress = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
  const image = { width: 8, height: 4, data: new Uint8Array(8 * 4 * 4).fill(255) };
  const record = (turn: number, columns = 1, source = 'same PNG') => {
    const names = Array.from({ length: columns }, (_, i) => `label-${turn}-${i}`);
    const qa = inspectGridAlpha(image, { columns, rows: 1, names });
    progress.recordToolResult(
      'inspect_game_asset_pixels',
      { jobId: `job-${turn}`, names },
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              inspected: true,
              inspectedAt: `clock-${turn}`,
              source: {
                assetId: `asset-${turn}`,
                sha256: sha(source),
                byteVerification: 'sha256-and-size',
              },
              qa,
            }),
          },
        ],
      },
    );
    return progress.checkpoint(turn, snapshot());
  };
  assert.equal(record(4).coverageCount, 1);
  assert.equal(record(8).unchangedCheckpoints, 1);
  assert.equal(record(12, 2).coverageCount, 2);
  assert.equal(record(16, 2, 'different PNG').coverageCount, 3);
  assert.equal(record(20, 2, 'different PNG').unchangedCheckpoints, 1);
  assert.equal(record(24, 2, 'different PNG').shouldStop, false);
  assert.equal(record(28, 2, 'different PNG').shouldStop, true);
});

test('new queued perception receipts do not advance evidence coverage, while a completed result does', () => {
  const progress = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
  const jobId = 'be9fbbe1-214b-43e8-acef-400858e9df5d';
  const receipt = (id: string, status: string, result?: { observation: string }) => ({
    content: [{ type: 'text', text: JSON.stringify({ id, status, result }) }],
  });
  progress.recordToolResult('analyze_attachment', { assetId: 'a' }, receipt(jobId, 'queued'));
  assert.equal(progress.checkpoint(4, snapshot()).coverageCount, 0);
  progress.recordToolResult('analyze_reference', { referenceId: 'b' }, receipt('new-job', 'running'));
  assert.equal(progress.checkpoint(8, snapshot()).unchangedCheckpoints, 2);
  progress.recordToolResult('get_perception_result', { jobId }, receipt(jobId, 'running'));
  assert.equal(progress.checkpoint(12, snapshot()).waitingExternal?.jobId, jobId);
  progress.recordToolResult(
    'get_perception_result',
    { jobId },
    receipt(jobId, 'completed', { observation: 'actual frame evidence' }),
  );
  const completed = progress.checkpoint(16, snapshot());
  assert.equal(completed.unchangedCheckpoints, 0);
  assert.equal(completed.shouldStop, false);
});

test('real backend job status changes count as progress but repeated pending polling does not', () => {
  const progress = new SubagentProgressTracker(
    { maxTurns: 4, stopConditions: { maxNoProgressCheckpoints: 2 } },
    snapshot(),
  );
  progress.recordToolResult(
    'get_media_job',
    { jobId: 'known-job' },
    { id: 'known-job', status: 'running', updatedAt: 't1' },
  );
  assert.equal(progress.checkpoint(4, snapshot()).shouldStop, false);
  progress.recordToolResult(
    'get_media_job',
    { jobId: 'known-job' },
    { id: 'known-job', status: 'running', updatedAt: 't2' },
  );
  assert.equal(progress.checkpoint(8, snapshot()).unchangedCheckpoints, 1);
  progress.recordToolResult(
    'get_media_job',
    { jobId: 'known-job' },
    { id: 'known-job', status: 'succeeded', updatedAt: 't3' },
  );
  assert.equal(progress.checkpoint(12, snapshot()).unchangedCheckpoints, 0);
});

test('host-confirmed media/perception waits freeze stagnation; failed, unknown and model waiting strings never receive an exemption', () => {
  const jobId = 'be9fbbe1-214b-43e8-acef-400858e9df5d';
  for (const toolName of ['get_media_job', 'wait_media_job', 'get_perception_result'] as const) {
    const progress = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
    const actual = (status: string, failed = false) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ...(toolName === 'get_perception_result' ? { id: jobId } : { jobId }),
            status,
          }),
        },
      ],
      details: { failed },
    });
    for (let checkpoint = 1; checkpoint <= 40; checkpoint++) {
      progress.recordToolResult(toolName, { jobId }, actual('running'));
      const decision = progress.checkpoint(checkpoint * 4, snapshot());
      assert.equal(decision.shouldStop, false);
      assert.equal(decision.unchangedCheckpoints, 0);
      assert.deepEqual(decision.waitingExternal, { toolName, jobId, status: 'running' });
    }
    progress.recordToolResult(toolName, { jobId }, actual('failed', true));
    assert.equal(progress.checkpoint(164, snapshot()).waitingExternal, undefined);
    progress.recordToolResult(toolName, { jobId }, actual('unknown', true));
    assert.equal(progress.checkpoint(168, snapshot()).unchangedCheckpoints, 2);
    progress.recordToolResult('update_plan', { waiting: true }, { text: `waiting ${jobId}` });
    assert.equal(progress.checkpoint(172, snapshot()).shouldStop, true);
  }
  const untrusted = new SubagentProgressTracker({ maxTurns: 4 }, snapshot());
  for (let i = 1; i <= 4; i++) {
    untrusted.recordToolResult(
      'wait_media_job',
      { jobId, status: 'running' },
      { content: [{ type: 'text', text: 'waiting for job ' + jobId }] },
    );
    const decision = untrusted.checkpoint(i * 4, snapshot());
    assert.equal(decision.waitingExternal, undefined);
    assert.equal(
      decision.shouldStop,
      i === 4,
      'a model string cannot manufacture a backend-running exemption',
    );
  }
});

async function eventually(predicate: () => boolean, message: string) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail(message);
}

test(
  'real private child checkpoints continue past four turns; role boundary and fresh-source merge guards remain strict',
  { skip: process.platform !== 'darwin', timeout: 25000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-default-child-'));
    const store = new Store(join(dir, 'local.sqlite'));
    const executor = new IsolatedExecutor(dir),
      projects = new ProjectService(store, dir),
      groundTruth = new GroundTruthService(store, dir);
    let calls = 0;
    const service = new CollaborationService({
      store,
      dataDir: dir,
      executor,
      projects,
      groundTruth,
      runChild: async (ctx) => {
        calls++;
        for (let turn = 1; turn <= 9; turn++) {
          await ctx.assertLive();
          await executor.file(
            ctx.project.root,
            true,
            'write_file',
            { path: 'gameplay.js', content: `private progress ${turn}` },
            ctx.signal,
          );
          const decision = await ctx.checkpoint(turn);
          assert(!decision.shouldStop);
          await ctx.saveTranscript([], turn);
        }
        return { summary: '九轮实际文件变更仅在私有副本，主工程未验证。', turns: 9 };
      },
    });
    try {
      assert((await executor.ready()).available);
      const project = await projects.create('owner', {
        name: 'Nine-turn child',
        engine: 'Web',
        description: '',
      });
      await writeFile(join(project.root, 'gameplay.js'), 'main original');
      service.setPlan('owner', 'session', project.id, {
        objective: '验证持续执行',
        milestones: ['实际文件与源版本'],
        roles: [
          {
            id: 'gameplay',
            name: '玩法',
            kind: 'implementer',
            writePaths: ['gameplay.js'],
            capabilities: ['project'],
          },
        ],
      });
      await assert.rejects(
        service.delegate('owner', 'token', 'session', project.id, 'parent', 'demo', {
          roleId: 'gameplay',
          objective: '越权写入口',
          acceptance: '应拒绝',
          writePaths: ['index.html'],
        }),
        /角色权限/,
      );
      const task = await service.delegate(
        'owner',
        'token',
        'session',
        project.id,
        'parent',
        'demo',
        {
          roleId: 'gameplay',
          objective: '修改九轮',
          acceptance: '九轮均有实际进度且私有隔离',
          writePaths: ['gameplay.js'],
          checkpointEveryTurns: 4,
        },
      );
      const result = await service.wait('owner', project.id, task.id, 25);
      assert.equal(result.status, 'reported', result.summary);
      assert.equal(result.turns, 9);
      assert.equal(result.progressCheckpoint?.turns, 8);
      assert.equal(result.progressCheckpoint?.unchangedCheckpoints, 0);
      assert.equal(calls, 1, 'a checkpoint never launches a replacement child/model call');
      assert.equal(await readFile(join(project.root, 'gameplay.js'), 'utf8'), 'main original');
      await writeFile(join(project.root, 'gameplay.js'), 'new main truth');
      await assert.rejects(service.verify('owner', project.id, 'parent', task.id), /版本/);
      assert.equal(service.get('owner', project.id, task.id).status, 'stale');
      assert.equal(await readFile(join(project.root, 'gameplay.js'), 'utf8'), 'new main truth');
    } finally {
      await service.close();
      await groundTruth.close();
      await executor.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'two child seats automatically drain a third queued role and parent cancellation fences running/queued siblings',
  { skip: process.platform !== 'darwin', timeout: 25000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-child-queue-'));
    const store = new Store(join(dir, 'local.sqlite'));
    const executor = new IsolatedExecutor(dir),
      projects = new ProjectService(store, dir),
      groundTruth = new GroundTruthService(store, dir);
    const starts: string[] = [],
      release = new Map<string, () => void>();
    const service = new CollaborationService({
      store,
      dataDir: dir,
      executor,
      projects,
      groundTruth,
      runChild: async (ctx) => {
        starts.push(ctx.task.role.id);
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(ctx.signal.reason || Error('cancelled'));
          ctx.signal.addEventListener('abort', abort, { once: true });
          release.set(ctx.task.role.id, () => {
            ctx.signal.removeEventListener('abort', abort);
            resolve();
          });
          if (ctx.signal.aborted) abort();
        });
        await ctx.assertLive();
        return { summary: 'Only a private task report.', turns: 6 };
      },
    });
    try {
      assert((await executor.ready()).available);
      const project = await projects.create('owner', {
        name: 'Queued modules',
        engine: 'Web',
        description: '',
      });
      service.setPlan(
        'owner',
        'session',
        project.id,
        defaultGameCollaborationPlan({ objective: '复刻视频游戏' }),
      );
      const tasks = [];
      for (const roleId of ['assets', 'gameplay', 'framework'])
        tasks.push(
          await service.delegate('owner', 'token', 'session', project.id, 'parent', 'demo', {
            roleId,
            objective: `私有${roleId}任务`,
            acceptance: '仅私有模块',
            writePaths: [
              roleId === 'assets'
                ? 'handoffs/assets/'
                : `${roleId === 'framework' ? 'runtime' : roleId}/`,
            ],
          }),
        );
      await eventually(() => starts.length === 2, 'first two children did not start');
      assert.deepEqual(
        [...starts].sort(),
        ['assets', 'gameplay'],
        'both first seats start; snapshot completion order is intentionally concurrent',
      );
      assert.equal(service.get('owner', project.id, tasks[2].id).status, 'queued');
      release.get('assets')!();
      await eventually(
        () => starts.length === 3,
        'third child did not automatically start after capacity was freed',
      );
      assert.equal(starts[2], 'framework');
      // Fourth task queues behind gameplay + framework; cancellation must not start it.
      const fourth = await service.delegate(
        'owner',
        'token',
        'session',
        project.id,
        'next-round-parent',
        'demo',
        {
          roleId: 'assets',
          objective: '不应在暂停后启动',
          acceptance: '保持未运行',
          writePaths: ['handoffs/assets/'],
        },
      );
      assert.equal(service.get('owner', project.id, fourth.id).status, 'queued');
      await service.cancelSession('other-owner', 'session');
      assert(service.hasActive('owner', 'session'), 'a different owner cannot cancel this session');
      await service.cancelParent('next-round-parent');
      assert.equal(starts.length, 3);
      assert(
        service.hasActive('owner', 'session'),
        'one main-run stop does not cancel the prior run children',
      );
      await service.cancelSession('owner', 'session');
      assert.equal(starts.length, 3);
      assert(!service.hasActive('owner', 'session'));
      assert.equal(service.leases.list('owner', project.id).length, 0);
      assert.equal(service.get('owner', project.id, fourth.id).status, 'cancelled');
      await assert.rejects(
        service.delegate('owner', 'token', 'session', project.id, 'parent', 'demo', {
          roleId: 'assets',
          objective: '已停止父任务不可再创建',
          acceptance: '拒绝',
        }),
        /停止/,
      );
    } finally {
      await service.close();
      await groundTruth.close();
      await executor.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
