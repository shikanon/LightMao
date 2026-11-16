import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, rm, readFile, access, writeFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { PerceptionJob, ReferenceMedia } from '../packages/shared/perception.ts';
import type { AgentGoal, Project, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { snapshotEngineProject, type EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { decodePng } from '../apps/agent/game-asset-pixels.ts';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { gameReferenceImageProductionGuide } from '../packages/shared/reference-image-production-guidance.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { seedNativeAssetProduction, seedNativeAudioProduction } from './native-asset-production-fixture.ts';
import { captureNativeProductionPlayback, productionPlaybackMain, productionPlaybackEntry } from './native-media-production-playback.ts';
import {
  GenerationPromptReviewService,
  type GenerationPromptReviewResult,
} from '../apps/agent/generation-prompt-review.ts';

type Body = {
  stream?: boolean;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string; parameters?: Record<string, any> } }[];
  tool_choice?: unknown;
};
const text = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((part) => (part.type === 'text' ? part.text : JSON.stringify(part))).join('\n')
      : JSON.stringify(value);
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const productionSourcePaths = [
  'apps/agent/game-asset-production.ts', 'apps/agent/game-media-production-batch.ts',
  'apps/agent/collaboration.ts', 'apps/agent/collaboration-policy.ts', 'apps/agent/media-tools.ts',
  'apps/agent/tool-context.ts', 'apps/agent/subagent-changes.ts', 'apps/agent/server.ts',
  'apps/agent/game-asset-handoff-focus.ts', 'apps/agent/game-media-inventory.ts',
  'apps/agent/game-asset-tools.ts', 'apps/agent/game-web-audio-runtime.ts',
  'apps/agent/workflows.ts', 'packages/shared/game-request-mode.ts',
  'apps/agent/browser-driver.ts', 'apps/desktop/playtest-worker.cjs', 'apps/agent/engine-snapshot.ts',
  'tests/game-contract-gate-agent.test.ts', 'tests/native-asset-production-fixture.ts',
  'tests/native-media-production-playback.ts',
];
const productionSources = () => Promise.all(productionSourcePaths.map(async path => ({ path, sha256: hash(await readFile(path)) })));
function sse(response: ServerResponse, delta: Record<string, unknown>) {
  if (response.destroyed) return;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, finish] of [
    [delta, null],
    [{}, delta.tool_calls ? 'tool_calls' : 'stop'],
  ])
    response.write(
      'data: ' +
        JSON.stringify({
          id: 'unbilled-contract-prerequisite',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: part, finish_reason: finish }],
          ...(finish
            ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }
            : {}),
        }) +
        '\n\n',
    );
  response.end('data: [DONE]\n\n');
}
const call = (id: string, name: string, args: unknown) => ({
  role: 'assistant',
  tool_calls: [
    { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ],
});

for (const evidenceMode of [
  'overview', 'window', 'audio-overview', 'audio-window', 'three-library', 'godot-startup', 'godot-startup-native-run',
  'main-creation', 'main-creation-after-read', 'main-creation-two-missing', 'main-creation-present', 'main-creation-plan-change', 'main-creation-lease', 'parent-prompt-reviews', 'incremental-art', 'incremental-art-audio', 'incremental-art-audio-import', 'incremental-art-audio-runtime', 'incremental-art-audio-playtest', 'incremental-art-audio-planned',
] as const) test(
  'actual Pi counts one malformed-contract batch failure, then corrects and starts three roles with ' + evidenceMode + ' evidence',
  { skip: process.platform !== 'darwin',
    timeout: ['godot-startup-native-run', 'incremental-art-audio-planned'].includes(evidenceMode) ? 120000 : 60000 },
  async () => {
    const retainProductionEvidence = process.env.LIGHTMAO_REFERENCE_PRODUCTION_NATIVE_EVIDENCE === '1';
    const productionSourceAtStart = retainProductionEvidence ? await productionSources() : undefined;
    const dir = await mkdtemp(join(retainProductionEvidence ? '/tmp' : tmpdir(),
      retainProductionEvidence ? 'lm-reference-production-native-' : 'lm-contract-prerequisite-pi-'));
    const frozenRoot = process.env.LIGHTMAO_FRONTEND_DISPATCH_NATIVE_RUNTIME_ROOT;
    const frozenSha = process.env.LIGHTMAO_FRONTEND_DISPATCH_NATIVE_RUNTIME_SHA256;
    assert.equal(!!frozenRoot, !!frozenSha, 'frozen fixture runtime requires its exact hash');
    const frozen = frozenRoot ? await loadReferenceRuntime(frozenRoot, frozenSha) : undefined;
    let releaseChildren!: () => void;
    const childrenHeld = new Promise<void>((resolve) => {
      releaseChildren = resolve;
    });
    const errors: string[] = [],
      childRoles = new Set<string>();
    let local!: Awaited<ReturnType<typeof createLocalAgent>>;
    let owner = '',
      session!: SessionView,
      project!: Project,
      reference!: ReferenceMedia;
    let mainCalls = 0,
      contractChecks = 0,
      reports = 0,
      paidSubmissions = 0;
    let frozenContract = '';
    const parentPromptReviews = evidenceMode === 'parent-prompt-reviews';
    const plannedProduction = evidenceMode === 'incremental-art-audio-planned';
    const defaultProduction = evidenceMode === 'incremental-art-audio-playtest' || plannedProduction;
    const runtimeProduction = evidenceMode === 'incremental-art-audio-runtime' || defaultProduction;
    const importProduction = evidenceMode === 'incremental-art-audio-import' || runtimeProduction;
    const mixedAudio = evidenceMode === 'incremental-art-audio' || importProduction;
    const incrementalArt = evidenceMode === 'incremental-art' || mixedAudio;
    let artPairs: Awaited<ReturnType<typeof seedNativeAssetProduction>> = [];
    let audioPair: Awaited<ReturnType<typeof seedNativeAudioProduction>> | undefined;
    let artSubmitted = false, mainReadProduction = false;
    let productionReadOffset = 0, productionText = '';
    let productionImportStage = 0;
    const productionImports: { path: string; sha256: string; assetId: string; jobId: string; toolDetailRef: string }[] = [];
    const productionContinuationRuns: string[] = [];
    let initialRunRequest: Record<string, unknown> | undefined;
    const productionPlanCalls: string[] = [];
    const productionFocusReads: { id: string; key: string; path: string; sha256: string }[] = [];
    const productionFocusImports: { id: string; key: string; args: Record<string, unknown> }[] = [];
    const productionImportPaths: string[] = [];
    const productionConsumerReadIds = ['main-production-read-consumer-0', 'main-production-read-consumer-1'];
    let productionEntryFocusReuse: { key: string; readRef: string; sha256: string } | undefined;
    let productionRuntimeStage = 0;
    let productionRuntimeReceipt: { path: string; sha256: string; bytes: number } | undefined;
    let productionPlayback: Awaited<ReturnType<typeof captureNativeProductionPlayback>> | undefined;
    let fixtureToken = '', parentReview: GenerationPromptReviewResult | undefined;
    let artRequests = 0, originalReviewRead = false, reviewSubmissions = 0;
    const childReviewReceipts: unknown[] = [];
    const originalWires: { body: string; bytes: number; sha256: string }[] = [];
    let frameworkCalls = 0;
    const productionOrderControl = process.env.LIGHTMAO_INITIAL_PRODUCTION_ORDER_CONTROL === '1';
    let initialProduction: {
      observedAt: string; tasks: unknown[]; startedRoles: string[]; frameworkCalls: number;
    } | undefined;
    let initialRendererProof: {
      screenshotPath: string; screenshotSha256: string; width: number; height: number;
      orangePixels: number; state: unknown; pageErrors: string[];
      sourceSha256: string; observedAt: string;
    } | undefined;
    const three = evidenceMode === 'three-library';
    const godot = evidenceMode.startsWith('godot-startup');
    const nativeGodot = evidenceMode === 'godot-startup-native-run';
    const entryPath = godot ? 'project.godot' : 'index.html';
    const mainPath = godot ? 'scenes/Opening.tscn' : 'src/main.js';
    const nativeScene = '[gd_scene format=3]\n\n[node name="ContractGateFixture" type="Node2D"]\nmetadata/realMainOwnedModule = true\n';
    const mainCreation = evidenceMode.startsWith('main-creation');
    const stagedTwo = evidenceMode === 'main-creation-two-missing';
    const creationRefused = mainCreation &&
      !['main-creation', 'main-creation-after-read', 'main-creation-two-missing'].includes(evidenceMode);
    const externalMain = 'export const externalEntryMustSurvive = true;\n';
    const dependencies = [
      { path: 'src/main-state.js', content: 'export function createMainState() { return { fixtureReady: true }; }\n' },
      { path: 'src/main-view.js', content: 'export function publishMainState(state) { return JSON.stringify(state); }\n' },
    ];
    const bridge = { path: 'src/main-bridge.js', content:
      'export function bridgeMainState(state) { return { ...state, bridgeReady: true }; }\n' };
    const createdMain = "import { createMainState } from './main-state.js';\n" +
      "import { publishMainState } from './main-view.js';\n" +
      (stagedTwo
        ? "import { bridgeMainState } from './main-bridge.js';\n" +
          "export const realMainOwnedModule = publishMainState(bridgeMainState(createMainState()));\n"
        : "export const realMainOwnedModule = publishMainState(createMainState());\n");
    const mainWires: Body[] = [];
    let creations = 0, restoredTools = false;
    let externalRead = false, externalReplanned = false;
    const rendererSource = `import * as THREE from '../../vendor/three/three.mjs';
export function render(){
const renderer=new THREE.WebGLRenderer({antialias:true});renderer.setSize(640,360);
document.body.append(renderer.domElement);const scene=new THREE.Scene();
scene.background=new THREE.Color('#10141e');
const camera=new THREE.PerspectiveCamera(45,640/360,.1,100);camera.position.z=5;
const mesh=new THREE.Mesh(new THREE.BoxGeometry(1.5,1.5,1.5),
new THREE.MeshBasicMaterial({color:0xff7028}));scene.add(mesh);renderer.render(scene,camera);
renderer.setAnimationLoop(()=>renderer.render(scene,camera));
return {version:THREE.REVISION,triangles:renderer.info.render.triangles,
renderer:renderer.getContext().getParameter(renderer.getContext().VERSION)};
}`;
    let revalidating = false, revisionRequests = 0, revisionEdits = 0, sawCurrentApproval = false;
    const objective =
      '复刻这个参考视频里的游戏，先理解参考再按素材、玩法与框架协作，保持唯一主入口';
    const productionPlan = {
      objective, steps: [
        { id: 'production-contract', status: 'completed', text: '读取参考并冻结实际职责',
          acceptance: '保留已核对的契约与原参考，整局质量未验收' },
        { id: 'production-consume', status: 'in_progress',
          text: '读取整轮制作报告，沿原jobId查询和导入图像与音频；安装播放器，接入src/main.js与index.html',
          acceptance: '导入原字节并接线，未知动作及声音时序继续待验',
          editTarget: { path: 'src/main.js', contextPaths: ['index.html'] } },
        { id: 'production-verify', status: 'pending', text: '实际操作入口，核对声音与画面',
          acceptance: '保存真实输入和采音证据；编写音效不证明全片复刻' },
      ],
    };
    const blockedCode = godot ? 'gameplay/state.gd' : 'src/gameplay/state.js';
    const correctedContract = (includeScene = true) => ({
      objective, reference: { id: reference.id },
      observedFacts: ['Fixture reference shows a blue field; game mechanics remain unknown.'],
      unknowns: ['No real game quality conclusion is possible from this fixture.'],
      entry: entryPath, entryOwner: 'main',
      modules: {
        gameplay: { path: blockedCode, owner: 'gameplay', exports: ['createState'] },
        renderer: { path: godot ? 'runtime/render.gd' : 'src/runtime/render.js',
          owner: 'framework', exports: ['render'] },
        main: { paths: godot ? [entryPath, ...(includeScene ? [mainPath] : [])]
          : ['index.html', 'styles.css', 'src/main.js',
            ...(stagedTwo ? [bridge.path] : []),
            ...(mainCreation ? dependencies.map(dep => dep.path) : [])], owner: 'main' },
      },
      interfaces: { state: 'createState()', rendering: 'render(state, assets)' },
      ...(incrementalArt ? { assets: { slots: [
        { slot: 'hero.idle', path: 'assets/hero.png', use: 'First local fixture candidate', required: true },
        { slot: 'enemy.idle', path: 'assets/enemy.png', use: 'Second local fixture candidate', required: false },
        { slot: 'hero.motion', path: 'assets/hero-motion.png', use: 'Continuous motion still pending', required: false },
        ...(mixedAudio ? [{ slot: 'combat.sound', path: 'assets/combat.wav', use: 'Audio still needs Main listening and timing verification', required: true }] : []),
      ] } } : {}),
    });
    const blockedImportJob = randomUUID();
    const upstream = createServer(async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const rawBody = Buffer.concat(chunks).toString('utf8');
        originalWires.push({ body: rawBody, bytes: Buffer.byteLength(rawBody), sha256: hash(rawBody) });
        const body = JSON.parse(rawBody) as Body;
        const system = body.messages
          .filter((m) => m.role === 'system')
          .map((m) => text(m.content))
          .join('\n');
        if (body.stream === false) {
          const promptReviewInput = body.messages.filter(m => m.role === 'user')
            .flatMap(m => Array.isArray(m.content) ? m.content : [])
            .find((part: any) => part.type === 'text' && part.text.includes('"assetPromptReview"')) as
              { text: string } | undefined;
          if (parentPromptReviews && promptReviewInput) {
            const input = JSON.parse(promptReviewInput.text);
            assert.equal(input.assetPromptReview.prompt, 'Fixture candidate adds invisible gold equipment.');
            assert.equal(input.evidence.length, 1);
            reviewSubmissions++;
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
                summary: 'Local unbilled original candidate review; no game acceptance.',
                observations: [{ evidenceId: input.evidence[0].id,
                  text: 'The fixture contains only a blue field.', confidence: 1 }],
                unknowns: ['No character equipment is visible.'],
                assetPromptReview: {
                  decision: 'revise',
                  preserved: [{ aspect: 'Field', observation: 'Blue field remains visible.',
                    evidenceIds: [input.evidence[0].id] }],
                  deviations: [{ aspect: 'Invisible equipment',
                    observed: 'The fixture contains only a blue field.',
                    requested: 'Invisible gold equipment',
                    reason: 'Do not invent equipment absent from the selected source.',
                    evidenceIds: [input.evidence[0].id] }],
                  uncertainties: ['No character equipment is visible.'],
                  permittedAdaptations: [],
                },
              }) } }],
              usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
            }));
            return;
          }
          assert(
            system.includes('游戏开发契约领域QA'),
            'the fixture must not auto-run unrelated Goal review',
          );
          assert(!body.tools?.length);
          contractChecks++;
          const snapshot = JSON.parse(
            text(body.messages.findLast((m) => m.role === 'user')?.content),
          );
          assert.equal(snapshot.protocol, 'lightmao-game-contract-review-v1');
          if (revalidating) {
            assert.equal(contractChecks, 2, 'one witnessed revision gets one distinct domain request');
            assert.deepEqual(snapshot.contract.json.unknowns, [
              'Exact skill coefficients are not visible in this fixture.',
            ]);
          }
          assert.equal(snapshot.references.length, 1);
          assert.equal(
            snapshot.references[0].analyses[0].result.observations[0].text,
            'Fixture reference shows a blue field; game mechanics remain unknown.',
          );
          if (evidenceMode.startsWith('audio-')) {
            const audio = snapshot.references[0].audioAnalyses;
            assert.equal(audio?.length, 1, 'actual native adapter must fetch original audio receipts');
            assert.equal(audio[0].result.observations[0].text, 'Fixture audio contains a steady tone.');
            assert.equal(audio[0].grantsAcceptance, false);
            assert.equal(audio[0].coverage, 'submitted-audio-clips-only');
            assert.equal(!!audio[0].window, evidenceMode === 'audio-window');
          }
          const sources = snapshot.availableSources as {
            kind: string;
            id: string;
            sha256: string;
          }[];
          const decision = {
            decision: 'approve',
            summary:
              '协议fixture只核对所选参考回执、用户约束和模块接口，不证明实际游戏或视觉通过。',
            contradictions: [],
            unknowns: [],
            understanding: sources
              .filter((source) => ['goal', 'constraint', 'vision', 'audio'].includes(source.kind))
              .map((source) => ({
                fact:
                  source.kind === 'vision'
                    ? 'Fixture reference shows a blue field; game mechanics remain unknown.'
                    : source.kind === 'audio'
                      ? 'Fixture audio contains a steady tone.'
                    : '遵守本fixture规范，先冻结契约后实现独立模块，完成需另验。',
                classification: ['vision', 'audio'].includes(source.kind) ? 'observed' : 'constraint',
                critical: true,
                sourceRefs: [source],
              })),
            sourceRefs: sources,
          };
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: JSON.stringify(decision) },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
            }),
          );
          return;
        }
        if (system.includes('你是 LightMao 的独立子 Agent，用中文')) {
          const role = text(body.messages.findLast((m) => m.role === 'user')?.content).match(
            /全局任务中的角色：(\{[^\n]*\})\n当前任务：/,
          )?.[1];
          assert(role);
          const roleId = JSON.parse(role).id;
          childRoles.add(roleId);
          if (incrementalArt && roleId === 'assets') {
            artRequests++;
            const task = local.collaboration.tasks(owner, session.id).find(t => t.role.id === 'assets')!;
            if (!artPairs.length) artPairs = await seedNativeAssetProduction(api, local, owner, reference, task);
            if (mixedAudio && !audioPair) audioPair = await seedNativeAudioProduction(api, owner, task);
            if (artRequests === 1 || artRequests === 3) {
              const index = artRequests === 1 ? 0 : 1;
              sse(response, call('art-real-pixels-' + index, 'inspect_game_asset_pixels', {
                jobId: artPairs[index].jobId, usage: 'tiles',
                columns: 1, rows: 1, count: 1, names: ['fixture-' + index],
              }));
              return;
            }
            if (artRequests === 2 || artRequests === 4) {
              const index = artRequests === 2 ? 0 : 1;
              sse(response, call('art-real-handoff-' + index, 'write_game_asset_handoff', {
                pack: 'local-batch-' + index, entries: [{ reviewJobId: artPairs[index].reviewJobId }],
              }));
              return;
            }
            if (mixedAudio && artRequests === 5) {
              sse(response, call('art-original-audio-query', 'get_media_job', { jobId: audioPair!.jobId }));
              return;
            }
            if (mixedAudio && artRequests === 6) {
              const detail = local.store.list<ToolDetail>('tool-detail', owner)
                .find(d => d.toolCallId === 'art-original-audio-query')!;
              const raw = JSON.parse(local.store.get<{ text: string }>('tool-payload', detail.id, owner)!.text);
              const actual = JSON.parse(raw.result.content[0].text);
              assert.equal(actual.kind, 'audio'); assert.equal(actual.status, 'completed');
              assert.equal(actual.source, 'seed-audio-generation-task');
              assert.equal(actual.asset.id, audioPair!.assetId); assert.equal(actual.asset.sha256, audioPair!.sha256);
              assert(text(body.messages).includes(audioPair!.jobId));
              sse(response, call('art-write-audio-batch', 'write_file', {
                path: 'handoffs/assets/local-audio/manifest.json',
                content: JSON.stringify({ version: 'game-media-production-batch-v1', grantsAcceptance: false,
                  materials: [{ name: 'Local authored combat audio', kind: actual.kind, jobId: actual.jobId,
                    status: actual.status, source: actual.source, assetId: actual.asset.id, sha256: actual.asset.sha256,
                    remaining: ['Main must listen to full audio and verify game timing.'] }] }, null, 2) + '\n',
              }));
              return;
            }
            assert.equal(artRequests, mixedAudio ? 7 : 5);
            assert(body.tools?.some(tool => tool.function.name === 'submit_game_asset_production'));
            artSubmitted = true;
            sse(response, call('art-explicit-production-report', 'submit_game_asset_production', {
              summary: 'Two checked local candidates in distinct immutable batches.' + (mixedAudio ? ' Original audio receipt in an independent batch; listening and timing unverified.' : ''),
              remaining: ['Continuous motion, actual identity, integration and synchronized audio remain unverified.'],
              slots: [...artPairs.map((pair, index) => ({
                slot: index ? 'enemy.idle' : 'hero.idle', status: 'candidate',
                manifestPath: `handoffs/assets/local-batch-${index}/manifest.json`, assetId: pair.assetId,
              })), ...(mixedAudio ? [{ slot: 'combat.sound', status: 'candidate',
                manifestPath: 'handoffs/assets/local-audio/manifest.json', assetId: audioPair!.assetId }] : [])],
            }));
            return;
          }
          if (parentPromptReviews && roleId === 'assets') {
            artRequests++;
            assert(parentReview?.requestId && parentReview.jobId);
            const receipt = JSON.parse(system.match(
              /<parent_generation_prompt_reviews data_only="true">(\{[^\n]*\})<\/parent_generation_prompt_reviews>/u,
            )?.[1] ?? 'null');
            assert(receipt, 'the actual initial art HTTP request must carry original Main preflight feedback');
            childReviewReceipts.push(receipt);
            assert.equal(receipt.items[0].requestId, parentReview.requestId);
            assert.equal(receipt.items[0].jobId, parentReview.jobId);
            assert.equal(receipt.items[0].decision, 'revise');
            assert.equal(receipt.items[0].deviations[0].reason,
              'Do not invent equipment absent from the selected source.');
            assert.equal(receipt.items[0].originalMediaCall, undefined);
            assert.equal(receipt.grantsGeneration, false);
            assert.equal(receipt.grantsAcceptance, false);
            assert.deepEqual(receipt.items[0].evidenceSources, [{
              evidenceId: 'reference-0', inputRole: 'review-support', origin: 'original-reference',
              referenceId: reference.id, frameId: 'sample-01', seconds: 0,
            }]);
            if (artRequests === 1) {
              sse(response, call('art-read-original-parent-review', 'get_perception_result',
                { jobId: parentReview.jobId }));
              return;
            }
            assert.equal(artRequests, 2);
            assert(text(body.messages).includes(parentReview.requestId));
            assert(text(body.messages).includes('No character equipment is visible.'));
            const detail = local.store.list<ToolDetail>('tool-detail', owner)
              .find(d => d.toolCallId === 'art-read-original-parent-review')!;
            assert.equal(detail.state, 'completed', JSON.stringify(detail));
            originalReviewRead = true;
          }
          if (!frozen && roleId === 'assets') {
            assert(text(body.messages).includes(gameReferenceImageProductionGuide),
              'ordinary initial assets request receives the source-to-production branch');
            const image = body.tools?.find(tool => tool.function.name === 'generate_image')?.function;
            assert(image);
            assert.equal(image.parameters?.properties.additionalReferenceAssetIds.minItems, 1);
            assert.equal(image.parameters?.properties.additionalReferenceAssetIds.maxItems, 3);
            const layers = body.tools?.find(tool => tool.function.name === 'decompose_reference_image')?.function;
            assert(layers);
            assert.equal(layers.parameters?.properties.additionalReferenceAssetIds, undefined);
          }
          if (!frozen && godot && roleId === 'framework') {
            const active = JSON.parse(system.match(
              /<activated_game_skill permissions="unchanged">(\{.*\})<\/activated_game_skill>/u,
            )?.[1] ?? 'null');
            assert(active);
            assert.equal(active.phase, 'implementation');
            assert.equal(active.text, gameDevelopmentSkills.find(skill => skill.slug === 'game-implementation')!.content);
            assert.equal(active.nextOffset, null);
          }
          if (three && roleId === 'framework') {
            frameworkCalls++;
            assert(!body.tools?.some(tool => tool.function.name === 'prepare_frontend_engine'));
            const task = local.collaboration.tasks(owner, session.id).find(task => task.role.id === 'framework')!;
            const baseline = local.store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, owner)!.snapshot;
            const dispatch = local.store.list<any>('game-collaboration-dispatch', owner)[0];
            assert.equal(dispatch.sourceDependency.importPath, 'vendor/three/three.mjs');
            assert(system.includes('当前引擎：Three.js 3D'));
            assert(text(body.messages).includes(dispatch.sourceDependency.toolDetailRef));
            assert(baseline.files.some(file => file.path === 'vendor/three/three.mjs'));
            assert.equal(baseline.sha256, task.sourceBinding!.sourceSha256);
            for (const file of dispatch.sourceDependency.files)
              assert.equal(baseline.files.find(entry => entry.path === file.path)?.sha256, file.sha256);
            if (frameworkCalls === 1) {
              sse(response, call('child-read-shared-library-manifest', 'read_file', { path: 'vendor/three/manifest.json' }));
              return;
            }
            if (frameworkCalls === 2) {
              assert(text(body.messages).includes('0.187.0'));
              sse(response, call('child-write-only-assigned-renderer', 'write_file',
                { path: 'src/runtime/render.js', content: rendererSource }));
              return;
            }
            assert.equal(frameworkCalls, 3);
          }
          await childrenHeld;
          if (!response.destroyed)
            sse(response, {
              role: 'assistant',
              content: 'held private child fixture, no completion claim',
            });
          return;
        }
        if (mainCreation) mainWires.push(body);
        if (revalidating) {
          if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
            sse(response, { role: 'assistant', content: JSON.stringify({
              summary: '本fixture已修订合同并读取当前校核回执，尚未验收实际游戏。',
            }) });
            return;
          }
          revisionRequests++;
          const choice = (body as Body & { tool_choice?: unknown }).tool_choice;
          const tools = body.tools?.map((tool) => tool.function.name) || [];
          if (choice === 'required' && tools.includes('edit_file')) {
            assert.equal(revisionEdits, 0, 'the focused correction is a single guarded effect');
            assert(system.includes('contractRepair'));
            revisionEdits++;
            sse(response, call('correct-known-contract-unknowns', 'edit_file', {
              oldText: '"unknowns":["No real game quality conclusion is possible from this fixture."]',
              newText: '"unknowns":["Exact skill coefficients are not visible in this fixture."]',
            }));
          } else if (!revisionEdits) {
            assert(tools.includes('read_file'));
            sse(response, call('read-current-contract-for-correction', 'read_file', {
              path: 'docs/game-contract.json', offset: 0, limit: 4000,
            }));
          } else {
            assert.equal(contractChecks, 2);
            assert.match(system, /currentContractReviewStatus.{0,10}approved/u);
            assert(system.includes('currentContractReviewInterpretation'));
            assert(system.includes('historicalContractSha256'));
            assert.equal(local.collaboration.tasks(owner, session.id).length, 3);
            assert(local.collaboration.tasks(owner, session.id).every((task) => task.status === 'cancelled'));
            sawCurrentApproval = true;
            sse(response, { role: 'assistant', content:
              '当前开发合同已经独立校核；旧分派保持原终态，实际游戏完整性仍待后续运行验收。' });
          }
          return;
        }
        if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
          reports++;
          const receipt = JSON.parse(
            text(body.messages.findLast((m) => m.role === 'user')?.content),
          );
          const protectedRewrite = receipt.receipt.operations.find(
            (op: any) => op.errorCode === 'GAME_CONTRACT_IN_USE',
          );
          assert.equal(
            protectedRewrite?.notExecuted,
            true,
            JSON.stringify({
              mainCalls,
              operations: receipt.receipt.operations.map((op: any) => ({
                name: op.name,
                errorCode: op.errorCode,
                notExecuted: op.notExecuted,
              })),
            }),
          );
          assert.equal(protectedRewrite?.nextAction, 'continue_frozen_contract');
          assert.match(system, /不为解锁而取消正常任务/u);
          sse(response, {
            role: 'assistant',
            content: JSON.stringify({
              summary:
                '代码越过契约的尝试未执行；契约和唯一入口已实际落盘，角色在私有副本；未合并、未试玩、未完成。',
            }),
          });
          return;
        }
        const rawTurn = ++mainCalls;
        const turn = godot && rawTurn > 4 ? rawTurn - 1 :
          rawTurn - productionFocusReads.length - productionPlanCalls.filter(id => id.includes('refresh')).length;
        const toolNames = body.tools?.map((tool) => tool.function.name) || [];
        const details = local.store
          .list<ToolDetail>('tool-detail', owner)
          .filter((d) => d.sessionId === session.id);
        if (plannedProduction && turn > 4 && toolNames.length === 1 && toolNames[0] === 'read_file' &&
            body.tools![0].function.parameters?.additionalProperties === false &&
            Object.keys(body.tools![0].function.parameters?.properties ?? {}).length === 0) {
          const focusLine = system.split('\n').find(line =>
            line.startsWith('{"protocol":"LIGHTMAO_GOAL_EXECUTION_FOCUS_V1"'));
          assert(focusLine, 'Read is taken from the current real Main request');
          const focus = JSON.parse(focusLine);
          assert.deepEqual(focus.tools, ['read_file']); assert(focus.read.path);
          assert.equal(focus.grantsPermissions, false); assert.equal(focus.grantsAcceptance, false);
          assert.equal(hash(await readFile(join(project.root, focus.read.path))), focus.expectedFileSha256);
          const id = 'main-production-focused-read-' + productionFocusReads.length;
          productionFocusReads.push({ id, key: focus.key, path: focus.read.path, sha256: focus.expectedFileSha256 });
          if (productionRuntimeStage === 4 && focus.read.path === 'index.html') {
            productionConsumerReadIds[1] = id;
            productionRuntimeStage = 5;
          }
          sse(response, call(id, 'read_file', {}));
          return;
        }
        if (plannedProduction && turn > 4 && toolNames.length === 1 && toolNames[0] === 'update_plan') {
          assert(system.includes('rollingPlanCheckpoint'));
          const id = 'main-production-plan-refresh-' + turn;
          productionPlanCalls.push(id);
          sse(response, call(id, 'update_plan', productionPlan));
          return;
        }
        if (godot && rawTurn === 4) {
          assert.equal(contractChecks, 0, 'omitted Godot startup files must not buy a review');
          assert.equal(local.collaboration.tasks(owner, session.id).length, 0);
          assert(system.includes('contractValidation'));
          assert(system.includes('启动场景'));
          assert(system.includes('/modules'));
          sse(response, call('declare-godot-startup-scene', 'write_file', {
            path: 'docs/game-contract.json', content: JSON.stringify(correctedContract()),
          }));
          return;
        }
        if (turn === 1) {
          if (three) await assert.rejects(access(join(project.root, 'vendor')));
          assert(system.includes('contract_missing_read_probe_only'));
          assert(!system.includes('ENOENT'));
          assert(system.includes('contractFormatGuide'), 'first request needs the contract shape');
          assert.match(system, /modules（或interfaces）为非空对象/u);
          assert.match(system, /observedFacts（或facts）必须是非空数组/u);
          assert.equal(
            details.filter((d) => d.name === 'write_file').length,
            0,
            'the missing read probe is not a failed write',
          );
          assert.equal(local.collaboration.tasks(owner, session.id).length, 0);
          if (three) await assert.rejects(access(join(project.root, 'vendor')));
          sse(
            response,
            call('save-malformed-contract', 'write_file', {
              path: 'docs/game-contract.json',
              content: JSON.stringify({
                frozen: true,
                status: 'frozen',
                entry: { html: 'index.html', main: 'main.js' },
                modules: {
                  gameplay: { path: 'gameplay/', owner: 'gameplay' },
                  'index.html + styles.css + src/main.js': { owner: 'main' },
                },
              }),
            }),
          );
        } else if (turn === 2) {
          assert.equal(contractChecks, 0, 'shape errors must not purchase a domain review');
          assert.equal(local.collaboration.tasks(owner, session.id).length, 0);
          assert(system.includes('contractValidation'));
          assert(system.includes('/observedFacts'));
          assert(system.includes('/entry'));
          assert(system.includes('/modules/gameplay/path'));
          assert(system.includes('/modules/index.html + styles.css + src~1main.js'));
          assert(system.includes('game_contract_review'));
          assert(toolNames.includes('get_media_job'));
          assert(!toolNames.includes('import_generated_asset'));
          assert(!toolNames.includes('delegate_subagent'));
          const earlyWrite = call('try-code-with-malformed-contract', 'write_file', {
            path: blockedCode,
            content: 'export const premature = true;\n',
          });
          const earlyImports = Array.from(
            { length: 8 },
            (_, index) =>
              call('early-layer-import-' + index, 'import_generated_asset', {
                jobId: blockedImportJob,
                layerZIndex: index + 1,
                path: `assets/generated/layer-${index + 1}.png`,
              }).tool_calls[0],
          );
          sse(response, {
            role: 'assistant',
            tool_calls: [earlyWrite.tool_calls[0], ...earlyImports].map((toolCall, index) => ({
              ...toolCall,
              index,
            })),
          });
        } else if (turn === 3) {
          await assert.rejects(access(join(project.root, blockedCode)));
          const attempt = details.find((d) => d.toolCallId === 'try-code-with-malformed-contract')!;
          const payload = JSON.parse(
            local.store.get<{ text: string }>('tool-payload', attempt.id, owner)!.text,
          );
          const notice = JSON.parse(payload.result.content[0].text);
          assert.equal(notice.code, 'GAME_CONTRACT_REQUIRED');
          assert.equal(payload.result.details.not_executed, true);
          assert.equal(payload.result.details.outcome, 'not_executed');
          assert.deepEqual(
            notice.contractValidation.issues.map((issue: any) => issue.path),
            [
              '/observedFacts',
              '/entry',
              '/modules/gameplay/path',
              '/modules/index.html + styles.css + src~1main.js',
            ],
          );
          assert.match(notice.reason, /observedFacts/);
          assert.match(notice.nextSteps.join(' '), /路径字符串/);
          assert.equal(contractChecks, 0);
          const blockedImports = details.filter((d) =>
            d.toolCallId.startsWith('early-layer-import-'),
          );
          assert.equal(blockedImports.length, 8);
          for (const detail of blockedImports) {
            assert.equal(detail.state, 'failed');
            const archive = JSON.parse(
              local.store.get<{ text: string }>('tool-payload', detail.id, owner)!.text,
            );
            assert.equal(archive.result.details.code, 'GAME_CONTRACT_REQUIRED');
            assert.equal(archive.result.details.not_executed, true);
            assert.equal(archive.result.details.sameBatchDuplicate, true);
          }
          assert.equal(local.workflows.goal(owner, session.id)?.runtime?.repeatedFailure, 1);
          await assert.rejects(access(join(project.root, 'assets/generated')));
          if (parentPromptReviews) {
            const goal = local.workflows.goal(owner, session.id)!;
            const service = new GenerationPromptReviewService({
              store: local.store, references: local.references,
              apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
              executor: { ready: async () => { throw Error('tiny fixture frames need no decoder'); } } as unknown as IsolatedExecutor,
            });
            parentReview = await service.review({
              ownerId: owner, projectId: project.id, sessionId: session.id,
              goalSessionId: session.id, runId: goal.currentRunId!, goalId: goal.id,
              contractHash: goal.contractHash!, referenceIds: new Set([reference.id]),
              kind: 'image', prompt: 'Fixture candidate adds invisible gold equipment.',
              token: fixtureToken, authorize: async () => {},
            });
            assert.equal(parentReview.decision, 'revise', JSON.stringify(parentReview));
            assert.equal(local.collaboration.tasks(owner, session.id).length, 0);
          }
          sse(
            response,
            call('freeze-reference-contract', 'write_file', {
              path: 'docs/game-contract.json',
              content: JSON.stringify(correctedContract(!godot)),
            }),
          );
        } else if (turn === 4) {
          const content = await readFile(join(project.root, 'docs/game-contract.json'), 'utf8');
          frozenContract = content;
          assert.equal(JSON.parse(content).entryOwner, 'main');
          assert.equal(contractChecks, 1);
          assert(toolNames.includes('import_generated_asset'));
          const cloneDeadline = Date.now() + 5000;
          while (
            local.collaboration.tasks(owner, session.id).filter((task) => task.status === 'running')
              .length < 2 &&
            Date.now() < cloneDeadline
          )
            await delay(10);
          const tasks = local.collaboration.tasks(owner, session.id);
          assert.equal(tasks.length, 3);
          assert.equal(tasks.filter((task) => task.status === 'running').length, 2);
          assert.equal(tasks.filter((task) => task.status === 'queued').length, 1);
          assert(tasks.every((task) => task.sourceBinding?.contractSha256 === hash(content)));
          const rewrite = call('unnecessary-contract-rewrite', 'write_file', {
            path: 'docs/game-contract.json',
            content: JSON.stringify({ entry: 'other-entry.html', modules: {} }),
          });
          const entry = call('main-entry-after-contract', 'write_file', {
            path: entryPath,
            content: godot ? 'config_version=5\n[application]\nconfig/name="Contract gate fixture"\nrun/main_scene="res://scenes/Opening.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n'
              : '<!doctype html><title>Contract gate protocol fixture</title><canvas></canvas>',
          });
          const bootstrap = call('main-bootstrap-after-contract', 'write_file', {
            path: mainPath,
            content: godot ? nativeScene : 'export const realMainOwnedModule = true;\n',
          });
          const aliasState = call('replace-gameplay-in-other-directory', 'write_file', {
            path: 'src/state.js',
            content: 'export const createState = () => ({ ready: true });',
          });
          const aliasRender = call('replace-renderer-in-other-directory', 'write_file', {
            path: 'src/render.js',
            content: 'export const render = () => "procedural replacement";',
          });
          sse(response, {
            role: 'assistant',
            tool_calls: [
              rewrite.tool_calls[0],
              { ...aliasState.tool_calls[0], index: 1 },
              { ...aliasRender.tool_calls[0], index: 2 },
              { ...entry.tool_calls[0], index: 3 },
              ...(mainCreation
                ? dependencies.map((dep, index) => ({
                    ...call('main-dependency-' + index, 'write_file', dep).tool_calls[0], index: 4 + index,
                    function: { name: 'write_file', arguments: JSON.stringify({ path: dep.path, content: dep.content }) },
                  }))
                : [{ ...bootstrap.tool_calls[0], index: 4 }]),
              ...(plannedProduction ? [{
                ...call('main-production-initial-plan', 'update_plan', productionPlan).tool_calls[0], index: 5,
              }] : []),
            ],
          });
          if (plannedProduction) productionPlanCalls.push('main-production-initial-plan');
        } else if (mainCreation && turn === 5) {
          await assert.rejects(access(join(project.root, 'src/main.js')));
          assert(toolNames.includes('read_file') && toolNames.includes('update_plan'));
          sse(response, { role: 'assistant', tool_calls: [
            ...dependencies.map((dep, index) => ({
              ...call('read-main-dependency-' + index, 'read_file', {
                path: dep.path, offset: 0, limit: 4000,
              }).tool_calls[0], index,
            })),
            { ...call('plan-ordinary-main-creation', 'update_plan', {
              objective, steps: [{
                id: 'p3', status: 'in_progress',
                text: stagedTwo
                  ? '补读 src/main-view.js 确认实际接口，再写 src/main-bridge.js 与 src/main.js 形成唯一入口'
                  : evidenceMode === 'main-creation-after-read'
                  ? '补读 src/main-view.js 未读段（0–4000）确认 publishMainState 的实际接口，再写 src/main-view.js 与 src/main.js 形成唯一入口'
                  : '写 src/main.js：import createMainState/publishMainState；接通 src/main-state.js 和 src/main-view.js',
                acceptance: '沿已读取接口创建唯一入口；实际游戏仍需后续运行验收',
                editTarget: { path: 'src/main.js', contextPaths: dependencies.map(dep => dep.path) },
              }],
            }).tool_calls[0], index: 2 },
          ] });
        } else if (mainCreation && (turn === 6 || (stagedTwo && turn === 7))) {
          assert.deepEqual(toolNames, ['write_file'], 'ordinary wording must use the verified creation request');
          assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'write_file' } });
          assert(system.includes('LIGHTMAO_GOAL_EXECUTION_FOCUS_V1'));
          const target = stagedTwo && turn === 6 ? bridge.path : 'src/main.js';
          assert(system.includes(`"createTarget":"${target}"`));
          for (const dep of dependencies) {
            assert(system.includes(hash(dep.content)), 'focused context must authenticate dependency bytes');
            assert(system.includes(dep.content.trim()), 'focused context must carry the actual interface');
          }
          const params = body.tools![0].function.parameters!;
          assert.deepEqual(Object.keys(params.properties), ['content']);
          assert.deepEqual(params.required, ['content']);
          assert.equal(params.additionalProperties, false);
          if (stagedTwo && turn === 7) {
            assert.equal(await readFile(join(project.root, bridge.path), 'utf8'), bridge.content);
            assert(JSON.stringify(body.messages).includes('bridgeMainState'),
              'second creation must retain the first actual written interface');
            const source = await snapshotEngineProject(project.root, false, false);
            assert(system.includes(source.sha256), 'second creation must bind the updated actual source');
          }
          if (evidenceMode === 'main-creation-present')
            await writeFile(join(project.root, 'src/main.js'), externalMain);
          if (evidenceMode === 'main-creation-plan-change')
            local.workflows.plan(owner, session.id, project.id, {
              objective, steps: [{
                id: 'changed-plan', status: 'in_progress', text: '检查入口的最新版本与依赖',
                acceptance: '只读核对实际文件；后续另行运行验收',
              }],
            });
          if (evidenceMode === 'main-creation-lease')
            local.collaboration.leases.acquire(owner, project.id, 'concurrent-fixture-editor', ['src/main.js']);
          creations++;
          sse(response, call(target === bridge.path ? 'create-staged-main-bridge' : 'create-ordinary-main-entry',
            'write_file', { content: target === bridge.path ? bridge.content : createdMain }));
        } else if (mainCreation && turn >= 7) {
          if (evidenceMode === 'main-creation-present' && !externalRead) {
            assert(toolNames.includes('read_file'));
            assert(!toolNames.includes('write_file') && !toolNames.includes('edit_file'));
            assert(!system.includes('"createTarget":"src/main.js"'));
            externalRead = true;
            sse(response, call('read-external-main-entry', 'read_file', {
              path: 'src/main.js', offset: 0, limit: 4000,
            }));
            return;
          }
          if (evidenceMode === 'main-creation-present' && !externalReplanned) {
            assert.deepEqual(toolNames, ['update_plan']);
            assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'update_plan' } });
            assert(!system.includes('"createTarget":"src/main.js"'));
            externalReplanned = true;
            sse(response, call('respect-external-main-entry', 'update_plan', {
              objective, steps: [{
                id: 'external-check', status: 'in_progress',
                text: '检查外部更新后的入口及其接口', acceptance: '保留外部入口原文，另行运行验收',
              }],
            }));
            return;
          }
          assert.notEqual(body.tool_choice, 'required');
          assert(toolNames.includes('read_file') && toolNames.includes('edit_file'));
          assert(!system.includes('"createTarget":"src/main.js"'));
          restoredTools = true;
          sse(response, { role: 'assistant', content:
            'Main入口按真实依赖原文创建，未进行实际游戏完整性验收。' });
        } else if (incrementalArt && turn >= 5) {
          const task = local.collaboration.tasks(owner, session.id).find(t => t.role.id === 'assets')!;
          if (turn === 5) {
            sse(response, call('main-wait-art-production', 'get_subagent_result', { taskId: task.id, waitSeconds: 25 }));
            return;
          }
          if (turn === 6) {
            assert.equal(task.status, 'reported');
            assert.equal(artRequests, mixedAudio ? 7 : 5, 'first checked PNG must not terminate the multi-slot art task');
            assert(task.assetProduction, 'all handed batches and pending scope must be durable');
            assert(system.includes('assetProductionObligations'));
            sse(response, call('main-read-art-production', 'read_subagent_changes', { taskId: task.id, view: 'manifest' }));
            return;
          }
          assert(system.includes('"hero.motion"'));
          assert(system.includes('本轮未交接此槽位的制作方法或候选'));
          if (turn > 7 && !mainReadProduction) {
            const detail = local.store.list<ToolDetail>('tool-detail', owner)
              .find(d => d.toolCallId === 'main-read-production-page-' + (turn - 1))!;
            assert.equal(detail.state, 'completed');
            const archived = local.store.get<{ text: string }>('tool-payload', detail.id, owner)!;
            const page = JSON.parse(JSON.parse(archived.text).result.content[0].text);
            const lastTool = body.messages.findLast(message => message.role === 'tool');
            assert(text(lastTool?.content).includes(page.text), 'the actual Main HTTP request must retain the original document page');
            productionText += page.text;
            productionReadOffset = page.nextOffset;
          }
          if (productionReadOffset !== null && !mainReadProduction) {
            sse(response, call('main-read-production-page-' + turn, 'read_subagent_changes', {
              taskId: task.id, path: task.assetProduction!.path, view: 'after',
              offset: productionReadOffset, limit: 4000,
            }));
            return;
          }
          const declaration = JSON.parse(productionText);
          assert.equal(declaration.origin, 'explicit_submission');
          assert.equal(declaration.packs.length, 2);
          if (mixedAudio) {
            assert.equal(declaration.mediaBatches.length, 1);
            assert.equal(declaration.mediaBatches[0].materials[0].assetId, audioPair!.assetId);
            assert.equal(declaration.mediaBatches[0].materials[0].verification, 'receipt-only');
            assert.equal(declaration.slots.find((slot: any) => slot.slot === 'combat.sound').candidateEvidence, 'audio-receipt-only');
            assert.equal(declaration.status, 'needs_parent');
          }
          assert.equal(declaration.slots.find((slot: any) => slot.slot === 'hero.motion').status, 'unknown');
          assert.equal(declaration.scopeReview, 'pending');
          assert.equal(declaration.grantsAcceptance, false);
          mainReadProduction = true;
          if (importProduction) {
            if (productionImportStage === 0) {
              assert(toolNames.includes('get_media_job'));
              productionImportStage++;
              sse(response, call('main-production-audio-query', 'get_media_job', {
                jobId: declaration.mediaBatches[0].materials[0].jobId,
              }));
              return;
            }
            const audioDetail = local.store.list<ToolDetail>('tool-detail', owner)
              .find(d => d.toolCallId === 'main-production-audio-query')!;
            assert.equal(audioDetail.state, 'completed');
            const audioRaw = JSON.parse(local.store.get<{ text: string }>('tool-payload', audioDetail.id, owner)!.text);
            const actualAudio = JSON.parse(audioRaw.result.content[0].text);
            assert.equal(actualAudio.kind, 'audio'); assert.equal(actualAudio.status, 'completed');
            assert.equal(actualAudio.asset.sha256, declaration.mediaBatches[0].materials[0].sha256);
            assert.equal(actualAudio.asset.id, declaration.mediaBatches[0].materials[0].assetId);
            const candidates = [
              ...declaration.packs.map((pack: any, index: number) => ({
                ...pack.candidates[0], path: productionImportPaths[index] ??
                  (index ? 'assets/enemy.png' : 'assets/hero.png'),
              })),
              { jobId: actualAudio.jobId, assetId: actualAudio.asset.id,
                sha256: actualAudio.asset.sha256, path: 'assets/combat.wav' },
            ];
            if (productionImportStage > 1 && productionImports.length < 3) {
              const previous = candidates[productionImportStage - 2];
              const importedDetail = local.store.list<ToolDetail>('tool-detail', owner)
                .find(d => d.toolCallId === 'main-production-import-' + (productionImportStage - 2))!;
              assert.equal(importedDetail.state, 'completed');
              assert.equal(importedDetail.projectId, project.id); assert.equal(importedDetail.sessionId, session.id);
              const raw = JSON.parse(local.store.get<{ text: string }>('tool-payload', importedDetail.id, owner)!.text);
              const imported = JSON.parse(raw.result.content[0].text);
              for (const key of ['jobId', 'assetId', 'path', 'sha256']) assert.equal(imported[key], previous[key]);
              assert.equal(hash(await readFile(join(project.root, previous.path))), previous.sha256);
              assert(text(body.messages).includes(previous.sha256), 'Main must receive the actual import result');
              productionImports.push({ ...previous, toolDetailRef: importedDetail.id });
            }
            if (productionImportStage <= candidates.length) {
              assert(toolNames.includes('import_generated_asset'));
              const candidate = candidates[productionImportStage - 1];
              const id = 'main-production-import-' + (productionImportStage - 1);
              let args: Record<string, unknown> = {
                jobId: candidate.jobId, path: candidate.path, expectedSha256: candidate.sha256,
              };
              if (plannedProduction && toolNames.length === 1 &&
                  body.tools![0].function.parameters?.additionalProperties === false &&
                  Object.keys(body.tools![0].function.parameters?.properties ?? {}).length === 0) {
                const focusLine = system.split('\n').find(line =>
                  line.startsWith('{"protocol":"LIGHTMAO_GAME_ASSET_HANDOFF_FOCUS_V4"'));
                assert(focusLine, 'Import follows the actual current handoff declaration');
                const focus = JSON.parse(focusLine);
                assert.equal(focus.candidates.length, 1);
                const bound = focus.candidates[0];
                assert.equal(bound.assetId, candidate.assetId);
                assert.equal(bound.importArgs.jobId, candidate.jobId);
                assert.equal(bound.importArgs.expectedSha256, candidate.sha256);
                assert.equal(focus.grantsPermissions, false); assert.equal(focus.grantsAcceptance, false);
                candidate.path = bound.importArgs.path; args = {};
                productionFocusImports.push({ id, key: focus.key, args: bound.importArgs });
              }
              productionImportPaths[productionImportStage - 1] = candidate.path;
              sse(response, call(id, 'import_generated_asset', args));
              productionImportStage++;
              return;
            }
            assert.equal(productionImports.length, 3);
            if (runtimeProduction) {
              if (productionRuntimeStage === 0) {
                assert(toolNames.includes('prepare_game_asset'));
                productionRuntimeStage++;
                sse(response, call('main-production-audio-runtime', 'prepare_game_asset', {
                  mode: 'web-audio-runtime', outputDir: 'assets/runtime/audio',
                }));
                return;
              }
              const runtimeDetail = local.store.list<ToolDetail>('tool-detail', owner)
                .find(d => d.toolCallId === 'main-production-audio-runtime')!;
              assert.equal(runtimeDetail.state, 'completed');
              const runtimeRaw = JSON.parse(local.store.get<{ text: string }>('tool-payload', runtimeDetail.id, owner)!.text);
              productionRuntimeReceipt = JSON.parse(runtimeRaw.result.content[0].text);
              assert.equal(productionRuntimeReceipt!.path, 'assets/runtime/audio/web-audio.mjs');
              assert.equal(hash(await readFile(join(project.root, productionRuntimeReceipt!.path))), productionRuntimeReceipt!.sha256);
              if (productionRuntimeStage === 1) {
                productionRuntimeStage++;
                sse(response, { role: 'assistant', tool_calls: [
                  ...(plannedProduction ? ['src/main.js'] : ['src/main.js', 'index.html']).map((path, index) => call(productionConsumerReadIds[index],
                    'read_file', { path, offset: 0, limit: 4000 }).tool_calls),
                ].flat().map((tool, index) => ({ ...tool, index })) });
                return;
              }
              if (productionRuntimeStage === 2) {
                const edits = (plannedProduction ? ['src/main.js'] : ['src/main.js', 'index.html']).map((path, index) => {
                  const detail = local.store.list<ToolDetail>('tool-detail', owner)
                    .find(d => d.toolCallId === 'main-production-read-consumer-' + index)!;
                  assert.equal(detail.state, 'completed');
                  const raw = JSON.parse(local.store.get<{ text: string }>('tool-payload', detail.id, owner)!.text);
                  const page = /^([^\n]+)\n<file_contents untrusted="true">\n([\s\S]*)\n<\/file_contents>$/u
                    .exec(raw.result.content[0].text);
                  assert(page, 'The original read_file page keeps its metadata and source wrapper');
                  const actual = { ...JSON.parse(page[1]), text: page[2] };
                  assert.equal(actual.nextOffset, null); assert.equal(hash(actual.text), actual.sha256);
                  assert.equal(actual.text, index ? '<!doctype html><title>Contract gate protocol fixture</title><canvas></canvas>'
                    : 'export const realMainOwnedModule = true;\n');
                  assert(body.messages.some(message => text(message.content).includes(actual.text)),
                    'Main must read actual entry bytes before wiring');
                  return call('main-production-wire-consumer-' + index, 'edit_file', {
                    ...(plannedProduction ? {} : { path }),
                    oldText: actual.text, newText: index ? productionPlaybackEntry : productionPlaybackMain,
                  }).tool_calls;
                }).flat();
                productionRuntimeStage++;
                sse(response, { role: 'assistant', tool_calls: edits.map((tool, index) => ({ ...tool, index })) });
                return;
              }
              if (plannedProduction && productionRuntimeStage === 3) {
                const edit = local.store.list<ToolDetail>('tool-detail', owner)
                  .find(d => d.toolCallId === 'main-production-wire-consumer-0')!;
                assert.equal(edit.state, 'completed');
                assert.equal(await readFile(join(project.root, 'src/main.js'), 'utf8'), productionPlaybackMain);
                assert(toolNames.includes('update_plan'));
                const id = 'main-production-entry-plan';
                productionPlanCalls.push(id);
                productionRuntimeStage = 4;
                sse(response, call(id, 'update_plan', {
                  ...productionPlan, steps: productionPlan.steps.map(step =>
                    step.id === 'production-consume' ? {
                      ...step, text: '已沿原回执导入并接线src/main.js；读取并接通index.html中的真实按钮和模块入口',
                      editTarget: { path: 'index.html', contextPaths: ['src/main.js'] },
                    } : step),
                }));
                return;
              }
              if (plannedProduction && productionRuntimeStage === 4) {
                if (!toolNames.includes('read_file') && toolNames.includes('edit_file')) {
                  const focusLine = system.split('\n').find(line =>
                    line.startsWith('{"protocol":"LIGHTMAO_GOAL_EXECUTION_FOCUS_V1"'));
                  assert(focusLine);
                  const focus = JSON.parse(focusLine);
                  assert.equal(focus.editBinding.path, 'index.html');
                  const page = focus.pages.find((page: any) => page.path === 'index.html');
                  assert(page); assert.equal(page.offset, 0); assert.equal(page.end, page.totalChars);
                  assert.equal(hash(page.contents), focus.editBinding.expectedSha256);
                  assert.equal(page.fileSha256, focus.editBinding.expectedSha256);
                  assert.equal(page.contents, '<!doctype html><title>Contract gate protocol fixture</title><canvas></canvas>');
                  const original = local.store.get<ToolDetail>('tool-detail', page.ref, owner)!;
                  assert.equal(original.name, 'read_file'); assert.equal(original.state, 'completed');
                  productionConsumerReadIds[1] = original.toolCallId;
                  productionEntryFocusReuse = { key: focus.key, readRef: page.ref, sha256: page.fileSha256 };
                  productionRuntimeStage = 6;
                  sse(response, call('main-production-wire-consumer-1', 'edit_file', {
                    oldText: page.contents, newText: productionPlaybackEntry,
                  }));
                  return;
                }
                assert(toolNames.includes('read_file'));
                productionRuntimeStage = 5;
                sse(response, call(productionConsumerReadIds[1], 'read_file', {
                  path: 'index.html', offset: 0, limit: 4000,
                }));
                return;
              }
              if (plannedProduction && productionRuntimeStage === 5) {
                const detail = local.store.list<ToolDetail>('tool-detail', owner)
                  .find(d => d.toolCallId === productionConsumerReadIds[1])!;
                assert.equal(detail.state, 'completed');
                const raw = JSON.parse(local.store.get<{ text: string }>('tool-payload', detail.id, owner)!.text);
                const page = /^([^\n]+)\n<file_contents untrusted="true">\n([\s\S]*)\n<\/file_contents>$/u
                  .exec(raw.result.content[0].text);
                assert(page); const actual = { ...JSON.parse(page[1]), text: page[2] };
                assert.equal(actual.nextOffset, null); assert.equal(hash(actual.text), actual.sha256);
                assert.equal(actual.text, '<!doctype html><title>Contract gate protocol fixture</title><canvas></canvas>');
                assert(body.messages.some(message => text(message.content).includes(actual.text)));
                assert(toolNames.includes('edit_file'));
                productionRuntimeStage = 6;
                sse(response, call('main-production-wire-consumer-1', 'edit_file', {
                  path: 'index.html', oldText: actual.text, newText: productionPlaybackEntry,
                }));
                return;
              }
              for (const [index, path] of ['src/main.js', 'index.html'].entries()) {
                const detail = local.store.list<ToolDetail>('tool-detail', owner)
                  .find(d => d.toolCallId === 'main-production-wire-consumer-' + index)!;
                assert.equal(detail.state, 'completed');
                assert.equal(await readFile(join(project.root, path), 'utf8'), index ? productionPlaybackEntry : productionPlaybackMain);
              }
            }
          }
          sse(response, { role: 'assistant', content: '原候选和未完成职责已读取，游戏仍待真实验收。' });
        } else if (nativeGodot && (turn === 5 || turn === 6)) {
          assert(toolNames.includes('run_godot'));
          if (turn === 6) {
            const jobs = local.store.list<any>('engine-job', owner);
            assert.equal(jobs.length, 1);
            assert.equal(jobs[0].action, 'validate');
            assert.equal(jobs[0].status, 'completed', JSON.stringify(jobs[0]));
          }
          sse(response, call('native-godot-' + turn, 'run_godot', {
            action: turn === 5 ? 'validate' : 'run', frames: 2, timeoutSeconds: 30,
          }));
        } else {
          assert.equal(turn, nativeGodot ? 7 : 5);
          if (nativeGodot) {
            const jobs = local.store.list<any>('engine-job', owner);
            assert.equal(jobs.length, 2);
            assert(jobs.every(job => job.status === 'completed'), JSON.stringify(jobs));
            assert.deepEqual(new Set(jobs.map(job => job.action)), new Set(['validate', 'run']));
          }
          sse(response, {
            role: 'assistant',
            content: '契约与入口已落盘，子模块尚未合并和验收，游戏未完成。',
          });
        }
      } catch (error) {
        if (response.destroyed) return;
        errors.push(error instanceof Error ? error.stack || error.message : String(error));
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ error: 'isolated contract-gate fixture rejected a request' }),
        );
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await ((frozen?.createApi ?? createApi) as typeof createApi)({
      dataDir: dir,
      demo: true,
      arkKey: 'unbilled-contract-prerequisite-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    api.app.addHook('onRequest', async (req) => {
      if (
        req.method === 'POST' &&
        (req.url === '/api/generations' || req.url === '/api/perception')
      )
        paidSubmissions++;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await ((frozen?.createLocalAgent ?? createLocalAgent) as typeof createLocalAgent)({
      dataDir: dir,
      apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
      tickMs: 3600000,
      ...(nativeGodot ? { godotPath: join(process.cwd(),
        '.lightmao/tools/godot/4.7.2/Godot.app') } : {}),
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      owner = login.user.id;
      fixtureToken = login.token;
      const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['writer', 'collaboration', 'image-generation',
        ...(parentPromptReviews || incrementalArt ? ['perception'] : []),
        ...(nativeGodot ? ['godot'] : [])]) {
        const configured = await api.app.inject({
          method: 'PATCH',
          url: `/api/plugins/${id}`,
          headers,
          payload: { installed: true, enabled: true },
        });
        assert.equal(configured.statusCode, 200, configured.body);
      }
      await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
      project = (
        await local.app.inject({
          method: 'POST',
          url: '/local/projects',
          headers,
          payload: { name: 'Contract gate protocol fixture', engine: three ? 'Three.js' : godot ? 'Godot' : 'Web', description: '' },
        })
      ).json<Project>();
      session = (
        await local.app.inject({
          method: 'POST',
          url: '/local/sessions',
          headers,
          payload: { projectId: project.id },
        })
      ).json<SessionView>();
      const sourceBytes = Buffer.from('Explicit unbilled protocol fixture; not actual game footage.');
      const frameBytes = encodePng({ width: 8, height: 8,
        data: Buffer.from(Array.from({ length: 64 }, () => [0, 60, 160, 255]).flat()) });
      const frameSha = parentPromptReviews || incrementalArt ? hash(frameBytes) :
          hash('explicit seeded frame receipt; not a real game quality sample'),
        sourceSha = parentPromptReviews || incrementalArt ? hash(sourceBytes) : hash('explicit selected reference protocol fixture');
      const visionId = randomUUID();
      reference = {
        id: randomUUID(),
        projectId: project.id,
        name: 'Owned selected reference protocol fixture',
        mime: 'video/mp4',
        sha256: sourceSha,
        bytes: parentPromptReviews || incrementalArt ? sourceBytes.length : 1234,
        createdAt: new Date().toISOString(),
        status: 'ready',
        frames: [{ id: 'sample-01', seconds: 0, sha256: frameSha, bytes: parentPromptReviews || incrementalArt ? frameBytes.length : 200 }],
        audios: [],
        analyses: [{ purpose: 'vision', status: 'completed', jobId: visionId }],
        width: 540,
        height: 1168,
      };
      if (parentPromptReviews || incrementalArt) {
        const folder = join(dir, 'reference-media', hash(owner), reference.id);
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, 'original'), sourceBytes);
        await writeFile(join(folder, 'sample-01.jpg'), frameBytes);
      }
      local.store.put('reference-media', owner, { ...reference, ownerId: owner });
      const vision: PerceptionJob = {
        id: visionId,
        projectId: project.id,
        sessionId: session.id,
        requestId: reference.id + ':vision',
        model: 'unbilled-seeded-protocol-receipt',
        purpose: 'vision',
        status: 'completed',
        createdAt: reference.createdAt,
        updatedAt: reference.createdAt,
        sourceVersion: sourceSha,
        inputSha256: hash('fixture perception input'),
        inputManifest: [
          { id: 'reference-sample-01', kind: 'image', sha256: frameSha,
            bytes: parentPromptReviews || incrementalArt ? frameBytes.length : 200, seconds: 0 },
        ],
        outputSha256: hash('fixture provider JSON'),
        result: {
          summary: 'Explicit seeded protocol evidence only.',
          observations: [
            {
              evidenceId: 'reference-sample-01',
              text: 'Fixture reference shows a blue field; game mechanics remain unknown.',
              confidence: 1,
            },
          ],
          unknowns: ['Actual game mechanics/quality are not measured in this protocol fixture.'],
        },
      };
      if (evidenceMode === 'window') {
        reference.analyses = [];
        local.store.put('reference-media', owner, { ...reference, ownerId: owner });
        const windowId = hash('native contract window fixture');
        const frames = [0, 1].map((index) => ({
          seconds: index, requestedSeconds: index,
          sha256: index ? hash('second actual fixture frame') : frameSha,
          bytes: 200,
        }));
        vision.requestId = 'reference-window:' + windowId;
        vision.runId = 'original-window-fixture-run';
        vision.inputManifest = frames.map((frame, index) => ({
          id: 'reference-motion-' + index, kind: 'image',
          sha256: frame.sha256, bytes: frame.bytes, seconds: frame.seconds,
        }));
        vision.result!.observations[0].evidenceId = 'reference-motion-0';
        local.store.put('reference-window-observation-intent', owner, {
          id: windowId, ownerId: owner, projectId: project.id, sessionId: session.id,
          runId: vision.runId, requestId: vision.requestId, jobId: vision.id,
          referenceId: reference.id, sourceVersion: sourceSha, purpose: 'vision',
          sample: {
            pipelineVersion: 'attachment-video-visible-v1',
            sourceSha256: sourceSha, decoderSha256: hash('fixture decoder'),
            durationSeconds: 2, width: reference.width, height: reference.height,
            samplesOnly: true, audioAnalyzed: false,
            window: { startSeconds: 0, durationSeconds: 1, frameCount: 2 },
            frames,
          },
        });
      }
      api.store.put('perception-job', owner, {
        ...vision,
        ownerId: owner,
        key: 'explicit-seeded-fixture',
      });
      if (evidenceMode.startsWith('audio-')) {
        const audioSha = hash('explicit owned audio fixture bytes');
        const audio: PerceptionJob = {
          ...vision, id: randomUUID(), purpose: 'audio', runId: 'original-audio-fixture-run',
          requestId: `reference:${reference.id}:audio`,
          inputSha256: hash('fixture original audio model input'),
          outputSha256: hash('fixture original audio model output'),
          inputManifest: [{ id: 'audio-0', kind: 'audio', sha256: audioSha, bytes: 48044,
            seconds: 0, durationSeconds: 1 }],
          result: { summary: 'Fixture audio observation only.',
            observations: [{ evidenceId: 'audio-0', text: 'Fixture audio contains a steady tone.',
              confidence: 1 }],
            unknowns: ['This fixture never establishes game audio fidelity.'] },
        };
        reference.audios = [{ id: 'audio-0', sha256: audioSha, bytes: 48044,
          offsetSeconds: 0, durationSeconds: 1 }];
        if (evidenceMode === 'audio-window') {
          const id = hash('native contract original audio window fixture');
          audio.requestId = `reference-window:${id}`;
          audio.inputManifest[0].id = 'reference-audio';
          audio.inputManifest[0].seconds = 2;
          audio.result!.observations[0].evidenceId = 'reference-audio';
          local.store.put('reference-window-observation-intent', owner, {
            id, ownerId: owner, projectId: project.id, sessionId: session.id,
            runId: audio.runId, requestId: audio.requestId, jobId: audio.id,
            referenceId: reference.id, sourceVersion: sourceSha, purpose: 'audio',
            sample: {
              pipelineVersion: 'reference-audio-window-v1', sourceSha256: sourceSha,
              decoderSha256: hash('fixture decoder'),
              window: { startSeconds: 2, durationSeconds: 1 },
              audio: { id: 'reference-audio', offsetSeconds: 2, durationSeconds: 1,
                sha256: audioSha, bytes: 48044, sampleRate: 24000, channels: 1,
                frameCount: 24000, rms: 0.08, peak: 0.125, silent: false },
            },
          });
        } else reference.analyses!.push({ purpose: 'audio', status: 'completed', jobId: audio.id });
        local.store.put('reference-media', owner, { ...reference, ownerId: owner });
        api.store.put('perception-job', owner, {
          ...audio, ownerId: owner, key: 'explicit-seeded-audio-fixture',
        });
      }
      initialRunRequest = {
        mode: 'ark', prompt: objective, referenceIds: [reference.id],
        ...(defaultProduction ? {} : {
          workMode: 'goal',
          goalOptions: { evidencePolicy: 'artifact', mediaBudget: { image: 0, video: 0 } },
        }),
      };
      const started = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${session.id}/runs`,
        headers,
        payload: initialRunRequest,
      });
      assert.equal(started.statusCode, 200, started.body);
      const runId = started.json<Run>().id;
      if (defaultProduction) {
        assert.equal(started.json<Run>().workMode, 'goal');
        const admitted = local.workflows.goal(owner, session.id)!;
        assert.equal(admitted.evidencePolicy, 'playtest'); assert.equal(admitted.visualMinScore, 90);
      }
      const until = async (predicate: () => boolean, label: string) => {
        const end = Date.now() + (nativeGodot ? 90000 : incrementalArt ? 45000 : 15000);
        while (!predicate() && Date.now() < end && !errors.length) await delay(15);
        assert.deepEqual(errors, []);
        assert(
          predicate(),
          label +
            ': ' +
            JSON.stringify({
              mainCalls,
              contractChecks,
              children: [...childRoles],
              goal: local.workflows.goal(owner, session.id),
            }),
        );
      };
      await until(
        () =>
          local.store.get<Run>('run', runId, owner)?.status === 'completed' &&
          childRoles.size === (incrementalArt ? 3 : 2) && (!parentPromptReviews || originalReviewRead),
        'real main did not reach its checked contract/entry handoff',
      );
      if (importProduction && productionImports.length < 3) {
        const carry = local.workflows.goal(owner, session.id)!;
        assert.equal(carry.status, 'reviewing', 'bounded Main work must resume through its existing review');
        const { intent } = local.workflows.startReview(owner, session.id, carry.revision);
        local.workflows.recordReview(owner, session.id, intent.id, {
          action: 'continue', summary: '继续原制作报告中的剩余素材导入，保留已导入字节、原任务及未完成职责。',
          alternatives: ['不重复生成，不改变已冻结的游戏职责或媒体预算。'],
        });
        const continued = await local.app.inject({
          method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
          payload: { prompt: '继续', mode: 'ark',
            workMode: 'goal', referenceIds: [reference.id] },
        });
        assert.equal(continued.statusCode, 200, continued.body);
        productionContinuationRuns.push(continued.json<Run>().id);
        await until(() => local.store.get<Run>('run', productionContinuationRuns[0], owner)?.status === 'completed',
          'remaining material import did not continue through the original bounded lifecycle');
      }
      if (runtimeProduction) {
        assert.equal(productionImports.length, 3);
        assert.equal(productionRuntimeStage, plannedProduction ? 6 : 3);
        productionPlayback = await captureNativeProductionPlayback(project.root, dir,
          [productionImports[0].path, productionImports[1].path]);
      }
      if (evidenceMode === 'main-creation-present' && !restoredTools) {
        // An external source change ends this window with its host report.
        // Continue through the real review/rebase lifecycle instead of
        // assuming an ordinary request can be issued on the stale source.
        const changedGoal = local.workflows.goal(owner, session.id)!;
        assert.equal(changedGoal.status, 'reviewing');
        const { intent } = local.workflows.startReview(owner, session.id, changedGoal.revision);
        local.workflows.recordReview(owner, session.id, intent.id, {
          action: 'continue', summary: '保留外部更新，按当前源码重建只读核对计划。',
          alternatives: ['入口已经存在，旧创建请求不能覆写它。'],
        });
        const resumed = await local.app.inject({
          method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
          payload: { prompt: '继续', mode: 'ark', workMode: 'goal', referenceIds: [reference.id] },
        });
        assert.equal(resumed.statusCode, 200, resumed.body);
        const resumedId = resumed.json<Run>().id;
        await until(() => local.store.get<Run>('run', resumedId, owner)?.status !== 'running',
          'changed source did not resume through the checked plan rebase');
        assert.equal(local.store.get<Run>('run', resumedId, owner)?.status, 'completed');
      }
      assert.equal(contractChecks, 1);
      assert.equal(local.collaboration.tasks(owner, session.id).length, 3);
      assert.equal(
        local.store
          .list<{ type: string }>('event', owner)
          .filter((event) => event.type === 'host.game_contract_prerequisite').length,
        9,
      );
      assert.equal(
        local.store
          .list<ToolDetail>('tool-detail', owner)
          .filter(
            (detail) =>
              detail.runId === runId &&
              detail.name === 'write_file' &&
              detail.state === 'completed',
          ).length,
        mainCreation ? (creationRefused ? 5 : stagedTwo ? 7 : 6) : godot ? 5 : 4,
      );
      await assert.rejects(access(join(project.root, blockedCode)));
      if (runtimeProduction)
        assert.equal(await readFile(join(project.root, entryPath), 'utf8'), productionPlaybackEntry);
      else assert.match(await readFile(join(project.root, entryPath), 'utf8'), /Contract gate/);
      if (!creationRefused)
        assert.match(await readFile(join(project.root, mainPath), 'utf8'), /realMainOwnedModule/);
      else if (evidenceMode === 'main-creation-present')
        assert.equal(await readFile(join(project.root, 'src/main.js'), 'utf8'), externalMain);
      else
        await assert.rejects(access(join(project.root, 'src/main.js')));
      assert.equal(
        await readFile(join(project.root, 'docs/game-contract.json'), 'utf8'),
        frozenContract,
      );
      if (mainCreation) {
        assert.equal(creations, stagedTwo ? 2 : 1);
        assert.equal(restoredTools, true);
        if (!creationRefused)
          assert.equal(await readFile(join(project.root, 'src/main.js'), 'utf8'), createdMain);
        for (const dep of dependencies)
          assert.equal(await readFile(join(project.root, dep.path), 'utf8'), dep.content);
        const requests = local.store.list<TraceEvent>('trace-event', owner)
          .filter(event => event.kind === 'model.request' &&
            local.store.get<Run>('run', event.traceId, owner)?.sessionId === session.id);
        assert.equal(requests.length, mainWires.length);
        for (const [index, event] of requests.entries()) {
          const payload = local.store.get<{ text: string }>('trace-payload', event.payloadRef!, owner)!;
          assert.equal(hash(payload.text), event.payloadSha256);
          const wire = JSON.parse(payload.text);
          assert.deepEqual(wire.messages, mainWires[index].messages);
          assert.deepEqual(wire.tools ?? [], mainWires[index].tools ?? []);
        }
        const creation = local.store.list<ToolDetail>('tool-detail', owner)
          .find(detail => detail.toolCallId === 'create-ordinary-main-entry')!;
        const payload = JSON.parse(local.store.get<{ text: string }>('tool-payload', creation.id, owner)!.text);
        assert.deepEqual(payload.arguments, creationRefused
          ? { content: createdMain }
          : { path: 'src/main.js', content: createdMain, createOnly: true });
        if (creationRefused) {
          assert.equal(creation.state, 'failed');
          assert.equal(creation.isError, true);
          assert.deepEqual(payload.result.details, {}, 'SDK host refusal retains its original error result');
          if (evidenceMode === 'main-creation-plan-change')
            assert.match(text(payload.result.content), /本次仅创建宿主绑定的缺失文件/u);
          if (evidenceMode === 'main-creation-lease') {
            const notice = JSON.parse(payload.result.content[0].text);
            assert.equal(notice.code, 'RESOURCE_LEASE_WAIT');
            assert.equal(notice.not_executed, true);
            assert.equal(notice.path, 'src/main.js');
          }
          if (evidenceMode === 'main-creation-present') {
            assert.equal(externalRead && externalReplanned, true);
            assert(local.store.list<TraceEvent>('trace-event', owner).some(event =>
              event.traceId === runId && event.kind === 'environment.checkpoint' && event.status === 'blocked'));
          }
        } else {
          assert.equal(creation.state, 'completed');
          assert.equal(creation.isError, false);
        }
        const focuses = local.store.list<any>('goal-execution-focus', owner);
        assert.equal(focuses.length, stagedTwo ? 2 : 1);
        if (stagedTwo) {
          assert.equal(await readFile(join(project.root, bridge.path), 'utf8'), bridge.content);
          const bridgeWrite = local.store.list<ToolDetail>('tool-detail', owner)
            .find(detail => detail.toolCallId === 'create-staged-main-bridge')!;
          assert.equal(bridgeWrite.state, 'completed');
          const archive = JSON.parse(local.store.get<{ text: string }>('tool-payload', bridgeWrite.id, owner)!.text);
          assert.deepEqual(archive.arguments, { path: bridge.path, content: bridge.content, createOnly: true });
          assert.equal(focuses[0].createTarget, bridge.path);
          assert.notEqual(focuses[0].sourceVersion, focuses[1].sourceVersion);
          assert.notEqual(focuses[0].id, focuses[1].id);
        }
        assert.equal(focuses.at(-1).createTarget, 'src/main.js');
        assert.equal(!!focuses.at(-1).dispatched, evidenceMode !== 'main-creation-plan-change');
        const exitAuthentication = frozenRoot
          ? await authenticateReferenceRuntime(frozenRoot, frozenSha) : null;
        if (process.env.LIGHTMAO_FRONTEND_DISPATCH_NATIVE_EVIDENCE) {
          const runIds = new Set(local.store.list<Run>('run', owner)
            .filter(run => run.sessionId === session.id).map(run => run.id));
          const events = local.store.list<TraceEvent>('trace-event', owner)
            .filter(event => runIds.has(event.traceId));
          const payloadRefs = new Set(events.map(event => event.payloadRef).filter(Boolean));
          const writes = local.store.list<ToolDetail>('tool-detail', owner)
            .filter(detail => ['create-ordinary-main-entry', 'create-staged-main-bridge'].includes(detail.toolCallId));
          await writeFile(join(process.env.LIGHTMAO_FRONTEND_DISPATCH_NATIVE_EVIDENCE,
            evidenceMode + '.json'), JSON.stringify({
            protocol: 'lightmao-frozen-main-creation-native-v1', evidenceMode,
            runtime: frozen?.identity ?? { mode: 'source' }, exitAuthentication,
            authoredDiagnosticOnly: true, passed: true, attempts: creations,
            completedCreations: creationRefused ? 0 : stagedTwo ? 2 : 1, restoredTools,
            originalMainRequests: requests.map(event => ({
              event, payload: local.store.get('trace-payload', event.payloadRef!, owner),
            })),
            upstreamMainWires: mainWires,
            matchedRequestFields: ['messages', 'tools'], focuses,
            traceSnapshot: {
              events, heads: [...runIds].map(id => local.store.get('trace-head', id, owner)),
              payloads: [...payloadRefs].map(id => local.store.get('trace-payload', id!, owner)),
            },
            writes: writes.map(detail => ({
              detail, payload: local.store.get('tool-payload', detail.id, owner),
            })),
            productionBudgetsChanged: false, grantsAcceptance: false,
          }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        }
        console.log(JSON.stringify({ proof: 'ordinary-main-creation-native', evidenceMode,
          runtimeSha256: frozen?.identity.mode === 'frozen-release' ? frozen.identity.sha256 : null,
          dependencyHashes: dependencies.map(dep => hash(dep.content)),
          ...(creationRefused ? {} : { mainSha256: hash(createdMain) }),
          attempts: creations, completedCreations: creationRefused ? 0 : stagedTwo ? 2 : 1,
          restoredTools, archivedWires: requests.length, grantsAcceptance: false }));
      }
      const protectedDetail = local.store
        .list<ToolDetail>('tool-detail', owner)
        .find((detail) => detail.toolCallId === 'unnecessary-contract-rewrite')!;
      assert.equal(protectedDetail.state, 'failed');
      const protectedPayload = JSON.parse(
        local.store.get<{ text: string }>('tool-payload', protectedDetail.id, owner)!.text,
      );
      const protectedNotice = JSON.parse(protectedPayload.result.content[0].text);
      assert.equal(protectedNotice.code, 'GAME_CONTRACT_IN_USE');
      assert.equal(protectedNotice.nextAction, 'continue_frozen_contract');
      assert.equal(protectedPayload.result.details.not_executed, true);
      assert.match(protectedNotice.reason, /现有契约未被本调用改变/u);
      for (const [callId, path] of [
        ['replace-gameplay-in-other-directory', 'src/state.js'],
        ['replace-renderer-in-other-directory', 'src/render.js'],
      ]) {
        await assert.rejects(access(join(project.root, path)));
        const detail = local.store
          .list<ToolDetail>('tool-detail', owner)
          .find((item) => item.toolCallId === callId)!;
        assert.equal(detail.state, 'failed');
        const payload = JSON.parse(
          local.store.get<{ text: string }>('tool-payload', detail.id, owner)!.text,
        );
        const notice = JSON.parse(payload.result.content[0].text);
        assert.equal(notice.code, 'GAME_MAIN_SCOPE_MISMATCH');
        assert.equal(notice.nextAction, 'reconcile_role_ownership');
        assert.equal(payload.result.details.not_executed, true);
        assert(notice.allowedMainPaths.includes(entryPath));
        assert(notice.allowedMainPaths.includes(mainPath));
      }
      const activeTasks = local.collaboration.tasks(owner, session.id);
      assert.equal(activeTasks.filter((task) => task.status === 'running').length, 2);
      assert.equal(activeTasks.filter((task) => task.status === 'queued').length, incrementalArt ? 0 : 1);
      assert(
        activeTasks.every((task) => task.sourceBinding?.contractSha256 === hash(frozenContract)),
      );
      const expectedOrder = productionOrderControl
        ? ['assets', 'gameplay', 'framework'] : ['assets', 'framework', 'gameplay'];
      assert.deepEqual(activeTasks.map(task => task.role.id), expectedOrder);
      assert.deepEqual(activeTasks.map(task => task.status), incrementalArt
        ? ['reported', 'running', 'running'] : ['running', 'running', 'queued']);
      assert.deepEqual([...childRoles].sort(), (incrementalArt ? expectedOrder : expectedOrder.slice(0, 2)).sort());
      assert.deepEqual(local.collaboration.plan(owner, session.id)?.roles.map(role => role.id),
        ['assets', 'gameplay', 'framework']);
      if (three && !productionOrderControl)
        await until(() => frameworkCalls === 3, 'initial renderer did not load its frozen library');
      initialProduction = {
        observedAt: new Date().toISOString(), tasks: activeTasks,
        startedRoles: [...childRoles].sort(), frameworkCalls,
      };
      if (three) {
        // The control retains its original renderer queue. The new runtime
        // must produce these bytes before any fixture worker is cancelled.
        if (productionOrderControl) {
          await local.collaboration.cancel(owner, project.id, activeTasks.find(task => task.role.id === 'assets')!.id);
          await until(() => frameworkCalls === 3, 'control queued renderer did not load its frozen library');
        }
        const dispatch = local.store.list<any>('game-collaboration-dispatch', owner)[0];
        assert.equal(dispatch.status, 'started');
        assert.equal(dispatch.sourceDependency.version, '0.187.0');
        assert.equal(dispatch.sourceDependency.reused, false);
        const detail = local.store.get<ToolDetail>('tool-detail', dispatch.sourceDependency.toolDetailRef, owner)!;
        assert.equal(detail.name, 'prepare_frontend_engine');
        assert.equal(detail.state, 'completed');
        assert.equal(detail.isError, false);
        assert(detail.toolCallId.startsWith('host-shared-frontend-'));
        assert.equal(detail.runId, runId);
        assert.equal(local.store.list<ToolDetail>('tool-detail', owner).filter(
          entry => entry.name === 'prepare_frontend_engine').length, 1);
        const framework = activeTasks.find(task => task.role.id === 'framework')!;
        const privateRoot = join(dir, 'collaboration', owner, framework.id, 'project');
        assert.equal(await readFile(join(privateRoot, 'src/runtime/render.js'), 'utf8'), rendererSource);
        await assert.rejects(access(join(project.root, 'src/runtime/render.js')));
        const executor = new IsolatedExecutor(join(dir, 'proof-worker'));
        const files = await executor.file<EngineSnapshot>(privateRoot, false, 'fingerprint_project', {});
        await executor.close();
        assert.deepEqual(files.files.filter(file => file.path !== 'src/runtime/render.js'),
          local.store.get<{ snapshot: EngineSnapshot }>('subagent-base', framework.id, owner)!.snapshot.files);
        for (const file of dispatch.sourceDependency.files)
          assert.equal(hash(await readFile(join(privateRoot, file.path), 'utf8')), file.sha256);
        // The wrapper serves only this private module and its exact frozen library.
        // It neither edits the child nor supplies gameplay or completion evidence.
        const prefix = '/' + hash(privateRoot).slice(0, 48) + '/';
        const wrapper = createServer(async (req, res) => {
          const path = req.url?.startsWith(prefix) ? req.url.slice(prefix.length) : undefined;
          if (path === 'index.html') {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end(`<script data-lightmao-playtest type="application/json"></script>
<script type="module">import{render}from'./src/runtime/render.js';
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:render()});</script>`);
          } else if (['src/runtime/render.js', 'vendor/three/three.mjs'].includes(path || '')) {
            res.writeHead(200, { 'content-type': 'text/javascript' });
            res.end(await readFile(join(privateRoot, path!)));
          } else { res.writeHead(404); res.end(); }
        });
        await new Promise<void>(done => wrapper.listen(0, '127.0.0.1', done));
        const driver = new BrowserDriver(join(dir, 'dependency-browser-proof'), undefined,
          frozenRoot ? join(frozenRoot, 'dist/agent') : undefined);
        try {
          let observation = (await driver.init(`http://127.0.0.1:${(wrapper.address() as { port: number }).port}${prefix}index.html`)).observation;
          for (let i = 0; i < 40 && !observation.gameState?.version; i++) {
            await delay(25); observation = await driver.observe();
          }
          assert.equal(observation.gameState?.version, '187');
          assert(Number(observation.gameState?.triangles) >= 12);
          assert.match(String(observation.gameState?.renderer), /WebGL/);
          const capture = await driver.screenshot();
          assert.deepEqual(capture.errors, []);
          const pixels = await decodePng(Buffer.from(capture.base64, 'base64'));
          let orange = 0;
          for (let i = 0; i < pixels.data.length; i += 4)
            if (pixels.data[i] > 180 && pixels.data[i + 1] > 40 &&
              pixels.data[i + 1] < 180 && pixels.data[i + 2] < 100) orange++;
          assert(orange > 1000);
          if (retainProductionEvidence) {
            const bytes = Buffer.from(capture.base64, 'base64');
            const screenshotPath = join(dir, 'initial-renderer.png');
            await writeFile(screenshotPath, bytes, { flag: 'wx', mode: 0o600 });
            initialRendererProof = {
              screenshotPath, screenshotSha256: createHash('sha256').update(bytes).digest('hex'),
              width: pixels.width, height: pixels.height, orangePixels: orange,
              state: observation.gameState, pageErrors: capture.errors,
              sourceSha256: hash(rendererSource), observedAt: new Date().toISOString(),
            };
          }
          if (process.env.LIGHTMAO_FRONTEND_DISPATCH_NATIVE_EVIDENCE) {
            const evidence = process.env.LIGHTMAO_FRONTEND_DISPATCH_NATIVE_EVIDENCE;
            await writeFile(join(evidence, 'screenshot.png'), Buffer.from(capture.base64, 'base64'));
            await writeFile(join(evidence, 'receipt.json'), JSON.stringify({
              protocol: 'lightmao-frozen-source-dependency-native-v1',
              runtime: frozen?.identity ?? { mode: 'source' },
              exitAuthentication: frozenRoot
                ? await authenticateReferenceRuntime(frozenRoot, frozenSha) : null,
              sourceDependency: dispatch.sourceDependency,
              baseline: local.store.get<{ snapshot: EngineSnapshot }>('subagent-base', framework.id, owner)!.snapshot,
              actualChildSourceSha256: hash(rendererSource),
              childChangedFiles: ['src/runtime/render.js'],
              actualBrowser: { state: observation.gameState, orangePixels: orange,
                screenshotSha256: createHash('sha256').update(Buffer.from(capture.base64, 'base64')).digest('hex'),
                pageErrors: capture.errors },
              installerCalls: 1, providerRequests: 'explicit unbilled local fixture only',
              productionBudgetsChanged: false, authoredDiagnosticOnly: true,
              grantsAcceptance: false, passed: true,
            }, null, 2) + '\n');
          }
          console.log(JSON.stringify({ proof: 'native-frozen-child-library', version: '0.187.0',
            triangles: observation.gameState.triangles, orangePixels: orange,
            installerCalls: 1, childChangedFiles: ['src/runtime/render.js'], grantsAcceptance: false }));
        } finally {
          await driver.close(); wrapper.closeAllConnections();
          await new Promise<void>(done => wrapper.close(() => done()));
        }
      } else {
        assert(local.store.list<any>('game-collaboration-dispatch', owner)
          .every(dispatch => !dispatch.sourceDependency));
        assert(!local.store.list<ToolDetail>('tool-detail', owner)
          .some(detail => detail.name === 'prepare_frontend_engine'));
      }
      const goal = local.workflows.goal(owner, session.id)!;
      assert.equal(goal.status, 'reviewing');
      assert.equal(goal.completion, undefined);
      await local.collaboration.cancelSession(owner, session.id);
      assert.equal(local.collaboration.hasActive(owner, session.id), false);
      assert.equal(paidSubmissions, parentPromptReviews ? 1 : 0);
      if (parentPromptReviews) {
        assert.equal(reviewSubmissions, 1);
        assert.equal(artRequests, 2);
        assert.equal(originalReviewRead, true);
        assert.deepEqual(childReviewReceipts[0], childReviewReceipts[1]);
      }
      assert.equal(goal.supervision?.intervalRounds, 12);
      if (incrementalArt) assert(artSubmitted && mainReadProduction);
      const plannedProductionCalls = plannedProduction
        ? productionFocusReads.length + productionPlanCalls.filter(id => id.includes('refresh')).length +
          3 - Number(productionConsumerReadIds[1].startsWith('main-production-focused-read-'))
        : 0;
      assert.equal(mainCalls, incrementalArt ? 7 + Math.ceil(productionText.length / 4000) + (importProduction ? 4 : 0) + (runtimeProduction ? 3 : 0) + plannedProductionCalls : mainCreation ? (externalReplanned ? 9 : stagedTwo ? 8 : 7) : nativeGodot ? 8 : godot ? 6 : 5,
        'the reference-game window reaches its natural handoff');
      assert(reports <= 1);
      assert.deepEqual(errors, []);
      if (evidenceMode === 'overview') {
        const reviewKinds = [
          'game-contract-review-request', 'game-contract-review-response', 'game-contract-review-result',
        ];
        const historicalReviews = reviewKinds.map((kind) => local.store.list<any>(kind, owner));
        const dispatch = local.store.list<any>('game-collaboration-dispatch', owner)[0];
        const tasks = local.collaboration.tasks(owner, session.id);
        const plan = local.collaboration.plan(owner, session.id);
        const { intent } = local.workflows.startReview(owner, session.id, goal.revision);
        local.workflows.recordReview(owner, session.id, intent.id, {
          action: 'continue',
          summary: '旧分派已明确结算；修订现有开发合同的未知记录，然后核对独立语义校核。',
          alternatives: ['按真实写入见证校核当前合同，实际游戏仍需后续验收。'],
        });
        local.workflows.plan(owner, session.id, project.id, {
          objective, steps: [{
            id: 'contract-correction', status: 'in_progress',
            text: '修订开发合同的未知记录并核对当前独立校核',
            acceptance: '取得当前合同的独立校核；游戏运行另行验收',
            editTarget: { path: 'docs/game-contract.json' },
          }],
        });
        revalidating = true;
        const response = await local.app.inject({
          method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
          payload: { prompt: '继续', mode: 'ark', workMode: 'goal', referenceIds: [reference.id] },
        });
        assert.equal(response.statusCode, 200, response.body);
        const revisionRun = response.json<Run>();
        await until(
          () => local.store.get<Run>('run', revisionRun.id, owner)?.status !== 'running',
          'native Agent did not finish the witnessed contract correction and revalidation',
        );
        assert.equal(local.store.get<Run>('run', revisionRun.id, owner)?.status, 'completed');
        assert.equal(revisionEdits, 1);
        assert(revisionRequests >= 2);
        assert.equal(sawCurrentApproval, true);
        assert.equal(contractChecks, 2);
        const correctedText = await readFile(join(project.root, 'docs/game-contract.json'), 'utf8');
        assert.deepEqual(JSON.parse(correctedText).unknowns, [
          'Exact skill coefficients are not visible in this fixture.',
        ]);
        assert.equal(local.store.list('game-collaboration-dispatch', owner).length, 1);
        assert.deepEqual(local.store.get('game-collaboration-dispatch', dispatch.id, owner), dispatch);
        assert.deepEqual(local.collaboration.tasks(owner, session.id), tasks);
        assert.deepEqual(local.collaboration.plan(owner, session.id), plan);
        for (let n = 0; n < reviewKinds.length; n++) {
          const rows = local.store.list<any>(reviewKinds[n], owner);
          assert.equal(rows.length, 2);
          assert.deepEqual(rows.filter((row) => row.id === historicalReviews[n][0].id), historicalReviews[n]);
        }
        const currentReview = local.store.list<any>('game-contract-review-result', owner)
          .find((row) => row.outcome.contractSha256 === hash(correctedText));
        assert.equal(currentReview?.outcome.status, 'approved');
        assert.equal(local.store.list('goal-completion-candidate', owner).length, 0);
        assert.notEqual(local.workflows.goal(owner, session.id)?.status, 'completed');
        assert.equal(paidSubmissions, 0);
        assert.deepEqual(errors, []);
      }
      const ending = local.workflows.goal(owner, session.id)!;
      local.workflows.control(owner, session.id, 'pause', ending.revision);
      // Assert after the actual sequence so the old runtime leaves executed
      // controls containing Main, independent review and initial child requests.
      const bodies = originalWires.map(wire => JSON.parse(wire.body) as Body);
      const systemText = (body: Body) => body.messages.filter(message => message.role === 'system')
        .map(message => text(message.content)).join('\n');
      const firstMain = bodies.find(body => body.stream !== false &&
        !systemText(body).includes('你是 LightMao 的独立子 Agent，用中文'))!;
      assert(systemText(firstMain).includes('完整复刻不因素材可选或引擎选择而缩减'));
      if (godot) assert(systemText(firstMain).includes('project.godot不包含场景或脚本的写入职责'));
      const reviews = bodies.filter(body => body.stream === false);
      assert(reviews.length >= 1);
      assert(reviews.filter(body => systemText(body).includes('游戏开发契约领域QA')).every(body =>
        systemText(body).includes('素材可选或实现顺序不等于用户允许缺失')));
      const initialAssets = bodies.find(body =>
        systemText(body).includes('你是 LightMao 的独立子 Agent，用中文') &&
        text(body.messages.findLast(message => message.role === 'user')?.content)
          .includes('"id":"assets"'))!;
      assert(initialAssets, 'initial assets must actually reach the native model request');
      assert(text(initialAssets.messages).includes('可选槽位只描述该文件是否必需'));
      assert(text(initialAssets.messages).includes('不因本段强制生成'));
    } finally {
      releaseChildren();
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      if (retainProductionEvidence) {
        const productionSourceAtEnd = await productionSources();
        assert.deepEqual(productionSourceAtEnd, productionSourceAtStart, 'production sources must not change during native execution');
        const path = join(dir, 'evidence.private.json');
        await writeFile(path, JSON.stringify({
          protocol: 'lightmao-reference-production-native-v1',
          evaluatedRuntime: frozen?.identity ?? { mode: 'working-tree' },
          exitAuthentication: frozenRoot ? await authenticateReferenceRuntime(frozenRoot, frozenSha) : null,
          evidenceMode, owner, sessionId: session.id, project, reference,
          wires: originalWires, gatewayWires, errors, mainCalls, contractChecks,
          initialProduction, initialRendererProof, productionOrderControl,
          paidSubmissions, authoredDiagnosticOnly: true, grantsAcceptance: false,
          parentReview, artRequests, originalReviewRead, reviewSubmissions, childReviewReceipts,
          artPairs, audioPair, artSubmitted, mainReadProduction, productionText,
          productionImports,
          productionContinuationRuns,
          initialRunRequest, productionPlanCalls,
          productionFocusReads,
          productionFocusImports,
          productionConsumerReadIds,
          productionEntryFocusReuse,
          productionRuntimeReceipt, productionPlayback,
          realProviderCalls: 0,
          productionSourceAtStart, productionSourceAtEnd,
          evaluatedCaseWrites: 0, productionBudgetsChanged: false,
        }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        console.log(JSON.stringify({ evidence: path, evidenceMode,
          mainCalls, contractChecks, upstreamRequests: originalWires.length,
          paidSubmissions, grantsAcceptance: false }));
      } else await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'ordinary Act writes remain usable with an unrelated paused legacy Goal whose immutable contract is unavailable',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-contract-gate-nongoal-'));
    let calls = 0;
    const upstream = createServer(async (request, response) => {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as Body;
      assert.equal(body.stream, true);
      if (++calls === 1) {
        assert(JSON.stringify(body.tools).includes('write_file'));
        sse(
          response,
          call('ordinary-observation-note', 'write_file', {
            path: 'notes.md',
            content: 'Ordinary Act documentation fixture.\n',
          }),
        );
      } else
        sse(response, { role: 'assistant', content: '普通会话文档已保存，未恢复或修改历史Goal。' });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: 'unbilled-nongoal-scope-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: dir,
      apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
      tickMs: 3600000,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const owner = login.user.id,
        headers = { authorization: 'Bearer ' + login.token };
      await api.app.inject({
        method: 'PATCH',
        url: '/api/plugins/writer',
        headers,
        payload: { installed: true, enabled: true },
      });
      await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
      const project = (
        await local.app.inject({
          method: 'POST',
          url: '/local/projects',
          headers,
          payload: { name: 'Non-Goal scope fixture', engine: 'Web', description: '' },
        })
      ).json<Project>();
      const session = (
        await local.app.inject({
          method: 'POST',
          url: '/local/sessions',
          headers,
          payload: { projectId: project.id },
        })
      ).json<SessionView>();
      const legacy: AgentGoal = {
        id: randomUUID(),
        projectId: project.id,
        sessionId: session.id,
        objective: '历史已暂停目标，不构成当前Act请求',
        provider: 'ark',
        status: 'paused',
        contractHash: 'd'.repeat(64),
        evidencePolicy: 'artifact',
        maxRounds: 12,
        rounds: 1,
        noProgressRounds: 0,
        revision: 1,
        evidence: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      local.store.put('agent-goal', owner, { ...legacy, ownerId: owner });
      assert.throws(() => local.workflows.runtimePolicy(owner, session.id), /契约缺失/);
      const response = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${session.id}/runs`,
        headers,
        payload: { mode: 'ark', workMode: 'act', prompt: '创建普通说明文档notes.md' },
      });
      assert.equal(response.statusCode, 200, response.body);
      const runId = response.json<Run>().id,
        end = Date.now() + 7000;
      while (local.store.get<Run>('run', runId, owner)?.status === 'running' && Date.now() < end)
        await delay(10);
      const run = local.store.get<Run>('run', runId, owner)!;
      assert.equal(run.status, 'completed', run.error);
      assert.equal(run.goalId, undefined);
      assert.equal(
        await readFile(join(project.root, 'notes.md'), 'utf8'),
        'Ordinary Act documentation fixture.\n',
      );
      assert.equal(local.workflows.goal(owner, session.id)?.status, 'paused');
      assert.equal(
        local.store
          .list<ToolDetail>('tool-detail', owner)
          .filter(
            (detail) =>
              detail.runId === runId &&
              detail.state === 'completed' &&
              detail.name === 'write_file',
          ).length,
        1,
      );
      assert.equal(
        local.store
          .list<{ type: string }>('event', owner)
          .filter((event) => event.type === 'host.game_contract_prerequisite').length,
        0,
      );
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
