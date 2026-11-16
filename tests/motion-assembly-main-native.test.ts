import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { readNativeReferenceCrop } from '../apps/agent/reference-frame-tools.ts';
import type { AgentPlan, GenerationJob, Run, ToolDetail, PlaytestJob } from '../packages/shared/types.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { gameMediaInventory } from '../apps/agent/game-media-inventory.ts';
import { gameAssetGodotMotionWiring } from '../apps/agent/game-asset-handoff-focus.ts';
import { readCurrentGodotMotionEntry } from '../apps/agent/game-godot-motion-assembly.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { overlaps } from '../apps/agent/resource-leases.ts';
import type { SubagentSourceDeliveryContext } from '../apps/agent/subagent-source-delivery-context.ts';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const boundarySourcePaths = [
  'apps/agent/main-request-execution-candidates.ts', 'apps/agent/main-request-preparation.ts',
  'apps/agent/main-request-playtest-observation.ts', 'apps/agent/playtest-rendering-context.ts',
  'apps/agent/playtest-audio-recipe.ts', 'apps/agent/playtest-motion-wiring.ts',
  'scripts/audit-main-playtest-observation.mts',
  'apps/agent/game-asset-handoff-focus.ts', 'apps/agent/server.ts', 'apps/agent/game-media-inventory.ts',
  'apps/agent/subagent-source-delivery-context.ts', 'apps/agent/game-asset-handoff-tool.ts',
  'apps/agent/game-asset-handoff-format.ts', 'apps/agent/main-preflight-focus.ts',
  'apps/agent/media-tools.ts', 'apps/agent/game-asset-tools.ts', 'apps/agent/game-animation-runtime.ts',
  'apps/agent/goal-execution-focus.ts', 'apps/agent/model-request-budget.ts', 'apps/agent/sandbox.ts',
  'apps/agent/file-worker.ts', 'apps/agent/collaboration.ts', 'apps/agent/tool-context.ts',
  'tests/motion-assembly-main-native.test.ts', 'tests/native-gateway-capture.ts',
  'apps/agent/game-godot-motion-assembly.ts', 'apps/agent/godot-integration.ts',
  'apps/agent/godot-integration-context.ts', 'apps/agent/playtests.ts', 'apps/agent/game-godot-animation.ts',
  'apps/agent/subagent-changes.ts', 'apps/agent/projects.ts', 'apps/agent/resource-leases.ts',
  'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
];
const boundarySources = () => Promise.all(boundarySourcePaths.map(async path => ({
  path, sha256: hash(await readFile(path)),
})));
const text = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => text(p.text)).join('\n') : JSON.stringify(v);
function reply(res: ServerResponse, id: string, call?: [string, object], content = '原生计划与安装已记录；完整游戏及影音保真尚未验收。') {
  const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
    function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: 'assistant', content };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end('data: ' + JSON.stringify({ id: 'unpaid-native-motion-plan', choices: [{ index: 0, delta,
    finish_reason: null }] }) + '\n\ndata: ' + JSON.stringify({ id: 'unpaid-native-motion-plan',
    choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }) + '\n\ndata: [DONE]\n\n');
}

// Synthetic completed image/video backend candidates are explicit input
// fixtures. Native reference decoding/export, PNG inspection, paired vision
// submission, two child handoffs, imports, transparent extraction, real browser
// input/resource observation, automatic final-wire plan claim, update_plan and
// following installation are real. Never seed a motion plan or its claim.
for (const boundary of ['three', 'web', 'wrong-key', 'reference-change', 'entry-lease', 'mixed-batch', 'godot'] as const) {
  test('ordinary Main automatically plans scoped motion: ' + boundary,
    { skip: process.platform !== 'darwin', timeout: 120000 }, async t => {
    const dir = await realpath(await mkdtemp('/tmp/lm-native-motion-assembly-'));
    const runtime = await loadReferenceRuntime(process.env.LIGHTMAO_MOTION_ASSEMBLY_NATIVE_RUNTIME_ROOT,
      process.env.LIGHTMAO_MOTION_ASSEMBLY_NATIVE_RUNTIME_SHA256);
    const mixedBatch = boundary === 'mixed-batch';
    const nativeGodot = boundary === 'godot';
    const engine = nativeGodot ? 'Godot' : boundary === 'web' || mixedBatch ? 'Web' : 'Three.js';
    const sourceFiles = runtime.identity.mode === 'working-tree' ? await boundarySources() : undefined;
    let api: Awaited<ReturnType<typeof runtime.createApi>> | undefined;
    let local: Awaited<ReturnType<typeof runtime.createLocalAgent>> | undefined;
    let executor: IsolatedExecutor | undefined;
    let owner = '', projectId = '', sessionId = '', projectRoot = '', taskId = '', reference: any;
    let phase = 'parent', n = 0, childN = 0, exported: any, image: GenerationJob, video: GenerationJob;
    let prepared: any, installed: any, proposed: any, reviewId = '', playtest: PlaytestJob;
    let godotEditStage = 0, nativeAfter: PlaytestJob | undefined, nativePixels: any;
    let godotEntryRequested = false;
    let godotWired = '';
    let godotStage: 'admit' | 'resume' | 'repeat' = 'admit';
    let godotResume: any, pausedPlan: AgentPlan | undefined, resumedPlan: AgentPlan | undefined;
    let repeatPendingPlan: AgentPlan | undefined, finalPlan: AgentPlan | undefined;
    let godotBoundarySource: EngineSnapshot | undefined, godotDelivery: SubagentSourceDeliveryContext | undefined;
    let repeatRestored = false;
    const godotBoundaries: { boundary: string; work: boolean; resume: boolean; source?: EngineSnapshot }[] = [];
    let originalPlan: AgentPlan, admittedPlan: AgentPlan | undefined;
    const runIds: string[] = [], errors: string[] = [], upstreamBodies: any[] = [], perceptionBodies: any[] = [];
    const decisionBodies: any[] = [];
    let gatewayBodies: ReturnType<typeof captureNativeGatewayBodies> = [];
    const source = `let counter=0;const out=document.querySelector('[data-lightmao-playtest]');
function publish(){out.textContent=JSON.stringify({state:{counter},actions:[{id:'advance',label:'Advance',key:'SPACE'}]});}
window.addEventListener('keydown',e=>{if(e.code==='Space'){counter++;publish();}});publish();
export const fixtureOnly=true;
`;
    const godotSource = `extends Node2D
var counter := 0
func _input(event):
\tif event is InputEventKey and event.pressed and event.keycode == KEY_SPACE:
\t\tcounter += 1
func lightmao_observe():
\treturn {"counter":counter}
func lightmao_actions():
\treturn [{"id":"advance","key":"SPACE","frames":2}]
`;
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
        if (body.questions) {
          assert(nativeGodot, 'Only the Godot branch uses the native decision protocol');
          decisionBodies.push({ body: raw, sha256: hash(raw) });
          const active = body.state.game_state.counter > 0;
          const answers = Object.fromEntries(Object.entries(body.questions).map(([id, question]: [string, any]) => {
            const keys = Object.keys(question.criteria);
            const choice = id === 'operation' ? active ? 'WAIT' : 'PRESS_KEY'
              : keys.includes(active ? 'godot-host:wait' : 'godot:advance')
                ? active ? 'godot-host:wait' : 'godot:advance' : keys[0];
            return [id, { type: 'choice', choice, confidence: 1,
              probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 1 : 0])) }];
          }));
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            model: 'explicit-unpaid-godot-decision-fixture', answers,
            usage: { input_tokens: 20, output_tokens: 10 },
          }));
          return;
        }
        if (body.stream !== true) {
          assert(body.messages.some((m: any) => Array.isArray(m.content) &&
            m.content.some((p: any) => p.type === 'image_url')), 'Only actual paired image perception is expected');
          perceptionBodies.push({ body: raw, bytes: Buffer.byteLength(raw), sha256: hash(raw) });
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            choices: [{ message: { content: JSON.stringify({
              summary: 'The synthetic red foreground is visible against the original region.',
              observations: [], unknowns: ['This fixture does not establish game fidelity.'],
            }) } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }));
          return;
        }
        const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
        const child = system.includes('你是 LightMao 的独立子 Agent');
        upstreamBodies.push({ phase: child ? 'child' : phase, body: raw, bytes: Buffer.byteLength(raw), sha256: hash(raw) });
        if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
          reply(res, 'report', undefined, JSON.stringify({ summary: '原生接线计划检查完成；完整目标未验收。' }));
          return;
        }
        const choice = typeof body.tool_choice === 'object' ? body.tool_choice.function?.name : undefined;
        const has = (name: string) => body.tools.some((tool: any) => tool.function.name === name);
        if (child) {
          const task = local!.collaboration.get(owner, projectId, taskId);
          if (!childN) {
            for (const job of [image, video]) api!.store.put('generation', owner, {
              ...job, ownerId: owner, sessionId: task.id,
              requestId: (task.runtimeAttempt?.id || task.id) + ':synthetic-' + job.kind,
            });
          }
          const c = ++childN;
          if (c === 1) reply(res, 'child-pixels', ['inspect_game_asset_pixels', {
            jobId: image.id, layerZIndex: 1, usage: 'tiles', names: ['red-foreground'],
          }]);
          else if (c === 2) reply(res, 'child-pair', ['analyze_attachment', {
            assetId: image.layers![1].asset.id, referenceAssetId: exported.asset.id,
            question: 'Compare the actual red layer against its original native frame region.',
          }]);
          else if (c === 3) {
            const pair = result('child-pair');
            reviewId = pair.id;
            assert(reviewId, JSON.stringify(pair));
            reply(res, 'child-review', ['get_perception_result', { jobId: reviewId, waitSeconds: 10 }]);
          } else if (c === 4) reply(res, 'child-anchor', ['write_game_asset_handoff', {
            pack: mixedBatch ? 'anchor-motion' : 'anchor',
            entries: [{ imageJobId: image.id, reviewJobId: reviewId },
              ...(mixedBatch ? [{ videoJobId: video.id }] : [])],
          }]);
          else if (c === 5 && !mixedBatch) reply(res, 'child-motion', ['write_game_asset_handoff', {
            pack: 'motion', entries: [{ videoJobId: video.id }],
          }]);
          else { assert(c <= 6); reply(res, 'child-done'); }
          return;
        }
        if ((!has('export_reference_frame') && phase === 'parent' && n === 1) ||
            (!has('prepare_game_asset') && ['anchor-import', 'media', 'extract'].includes(phase) && n === 0 &&
              !['import_generated_asset', 'prepare_game_asset'].includes(choice ?? ''))) {
          reply(res, 'load-' + phase, ['load_capabilities', { groups: ['image', 'video', 'perception'] }]);
          return;
        }
        const count = ++n;
        if (phase === 'parent') {
          if (count === 1) reply(res, 'parent-plan', ['update_plan', { steps: [{
            id: 'whole-game-validation', text: '核验实际输入、生成素材、连续动作与完整同步音频',
            status: 'in_progress', acceptance: '保持完整原目标，技术素材安装不授予验收',
          }] }]);
          else if (count === 2) reply(res, 'native-reference', ['export_reference_frame', {
            referenceId: reference.id, frameId: reference.frames[0].id, resolution: 'native',
          }]);
          else { assert(count === 3); exported = result('native-reference'); reply(res, 'parent-done'); }
        } else if (['anchor-import', 'media', 'extract'].includes(phase)) {
          if (count === 1 && phase !== 'extract') {
            assert.equal(choice, 'import_generated_asset');
            const focus = system.split('\n').map((line: string) => {
              try { return JSON.parse(line); } catch { return undefined; }
            }).find((v: any) => v?.protocol === 'LIGHTMAO_GAME_ASSET_HANDOFF_FOCUS_V4');
            if (mixedBatch) {
              assert(focus, 'Mixed batch import must use its actual sealed candidates');
              if (phase === 'anchor-import') {
                assert.equal(focus.candidates.length, 2);
                assert.deepEqual(new Set(focus.candidates.map((v: any) => v.jobId)), new Set([image.id, video.id]));
              } else {
                assert.equal(focus.candidates.length, 1);
                assert.equal(focus.candidates[0].jobId, video.id);
                assert.equal(focus.batchContinuation?.presentCandidateCount, 1);
              }
            }
            reply(res, phase === 'anchor-import' ? 'import-anchor' : 'import-video',
              ['import_generated_asset', mixedBatch && phase === 'anchor-import'
                ? { assetId: image.layers![1].asset.id } : {}]);
          } else if (count === 1) {
            assert.equal(choice, 'prepare_game_asset');
            reply(res, 'native-extraction', ['prepare_game_asset', { fps: 4, keyColor: '#00ff00' }]);
          } else {
            assert(count === 2);
            if (phase === 'extract') {
              prepared = result('native-extraction');
              assert(prepared.technicalPassed); assert.equal(prepared.frameCount, 4);
            }
            reply(res, phase + '-done');
          }
        } else {
          assert.equal(phase, 'plan');
          const focus = system.split('\n').map((line: string) => { try { return JSON.parse(line); } catch { return undefined; } })
            .find((v: any) => v?.protocol === 'LIGHTMAO_GAME_ASSET_MOTION_ASSEMBLY_V2');
          if (nativeGodot) {
            if (!proposed && !focus) {
              if (choice === 'update_plan' && body.tools.length === 1) {
                assert.equal(count, 1);
                reply(res, 'godot-window-refresh', ['update_plan', { steps: [{
                  id: 'native-entry-check', text: '检查当前Godot入口引用及原生试玩版本，保留整局验证',
                  status: 'in_progress', acceptance: '当前静态入口及真实输入只提供规划锚点',
                }, ...originalPlan.steps.map(step => ({ ...step, status: 'pending' }))] }]);
                return;
              }
              assert(!godotEntryRequested); godotEntryRequested = true;
              assert(has('inspect_godot_integration'));
              reply(res, 'godot-entry', ['inspect_godot_integration', {}]); return;
            }
            if (!proposed) {
              assert.equal(choice, 'update_plan'); assert(focus);
              assert.equal(focus.engine, 'Godot'); assert.equal(focus.playtestId, playtest.id);
              assert.equal(focus.motion.godot.engineJobId, playtest.engineJobId);
              assert.equal(focus.motion.godot.runtimeConsumption, 'unknown');
              assert.equal(focus.motion.godot.helper.path, prepared.outputDir + '/godot-import.gd');
              assert.equal(focus.motion.referenceAnchor.referenceAssetId, exported.asset.id);
              assert.deepEqual(focus.entryPaths, ['main.gd']);
              assert(focus.instruction.includes('update_animation'));
              assert(focus.instruction.includes('完整同步音频'));
              assert(focus.steps[0].acceptance.includes('MovieWriter'));
              assert.equal(focus.grantsAcceptance, false); assert.equal(focus.grantsPermissions, false);
              const claims = local!.store.list<any>('game-asset-motion-plan', owner);
              assert.equal(claims.length, 1); assert.equal(claims[0].runId, runIds.at(-1));
              proposed = focus;
              reply(res, 'automatic-plan', ['update_plan', { assemblyPlanKey: focus.key }]); return;
            }
            assert.equal(detail('automatic-plan').isError, false);
            admittedPlan ??= local!.workflows.view(owner, sessionId).plan!;
            assert.deepEqual(admittedPlan.steps, proposed.steps);
            assert(!system.includes('LIGHTMAO_GAME_ASSET_MOTION_RUNTIME_V1'));
            const work = system.split('\n').map((line: string) => { try { return JSON.parse(line); } catch { return undefined; } })
              .find((v: any) => v?.protocol === 'LIGHTMAO_GAME_GODOT_MOTION_WIRING_V1');
            assert(work, 'The ordinary Main must receive native wiring guidance after saving the plan');
            assert.equal(work.helper.sha256, focus?.motion.godot.helper.sha256 ?? proposed.motion.godot.helper.sha256);
            assert.equal(work.manifest.sha256, prepared.manifestSha256);
            if (godotStage === 'admit') {
              reply(res, 'godot-admitted-before-wiring'); return;
            }
            if (godotStage === 'resume') {
              if (!godotResume) {
                assert.equal(work.stepStatus, 'pending');
                assert.equal(work.nativeEntry.runtimeConsumption, 'unknown');
                assert.equal(work.nativeEntry.engineJobId, playtest.engineJobId);
                assert.equal(choice, 'update_plan');
                assert.deepEqual(body.tools.map((tool: any) => tool.function.name), ['update_plan']);
                assert(work.assemblyPlanKey);
                const claim = local!.store.get<any>('game-asset-handoff-focus', work.assemblyPlanKey, owner);
                assert.equal(claim.runId, runIds.at(-1));
                godotResume = work;
                reply(res, 'godot-resume-plan', ['update_plan', { assemblyPlanKey: work.assemblyPlanKey }]);
              } else {
                assert.equal(detail('godot-resume-plan').isError, false);
                resumedPlan = local!.workflows.view(owner, sessionId).plan!;
                assert.equal(resumedPlan.steps[0].id, admittedPlan.steps[0].id);
                assert.equal(resumedPlan.steps[0].status, 'in_progress');
                assert.equal(work.assemblyPlanKey, undefined);
                reply(res, 'godot-resumed-before-wiring');
              }
              return;
            }
            if (!repeatRestored) {
              assert.equal(work.stepStatus, 'pending');
              assert.equal(work.assemblyPlanKey, undefined, 'An unchanged target/helper cannot claim another native resume');
              assert.equal(work.sourceVersion, godotResume.sourceVersion);
              assert(has('update_plan'), 'The ordinary model may still choose the pending step itself');
              repeatRestored = true;
              reply(res, 'godot-model-select-step', ['update_plan', { steps: repeatPendingPlan!.steps.map((step, i) =>
                ({ ...step, status: i === 0 ? 'in_progress' : 'pending' })) }]);
              return;
            }
            assert.equal(detail('godot-model-select-step').isError, false);
            finalPlan ??= local!.workflows.view(owner, sessionId).plan!;
            const executionFocus = system.split('\n').map((line: string) => {
              try { return JSON.parse(line); } catch { return undefined; }
            }).find((v: any) => v?.protocol === 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1');
            if (executionFocus?.read) {
              const read = executionFocus.read;
              assert([prepared.manifestPath, 'main.gd'].includes(read.path));
              const id = read.path === 'main.gd' ? 'godot-main-read' : 'godot-manifest-read';
              reply(res, id + (read.offset ? '-' + read.offset : ''), ['read_file', {}]); return;
            }
            const currentDetails = local!.store.list<ToolDetail>('tool-detail', owner);
            if (!currentDetails.some(d => d.toolCallId === 'godot-main-read' && !d.isError)) {
              reply(res, 'godot-main-read', ['read_file', { path: 'main.gd' }]); return;
            }
            if (!currentDetails.some(d => d.toolCallId === 'godot-manifest-read' && !d.isError)) {
              reply(res, 'godot-manifest-read', ['read_file', { path: prepared.manifestPath }]); return;
            }
            const stage = godotEditStage++;
            if (stage === 0) {
              assert.equal(detail('godot-main-read').isError, false);
              assert.equal(detail('godot-manifest-read').isError, false);
              godotWired = `extends Node2D
var counter := 0
var elapsed := 0.0
var selected := -1
var sprite: AnimatedSprite2D
var loader: Node
func _ready():
\tloader = load("res://${work.helper.path}").new()
\tadd_child(loader)
\tsprite = AnimatedSprite2D.new()
\tsprite.position = Vector2(160,120)
\tadd_child(sprite)
\tassert(loader.load_animation(sprite,"res://${work.manifest.path}",false))
func _input(event):
\tif event is InputEventKey and event.pressed and event.keycode == KEY_SPACE:
\t\tcounter += 1
\t\telapsed = 0.0
func _process(delta):
\tif counter > 0:
\t\telapsed += delta * 1000.0
\t\tselected = loader.update_animation(sprite,elapsed,900.0,false)
func lightmao_observe():
\treturn {"counter":counter,"selected":selected,"visible":sprite.visible,"elapsed":elapsed}
func lightmao_actions():
\treturn [{"id":"advance","key":"SPACE","frames":2}]
`;
              reply(res, 'godot-event-edit', ['edit_file', {
                path: 'main.gd', oldText: godotSource, newText: godotWired, expectedSha256: hash(godotSource),
              }]);
            } else if (stage === 1) {
              assert.equal(detail('godot-event-edit').isError, false);
              reply(res, 'godot-entry-after', ['inspect_godot_integration', {}]);
            } else { assert.equal(stage, 2); reply(res, 'godot-wiring-done'); }
            return;
          }
          if (['reference-change', 'entry-lease'].includes(boundary)) {
            assert.equal(count, 1); assert.equal(focus, undefined);
            assert.equal(local!.store.list('game-asset-motion-plan', owner).length, 0);
            reply(res, 'inadmissible-plan-done'); return;
          }
          if (count === 1) {
            assert(focus, 'Automatic assembly guidance must reach the actual model request');
            assert.equal(choice, 'update_plan'); assert.deepEqual(body.tools.map((tool: any) => tool.function.name), ['update_plan']);
            assert.equal(focus.engine, engine); assert.equal(focus.motion.sameSource, true);
            assert.equal(focus.motion.referenceAnchor.referenceAssetId, exported.asset.id);
            assert.equal(focus.motion.referenceAnchor.referenceSha256, exported.asset.sha256);
            assert.equal(focus.motion.referenceAnchor.referenceId, reference.id);
            assert.deepEqual(focus.motion.referenceAnchor.placement.drawRect, [6, 6, 8, 18]);
            assert.equal(focus.playtestId, playtest.id); assert.deepEqual(focus.entryPaths, ['src/game.js']);
            assert.equal(focus.steps[0].editTarget.contextPaths[0], prepared.manifestPath);
            assert.equal(focus.grantsAcceptance, false); assert.equal(focus.grantsPermissions, false);
            assert(focus.instruction.includes('完整同步音频'));
            if (engine === 'Three.js') {
              assert(focus.instruction.includes('three-runtime')); assert(!focus.instruction.includes('canvas-runtime'));
              assert(focus.instruction.includes('不能直接当世界坐标')); assert(focus.instruction.includes('连续录像'));
              assert(focus.steps[0].acceptance.includes('WebGL'));
            } else {
              assert(focus.instruction.includes('canvas-runtime')); assert(focus.instruction.includes('motionProbe'));
              assert(!focus.instruction.includes('three-runtime'));
            }
            const claims = local!.store.list<any>('game-asset-motion-plan', owner);
            assert.equal(claims.length, 1, 'The real final-wire host must atomically claim the proposed step');
            assert.equal(claims[0].runId, runIds.at(-1)); proposed = focus;
            reply(res, 'automatic-plan', ['update_plan', {
              assemblyPlanKey: boundary === 'wrong-key' ? '0'.repeat(64) : focus.key,
            }]);
          } else if (boundary === 'wrong-key') {
            assert(count === 2); assert(detail('automatic-plan').isError);
            assert(body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'automatic-plan' &&
              text(m.content).includes('[工具失败]')));
            assert.deepEqual(local!.workflows.view(owner, sessionId).plan, originalPlan);
            assert(!system.includes('LIGHTMAO_GAME_ASSET_MOTION_RUNTIME_V1')); reply(res, 'wrong-plan-done');
          } else if (count === 2) {
            assert.equal(detail('automatic-plan').isError, false);
            admittedPlan = local!.workflows.view(owner, sessionId).plan!;
            assert.deepEqual(admittedPlan.steps, proposed.steps);
            assert.equal(admittedPlan.revision, originalPlan.revision + 1);
            assert.equal(choice, 'prepare_game_asset');
            assert(system.includes('LIGHTMAO_GAME_ASSET_MOTION_RUNTIME_V1'));
            assert(system.includes(engine === 'Three.js' ? 'three-runtime' : 'canvas-runtime'));
            reply(res, 'automatic-install', ['prepare_game_asset', {}]);
          } else {
            assert(count === 3); installed = result('automatic-install');
            assert(raw.includes(installed.sha256)); assert(!focus);
            assert(!system.includes('LIGHTMAO_GAME_ASSET_MOTION_RUNTIME_V1'));
            assert(raw.includes(engine === 'Three.js' ? 'loadThreeAtlas' : 'lightmao-canvas-animation-v1'));
            reply(res, 'automatic-install-done');
          }
        }
      } catch (e) {
        errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
        if (!res.headersSent) res.writeHead(500); res.end('{}');
      }
    });
    const detail = (id: string) => {
      const d = local!.store.list<ToolDetail>('tool-detail', owner).find(v => v.toolCallId === id);
      assert(d, id); return d;
    };
    const result = (id: string) => {
      const d = detail(id); assert.equal(d.isError, false, id);
      return JSON.parse(JSON.parse(local!.store.get<any>('tool-payload', d.id, owner)!.text).result.content[0].text);
    };
    t.after(async () => {
      if (local) {
        await writeFile(join(dir, 'evidence.private.json'), JSON.stringify({
          protocol: 'lightmao-native-automatic-motion-plan-v1', boundary, engine, dir, owner, projectId,
          projectRoot, sessionId, taskId, runIds, reference, exported, image, video, reviewId,
          originalPlan, proposed, admittedPlan, prepared, installed, playtest,
          nativeAfter, nativePixels, godotSource, godotWired, decisionBodies,
          godotResume, pausedPlan, resumedPlan, repeatPendingPlan, finalPlan, godotBoundaries,
          godotBoundarySource, godotDelivery,
          syntheticPlanStatusTransitions: nativeGodot,
          upstreamBodies, gatewayBodies, perceptionBodies, errors, runtime: runtime.identity,
          exitAuthentication: runtime.identity.mode === 'frozen-release'
            ? await authenticateReferenceRuntime(runtime.identity.root, runtime.identity.sha256) : undefined,
          details: local.store.list('tool-detail', owner), toolPayloads: local.store.list('tool-payload', owner),
          traces: local.store.list('trace-event', owner), traceHeads: local.store.list('trace-head', owner),
          tracePayloads: local.store.list('trace-payload', owner),
          sourceFiles, exitSourceFiles: sourceFiles ? await boundarySources() : undefined,
          goal: local.workflows.goal(owner, sessionId), syntheticBackendCandidates: true,
          seededMotionPlan: false, paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false,
        }, null, 2), { flag: 'wx', mode: 0o600 });
        console.log(JSON.stringify({ evidence: join(dir, 'evidence.private.json'), boundary }));
      }
      await local?.app.close(); await api?.app.close(); executor?.close();
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    api = await runtime.createApi({ dataDir: join(dir, 'api'), demo: true, permissionMode: 'full',
      arkKey: 'explicit-unpaid-motion-plan-fixture',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port });
    gatewayBodies = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const agentDir = join(dir, 'agent');
    local = await runtime.createLocalAgent({ dataDir: agentDir, apiUrl: api.app.listeningOrigin, tickMs: 3600000,
      ...(nativeGodot ? { godotPath: resolve('.lightmao/tools/godot/4.7.2/Godot.app') } : {}) });
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    const inject = async (url: string, payload?: object) => {
      const r = await local!.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
      assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    await inject('/local/bootstrap');
    const project = await inject('/local/projects', { name: 'Automatic scoped motion planning', engine });
    projectId = project.id; projectRoot = project.root;
    sessionId = (await inject('/local/sessions', { projectId })).id;
    await mkdir(join(projectRoot, 'src')); await writeFile(join(projectRoot, 'src/game.js'), source);
    await writeFile(join(projectRoot, 'index.html'), '<!doctype html><meta charset="utf-8"><canvas></canvas>' +
      '<script type="application/json" data-lightmao-playtest></script><script type="module" src="./src/game.js"></script>');
    if (nativeGodot) {
      await writeFile(join(projectRoot, 'main.gd'), godotSource);
      await writeFile(join(projectRoot, 'main.tscn'), '[gd_scene load_steps=2 format=3]\n' +
        '[ext_resource type="Script" path="res://main.gd" id="1"]\n' +
        '[node name="NativeMotionAssembly" type="Node2D"]\nscript=ExtResource("1")\n');
      await writeFile(join(projectRoot, 'project.godot'), '[application]\nrun/main_scene="res://main.tscn"\n' +
        '[display]\nwindow/size/viewport_width=320\nwindow/size/viewport_height=240\n' +
        '[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
      const grant = await local.engines.prepare(owner, projectId);
      await local.engines.confirm(owner, projectId, grant.grantId);
    }
    await mkdir(join(projectRoot, 'docs'));
    const contract = JSON.stringify({ entry: 'index.html',
      modules: { assets: { owner: 'assets', paths: ['handoffs/assets/'], exports: [] } } });
    await writeFile(join(projectRoot, 'docs/game-contract.json'), contract);
    executor = new IsolatedExecutor(agentDir); assert((await executor.ready()).available);
    const mediaRoot = join(dir, 'synthetic-source'); await mkdir(mediaRoot);
    const pngs: Buffer[] = [];
    for (let index = 0; index < 8; index++) {
      const data = Buffer.alloc(32 * 32 * 4);
      for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++)
        data.set(x >= 6 + index && x < 14 + index && y >= 6 && y < 24
          ? [255, 0, 0, 255] : [0, 255, 0, 255], (y * 32 + x) * 4);
      pngs.push(Buffer.from(encodePng({ width: 32, height: 32, data })));
      await writeFile(join(mediaRoot, 'frame-' + index + '.png'), pngs[index]);
    }
    const ffmpeg = await detectFfmpeg(); assert(ffmpeg);
    await runMediaProcess(executor, ffmpeg, mediaRoot, ['-v', 'error', '-framerate', '8', '-i', 'frame-%d.png',
      '-frames:v', '8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', 'motion.mp4']);
    const bytes = await readFile(join(mediaRoot, 'motion.mp4'));
    const uploaded = await local.references.upload(owner, projectId, 'synthetic-original.mp4', 'video/mp4',
      (async function* () { yield bytes; })());
    reference = await local.references.wait(owner, uploaded.id); assert.equal(reference.status, 'ready');
    const goal = local.workflows.create(owner, sessionId, projectId,
      '开发' + engine + '游戏，核验实际输入、生成素材、连续动作与完整同步音频', 'ark', { evidencePolicy: 'playtest' });
    const run = async () => {
      const started = await inject('/local/sessions/' + sessionId + '/runs',
        { prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id, referenceIds: [reference.id] });
      runIds.push(started.id);
      const deadline = Date.now() + 45000;
      while (local!.store.get<Run>('run', started.id, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
        await delay(20);
      assert.deepEqual(errors, []); const ended = local!.store.get<Run>('run', started.id, owner)!;
      assert.equal(ended.status, 'completed', ended.error); return ended;
    };
    const parent = await run(); assert(exported?.asset.id);
    const native = readNativeReferenceCrop(local.store, owner, projectId, [reference.id], exported.asset.id);
    assert(native); assert.equal(native.sha256, exported.asset.sha256);
    const base = await api.assets.upload(owner, 'synthetic-base.png', 'image/png', pngs[0]);
    const data = Buffer.alloc(8 * 18 * 4);
    for (let i = 0; i < 8 * 18; i++) data.set([255, 0, 0, 255], i * 4);
    const layer = await api.assets.upload(owner, 'synthetic-layer.png', 'image/png',
      encodePng({ width: 8, height: 18, data }));
    const asset = await api.assets.upload(owner, 'synthetic-motion.mp4', 'video/mp4', bytes);
    const at = new Date().toISOString();
    image = { id: randomUUID(), projectId, sessionId: randomUUID(), requestId: randomUUID() + ':synthetic-image',
      kind: 'image', status: 'completed', name: 'Explicit synthetic layered image', model: 'unpaid-fixture',
      asset: base, createdAt: at, updatedAt: at, sourceReferenceAssetId: exported.asset.id,
      sourceReferenceSha256: exported.asset.sha256, layers: [{ zIndex: 0, size: '32x32', asset: base },
        { zIndex: 1, size: '8x18', asset: layer, boundingBox: { absolute: [6, 6, 14, 24] } }] };
    video = { id: randomUUID(), projectId, sessionId: randomUUID(), requestId: randomUUID() + ':synthetic-video',
      kind: 'video', status: 'completed', name: 'Explicit synthetic motion', model: 'unpaid-fixture',
      asset, createdAt: at, updatedAt: at, sourceReferenceAssetId: layer.id, sourceReferenceSha256: layer.sha256 };
    local.collaboration.setPlan(owner, sessionId, projectId, { objective: goal.objective, milestones: ['Native paired handoff'],
      roles: [{ id: 'assets', name: 'Motion source', kind: 'implementer', capabilities: ['project', 'image', 'video', 'perception'],
        writePaths: ['handoffs/assets/'], deliveryContract: '先交接原片配对锚图，再交接已完成的videoJobId，保真仍待实际核验。' }] });
    const baselineRoot = join(agentDir, 'collaboration-baselines', owner, hash(projectId), 'project');
    await mkdir(join(baselineRoot, '..'), { recursive: true }); await cp(projectRoot, baselineRoot, { recursive: true });
    const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
    const delegated = await local.collaboration.delegate(owner, login.token, sessionId, projectId, parent.id, 'ark',
      { roleId: 'assets', objective: '交付动作视频和原片配对锚图', acceptance: '交付本子任务已完成的videoJobId',
        writePaths: ['handoffs/assets/'] }, 'native-motion-delegate', { orchestrationId: hash(projectId), baselineRoot,
        sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 } });
    taskId = delegated.id;
    const reported = await local.collaboration.wait(owner, projectId, taskId, 35);
    assert.deepEqual(errors, []); assert.equal(reported.status, 'reported', reported.summary);
    assert.equal(reported.changes.length, mixedBatch ? 1 : 2);
    for (phase of ['anchor-import', 'media', 'extract']) { n = 0; await run(); }
    assert(prepared);
    originalPlan = local.workflows.view(owner, sessionId).plan!;
    assert.equal(local.store.list('game-asset-motion-plan', owner).length, 0);
    const started = nativeGodot ? await local.playtests.startGodot(owner, projectId, sessionId, {
      requestId: randomUUID(), goal: 'Press real Space once to observe native entry input', visible: true,
      viewport: { width: 320, height: 240 }, maxSteps: 3, maxDurationSeconds: 30,
      assertions: [{ field: 'counter', op: 'eq', value: 1 }],
      stopWhen: { all: [{ field: 'counter', op: 'eq', value: 1 }] },
    }, login.token, async () => {}, runIds.at(-1)) : await local.playtests.start(owner, projectId, sessionId, {
      requestId: randomUUID(), entry: 'index.html',
      goal: 'Press the real Space key once to observe entry resources', maxSteps: 3, audioSampleSeconds: 0,
      actionRules: [{ when: [{ field: 'counter', op: 'eq', value: 0 }], actionId: 'advance' }],
      assertions: [{ field: 'counter', op: 'eq', value: 1 }],
      stopWhen: { all: [{ field: 'counter', op: 'eq', value: 1 }] },
    }, login.token, async () => {}, runIds.at(-1));
    playtest = await local.playtests.wait(owner, started.id);
    assert.equal(playtest.status, 'passed', playtest.error); assert.equal(playtest.inputActions, 1);
    if (nativeGodot) {
      assert.equal(playtest.rendering, 'native-window');
      assert.equal(playtest.resourceLoads, undefined); assert.equal(playtest.nativeMedia?.status, 'available');
    } else {
      assert.equal(playtest.resourceLoads!.coverage, 'observed');
      assert(!playtest.resourceLoads!.entries.some(v => v.path === prepared.manifestPath || /atlas-\d+\.png$/u.test(v.path)));
    }
    if (boundary === 'reference-change') {
      const grant = local.store.get<any>('reference-derived-asset-grant', exported.asset.id, owner)!;
      local.store.put('reference-derived-asset-grant', owner, { ...grant, manifestSha256: '0'.repeat(64) });
    }
    if (boundary === 'entry-lease') local.collaboration.leases.acquire(owner, projectId, 'independent-writer', ['src/game.js']);
    phase = 'plan'; n = 0; await run();
    if (nativeGodot) {
      // Only status changes are fixture setup, through the production plan
      // service. The original assembly step and both claims are emitted by
      // ordinary Main requests; never seed either claim or manufacture entry
      // evidence. The following resume/model choice/edit remain native calls.
      const defer = (plan: AgentPlan) => local!.workflows.plan(owner, sessionId, projectId, {
        steps: plan.steps.map((step, i) => ({ ...step, status: i === 1 ? 'in_progress' : 'pending' })),
      });
      pausedPlan = defer(admittedPlan!);
      const current = await executor.file<EngineSnapshot>(projectRoot, true, 'fingerprint_project', {});
      const task = local.collaboration.get(owner, projectId, taskId);
      const contextRunIds = new Set([...runIds, task.runtimeAttempt?.id || task.id]);
      const inventory = gameMediaInventory({ store: local.store, ownerId: owner, projectId, sessionId,
        goalId: goal.id, runIds: contextRunIds, referenceIds: [reference.id], source: current,
        jobs: api.store.list<GenerationJob>('generation', owner) });
      const changes = new SubagentChangesService({ store: local.store, executor, dataDir: agentDir,
        projects: new ProjectService(local.store, agentDir) });
      const delivery = await local.collaboration.sourceDeliveryContext(owner, projectId, sessionId, taskId, changes);
      assert.equal(delivery?.status, 'available'); assert(delivery);
      godotBoundarySource = current; godotDelivery = delivery;
      const scope = { goalId: goal.id, contractHash: goal.contractHash!, projectId, sessionId };
      const nativeInput: Parameters<typeof gameAssetGodotMotionWiring>[0] = {
        store: local.store, owner, goalId: goal.id, contractHash: goal.contractHash!, source: current,
        scope, plan: pausedPlan, inventory, deliveries: [delivery],
        tools: ['read_file', 'edit_file', 'update_plan'], canImport: () => false,
        readReference: id => readNativeReferenceCrop(local!.store, owner, projectId, [reference.id], id),
        readPrepared: inventory.scopedPreparedMotionByManifest,
        readGodotPrepared: inventory.scopedGodotMotionByManifest, readPlaytest: () => playtest,
        readGodotEntry: () => readCurrentGodotMotionEntry({
          store: local!.store, owner, source: current, scope, runIds: contextRunIds,
        }),
        canEdit: path => !local!.collaboration.leases.list(owner, projectId).some(lease => overlaps(lease.path, path)),
      };
      const check = (boundary: string, input = nativeInput, work = false, resume = false) => {
        const actual = gameAssetGodotMotionWiring(input);
        assert.equal(!!actual?.work, work, boundary); assert.equal(!!actual?.resume, resume, boundary);
        godotBoundaries.push({ boundary, work: !!actual?.work, resume: !!actual?.resume,
          ...(input.source !== nativeInput.source ? { source: input.source } : {}) });
        return actual;
      };
      const eligible = check('pending-current-native', nativeInput, true, true);
      assert.equal(eligible!.resume!.assemblyPlan.engine, 'Godot');
      assert.equal(eligible!.resume!.assemblyPlan.steps[0].id, admittedPlan!.steps[0].id);
      assert.equal(check('unclaimed-repeat-is-stable', nativeInput, true, true)!.resume!.key, eligible!.resume!.key);
      check('missing-current-entry', { ...nativeInput, readGodotEntry: () => undefined }, true);
      check('missing-native-input', { ...nativeInput, readPlaytest: () => undefined }, true);
      check('stale-native-source', { ...nativeInput, readPlaytest: () => ({ ...playtest, sourceSha256: hash('stale') }) }, true);
      check('foreign-plan', { ...nativeInput, plan: { ...pausedPlan, goalId: 'foreign' } });
      check('changed-step-definition', { ...nativeInput, plan: { ...pausedPlan,
        steps: pausedPlan.steps.map((step, i) => i === 0 ? { ...step, acceptance: 'changed' } : step) } });
      check('no-edit-tool', { ...nativeInput, tools: ['read_file', 'update_plan'] });
      check('no-plan-tool', { ...nativeInput, tools: ['read_file', 'edit_file'] }, true);
      const legacy = inventory.scopedGodotMotionByManifest(prepared.manifestPath, current)!;
      check('unsupported-api-adapter', { ...nativeInput, readGodotPrepared: () => ({ ...legacy, eventClock: false }) });
      const held = local.collaboration.leases.acquire(owner, projectId, 'native-boundary-writer', ['main.gd']);
      check('entry-lease');
      local.collaboration.leases.release(owner, 'native-boundary-writer', held);
      const frame = prepared.committedFiles.find((file: any) =>
        file.path.endsWith('.png') && file.sha256 === prepared.qaSummary.firstVisibleFrame.sha256);
      assert(frame);
      for (const [boundary, path] of [['changed-helper', legacy.helper.path],
        ['changed-native-frame', frame.path]] as const) {
        const original = await readFile(join(projectRoot, path));
        try {
          await writeFile(join(projectRoot, path), Buffer.concat([original, Buffer.from('changed')]));
          const changed = await executor.file<EngineSnapshot>(projectRoot, true, 'fingerprint_project', {});
          check(boundary, { ...nativeInput, source: changed });
        } finally { await writeFile(join(projectRoot, path), original); }
      }
      assert.deepEqual(await executor.file<EngineSnapshot>(projectRoot, true, 'fingerprint_project', {}), current);
      godotStage = 'resume'; n = 0; await run(); assert(resumedPlan); assert(godotResume);
      assert.equal(godotResume.assemblyPlanKey, eligible!.resume!.key);
      check('claimed-key-cannot-repeat', nativeInput, true);
      repeatPendingPlan = defer(resumedPlan);
      godotStage = 'repeat'; n = 0; await run(); assert(finalPlan);
      assert.equal(await readFile(join(projectRoot, 'main.gd'), 'utf8'), godotWired);
      const after = await local.playtests.startGodot(owner, projectId, sessionId, {
        requestId: randomUUID(), goal: 'Press real Space and observe event-driven animation through its end',
        visible: true, viewport: { width: 320, height: 240 }, maxSteps: 4, maxDurationSeconds: 30,
        assertions: [{ field: 'counter', op: 'eq', value: 1 }, { field: 'selected', op: 'eq', value: -1 },
          { field: 'visible', op: 'eq', value: false }],
        stopWhen: { all: [{ field: 'counter', op: 'eq', value: 1 }, { field: 'driver_waits', op: 'eq', value: 1 }] },
      }, login.token, async () => {}, runIds.at(-1));
      nativeAfter = await local.playtests.wait(owner, after.id);
      assert.equal(nativeAfter.status, 'passed', nativeAfter.error);
      assert.equal(nativeAfter.inputActions, 1); assert.equal(nativeAfter.nativeMedia?.status, 'available');
      const movie = await local.engines.movie(owner, nativeAfter.engineJobId!);
      const moviePath = join(dir, 'native-after.avi');
      await writeFile(moviePath, movie.bytes, { flag: 'wx', mode: 0o600 });
      await runMediaProcess(executor, ffmpeg, dir, ['-xerror', '-i', 'native-after.avi', '-map', '0:v:0', '-an',
        '-vf', 'format=rgb24,crop=64:64:128:88', '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'native-after.rgb']);
      const rgb = await readFile(join(dir, 'native-after.rgb'));
      const stride = 64 * 64 * 3, counts: number[] = [];
      assert.equal(rgb.length, movie.metadata.video.frameCount * stride);
      for (let frame = 0; frame < movie.metadata.video.frameCount; frame++) {
        let red = 0;
        for (let p = frame * stride; p < (frame + 1) * stride; p += 3)
          if (rgb[p] > 140 && rgb[p + 1] < 100 && rgb[p + 2] < 100) red++;
        counts.push(red);
      }
      nativePixels = { moviePath, movieSha256: hash(movie.bytes), metadata: movie.metadata,
        rgbSha256: hash(rgb), counts, viewport: { width: 320, height: 240 } };
      assert.equal(counts[0], 0); assert(counts.some(n => n > 80)); assert.equal(counts.at(-1), 0);
      const visibleFrames = counts.filter(n => n > 80).length;
      assert(Math.abs(visibleFrames - 54) <= 2, 'Actual pixels must last for the 900ms event duration at 60fps');
      for (const file of prepared.committedFiles)
        assert.equal(hash(await readFile(join(projectRoot, file.path))), file.sha256);
    }
    if (installed) assert.equal(hash(await readFile(join(projectRoot, installed.path))), installed.sha256);
    if (['reference-change', 'entry-lease', 'wrong-key'].includes(boundary)) {
      assert.equal(installed, undefined); assert.deepEqual(local.workflows.view(owner, sessionId).plan, originalPlan);
    } else assert.deepEqual(local.workflows.view(owner, sessionId).plan, nativeGodot ? finalPlan : admittedPlan);
    assert.equal(await readFile(join(projectRoot, 'src/game.js'), 'utf8'), source);
    assert.equal(local.workflows.goal(owner, sessionId)!.objective, goal.objective);
    assert.notEqual(local.workflows.goal(owner, sessionId)!.status, 'completed');
    assert.equal(local.store.list('playtest', owner).length, nativeGodot ? 2 : 1);
    if (sourceFiles) assert.deepEqual(await boundarySources(), sourceFiles);
  });
}
