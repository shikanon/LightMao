import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { firstBrowserPlaytestFocus } from '../apps/agent/first-playtest-focus.ts';
import { claimExecutionFocus, dispatchExecutionFocus, executionFocusAllows, executionFocusPayload } from '../apps/agent/goal-execution-focus.ts';
import { goalDigest, requiresExecution } from '../apps/agent/long-horizon.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { createApi } from '../apps/api/server.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, GamePreview, Run, ToolDetail } from '../packages/shared/types.ts';
import type { GoalCheckpoint } from '../packages/shared/long-horizon.ts';

function boundary() {
  const source = { sha256: goalDigest('current source'), files: [], totalBytes: 0, excluded: [], excludedCount: 0 };
  const environmentVersion = goalDigest('current environment');
  const runtime = {
    checkpointId: 'preview-cp', sourceVersion: source.sha256, environmentVersion,
    action: 'verify', validationDebt: 22, noProgressCheckpoints: 16,
    strategyAttempt: { reviewId: 'settled-review', status: 'pending', sourceVersion: source.sha256 },
  } as AgentGoal['runtime'];
  const goal = {
    id: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), status: 'active',
    currentRunId: randomUUID(), contractHash: goalDigest('contract'), evidencePolicy: 'playtest', runtime,
  } as AgentGoal;
  const plan = {
    id: goal.sessionId, sessionId: goal.sessionId, projectId: goal.projectId,
    goalId: goal.id, contractHash: goal.contractHash, revision: 3,
    steps: [{ id: 'check', text: '核对当前模块接线', acceptance: '真实浏览器验证', status: 'in_progress' }],
  } as AgentPlan;
  const preview = {
    id: randomUUID(), projectId: goal.projectId, sessionId: goal.sessionId, runId: goal.currentRunId,
    sourceSha256: source.sha256, entry: 'index.html', active: true, purpose: 'agent',
    busy: false, canClose: true,
  } as GamePreview;
  const cp = {
    id: runtime!.checkpointId, goalId: goal.id, sessionId: goal.sessionId, projectId: goal.projectId,
    runId: goal.currentRunId, contractHash: goal.contractHash,
    input: { sourceVersion: source.sha256, operation: { name: 'start_game_preview', succeeded: true } },
    runtime,
  };
  const checkpoint = { ...cp, sha256: goalDigest(cp) } as GoalCheckpoint;
  return {
    goal, plan, preview, checkpoint, source,
    review: { id: 'settled-review', goalId: goal.id, contractHash: goal.contractHash!, environmentVersion, repairOnly: true },
    tools: ['run_browser_playtest'], hasPriorPlaytest: false, guardAllowed: true,
  };
}

test('first-test focus requires the actual current preview checkpoint and preserves Agent-chosen inputs', async () => {
  const b = boundary(), focus = firstBrowserPlaytestFocus(b);
  assert(focus);
  const selected = { entry: b.preview.entry, expectedSourceSha256: b.source.sha256,
    goal: 'Use the observed start action', assertions: [{ field: 'inputs', op: 'gte', value: 1 }],
    actionRules: [{ when: [{ field: 'phase', op: 'eq', value: 'menu' }], actionId: 'start' }] };
  assert(executionFocusAllows(focus, 'run_browser_playtest', selected));
  assert.equal(executionFocusAllows(focus, 'run_browser_playtest', { ...selected, entry: 'other.html' }), false);
  assert.equal(executionFocusAllows(focus, 'run_browser_playtest', { ...selected, replayOf: randomUUID() }), false);
  const wire = executionFocusPayload({
    messages: [{ role: 'system', content: focus.text }],
    tools: [{ type: 'function', function: { name: 'run_browser_playtest', parameters: {
      type: 'object', properties: { goal: { type: 'string' }, assertions: { type: 'array' },
        actionRules: { type: 'array' }, replayOf: { type: 'string' } },
    } } }],
  }, focus)!;
  assert.deepEqual(wire.tool_choice, { type: 'function', function: { name: 'run_browser_playtest' } });
  assert.deepEqual(wire.tools[0].function.parameters.properties.actionRules, { type: 'array' });
  assert.deepEqual(wire.tools[0].function.parameters.required, ['entry', 'expectedSourceSha256', 'goal', 'assertions']);
  assert.equal(Object.hasOwn(wire.tools[0].function.parameters.properties, 'replayOf'), false);
  for (const changed of [
    { guardAllowed: false }, { hasPriorPlaytest: true }, { tools: [] },
    { goal: { ...b.goal, status: 'interrupted' as const } },
    { preview: { ...b.preview, active: false } }, { preview: { ...b.preview, busy: true } },
    { preview: { ...b.preview, runId: randomUUID() } },
    { preview: { ...b.preview, sourceSha256: goalDigest('older source') } },
    { preview: { ...b.preview, sessionId: randomUUID() } },
    { review: { ...b.review, environmentVersion: goalDigest('old environment') } },
    { checkpoint: { ...b.checkpoint, sha256: goalDigest('tampered checkpoint') } },
    { checkpoint: { ...b.checkpoint, id: 'not-the-latest-checkpoint' } },
    { plan: { ...b.plan, contractHash: goalDigest('old contract') } },
    { plan: { ...b.plan, steps: [{ ...b.plan.steps[0], text: '修复 main.js 的真实输入', editTarget: { path: 'main.js' } }] } },
  ]) assert.equal(firstBrowserPlaytestFocus({ ...b, ...changed }), undefined, JSON.stringify(changed));
  const root = await mkdtemp(join(tmpdir(), 'lm-first-test-claim-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    assert(claimExecutionFocus(store, 'owner', 'first-run', focus));
    store.put('run', 'owner', { id: 'first-run', status: 'interrupted', endedAt: new Date().toISOString() });
    assert.equal(claimExecutionFocus(store, 'owner', 'new-run', focus), false);
    dispatchExecutionFocus(store, 'owner', 'first-run', focus.key);
    assert.equal(claimExecutionFocus(store, 'owner', 'first-run', focus), false);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test('an explicit current browser plan schedules its first test before stagnation or strategy review', () => {
  const b = boundary();
  const files = [{ path: 'index.html', bytes: 15, sha256: goalDigest('authored entry') }];
  const source = { files, sha256: goalDigest(files), totalBytes: 15, excluded: [], excludedCount: 0 };
  const runtime = { ...b.goal.runtime!, sourceVersion: source.sha256, noProgressCheckpoints: 0,
    validationDebt: 1, activeErrors: [], unresolvedChildren: 0, conflictedLeases: 0,
    strategyAttempt: undefined };
  const goal = { ...b.goal, runtime, checkpointCount: 1, supervision: { enabled: true } } as unknown as AgentGoal;
  const plan = { ...b.plan, steps: [{ id: 'core-loop', status: 'in_progress', action: 'playtest',
    target: { engine: 'browser' }, text: '验证核心循环', acceptance: '完整真实输入证据',
    expectedEvidence: [{ kind: 'playtest' }] }] } as AgentPlan;
  const preview = { ...b.preview, sourceSha256: source.sha256 };
  const cp = { ...b.checkpoint, sequence: 1, runtime,
    input: { ...b.checkpoint.input, phase: 'tool', sourceVersion: source.sha256,
      environmentVersion: runtime.environmentVersion } };
  const seal = (value: typeof cp) => {
    const { sha256: _, ...body } = value; return { ...body, sha256: goalDigest(body) } as GoalCheckpoint;
  };
  const checkpoint = seal(cp);
  const input = { ...b, goal, plan, preview, source, checkpoint, review: undefined };
  const focus = firstBrowserPlaytestFocus(input);
  assert(focus);
  assert.equal(focus.reviewId, undefined);
  assert.equal(focus.planStepId, 'core-loop');
  assert.deepEqual(focus.tools, ['run_browser_playtest']);
  assert.equal(focus.firstPlaytest?.expectedSourceSha256, source.sha256);
  assert.equal(JSON.parse(focus.text).grantsAcceptance, false);
  for (const changes of [
    { goal: { ...goal, supervision: { ...goal.supervision!, enabled: false } } },
    { goal: { ...goal, runtime: { ...runtime, validationDebt: 0 } } },
    { goal: { ...goal, runtime: { ...runtime, activeErrors: ['native error'] } } },
    { goal: { ...goal, runtime: { ...runtime, unresolvedChildren: 1 } } },
    { goal: { ...goal, runtime: { ...runtime, conflictedLeases: 1 } } },
    { goal: { ...goal, checkpointCount: 2 } },
    { plan: { ...plan, steps: [{ ...plan.steps[0], action: 'read', target: { path: 'index.html' } }] } },
    { plan: { ...plan, steps: [{ ...plan.steps[0], target: { engine: 'browser', replayOf: randomUUID() } }] } },
    { checkpoint: seal({ ...cp, input: { ...cp.input, phase: 'inspection' } }) },
    { checkpoint: seal({ ...cp, input: { ...cp.input, externalChange: true } }) },
    { checkpoint: seal({ ...cp, input: { ...cp.input, environmentVersion: goalDigest('other environment') } }) },
    { checkpoint: seal({ ...cp, runtime: { ...runtime, validationDebt: 9 } }) },
    { source: { ...source, files: [] } },
    { preview: { ...preview, entry: 'missing.html' } },
  ]) assert.equal(firstBrowserPlaytestFocus({ ...input, ...changes } as typeof input), undefined);
});

for (const outcome of ['passed', 'failed-assertion', 'source-drift'] as const) {
  test(`native Main first test after a source-bound preview (${outcome})`,
    { skip: process.platform !== 'darwin', timeout: 45000 }, async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-first-test-native-')));
      let phase: 'investigate' | 'resume' = 'investigate', decisions = 0, focused = 0, normalAfter = false;
      let projectRoot = '', observedSource = '';
      const errors: string[] = [];
      const call = (name: string, args: unknown, index = 0) => ({
        index, type: 'function', id: `${phase}-${decisions}-${index}`,
        function: { name, arguments: JSON.stringify(args) },
      });
      const upstream = createServer(async (req, res) => {
        try {
          let raw = ''; for await (const chunk of req) raw += chunk;
          const body = JSON.parse(raw), messages = JSON.stringify(body.messages);
          let toolCalls: object[] | undefined, content = '还需按实际画面和原Goal完成验收。';
          if (messages.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
            if (focused) {
              normalAfter = true;
              assert(!messages.includes('"firstPlaytest":'));
            }
            content = JSON.stringify({ summary: content });
          }
          else {
            decisions++;
            if (phase === 'investigate' && decisions === 1)
              toolCalls = [call('write_file', { path: 'investigation.txt', content: 'verified note '.repeat(1024) })];
            else if (phase === 'investigate' && decisions === 2)
              toolCalls = Array.from({ length: 17 }, (_, index) =>
                call('read_file', { path: 'investigation.txt', offset: index * 256, limit: 256 }, index));
            else if (phase === 'resume' && decisions === 1)
              toolCalls = [call('start_game_preview', { entry: 'index.html' })];
            else if (phase === 'resume' && body.tool_choice?.function?.name === 'run_browser_playtest') {
              focused++;
              assert.equal(focused, 1);
              assert.deepEqual(body.tools.map((t: any) => t.function.name), ['run_browser_playtest']);
              assert(messages.includes('firstPlaytest'));
              const props = body.tools[0].function.parameters.properties;
              observedSource = props.expectedSourceSha256.enum[0];
              if (outcome === 'source-drift') await writeFile(join(projectRoot, 'external.txt'), 'external change');
              const win = { field: 'phase', op: 'eq', value: 'won' };
              toolCalls = [call('run_browser_playtest', {
                entry: props.entry.enum[0], expectedSourceSha256: observedSource,
                goal: 'Exercise one actual Enter event', maxDurationSeconds: 30,
                audioSampleSeconds: 0, viewport: { width: 240, height: 240 },
                actionRules: [{ when: [{ field: 'phase', op: 'eq', value: 'menu' }], actionId: 'play' }],
                stopWhen: { all: [win] },
                assertions: [win, { field: 'inputs', op: 'eq', value: outcome === 'failed-assertion' ? 2 : 1 }],
              })];
            } else if (phase === 'resume') {
              normalAfter = true;
              assert(!messages.includes('"firstPlaytest":'));
            }
          }
          const frame = (delta: object, stop: string | null) => 'data: ' + JSON.stringify({
            id: 'unbilled-first-test-fixture', object: 'chat.completion.chunk', model: 'local-fixture',
            choices: [{ index: 0, delta, finish_reason: stop }],
            ...(stop ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } } : {}),
          }) + '\n\n';
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
            frame(toolCalls ? { role: 'assistant', tool_calls: toolCalls } : { role: 'assistant', content }, null) +
            frame({}, toolCalls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
        } catch (error) { errors.push(String(error)); res.writeHead(500).end('fixture failed'); }
      });
      let api: Awaited<ReturnType<typeof createApi>> | undefined;
      let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
      try {
        await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
        api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-loopback-first-test',
          arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
        await api.app.listen({ host: '127.0.0.1', port: 0 });
        const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
        const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
        local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
        const inject = async (method: 'GET' | 'POST', url: string, payload?: object) => {
          const response = await local!.app.inject({ method, url, headers, payload });
          assert.equal(response.statusCode, 200, response.body); return response.json();
        };
        await inject('GET', '/local/bootstrap');
        const project = await inject('POST', '/local/projects', { name: 'First real test fixture', engine: 'Web' });
        projectRoot = project.root;
        const html = `<!doctype html><canvas width="240" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
let inputs=0;const c=document.querySelector('canvas').getContext('2d');
function publish(){c.fillStyle=inputs?'#31634b':'#293c5f';c.fillRect(0,0,240,240);
c.fillStyle='#ffe190';c.fillRect(20,80,inputs?170:30,30);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{phase:inputs?'won':'menu',inputs},actions:inputs?[]:[{id:'play',label:'Start',key:'ENTER',holdMs:20}]});}
onkeydown=e=>{if(e.isTrusted&&e.key==='Enter'){inputs++;publish()}};publish();</script>`;
        await writeFile(join(project.root, 'index.html'), html);
        const session = await inject('POST', '/local/sessions', { projectId: project.id });
        const objective = '验证现有浏览器游戏的首次真实输入，写入验证笔记并按日志修复问题。';
        const workflow = local.workflows;
        const goal = workflow.create(owner, session.id, project.id, objective, 'ark', { evidencePolicy: 'playtest' });
        workflow.enableSupervision(owner, session.id);
        workflow.plan(owner, session.id, project.id, {
          objective, contractHash: goal.contractHash,
          steps: [{ id: 'check', text: '核对当前模块接线', acceptance: '实际浏览器验证输入', status: 'in_progress' }],
        });
        async function runMain() {
          const run = await inject('POST', `/local/sessions/${session.id}/runs`, { prompt: '继续', mode: 'ark', workMode: 'goal' }) as Run;
          const deadline = Date.now() + 30000;
          while (Date.now() < deadline && local!.store.get<Run>('run', run.id, owner)?.status === 'running' && !errors.length) await delay(20);
          assert.deepEqual(errors, []);
          const saved = local!.store.get<Run>('run', run.id, owner)!;
          assert.notEqual(saved.status, 'running', saved.error); return saved;
        }
        const stalled = await runMain();
        assert.equal(stalled.status, 'completed', JSON.stringify({
          error: stalled.error, runtime: workflow.goal(owner, session.id)?.runtime,
          tools: local.store.list<ToolDetail>('tool-detail', owner).map((t) => ({ name: t.name, isError: t.isError, summary: t.summary })),
        }));
        const pending = workflow.goal(owner, session.id)!;
        assert.equal(pending.status, 'reviewing');
        assert((pending.runtime?.noProgressCheckpoints ?? 0) >= 16);
        assert((pending.runtime?.validationDebt ?? 0) > 0);
        assert.equal(requiresExecution(pending.runtime), false);
        assert.equal(local.playtests.goalPlaytests(owner, goal).length, 0);
        const { intent } = workflow.startReview(owner, session.id, pending.revision);
        workflow.recordReview(owner, session.id, intent.id, {
          action: 'change_strategy', summary: '已有源码且无运行证据，打开当前预览后实际试玩。',
          alternatives: ['使用普通试玩工具取得真实输入与截图。'],
        });
        phase = 'resume'; decisions = 0;
        const resumed = await runMain();
        assert.equal(resumed.status, 'completed', resumed.error);
        assert.equal(focused, 1);
        if (outcome === 'source-drift') {
          // Native environment admission hands this run to review before
          // another model request. No ordinary test of stale source starts.
          assert.equal(workflow.goal(owner, session.id)?.runtime?.action, 'rebase');
          assert.equal(workflow.goal(owner, session.id)?.status, 'reviewing');
        } else assert(normalAfter);
        const claims = local.store.list<any>('goal-execution-focus', owner).filter((c) => c.firstPlaytest);
        assert.equal(claims.length, 1);
        assert.equal(claims[0].dispatched, true);
        const tools = local.store.list<ToolDetail>('tool-detail', owner).filter((t) =>
          t.runId === resumed.id && t.name === 'run_browser_playtest');
        assert.equal(tools.length, 1);
        const jobs = local.playtests.goalPlaytests(owner, goal);
        if (outcome === 'source-drift') {
          assert.equal(jobs.length, 0);
          assert(tools[0].isError);
          assert.match(tools[0].summary, /已变化|SOURCE_CHANGED/);
        } else {
          assert.equal(jobs.length, 1);
          const job = jobs[0];
          assert.equal(job.status, outcome === 'passed' ? 'passed' : 'failed', job.error);
          assert.equal(job.sourceSha256, observedSource);
          assert.equal(job.inputActions, 1);
          assert(job.screenshotSha256);
          assert.equal(job.replay, undefined);
          assert.equal(job.requestIds.length, 0);
          assert.equal(job.assertions[1].passed, outcome === 'passed');
          assert(local.playtests.firstPlaytestPreview(owner, workflow.goal(owner, session.id)!, observedSource) === undefined);
        }
        assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), html);
        assert.notEqual(workflow.goal(owner, session.id)?.status, 'completed');
      } finally {
        await local?.app.close();
        await api?.app.close();
        upstream.closeAllConnections();
        await new Promise<void>((done) => upstream.close(() => done()));
        await rm(root, { recursive: true, force: true });
      }
    });
}

test('ordinary first-test source pin rejects changed bytes before a job or input starts', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-first-test-source-pin-')));
  const store = new Store(join(root, 'local.sqlite')), projects = new ProjectService(store, root),
    executor = new IsolatedExecutor(root), owner = randomUUID(), session = randomUUID(), run = randomUUID();
  const service = new PlaytestService(store, root, executor, projects, 'http://127.0.0.1:1');
  try {
    const project = await projects.create(owner, { name: 'Source pin fixture', description: '', engine: 'Web' });
    await writeFile(join(project.root, 'index.html'), '<!doctype html><p>Initial bytes</p>');
    const preview = await service.createPreview(owner, project.id, 'index.html', async () => {}, undefined,
      { sessionId: session, runId: run, purpose: 'agent' });
    const goal = { id: randomUUID(), currentRunId: run, sessionId: session, projectId: project.id } as AgentGoal;
    assert.equal(service.firstPlaytestPreview(owner, goal, preview.sourceSha256)?.id, preview.id);
    assert.equal(service.firstPlaytestPreview(owner, { ...goal, sessionId: randomUUID() }, preview.sourceSha256), undefined);
    await writeFile(join(project.root, 'index.html'), '<!doctype html><p>Changed bytes</p>');
    const tool = createPlaytestTools({
      service, owner, project: project.id, session, run, token: 'unbilled-fixture',
      allowed: ['run_browser_playtest'], runs: new Set(), authorize: async () => {}, authorizeGodot: async () => {},
    }).find((tool) => tool.name === 'run_browser_playtest')!;
    const result = await tool.execute('initial-source-pinned-request', {
      entry: preview.entry, expectedSourceSha256: preview.sourceSha256, goal: 'Check current bytes',
      assertions: [{ field: 'phase', op: 'eq', value: 'won' }], audioSampleSeconds: 0,
    });
    const text = result.content.find((c) => c.type === 'text');
    assert(text && text.type === 'text');
    const receipt = JSON.parse(text.text);
    assert.equal(receipt.outcome, 'not_started');
    assert.equal(receipt.code, 'PREVIEW_SOURCE_CHANGED');
    assert.equal(store.list('playtest', owner).length, 0);
    assert.equal(service.preview(owner, preview.id).active, true);
    await service.closePreview(owner, preview.id, { projectId: project.id, sessionId: session });
    assert.equal(service.firstPlaytestPreview(owner, goal, preview.sourceSha256), undefined);
  } finally {
    await service.close(); await executor.close(); store.close(); await rm(root, { recursive: true, force: true });
  }
});
