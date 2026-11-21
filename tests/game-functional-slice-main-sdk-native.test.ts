import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { BROWSER_RUNTIME_FILES } from '../apps/agent/browser-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { RequiredRuleSDKPipeline } from './required-rule-sdk-pipeline.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const text = (value: any): string => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n') : JSON.stringify(value);
const runtime = process.env.LIGHTMAO_SLICE_MAIN_RUNTIME ?? 'source';
const scenario = process.env.LIGHTMAO_SLICE_MAIN_SCENARIO ?? 'complete';
const ruleReviewRole = process.env.LIGHTMAO_SLICE_MAIN_RULE_REVIEW ?? 'off';
const ruleCount = process.env.LIGHTMAO_SLICE_MAIN_RULE_COUNT ?? '2';
const ruleAnalyses = process.env.LIGHTMAO_SLICE_MAIN_RULE_ANALYSES ?? 'shared';
const ruleRepresentation = process.env.LIGHTMAO_SLICE_MAIN_RULE_REPRESENTATION ?? 'dictionary';
const diagnosticWait = process.env.LIGHTMAO_SLICE_MAIN_DIAGNOSTIC_WAIT ?? 'off';
assert(['2', '128'].includes(ruleCount));
assert(ruleAnalyses === 'shared' || ruleAnalyses === 'distinct');
assert(ruleRepresentation === 'dictionary' || ruleRepresentation === 'inline' || ruleRepresentation === 'mixed');
assert(['off', 'extended-rate-wait'].includes(diagnosticWait));
if (diagnosticWait !== 'off') assert(ruleReviewRole === 'main' && ruleCount === '128' && scenario === 'complete',
  'Extended observation is an explicit free complete128 diagnostic only');
const fixtureDeadlineMs = diagnosticWait === 'extended-rate-wait' ? 540000 : 165000;
const fixtureTimeoutMs = diagnosticWait === 'extended-rate-wait' ? 600000 : 180000;
const rulePipeline = ruleReviewRole === 'main'
  ? new RequiredRuleSDKPipeline('main', Number(ruleCount), ruleAnalyses, ruleRepresentation) : undefined;
const scheduled = scenario === 'scheduled-checks';
const resuming = scenario.endsWith('-resume');
const userStop = scenario === 'child-user-stop-resume';
const drift = scenario === 'producer-drift' || scenario === 'interface-drift';
const remaining = 'Whole game, reference character identity, continuous motion and complete synchronized audio remain unverified.';
const rules = 'export function attack(state){if(state.hp<=0)return null;state.hp-=2;' +
  'return {entityId:"fixture-enemy",hp:state.hp,phase:"hit",timeSeconds:0.125};}\n';
const feedback = 'import{attack}from"../gameplay/rules.js";' +
  'export function feedback(state,canvas){const hit=attack(state);if(!hit)return null;' +
  'canvas.clearRect(0,0,100,20);canvas.fillStyle="#ff2244";canvas.fillRect(0,0,state.hp*10,8);return hit;}' +
  'export async function sound(hit){if(!hit)return null;const ctx=new AudioContext();await ctx.resume();' +
  'const osc=ctx.createOscillator();const gain=ctx.createGain();osc.frequency.value=440;' +
  'gain.gain.setValueAtTime(0.2,ctx.currentTime);gain.gain.linearRampToValueAtTime(0,ctx.currentTime+' +
  (resuming ? '1.5' : '0.3') + ');osc.connect(gain);gain.connect(ctx.destination);osc.start();' +
  'osc.stop(ctx.currentTime+' + (resuming ? '1.5' : '0.3') + ');return "fixture-hit";}\n';
const entry = `<!doctype html><canvas width="100" height="20"></canvas>
<script data-lightmao-playtest type="application/json"></script>
<script type="module">import{feedback,sound}from"./runtime/feedback.js";const state={hp:6,sound:null};
const publish=()=>document.querySelector("[data-lightmao-playtest]").textContent=JSON.stringify({state,actions:state.hp===6?[{id:"attack",label:"Attack fixture",key:"SPACE",holdMs:20}]:[]});
const attack=async()=>{const hit=feedback(state,document.querySelector("canvas").getContext("2d"));state.sound=await sound(hit);publish();};
addEventListener("keydown",e=>{if(e.isTrusted&&!e.repeat&&e.key===" "&&state.hp===6)void attack();});publish();</script>`;
const declaration = {
  id: 'attack', title: 'Free Main SDK integrated fixture input feedback', engine: 'web',
  moduleIds: ['rules', 'feedback', 'main'], eventIds: ['hit'], integrationPaths: ['index.html'],
  initialConditions: [{ field: 'hp', op: 'eq', value: 6 }],
  playerInputs: [{ id: 'attack', intent: 'Use the declared Attack fixture input',
    actionId: 'game:attack', operation: 'PRESS_KEY', when: [{ field: 'hp', op: 'eq', value: 6 }] }],
  checks: [
    { id: 'hp', kind: 'behavior', inputIds: ['attack'], expectation: 'Original state reports hp 4',
      assertion: { field: 'hp', op: 'eq', value: 4 }, expectedEvidence: 'original-state-observation' },
    { id: 'pixels', kind: 'render', inputIds: ['attack'], expectation: 'Original rendered canvas changes',
      captureTargetId: 'attack-frame', when: [{ field: 'hp', op: 'eq', value: 4 }],
      expectedEvidence: 'original-rendered-pixels' },
    { id: 'pcm', kind: 'audio', inputIds: ['attack'], expectation: 'Original recorder captures audible samples',
      when: [{ field: 'hp', op: 'eq', value: 4 }], expectedSignal: 'audible', expectedEvidence: 'original-pcm' },
  ],
  unknowns: [remaining],
};
const contract = JSON.stringify({
  observedFacts: ['Authored isolated fixture reduces enemy HP by two; no reference observation claimed.'],
  entry: 'index.html', modules: {
    rules: { path: 'gameplay/rules.js', owner: 'gameplay' },
    feedback: { path: 'runtime/feedback.js', owner: 'framework', dependsOn: ['rules'] },
    main: { path: 'index.html', owner: 'main' },
  },
  events: { hit: { producer: { path: 'gameplay/rules.js', method: 'attack' },
    consumers: [{ path: 'runtime/feedback.js', method: 'feedback' }],
    payload: { entityId: 'stable fixture entity ID', hp: 'number', phase: 'hit', timeSeconds: 'number; seconds' } } },
  functionalSlices: [declaration],
});
const mutation = scenario === 'producer-drift'
  ? { path: 'gameplay/rules.js', oldText: 'state.hp-=2', newText: 'state.hp-=3' }
  : { path: 'docs/game-contract.json', oldText: '"hp":"number"', newText: '"hp":"number; absolute remaining HP after attack"' };
const originalMutationSource = scenario === 'producer-drift' ? rules : contract;
const currentMutationSource = originalMutationSource.replace(mutation.oldText, mutation.newText);

type Call = { id?: string; name: string; args: any; mainRunId?: string };
type ChildState = {
  fields: Map<string, { offset: number; complete: boolean; totalChars: number; sha256: string; full: string }>;
  stage: number; sourceRead: boolean; previous: Call[];
};
type CheckState = { offset: number; snapshot?: string; totalChars?: number; full: string; complete: boolean };
type RecoveryState = {
  ref: string; lookupCallId: string; offset: number; full: string; chunks: any[];
};
type RecoveredPage = { sourceCall: Call; page: any; detailRef: string; delivery: any };

// Only the deterministic HTTP provider authors responses. It never invokes
// Agent tools or changes the DB/project. Dispatch, waits, dispositions, CAS
// merges, entry writes and playtest reads all run inside the ordinary SDK.
test('ordinary authenticated Main SDK organizes and inspects an actual dependent functional slice', {
  skip: process.platform !== 'darwin', timeout: fixtureTimeoutMs,
}, async t => {
  assert(['source', 'dist'].includes(runtime));
  assert(['off', 'main'].includes(ruleReviewRole));
  if (rulePipeline) assert.equal(scenario, 'complete');
  assert(['complete', 'scheduled-checks', 'producer-drift', 'interface-drift',
    'child-host-resume', 'child-user-stop-resume'].includes(scenario));
  const workspace = resolve(import.meta.dirname, '..');
  const root = await realpath(await mkdtemp('/tmp/lm-slice-main-sdk-native-'));
  const paths = ['apps/agent/server.ts', 'apps/api/server.ts', 'apps/agent/playtests.ts',
    'apps/agent/isolation.ts', 'apps/agent/file-worker.ts', 'apps/agent/engine-snapshot.ts',
    'apps/agent/project-fingerprint-worker.ts', 'apps/agent/runtime-identity.ts',
    'scripts/build-runtime.mjs',
    'apps/agent/game-functional-slice-evidence.ts', 'apps/agent/game-functional-slice-contract.ts',
    'apps/agent/game-functional-slice-source.ts', 'apps/agent/game-functional-slices.ts',
    'apps/agent/game-functional-slice-refusal.ts',
    'apps/agent/game-functional-slice-read-focus.ts', 'apps/agent/main-request-execution-candidates.ts',
    'apps/agent/workflows.ts', 'apps/agent/goal-observer.ts', 'apps/agent/long-horizon.ts',
    'apps/agent/goal-execution-focus.ts', 'apps/agent/plan-action-binding.ts',
    'apps/agent/main-action-arbitration.ts',
    'apps/agent/game-dependency-graph.ts',
    'apps/agent/game-playtest-execution-context.ts', 'apps/agent/playtest-execution-boundary.ts',
    'apps/agent/game-collaboration-orchestrator.ts', 'apps/agent/game-dependency-wait.ts',
    'apps/agent/subagent-dependency-delivery.ts', 'apps/agent/collaboration.ts',
    'apps/agent/playtest-tools.ts', 'apps/agent/playtest-trace.ts', 'apps/agent/tool-context.ts',
    'packages/shared/game-development-skills.ts', 'apps/agent/game-skill-context.ts',
    'apps/agent/goal-supervisor.ts', 'apps/agent/goal-supervisor-worker.ts',
    'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
    'dist/runtime/project-fingerprint-worker.cjs',
    'dist/runtime/goal-supervisor-worker.cjs',
    'tests/game-functional-slice-main-sdk-native.test.ts', 'tests/native-gateway-capture.ts',
    ...(rulePipeline ? ['tests/required-rule-sdk-pipeline.ts',
      'scripts/audit-required-rule-pipeline-sdk-native.mts',
      'scripts/required-rule-review-reply-audit.mts',
      'scripts/required-rule-review-context-audit.mts',
      'scripts/required-rule-display-audit.mts', 'apps/agent/game-required-rule-display.ts',
      'apps/agent/game-required-rule-read.ts', 'packages/shared/long-horizon.ts',
      'apps/agent/game-required-rule-implementation-access.ts',
      'apps/agent/game-required-rule-implementation-page.ts',
      'apps/agent/game-required-rule-inventory.ts', 'apps/agent/game-required-rule-protocol.ts',
      'apps/agent/game-required-rule-source.ts', 'apps/agent/game-required-rule-reference.ts',
      'apps/agent/game-required-rule-mapping.ts', 'apps/agent/game-required-rule-review.ts',
      'apps/agent/game-required-rule-review-context.ts', 'apps/agent/game-required-rule-review-outcome.ts',
      'apps/agent/game-required-rule-review-protocol.ts', 'apps/agent/game-required-rule-runtime.ts',
      'apps/agent/game-required-rule-review-reply.ts', 'tests/required-rule-compact-reply.ts',
      'apps/agent/game-required-rule-runtime-source.ts', 'apps/agent/perception-tools.ts',
      'apps/agent/model-request-budget.ts', 'packages/shared/model-budget.ts'] : []),
    'scripts/audit-functional-slice-main-sdk-native.mts',
    ...Object.values(BROWSER_RUNTIME_FILES)];
  const identities = () => Promise.all([...new Set(paths)].map(async path => {
    const bytes = await readFile(join(workspace, path)); return { path, bytes: bytes.length, sha256: sha(bytes) };
  }));
  const before = await identities();
  let createApi = sourceApi, createLocalAgent = sourceAgent;
  const installationFiles: any[] = [];
  if (runtime === 'dist') {
    // Actual published exports, copied intact to a disposable installation.
    // No export adapter and no facade appended to the production bundle.
    for (const path of ['dist/api/server.js', 'dist/agent/server.js', 'dist/runtime/file-worker.cjs',
      'dist/runtime/project-fingerprint-worker.cjs',
      'dist/runtime/goal-supervisor-worker.cjs',
      'dist/agent/isolation-broker.js', 'dist/agent/engine-worker.js', ...Object.values(BROWSER_RUNTIME_FILES)]) {
      const destination = join(root, 'installation', path);
      await mkdir(dirname(destination), { recursive: true });
      await cp(join(workspace, path), destination);
      const bytes = await readFile(destination);
      installationFiles.push({ path, bytes: bytes.length, sha256: sha(bytes) });
    }
    await symlink(join(workspace, 'node_modules'), join(root, 'installation/node_modules'), 'dir');
    await writeFile(join(root, 'installation/package.json'), JSON.stringify({ type: 'module', private: true }) + '\n');
    createApi = (await import(pathToFileURL(join(root, 'installation/dist/api/server.js')).href)).createApi;
    createLocalAgent = (await import(pathToFileURL(join(root, 'installation/dist/agent/server.js')).href)).createLocalAgent;
  }
  let api: any, local: any, owner = '', session: any, project: any, run: any, passed = false;
  let previous: Call[] = [], planWritten = false, entryWritten = false, contractWritten = false, played = false;
  let playedJobId = '';
  let scheduledPlanWritten = false;
  let driftSourceRead = false, edited = false, refusal: any;
  let sourceReadRecovery: any;
  let phase = 'initial', beforeStop: any, afterRestart: any, afterResume: any, continuedRun: any;
  let resumeRequested = false, resumeRefusal: any;
  const resumedSnapshots: any[] = [];
  let originalRecords: any[] = [];
  const immutableKinds = ['playtest-execution-start-v1', 'playtest-execution-finish-v1',
    'game-functional-slice-contract-v1', 'subagent-integrated-delivery-v1',
    'subagent-consumed-dependencies-v1', 'game-dependency-preparation-v1',
    'subagent-task-context-v1', 'subagent-source-submission'];
  const retainedRecords = () => local.store.db.prepare(
    'SELECT kind,id,owner,data FROM records WHERE owner=? AND kind IN (' +
      immutableKinds.map(() => '?').join(',') + ') ORDER BY kind,id').all(owner, ...immutableKinds);
  const checkStates = new Map<string, CheckState>(declaration.checks.map(check =>
    [check.id, { offset: 0, full: '', complete: false }]));
  const recovery: RecoveryState[] = [];
  const pendingRecovery: Call[] = [], queriedRecovery = new Set<string>();
  const recoveredPages = new Map<string, RecoveredPage>();
  const childStates = new Map<string, ChildState>();
  const wires: any[] = [], pages: any[] = [], slicePages: any[] = [], checks: any[] = [], errors: string[] = [];
  let gateway: any[] = [], setupPermissions: any, setupPlugins: any;
  const originalResult = (call: Call, body: any, requireDelivery = true, allowError = false) => {
    const detail = local.store.list('tool-detail', owner).find((item: any) => item.toolCallId === call.id);
    assert(detail && (allowError || !detail.isError), 'Original SDK tool failed: ' + JSON.stringify(detail));
    const payload = local.store.get('tool-payload', detail.id, owner);
    assert(payload && sha(payload.text) === detail.sha256);
    const value = JSON.parse(payload.text);
    const received = body.messages.find((message: any) => message.role === 'tool' && message.tool_call_id === call.id);
    assert(received || !requireDelivery, 'Actual next SDK request must retain tool receipt ' + call.id);
    const resultText = text(value.result.content);
    return { detail, received: received ? text(received.content) : '',
      result: value.result,
      value: !allowError && ['read_subagent_task_context', 'read_playtest_log'].includes(call.name)
        ? JSON.parse(resultText) : resultText };
  };
  const consumeCheckPage = (prior: Call, page: any, detailRef: string, delivery: any) => {
    const state = checkStates.get(prior.args.sliceSelection.checkId)!;
    assert.equal(page.protocol, 'game-functional-slice-check-page-v1');
    assert.equal(page.selection.checkId, prior.args.sliceSelection.checkId);
    assert.equal(page.offset, state.offset); assert(page.text.length <= 3000);
    assert.equal(page.status, 'unknown'); assert.equal(page.grantsAcceptance, false);
    slicePages.push({ ...page, detailRef, toolCallId: prior.id, delivery });
    state.full += page.text; state.snapshot = page.snapshot; state.totalChars = page.totalChars;
    if (page.complete) {
      const check = JSON.parse(state.full);
      assert.equal(sha(state.full), page.snapshot);
      assert.deepEqual(check.declaration, declaration);
      if (rulePipeline?.role === 'main') rulePipeline.bindContract(check.originalContract);
      assert.equal(check.initialConditionsObserved, true);
      assert.equal(check.inputs[0].matchingCommandCount, 1);
      assert.equal(check.inputs[0].firstOriginalOccurrence.command.operation, 'PRESS_KEY');
      assert.equal(check.dependencies.length, 2);
      assert.equal(check.wholeGameVerified, false); assert.equal(check.grantsAcceptance, false);
      if (check.check.kind === 'behavior') assert.equal(check.evidence.archive.state.hp, 4);
      if (check.check.kind === 'render') assert(check.evidence.pixels.bytes > 0);
      if (check.check.kind === 'audio') assert(check.evidence.candidates.some((item: any) => item.pcm.peak > 0.01));
      checks.push(check); state.complete = true;
    } else {
      assert(page.nextOffset > state.offset); state.offset = page.nextOffset;
    }
  };
  const provider = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const system = body.messages.filter((message: any) => message.role === 'system')
        .map((message: any) => text(message.content)).join('\n');
      const wire: any = { body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw), phase };
      wires.push(wire);
      if (system.startsWith('LIGHTMAO_SUMMARY_V1')) {
        assert.equal(body.stream, true); assert(!body.tools?.length);
        const input = JSON.parse(text(body.messages.findLast((message: any) => message.role === 'user').content));
        const user = input.sourceParts.find((part: any) => part.authority === 'user');
        const prior = input.previous.find((item: any) => item.kind === 'goal');
        const ref = user?.sourceRef ?? input.citationCatalog.find((entry: any) =>
          entry.sources.some((source: any) => source.authority === 'user'))?.ref;
        assert(ref && (user?.text || prior?.text), 'Summary retains an actual normative user source');
        const content = JSON.stringify({ items: [{ kind: 'goal', text: user?.text ?? prior.text, sourceRefs: [ref] }] });
        const frame = (delta: any, finish: any) => 'data: ' + JSON.stringify({
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n';
        wire.roleId = 'summary';
        wire.reply = frame({ role: 'assistant', content }, null) + frame({}, 'stop') + 'data: [DONE]\n\n';
        wire.replySha256 = sha(wire.reply);
        response.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
        return;
      }
      if (body.stream === false) {
        if (text(body.messages.findLast((message: any) => message.role === 'user').content)
          .startsWith('LIGHTMAO_GOAL_SUPERVISOR_V1')) {
          wire.roleId = 'goal-review';
          wire.reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
            content: JSON.stringify({ action: 'continue', summary: 'Free native slice transport fixture; ' + remaining,
              newAttempts: [], completionAssessment: { status: 'not_ready', explanation: remaining,
                missingEvidence: [remaining] } }) } }] });
          wire.replySha256 = sha(wire.reply);
          response.writeHead(200, { 'content-type': 'application/json' }).end(wire.reply);
          return;
        }
        if (rulePipeline) {
          const user = body.messages.findLast((message: any) => message.role === 'user');
          const content = Array.isArray(user.content) ? user.content : undefined;
          const input = JSON.parse(content ? content[0].text : text(user.content));
          if (input.protocol === 'lightmao-required-rule-source-v1' ||
            input.protocol === 'lightmao-required-rule-review-context-v1' ||
            input.protocol === 'lightmao-required-rule-review-context-v2') {
            assert.deepEqual(body.tools, []); assert.equal(body.tool_choice, 'none');
            assert.equal(body.max_tokens, 8192);
            const review = ['lightmao-required-rule-review-context-v1',
              'lightmao-required-rule-review-context-v2'].includes(input.protocol)
              ? rulePipeline.reviewReply(content!) : undefined;
            wire.roleId = review ? 'required-rule-review' : 'required-rule-extraction';
            wire.packet = review?.snapshot ?? input;
            if (review) wire.authoredReview = { original: review.original,
              analyses: ruleAnalyses, representation: ruleRepresentation,
              legacyReplyUtf8: Buffer.byteLength(JSON.stringify(review.original)),
              actualReplyUtf8: Buffer.byteLength(JSON.stringify(review.reply)),
              preciseOutputTokenizer: false, productionCapacityValidated: false };
            wire.reply = JSON.stringify({ choices: [{ finish_reason: 'stop',
              message: { role: 'assistant', content: JSON.stringify(review?.reply ?? rulePipeline.extractionReply(input)) } }] });
            wire.replySha256 = sha(wire.reply);
            response.writeHead(200, { 'content-type': 'application/json' }).end(wire.reply);
            return;
          }
        }
        assert(system.includes('游戏开发契约领域QA'), 'Only ordinary host review requests are expected');
        const input = JSON.parse(text(body.messages.findLast((message: any) => message.role === 'user').content));
        assert.equal(input.protocol, 'lightmao-game-contract-review-v1');
        assert.equal(input.availableSources.filter((source: any) => source.kind === 'vision').length, 0);
        const decision = { decision: 'approve', summary: 'Free fixture contract only; ' + remaining,
          contradictions: [], unknowns: [], sourceRefs: input.availableSources,
          understanding: input.availableSources.filter((source: any) => ['goal', 'constraint'].includes(source.kind))
            .map((source: any) => ({ fact: 'Preserve the complete original fixture requirements.',
              classification: 'constraint', critical: true, sourceRefs: [source] })) };
        wire.roleId = 'contract-review';
        wire.reply = JSON.stringify({ choices: [{ finish_reason: 'stop',
          message: { role: 'assistant', content: JSON.stringify(decision) } }] });
        wire.replySha256 = sha(wire.reply);
        response.writeHead(200, { 'content-type': 'application/json' }).end(wire.reply);
        return;
      }
      assert.equal(body.stream, true);
      const names = (body.tools ?? []).map((tool: any) => tool.function.name);
      const child = system.includes('你是 LightMao 的独立子 Agent');
      const report = system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
      let call: Call | undefined, task: any, calls: Call[] = [];
      if (child) {
        const context = JSON.parse(system.split('<role_task_context data_only="true">')[1].split('</role_task_context>')[0]);
        task = local.store.get('subagent-task', context.taskId, owner);
        assert(task && task.sessionId === session.id && task.goalBinding?.goalId === run.goalId);
        assert.equal(context.packageRef, task.contextPackage.ref);
        if (resuming && phase === 'resumed' && task.role.id === 'framework') {
          assert(!userStop, 'A user-stopped declared consumer must never acquire another SDK request');
          assert.notEqual(task.runtimeAttempt.id, afterRestart.task.runtimeAttempt.id);
          assert.equal(task.runtimeAttempt.previousAttemptId, afterRestart.task.runtimeAttempt.id);
          for (const field of ['sourceBinding', 'goalBinding', 'contextPackage', 'dependsOn',
            'upstreamDeliveries', 'dependencyPreparation', 'consumedDependencies', 'baseSha256'])
            assert.deepEqual(task[field], afterRestart.task[field], 'Recovery retains original ' + field);
          resumedSnapshots.push({ wireIndex: wires.length - 1, task });
        }
        const childKey = resuming ? task.id + ':' + task.runtimeAttempt.id : task.id;
        const state = childStates.get(childKey) ?? {
          fields: new Map((task.role.id === 'assets' ? [] : [
            ...(task.role.id === 'framework' ? ['dependency-preparation', 'consumed-dependencies'] : []),
            'functional-slices', 'functional-slice:attack',
          ]).map(field => {
            const metadata = context.displayedFields.find((item: any) => item.field === field);
            assert(metadata, 'Read scheduling uses only metadata delivered by the actual Child request');
            assert(Number.isSafeInteger(metadata.totalChars) && metadata.totalChars > 0);
            assert(/^[a-f0-9]{64}$/u.test(metadata.sha256));
            return [field, { offset: 0, complete: false, totalChars: metadata.totalChars,
              sha256: metadata.sha256, full: '' }];
          })),
          stage: 0, sourceRead: false, previous: [],
        };
        childStates.set(childKey, state);
        for (const prior of state.previous) {
          const original = originalResult(prior, body);
          if (prior.name === 'read_subagent_task_context') {
            const page = original.value, cursor = state.fields.get(prior.args.field)!;
            assert.equal(page.packageRef, context.packageRef);
            assert.equal(page.field, prior.args.field);
            assert.equal(page.offset, prior.args.offset);
            assert.equal(page.offset, cursor.offset);
            assert.equal(page.totalChars, cursor.totalChars);
            assert.equal(page.sha256, cursor.sha256);
            assert.equal(page.nextOffset, page.offset + page.text.length);
            assert.equal(page.complete, page.nextOffset === cursor.totalChars);
            assert(original.received.includes(page.text), 'Exact Child page survives SDK/API transport');
            pages.push({ taskId: task.id, attemptId: task.runtimeAttempt.id, detail: original.detail, page });
            cursor.full += page.text;
            cursor.offset = page.nextOffset; cursor.complete = page.complete;
            if (cursor.complete) {
              assert.equal(cursor.full.length, cursor.totalChars);
              assert.equal(sha(cursor.full), cursor.sha256);
            }
          } else if (prior.name === 'read_file') {
            state.sourceRead = true;
            if (task.role.id === 'framework')
              assert(original.received.includes(JSON.stringify(rules)), 'Consumer actually reads merged producer source');
          }
        }
        if (task.role.id === 'assets') {
          assert(!task.sourceSubmission, 'No asset acceptance manufactured');
        } else {
          const pending = [...state.fields].filter(([, cursor]) => !cursor.complete);
          if (pending.length || !state.sourceRead) {
            // The actual navigation advertises immutable field lengths and
            // hashes. Batch their known pages without an extra provider round;
            // every delivered byte must still be reconstructed and verified
            // before writing or submitting any source.
            calls = pending.flatMap(([field, cursor]) =>
              Array.from({ length: Math.ceil((cursor.totalChars - cursor.offset) / 3600) },
                (_, index) => ({ name: 'read_subagent_task_context',
                  args: { packageRef: context.packageRef, field, offset: cursor.offset + index * 3600 } })))
              .slice(0, 6);
            // Original source inspection is independent and readonly. Writing
            // starts only after every exact task field is completely delivered.
            if (calls.length < 6 && !state.sourceRead) calls.push({ name: 'read_file',
              args: { path: task.role.id === 'framework' ? 'gameplay/rules.js' : 'docs/game-contract.json' } });
          } else {
            state.stage++;
            const consumerPlay = resuming && task.role.id === 'framework';
            call = state.stage === 1 ? { name: 'write_file',
              args: { path: task.writePaths[0], content: task.role.id === 'gameplay' ? rules : feedback } }
              : consumerPlay && state.stage === 2 ? { name: 'run_browser_playtest', args: {
                entry: 'index.html', goal: 'Exercise declared dependency in the actual private consumer source',
                maxDurationSeconds: 30, viewport: { width: 320, height: 240 }, audioSampleSeconds: 3,
                audioSampleWhen: [{ field: 'hp', op: 'eq', value: 4 }],
                actionRules: [{ actionId: 'attack', when: [{ field: 'hp', op: 'eq', value: 6 }] }],
                stopWhen: { all: [{ field: 'hp', op: 'eq', value: 4 }],
                  holdMs: phase === 'initial' ? 5000 : 500 },
                captureTargets: [{ id: 'attack-frame', all: [{ field: 'hp', op: 'eq', value: 4 }] }],
                assertions: [{ field: 'hp', op: 'eq', value: 4 }],
              } }
              : { name: 'submit_subagent_source', args: { summary: 'Actual fixture module; source only.', remaining: [remaining] } };
            assert(state.stage <= (consumerPlay ? 3 : 2), 'Submitting source must yield the Child SDK');
          }
          if (task.role.id === 'framework') {
            const producer = local.store.list('subagent-task', owner).find((item: any) => item.role.id === 'gameplay');
            assert.equal(producer.status, 'merged');
            assert(task.dependencyPreparation && task.consumedDependencies);
          }
        }
        state.previous = call ? [call] : calls;
      } else if (!report) {
        assert(system.includes(remaining), 'Main retains complete unresolved fidelity obligations');
        const goal = local.workflows.goal(owner, session.id);
        assert(goal?.status === 'active' && goal.currentRunId);
        for (const prior of previous) {
          if (resuming && userStop && prior.name === 'resume_subagent') {
            const original = originalResult(prior, body, true, true);
            assert(original.detail.isError && original.received.startsWith('[工具失败]'));
            resumeRefusal = { toolCallId: prior.id, detailRef: original.detail.id,
              value: original.value, received: original.received, wireIndex: wires.length - 1 };
            continue;
          }
          // A report can end the round before delivering a readback. Keep its
          // original cursor, and request that same archive range next round.
          if (prior.name === 'read_tool_result' && prior.mainRunId !== goal.currentRunId) continue;
          if (drift && edited && prior.name === 'read_playtest_log') {
            const original = originalResult(prior, body, true, true);
            assert.equal(original.detail.isError, true);
            assert(original.received.startsWith('[工具失败]'));
            assert(original.value.includes('切片证据所选源码与实际完整索引不符。'));
            const diagnostic = JSON.parse(original.value);
            assert.equal(diagnostic.code, 'GAME_FUNCTIONAL_SLICE_SOURCE_CHANGED');
            assert.equal(diagnostic.status, 'unknown');
            assert.equal(diagnostic.sourceApplicability, 'refused');
            assert.equal(diagnostic.grantsAcceptance, false);
            assert.equal(diagnostic.grantsPermissions, false);
            assert.equal(diagnostic.wholeGameVerified, false);
            assert.equal(diagnostic.semanticInterfaceCompatibility, 'unverified');
            assert.equal(diagnostic.semanticSynchronization, 'unverified');
            assert.equal(diagnostic.nextAction, 'revalidate_source_and_bindings');
            const job = local.store.get('playtest', playedJobId, owner);
            const finish = local.store.get('playtest-execution-finish-v1', job.executionBoundary.finish.ref, owner);
            const source = finish.runtimeSnapshot;
            const currentFiles = source.files.map((file: any) => file.path === mutation.path
              ? { path: file.path, bytes: Buffer.byteLength(currentMutationSource), sha256: sha(currentMutationSource) } : file);
            assert(source.files.some((file: any) => file.path === mutation.path));
            assert.deepEqual(diagnostic.sourceVersion, {
              expectedSourceSha256: source.sha256,
              observedSourceSha256: sha(JSON.stringify(currentFiles)),
              coverage: 'complete-native-source-index',
            });
            assert(original.received.includes(JSON.stringify(diagnostic.sourceVersion)),
              'Complete authenticated source versions reach the actual subsequent Main request');
            assert(original.received.includes(diagnostic.code));
            assert.deepEqual(retainedRecords(), originalRecords, 'Original sealed bytes survive the native edit');
            refusal = { toolCallId: prior.id, detailRef: original.detail.id,
              arguments: prior.args, received: original.received, value: original.value };
            continue;
          }
          const original = originalResult(prior, body,
            prior.name !== 'read_playtest_log' && !rulePipeline?.accepts(prior) &&
              prior.mainRunId === goal.currentRunId);
          if (rulePipeline?.role === 'main' && rulePipeline.accepts(prior)) {
            if (original.received.includes(original.detail.summary)) {
              rulePipeline.consume(prior, original.detail.summary, JSON.parse(original.value),
                original.detail.id, wires.length - 1);
            } else {
              assert(body.messages.some((message: any) => text(message.content).includes('read_tool_result')),
                'Actual SDK navigation provides the ordinary archive reader');
              rulePipeline.deferArchived(prior, wires.length - 1);
            }
            continue;
          }
          if (rulePipeline?.acceptsRecovery(prior)) {
            rulePipeline.consumeRecovery(prior, original.received, original.value,
              original.result.details.inspection, original.detail.id, wires.length - 1);
            const pending = rulePipeline.pendingArchive!;
            if (pending.page) {
              const native = originalResult(pending.sourceCall, body, false);
              assert.equal(native.detail.id, pending.ref,
                'Ref selected through the actual lookup resolves to the original authored SDK call');
              assert.equal(pending.full, native.value);
            }
            continue;
          }
          if (prior.name === 'update_plan') planWritten = true;
          if (prior.name === 'write_file') {
            if (prior.args.path === 'docs/game-contract.json') contractWritten = true;
            if (prior.args.path === 'index.html') entryWritten = true;
          }
          if (drift && prior.name === 'read_file' && prior.args.path === mutation.path && slicePages.length) {
            assert.equal(JSON.parse(original.value), originalMutationSource);
            assert.equal(original.result.details.inspection.fileSha256, sha(originalMutationSource));
            if (original.received.includes(original.value)) driftSourceRead = true;
            else {
              const ref = original.received.match(/详情引用 ([a-f0-9]{64})/u)?.[1];
              assert(ref && ref === original.detail.id, 'Exact ref is discovered from actual Main delivery');
              sourceReadRecovery = { ref, sourceToolCallId: prior.id, offset: 0, full: '', pages: [] };
            }
          }
          if (drift && prior.name === 'read_tool_result' && prior.args.ref === sourceReadRecovery?.ref) {
            assert(original.received.includes(original.value), 'Exact source archive bytes reach Main');
            const inspection = original.result.details.inspection;
            assert.equal(inspection.origin, 'tool-archive');
            assert.equal(inspection.archiveRef, sourceReadRecovery.ref);
            assert.equal(inspection.path, 'archive/' + sourceReadRecovery.ref + '/result');
            assert.equal(inspection.offset, sourceReadRecovery.offset);
            const length = inspection.end - inspection.offset;
            assert(length > 0 && length <= 4000);
            const chunk = original.value.slice(-length);
            sourceReadRecovery.full += chunk; sourceReadRecovery.offset = inspection.end;
            sourceReadRecovery.pages.push({ toolCallId: prior.id, detailRef: original.detail.id,
              ...inspection, text: chunk });
            if (inspection.end === inspection.totalChars) {
              assert.equal(sha(sourceReadRecovery.full), inspection.fileSha256);
              assert.equal(JSON.parse(sourceReadRecovery.full), originalMutationSource);
              sourceReadRecovery.complete = true; driftSourceRead = true;
            }
            continue;
          }
          if (drift && prior.name === 'edit_file') {
            assert.deepEqual(prior.args, { ...mutation, expectedSha256: sha(originalMutationSource) });
            assert.equal(await readFile(join(project.root, mutation.path), 'utf8'), currentMutationSource);
            assert.deepEqual(retainedRecords(), originalRecords);
            edited = true;
          }
          if (prior.name === 'run_browser_playtest') {
            played = true;
            const jobs = local.store.list('playtest', owner).filter((job: any) => job.runId === prior.mainRunId);
            assert.equal(jobs.length, 1); playedJobId = jobs[0].id;
            if (rulePipeline?.role === 'main') rulePipeline.playtestId = playedJobId;
          }
          if (prior.name === 'read_playtest_log') {
            if (original.received.includes(original.value.text)) {
              consumeCheckPage(prior, original.value, original.detail.id, { kind: 'direct' });
              if (drift) {
                assert.equal(slicePages.length, 1);
                assert(['partial', 'available'].includes(original.value.evidenceStatus),
                  'Authenticated readable evidence retains its actual unresolved checks');
                originalRecords = retainedRecords();
                assert(originalRecords.length > 2);
              }
            } else {
              assert(!pendingRecovery.some(item => item.id === prior.id));
              pendingRecovery.push(prior);
            }
          }
          if (prior.name === 'read_tool_result') {
            assert(original.received.includes(original.value), 'Exact original readback reaches the next Main request');
            if (!prior.args.ref) {
              const found = JSON.parse(original.value);
              assert(pendingRecovery.some(call => recoveryQuery(call) === prior.args.query));
              const declared = wires.flatMap(wire => wire.calls ?? []).filter(call =>
                call.name === 'read_playtest_log' && recoveryQuery(call) === prior.args.query);
              assert.equal(found.length, declared.length);
              assert(found.length > 0 && found.length <= 5);
              assert.equal(new Set(found.map((item: any) => item.ref)).size, found.length);
              // Select only refs delivered by this actual lookup. Their page
              // identities are discovered from original body bytes afterward,
              // rather than matched to hidden DB IDs before requesting them.
              for (const item of found) {
                assert.equal(item.name, 'read_playtest_log');
                assert(!recovery.some(selected => selected.ref === item.ref));
                recovery.push({ ref: item.ref, lookupCallId: prior.id!, offset: 0, full: '', chunks: [] });
              }
              queriedRecovery.add(prior.args.query);
            } else {
              const selected = recovery.find(item => item.ref === prior.args.ref);
              assert(selected);
              const inspection = original.result.details.inspection;
              assert.equal(inspection.origin, 'tool-archive');
              assert.equal(inspection.archiveRef, selected.ref);
              assert.equal(inspection.path, 'archive/' + selected.ref + '/result');
              assert.equal(inspection.offset, selected.offset);
              const length = inspection.end - inspection.offset;
              assert(length > 0 && length <= 4000);
              const chunk = original.value.slice(-length);
              selected.full += chunk; selected.offset = inspection.end;
              selected.chunks.push({ toolCallId: prior.id, detailRef: original.detail.id, ...inspection, text: chunk });
              if (inspection.end === inspection.totalChars) {
                assert.equal(sha(selected.full), inspection.fileSha256);
                const page = JSON.parse(selected.full);
                const declared = wires.flatMap(wire => wire.calls ?? []).filter(call =>
                  call.name === 'read_playtest_log' && call.args.jobId === page.playtestId &&
                  call.args.sliceSelection.checkId === page.selection.checkId && call.args.offset === page.offset);
                assert.equal(declared.length, 1);
                const sourceCall = declared[0], native = originalResult(sourceCall, body, false);
                assert.equal(native.detail.id, selected.ref);
                assert.deepEqual(page, native.value);
                const pending = pendingRecovery.findIndex(call => call.id === sourceCall.id);
                if (pending >= 0) {
                  assert(!recoveredPages.has(sourceCall.id!));
                  recoveredPages.set(sourceCall.id!, { sourceCall, page, detailRef: native.detail.id,
                    delivery: { kind: 'archive', lookupCallId: selected.lookupCallId, chunks: selected.chunks,
                      historicalOnly: true, refreshesSourceApplicability: false } });
                  let next: RecoveredPage | undefined;
                  while ((next = [...recoveredPages.values()].find(item =>
                    !checkStates.get(item.page.selection.checkId)!.complete &&
                    item.page.offset === checkStates.get(item.page.selection.checkId)!.offset))) {
                    consumeCheckPage(next.sourceCall, next.page, next.detailRef, next.delivery);
                    pendingRecovery.splice(pendingRecovery.findIndex(call => call.id === next!.sourceCall.id), 1);
                    recoveredPages.delete(next.sourceCall.id!);
                  }
                } else {
                  assert(slicePages.some(prior => prior.toolCallId === sourceCall.id &&
                    prior.detailRef === selected.ref && prior.text === page.text),
                  'A query may also return an already delivered original head page');
                }
                recovery.splice(recovery.indexOf(selected), 1);
              }
            }
          }
        }
        const choice = body.tool_choice?.function?.name;
        const tasks = local.store.list('subagent-task', owner).filter((item: any) => item.sessionId === session.id);
        const producer = tasks.find((item: any) => item.role.id === 'gameplay');
        const consumer = tasks.find((item: any) => item.role.id === 'framework');
        const structured = scheduled && entryWritten && producer?.status === 'merged' && consumer?.status === 'merged';
        if (choice === 'update_plan' || names.length === 1 && names[0] === 'update_plan' || !choice && !planWritten) {
          call = { name: 'update_plan', args: { objective: goal.objective, contractHash: goal.contractHash,
            steps: [{ id: 'slice-work', text: '推进已声明切片的依赖、入口和原始运行检查',
              acceptance: remaining, status: 'in_progress',
              ...(structured ? { action: 'playtest', target: { engine: 'browser' },
                expectedEvidence: [{ kind: 'playtest' }] } : {}) }] } };
          if (structured) scheduledPlanWritten = true;
        } else if (choice === 'read_file') {
          call = { name: 'read_file', args: {} }; // Host supplies only its authenticated focus arguments.
        } else if (scheduled && choice === 'read_playtest_log') {
          const start = system.indexOf('{"protocol":"LIGHTMAO_GOAL_EXECUTION_FOCUS_V1"');
          assert(start >= 0, 'Scheduled check must be declared by the actual host request');
          const host = JSON.parse(system.slice(start).split('\n')[0]);
          assert(host.functionalSliceRead && host.next.tool === 'read_playtest_log');
          assert.equal(host.next.parameters.jobId, playedJobId);
          assert.equal(host.grantsAcceptance, false); assert.equal(host.progressGranted, false);
          wire.hostFocus = host;
          // No fixture enumeration or cursor selection in this scenario.
          call = { name: host.next.tool, args: host.next.parameters };
        } else if (resuming && !entryWritten) {
          // Main authors the entry through its ordinary SDK before automatic
          // dispatch. The private consumer inherits it in the prepared branch.
          call = { name: 'write_file', args: { path: 'index.html', content: entry } };
        } else if (!contractWritten) {
          call = { name: 'write_file', args: { path: 'docs/game-contract.json', content: contract } };
        } else if (resuming && (phase === 'resumed' || userStop && consumer?.status === 'cancelled')) {
          assert(producer?.status === 'merged' && consumer);
          if (phase === 'resumed' && userStop && !resumeRequested ||
            !userStop && consumer.status === 'interrupted' && !resumeRequested)
            call = { name: 'resume_subagent', args: { taskId: consumer.id } };
          else if (['queued', 'running'].includes(consumer.status) ||
            !userStop && consumer.status === 'interrupted' && resumeRequested)
            call = { name: 'get_subagent_result', args: { taskId: consumer.id, waitSeconds: 25 } };
          // The resumed consumer's source submission is retained without
          // confusing a partial fixture with whole-game integration acceptance.
        } else if (producer?.status !== 'merged' || consumer?.status !== 'merged') {
          const target = producer?.status !== 'merged' ? producer : consumer;
          if (!target) call = { name: 'get_subagent_result', args: {} };
          else if (target.status === 'verified') call = { name: 'apply_subagent_changes', args: { taskId: target.id } };
          else if (target.status === 'reported') {
            const disposition = local.collaboration.sourceDisposition(owner, project.id, target.id);
            call = disposition.receipt?.input.decision === 'integrate_requested'
              ? { name: 'verify_subagent_result', args: { taskId: target.id } }
              : { name: 'record_subagent_disposition', args: { taskId: target.id, decision: 'integrate_requested',
                reason: 'Review original fixture source, then verify and CAS merge; ' + remaining } };
          } else {
            assert(['queued', 'running'].includes(target.status), JSON.stringify(target));
            call = { name: 'get_subagent_result', args: { taskId: target.id, waitSeconds: 25 } };
          }
        } else if (!entryWritten) {
          call = { name: 'write_file', args: { path: 'index.html', content: entry } };
        } else if (scheduled && !scheduledPlanWritten) {
          call = { name: 'update_plan', args: { objective: goal.objective, contractHash: goal.contractHash,
            steps: [{ id: 'slice-work', text: '逐页核对原攻击切片的输入和检查证据',
              acceptance: remaining, status: 'in_progress', action: 'playtest',
              target: { engine: 'browser' }, expectedEvidence: [{ kind: 'playtest' }] }] } };
          scheduledPlanWritten = true;
        } else if (!played) {
          call = { name: 'run_browser_playtest', args: {
            entry: 'index.html', goal: 'Exercise actual integrated declared fixture slice',
            maxDurationSeconds: 30, viewport: { width: 320, height: 240 }, audioSampleSeconds: 3,
            actionRules: [{ actionId: 'attack', when: [{ field: 'hp', op: 'eq', value: 6 }] }],
            stopWhen: { all: [{ field: 'hp', op: 'eq', value: 4 }], holdMs: 400 },
            captureTargets: [{ id: 'attack-frame', all: [{ field: 'hp', op: 'eq', value: 4 }] }],
            assertions: [{ field: 'hp', op: 'eq', value: 4 }],
          } };
        } else if (scheduled) {
          assert.equal(checks.length, declaration.checks.length,
            'Host must schedule every check and continuation page without fixture-selected reads');
        } else if (drift) {
          if (!refusal) {
            if (!slicePages.length || edited) {
              const state = checkStates.get('hp')!;
              call = { name: 'read_playtest_log', args: { jobId: playedJobId, view: 'functional-slice',
                sliceSelection: { sliceId: 'attack', checkId: 'hp' },
                offset: edited ? state.offset : 0,
                ...(edited ? { snapshot: state.snapshot } : {}) } };
            } else if (!driftSourceRead) {
              call = sourceReadRecovery
                ? { name: 'read_tool_result', args: { ref: sourceReadRecovery.ref, view: 'result',
                  offset: sourceReadRecovery.offset, limit: 4000 } }
                : { name: 'read_file', args: { path: mutation.path } };
            } else {
              const asset = tasks.find((item: any) => item.role.id === 'assets');
              if (scenario === 'interface-drift' && asset &&
                !local.collaboration.taskSettlement(owner, project.id, asset.id).settled) {
                assert.equal(asset.changes.length, 0);
                assert(!asset.sourceSubmission && !asset.assetProduction);
                call = asset.status === 'reported'
                  ? { name: 'verify_subagent_result', args: { taskId: asset.id } }
                  : { name: 'get_subagent_result', args: { taskId: asset.id, waitSeconds: 25 } };
              } else {
                call = { name: 'edit_file', args: { ...mutation, expectedSha256: sha(originalMutationSource) } };
              }
            }
          }
        } else if (recovery.length || pendingRecovery.length) {
          const previousTurns = wires.filter(item => item.roleId === 'main' &&
            item.calls?.some((selected: Call) => selected.mainRunId === goal.currentRunId)).length;
          // Bounded original readbacks fit the unchanged atomic working set.
          // Discover refs through a real reader call before using any DB ref.
          // Query-only calls do not inspect any original body. Interleave
          // bounded lookups with genuine body reads so the unchanged host
          // stagnation guard can observe actual new archive coverage.
          const queries = [...new Set(pendingRecovery.map(recoveryQuery))]
            .filter(query => !queriedRecovery.has(query));
          assert(recovery.length || queries.length, 'All requested native pages must be found through actual lookups');
          calls = previousTurns >= 3 ? [] : recovery.length
            ? recovery.slice(0, 3).map(item => ({ name: 'read_tool_result',
              args: { ref: item.ref, view: 'result', offset: item.offset, limit: 4000 } }))
            : queries.slice(0, 15).map(query => ({ name: 'read_tool_result', args: { query } }));
        } else if (checks.length < declaration.checks.length) {
          const jobs = local.store.list('playtest', owner).filter((job: any) => job.id === playedJobId);
          assert.equal(jobs.length, 1); assert.equal(jobs[0].status, 'passed');
          assert.equal(jobs[0].executionBoundary.status, 'stable');
          const previousTurns = wires.filter(item => item.roleId === 'main' &&
            item.calls?.some((selected: Call) => selected.mainRunId === goal.currentRunId)).length;
          // Request all known original continuation pages before the host's
          // ordinary playable-plateau projection removes new native reads.
          // An oversized atomic group is archived by the unchanged host; the
          // next Main discovers refs through exact selection queries
          // and recovers original bodies in bounded groups across real rounds.
          calls = previousTurns >= 3 ? [] : declaration.checks.filter(check =>
            !checkStates.get(check.id)!.complete).flatMap(check => {
            const state = checkStates.get(check.id)!;
            const offsets = state.totalChars === undefined ? [state.offset] :
              Array.from({ length: Math.ceil((state.totalChars - state.offset) / 3000) },
                (_, index) => state.offset + index * 3000);
            return offsets.map(offset => ({ name: 'read_playtest_log', args: { jobId: jobs[0].id, view: 'functional-slice',
              sliceSelection: { sliceId: 'attack', checkId: check.id },
              offset, ...(state.snapshot ? { snapshot: state.snapshot } : {}) } }));
          });
        } else if (rulePipeline?.role === 'main' && !rulePipeline.done) {
          calls = rulePipeline.nextBatch();
          if (calls.length === 1) call = calls[0];
        }
        if (choice) assert.equal(call?.name, choice, 'Honor actual focused Main tool choice');
        if (call) calls = [call];
        for (const selected of calls) selected.mainRunId = goal.currentRunId;
        previous = calls;
      }
      if (call && !calls.length) calls = [call];
      if (resuming) calls = calls.map(selected => {
        if (names.includes(selected.name)) return selected;
        assert(names.includes('load_capabilities'));
        return { name: 'load_capabilities', args: { groups: ['collaboration', 'game'] } };
      });
      if (rulePipeline) calls = calls.map(selected => {
        if (names.includes(selected.name)) return selected;
        assert(names.includes('load_capabilities'), 'Actual rule tool must be available through ordinary capability loading');
        return { name: 'load_capabilities', args: { groups: ['perception', 'game', 'collaboration'] } };
      });
      if (rulePipeline && !child && !report) previous = calls;
      for (const [index, selected] of calls.entries()) {
        assert(names.includes(selected.name), 'Actual tool declaration required: ' + selected.name + '; ' + names.join(','));
        selected.id = 'slice-main-sdk-' + (wires.length - 1) + '-' + index;
        if (resuming && selected.name === 'resume_subagent') resumeRequested = true;
      }
      assert(wires.length < (rulePipeline ? 160 : 100), 'Fixture must converge without changing production budgets');
      const delta = calls.length ? { role: 'assistant', tool_calls: calls.map((selected, index) => ({
        index, id: selected.id, type: 'function',
        function: { name: selected.name, arguments: JSON.stringify(selected.args) } })) }
        : { role: 'assistant', content: report ? JSON.stringify({ summary: remaining }) : remaining };
      const frame = (value: any, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta: value, finish_reason: finish }],
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      Object.assign(wire, { taskId: task?.id, roleId: child ? task.role.id : report ? 'report' : 'main',
        reply, replySha256: sha(reply), call: calls.length === 1 ? calls[0] : undefined, calls });
      if (resuming && phase === 'resumed') {
        const consumer = local.store.list('subagent-task', owner).find((item: any) => item.role.id === 'framework');
        wire.recoveryObservation = { goal: local.workflows.goal(owner, session.id),
          mainProject: local.store.get('project', project.id, owner),
          privateProject: consumer && local.store.get('project', consumer.id, owner),
          task: consumer };
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end('{}');
    }
  });
  t.after(async () => {
    const evidence = {
      protocol: 'game-functional-slice-main-sdk-native-v1', root, runtime, scenario, passed, owner,
      project, session, run: run && local?.store.get('run', run.id, owner), errors,
      identities: before, finalIdentities: await identities(), installationFiles,
      tasks: local?.store.list('subagent-task', owner),
      playtest: local?.store.list('playtest', owner).find((job: any) => job.id === playedJobId),
      mainRuns: local?.store.list('run', owner).filter((item: any) => item.sessionId === session?.id),
      pages, slicePages, checks, wires, gateway,
      ...(rulePipeline ? { rulePipeline, ruleReviewRole,
        fixtureTiming: { diagnosticWait, observerDeadlineMs: fixtureDeadlineMs, testTimeoutMs: fixtureTimeoutMs,
          originalObserverDeadlineMs: 165000, productionRateLimitsChanged: false,
          reason: diagnosticWait === 'extended-rate-wait'
            ? 'Explicit free diagnostic observation after original165000ms all128 failure with actual MODEL_RATE_WAIT/not_started. Production guards and wire160 bound remain unchanged.'
            : 'Original fixture observation deadline.' },
        requiredRuleRows: local?.store.db.prepare(
          "SELECT kind,id,owner,data FROM records WHERE owner=? AND kind LIKE 'required-rule-%' ORDER BY kind,id").all(owner) } : {}),
      ...(resuming ? { recovery: { beforeStop, afterRestart, afterResume, continuedRun, resumedSnapshots,
        originalRecords, finalRecords: retainedRecords().filter((row: any) =>
          originalRecords.some(original => original.kind === row.kind && original.id === row.id)), resumeRefusal },
        playtests: local?.store.list('playtest', owner) } : {}),
      goal: session && local?.workflows.goal(owner, session.id),
      fixtureSources: { contract, rules, feedback, entry }, declaration,
      ...(drift ? { drift: { mutation, originalMutationSource, currentMutationSource,
        originalRecords, finalRecords: retainedRecords(), refusal, sourceReadRecovery,
        oldEvidenceApplicability: refusal ? 'refused' : 'unverified', semanticInterfaceCompatibility: 'unverified' } } : {}),
      originalMainSDKOrganization: true, fixtureAuthored: true, realModelDecisions: 'unverified',
      paidCalls: 0, fullGameAcceptance: false, grantsAcceptance: false,
      setupPermissions, setupPlugins,
      finalPermissions: api?.store.list('permissions', owner), finalPlugins: api?.store.list('plugin', owner),
    };
    await local?.app.close(); await api?.app.close();
    provider.closeAllConnections();
    await new Promise<void>(done => provider.close(() => done()));
    await writeFile(join(root, 'evidence.private.json'), JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
    t.diagnostic('Native Main SDK evidence: ' + root);
  });
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
  api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unbilled-slice-main',
    arkBase: 'http://127.0.0.1:' + (provider.address() as any).port });
  gateway = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const makeAgent = () => createLocalAgent({ dataDir: join(root, 'agent'),
    apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  local = await makeAgent();
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  const headers = { authorization: 'Bearer ' + login.token };
  const invoke = async (url: string, payload?: object) => {
    const response = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
    assert.equal(response.statusCode, 200, response.body); return response.json();
  };
  await invoke('/local/bootstrap');
  setupPermissions = api.store.list('permissions', owner); setupPlugins = api.store.list('plugin', owner);
  project = await invoke('/local/projects', { name: 'Free ordinary Main SDK functional slice', engine: 'Web' });
  session = await invoke('/local/sessions', { projectId: project.id });
  // The test does not seed a Goal, plan, parent run, contract, task or source.
  // All execution work enters through the ordinary authenticated run route.
  run = await invoke('/local/sessions/' + session.id + '/runs', {
    prompt: '开发一个可玩游戏，声明攻击功能切片，按实际依赖交付协作并整合唯一入口，再检查实际输入、状态、像素和声音。' +
      '本次是免费隔离调用链验证；' + remaining, mode: 'ark', workMode: 'goal',
  });
  const deadline = Date.now() + fixtureDeadlineMs;
  if (resuming) {
    let job: any;
    while (!errors.length && Date.now() < deadline) {
      const consumer = local.store.list('subagent-task', owner).find((task: any) => task.role.id === 'framework');
      job = local.store.list('playtest', owner).find((item: any) => item.projectId === consumer?.id);
      if (job?.inputActions === 1) {
        assert.equal(job.status, 'running'); assert(!consumer.sourceSubmission);
        const originalStart = job.executionBoundary?.start && local.store.get(
          'playtest-execution-start-v1', job.executionBoundary.start.ref, owner);
        assert(originalStart?.capture?.context && !originalStart.capture.reason,
          'Original private start must be authenticated before interruption: ' +
          JSON.stringify({ reason: originalStart?.capture?.reason,
            contextFailure: originalStart?.capture?.contextFailure }));
        assert.equal(originalStart.capture.context.execution.projectId, consumer.id);
        assert.equal(originalStart.capture.context.execution.sessionId, consumer.id);
        assert.equal(originalStart.capture.context.execution.runId, consumer.runtimeAttempt.id);
        assert.equal(originalStart.capture.context.task.id, consumer.id);
        assert.equal(originalStart.capture.context.task.runtimeAttempt.id, consumer.runtimeAttempt.id);
        beforeStop = { job, task: consumer,
          run: local.store.get('run', local.workflows.goal(owner, session.id).currentRunId, owner) };
        break;
      }
      await local.tick(); await delay(20);
    }
    assert.deepEqual(errors, []); assert(beforeStop, 'Declared consumer must acquire an original native input');
    await delay(400); // Collect actual post-input audio before host interruption.
    assert.equal(local.store.get('playtest', job.id, owner).status, 'running');
    if (userStop) {
      await invoke('/local/projects/' + project.id + '/subagents/' + beforeStop.task.id + '/cancel', {});
      while (!errors.length && Date.now() < deadline &&
        local.store.list('run', owner).some((item: any) => item.sessionId === session.id && item.status === 'running'))
        await delay(20);
    }
    await local.app.close();
    local = await makeAgent();
    afterRestart = { job: local.store.get('playtest', job.id, owner),
      task: local.store.get('subagent-task', beforeStop.task.id, owner),
      run: local.store.get('run', beforeStop.run.id, owner) };
    assert.equal(afterRestart.job.status, 'interrupted');
    assert.equal(afterRestart.job.executionBoundary.status, 'unknown');
    assert.equal(afterRestart.task.status, userStop ? 'cancelled' : 'interrupted');
    assert.deepEqual(afterRestart.task.runtimeAttempt, beforeStop.task.runtimeAttempt);
    assert(!afterRestart.task.sourceSubmission, 'Never resume an already source-submitted consumer');
    originalRecords = retainedRecords();
    phase = 'resumed'; previous = []; planWritten = false;
    const priorGoal = local.workflows.goal(owner, session.id);
    await invoke('/local/sessions/' + session.id + '/goal/control',
      { action: 'resume', revision: priorGoal.revision });
    while (!errors.length && Date.now() < deadline) {
      const current = local.store.get('subagent-task', beforeStop.task.id, owner);
      const fresh = local.store.list('playtest', owner).find((item: any) => item.id !== job.id);
      const goal = local.workflows.goal(owner, session.id);
      const currentOrLast = goal.currentRunId ?? goal.lastRunId;
      continuedRun = currentOrLast ? local.store.get('run', currentOrLast, owner) : undefined;
      if ((userStop ? resumeRefusal && current.status === 'cancelled'
        : current.status === 'reported' && fresh?.status === 'passed') &&
        continuedRun && continuedRun.status !== 'running') {
        afterResume = { task: current, job: fresh, run: continuedRun, goal };
        break;
      }
      await local.tick(); await delay(20);
    }
    assert.deepEqual(errors, []); assert(afterResume, 'Declared consumer recovery did not converge');
    assert.notEqual(continuedRun.id, run.id);
    assert.deepEqual(local.store.get('playtest', job.id, owner), afterRestart.job);
    assert.deepEqual(retainedRecords().filter((row: any) => originalRecords.some(original =>
      original.kind === row.kind && original.id === row.id)), originalRecords);
    for (const field of ['sourceBinding', 'goalBinding', 'contextPackage', 'dependsOn',
      'upstreamDeliveries', 'dependencyPreparation', 'consumedDependencies', 'baseSha256'])
      assert.deepEqual(afterResume.task[field], afterRestart.task[field]);
    if (userStop) {
      assert(resumeRefusal); assert.equal(resumedSnapshots.length, 0);
      assert.deepEqual(afterResume.task.runtimeAttempt, afterRestart.task.runtimeAttempt);
      assert.equal(local.store.list('playtest', owner).length, 1);
    } else {
      const fresh = afterResume.job;
      assert(resumedSnapshots.length > 2); assert(afterResume.task.sourceSubmission);
      assert.equal(afterResume.task.runtimeAttempt.number, afterRestart.task.runtimeAttempt.number + 1);
      assert.equal(fresh.runId, afterResume.task.runtimeAttempt.id);
      assert.equal(fresh.projectId, afterResume.task.id); assert.equal(fresh.sessionId, afterResume.task.id);
      assert.notEqual(fresh.runId, job.runId); assert.equal(fresh.sourceSha256, job.sourceSha256);
      assert.equal(fresh.executionBoundary.status, 'stable'); assert.equal(fresh.inputActions, 1);
      assert.equal(fresh.lastObservedState.hp, 4);
      assert(fresh.audioCapture.samples.some((sample: any) => !sample.silent));
      assert.equal(local.store.list('playtest', owner).length, 2);
    }
    assert.equal(afterResume.goal.completion, undefined);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 0);
    assert.deepEqual(api.store.list('permissions', owner), setupPermissions);
    assert.deepEqual(api.store.list('plugin', owner), setupPlugins);
    assert.deepEqual(await identities(), before);
    passed = true;
    return;
  }
  while (!errors.length && Date.now() < deadline) {
    const runs = local.store.list('run', owner).filter((item: any) => item.sessionId === session.id);
    const goal = local.workflows.goal(owner, session.id);
    assert(goal && ['active', 'reviewing'].includes(goal.status),
      'Ordinary Goal continuation stopped: ' + JSON.stringify({ status: goal?.status, reason: goal?.reason }));
    const done = drift ? !!refusal : checks.length === 3 && (!rulePipeline || rulePipeline.done);
    if (done && runs.every((item: any) => item.status !== 'running')) break;
    if (!done) await local.tick();
    await delay(20);
  }
  assert.deepEqual(errors, []);
  run = local.store.get('run', run.id, owner);
  assert.equal(run.status, 'completed', run.error);
  if (drift) {
    assert(refusal, 'Actual Main must receive the original-source refusal');
    assert.equal(slicePages.length, 1);
    assert.equal(checks.length, 0, 'An authenticated head is not a complete check delivery');
    assert.deepEqual(retainedRecords(), originalRecords);
  } else assert.equal(checks.length, 3);
  if (rulePipeline) assert.equal(rulePipeline.done, true, 'The complete new pipeline must reach the actual SDK');
  assert(['active', 'reviewing'].includes(local.workflows.goal(owner, session.id).status));
  const tasks = local.store.list('subagent-task', owner);
  for (const role of ['gameplay', 'framework']) {
    const selected = tasks.filter((task: any) => task.role.id === role);
    assert.equal(selected.length, 1); assert.equal(selected[0].status, 'merged');
    assert(selected[0].sourceSubmission && selected[0].integratedDelivery);
    const declared = pages.filter(page => page.taskId === selected[0].id && page.page.field === 'functional-slice:attack');
    assert(declared.at(-1)?.page.complete);
    assert.deepEqual(JSON.parse(declared.map(page => page.page.text).join('')).declaration, declaration);
  }
  for (const [path, content] of Object.entries({ 'docs/game-contract.json': contract,
    'gameplay/rules.js': rules, 'runtime/feedback.js': feedback, 'index.html': entry }))
    assert.equal(await readFile(join(project.root, path), 'utf8'), drift && path === mutation.path ? currentMutationSource : content);
  assert.equal(local.store.list('playtest', owner).length, 1);
  assert.equal(api.store.list('generation', owner).length, 0);
  assert.equal(api.store.list('perception-job', owner).length, 0);
  assert.deepEqual(api.store.list('permissions', owner), setupPermissions);
  assert.deepEqual(api.store.list('plugin', owner), setupPlugins);
  assert.deepEqual(await identities(), before);
  passed = true;
});

function recoveryQuery(call: Call) {
  // Match the exact original selection plus an authored offset prefix. This
  // fixture's known page range has at most three matches per prefix, within
  // the unchanged host search cap of five. Full offsets are still discovered
  // from authentic bodies, never inferred from hidden IDs or result ordering.
  const query = JSON.stringify({ arguments: { sliceSelection: call.args.sliceSelection } }, null, 2);
  const start = query.indexOf('"sliceSelection"');
  assert(Number.isSafeInteger(call.args.offset) && call.args.offset >= 0);
  const selection = query.slice(start, query.lastIndexOf('\n  }')).trim() +
    ',\n    "offset": ' + String(call.args.offset)[0];
  assert(selection.length <= 200);
  return selection;
}
