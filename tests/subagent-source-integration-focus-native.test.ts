import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import type { AgentGoal, Run, ToolDetail } from '../packages/shared/types.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import {
  sourceIntegrationFocus, sourceIntegrationFocusCurrent, sourceIntegrationAllows,
  hasSourceIntegrationFocus, sourceIntegrationAuthorityCurrent,
} from '../apps/agent/subagent-source-integration-focus.ts';
import { confirmSubagentSourceExternalScope } from '../apps/agent/subagent-external-scope.ts';
import {
  mainPreflightTools, mainRequestFocusPayload, availableMainRequestFocus,
} from '../apps/agent/main-preflight-focus.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { loadReferenceRuntime } from '../scripts/reference-game-runtime.mjs';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const textOf = (v: unknown): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => textOf(p.text)).join('\n') : JSON.stringify(v);
const call = (id: string, name: string, args: unknown) => ({
  role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }],
});
function sse(res: ServerResponse, delta: object) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, finish] of [[delta, null], [{}, 'tool_calls' in delta ? 'tool_calls' : 'stop']])
    res.write('data: ' + JSON.stringify({ id: 'explicit-unbilled-integration-fixture',
      choices: [{ index: 0, delta: part, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } } : {}),
    }) + '\n\n');
  res.end('data: [DONE]\n\n');
}
const source = 'export function createGame(){return {count:0};}\nexport function updateGame(state){state.count++;}\n';
const remaining = ['Main must wire the unique entry and verify actual gameplay, generated art, animation and synchronized whole-game audio against the recording.'];

for (const boundary of ['valid', 'wrong-task', 'plan-change', 'main-change', 'private-change',
  'decision-change', 'permission-change', 'task-cancel', 'lease-change', 'merge-main-change'] as const)
test(`unbilled actual Main source integration ${boundary} preserves native authority and all obligations`,
  { timeout: 90000 }, async t => {
  const dir = await realpath(await mkdtemp('/tmp/lm-source-integration-native-'));
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  let executor: IsolatedExecutor | undefined;
  let projects: ProjectService, changes: SubagentChangesService;
  let owner = '', sessionId = '', taskId = '', mainRunId = '', projectRoot = '', branchRoot = '';
  let goal: AgentGoal;
  let phase = 'parent';
  let originalTask: unknown;
  const errors: string[] = [], mainWires: any[] = [], childWires: any[] = [];
  const rawRequests: any[] = [], gatewayRawRequests: any[] = [];
  let normalRestored = false;
  let parentPlanned = false;
  let rejected = false, normalCalls = 0;
  const rejectsAt = boundary === 'merge-main-change' ? 3 : 2;
  const runtime = process.env.LIGHTMAO_SOURCE_INTEGRATION_NATIVE_RUNTIME_ROOT
    ? await loadReferenceRuntime(process.env.LIGHTMAO_SOURCE_INTEGRATION_NATIVE_RUNTIME_ROOT,
      process.env.LIGHTMAO_SOURCE_INTEGRATION_NATIVE_RUNTIME_SHA256) : undefined;
  const rejectionDiagnosticExpected = !process.env.LIGHTMAO_SOURCE_INTEGRATION_CONTROL_ROOT &&
    (!runtime || process.env.LIGHTMAO_SOURCE_INTEGRATION_REJECTION_DIAGNOSTIC === '1');
  const upstream = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/chat/completions');
      const chunks = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString();
      rawRequests.push({ phase, path: req.url, body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw) });
      const body = JSON.parse(raw);
      const system = body.messages.filter((m: any) => m.role === 'system')
        .map((m: any) => textOf(m.content)).join('\n');
      const names = body.tools?.map((v: any) => v.function.name) ?? [];
      const choice = typeof body.tool_choice === 'object' ? body.tool_choice.function?.name : undefined;
      if (system.includes('你是 LightMao 的独立子 Agent')) {
        childWires.push(body);
        if (childWires.length === 1)
          sse(res, call('child-contract', 'read_file', { path: 'docs/game-contract.json' }));
        else if (childWires.length === 2)
          sse(res, call('child-original-module', 'write_file', { path: 'gameplay/game.js', content: source }));
        else {
          assert.equal(childWires.length, 3);
          sse(res, call('child-original-submission', 'submit_subagent_source', {
            summary: 'Actual assigned source module ready for Main integration', remaining,
          }));
        }
        return;
      }
      if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
        sse(res, { role: 'assistant', content: JSON.stringify({
          summary: '原源码交付已处理；唯一入口、真实试玩与完整视听保真仍须核验。',
        }) });
        return;
      }
      if (choice === 'update_plan') {
        sse(res, call('original-plan-' + phase, 'update_plan', {
          objective: goal.objective, contractHash: goal.contractHash,
          steps: [{ id: 'original-integration', text: '集成实际交付模块，再接线与真实试玩',
            acceptance: '保留完整视觉、动作、音频和运行验收义务', status: 'in_progress' }],
        }));
        return;
      }
      if (phase === 'parent') {
        if (!parentPlanned) {
          parentPlanned = true;
          sse(res, call('actual-parent-plan', 'update_plan', {
            objective: goal.objective, contractHash: goal.contractHash,
            steps: [{ id: 'original-integration', text: '集成实际交付模块，再接线与真实试玩',
              acceptance: '保留完整视觉、动作、音频和运行验收义务', status: 'in_progress' }],
          }));
          return;
        }
        sse(res, { role: 'assistant', content: '原Main准备独立源码职责；继续同一Goal。' });
        return;
      }
      mainWires.push(body);
      if (rejected && mainWires.length > rejectsAt) {
        assert.notEqual(choice, 'verify_subagent_result');
        assert.notEqual(choice, 'apply_subagent_changes');
        // A wrong fixed taskId is rejected by the ordinary native validator/
        // guard. No empty-object or host taskId rewrite may hide the failure.
        const failed = local!.store.list<ToolDetail>('tool-detail', owner)
          .find(d => d.runId === mainRunId && d.toolCallId === 'rejected-original-operation');
        assert(failed?.isError);
        if (rejectionDiagnosticExpected) {
          const diagnostics = local!.store.list<any>('trace-event', owner).filter(e =>
            e.traceId === mainRunId && e.kind === 'goal.source_integration_focus.rejected');
          assert.equal(diagnostics.length, 1);
          const event = diagnostics[0];
          const payload = local!.store.get<{ text: string; sha256: string }>('trace-payload', event.payloadRef, owner)!;
          assert.equal(sha(payload.text), payload.sha256);
          assert.equal(payload.sha256, event.payloadSha256);
          const diagnostic = JSON.parse(payload.text);
          assert.equal(diagnostic.protocol, 'lightmao-source-integration-rejection-v1');
          assert.deepEqual(diagnostic.call, { id: failed.toolCallId, name: failed.name });
          assert.equal(diagnostic.scope.runId, mainRunId);
          assert.equal(diagnostic.original.taskId, taskId);
          assert.equal(diagnostic.executesTool, false);
          assert.equal(diagnostic.grantsRetry, false);
          assert.equal(diagnostic.grantsAcceptance, false);
          assert(['argument-mismatch', 'authority-changed', 'fresh-focus-changed'].includes(diagnostic.reason));
          if (boundary === 'wrong-task') assert.equal(diagnostic.reason, 'argument-mismatch');
          if (diagnostic.reason === 'fresh-focus-changed') assert.equal(diagnostic.comparison.matchesCurrent, false);
          if (normalCalls === 0) {
            const consumed = body.messages.findLast((m: any) =>
              m.role === 'tool' && m.tool_call_id === failed.toolCallId);
            assert(consumed && textOf(consumed.content).includes(event.id),
              'Next actual Main wire must consume the original rejection diagnostic reference');
          }
        }
        normalRestored = true;
        normalCalls++;
        assert(normalCalls <= 2);
        sse(res, normalCalls === 1
          ? call('ordinary-read-after-rejection', 'read_file', { path: 'docs/game-contract.json', limit: 100 })
          : { role: 'assistant', content: '原集成操作未执行，保留真实失败和原Goal义务，按当前状态继续。' });
        return;
      }
      if (mainWires.length === 1) {
        assert.equal(choice, 'record_subagent_disposition');
        assert(system.includes(remaining[0]));
        sse(res, call('original-integrate-decision', 'record_subagent_disposition', {
          taskId, decision: 'integrate_requested',
          reason: 'Integrate the actual inspected original source; preserve all unique entry, runtime and whole-game fidelity obligations.',
        }));
      } else if (mainWires.length === 2 || mainWires.length === 3) {
        const name = mainWires.length === 2 ? 'verify_subagent_result' : 'apply_subagent_changes';
        assert.equal(choice, name, 'Main must receive the existing declared integration operation');
        assert.deepEqual(names, [name]);
        assert.equal(body.parallel_tool_calls, false);
        assert.equal(body.reasoning_effort, 'none');
        assert.deepEqual(body.thinking, { type: 'disabled' });
        assert(system.includes('LIGHTMAO_SOURCE_INTEGRATION_FOCUS_V1'));
        assert(system.includes(remaining[0]));
        assert.deepEqual(body.tools[0].function.parameters, {
          type: 'object', properties: { taskId: { type: 'string', enum: [taskId] } },
          required: ['taskId'], additionalProperties: false,
        });
        const task = local!.collaboration.get(owner, goal.projectId, taskId);
        assert.equal(task.status, mainWires.length === 2 ? 'reported' : 'verified');
        if (mainWires.length === 3) {
          assert.equal(task.verifiedRunId, mainRunId);
          const disposition = local!.collaboration.sourceDisposition(owner, goal.projectId, taskId)!;
          assert.equal(disposition.receipt?.input.decision, 'integrate_requested');
          assert.equal(disposition.receipt?.artifact.taskSha256, sha(JSON.stringify(originalTask)));
        }
        if (boundary === 'valid' && !process.env.LIGHTMAO_SOURCE_INTEGRATION_CONTROL_ROOT) {
          const current = local!.workflows.goal(owner, sessionId)!;
          const activity = local!.collaboration.observation(owner, goal.projectId, taskId).activity;
          const sourceSnapshot = await executor!.file<EngineSnapshot>(projectRoot, false, 'fingerprint_project', {});
          const delivery = await local!.collaboration.sourceDeliveryContext(owner, goal.projectId,
            sessionId, taskId, changes);
          const state = {
            ownerId: owner, goal: current, run: local!.store.get<Run>('run', mainRunId, owner)!,
            plan: local!.store.get<any>('agent-plan', sessionId, owner), project: projects.get(goal.projectId, owner),
            task, source: sourceSnapshot, delivery,
            disposition: local!.collaboration.sourceDisposition(owner, goal.projectId, taskId),
            external: confirmSubagentSourceExternalScope({
              store: local!.store, ownerId: owner, task, goal: current, mainRunId,
              decision: 'rework', pending: [], pendingComplete: true, activity: {
                workerAttached: activity.workerAttached, workerStarted: activity.workerStarted,
                merging: activity.merging, cancellationRequested: activity.cancellationRequested,
              },
            }), activity, effectsSettled: true, leases: [], tools: names, allowed: true,
          };
          const focus = sourceIntegrationFocus(local!.store, state);
          assert(focus && hasSourceIntegrationFocus(local!.store, owner, focus));
          const authority = { ...state, idle: true };
          assert(sourceIntegrationAuthorityCurrent(focus, authority));
          for (const patch of [
            { goal: { ...current, currentRunId: 'another-main' } },
            { goal: { ...current, projectId: 'another-project' } },
            { goal: { ...current, sessionId: 'another-session' } },
            { project: { ...state.project, root: state.project.root + '-changed' } },
            { project: { ...state.project, access: 'read' as const } },
            { idle: false }, { allowed: false },
          ]) assert.equal(sourceIntegrationAuthorityCurrent(focus, { ...authority, ...patch }), false);
          assert(sourceIntegrationAllows(focus, name, { taskId }));
          for (const args of [{}, { taskId: randomUUID() }, { taskId, evidenceId: randomUUID() }])
            assert.equal(sourceIntegrationAllows(focus, name, args), false);
          const originalDeclarations = ['read_file', name, 'write_file'].map(tool => ({
            name: tool, description: tool, parameters: { type: 'object', properties: { taskId: { type: 'string' } } },
          }));
          const input: AgentMessage[] = [
            { role: 'system', content: 'Canonical Goal', sections: { actualFocus: focus.text },
              toolsAdded: originalDeclarations, timestamp: 1 },
            { role: 'user', content: '继续原Goal', timestamp: 2 },
          ];
          const unchanged = structuredClone(input);
          const budget = mainPreflightTools(input, { integration: focus });
          const originalWire = {
            messages: [{ role: 'system', content: focus.text }],
            tools: originalDeclarations.map(tool => ({ type: 'function', function: tool })),
            tool_choice: 'auto', max_tokens: 128000,
          };
          const projected = mainRequestFocusPayload(originalWire, { integration: focus })!;
          assert.equal(projected.kind, 'integration');
          assert.deepEqual(budget, projected.payload.tools.map(t => t.function));
          assert.equal(projected.payload.messages, originalWire.messages);
          assert.deepEqual(input, unchanged);
          for (const changedWire of [
            { ...originalWire, messages: [{ role: 'user', content: focus.text }] },
            { ...originalWire, tools: originalWire.tools.filter(t => t.function.name !== name) },
            { ...originalWire, tools: [...originalWire.tools, originalWire.tools[1]] },
            { ...originalWire, tool_choice: 'required' },
          ]) assert.equal(mainRequestFocusPayload(changedWire, { integration: focus }), undefined);
          assert.equal(mainRequestFocusPayload(originalWire, { integration: { ...focus } }), undefined);
          for (const changed of [
            { needsPlanRefresh: true }, { dispositionWork: true }, { planRevision: focus.planRevision + 1 },
            { runId: 'different-main' }, { integrationClaimed: () => true },
          ]) assert.equal(availableMainRequestFocus({ integration: focus }, {
            runId: mainRunId, goal: { ...current, sourceVersion: current.runtime?.sourceVersion },
            planRevision: focus.planRevision, needsPlanRefresh: false, rebasePlanReady: false,
            failureNeedsPlanRefresh: false, dispositionWork: false,
            handoffClaimed: () => false, executionClaimed: () => false, ...changed,
          }).integration, undefined);
          for (const patch of [
            { allowed: false }, { effectsSettled: false },
            { activity: { ...activity, workerAttached: true } },
            { leases: [{ path: task.changes[0].path, holder: 'another-owner' }] },
            { disposition: undefined },
            { disposition: { ...state.disposition!, closed: true } },
            { disposition: { ...state.disposition!, receipt: { ...state.disposition!.receipt!,
              input: { ...state.disposition!.receipt!.input, decision: 'defer' as const } } } },
            { delivery: { ...delivery!, omittedFiles: 1 } },
            { delivery: { ...delivery!, status: 'unknown' as const } },
            { delivery: { ...delivery!, files: delivery!.files!.map(f => ({ ...f, mainRelation: 'conflict' as const })) } },
            { external: { ...state.external, confirmed: false } },
            { task: { ...task, role: { ...task.role, capabilities: ['project', 'audio'] as any } } },
            { task: { ...task, sourceSubmission: undefined } },
            { task: { ...task, verifiedRunId: 'different-main' } },
          ]) {
            if (name === 'verify_subagent_result' && 'task' in patch &&
              patch.task?.verifiedRunId === 'different-main') continue;
            assert.equal(sourceIntegrationFocus(local!.store, { ...state, ...patch }), undefined);
          }
          // A new Main or unrelated file does not release the consumed original
          // opportunity. The final execution binding still rejects stale bytes.
          if (name === 'verify_subagent_result') {
            const other = randomUUID();
            const unrelatedSource = { ...sourceSnapshot,
              files: [...sourceSnapshot.files, { path: 'unrelated.txt', sha256: sha('unrelated'), bytes: 9 }] };
            unrelatedSource.sha256 = sha(JSON.stringify(unrelatedSource.files));
            const next = sourceIntegrationFocus(local!.store, { ...state,
              run: { ...state.run, id: other },
              goal: { ...current, currentRunId: other, runtime: { ...current.runtime!, sourceVersion: unrelatedSource.sha256 } },
              source: unrelatedSource, external: { ...state.external, mainRunId: other },
              plan: { ...state.plan, revision: state.plan.revision + 1 },
            });
            assert(next);
            assert.equal(next.key, focus.key);
            assert(hasSourceIntegrationFocus(local!.store, owner, next));
            assert.equal(sourceIntegrationFocusCurrent(focus, next), false);
          }
        }
        if (boundary !== 'valid' && mainWires.length === rejectsAt) {
          rejected = true;
          if (boundary === 'plan-change') local!.workflows.plan(owner, sessionId, goal.projectId, {
            objective: goal.objective, contractHash: goal.contractHash,
            steps: [{ id: 'changed-integration', text: '重新核对源码交付再集成',
              acceptance: '原义务仍保留', status: 'in_progress' }],
          });
          else if (boundary === 'main-change' || boundary === 'merge-main-change') {
            await mkdir(join(projectRoot, 'gameplay'), { recursive: true });
            await writeFile(join(projectRoot, 'gameplay/game.js'), '// concurrent Main source\n');
          }
          else if (boundary === 'private-change')
            await writeFile(join(branchRoot, 'gameplay/game.js'), '// changed private source\n');
          else if (boundary === 'decision-change')
            await local!.collaboration.recordDisposition(owner, goal.projectId, sessionId,
              mainRunId, 'independent-defer-after-wire', { taskId, decision: 'defer',
                reason: 'Source now requires further independent evidence',
                missingEvidence: ['Actual module interface behavior must be inspected before integration.'] },
              changes, undefined);
          else if (boundary === 'permission-change')
            local!.store.put('project', owner, { ...projects.get(goal.projectId, owner), access: 'read' });
          else if (boundary === 'task-cancel')
            await local!.collaboration.cancel(owner, goal.projectId, taskId, { origin: 'user' });
          else if (boundary === 'lease-change')
            local!.collaboration.leases.acquire(owner, goal.projectId, 'concurrent-fixture-writer', ['gameplay/game.js']);
          sse(res, call('rejected-original-operation', name,
            { taskId: boundary === 'wrong-task' ? randomUUID() : taskId }));
          return;
        }
        // Only a real Pi model reply invokes verify/merge. The fixture does not
        // call either service or replace a submitted file on Main.
        sse(res, call('original-' + name, name, { taskId }));
      } else {
        assert.equal(mainWires.length, 4);
        assert.notEqual(choice, 'verify_subagent_result');
        assert.notEqual(choice, 'apply_subagent_changes');
        assert(names.includes('read_file') && names.includes('write_file'));
        assert.equal(local!.collaboration.get(owner, goal.projectId, taskId).status, 'merged');
        assert(system.includes('sourceSubmissionObligations') && system.includes(remaining[0]));
        normalRestored = true;
        sse(res, { role: 'assistant', content: '已核验并合并原始源码，继续唯一入口接线和真实试玩；完整游戏验收未完成。' });
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
      if (!res.headersSent) res.writeHead(500);
      res.end('{}');
    }
  });
  t.after(async () => {
    const records: Record<string, unknown[]> = {};
    if (local && owner) for (const kind of [
      'trace-head', 'trace-event', 'trace-payload', 'tool-detail', 'tool-payload', 'run',
      'agent-goal', 'agent-plan', 'project', 'subagent-task', 'subagent-base',
      'subagent-source-submission', 'subagent-disposition-receipt', 'subagent-disposition-head',
      'subagent-verification-disposition', 'subagent-source-integration-focus',
    ]) records[kind] = local.store.list(kind, owner);
    const read = async (root: string, path: string) => {
      try { const text = await readFile(join(root, path), 'utf8'); return { text, sha256: sha(text) }; }
      catch { return null; }
    };
    await writeFile(join(dir, 'native-evidence.private.json'), JSON.stringify({
      kind: 'unbilled-native-source-integration', boundary, loopbackOnly: true, paidCalls: 0,
      rejectionDiagnosticExpected,
      owner, sessionId, taskId, mainRunId, projectRoot, branchRoot,
      originalTask, rawRequests, gatewayRawRequests, mainWires, childWires, errors,
      normalRestored, records, files: {
        main: projectRoot ? await read(projectRoot, 'gameplay/game.js') : null,
        private: branchRoot ? await read(branchRoot, 'gameplay/game.js') : null,
      }, evaluatedRuntime: runtime?.identity, fullGoalComplete: false,
    }, null, 2));
    console.log(JSON.stringify({ evidence: join(dir, 'native-evidence.private.json'), mainRequests: mainWires.length }));
    await local?.app.close();
    await api?.app.close();
    executor?.close();
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  api = await (runtime?.createApi ?? createApi)({ dataDir: join(dir, 'api'), demo: true,
    arkKey: 'explicit-unbilled-source-integration', arkBase: 'http://127.0.0.1:' +
      (upstream.address() as { port: number }).port });
  api.app.addHook('preParsing', async (request, _reply, payload) => {
    if (request.url !== '/api/v1/chat/completions') return payload;
    const chunks: Buffer[] = [], requestPhase = phase;
    const tap = Object.assign(new Transform({
      transform(chunk, _encoding, callback) {
        const bytes = Buffer.from(chunk);
        chunks.push(bytes); tap.receivedEncodedLength += bytes.length; callback(null, chunk);
      },
      flush(callback) {
        const body = Buffer.concat(chunks).toString();
        gatewayRawRequests.push({ phase: requestPhase, path: request.url,
          body, bytes: Buffer.byteLength(body), sha256: sha(body) });
        callback();
      },
    }), { receivedEncodedLength: 0 });
    return payload.pipe(tap);
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const agentDir = join(dir, 'agent');
  const createAgent: typeof createLocalAgent = runtime?.createLocalAgent ?? (process.env.LIGHTMAO_SOURCE_INTEGRATION_CONTROL_ROOT
    ? (await import(process.env.LIGHTMAO_SOURCE_INTEGRATION_CONTROL_ROOT + '/dist/agent/server.js')).createLocalAgent
    : createLocalAgent);
  local = await createAgent({ dataDir: agentDir, apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  const headers = { authorization: 'Bearer ' + login.token };
  const inject = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await local!.app.inject({ method, url, headers, payload });
    assert.equal(r.statusCode, 200, r.body); return r.json();
  };
  await inject('GET', '/local/bootstrap');
  const project = await inject('POST', '/local/projects', { name: 'Actual source integration fixture', engine: 'Web' });
  projectRoot = project.root;
  sessionId = (await inject('POST', '/local/sessions', { projectId: project.id })).id;
  await mkdir(join(project.root, 'docs'));
  const paths = ['gameplay/game.js'];
  const contract = JSON.stringify({ entry: 'index.html', modules: {
    gameplay: { owner: 'gameplay', paths, exports: ['createGame()', 'updateGame(state)'] },
  } });
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  goal = local.workflows.create(owner, sessionId, project.id,
    '继续原模块集成，唯一入口、真实玩法、生成素材与动画及整局同步音频必须核验',
    'ark', { evidencePolicy: 'artifact' });
  const waitRun = async (id: string) => {
    const deadline = Date.now() + 25000;
    while (local!.store.get<Run>('run', id, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
      await delay(20);
    const run = local!.store.get<Run>('run', id, owner)!;
    assert.deepEqual(errors, []);
    assert.equal(run.status, 'completed', run.error);
    return run;
  };
  // The original Main is also an actual HTTP/Pi run; no synthesized parent,
  // reported Task, source submission, verification or merge status is stored.
  const parent = await inject('POST', '/local/sessions/' + sessionId + '/runs',
    { prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id });
  await waitRun(parent.id);
  phase = 'child';
  const acceptance = sourceImplementationDeliveryContract(paths, 'index.html');
  local.collaboration.setPlan(owner, sessionId, project.id, {
    objective: goal.objective, milestones: ['Review original source then integrate'],
    roles: [{ id: 'gameplay', name: 'Gameplay source', kind: 'implementer', capabilities: ['project'],
      writePaths: paths, deliveryContract: acceptance }],
  });
  const orchestrationId = sha('actual-native-source-integration ' + project.id);
  const baselineRoot = join(agentDir, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true });
  executor = new IsolatedExecutor(agentDir);
  projects = new ProjectService(local.store, agentDir);
  changes = new SubagentChangesService({ store: local.store, projects, executor, dataDir: agentDir });
  const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
  const delegated = await local.collaboration.delegate(owner, login.token, sessionId, project.id, parent.id, 'ark',
    { roleId: 'gameplay', objective: 'Implement the actual frozen source module', acceptance, writePaths: paths },
    'actual-native-owned-delegation', { orchestrationId, baselineRoot, sourceBinding: {
      contractPath: 'docs/game-contract.json', contractSha256: sha(contract), sourceSha256: baseline.sha256,
    } });
  taskId = delegated.id;
  branchRoot = join(agentDir, 'collaboration', owner, taskId, 'project');
  const reported = await local.collaboration.wait(owner, project.id, taskId, 25);
  assert.deepEqual(errors, []);
  assert.equal(reported.status, 'reported', reported.summary);
  assert.equal(childWires.length, 3);
  originalTask = local.collaboration.get(owner, project.id, taskId);
  assert.deepEqual(reported.sourceSubmission?.remaining, remaining);
  await assert.rejects(readFile(join(project.root, paths[0])), { code: 'ENOENT' });
  phase = 'integration';
  const started = await inject('POST', '/local/sessions/' + sessionId + '/runs',
    { prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id });
  mainRunId = started.id;
  await waitRun(started.id);
  assert.deepEqual(errors, []);
  assert(normalRestored);
  if (boundary !== 'valid') {
    assert.equal(mainWires.length, rejectsAt + 2);
    const details = local.store.list<ToolDetail>('tool-detail', owner).filter(d => d.runId === mainRunId);
    const failed = details.find(d => d.toolCallId === 'rejected-original-operation')!;
    assert(failed.isError);
    assert.equal(details.filter(d => d.name === 'verify_subagent_result').length, 1);
    assert.equal(details.filter(d => d.name === 'apply_subagent_changes').length,
      boundary === 'merge-main-change' ? 1 : 0);
    const normal = details.find(d => d.toolCallId === 'ordinary-read-after-rejection')!;
    assert(normal && !normal.isError);
    assert.notEqual(local.collaboration.get(owner, project.id, taskId).status, 'merged');
    if (boundary === 'main-change' || boundary === 'merge-main-change')
      assert.equal(await readFile(join(project.root, paths[0]), 'utf8'), '// concurrent Main source\n');
    else await assert.rejects(readFile(join(project.root, paths[0])), { code: 'ENOENT' });
    assert.equal(await readFile(join(branchRoot, paths[0]), 'utf8'),
      boundary === 'private-change' ? '// changed private source\n' : source);
    assert.notEqual(local.workflows.goal(owner, sessionId)!.status, 'completed');
    return;
  }
  assert.equal(mainWires.length, 4);
  assert.equal(await readFile(join(project.root, paths[0]), 'utf8'), source);
  assert.equal(await readFile(join(branchRoot, paths[0]), 'utf8'), source);
  const details = local.store.list<ToolDetail>('tool-detail', owner).filter(d => d.runId === started.id);
  for (const name of ['record_subagent_disposition', 'verify_subagent_result', 'apply_subagent_changes']) {
    const actual = details.filter(d => d.name === name);
    assert.equal(actual.length, 1);
    assert.equal(actual[0].isError, false);
  }
  assert.equal(local.store.list('subagent-verification-disposition', owner).length, 1);
  const currentGoal = local.workflows.goal(owner, sessionId)!;
  assert.equal(currentGoal.objective, goal.objective);
  assert.notEqual(currentGoal.status, 'completed');
  const obligations = local.collaboration.sourceSubmissionObligations(owner, project.id, sessionId);
  assert.deepEqual(obligations.tasks.find(row => row.taskId === taskId)?.remaining, remaining);
  assert.equal(obligations.tasks.find(row => row.taskId === taskId)?.grantsAcceptance, false);
});
