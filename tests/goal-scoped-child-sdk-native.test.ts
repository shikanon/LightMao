import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { readGoalTaskConstraintBoundary } from '../apps/agent/goal-task-constraint-boundary.ts';
import { readSubagentRecoveryLineage } from '../apps/agent/subagent-recovery-lineage.ts';
import { encodePng } from '../apps/agent/game-asset-pixels.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { Run, ToolDetail } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';

const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text ?? p.content)).join('\n') : '';
function gate() {
  let resolve!: () => void;
  let resolved = false;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve: () => { resolved = true; resolve(); },
    get resolved() { return resolved; } };
}
function respond(res: ServerResponse, id: string, name?: string, args?: object) {
  const delta = name ? { role: 'assistant', tool_calls: [{
    index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
  }] } : { role: 'assistant', content: 'Free native source report. Full game acceptance remains pending.' };
  const frame = (value: object, finish: string | null) => 'data: ' + JSON.stringify({
    id: 'explicit-unbilled-scoped-child-sdk', choices: [{ index: 0, delta: value, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
  }) + '\n\n';
  const raw = frame(delta, null) + frame({}, name ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
  res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(raw);
  return raw;
}

test('ordinary Main automatically recovers the original locally amended actual child SDK twice without replay',
  { skip: process.platform !== 'darwin', timeout: 600000 }, async t => {
    const root = await realpath(await mkdtemp('/tmp/lm-scoped-child-sdk-'));
    if (process.env.LIGHTMAO_SCOPED_CHILD_CAPTURE === '1') t.diagnostic('Scoped SDK fixture directory: ' + root);
    const built = process.env.LIGHTMAO_SCOPED_CHILD_RUNTIME === 'dist';
    const paths = ['apps/agent/server.ts', 'apps/agent/subagent-request-start.ts',
      'apps/agent/collaboration-plan-context.ts', 'apps/agent/collaboration-policy.ts', 'apps/agent/collaboration.ts',
      'apps/agent/game-collaboration-orchestrator.ts', 'apps/agent/goal-scoped-amendment.ts',
      'apps/agent/goal-recovery-context.ts', 'apps/agent/goal-recovery-active-context.ts',
      'apps/agent/goal-failure-recovery.ts', 'apps/agent/goal-coordinator.ts',
      'apps/agent/goal-task-constraint-boundary.ts', 'apps/agent/subagent-task-context.ts',
      'apps/agent/subagent-recovery-lineage.ts', 'apps/agent/subagent-result-wait.ts',
      'apps/agent/game-functional-slices.ts', 'apps/agent/game-functional-slice-contract.ts',
      'tests/goal-scoped-child-sdk-native.test.ts',
      'node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js',
      'dist/runtime/file-worker.cjs', ...(built ? ['dist/agent/server.js', 'dist/api/server.js'] : [])];
    const implementationIdentities = () => Promise.all(paths.map(async p => {
      const bytes = await readFile(join(import.meta.dirname, '..', p));
      return { path: p, bytes: bytes.length, sha256: sha(bytes) };
    }));
    const identities = await implementationIdentities();
    const createApi: typeof sourceApi = built
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = built
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const executor = new IsolatedExecutor(join(root, 'agent'));
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined,
      api: Awaited<ReturnType<typeof createApi>> | undefined;
    const objective = '复刻完整游戏，保持原始玩法、像素、角色身份、连续动作及完整音轨同步。' +
      '长目标中的每一项约束必须保留。'.repeat(180) + '\nORIGINAL_OBJECTIVE_TERMINAL';
    const constraints = [
      '只修订已声明的独立伤害模块，其他职责按原规格继续。\n' +
        '全部玩法、角色身份、连续动作、完整音轨及同步必须按原规格终验。'.repeat(145) +
        '\nFIRST_COMPLETE_CHILD_CONSTRAINT_TERMINAL',
      '再次修订独立伤害模块，逐字保留完整原目标与全部前序约束。\nSECOND_COMPLETE_CHILD_CONSTRAINT_TERMINAL',
    ];
    const path = 'runtime/palette.js';
    const source = (value: string) => `export const palette="${value}";\n`;
    const contract = JSON.stringify({
      observedFacts: ['Free local SDK fixture, no actual game quality evidence.'],
      unknowns: ['Complete game and audiovisual acceptance remain unproven.'],
      entry: 'index.html', entryOwner: 'main', timeUnit: 'seconds',
      modules: {
        main: { path: 'index.html', owner: 'main' },
        rules: { path: 'gameplay/rules.js', owner: 'main' },
        palette: { path, owner: 'framework', exports: ['palette'] },
      },
      assets: { dir: 'assets/generated', palette: { path } },
      interfaces: { palette: 'immutable palette string', damage: 'Main owns the independent rules module' },
    });
    let owner = '', project: any, sessionId = '', taskId = '', phase = 0, mainTurns = [0, 0, 0];
    let finalMainTurns = 0, finalMainRunId = '';
    const childTurns = [0, 0, 0], childReady = [gate(), gate(), gate()];
    const mainReady = [gate(), gate(), gate()], releasePage = [gate(), gate()];
    const childSettled = [gate(), gate()];
    const errors: string[] = [], wires: Array<{ phase: number; kind: string; request: string; reply?: string }> = [];
    let gatewayWires: ReturnType<typeof captureNativeGatewayBodies> = [];
    const phases: Array<{ goal: unknown; task: unknown; boundary: unknown; originals: unknown }> = [];
    const hold = async (res: ServerResponse) => {
      await new Promise<void>(done => {
        if (res.destroyed) done(); else res.once('close', done);
      });
    };
    const task = () => local!.collaboration.tasks(owner, sessionId)
      .find(value => value.role.id === 'framework')!;
    const rawResult = (callId: string) => {
      const detail = local!.store.list<ToolDetail>('tool-detail', owner).find(d => d.toolCallId === callId)!;
      assert(detail && !detail.isError, JSON.stringify(detail));
      return JSON.parse(local!.store.get<{ text: string }>('tool-payload', detail.id, owner)!.text);
    };
    const until = async (condition: () => boolean, label: string) => {
      const deadline = Date.now() + 120000;
      while (!errors.length && !condition() && Date.now() < deadline) await delay(15);
      assert.deepEqual(errors, [], label);
      assert(condition(), label + ': ' + JSON.stringify({
        phase, mainTurns, childTurns, goal: local && {
          status: local.workflows.goal(owner, sessionId)?.status,
          runtime: local.workflows.goal(owner, sessionId)?.runtime?.action,
        },
        dispatches: local?.store.list('game-collaboration-dispatch', owner),
        lastMainSections: wires.filter(w => w.kind === 'main').at(-1)?.request
          .match(/.{0,100}(?:waiting_contract|simple_task_or_user_disabled|contract_validation_required|needs_reconcile|observedFacts|contract_not_frozen).{0,220}/gu),
        tasks: local?.collaboration.tasks(owner, sessionId).map(t => ({
          id: t.id, status: t.status, summary: t.summary, attempt: t.runtimeAttempt?.number,
        })),
        tools: local?.store.list<ToolDetail>('tool-detail', owner).slice(-4).map(d => ({
          callId: d.toolCallId, name: d.name, isError: d.isError,
        })),
        boundaries: local?.store.list<{ taskId: string; state: string; reasons: string[] }>(
          'goal-task-constraint-boundary-v1', owner).slice(-4).map(b => ({
          taskId: b.taskId, state: b.state, reasons: b.reasons,
        })),
      }));
    };
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const part of req) chunks.push(Buffer.from(part));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        const system = body.messages.filter((m: any) => m.role === 'system')
          .map((m: any) => text(m.content)).join('\n');
        const user = body.messages.filter((m: any) => m.role === 'user')
          .map((m: any) => text(m.content)).join('\n');
        const kind = system.includes('你是 LightMao 的独立子 Agent，用中文') ? 'child' :
          system.includes('游戏开发契约领域QA') ? 'contract-review' :
          user.startsWith('LIGHTMAO_GOAL_SUPERVISOR_V1') ? 'goal-review' : 'main';
        const wire = { phase, kind, request: raw, reply: '' }; wires.push(wire);
        if (kind === 'goal-review') {
          assert.equal(body.stream, false);
          wire.reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: {
            role: 'assistant', content: JSON.stringify({
              action: 'continue', summary: 'Free recovery fixture; full game remains unaccepted.',
              newAttempts: [], completionAssessment: { status: 'not_ready',
                explanation: 'Original recovery and game acceptance still require actual evidence.',
                missingEvidence: ['Complete original game and audiovisual acceptance.'] },
            }) } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
          res.writeHead(200, { 'content-type': 'application/json' }); res.end(wire.reply); return;
        }
        if (kind === 'contract-review') {
          assert(system.includes('游戏开发契约领域QA'));
          const input = JSON.parse(text(body.messages.findLast((m: any) => m.role === 'user').content));
          assert.equal(input.protocol, 'lightmao-game-contract-review-v1');
          const sources = input.availableSources;
          const decision = { decision: 'approve', summary: 'Free SDK fixture contract only; no game acceptance.',
            contradictions: [], unknowns: [], sourceRefs: sources,
            understanding: sources.filter((s: any) => ['goal', 'constraint', 'vision'].includes(s.kind))
              .map((s: any) => ({ fact: s.kind === 'vision' ? 'The explicit free reference shows a blue field.' :
                'Preserve the complete original fixture requirements.',
                classification: s.kind === 'vision' ? 'observed' : 'constraint',
                critical: true, sourceRefs: [s] })) };
          wire.reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: {
            role: 'assistant', content: JSON.stringify(decision) } }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
          res.writeHead(200, { 'content-type': 'application/json' }); res.end(wire.reply); return;
        }
        assert.equal(body.stream, true);
        const availableTools = body.tools?.map((tool: any) => tool.function.name) ?? [];
        const send = (id: string, name?: string, args?: object) => {
          if (name) assert(availableTools.includes(name), 'fixture must obey the actual current tool declarations: ' + name);
          const parameters = name && body.tools.find((tool: any) => tool.function.name === name).function.parameters;
          // A projected operation's exact path/range/task is host-bound.
          // Its native declaration requires {}, not the broad tool's args.
          const actualArgs = parameters?.additionalProperties === false &&
            Object.keys(parameters.properties ?? {}).length === 0 ? {} : args;
          if (parameters?.additionalProperties === false)
            assert(Object.keys(actualArgs ?? {}).every(key => Object.hasOwn(parameters.properties ?? {}, key)),
              'fixture must obey the actual current parameter declarations: ' + name);
          if (!res.destroyed) wire.reply = respond(res, id, name, actualArgs);
        };
        if (kind === 'main') {
          assert(system.includes('ORIGINAL_OBJECTIVE_TERMINAL'));
          if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
            send('free-final-report'); return;
          }
          const turn = ++mainTurns[phase];
          if (phase > 0 && availableTools.length === 1 && availableTools[0] === 'update_plan') {
            // Current-source recovery legitimately requires a fresh Main
            // plan. Let the original queued worker finish its authenticated
            // initialization before Main changes checkpoint/runtime state.
            // This is one short native request boundary, not a whole episode.
            await until(() => childTurns[phase] >= 1,
              'the original child must initialize before the required Main replan');
            const goal = local!.workflows.goal(owner, sessionId)!;
            send(`recovery-main-plan-${phase}-${turn}`, 'update_plan', {
              contractHash: goal.contractHash, steps: [{
                id: `recover-original-${phase}`, text: '沿原任务继续并核验当前源码，保留完整原目标及全部约束',
                acceptance: '宿主核对原身份、完整规范与当前字节；整款游戏仍待最终验收',
                status: 'in_progress', action: 'read', target: { path },
                expectedEvidence: [{ kind: 'file', ref: path }],
              }],
            });
            return;
          }
          if (phase > 0 && availableTools.length === 1 && availableTools[0] === 'read_file') {
            // The host projects the exact structured read before permitting
            // other actions. Execute that real read instead of inventing an
            // unavailable collaboration wait tool.
            send(`recovery-main-read-${phase}-${turn}`, 'read_file', { path, limit: 1000 });
            return;
          }
          if (phase === 0 && turn === 1) {
            send('original-main-plan', 'update_plan', {
              contractHash: local!.workflows.goal(owner, sessionId)!.contractHash,
              steps: [{ id: 'freeze-contract', text: '保存真实角色合同并保留完整用户目标',
                acceptance: '宿主核对原合同来源；游戏质量尚未验收', status: 'in_progress',
                action: 'create', target: { path: 'docs/game-contract.json' },
                expectedEvidence: [{ kind: 'file', ref: 'docs/game-contract.json' }] }],
            });
          } else if (phase === 0 && turn === 2) {
            send('original-main-freeze', 'write_file', { path: 'docs/game-contract.json', content: contract });
          } else if (phase < 2) {
            if (phase === 0) rawResult('original-main-freeze');
            // A recovery episode can outlast one provider request's actual
            // gateway deadline. Main waits through its ordinary host tool,
            // until both SDKs have reached the amendment's safe boundary.
            if (childReady[phase].resolved) {
              mainReady[phase].resolve(); await hold(res);
            } else send(`waiting-main-${phase}-${turn}`, 'get_subagent_result', {
                taskId: task().id, waitSeconds: 25,
              });
          } else {
            const goal = local!.workflows.goal(owner, sessionId)!;
            assert(system.includes('FIRST_COMPLETE_CHILD_CONSTRAINT_TERMINAL'));
            assert(system.includes('SECOND_COMPLETE_CHILD_CONSTRAINT_TERMINAL'));
            if (!finalMainTurns && task().status !== 'reported') {
              send(`waiting-main-${phase}-${turn}`, 'get_subagent_result', {
                taskId, waitSeconds: 25,
              });
              return;
            }
            const verificationTurn = ++finalMainTurns;
            if (verificationTurn === 1) {
              mainReady[2].resolve();
              assert.equal(task().status, 'reported', 'actual recovered child must report before current Main verification');
              send('current-main-plan', 'update_plan', { contractHash: goal.contractHash, steps: [{
                id: 'verify-original-art', text: '核验并集成原子任务当前字节，保留完整游戏验收义务',
                acceptance: 'Main核对当前源码并CAS合并；完整游戏继续待验',
                status: 'in_progress', action: 'read', target: { path },
                expectedEvidence: [{ kind: 'file', ref: path }],
              }] });
            } else if (verificationTurn === 2)
              send('current-main-result', 'get_subagent_result', { taskId });
            else if (verificationTurn === 3)
              send('current-main-verify', 'verify_subagent_result', { taskId });
            else if (verificationTurn === 4)
              send('current-main-apply', 'apply_subagent_changes', { taskId });
            else if (verificationTurn === 5)
              send('current-main-read', 'read_file', { path, limit: 1000 });
            else {
              assert.equal(verificationTurn, 6);
              send('current-main-finish');
            }
          }
          return;
        }
        const view = JSON.parse(system.match(/<role_task_context data_only="true">([\s\S]*?)<\/role_task_context>/u)![1]);
        const requestingTask = local!.collaboration.get(owner, project.id, view.taskId);
        if (requestingTask.role.id === 'assets') { await hold(res); return; }
        assert.equal(requestingTask.role.id, 'framework');
        const names = body.tools.map((tool: any) => tool.function.name);
        assert(names.includes('read_subagent_task_context'));
        assert(!names.includes('resume_subagent') && !names.includes('delegate_subagent'));
        assert(task().contextPackage, 'ordinary automatic Main dispatch must freeze a full original specification');
        taskId = task().id;
        const turn = ++childTurns[phase], prefix = `child-${phase}-`;
        const messages = body.messages.map((m: any) => text(m.content)).join('\n');
        if (phase > 0 && turn === 1) {
          const initialAssignments = body.messages.filter((m: any) => m.role === 'user')
            .map((m: any) => text(m.content)).join('\n').split('全局任务中的角色：').length - 1;
          assert.equal(initialAssignments, 1,
            'Actual resumed SDK keeps the original assignment once without adding another complete copy');
          assert(messages.includes('ORIGINAL_CHILD_MEMORY_FACT'));
          assert(messages.includes(source(phase === 1 ? 'one' : 'two')),
            'actual restored SDK request must retain the original precise source read');
          assert.equal(view.packageRef, task().contextPackage!.ref);
          assert.equal(view.currentUpdate.originalSpecificationUnchanged, true);
          if (phase === 2) assert(messages.includes('ORIGINAL_OBJECTIVE_TERMINAL'),
            'the previously read full objective must survive the next actual SDK recovery');
        }
        if (phase === 0 && turn === 1)
          send(prefix + 'write', 'write_file', { path, content: source('one') });
        else if (phase === 0 && turn === 2)
          send(prefix + 'source-read', 'read_file', { path, limit: 1000 });
        else if (phase === 0 && turn === 3) {
          const revision = Number(system.match(/宿主独立记忆revision：(\d+)/u)![1]);
          send(prefix + 'memory', 'update_subagent_memory', { expectedRevision: revision, state: {
            facts: [{ id: 'original-fact', text: 'ORIGINAL_CHILD_MEMORY_FACT', refs: [] }],
            unknowns: [{ id: 'game', text: 'Whole game and audio remain unaccepted.' }],
            attempts: [], next: [{ action: 'Continue original files without replay.' }],
            externalTasks: [], assetHandoffs: [],
          } });
        } else if (phase === 0 && turn === 4) {
          for (const id of ['write', 'source-read', 'memory']) rawResult(prefix + id);
          childReady[0].resolve(); await releasePage[0].promise;
          send(prefix + 'page-0', 'read_subagent_task_context', { field: 'current-constraint:0' });
        } else if (phase === 0 && turn === 5) {
          const page = JSON.parse(rawResult(prefix + 'page-0').result.content[0].text);
          assert.equal(page.complete, false);
          assert(messages.includes(page.text), 'actual next SDK wire retains the full first constraint page');
          send(prefix + 'page-1', 'read_subagent_task_context', {
            packageRef: page.packageRef, updateRef: page.updateRef,
            field: page.field, offset: page.nextOffset,
          });
        } else if (phase === 0 && turn === 6) {
          const first = JSON.parse(rawResult(prefix + 'page-0').result.content[0].text);
          const second = JSON.parse(rawResult(prefix + 'page-1').result.content[0].text);
          assert.equal(second.complete, true);
          assert.equal(first.text + second.text, constraints[0]);
          assert(messages.includes('FIRST_COMPLETE_CHILD_CONSTRAINT_TERMINAL'));
          childSettled[0].resolve(); await hold(res);
        } else if (phase === 1 && turn === 1)
          send(prefix + 'objective', 'read_subagent_task_context', { field: 'objective' });
        else if (phase === 1 && turn === 2) {
          const page = JSON.parse(rawResult(prefix + 'objective').result.content[0].text);
          assert.equal(page.packageRef, task().contextPackage!.ref);
          assert.equal(page.text, objective); assert.equal(page.complete, true);
          assert(messages.includes(objective), 'the full original objective must enter the actual SDK request');
          send(prefix + 'edit', 'edit_file', { path, oldText: '"one"', newText: '"two"' });
        } else if (phase === 2 && turn === 1)
          send(prefix + 'edit', 'edit_file', { path,
            oldText: '"two"', newText: '"three"' });
        else if ((phase === 1 && turn === 3) || (phase === 2 && turn === 2))
          send(prefix + 'source-read', 'read_file', { path, limit: 1000 });
        else if (phase === 1 && turn === 4) {
          childReady[1].resolve(); await releasePage[1].promise;
          send(prefix + 'new-constraint', 'read_subagent_task_context', { field: 'current-constraint:1' });
        } else if (phase === 1 && turn === 5) {
          const page = JSON.parse(rawResult(prefix + 'new-constraint').result.content[0].text);
          assert.equal(page.text, constraints[1]); assert.equal(page.complete, true);
          assert(messages.includes('SECOND_COMPLETE_CHILD_CONSTRAINT_TERMINAL'));
          childSettled[1].resolve(); await hold(res);
        } else {
          assert.equal(phase, 2); assert.equal(turn, 3);
          childReady[2].resolve(); send(prefix + 'report');
        }
      } catch (error) {
        if (res.destroyed) return;
        errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
        if (!res.headersSent) res.writeHead(500);
        res.end('{}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    t.after(async () => {
      if (process.env.LIGHTMAO_SCOPED_CHILD_CAPTURE === '1')
        await writeFile(join(root, 'attempt.private.json'), JSON.stringify({
          protocol: 'free-scoped-child-sdk-native-attempt-v1', runtime: built ? 'dist' : 'source',
          owner, project, sessionId, taskId, phase, mainTurns, childTurns,
          phases, wires, gatewayWires, errors,
          paidRequests: 0, grantsAcceptance: false, wholeGameFidelityProven: false,
        }, null, 2), { mode: 0o600, flag: 'wx' });
      releasePage.forEach(g => g.resolve());
      await local?.app.close(); await executor.close(); await api?.app.close();
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise<void>(done => upstream.close(() => done()));
      if (process.env.LIGHTMAO_SCOPED_CHILD_CAPTURE !== '1') await rm(root, { recursive: true, force: true });
    });
    api = await createApi({ dataDir: join(root, 'api'), demo: true,
      arkKey: 'explicit-unbilled-scoped-child-sdk-fixture',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
    gatewayWires = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const apiUrl = api.app.listeningOrigin;
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl });
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id;
    const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['writer', 'workspace', 'collaboration']) {
      const enabled: { statusCode: number; body: string } = await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id,
        headers, payload: { installed: true, enabled: true } });
      assert.equal(enabled.statusCode, 200, enabled.body);
    }
    const invoke = (url: string, payload?: object) =>
      local!.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
    await invoke('/local/bootstrap');
    project = (await invoke('/local/projects', { name: 'Free actual scoped child SDK', engine: 'Web' })).json();
    for (const [p, content] of Object.entries({
      'index.html': '<!doctype html><canvas></canvas>\n',
      'gameplay/rules.js': 'export const damage=2;\n',
      [path]: source('original'),
    })) await executor.file(project.root, true, 'write_file', { path: p, content });
    sessionId = (await invoke('/local/sessions', { projectId: project.id })).json().id;
    const referenceId = randomUUID(), visionId = randomUUID(), at = new Date().toISOString();
    const referenceBytes = Buffer.from('Free scoped child SDK reference fixture; no actual game footage.');
    const frame = encodePng({ width: 8, height: 8,
      data: Buffer.from(Array.from({ length: 64 }, () => [0, 60, 160, 255]).flat()) });
    const referenceRoot = join(root, 'agent', 'reference-media', sha(owner), referenceId);
    await mkdir(referenceRoot, { recursive: true });
    await writeFile(join(referenceRoot, 'original'), referenceBytes);
    await writeFile(join(referenceRoot, 'sample-01.jpg'), frame);
    local.store.put('reference-media', owner, {
      id: referenceId, ownerId: owner, projectId: project.id, name: 'Explicit free protocol reference',
      mime: 'video/mp4', sha256: sha(referenceBytes), bytes: referenceBytes.length, createdAt: at,
      status: 'ready', frames: [{ id: 'sample-01', seconds: 0, sha256: sha(frame), bytes: frame.length }],
      audios: [], analyses: [{ purpose: 'vision', status: 'completed', jobId: visionId }],
      width: 8, height: 8,
    });
    api.store.put('perception-job', owner, {
      id: visionId, ownerId: owner, projectId: project.id, sessionId, requestId: referenceId + ':vision',
      model: 'explicit-free-protocol-receipt', purpose: 'vision', status: 'completed',
      createdAt: at, updatedAt: at, sourceVersion: sha(referenceBytes),
      inputSha256: sha('explicit free perception input'), outputSha256: sha('explicit free perception output'),
      inputManifest: [{ id: 'reference-sample-01', kind: 'image', sha256: sha(frame),
        bytes: frame.length, seconds: 0 }],
      result: { summary: 'Seeded free protocol evidence; game fidelity is unproven.',
        observations: [{ evidenceId: 'reference-sample-01', text: 'Fixture has a blue field.', confidence: 1 }],
        unknowns: ['Whole-game mechanics and audiovisual quality are not measured.'] },
      key: 'explicit-free-protocol-receipt',
    });
    const started = await invoke('/local/sessions/' + sessionId + '/runs',
      { prompt: objective, mode: 'ark', workMode: 'goal', referenceIds: [referenceId],
        goalOptions: { evidencePolicy: 'artifact' } });
    assert.equal(started.statusCode, 200, started.body);
    await until(() => childTurns[0] === 4 && mainTurns[0] >= 3, 'ordinary Main must start an actual child against its frozen source');
    const original = task(), originalGoal = local.workflows.goal(owner, sessionId)!;
    assert.equal(local.collaboration.tasks(owner, sessionId).length, 2);
    assert(original.sourceBinding && original.orchestrationId && original.contextPackage && original.runtimeAttempt);
    const originalPackage = local.store.db.prepare("SELECT data FROM records WHERE kind='subagent-task-context-v1' AND id=?")
      .get(original.contextPackage.ref);
    const saved = () => local!.store.list<ToolDetail>('tool-detail', owner)
      .filter(d => d.projectId === taskId).map(d => ({
        detail: d, payload: local!.store.get('tool-payload', d.id, owner),
      }));
    for (let index = 0; index < 2; index++) {
      await until(() => mainReady[index].resolved,
        'ordinary Main must settle its wait tool and reach the actual model-request boundary before an amendment');
      const main = await executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
      const currentGoal = local.workflows.goal(owner, sessionId)!;
      const amended = await invoke('/local/sessions/' + sessionId + '/runs', {
        prompt: constraints[index], mode: 'ark', goalIntent: 'amend',
        goalAmendmentScope: { kind: 'local', expectedGoalContractHash: currentGoal.contractHash,
          expectedGameContractSha256: sha(contract), expectedMainSourceSha256: main.sha256,
          moduleIds: ['rules'], eventIds: [] },
      });
      assert.equal(amended.statusCode, 200, amended.body);
      releasePage[index].resolve();
      await until(() => childTurns[index] === (index ? 5 : 6),
        'actual running child must receive every current constraint page');
      await childSettled[index].promise;
      const before = task(), boundary = readGoalTaskConstraintBoundary(local.store, owner, before);
      assert(boundary);
      assert.equal(boundary.state, 'acknowledged');
      assert.equal(boundary.boundary!.attemptId, before.runtimeAttempt!.id);
      const originals = saved();
      phases.push({ goal: local.workflows.goal(owner, sessionId), task: before, boundary, originals });
      await local.app.close(); local = undefined;
      phase = index + 1;
      local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl });
      assert.equal(task().status, 'interrupted');
      const goal = local.workflows.goal(owner, sessionId)!;
      assert.equal(goal.status, 'interrupted');
      const resumed = await invoke('/local/sessions/' + sessionId + '/goal/control',
        { action: 'resume', revision: goal.revision });
      assert.equal(resumed.statusCode, 200, resumed.body);
      // Restart leaves a durable host-recovery check due slightly later.
      // Let the ordinary timer authenticate it and schedule Main; a single
      // immediate wake cannot bypass that existing recovery deadline.
      await until(() => !!local!.workflows.goal(owner, sessionId)!.currentRunId,
        'the real native scheduler must create the resumed Main before recovery is examined');
      await until(() => mainTurns[phase] > 0, 'current ordinary Main must reach its actual provider request');
      // resume authenticates and enqueues before Main sends its request.
      // The isolated queue publishes the new attempt asynchronously; Main's
      // wire is not itself a witness that the queued worker has started.
      const currentMain = local.workflows.goal(owner, sessionId)!.currentRunId!;
      if (phase === 2) finalMainRunId = currentMain;
      const requests = local.store.list<{ traceId: string; kind: string; payloadRef: string }>(
        'trace-event', owner).filter(event =>
          event.traceId === currentMain && event.kind === 'subagent.resume_requested')
        .map(event => {
          const payload = local!.store.get<{ text: string; sha256: string }>(
            'trace-payload', event.payloadRef, owner)!;
          assert(payload); assert.equal(sha(payload.text), payload.sha256);
          return JSON.parse(payload.text);
        }).filter(value => value.taskId === taskId);
      assert.equal(requests.length, 1,
        'Main must authenticate and enqueue the original child before sending its ordinary request');
      assert.equal(requests[0].previousAttemptId, before.runtimeAttempt!.id);
      assert.equal(requests[0].replayedTools, false);
      await until(() => childTurns[phase] >= 1,
        'current Main must start the original independently authenticated locally amended child SDK');
      assert.equal(task().id, original.id);
      assert.equal(task().runtimeAttempt!.number, phase + 1);
      assert.deepEqual(task().goalBinding, original.goalBinding);
      assert.deepEqual(task().sourceBinding, original.sourceBinding);
      assert.deepEqual(task().contextPackage, original.contextPackage);
      for (const receipt of originals) {
        assert.deepEqual(local.store.get('tool-detail', receipt.detail.id, owner), receipt.detail);
        assert.deepEqual(local.store.get('tool-payload', receipt.detail.id, owner), receipt.payload);
      }
      for (let turn = 2; turn <= (phase === 1 ? 4 : 3); turn++)
        await until(() => childTurns[phase] >= turn,
          'the actual recovered SDK must reach individual request boundary ' + turn);
    }
    assert(finalMainRunId, 'The actual resumed Main identity must have been observed');
    await until(() => {
      const run = local!.store.get<Run>('run', finalMainRunId, owner);
      return !!run && run.status !== 'running';
    },
      'current actual Main must finish its verification and CAS integration');
    const finalMain = local.store.get<Run>('run', finalMainRunId, owner)!;
    assert.equal(finalMain.status, 'completed', finalMain.error ?? 'Actual Main did not complete its native integration');
    const final: SubAgentTask = task(), goal = local.workflows.goal(owner, sessionId)!;
    assert.equal(final.status, 'merged', final.summary);
    assert.equal(await readFile(join(project.root, path), 'utf8'), source('three'));
    assert.equal(await readFile(join(project.root, 'gameplay/rules.js'), 'utf8'), 'export const damage=2;\n');
    assert.equal(goal.id, originalGoal.id); assert.equal(goal.objective, objective);
    assert.deepEqual(goal.userConstraints!.map(c => c.text), constraints);
    assert.notEqual(goal.status, 'completed'); assert.equal(goal.completion, undefined);
    assert.deepEqual(local.store.db.prepare("SELECT data FROM records WHERE kind='subagent-task-context-v1' AND id=?")
      .get(original.contextPackage.ref), originalPackage);
    const recovery = readSubagentRecoveryLineage(local.store, owner, final)!;
    assert.equal(recovery.edges.length, 2);
    assert.deepEqual(childTurns, [6, 5, 3]);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 1, 'only the explicit free seeded reference');
    assert.equal(local.store.list('playtest', owner).length, 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(await implementationIdentities(), identities,
      'Every monitored implementation remains fixed from before startup through both original recoveries');
    if (process.env.LIGHTMAO_SCOPED_CHILD_CAPTURE === '1') {
      await writeFile(join(root, 'capture.private.json'), JSON.stringify({
        protocol: 'free-scoped-child-sdk-native-v1', runtime: built ? 'dist' : 'source',
        owner, project, sessionId, taskId, objective, constraints, original, originalGoal,
        phases, final, goal, wires, gatewayWires, identities, errors,
        paidRequests: 0, grantsAcceptance: false, wholeGameFidelityProven: false,
      }, null, 2), { mode: 0o600, flag: 'wx' });
      t.diagnostic('Scoped actual child SDK capture: ' + root);
    }
  });
