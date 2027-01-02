import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { Value } from 'typebox/value';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService, workflowTools } from '../apps/agent/workflows.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { UserDecisions } from '../apps/agent/user-decision.ts';
import { createConsultation } from '../apps/agent/general-consultation.ts';
import { createGeneralVerificationTool } from '../apps/agent/general-verification.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { gamePlanDisclosure, withWorkflowContract } from '../apps/agent/workflow-contract.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { sessionHistoryReader } from '../apps/agent/conversation-context.ts';
import { SessionService } from '../apps/agent/sessions.ts';

const scope = { ownerId: 'owner', sessionId: 'session', projectId: 'project', runId: 'run' };
const step = { id: 's1', text: 'Check data', acceptance: 'Summarize', status: 'pending' };
const file = { kind: 'file' as const, ref: 'data.csv' };
const proof = { ...file, sha256: 'a'.repeat(64), summary: 'checked' };
const completed = { ...step, action: 'read', target: { path: file.ref }, status: 'completed' };
const objective = 'Report';
const send = (tool: AgentTool, input: object) =>
  tool.execute('call', input, new AbortController().signal);
const accepts = (tool: AgentTool, args: Record<string, unknown>, valid: boolean) => {
  assert.equal(Value.Check(tool.parameters, args), valid, tool.name + ' ' + JSON.stringify(args));
  const validate = () =>
    validateToolArguments(tool, {
      type: 'toolCall',
      id: 'test',
      name: tool.name,
      arguments: JSON.parse(JSON.stringify(args)),
    });
  if (valid) assert.doesNotThrow(validate);
  else assert.throws(validate);
};
async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-tool-contracts-'));
  const store = new Store(join(dir, 'store.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  store.put('project', 'owner', { id: 'project', root: dir });
  store.put('session', 'owner', { id: 'session', projectId: 'project' });
  const service = new WorkflowService(store);
  let verified = 0;
  const tools = (gameTeamActive = false, goalInScope = true) =>
    workflowTools(
      service,
      'owner',
      'session',
      'project',
      false,
      [],
      async () => {
        verified++;
        return [proof];
      },
      { gameTeamActive, goalInScope },
    );
  const create = () =>
    service.create('owner', 'session', 'project', objective, 'ark', { evidencePolicy: 'artifact' });
  return { store, service, tools, create, dir, verified: () => verified };
}

test('plan declarations reject invalid shapes before execution in both teams', async (t) => {
  const { tools } = await setup(t);
  for (const game of [false, true]) {
    const plan = tools(game)[0];
    accepts(plan, { objective, steps: [step] }, true);
    accepts(plan, { steps: [step] }, false);
    accepts(plan, { objective, steps: [completed] }, true);
    accepts(plan, { objective, steps: [{ ...completed, expectedEvidence: [file] }] }, true);
    accepts(plan, { objective, steps: [{ ...step, dependsOn: [], status: 'completed' }] }, true);
    if (game) {
      accepts(plan, { objective, steps: [{...step, action:'playtest', target:{engine:'browser'}}] }, false);
      const test = { ...step, action: 'playtest', expectedEvidence: [{ kind: 'playtest' }] };
      accepts(plan, { objective, steps: [{ ...test, target: { path: 'data.csv' } }] }, false);
      accepts(plan, { objective, steps: [{ ...test, target: { engine: 'browser' } }] }, true);
    }
    for (const change of [
      { id: 's 1' },
      { id: 'x'.repeat(61) },
      { text: ' ' },
      { acceptance: '' },
      { acceptance: 'x'.repeat(601) },
      { dependsOn: ['bad id'] },
      { action: 'read' },
      { action: 'read', target: {}, expectedEvidence: [file] },
      { target: { path: 'data.csv' } },
      { expectedEvidence: [file] },
      { dependsOn: ['other'] },
      { completion: {} },
      { action: 'read', target: { path: file.ref }, status: 'reported' },
    ]) {
      accepts(plan, { objective, steps: [{ ...step, ...change }] }, false);
    }
  }
});

test('the game planning outline expands only by request and keeps native structured calls intact', async (t) => {
  const { service, verified } = await setup(t);
  const input = { objective, steps: [step] };
  const detail = { describe: 'actions' };
  const start = () => {
    const planDisclosure = gamePlanDisclosure();
    const [plan] = workflowTools(service, 'owner', 'session', 'project', true, [], async () => [],
      { gameTeamActive: true, planDisclosure });
    const wire = { tools: [{ function: { name: plan.name, parameters: plan.parameters } }] };
    const projected = () => (planDisclosure.project(wire) as typeof wire).tools[0].function;
    return { plan, wire, planDisclosure, projected };
  };
  const { plan, projected, planDisclosure } = start();
  const outline = { ...plan, ...projected() };
  assert.doesNotMatch(JSON.stringify(outline.parameters), /eventPacket|replayRecipeSha256|expectedEvidence/);
  assert(JSON.stringify(outline.parameters).length < JSON.stringify(plan.parameters).length / 3);
  const noPlan = { tools: [{ function: { name: 'read_file' } }] };
  assert.equal(planDisclosure.project(noPlan), noPlan);
  for (const tool of [outline, plan]) {
    accepts(tool, detail, true);
    accepts(tool, input, true);
    for (const args of [{}, { ...detail, ...input }, { objective }, { steps: [step] },
      { objective, steps: [{ ...step, status: 'completed' }] }]) accepts(tool, args, false);
  }
  const result = await send(plan, detail);
  assert(!result.details.failed, JSON.stringify(result.content));
  assert.equal(service.view('owner', 'session').plan, undefined);
  assert.equal(verified(), 0);
  assert.match(JSON.stringify(projected().parameters), /eventPacket/);
  const other = start();
  assert.deepEqual(other.projected().parameters, outline.parameters);
  const precise = { objective, steps: [{ ...step, action: 'playtest', target: { engine: 'browser' },
    expectedEvidence: [{ kind: 'playtest' }] }] };
  accepts({ ...plan, ...projected() }, precise, true);
  accepts(other.plan, precise, true);
  assert(!(await send(other.plan, precise)).details.failed);
  assert.deepEqual(service.view('owner', 'session').plan?.steps, precise.steps);
  assert.equal(verified(), 0);
});

test('plan declarations and host agree on conflicting targets and incomplete dependencies', async (t) => {
  const { service, tools } = await setup(t);
  const run = tools(true)[0];
  const [plan] = workflowTools(service, 'owner', 'session', 'project', true, [], async () => []);
  for (const tool of [run, plan]) {
    for (const [action, target, expectedEvidence] of [
      ['playtest', { engine: 'browser', path: 'index.html' }, [{ kind: 'playtest' }]],
      ['validate', { engine: 'godot', path: 'project.godot' }, [{ kind: 'engine-job' }]],
      ['validate', { engine: 'browser', scope: 'frames' }, [{ kind: 'playtest' }]],
      ['create', { path: file.ref, engine: 'browser' }, [file]],
      ['read', { path: file.ref, kind: 'visual' }, [file]],
      ['assess', { kind: 'visual', scope: 'whole-game', path: file.ref }, [{ kind: 'visual-assessment' }]],
    ] as const) {
      const args = { objective, steps: [{ ...step, action, target, expectedEvidence }] };
      accepts(tool, args, false);
      const result = await send(tool, args);
      assert(result.details.failed);
      assert.match(JSON.stringify(result.content), /action 与 target 不匹配/);
    }
    const plain = { objective, steps: [step, { ...step, id: 's2', dependsOn: ['s1'] }] };
    accepts(tool, plain, false);
    assert((await send(tool, plain)).details.failed);
    assert.equal(service.view('owner', 'session').plan, undefined);
  }
});

test('scope and parameters of private progress and capability requests match the host', async (t) => {
  const { tools } = await setup(t);
  const list = tools();
  const request = list.find((t) => t.name === 'request_capability')!;
  const note = list.find((t) => t.name === 'record_progress')!;
  accepts(request, { pluginId: 'test', reason: ' ' }, false);
  accepts(note, { summary: 'ok', gaps: [' '] }, false);
  accepts(note, { summary: 'ok', evidenceRefs: [{ ...file, extra: true }] }, false);
  accepts(note, { summary: 'ok', evidenceRefs: [file] }, true);
  assert(
    !tools(false, false).some((t) =>
      ['update_plan', 'record_progress', 'complete_goal'].includes(t.name),
    ),
  );
});

test('a past completed Goal cannot block an ordinary verified file plan', async (t) => {
  const { service, tools, create } = await setup(t);
  create();
  service.complete('owner', 'session', [proof]);
  const result = await send(tools()[0], { objective: 'Next', steps: [completed] });
  assert(!result.details.failed, JSON.stringify(result.content));
  const view = service.view('owner', 'session');
  assert.equal(view.goal?.status, 'completed');
  assert.equal(view.plan?.goalId, undefined);
  assert.equal(view.plan?.steps[0].completion?.evidence[0].ref, file.ref);
});

test('original Goal contracts are optional but pin the actual value on both declarations and host checks', async (t) => {
  const { tools, create, verified } = await setup(t);
  const goal = create();
  for (const name of ['update_plan', 'complete_goal']) {
    const tool = tools().find(t => t.name === name)!;
    const input = name === 'update_plan' ? { steps: [completed] }
      : { evidence: [file], report: { findings: '检查当前项目交付文件', verification: '回读完整原件并复核', limitations: '仅本次结果' } };
    accepts(tool, input, true);
    accepts(tool, { ...input, contractHash: goal.contractHash }, true);
    const invalid = { ...input, contractHash: 'a'.repeat(64) };
    accepts(tool, invalid, false);
    const response = await send(tool, invalid);
    assert(response.details.failed);
    assert.match(JSON.stringify(response.content), /contractHash.*省略/);
  }
  assert.equal(verified(), 0);
});

test('amended goals require current contract on plan and completion before running the verifier', async (t) => {
  const { service, tools, create, verified } = await setup(t);
  const initial = create();
  const before = tools();
  service.amend('owner', 'session', 'Include totals', 'amendment');
  const contractHash = service.goal('owner', 'session')!.contractHash;
  const current = tools();
  for (const name of ['update_plan', 'complete_goal']) {
    const args = name === 'update_plan' ? { steps: [completed] } : { evidence: [file], report: { findings: '核对当前项目交付文件，结果符合指定目标。', verification: '检查本次写入和原文件的当前版本，文件内容与要求一致。', limitations: '仅核对本次交付。' } };
    const tool = current.find((t) => t.name === name)!;
    accepts(tool, args, false);
    accepts(tool, { ...args, contractHash }, true);
    accepts(tool, { ...args, contractHash: initial.contractHash }, false);
    assert((await send(tool, args)).details.failed);
    assert(
      (
        await send(
          before.find((t) => t.name === name)!,
          { ...args, contractHash },
        )
      ).details.failed,
    );
  }
  assert.equal(verified(), 0);
  const note = current.find((t) => t.name === 'record_progress')!;
  assert(!(await send(note, { summary: 'New work' })).details.failed);
  assert(!(await send(current[0], { steps: [step], contractHash })).details.failed);
  assert.equal(service.view('owner', 'session').plan?.contractHash, contractHash);
});

test('general completion requires a report even with other file evidence', async (t) => {
  const { tools, create, verified } = await setup(t);
  create();
  const tool = tools().find(t => t.name === 'complete_goal')!;
  const report = { findings: '逐行核对总数', verification: '数据源与汇总行一致', limitations: '未抽样上月数据' };
  accepts(tool, { evidence: [file] }, false);
  accepts(tool, { evidence: [], report }, true);
  accepts(tool, { evidence: [file], report: { ...report, verification: ' ' } }, false);
  assert((await send(tool, { evidence: [file] })).details.failed);
  assert.equal(verified(), 0);
  assert((await send(tool, { evidence: [], report })).details.failed, 'the verifier did not save a report');
  assert.equal(verified(), 1);
});

test('completion evidence matches the Goal policy including mandatory runtime and playtest kinds', async (t) => {
  const { tools, service } = await setup(t);
  for (const evidencePolicy of ['playtest', 'runtime'] as const) {
    const id = 'session-' + evidencePolicy;
    service.create('owner', id, 'project', objective, 'ark', { evidencePolicy });
    const tool = workflowTools(service, 'owner', id, 'project', false, [], async () => []).find(
      (t) => t.name === 'complete_goal',
    )!;
    accepts(tool, { evidence: [file] }, false);
    accepts(tool, { evidence: [{ kind: 'playtest', ref: ' ' }] }, false);
    accepts(tool, { evidence: [file, { kind: 'playtest', ref: 'job' }] }, true);
    accepts(tool, { evidence: [{ kind: 'engine-job', ref: 'job' }] }, evidencePolicy === 'runtime');
  }
  assert(!tools().some((t) => t.name === 'complete_goal'));
});

test('memory trial requests and ordinary proposals must use exactly one complete form', async (t) => {
  const { store, dir } = await setup(t);
  const intake = new ProjectMemoryIntake(store, async () => dir);
  const tool = intake.tool('owner', 'project', 'session', new Set(), async () => ({}));
  const proposal = {
    title: 'Release',
    category: 'general',
    claim: 'Check first',
    source: { kind: 'message', ref: 'id', quote: 'Check first' },
  };
  const trial = { action: 'inspect-repair' };
  accepts(tool, { trial }, true);
  accepts(tool, proposal, true);
  for (const bad of [{}, { title: 'only' }, { ...proposal, title: ' ' }, { ...proposal, trial }])
    accepts(tool, bad, false);
});

test('history readers distinguish index, message, run and summary selectors', async (t) => {
  const { store } = await setup(t);
  const sessions = new SessionService({
    store,
    key: Buffer.alloc(32, 1),
    normalize: (x) => x,
    checkRef: () => {},
  });
  const reader = sessionHistoryReader(sessions, scope, () => assert.fail('read only'));
  for (const args of [
    {},
    { beforeMessageId: 'b' },
    { messageId: 'm' },
    { runId: 'r' },
    { summaryRef: 's', item: 0 },
  ])
    accepts(reader, args, true);
  for (const args of [
    { summaryRef: 's' },
    { item: 0 },
    { messageId: 'm', runId: 'r' },
    { runId: 'r', beforeMessageId: 'b' },
    { messageId: 'm', summaryRef: 's', item: 1 },
  ])
    accepts(reader, args, false);
  accepts(sessionHistoryReader(sessions, scope), { summaryRef: 's', item: 0 }, false);
});

test('a repeated report is idempotent while a repeated file step still needs a fresh read', async (t) => {
  const { tools, service, verified } = await setup(t);
  const [tool] = tools();
  const report = { objective, steps: [{ ...step, status: 'completed' }] };
  for (const args of [report, report, { objective, steps: [{ ...step, status: 'reported' }] }])
    assert(!(await send(tool, args)).details.failed);
  assert.equal(service.view('owner', 'session').plan?.revision, 1);
  assert.equal(verified(), 0);
  for (let i = 0; i < 2; i++)
    assert(!(await send(tool, { objective, steps: [completed] })).details.failed);
  assert.equal(verified(), 2);
});

test('restating file addresses cannot drop a prior hash or unverified prerequisite', async (t) => {
  const { tools, verified, service } = await setup(t);
  const [tool] = tools();
  const parent = {
    ...completed,
    status: 'pending',
    expectedEvidence: [{ ...file, sha256: 'b'.repeat(64) }],
  };
  const next = { ...completed, id: 's2', status: 'pending', dependsOn: ['s1'] };
  assert(!(await send(tool, { objective, steps: [parent, next] })).details.failed);
  assert(
    (await send(tool, { objective, steps: [{ ...completed, expectedEvidence: [file] }, next] }))
      .details.failed,
  );
  assert.equal(verified(), 1);
  assert(
    (
      await send(tool, {
        objective,
        steps: [parent, { ...completed, id: 's2', expectedEvidence: [file] }],
      })
    ).details.failed,
  );
  assert.equal(verified(), 1);
  assert.equal(service.view('owner', 'session').plan?.revision, 1);
});

test('a new Goal starting during a standalone file check invalidates that attempt', async (t) => {
  const { service, create } = await setup(t);
  const [plan] = workflowTools(
    service,
    'owner',
    'session',
    'project',
    false,
    [],
    async () => {
      create();
      return [proof];
    },
    { gameTeamActive: false },
  );
  const result = await send(plan, { objective, steps: [completed] });
  assert(result.details.failed);
  assert.match(JSON.stringify(result.content), /阶段校验期间/);
  assert.equal(service.view('owner', 'session').plan, undefined);
});

test('only an authenticated request refresh rebinds the progress note to the amended goal', async (t) => {
  const { service, create, store } = await setup(t);
  const requestGoal = create();
  const options = { gameTeamActive: false, requestGoal };
  const tools = workflowTools(
    service,
    'owner',
    'session',
    'project',
    false,
    [],
    async () => [],
    options,
  );
  const note = tools.find((t) => t.name === 'record_progress')!;
  service.amend('owner', 'session', 'Include totals', 'amendment');
  assert((await send(note, { summary: 'old' })).details.failed);
  const current = service.goal('owner', 'session')!;
  Object.assign(requestGoal, current);
  const plan = withWorkflowContract(tools[0], requestGoal);
  accepts(plan, { steps: [step] }, false);
  accepts(plan, { steps: [step], contractHash: current.contractHash }, true);
  assert(!(await send(note, { summary: 'fresh' })).details.failed);
  const notes = store.list<{ contractHash: string }>('progress-note', 'owner');
  assert.deepEqual(
    notes.map((n) => n.contractHash),
    [current.contractHash],
  );
});

test('memory paging and history selectors require the matching cursor or ID', async (t) => {
  const { store, dir } = await setup(t);
  const memory = new ProjectMemoryFiles(store, dir);
  const [tool] = memory.tools('owner', 'project', 'session', undefined, 'run', true);
  for (const input of [
    {},
    { offset: 0 },
    { offset: 1, version: 'v1' },
    { history: true, id: 'note' },
    { query: 'abc', directory: true },
  ])
    accepts(tool, input, true);
  for (const input of [
    { offset: 1 },
    { id: 'note', directory: true },
    { history: true },
    { id: 'note', topic: 'tasks' },
  ])
    accepts(tool, input, false);
  accepts(memory.tools('owner', 'project', 'session')[0], { history: true, id: 'note' }, false);
});

test('the SDK rejects missing static check hashes and empty choice or consultation input', async (t) => {
  const { store, dir } = await setup(t);
  const executor = new IsolatedExecutor(dir);
  t.after(() => executor.close());
  const tool = createGeneralVerificationTool({
    root: dir,
    executor,
    prompt: 'npm test',
    authorize: async () => {},
  });
  accepts(tool, { check: 'static' }, true);
  for (const check of ['test', 'build']) {
    accepts(tool, { check }, false);
    accepts(tool, { check, expectedSourceSha256: proof.sha256 }, true);
  }
  const signal = new AbortController().signal;
  const choice = new UserDecisions().tool('owner', 'run', signal, () => {});
  accepts(choice, { question: ' ', options: ['A', 'B'] }, false);
  accepts(choice, { question: 'Select?', options: ['A', ' '] }, false);
  const consult = createConsultation({
    store,
    owner: 'owner',
    session: 'session',
    project: 'project',
    run: 'run',
    signal,
    authorize: async () => {},
    target: () => ({ objective }),
    complete: async () => assert.fail('no model request'),
  });
  accepts(consult, { roles: ['reviewer'], question: 'Check?', evidence: ' ' }, false);
});
