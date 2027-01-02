import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { visualCriteria } from '../packages/shared/perception.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { verifyVisualWorkflowEvidence } from '../apps/agent/visual-workflow-evidence.ts';
import { planStepDefinitionHash, planDependenciesReady } from '../apps/agent/structured-plan.ts';
import type { AgentPlan, PlanStep, Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const html = `<!doctype html><meta charset="utf-8"><title>Unbilled phase evidence fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>const state={phase:'lineup',presses:0};function publish(){
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state,
actions:state.presses<2?[{id:'advance',label:'Advance diagnostic phase',key:'SPACE',holdMs:20}]:[]});
const c=document.querySelector('canvas').getContext('2d');c.fillStyle=['red','green','blue'][state.presses];
c.fillRect(0,0,320,240);}addEventListener('keydown',e=>{if(!e.isTrusted||e.repeat||e.code!=='Space'||
state.presses>=2)return;state.phase=++state.presses===2?'result':'battle';publish();});publish();</script>`;
const monitored = ['apps/agent/server.ts', 'apps/agent/workflows.ts', 'apps/agent/structured-plan.ts',
  'apps/agent/visual-workflow-evidence.ts', 'apps/agent/goal-observer.ts',
  'apps/agent/assessment-sampling.ts', 'apps/agent/goal-execution-focus.ts',
  'apps/agent/main-request-execution-candidates.ts', 'apps/agent/reference-media.ts',
  'apps/agent/plan-dependency-calibration.ts', 'apps/agent/main-action-arbitration.ts',
  'apps/agent/main-preflight-focus.ts', 'apps/agent/main-request-preparation.ts',
  'packages/shared/types.ts', 'packages/shared/long-horizon.ts', 'packages/shared/game-development-skills.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'tests/plan-assessment-main-native.test.ts',
  'scripts/audit-plan-assessment.mts', 'scripts/audit-plan-original-freshness.mts',
  'scripts/audit-plan-dependency-freshness.mts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary Main calibrates actual frame scope, reference/source pins and original low score without completing the game',
  { skip: process.platform !== 'darwin', timeout: 120000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_PLAN_ASSESSMENT_TEST === '1' ? 'dist' : 'source';
    const checkFreshness = process.env.LIGHTMAO_PLAN_ORIGINAL_FRESHNESS_TEST === '1';
    const dependencyScenario = process.env.LIGHTMAO_PLAN_DEPENDENCY_FRESHNESS_TEST || '';
    const checkDependency = !!dependencyScenario;
    assert(!checkDependency || ['1', 'low-score', 'output-change', 'unchanged'].includes(dependencyScenario));
    assert(!(checkFreshness && checkDependency));
    const createApi: typeof sourceApi = runtime === 'dist'
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist'
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-plan-assessment-main-'));
    const sourceAtStart = await sources(), decoder = await detectFfmpeg(); assert(decoder);
    const generator = new IsolatedExecutor(join(root, 'generator'));
    try {
      assert((await generator.ready()).available);
      await runMediaProcess(generator, decoder, root, ['-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=3',
        '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', 'original.mp4'], undefined, 20000);
    } finally { await generator.close(); }
    let local!: Awaited<ReturnType<typeof createLocalAgent>>, owner = '', session: any, project: any, reference: any;
    let run!: Run, turn = 0, lastCall = '', playId = '', comparisonId = '', scoreId = '', passed = false, token = '';
    let saved: AgentPlan, framesDone: AgentPlan, finalPlan: AgentPlan;
    let baselineGlobalEvidence: unknown;
    const wires: any[] = [], perceptions: any[] = [], effects: any[] = [], errors: string[] = [], refusals: any[] = [];
    const freshness: any = { transitions: [], original: undefined, changed: undefined };
    let gatePlan: AgentPlan, changedPlan: AgentPlan;
    const dependency: any = { scenario: dependencyScenario === '1' ? 'failed' : dependencyScenario,
      transitions: [], originalHtml: html };
    const editStep = (): PlanStep => ({ id: 'edit', action: 'edit',
      text: '调整已声明目标', acceptance: '当前入口标题符合声明',
      status: 'in_progress', target: { path: 'index.html' }, dependsOn: ['observe'],
      expectedEvidence: [{ kind: 'file', ref: 'index.html' }] });
    const proposeCurrent = (turn: number, name: string, args: object): [string, object] => {
      freshness.transitions.push({ turn, name, args, effectStart: effects.length,
        beforePlan: structuredClone(local.workflows.view(owner, session.id).plan),
        original: structuredClone(api.store.get('perception-job', scoreId, owner)) });
      return ['update_plan', args];
    };
    const sealCurrent = () => {
      const transition = freshness.transitions.at(-1);
      transition.effectEnd = effects.length;
      transition.afterPlan = structuredClone(local.workflows.view(owner, session.id).plan);
      transition.response = text(JSON.parse(wires.at(-1).body).messages
        .find((m: any) => m.role === 'tool' && m.tool_call_id === lastCall)?.content);
    };
    const step = (scope: 'frames' | 'whole-game', ref: string, minScore?: number): PlanStep => ({
      id: 'observe', action: 'assess', text: '按声明范围核对原观察', acceptance: '当前来源和实际范围满足声明',
      status: 'completed', target: { kind: 'visual', scope, referenceId: reference.id, referenceVersion: reference.sha256 },
      expectedEvidence: [{ kind: 'visual-assessment', ref, ...(minScore === undefined ? {} : { minScore }) }],
    });
    const supplemental = async () => {
      const host = { store: local.store, ownerId: owner, projectId: project.id, sessionId: session.id,
        phaseOnly: true, eligibleRunIds: new Set([run.id]), goalId: local.workflows.goal(owner, session.id)!.id,
        runGoal: (id: string) => local.store.get<Run>('run', id, owner)?.goalId,
        reference: (id: string) => local.references.get(owner, id), playtest: (id: string) => local.playtests.get(owner, id),
        perception: (id: string) => local.references.perception(owner, project.id, id, token),
        verifyVersion: (id: string) => local.playtests.verifyVersion(owner, id, project.root),
        producedAfterAmendment: () => {} };
      const unchanged = local.workflows.view(owner, session.id).plan!;
      await assert.rejects(() => verifyVisualWorkflowEvidence({ ...host, phaseOnly: false, minScore: 90 }, comparisonId));
      const record = local.store.list<any>('visual-assessment', owner)[0];
      const intent = local.store.get<any>('visual-assessment-intent', record.id, owner)!;
      for (const [name, change] of [
        ['reference-pin', { target: { ...step('whole-game', scoreId).target, referenceVersion: sha('other-reference') } }],
        ['reference-identity', { target: { ...step('whole-game', scoreId).target, referenceId: 'other-reference' } }],
      ] as const) {
        await assert.rejects(() => local.workflows.planWithVerification(owner, session.id, project.id,
          { steps: [{ ...step('whole-game', scoreId), ...change }] }, false,
          async () => unchanged.steps[0].completion!.evidence), /范围、参考、评分/);
        refusals.push({ name, unchangedPlan: true });
        assert.deepEqual(local.workflows.view(owner, session.id).plan, unchanged);
      }
      for (const name of ['input-drift', 'stage-missing', 'empty-stages', 'intent-race']) {
        const modified = structuredClone(record), modifiedIntent = structuredClone(intent);
        if (name === 'input-drift') modifiedIntent.imageProvenance[0].encoded.sha256 = sha('altered');
        if (name === 'stage-missing') modified.referenceStages.selected.push({ stage: 'draft', frameId: 'frame-999' });
        if (name === 'empty-stages') modified.referenceStages.selected = [];
        modifiedIntent.referenceStages = modified.referenceStages;
        local.store.put('visual-assessment', owner, modified);
        local.store.put('visual-assessment-intent', owner, modifiedIntent);
        try {
          const observation = () => verifyVisualWorkflowEvidence({ ...host,
            ...(name === 'intent-race' ? { verifyVersion: async () => {
              local.store.put('visual-assessment-intent', owner, { ...modifiedIntent, inputSha256: sha('race') });
            } } : {}) }, scoreId);
          await assert.rejects(observation, /阶段|意图|来源|清单/);
          refusals.push({ name, rejected: true });
        } finally {
          local.store.put('visual-assessment', owner, record); local.store.put('visual-assessment-intent', owner, intent);
        }
      }
      const old = structuredClone(unchanged.steps[0]); delete old.completion!.evidence[0].assessment;
      assert.equal(planDependenciesReady({ ...step('whole-game', scoreId), id: 'next', dependsOn: [old.id] }, [old]), false);
      const rephrased = local.workflows.plan(owner, session.id, project.id,
        { steps: [{ ...step('whole-game', scoreId), text: '另一种说法' }] });
      assert.equal(planStepDefinitionHash(rephrased.steps[0]), planStepDefinitionHash(unchanged.steps[0]));
      assert.deepEqual(rephrased.steps[0].completion, unchanged.steps[0].completion);
    };
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        if (!body.stream) {
          const prompt = JSON.parse(body.messages.at(-1).content[0].text);
          const scored = prompt.evidence.some((e: any) => e.id.startsWith('actual-')) &&
            local.store.list('visual-assessment-intent', owner).length > 0;
          const play = playId ? local.playtests.get(owner, playId) : undefined;
          const stageText = (id: string, i: number) => {
            const phase = id === 'actual-final' ? play?.lastObservedState?.phase
              : id.startsWith('actual-') ? play?.captures?.find(c => 'actual-' + c.id === id)?.phase : undefined;
            return phase === 'result' ? '结算界面' : phase === 'battle' ? '战斗进行中' : phase === 'lineup'
              ? '布阵界面' : ['布阵界面', '战斗进行中', '结算界面'][Math.min(i, 2)];
          };
          const output = { summary: 'Explicit unbilled evidence protocol fixture; no fidelity assertion',
            observations: prompt.evidence.map((e: any, i: number) => ({
              evidenceId: e.id, text: stageText(e.id, i), confidence: .95,
            })), unknowns: ['Full game, motion, audio and synchronization remain unverified'],
            ...(scored ? { scores: visualCriteria.map(({ id }) => ({ criterion: id, band: 'recognizable',
              score: 62, evidenceIds: [prompt.evidence.find((e: any) => e.id.startsWith('reference-')).id,
                prompt.evidence.find((e: any) => e.id.startsWith('actual-')).id],
              reason: 'Explicit local protocol score, not real model fidelity' })) } : {}) };
          const reply = JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }],
            usage: { total_tokens: 2 } });
          perceptions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
          res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
        }
        const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) }; wires.push(wire);
        const previous = () => text(body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === lastCall)?.content);
        const report = JSON.stringify(body.messages).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
        let call: [string, any] | undefined;
        if (!report) {
          turn++;
          switch (turn) {
            case 1: call = ['load_capabilities', { groups: ['game', 'perception', ...(checkDependency ? ['project'] : [])] }]; break;
            case 2: call = ['run_browser_playtest', { goal: 'Record diagnostic stages through trusted input',
              maxDurationSeconds: 30, audioSampleSeconds: 0, viewport: { width: 320, height: 240 },
              actionRules: [{ when: [{ field: 'presses', op: 'lte', value: 1 }], actionId: 'advance' }],
              captureTargets: [{ id: 'combat', all: [{ field: 'phase', op: 'eq', value: 'battle' }] }],
              stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'result' }] },
              assertions: [{ field: 'presses', op: 'eq', value: 2 }] }]; break;
            case 3:
              assert.match(previous(), /passed/);
              playId = local.store.list<any>('playtest', owner)[0].id;
              call = ['analyze_reference', { referenceId: reference.id, purpose: 'vision' }]; break;
            case 4: call = ['get_perception_result', { jobId: local.references.get(owner, reference.id).analyses![0].jobId,
              waitSeconds: 25 }]; break;
            case 5: call = ['evaluate_game_visuals', { referenceId: reference.id, playtestId: playId,
              pairs: [{ referenceFrameId: reference.frames[0].id, actualCaptureId: 'target:combat' }] }]; break;
            case 6:
              comparisonId = local.store.list<any>('visual-comparison', owner)[0].jobId;
              call = ['get_perception_result', { jobId: comparisonId, waitSeconds: 25 }]; break;
            case 7:
              baselineGlobalEvidence = structuredClone(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence);
              call = ['update_plan', { steps: [{ ...step('frames', comparisonId), status: 'in_progress' }] }]; break;
            case 8:
              assert(!previous().includes('"error"'), previous());
              saved = local.workflows.view(owner, session.id).plan!;
              call = ['update_plan', { steps: [step('frames', comparisonId)] }]; break;
            case 9:
              assert(!previous().includes('"error"'), previous());
              framesDone = local.workflows.view(owner, session.id).plan!;
              assert.equal(framesDone.steps[0].completion!.evidence[0].assessment!.scope, 'sampled-frames');
              call = checkFreshness || checkDependency
                ? ['evaluate_game_visuals', { referenceId: reference.id, playtestId: playId }]
                : ['update_plan', { steps: [step('whole-game', comparisonId)] }]; break;
            case 10:
              if (checkFreshness || checkDependency) {
                scoreId = local.store.list<any>('visual-assessment', owner)[0].jobId;
                call = ['get_perception_result', { jobId: scoreId, waitSeconds: 25 }]; break;
              }
              assert.match(previous(), /范围、参考、评分/);
              assert.deepEqual(local.workflows.view(owner, session.id).plan, framesDone!);
              refusals.push({ name: 'frame-cannot-complete-whole-game', message: previous() });
              call = ['update_plan', { steps: [{ ...step('frames', comparisonId),
                target: { ...step('frames', comparisonId).target, sourceVersion: sha('old-source') } }] }]; break;
            case 11:
              if (checkDependency) {
                call = ['read_file', { path: 'index.html', offset: 0, limit: 4000 }]; break;
              }
              if (checkFreshness) {
                call = proposeCurrent(turn, 'initial-gate', { steps: [step('whole-game', scoreId, 60)] }); break;
              }
              assert.match(previous(), /范围、参考、评分/);
              assert.deepEqual(local.workflows.view(owner, session.id).plan, framesDone!);
              refusals.push({ name: 'source-pin', message: previous() });
              call = ['evaluate_game_visuals', { referenceId: reference.id, playtestId: playId }]; break;
            case 12:
              if (checkDependency) {
                assert(previous().includes('Unbilled phase evidence fixture'), previous());
                call = ['update_plan', { steps: [step('whole-game', scoreId, 60), editStep()] }]; break;
              }
              if (checkFreshness) {
                assert(!previous().includes('"error"'), previous()); sealCurrent();
                gatePlan = structuredClone(local.workflows.view(owner, session.id).plan!);
                finalPlan = gatePlan;
                freshness.original = structuredClone(api.store.get<any>('perception-job', scoreId, owner)!);
                api.store.put('perception-job', owner, { ...freshness.original, status: 'failed', error: 'Fixture original failed' });
                call = proposeCurrent(turn, 'same-original-failed',
                  { steps: [{ ...step('whole-game', scoreId, 60), text: '不同措辞，同一原评分任务' }] }); break;
              }
              scoreId = local.store.list<any>('visual-assessment', owner)[0].jobId;
              call = ['get_perception_result', { jobId: scoreId, waitSeconds: 25 }]; break;
            case 13:
              if (checkDependency) {
                assert(!previous().includes('"error"'), previous());
                gatePlan = structuredClone(local.workflows.view(owner, session.id).plan!);
                finalPlan = gatePlan;
                dependency.original = structuredClone(api.store.get<any>('perception-job', scoreId, owner)!);
                assert.equal(body.tool_choice, 'required');
                assert.deepEqual(body.tools.map((t: any) => t.function.name).toSorted(), ['edit_file', 'record_progress']);
                if (dependencyScenario === '1')
                  api.store.put('perception-job', owner, { ...dependency.original,
                    status: 'failed', error: 'Fixture original failed after execution projection' });
                if (['low-score', 'output-change'].includes(dependencyScenario)) {
                  const result = dependencyScenario === 'low-score'
                    ? { ...dependency.original.result, scores: dependency.original.result.scores.map((s: any) =>
                      ({ ...s, band: 'partial', score: 40 })) }
                    : { ...dependency.original.result, summary: 'Changed original after projection; still diagnostic only' };
                  api.store.put('perception-job', owner, { ...dependency.original, result,
                    outputSha256: sha(JSON.stringify(result)),
                    ...(dependencyScenario === 'low-score' ? { visualScore: 40 } : {}) });
                }
                dependency.transitions.push({ turn, stage: 'after-projection', effectStart: effects.length,
                  beforePlan: gatePlan, original: structuredClone(api.store.get('perception-job', scoreId, owner)) });
                call = ['edit_file', { oldText: 'Unbilled phase evidence fixture', newText: 'Dependency released incorrectly' }];
                break;
              }
              if (checkFreshness) {
                assert.match(previous(), /未完成|不符/); sealCurrent();
                assert.deepEqual(local.workflows.view(owner, session.id).plan, gatePlan!);
                const result = { ...freshness.original.result,
                  scores: freshness.original.result.scores.map((score: any) => ({ ...score, band: 'partial', score: 40 })) };
                api.store.put('perception-job', owner, { ...freshness.original, result,
                  visualScore: 40, outputSha256: sha(JSON.stringify(result)) });
                call = proposeCurrent(turn, 'same-original-below-gate',
                  { steps: [step('whole-game', scoreId, 60)] }); break;
              }
              call = ['update_plan', { steps: [step('whole-game', scoreId)] }]; break;
            case 14:
              if (checkDependency) {
                const transition = dependency.transitions.at(-1);
                transition.effectEnd = effects.length; transition.response = previous();
                transition.afterPlan = structuredClone(local.workflows.view(owner, session.id).plan);
                if (dependencyScenario === 'unchanged') {
                  assert(!previous().includes('"error"'), previous());
                  assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'),
                    html.replace('Unbilled phase evidence fixture', 'Dependency released incorrectly'));
                  assert.deepEqual(transition.afterPlan, gatePlan!);
                  break;
                }
                assert.match(previous(), /执行前.*校准失败|前置.*校准失败/);
                assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), html);
                assert.deepEqual(transition.afterPlan, gatePlan!);
                assert.equal(body.tool_choice, undefined);
                call = ['edit_file', { path: 'index.html', expectedSha256: sha(html),
                  oldText: 'Unbilled phase evidence fixture', newText: 'Broad tool bypassed dependency' }];
                break;
              }
              if (checkFreshness) {
                assert.match(previous(), /范围、参考、评分/); sealCurrent();
                assert.deepEqual(local.workflows.view(owner, session.id).plan, gatePlan!);
                const result = { ...freshness.original.result, summary: 'Changed original diagnostic output; still no full fidelity proof' };
                freshness.changed = { ...freshness.original, result, outputSha256: sha(JSON.stringify(result)) };
                api.store.put('perception-job', owner, freshness.changed);
                call = proposeCurrent(turn, 'same-original-new-output',
                  { steps: [step('whole-game', scoreId, 60)] }); break;
              }
              assert(!previous().includes('"error"'), previous());
              finalPlan = local.workflows.view(owner, session.id).plan!;
              assert.equal(finalPlan.steps[0].completion!.evidence[0].assessment!.score, 62);
              assert.equal(finalPlan.steps[0].completion!.evidence[0].assessment!.wholeGameVerified, false);
              call = ['update_plan', { steps: [step('whole-game', scoreId, 90)] }]; break;
            case 15:
              if (checkDependency) {
                dependency.broadResponse = previous();
                assert.match(previous(), /执行前.*校准失败/);
                assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), html);
                assert.deepEqual(local.workflows.view(owner, session.id).plan, gatePlan!);
                break;
              }
              if (checkFreshness) {
                assert(!previous().includes('"error"'), previous()); sealCurrent();
                changedPlan = structuredClone(local.workflows.view(owner, session.id).plan!);
                assert.notEqual(changedPlan.steps[0].completion!.evidence[0].assessment!.receiptSha256,
                  gatePlan!.steps[0].completion!.evidence[0].assessment!.receiptSha256);
                assert.equal(changedPlan.steps[0].completion!.sourceVersion, gatePlan!.steps[0].completion!.sourceVersion);
                call = proposeCurrent(turn, 'same-original-unchanged-output',
                  { steps: [{ ...step('whole-game', scoreId, 60), text: '修复试玩回读只负责解释' }] }); break;
              }
              assert.match(previous(), /范围、参考、评分/);
              assert.deepEqual(local.workflows.view(owner, session.id).plan, finalPlan!);
              refusals.push({ name: 'original-low-score', message: previous() });
              await supplemental();
              break;
            case 16:
              assert(checkFreshness); assert(!previous().includes('"error"'), previous()); sealCurrent();
              assert.deepEqual(local.workflows.view(owner, session.id).plan!.steps[0].completion,
                changedPlan!.steps[0].completion);
              break;
            default: throw Error('Unexpected additional ordinary Main request');
          }
        }
        // Game and perception tools are now dispatched through the loaded capability.
        if (call && ['run_browser_playtest', 'analyze_reference', 'evaluate_game_visuals',
          'inspect_playtest_capture', 'get_perception_result', 'list_references'].includes(call[0]) &&
          !body.tools.some((t: any) => t.function.name === call![0]))
          call = ['invoke_capability', { tool: call[0], arguments: call[1] }];
        if (call) assert(body.tools.some((t: any) => t.function.name === call![0]), call[0]);
        const content = '原观察、范围和低分保持原样；完整游戏目标继续验证。';
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: lastCall = 'phase-' + turn,
          type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content: report ? JSON.stringify({ summary: content }) : content };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n';
        wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.replySha256 = sha(wire.reply);
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
      } catch (error) {
        errors.push((error as Error).stack || String(error));
        if (!res.headersSent) res.writeHead(500); res.end('{}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-phase-calibration',
      arkBase: `http://127.0.0.1:${(upstream.address() as any).port}/api/v3` });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    api.app.addHook('onSend', async (req, reply, payload) => {
      if (req.url.startsWith('/api/perception')) effects.push({ method: req.method, url: req.url,
        status: reply.statusCode, request: req.body, response: typeof payload === 'string' ? payload : undefined });
      return payload;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; token = login.token; const headers = { authorization: 'Bearer ' + login.token };
      await local.app.inject({ url: '/local/bootstrap', headers });
      project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Unbilled assessment calibration', engine: 'Web' } })).json();
      await writeFile(join(project.root, 'index.html'), html);
      reference = await local.references.upload(owner, project.id, 'original.mp4', 'video/mp4',
        (async function* () { yield await readFile(join(root, 'original.mp4')); })());
      reference = await local.references.wait(owner, reference.id); assert.equal(reference.status, 'ready');
      session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json();
      const goal = local.workflows.create(owner, session.id, project.id, '持续验证完整游戏目标', 'ark', { evidencePolicy: 'artifact' });
      const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: { mode: 'ark', workMode: 'goal', goalIntent: 'continue', expertTeamChoice: 'game-development', referenceIds: [reference.id], prompt: '继续' } });
      assert.equal(started.statusCode, 200, started.body); run = started.json();
      const deadline = Date.now() + 75000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
        await delay(25);
      run = local.store.get<Run>('run', run.id, owner)!;
      assert.deepEqual(errors, []); assert.equal(run.status, 'completed', run.error);
      assert.equal(turn, checkDependency && dependencyScenario === 'unchanged' ? 14 : checkFreshness ? 16 : 15);
      assert.equal(api.store.list('generation', owner).length, 0);
      assert.equal(effects.filter(e => e.method === 'POST').length, 3);
      assert.equal(local.playtests.get(owner, playId).inputActions, 2);
      assert.equal(local.workflows.goal(owner, session.id)!.status, 'active');
      if (dependencyScenario !== 'unchanged')
        assert.deepEqual(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence, baselineGlobalEvidence);
      else assert(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence.every((e: any) =>
        (baselineGlobalEvidence as any[]).some(old => old.kind === e.kind && old.ref === e.ref)));
      assert.equal(local.store.list('goal-completion-candidate', owner).length, 0);
      assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), dependencyScenario === 'unchanged'
        ? html.replace('Unbilled phase evidence fixture', 'Dependency released incorrectly') : html);
      passed = true;
    } finally {
      const records = Object.fromEntries(['agent-plan', 'agent-goal', 'trace-event', 'trace-head', 'trace-payload',
        'tool-detail', 'tool-payload', 'visual-assessment', 'visual-assessment-intent', 'visual-comparison',
        'visual-comparison-intent', 'playtest', 'goal-checkpoint', 'goal-completion-candidate', 'goal-execution-focus', 'run']
        .map(kind => [kind, local.store.list(kind, owner)]));
      const apiRecords = Object.fromEntries(['perception-job', 'generation'].map(kind => [kind, api.store.list(kind, owner)]));
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      const sourceAtEnd = await sources(), evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({ protocol: checkDependency ? 'native-plan-dependency-freshness-v1'
        : checkFreshness ? 'native-plan-original-freshness-v1' : 'native-plan-assessment-v1',
        runtime, root, owner, sessionId: session?.id,
        project, run, reference, wires, gatewayWires, perceptions, effects, errors, refusals, records,
        saved: saved!, framesDone: framesDone!, finalPlan: finalPlan!, baselineGlobalEvidence, sourceAtStart, sourceAtEnd, passed,
        ...(checkFreshness ? { freshness, gatePlan: gatePlan!, changedPlan: changedPlan!, apiRecords } : {}),
        ...(checkDependency ? { dependency, gatePlan: gatePlan!, apiRecords } : {}),
        fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false }, null, 2),
      { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, runtime, passed, requests: wires.length, errors }));
      assert.deepEqual(sourceAtStart, sourceAtEnd);
    }
  });
