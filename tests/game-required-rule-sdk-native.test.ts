import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { BROWSER_RUNTIME_FILES } from '../apps/agent/browser-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { restoreRequiredRuleDisplay } from '../apps/agent/game-required-rule-display.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const text = (value: any): string => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n') : JSON.stringify(value);
const runtime = process.env.LIGHTMAO_REQUIRED_RULE_SDK_RUNTIME ?? 'source';
const scenario = process.env.LIGHTMAO_REQUIRED_RULE_SDK_SCENARIO ?? 'main-complete';
const volume = process.env.LIGHTMAO_REQUIRED_RULE_SDK_VOLUME ?? 'small';
const referenceMode = process.env.LIGHTMAO_REQUIRED_RULE_SDK_REFERENCES ?? 'queued';
const nativeReferences = referenceMode === 'native';
const childScenario = scenario.startsWith('child-');
const stopped = scenario.endsWith('-stop'), drift = scenario.endsWith('-drift');
const remaining = 'Actual reference rules, runtime semantics, full audiovisual fidelity and whole game acceptance remain unverified.';
type Call = { id?: string; name: string; args: any };
type Cursor = { previous?: Call; page?: any; full: string; done: boolean; failed?: boolean; restarted?: boolean;
  observationIndex?: number; pendingObservation?: any };
// Small genuine authored sample bytes, explicitly unrelated to the user recording.
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAFF/f//Z', 'base64');
function authoredAudio() {
  const bytes = Buffer.alloc(44 + 4800);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVE', 8);
  bytes.write('fmt ', 12); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(24000, 24); bytes.writeUInt32LE(48000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let index = 0; index < 2400; index++)
    bytes.writeInt16LE(Math.round(6000 * Math.sin(2 * Math.PI * 440 * index / 24000)), 44 + index * 2);
  return bytes;
}
const audio = authoredAudio();

// The provider authors only HTTP responses and reads receipts. It never calls
// application tools or mutates a project/Goal/task. User stop and intentional
// physical source damage are driven by the outer isolated control harness.
test('ordinary Main or complete-scope child SDK extracts and reads independent required rules', {
  skip: process.platform !== 'darwin', timeout: 180000,
}, async t => {
  assert(['source', 'dist'].includes(runtime));
  assert(['small', 'large'].includes(volume));
  assert(['queued', 'native'].includes(referenceMode));
  assert(['main-complete', 'child-complete', 'main-stop', 'child-stop', 'main-drift', 'child-drift'].includes(scenario));
  const workspace = resolve(import.meta.dirname, '..');
  const root = await realpath(await mkdtemp('/tmp/lm-required-rule-sdk-native-'));
  const paths = [
    'apps/agent/server.ts', 'apps/api/server.ts', 'apps/agent/reference-media.ts',
    'apps/agent/perception-tools.ts', 'apps/agent/tool-context.ts',
    'apps/agent/game-required-rule-source.ts', 'apps/agent/game-required-rule-reference.ts',
    'apps/agent/game-required-rule-protocol.ts', 'apps/agent/game-required-rule-inventory.ts',
    'apps/agent/game-required-rule-read.ts', 'apps/agent/long-horizon.ts', 'packages/shared/long-horizon.ts',
    'apps/agent/game-required-rule-display.ts', 'scripts/required-rule-display-audit.mts',
    'apps/agent/game-contract-review.ts', 'apps/agent/perception-original-archive.ts',
    'apps/agent/perception-native-response.ts', 'apps/api/perception-native-response.ts',
    'apps/api/auth.ts',
    'packages/shared/perception-originals.ts', 'apps/api/perception.ts',
    'apps/agent/collaboration.ts', 'apps/agent/collaboration-tools.ts',
    'apps/agent/isolation.ts', 'apps/agent/file-worker.ts', 'apps/agent/engine-snapshot.ts',
    'apps/agent/project-fingerprint-worker.ts', 'apps/agent/runtime-identity.ts',
    'apps/agent/workflows.ts', 'apps/agent/goal-observer.ts',
    'apps/agent/main-preflight-focus.ts', 'apps/agent/model-request-budget.ts',
    'apps/agent/goal-supervisor-worker.ts', 'scripts/build-runtime.mjs',
    'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
    'dist/runtime/project-fingerprint-worker.cjs', 'dist/runtime/goal-supervisor-worker.cjs',
    'tests/game-required-rule-sdk-native.test.ts', 'tests/native-gateway-capture.ts',
    'scripts/audit-required-rule-sdk-native.mts', ...Object.values(BROWSER_RUNTIME_FILES),
    ...(nativeReferences ? ['scripts/audit-required-rule-native-observations.mts'] : []),
  ];
  const identities = () => Promise.all([...new Set(paths)].map(async path => {
    const bytes = await readFile(join(workspace, path));
    return { path, bytes: bytes.length, sha256: sha(bytes) };
  }));
  const before = await identities(), installationFiles: any[] = [];
  let createApi = sourceApi, createLocalAgent = sourceAgent;
  if (runtime === 'dist') {
    for (const path of ['dist/api/server.js', 'dist/agent/server.js', 'dist/runtime/file-worker.cjs',
      'dist/runtime/project-fingerprint-worker.cjs', 'dist/runtime/goal-supervisor-worker.cjs',
      'dist/agent/isolation-broker.js', 'dist/agent/engine-worker.js', ...Object.values(BROWSER_RUNTIME_FILES)]) {
      const destination = join(root, 'installation', path);
      await mkdir(dirname(destination), { recursive: true });
      await cp(join(workspace, path), destination);
      const bytes = await readFile(destination);
      installationFiles.push({ path, bytes: bytes.length, sha256: sha(bytes) });
    }
    await symlink(join(workspace, 'node_modules'), join(root, 'installation/node_modules'), 'dir');
    await writeFile(join(root, 'installation/package.json'), JSON.stringify({ type: 'module', private: true }));
    createApi = (await import(pathToFileURL(join(root, 'installation/dist/api/server.js')).href)).createApi;
    createLocalAgent = (await import(pathToFileURL(join(root, 'installation/dist/agent/server.js')).href)).createLocalAgent;
  }
  let api: any, local: any, owner = '', project: any, session: any, run: any, passed = false;
  let setupPermissions: any, setupPlugins: any, previous: Call | undefined;
  let outlined = false, planned = false, delegated = false;
  let barrierReached = false, barrierReleased = false, mutation: any, stopReceipt: any;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const main: Cursor = { full: '', done: false };
  const children = new Map<string, Cursor>();
  const references: any[] = [], wires: any[] = [], pages: any[] = [], refusals: any[] = [], errors: string[] = [];
  const authorityWaits: any[] = [];
  const observationReads: any[] = [], nativeGets: any[] = [];
  let originalPerceptionRows: any[] = [];
  const perceptionRows = () => api.store.db.prepare(
    "SELECT kind,id,owner,data FROM records WHERE (owner=? AND kind LIKE 'perception-%') OR (owner='system' AND kind='usage' AND json_extract(data,'$.userId')=? AND json_extract(data,'$.perceptionJobId') IS NOT NULL) ORDER BY kind,id")
    .all(owner, owner);
  let authorityWait: { record: any; release: () => void } | undefined;
  let gateway: any[] = [];
  const inventoryRows = () => local.store.db.prepare(
    "SELECT kind,id,owner,data FROM records WHERE owner=? AND kind LIKE 'required-rule-%' ORDER BY kind,id").all(owner);
  let beforeDrift: any[] = [];
  const sse = (delta: any, finish: string) => 'data: ' + JSON.stringify({
    choices: [{ index: 0, delta, finish_reason: null }],
  }) + '\n\ndata: ' + JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason: finish }],
  }) + '\n\ndata: [DONE]\n\n';
  const original = (call: Call, body: any) => {
    const detail = local.store.list('tool-detail', owner).find((item: any) => item.toolCallId === call.id);
    assert(detail, 'Ordinary SDK must retain its original tool detail');
    const payload = local.store.get('tool-payload', detail.id, owner);
    assert(payload && sha(payload.text) === detail.sha256);
    const value = JSON.parse(payload.text);
    const delivered = body.messages.find((message: any) => message.role === 'tool' && message.tool_call_id === call.id);
    assert(delivered, 'Actual next SDK request must deliver the original call result');
    const received = text(delivered.content);
    assert(received.includes(detail.summary), 'The actual SDK wire retains the complete displayed summary');
    return { detail, payload, value, received };
  };
  const consume = (cursor: Cursor, body: any, roleId: string) => {
    if (!cursor.previous) return;
    const call = cursor.previous, value = original(call, body);
    if (call.name === 'load_capabilities') { cursor.previous = undefined; return; }
    if (nativeReferences && (call.name === 'get_perception_result' ||
      call.name === 'analyze_reference' && call.args.purpose !== 'required-rules')) {
      assert(!value.detail.isError, value.detail.summary);
      const job = JSON.parse(text(value.value.result.content));
      const target = references[Math.floor((cursor.observationIndex ?? 0) / 2)];
      const purpose = (cursor.observationIndex ?? 0) % 2 === 0 ? 'vision' : 'audio';
      assert.equal(job.purpose, purpose); assert.equal(job.projectId, project.id);
      assert.equal(job.sourceVersion, target.media.sha256);
      observationReads.push({ roleId, toolCallId: call.id, detailRef: value.detail.id,
        jobId: job.id, purpose, status: job.status, wireIndex: wires.length - 1 });
      if (call.name === 'analyze_reference') cursor.pendingObservation = job;
      else {
        assert.equal(job.id, cursor.pendingObservation.id);
        assert.equal(job.status, 'completed'); assert(job.outputSha256 && job.result);
        cursor.observationIndex = (cursor.observationIndex ?? 0) + 1;
        cursor.pendingObservation = undefined;
      }
      cursor.previous = undefined;
      return;
    }
    if (value.detail.isError) {
      assert(drift && call.name === 'list_references' && !cursor.failed);
      assert(value.received.includes('原链、适用性或游标已变化'));
      refusals.push({ roleId, toolCallId: call.id, detailRef: value.detail.id, received: value.received });
      cursor.failed = true; cursor.done = true; cursor.previous = undefined;
      return;
    }
    const page = JSON.parse(value.detail.summary);
    const fullPage = JSON.parse(text(value.value.result.content));
    assert.equal(page.protocol, 'lightmao-required-rule-inventory-page-v2');
    assert.equal(fullPage.protocol, page.protocol);
    assert.equal(page.text, fullPage.text.slice(0, page.text.length));
    assert.equal(page.offset, cursor.full.length);
    assert.equal(page.snapshot, fullPage.snapshot);
    assert.equal(page.nextOffset, page.offset + page.text.length === page.totalChars ? null : page.offset + page.text.length);
    assert.equal(page.complete, page.nextOffset === null);
    assert.equal(page.applicability, cursor.failed ? 'unknown' : 'current');
    assert.equal(page.grantsAcceptance, false); assert.equal(page.wholeGameVerified, false);
    pages.push({ roleId, toolCallId: call.id, detailRef: value.detail.id, page,
      originalPageSha256: sha(text(value.value.result.content)), wireIndex: wires.length - 1 });
    cursor.full += page.text; cursor.page = page; cursor.done = page.complete;
    if (cursor.done) {
      const outcome = restoreRequiredRuleDisplay(JSON.parse(cursor.full)) as any;
      assert.equal(outcome.status, 'partial');
      assert.equal(outcome.applicability, cursor.failed ? 'unknown' : 'current');
      assert(outcome.inventory.unitReview.length > 0);
      assert.equal(outcome.requiredRuleCompleteness, 'not-certified');
      assert.equal(outcome.grantsAcceptance, false); assert.equal(outcome.wholeGameVerified, false);
    }
    cursor.previous = undefined;
  };
  const nextRead = (cursor: Cursor): Call | undefined => {
    if (cursor.done) return;
    if (nativeReferences && (cursor.observationIndex ?? 0) < references.length * 2) {
      if (cursor.pendingObservation) return { name: 'get_perception_result', args: {
        jobId: cursor.pendingObservation.id, waitSeconds: 25,
      } };
      return { name: 'analyze_reference', args: {
        referenceId: references[Math.floor((cursor.observationIndex ?? 0) / 2)].media.id,
        purpose: (cursor.observationIndex ?? 0) % 2 === 0 ? 'vision' : 'audio',
      } };
    }
    if (!cursor.page) return { name: 'analyze_reference', args: { purpose: 'required-rules' } };
    if (cursor.failed && !cursor.restarted) {
      cursor.restarted = true;
      return { name: 'list_references', args: { view: 'required_rules', requiredRuleRef: cursor.page.ref, offset: 0 } };
    }
    return { name: 'list_references', args: {
      view: 'required_rules', requiredRuleRef: cursor.page.ref,
      offset: cursor.page.nextOffset, snapshot: cursor.page.snapshot,
    } };
  };
  const provider = createServer(async (request, response) => {
    let wire: any;
    try {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const system = body.messages.filter((message: any) => message.role === 'system')
        .map((message: any) => text(message.content)).join('\n');
      wire = { body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw) };
      wires.push(wire);
      if (system.startsWith('LIGHTMAO_SUMMARY_V1')) {
        const input = JSON.parse(text(body.messages.findLast((message: any) => message.role === 'user').content));
        const user = input.sourceParts.find((part: any) => part.authority === 'user');
        const prior = input.previous.find((part: any) => part.kind === 'goal');
        const ref = user?.sourceRef ?? input.citationCatalog.find((entry: any) =>
          entry.sources.some((source: any) => source.authority === 'user'))?.ref;
        assert(ref && (user?.text || prior?.text));
        wire.roleId = 'summary';
        wire.reply = sse({ role: 'assistant', content: JSON.stringify({
          items: [{ kind: 'goal', text: user?.text ?? prior.text, sourceRefs: [ref] }],
        }) }, 'stop');
      } else if (nativeReferences && body.stream === false && Array.isArray(body.messages[1]?.content)) {
        const input = JSON.parse(body.messages[1].content[0].text), evidence = input.evidence;
        assert.equal(evidence.length, 1); assert.equal(body.tools, undefined);
        const purpose = evidence[0].kind === 'image' ? 'vision' : 'audio';
        assert.equal(evidence[0].kind, purpose === 'vision' ? 'image' : 'audio');
        const job = api.store.list('perception-job', owner).find((item: any) =>
          item.purpose === purpose && item.inputManifest.some((row: any) => row.id === evidence[0].id) &&
          item.status === 'running');
        assert(job, 'PerceptionService owns the actual running original job');
        wire.roleId = 'reference-' + purpose; wire.perceptionJobId = job.id;
        wire.requestAtArrival = api.store.get('perception-request', job.id, owner);
        assert.equal(wire.requestAtArrival.requestBodySha256, sha(raw));
        const reply = { summary: 'Free authored native ' + purpose + ' observation',
          observations: [{ evidenceId: evidence[0].id, confidence: .6,
            text: 'Authored original ' + purpose + ' sample signal; gameplay semantics remain unverified',
            ...(purpose === 'audio' ? { startSeconds: 0, endSeconds: .1 } : {}) }],
          unknowns: ['Original ' + purpose + ' event identity and full recording coverage remain unknown'] };
        wire.reply = JSON.stringify({ id: 'free-native-reference-' + job.id, model: body.model,
          object: 'chat.completion', created: 1795046400,
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(reply),
            reasoning_content: 'Retain the original free reasoning text separately from observations.' } }],
          usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 } });
        wire.replyHeaders = { 'content-type': 'application/json', 'x-request-id': 'free-original-' + job.id };
      } else if (body.stream === false) {
        const inputText = text(body.messages.findLast((message: any) => message.role === 'user').content);
        if (inputText.startsWith('LIGHTMAO_GOAL_SUPERVISOR_V1')) {
          wire.roleId = 'goal-review';
          wire.reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
            content: JSON.stringify({ action: 'continue', summary: remaining, newAttempts: [],
              completionAssessment: { status: 'not_ready', explanation: remaining, missingEvidence: [remaining] } }) } }] });
        } else {
          const packet = JSON.parse(inputText);
          assert.equal(packet.protocol, 'lightmao-required-rule-source-v1');
          assert.deepEqual(packet.selectedReferenceIds, references.map(row => row.media.id).sort());
          assert.equal(packet.hostReferenceEvidence.sources.length, 2);
          assert.equal(packet.hostReferenceEvidence.candidates.length, nativeReferences ? 4 : 2);
          if (nativeReferences) {
            assert.equal(packet.hostReferenceEvidence.providerArchiveValidation, 'recorded-archives-authenticated');
            assert.equal(packet.hostReferenceEvidence.responseEnvelopeValidation, 'complete-native-response-authenticated');
            assert(!packet.gaps.some((row: any) => row.code.startsWith('provider-response-envelope-')));
            assert(packet.units.some((unit: any) => unit.kind === 'reference-observation'));
            originalPerceptionRows = perceptionRows();
          }
          assert(packet.units.some((unit: any) => unit.kind === 'reference-unknown'));
          assert(!Object.hasOwn(packet, 'contract') && !Object.hasOwn(packet, 'functionalSlices'));
          assert(!Object.hasOwn(packet, 'plan'));
          assert.equal(body.tools.length, 0); assert.equal(body.tool_choice, 'none');
          wire.roleId = 'required-rule-extraction';
          wire.packet = packet;
          const goalUnits = packet.units.filter((unit: any) => unit.kind === 'user-requirement');
          const rules = (volume === 'large' ? Array.from({ length: 128 }, () => goalUnits[0]) : goalUnits)
            .map((unit: any, index: number) => ({
            unitIds: [unit.id], classification: 'constraint', title: 'Retain the complete canonical requirement',
            initialConditions: ['Original initial conditions are unobserved'], inputIntent: 'Canonical requested input',
            expectedTransition: 'Preserve the requested transition; actual recording semantics remain unknown',
            visibleEffects: ['Original visual obligations remain unverified'],
            audio: { obligation: 'unknown', expectation: 'Original audio obligations remain unobserved' },
            lifecycle: ['entry', 'input'], uncertainties: ['Free authored reply validates transport only'],
            ...(volume === 'large' ? {
              unitIds: ['u1'], title: `Canonical obligation ${index + 1}`,
              initialConditions: ['Unobserved'], inputIntent: 'Requested input',
              expectedTransition: `Requested transition ${index + 1}`,
              visibleEffects: ['Unverified'], audio: { obligation: 'unknown', expectation: 'Unobserved' },
              uncertainties: ['Authored transport control'],
            } : {}),
          }));
          const reply = { status: 'partial', summary: remaining, rules,
            unitReview: packet.units.map((unit: any) => ({
              unitId: unit.id, disposition: unit.kind === 'user-requirement' ? 'rules' : 'unknown',
              ruleIndices: rules.flatMap((rule: any, index: number) =>
                rule.unitIds.includes(unit.id) || volume === 'large' && unit.id === goalUnits[0].id ? [index] : []),
              reason: 'Preserve the entire original source-unit disposition',
            })),
            openQuestions: packet.units.filter((unit: any) => unit.kind !== 'user-requirement')
              .map((unit: any) => ({ unitIds: [unit.id], question: unit.text,
                nextObservation: 'Observe the missing original reference semantics' })),
          };
          wire.reply = JSON.stringify({ choices: [{ finish_reason: 'stop',
            message: { role: 'assistant', content: JSON.stringify(reply) } }] });
          if (stopped) { barrierReached = true; await barrier; }
        }
      } else {
        assert.equal(body.stream, true);
        const names = (body.tools ?? []).map((tool: any) => tool.function.name);
        const isChild = system.includes('你是 LightMao 的独立子 Agent');
        const report = system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
        let call: Call | undefined, cursor: Cursor | undefined;
        if (isChild) {
          const context = JSON.parse(system.split('<role_task_context data_only="true">')[1].split('</role_task_context>')[0]);
          const task = local.store.get('subagent-task', context.taskId, owner);
          assert(task && task.role.id === 'rule-reader' && task.goalBinding.goalId === run.goalId);
          const parent = local.store.get('run', task.parentRunId, owner);
          assert.deepEqual([...parent.referenceIds].sort(), references.map(row => row.media.id).sort());
          wire.roleId = 'child'; wire.taskId = task.id;
          const beforeGoal = local.workflows.goal(owner, session.id);
          if (beforeGoal.status === 'reviewing') {
            // The harness drives the ordinary reviewer/tick, without changing
            // lifecycle, budgets or the active-only tool guard.
            const record = { wireIndex: wires.length - 1, goalId: beforeGoal.id,
              contractHash: beforeGoal.contractHash, beforeStatus: beforeGoal.status, ticks: 0 };
            authorityWaits.push(record); wire.authorityWait = record;
            await new Promise<void>(resolve => { authorityWait = { record, release: resolve }; });
            assert.equal(local.workflows.goal(owner, session.id).status, 'active');
          }
          cursor = children.get(task.id) ?? { full: '', done: false };
          children.set(task.id, cursor); consume(cursor, body, wire.roleId);
          call = nextRead(cursor);
        } else if (report) {
          wire.roleId = 'report';
          // This host report intentionally omits tool pairs. Preserve the
          // original cursor until the next ordinary Main request delivers it.
        } else {
          wire.roleId = 'main';
          const goal = local.workflows.goal(owner, session.id);
          assert(goal?.status === 'active');
          if (previous) {
            const value = original(previous, body);
            assert(!value.detail.isError, value.detail.summary);
            if (previous.name === 'update_plan') outlined = true;
            if (previous.name === 'plan_subagents') planned = true;
            if (previous.name === 'delegate_subagent') delegated = true;
            previous = undefined;
          }
          const choice = body.tool_choice?.function?.name;
          if (!outlined || choice === 'update_plan') call = { name: 'update_plan', args: {
            objective: goal.objective, contractHash: goal.contractHash,
            steps: [{ id: 'original-rule-inspection', text: '逐页检查完整规范和全部原参考的独立规则清单',
              acceptance: remaining, status: 'in_progress' }],
          } };
          else if (childScenario) {
            if (!planned) call = { name: 'plan_subagents', args: {
              objective: goal.objective, milestones: ['Inspect full original rule sources'],
              roles: [{ id: 'rule-reader', name: 'Original rule reader', kind: 'reviewer', writePaths: [],
                capabilities: ['perception'], responsibility: 'Inspect every independently sourced rule and unknown',
                deliveryContract: remaining }],
            } };
            else if (!delegated) call = { name: 'delegate_subagent', args: {
              roleId: 'rule-reader', objective: 'Inspect full original rule inventory through ordinary reference tools',
              acceptance: remaining, writePaths: [], checkpointEveryTurns: 4,
            } };
            else if (![...children.values()].some(value => value.done)) {
              const task = local.store.list('subagent-task', owner).find((task: any) => task.role.id === 'rule-reader');
              call = { name: 'get_subagent_result', args: { taskId: task.id, waitSeconds: 25 } };
            }
          } else {
            cursor = main; consume(cursor, body, wire.roleId);
            call = nextRead(cursor);
          }
          if (call && !cursor) previous = call;
        }
        if (drift && cursor?.page && !barrierReached) { barrierReached = true; await barrier; }
        if (call && !names.includes(call.name)) {
          assert(names.includes('load_capabilities'), 'Actual ordinary capability unavailable: ' + call.name);
          call = { name: 'load_capabilities', args: { groups: ['collaboration', 'perception'] } };
          if (!cursor) previous = call;
        }
        if (call) {
          assert(names.includes(call.name));
          call.id = 'required-rule-sdk-' + (wires.length - 1);
          wire.call = call;
          if (cursor) cursor.previous = call;
        }
        assert(wires.length < 80, 'Free fixture must converge within unchanged production budgets');
        wire.reply = sse(call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
          : { role: 'assistant', content: report ? JSON.stringify({ summary: remaining }) : remaining },
        call ? 'tool_calls' : 'stop');
      }
      wire.replySha256 = sha(wire.reply);
      response.writeHead(200, wire.replyHeaders ??
        { 'content-type': body.stream ? 'text/event-stream' : 'application/json' }).end(wire.reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
      if (wire) Object.assign(wire, { failureReply: '{}', failureReplySha256: sha('{}'), failureStatus: 500 });
      if (!response.headersSent) response.writeHead(500);
      response.end('{}');
    }
  });
  t.after(async () => {
    if (!barrierReleased) { barrierReleased = true; release(); }
    authorityWait?.release(); authorityWait = undefined;
    const evidence = {
      protocol: 'lightmao-required-rule-sdk-native-v1', root, runtime, scenario, volume, referenceMode, passed, owner,
      project, session, run: run && local?.store.get('run', run.id, owner),
      goal: session && local?.workflows.goal(owner, session.id), tasks: local?.store.list('subagent-task', owner),
      identities: before, finalIdentities: await identities(), installationFiles,
      references, wires, gateway, pages, refusals, errors, authorityWaits,
      finalReferences: local && references.map(row => local.store.get('reference-media', row.media.id, owner)),
      observationReads, nativeGets, originalPerceptionRows,
      finalPerceptionRows: api && perceptionRows(),
      mainRuns: local?.store.list('run', owner).filter((item: any) => item.sessionId === session?.id),
      cursors: { main, children: [...children.entries()] }, beforeDrift, finalInventoryRows: local && inventoryRows(),
      mutation, stopReceipt, barrierReached, barrierReleased,
      fixtureAuthored: true, realModelDecisions: 'unverified', paidCalls: 0,
      wholeGameVerified: false, grantsAcceptance: false,
      setupPermissions, setupPlugins,
      finalPermissions: api?.store.list('permissions', owner), finalPlugins: api?.store.list('plugin', owner),
    };
    await local?.app.close(); await api?.app.close();
    provider.closeAllConnections();
    await new Promise<void>(done => provider.close(() => done()));
    await writeFile(join(root, 'evidence.private.json'), JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
    t.diagnostic('Required-rule SDK originals: ' + root);
  });
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
  api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unbilled-rule-sdk',
    arkBase: 'http://127.0.0.1:' + (provider.address() as any).port });
  gateway = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (request: any, reply: any, payload: any) => {
    if (nativeReferences && request.method === 'GET' && request.url.startsWith('/api/perception/'))
      nativeGets.push({ method: request.method, path: request.url, status: reply.statusCode,
        responseText: String(payload), accept: request.headers.accept,
        cache: reply.getHeader('cache-control') });
    return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  const headers = { authorization: 'Bearer ' + login.token };
  const invoke = async (url: string, payload?: object) => {
    const response = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
    assert.equal(response.statusCode, 200, response.body); return response.json();
  };
  await invoke('/local/bootstrap');
  setupPermissions = api.store.list('permissions', owner); setupPlugins = api.store.list('plugin', owner);
  project = await invoke('/local/projects', { name: 'Free original rule SDK control', engine: 'Web' });
  session = await invoke('/local/sessions', { projectId: project.id });
  for (let index = 0; index < 2; index++) {
    const id = randomUUID(), source = Buffer.from('Explicit authored original reference source ' + index);
    const folder = join(root, 'agent/reference-media', sha(owner), id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'original'), source);
    if (nativeReferences) {
      await writeFile(join(folder, 'seen.jpg'), jpeg);
      await writeFile(join(folder, 'sound.wav'), audio);
    }
    const media = { id, projectId: project.id, name: 'Authored free source ' + index, mime: 'video/mp4',
      bytes: source.length, sha256: sha(source), status: 'ready', width: 160, height: 96,
      durationSeconds: 12 + index, hasVideo: true, hasAudio: true,
      frames: nativeReferences ? [{ id: 'seen', bytes: jpeg.length, sha256: sha(jpeg), seconds: 2 }] : [],
      audios: nativeReferences ? [{ id: 'sound', bytes: audio.length, sha256: sha(audio),
        offsetSeconds: 0, durationSeconds: .1 }] : [],
      analyses: nativeReferences ? [] : [{ purpose: 'vision', jobId: randomUUID(), status: 'queued' }],
      createdAt: '2026-11-19T00:00:00Z' };
    local.store.put('reference-media', owner, { ...media, ownerId: owner });
    references.push({ media, folder, source: source.toString(),
      ...(nativeReferences ? { samples: [{ path: 'seen.jpg', bytes: jpeg.length, sha256: sha(jpeg) },
        { path: 'sound.wav', bytes: audio.length, sha256: sha(audio) }] } : {}) });
  }
  run = await invoke('/local/sessions/' + session.id + '/runs', {
    prompt: '逐页检查提供录屏的完整必需规则。保留全部原参考与未知，先建立目标计划；' +
      (childScenario ? '分派一个只读reviewer检查独立规则清单。' : '主Agent调用独立规则提取并逐页回读。') +
      '这是免费的隔离调用链验证；' + remaining,
    referenceIds: references.map(row => row.media.id), mode: 'ark', workMode: 'goal',
  });
  const deadline = Date.now() + 165000;
  while (!errors.length && Date.now() < deadline) {
    if (authorityWait) {
      authorityWait.record.ticks++;
      await local.tick();
      const currentGoal = local.workflows.goal(owner, session.id);
      if (currentGoal.status === 'active') {
        authorityWait.record.afterStatus = currentGoal.status;
        authorityWait.record.afterGoalId = currentGoal.id;
        authorityWait.record.afterContractHash = currentGoal.contractHash;
        authorityWait.release(); authorityWait = undefined;
      } else if (currentGoal.status !== 'reviewing') break;
    }
    if (barrierReached && !barrierReleased) {
      if (drift) {
        beforeDrift = inventoryRows();
        assert(beforeDrift.some(row => row.kind === 'required-rule-inventory-result-v1'));
        if (nativeReferences) {
          const original = originalPerceptionRows.find(row => row.kind === 'perception-native-response');
          assert(original);
          const before = JSON.parse(original.data);
          const after = { ...before, bodySha256: sha('Intentional isolated original envelope damage') };
          api.store.put('perception-native-response', owner, after);
          mutation = { kind: original.kind, id: original.id, before, after,
            trigger: 'after-actual-sdk-head-delivery', beforeRows: beforeDrift };
        } else {
          const row = references[1], damaged = row.source + '\nIntentional isolated source mutation';
          await writeFile(join(row.folder, 'original'), damaged);
          mutation = { path: join(row.folder, 'original'), previousSha256: sha(row.source),
            currentSha256: sha(damaged), trigger: 'after-actual-sdk-head-delivery', beforeRows: beforeDrift };
        }
      } else {
        const currentRunId = local.workflows.goal(owner, session.id).currentRunId ?? run.id;
        stopReceipt = { ...await invoke('/local/runs/' + currentRunId + '/stop', {}), stoppedRunId: currentRunId };
      }
      barrierReleased = true; release();
    }
    const current = local.store.get('run', run.id, owner);
    if (!stopped && !['running', 'completed'].includes(current.status)) break;
    const done = stopped ? stopReceipt : childScenario
      ? [...children.values()].some(value => value.done) : main.done;
    const runs = local.store.list('run', owner).filter((item: any) => item.sessionId === session.id);
    if (done && runs.every((item: any) => item.status !== 'running') &&
      local.store.list('subagent-task', owner).every((task: any) => !['queued', 'running'].includes(task.status))) break;
    if (!done && !authorityWait && runs.every((item: any) => item.status !== 'running')) await local.tick();
    await delay(20);
  }
  assert.deepEqual(errors, []);
  const current = local.store.get('run', run.id, owner);
  if (stopped) {
    assert(stopReceipt && barrierReached);
    assert.equal(local.workflows.goal(owner, session.id).status, 'paused');
    assert.notEqual(current.status, 'running'); assert.equal(pages.length, 0);
    assert.equal(local.store.list('required-rule-inventory-response-v1', owner).length, 0);
    assert.equal(local.store.list('required-rule-inventory-parsed-v1', owner).length, 0);
  } else {
    const cursor = childScenario ? [...children.values()][0] : main;
    assert(cursor?.done, 'Actual SDK must finish original inspection or deliver the source-drift refusal');
    assert.equal(current.status, 'completed', current.error);
    if (drift) {
      assert(cursor.failed && refusals.length === 1 && mutation);
      assert(pages.length >= 1 && !pages.at(-1).page.complete);
      assert.deepEqual(inventoryRows(), beforeDrift, 'Old inventory originals survive source damage unchanged');
    } else {
      assert(pages.length > 1 && pages.at(-1).page.complete);
      if (volume === 'large') {
        assert(pages.length > 16, 'A single complete original inventory must reach the unchanged scale boundary');
        if (!childScenario) assert(local.workflows.goal(owner, session.id).runtime.noProgressCheckpoints >= 16,
          'Inspection must retain the original no-progress debt');
      }
    }
    assert(['active', 'reviewing'].includes(local.workflows.goal(owner, session.id).status));
  }
  assert.equal(wires.filter(wire => wire.roleId === 'required-rule-extraction').length, 1,
    'Readback, source drift and unknown transport do not resubmit extraction');
  assert.equal(local.workflows.goal(owner, session.id).completion, undefined);
  assert.equal(api.store.list('generation', owner).length, 0);
  assert.equal(api.store.list('perception-job', owner).length, nativeReferences ? 4 : 0);
  if (nativeReferences) {
    assert.equal(observationReads.length, 8);
    assert.equal(wires.filter(wire => ['reference-vision', 'reference-audio'].includes(wire.roleId)).length, 4);
    assert.equal(nativeGets.some(get => get.accept === 'application/vnd.lightmao.perception-native-originals+json'), true);
    if (!drift) assert.deepEqual(perceptionRows(), originalPerceptionRows,
      'Rule extraction/readback and user stop do not repair, rerun or rewrite original native observations');
  }
  assert.deepEqual(api.store.list('permissions', owner), setupPermissions);
  assert.deepEqual(api.store.list('plugin', owner), setupPlugins);
  assert.deepEqual(await identities(), before);
  passed = true;
});
