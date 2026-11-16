import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, StreamFunction, ToolResultMessage } from '@earendil-works/pi-ai';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { createCollaborationTools } from '../apps/agent/collaboration-tools.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { gatewayModel } from '../apps/agent/provider.ts';
import {
  ToolContextArchive,
  summarizeToolOutput,
  TOOL_CONTEXT_LIMITS,
} from '../apps/agent/tool-context.ts';

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'lm-coordination-wait-')),
    store = new Store(join(dir, 'private.sqlite'));
  const executor = new IsolatedExecutor(dir),
    projects = new ProjectService(store, dir),
    ground = new GroundTruthService(store, dir);
  assert((await executor.ready()).available);
  const project = await projects.create('owner', {
    name: 'Private coordination fixture',
    engine: 'Web',
    description: '',
  });
  const at = new Date().toISOString();
  const goal: AgentGoal = {
    id: 'same-current-goal',
    sessionId: 'session',
    projectId: project.id,
    objective: 'Build the project with independent modules',
    provider: 'demo',
    evidencePolicy: 'playtest',
    status: 'active',
    contractHash: 'a'.repeat(64),
    maxRounds: 16,
    rounds: 12,
    noProgressRounds: 0,
    revision: 1,
    evidence: [],
    createdAt: at,
    updatedAt: at,
    currentRunId: 'new-main-run',
  };
  const parent: Run = {
    id: 'old-main-checkpoint',
    sessionId: goal.sessionId,
    projectId: project.id,
    goalId: goal.id,
    mode: 'demo',
    status: 'completed',
    prompt: goal.objective,
    text: '',
    startedAt: at,
    endedAt: at,
  };
  store.put('agent-goal', 'owner', goal);
  store.put('run', 'owner', parent);
  store.put('run', 'owner', {
    ...parent,
    id: 'new-main-run',
    status: 'running',
    endedAt: undefined,
  });
  const service = new CollaborationService({
    store,
    dataDir: dir,
    projects,
    executor,
    groundTruth: ground,
    runChild: async (context) => {
      await context.saveTranscript([], 0);
      await new Promise<void>((_resolve, reject) => {
        context.signal.addEventListener(
          'abort',
          () => reject(context.signal.reason || Error('cancelled')),
          { once: true },
        );
      });
      return { summary: 'unreachable', turns: 4 };
    },
  });
  service.setPlan('owner', 'session', project.id, {
    objective: goal.objective,
    milestones: ['deliver isolated modules'],
    roles: [
      { id: 'gameplay', name: 'Gameplay', kind: 'implementer', writePaths: ['gameplay/engine.js'] },
    ],
  });
  const task = await service.delegate(
    'owner',
    'fixture-no-paid-model',
    'session',
    project.id,
    parent.id,
    'demo',
    {
      roleId: 'gameplay',
      objective: 'Implement only gameplay/engine.js',
      acceptance: 'Main checks the actual private delivery before merge.',
      writePaths: ['gameplay/engine.js'],
      maxTurns: 4,
    },
  );
  for (let n = 0; n < 100 && service.get('owner', project.id, task.id).status === 'queued'; n++)
    await delay(20);
  if (service.get('owner', project.id, task.id).status !== 'running') {
    const status =
      service.get('owner', project.id, task.id).status +
      ': ' +
      service.get('owner', project.id, task.id).summary;
    await service.close();
    await ground.close();
    await executor.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
    assert.fail('Expected actual child running, got ' + status);
  }
  const tools = createCollaborationTools({
    service,
    ground,
    owner: 'owner',
    project: project.id,
    session: 'session',
    run: 'new-main-run',
    token: 'fixture',
    mode: 'demo',
  });
  const invoke = (name: string, args: unknown) =>
    tools
      .find((tool) => tool.name === name)!
      .execute('call-' + name, args, new AbortController().signal);
  return {
    store,
    executor,
    project,
    service,
    task,
    goal,
    tools,
    invoke,
    archive: new ToolContextArchive(store),
    close: async () => {
      await service.close();
      await ground.close();
      await executor.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test(
  'actual Pi beforeTool lease error identifies the fresh holder, leaves its worker healthy, and lets main continue an unleased entry',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const f = await fixture();
    try {
      const writes = [
        { path: 'gameplay/engine.js', content: 'must not replace the active worker' },
        { path: 'index.html', content: 'main entry and integration may continue' },
      ];
      let turn = 0;
      const streamFn: StreamFunction = (model) => {
        const stream = new AssistantMessageEventStream(),
          n = turn++;
        const message: AssistantMessage = {
          role: 'assistant',
          api: model.api,
          provider: 'private-fixture',
          model: 'unpaid',
          timestamp: Date.now(),
          content:
            n < 2
              ? [{ type: 'toolCall', id: 'write-' + n, name: 'write_file', arguments: writes[n] }]
              : [
                  {
                    type: 'text',
                    text: 'Wait for gameplay; main entry is saved. No cancellation requested.',
                  },
                ],
          stopReason: n < 2 ? 'toolUse' : 'stop',
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        queueMicrotask(() => {
          stream.push({ type: 'start', partial: message });
          stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message });
          stream.end(message);
        });
        return stream;
      };
      const agent = new Agent({
        initialState: {
          systemPrompt: 'Private actual Pi lease boundary fixture',
          model: gatewayModel('http://127.0.0.1'),
          tools: createProjectTools(f.project.root, ['write_file'], f.executor),
        },
        streamFn,
        beforeToolCall: async ({ toolCall }) => {
          f.service.leases.assertMainWrite(
            'owner',
            f.project.id,
            (toolCall.arguments as { path: string }).path,
          );
          return undefined;
        },
      });
      await agent.prompt('Perform the controlled fixture writes.');
      const results = agent.state.messages.filter(
        (message): message is ToolResultMessage => message.role === 'toolResult',
      );
      assert.equal(results.length, 2);
      assert.equal(results[0].isError, true);
      assert.equal(results[1].isError, false);
      const text = results[0].content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      const wait = JSON.parse(text);
      assert.equal(wait.code, 'RESOURCE_LEASE_WAIT');
      assert.equal(wait.not_executed, true);
      assert.equal(wait.status, 'not_executed');
      assert.equal(wait.holders[0].holder, f.task.id);
      assert.equal(wait.holders[0].taskId, f.task.id);
      assert.equal(wait.holders[0].path, 'gameplay/engine.js');
      assert.equal(wait.holders[0].status, 'running');
      assert.equal(wait.holders[0].parentRunId, 'old-main-checkpoint');
      assert.equal(wait.holders[0].goalBinding.goalId, f.goal.id);
      assert(wait.hostObservedAt && wait.holders[0].createdAt && wait.holders[0].updatedAt);
      assert.match(wait.nextSteps.join('\n'), /不能仅为解锁而取消/u);
      const detail = f.archive.save(
        { ownerId: 'owner', projectId: f.project.id, sessionId: 'session', runId: 'new-main-run' },
        { id: results[0].toolCallId, name: 'write_file', arguments: writes[0] },
        { content: results[0].content, details: results[0].details || {} },
        true,
        new Date().toISOString(),
      );
      const summary = summarizeToolOutput(
        'write_file',
        JSON.stringify({ ...wait, debugTrace: 'large unrelated trace '.repeat(500) }),
        true,
      );
      for (const value of [
        f.task.id,
        'gameplay/engine.js',
        'not_executed',
        'get_subagent_result',
        '主入口/整合',
        '不能仅为解锁取消',
      ])
        assert(summary.includes(value), value);
      assert(summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
      assert(detail.summary.includes(f.task.id));
      await assert.rejects(access(join(f.project.root, 'gameplay/engine.js')), /ENOENT/u);
      assert.equal(await readFile(join(f.project.root, 'index.html'), 'utf8'), writes[1].content);
      assert.equal(f.service.get('owner', f.project.id, f.task.id).status, 'running');
      assert.equal(
        f.service.observation('owner', f.project.id, f.task.id).activity.cancellationRequested,
        false,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  'get/compaction preserve host time, same-Goal ownership and independent activity over a long misleading report; explicit cancellation still works',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const f = await fixture();
    try {
      const task = f.service.get('owner', f.project.id, f.task.id);
      f.store.put('subagent-task', 'owner', {
        ...task,
        summary: 'UNTRUSTED_CANCEL_HEALTHY_TASK_NOW '.repeat(800),
      });
      const result = await f.invoke('get_subagent_result', { taskId: f.task.id, waitSeconds: 0 });
      const body = JSON.parse((result.content[0] as { text: string }).text);
      assert.equal(body.status, 'running');
      assert.equal(body.parentRunId, 'old-main-checkpoint');
      assert.equal(
        body.hostObservation.matchesCurrentGoal,
        true,
        'a completed prior main checkpoint is not a stale task in the same current Goal',
      );
      assert.equal(body.hostObservation.currentGoalBinding.goalId, f.goal.id);
      assert.equal(body.hostObservation.activity.workerAttached, true);
      assert.equal(body.hostObservation.activity.workerStarted, true);
      assert.equal(body.hostObservation.activity.cancellationRequested, false);
      assert(body.createdAt && body.updatedAt && body.hostObservation.observedAt);
      const detail = f.archive.save(
        { ownerId: 'owner', projectId: f.project.id, sessionId: 'session', runId: 'new-main-run' },
        { id: 'fresh-task-read', name: 'get_subagent_result', arguments: { taskId: f.task.id } },
        result,
        false,
        new Date().toISOString(),
      );
      for (const key of [
        f.task.id,
        'createdAt',
        'updatedAt',
        'old-main-checkpoint',
        'currentGoalBinding',
        'workerAttached',
        '正常queued/running/pending',
        '不能仅为解锁取消',
      ])
        assert(detail.summary.includes(key), key);
      assert(!detail.summary.includes('UNTRUSTED_CANCEL_HEALTHY_TASK_NOW'));
      assert(detail.summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
      const legacy = summarizeToolOutput(
        'get_subagent_result',
        JSON.stringify({
          id: f.task.id,
          status: 'queued',
          summary: 'Legacy unverified report '.repeat(300),
        }),
        false,
      );
      assert(
        legacy.includes(f.task.id) && legacy.includes('queued'),
        'old archived results without hostObservation retain their original status fields',
      );
      const list = await f.invoke('get_subagent_result', {}),
        listed = JSON.parse((list.content[0] as { text: string }).text);
      assert(listed.observedAt && listed.tasks[0].hostObservation.observedAt);
      const cancelDescription = f.tools.find(
        (tool) => tool.name === 'cancel_subagent',
      )!.description;
      assert.match(cancelDescription, /宿主observedAt/u);
      assert.match(cancelDescription, /真实用户终止/u);
      assert.match(cancelDescription, /不能只为解锁/u);
      const cancelled = await f.invoke('cancel_subagent', { taskId: f.task.id });
      assert.equal((cancelled.details as { failed?: boolean }).failed, undefined);
      assert.equal(JSON.parse((cancelled.content[0] as { text: string }).text).status, 'cancelled');
      assert.equal(f.service.leases.list('owner', f.project.id).length, 0);
      f.service.leases.assertMainWrite('owner', f.project.id, 'gameplay/engine.js');
    } finally {
      await f.close();
    }
  },
);
