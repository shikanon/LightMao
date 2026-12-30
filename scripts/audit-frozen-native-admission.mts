import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { referenceGamePromptForEngine } from './reference-game-benchmark.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { recoveryDigest } from '../apps/agent/subagent-recovery.ts';
import { auditAutomaticMotionPlan } from './audit-motion-assembly-native.mts';
import { auditBrowserFailureNative } from './audit-browser-failure-native.mts';
import {
  assertReferenceProductionToolEvolution,
  referenceProductionToolEvolutionProfile,
  referenceProductionToolEvolutionRuntime,
} from './reference-production-tool-evolution.mts';
import {
  assertReferenceProductionToolEvolutionV30,
  referenceProductionToolEvolutionV30Profile,
  referenceProductionToolEvolutionV30Runtime,
} from './reference-production-tool-evolution-v30.mts';
import {
  assertReferenceProductionToolEvolutionV31,
  referenceProductionToolEvolutionV31Profile,
  referenceProductionToolEvolutionV31Runtime,
} from './reference-production-tool-evolution-v31.mts';
import {
  assertReferenceProductionToolEvolutionV32,
  referenceProductionToolEvolutionV32Profile,
  referenceProductionToolEvolutionV32Runtime,
} from './reference-production-tool-evolution-v32.mts';
import {
  assertReferenceProductionToolEvolutionV33,
  referenceProductionToolEvolutionV33Profile,
  referenceProductionToolEvolutionV33Runtime,
} from './reference-production-tool-evolution-v33.mts';
import {
  assertReferenceProductionToolEvolutionV34,
  referenceProductionToolEvolutionV34Profile,
  referenceProductionToolEvolutionV34Runtime,
} from './reference-production-tool-evolution-v34.mts';

// Original loopback evidence only. Never instantiate Store, migrate a tested
// database, replay a request, run an engine or repair an evaluated project.
const { values } = parseArgs({ options: {
  input: { type: 'string' }, output: { type: 'string' },
} });
assert(values.input && values.output);
const config = JSON.parse(await readFile(resolve(values.input), 'utf8'));
assert.equal(config.rejectionDiagnostics, true, 'Latest admission must retain original integration rejection diagnostics');
assert(config.singletonAudit, 'Latest admission requires the fresh singleton edit audit and control');
assert(config.modelImageAudit && config.referenceProductionAudit && config.godotStartupAudit,
  'Latest admission requires frozen model-image, reference-production and Godot-startup evidence');
assert(config.stoppedSourceMainAudit && config.sourceInterruptionAudit &&
  config.stoppedSourceControlRuntimeRoot && config.stoppedSourceControlRuntimeSha256,
  'Latest admission requires original stopped source Main decisions and both interruption boundaries');
assert(config.browserFailureAudit, 'Latest admission requires source-bound native browser failure diagnostics');
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const runtime = await authenticateReferenceRuntime(config.runtimeRoot, config.runtimeSha256);
const evolution = config.capabilityEvolutionProfile;
assert(evolution === undefined || evolution === referenceProductionToolEvolutionProfile ||
  evolution === referenceProductionToolEvolutionV30Profile ||
  evolution === referenceProductionToolEvolutionV31Profile ||
  evolution === referenceProductionToolEvolutionV32Profile ||
  evolution === referenceProductionToolEvolutionV33Profile ||
  evolution === referenceProductionToolEvolutionV34Profile);
if (evolution) assert.equal(runtime.sha256, evolution === referenceProductionToolEvolutionV34Profile
  ? referenceProductionToolEvolutionV34Runtime : evolution === referenceProductionToolEvolutionV33Profile
  ? referenceProductionToolEvolutionV33Runtime : evolution === referenceProductionToolEvolutionV32Profile
  ? referenceProductionToolEvolutionV32Runtime : evolution === referenceProductionToolEvolutionV31Profile
  ? referenceProductionToolEvolutionV31Runtime : evolution === referenceProductionToolEvolutionV30Profile
  ? referenceProductionToolEvolutionV30Runtime : referenceProductionToolEvolutionRuntime);
const compareEvolution = evolution === referenceProductionToolEvolutionV34Profile
  ? assertReferenceProductionToolEvolutionV34 : evolution === referenceProductionToolEvolutionV33Profile
  ? assertReferenceProductionToolEvolutionV33 : evolution === referenceProductionToolEvolutionV32Profile
  ? assertReferenceProductionToolEvolutionV32 : evolution === referenceProductionToolEvolutionV31Profile
  ? assertReferenceProductionToolEvolutionV31 : evolution === referenceProductionToolEvolutionV30Profile
  ? assertReferenceProductionToolEvolutionV30 : assertReferenceProductionToolEvolution;
const control = await authenticateReferenceRuntime(config.controlRuntimeRoot, config.controlRuntimeSha256);
assert.notEqual(runtime.sha256, control.sha256);
const files: any[] = [];
async function load(path: string) {
  const bytes = await readFile(resolve(path));
  files.push({ path: resolve(path), bytes: bytes.length, sha256: sha(bytes) });
  return JSON.parse(bytes.toString());
}
const browserFailures = await load(config.browserFailureAudit);
assert.equal(browserFailures.protocol, 'lightmao-browser-failure-native-audit-v1');
assert.equal(browserFailures.cases.length, 5);
assert.deepEqual(browserFailures.cases.map((c: any) => c.boundary).sort(),
  ['observer-exception', 'capture-failure', 'input-unknown', 'input-disconnected', 'viewport-failure'].sort());
for (const prior of browserFailures.cases) {
  const actual = await auditBrowserFailureNative(prior.evidence);
  assert.equal(actual.runtime?.sha256, runtime.sha256);
  assert.equal(actual.runtime?.root, prior.runtime.root);
  assert.equal(actual.runtime?.fileCount, prior.runtime.fileCount);
  const { runtime: actualRuntime, ...actualFields } = actual;
  const { runtime: priorRuntime, ...priorFields } = prior;
  assert.deepEqual(actualFields, priorFields);
}
function identity(e: any, expected = runtime) {
  const actual = e.evaluatedRuntime ?? e.runtime;
  assert.equal(actual.sha256, expected.sha256);
  assert.equal(actual.fileCount, expected.fileCount);
  assert.equal(actual.mode, 'frozen-release');
  if (e.exitAuthentication) assert.equal(e.exitAuthentication.sha256, expected.sha256);
}
async function originalEvidence(path: string, expected = runtime) {
  const e = await load(path);
  identity(e, expected);
  assert.deepEqual(e.errors, []);
  assert.equal(e.paidCalls, 0);
  assert.equal(e.fullGoalComplete, false);
  const owner = e.owner ?? e.task.ownerId;
  const db = new DatabaseSync(join(dirname(resolve(path)), 'agent/local.sqlite'), { readOnly: true });
  db.exec('BEGIN');
  const rows = (kind: string) => (db.prepare(
    'SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid',
  ).all(kind, owner) as { data: string }[]).map(r => JSON.parse(r.data));
  const get = (kind: string, id: string) => {
    const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, owner) as { data: string } | undefined;
    assert(row, `Missing original ${kind}:${id}`);
    return JSON.parse(row.data);
  };
  const payload = (event: any) => {
    const p = get('trace-payload', event.payloadRef);
    assert.equal(sha(p.text), p.sha256);
    assert.equal(p.sha256, event.payloadSha256);
    return JSON.parse(p.text);
  };
  try {
    const events = rows('trace-event'), heads = rows('trace-head');
    const chains: any[] = [], tools: any[] = [];
    let payloads = 0;
    for (const head of heads) {
      const chain = events.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1);
        assert.equal(event.previousHash, previous);
        assert.equal(sha(JSON.stringify(body)), hash);
        previous = hash;
        if (event.payloadRef) { payload(event); payloads++; }
        if (event.kind === 'tool.finished' && event.toolDetailRef) {
          const detail = get('tool-detail', event.toolDetailRef), p = get('tool-payload', detail.id);
          assert.equal(sha(p.text), detail.sha256);
          assert.equal(detail.id, sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
          assert.equal(detail.ownerId, owner);
          assert.equal(detail.name, event.name);
          assert.equal(detail.isError, JSON.parse(p.text).isError);
          tools.push({ detail, value: JSON.parse(p.text) });
        }
      }
      assert.equal(head.sequence, chain.length);
      assert.equal(head.lastHash, previous);
      chains.push({ traceId: head.id, events: chain.length, lastHash: previous });
    }
    // Copies in the fixture must still match their original immutable records.
    for (const [key, kind] of [['traces', 'trace-event'], ['traceHeads', 'trace-head'],
      ['tracePayloads', 'trace-payload'], ['toolPayloads', 'tool-payload']] as const)
      for (const record of e[key] ?? []) assert.deepEqual(record, get(kind, record.id));
    const requests = events.filter(v => v.kind === 'model.request');
    const upstream = e.rawHttp ?? e.wires ?? e.upstreamBodies;
    const gateways = e.gatewayWires ?? e.gatewayBodies;
    assert.equal(requests.length, upstream.length);
    assert.equal(requests.length, gateways.length);
    for (const [i, event] of requests.entries()) {
      const raw = upstream[i].body ?? upstream[i].raw;
      const gateway = gateways[i], received = gateway.body ?? gateway.raw;
      assert.equal(Buffer.byteLength(raw), upstream[i].bytes);
      assert.equal(sha(raw), upstream[i].sha256);
      assert.equal(Buffer.byteLength(received), gateway.bytes);
      assert.equal(sha(received), gateway.sha256);
      const actual = JSON.parse(raw), native = JSON.parse(received), declared = payload(event);
      for (const key of ['messages', 'tools', 'tool_choice', 'max_tokens', 'parallel_tool_calls']) {
        assert.deepEqual(actual[key], native[key], `Gateway altered ${key}`);
        assert.deepEqual(native[key], declared[key], `Original trace differs in retained ${key}`);
      }
      const http = events.filter(v => v.kind === 'model.http_request' &&
        v.traceId === event.traceId && v.spanId === event.spanId);
      assert.equal(http.length, 1);
      const sent = payload(http[0]);
      assert.match(sent.endpoint.origin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      assert.equal(sent.requestBody.bytes, gateway.bytes);
      assert.equal(sent.requestBody.sha256, gateway.sha256);
    }
    return { e, owner, rows, get, payload, events, tools, requests: requests.map(payload),
      summary: { path: resolve(path), runtimeSha256: expected.sha256, chains,
        events: events.length, payloads, archives: tools.length, nativeHttpScopes: requests.length,
        fullGatewayBytesAuthenticated: true, upstreamBytesAuthenticated: true,
        traceComparison: 'retained messages, tools and public request settings only',
        grantsAcceptance: false }, close: () => { db.exec('COMMIT'); db.close(); } };
  } catch (error) { db.exec('ROLLBACK'); db.close(); throw error; }
}

assert.equal(config.creation.length, 4);
const creation: any[] = [];
for (const [i, path] of config.creation.entries()) {
  const f = await originalEvidence(path, i === 0 ? control : runtime);
  try {
    const { e, get, rows, tools, requests } = f;
    const task = get('subagent-task', e.task.id), mode = i === 0 ? 'baseline' : e.boundary;
    assert.deepEqual(task.writePaths, ['runtime/scene.js', 'runtime/hud.js']);
    assert.equal(task.status, mode === 'changed-goal' ? 'stale' : 'reported');
    assert.deepEqual(task.stopConditions, { maxNoProgressCheckpoints: 3 });
    const attempt = get('subagent-execution-attempt', task.runtimeAttempt.id);
    const { sha256, ...body } = attempt;
    assert.equal(recoveryDigest(body), sha256);
    const branch = await snapshotEngineProject(join(dirname(path), 'agent/collaboration', f.owner, task.id, 'project'), false, false);
    const main = await snapshotEngineProject(join(dirname(path), 'agent/workspaces', f.owner, task.projectId), false, false);
    const baseline = await snapshotEngineProject(task.baselineRoot, false, false);
    assert.equal(baseline.sha256, task.baseSha256);
    assert(!main.files.some(v => task.writePaths.includes(v.path)));
    const focused = requests.filter(v => v.tool_choice?.function?.name === 'write_file');
    const operation = tools.find(v => v.detail.toolCallId === 'original-hud');
    if (mode === 'baseline') {
      assert.equal(e.control, true);
      assert.equal(focused.length, 0);
      assert.equal(operation, undefined);
      assert.equal(task.progressCheckpoint.unchangedCheckpoints, 3);
      assert(!branch.files.some(v => v.path === task.writePaths[1]));
    } else {
      assert.equal(e.control, false);
      assert.equal(focused.length, 1);
      assert(operation);
      const declaration = focused[0].tools[0].function.parameters;
      assert.deepEqual(focused[0].tools.map((v: any) => v.function.name), ['write_file']);
      assert.deepEqual(Object.keys(declaration.properties), ['content']);
      assert.equal(declaration.properties.content.maxLength, 128000);
      assert.equal(operation.detail.isError, mode !== 'normal');
      const claim = rows('subagent-source-creation-focus-v1').find(v => v.taskId === task.id);
      assert(claim && claim.path === task.writePaths[1] && !claim.grantsAcceptance);
      assert.equal(claim.id, sha(JSON.stringify(['subagent-source-creation-focus-v1', f.owner,
        task.id, claim.sourceSha256, claim.path])));
      if (mode === 'normal') {
        assert.equal(operation.value.arguments.createOnly, true);
        assert.deepEqual(operation.value.receivedArguments, { content: operation.value.arguments.content });
        assert.equal(branch.files.find(v => v.path === task.writePaths[1])?.sha256, sha(operation.value.arguments.content));
        assert.equal(task.sourceSubmission.status, 'needs_parent');
        assert.equal(task.sourceSubmission.grantsAcceptance, false);
        assert(e.normalRecovery);
      } else if (mode === 'appeared-target')
        assert.equal(branch.files.find(v => v.path === task.writePaths[1])?.sha256, sha('export const concurrentHud = true;\n'));
      else { assert.equal(mode, 'changed-goal'); assert(!branch.files.some(v => v.path === task.writePaths[1])); }
    }
    assert(rows('agent-goal').every(v => v.status !== 'completed'));
    creation.push({ ...f.summary, mode, noAutomaticMainMerge: true, privateSourceSha256: branch.sha256,
      originalStopConditions: task.stopConditions, focusedWrites: focused.length });
  } finally { f.close(); }
}
assert.deepEqual(creation.map(v => v.mode), ['baseline', 'normal', 'appeared-target', 'changed-goal']);

const capabilities: any[] = [];
for (const [kind, path] of [['packaged-Main', config.packagedMain],
  ['packaged-child', config.packagedChild], ['godot-Main', config.godotMain]]) {
  const f = await originalEvidence(path);
  try {
    const { e, get, rows, tools } = f;
    if (kind === 'packaged-child') {
      assert.equal(e.packagedLibrary, true);
      const task = get('subagent-task', e.task.id);
      assert.equal(task.status, 'reported');
      assert.equal(task.sourceSubmission.status, 'needs_parent');
      assert.equal(task.sourceSubmission.grantsAcceptance, false);
      const record = get('subagent-source-submission', task.sourceSubmission.ref);
      const { id, sha256, ...body } = record;
      assert.equal(sha(JSON.stringify(body)), sha256);
      assert.equal(id, sha(JSON.stringify(['subagent-source-submission-v1', f.owner, sha256])));
      assert(record.checks.every((v: any) => v.report.status === 'no_confirmed_fault' && v.report.complete));
      assert(record.checks.some((v: any) => v.report.packagedModules?.length));
      assert.equal(tools.filter(v => v.detail.name === 'submit_subagent_source' && !v.detail.isError).length, 1);
      for (const p of task.writePaths)
        await assert.rejects(readFile(join(dirname(path), 'agent/workspaces', f.owner, task.projectId, p)), { code: 'ENOENT' });
    } else {
      assert.equal((e.run ?? e.final).status, 'completed');
      assert.equal(rows('playtest').length, 0);
      assert(tools.some(v => v.detail.name ===
        (kind === 'packaged-Main' ? 'inspect_module_links' : 'inspect_godot_integration') && !v.detail.isError));
      if (kind === 'packaged-Main') {
        assert.equal(await readFile(join(e.project.root, 'runtime/scene.js'), 'utf8'), e.after);
        assert.equal(sha(await readFile(join(e.project.root, 'vendor/three/three.mjs'))), e.dependencySha256);
      } else for (const [p, contents] of Object.entries(e.actual))
        assert.equal(await readFile(join(e.project.root, p), 'utf8'), contents);
    }
    capabilities.push({ ...f.summary, kind, noImplicitMainMerge: true });
  } finally { f.close(); }
}

assert.equal(config.media.length, 3);
const media: any[] = [];
for (const path of config.media) {
  const f = await originalEvidence(path);
  try {
    const { e, tools, events, payload, requests, get } = f;
    assert.equal(e.audioRequests.length, 1);
    assert.equal(e.final.status, 'completed');
    const original = tools.find(v => v.detail.toolCallId === 'media-inbox-1')!;
    assert.deepEqual(original.detail, e.originalSubmission);
    const created = JSON.parse(original.value.result.content[0].text);
    assert.equal(created.status, 'created');
    assert.equal(created.jobId, e.jobId);
    const inbox = (request: any) => {
      const system = request.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content).join('\n');
      const match = /<lightmao_media_submission_inbox data_only="true">\n([\s\S]*?)\n<\/lightmao_media_submission_inbox>/u.exec(system);
      return match ? JSON.parse(match[1]) : null;
    };
    const offset = Number(tools.some(v => v.detail.toolCallId === 'media-inbox-0' &&
      v.detail.name === 'load_capabilities' && !v.detail.isError));
    assert.equal(inbox(requests[offset + 1]).items[0].originalSubmission.status, 'created');
    const imports = tools.filter(v => v.detail.name === 'import_generated_asset');
    if (e.boundary === 'import') {
      const item = inbox(requests[offset + 2]).items.find((v: any) => v.jobId === e.jobId);
      assert.equal(item.status, 'completed');
      assert.equal(item.originalSubmission.status, 'created');
      assert.equal(item.integration, 'not_verified_by_this_inbox');
      assert.equal(item.audioMetadata.evidence, 'backend_metadata_only');
      const requestEvent = events.filter(v => v.kind === 'model.request')[offset + 2];
      const capacity = events.filter(v => v.kind === 'context.source_capacity' && v.sequence < requestEvent.sequence).at(-1)!;
      const observation = events.filter(v => v.kind === 'media.submission_inbox.observed' && v.sequence < capacity.sequence).at(-1)!;
      assert(capacity && observation);
      assert.deepEqual(payload(observation).items, inbox(requests[offset + 2]).items);
      assert.equal(imports.length, 1);
      const imported = JSON.parse(imports[0].value.result.content[0].text);
      const wav = await readFile(join(get('project', e.projectId).root, 'audio/actual.wav'));
      assert.equal(sha(wav), imported.sha256);
      assert.equal(imports[0].value.arguments.expectedSha256, imported.sha256);
      assert.equal(imported.jobId, e.jobId);
    } else { assert.equal(inbox(requests[offset + 2]), null); assert.equal(imports.length, 0); }
    for (const row of e.inboxes) {
      assert.equal(sha(JSON.stringify(row.value)), row.sha256);
      assert.equal(row.value.scope.runId, e.runId);
      assert.equal(row.value.scope.ownerId, f.owner);
    }
    media.push({ ...f.summary, boundary: e.boundary, originalCreatedUnchanged: true,
      imports: imports.length, completedOnWire: e.boundary === 'import', clearedOnWire: e.boundary !== 'import' });
  } finally { f.close(); }
}
assert.deepEqual(media.map(v => v.boundary), ['import', 'permission-revoked', 'get-failed']);

const integration = await load(config.integrationAudit);
assert.equal(integration.cases.length, 10);
assert.equal(integration.allChainsAuthenticated, true);
assert.equal(integration.allToolArchivesAuthenticated, true);
for (const c of integration.cases) {
  const e = await load(c.evidencePath);
  assert.equal(files.at(-1)!.sha256, c.evidenceSha256);
  identity(e);
  assert.equal(c.state, 'green');
  assert.equal(c.fullGameFidelityProved, false);
  if (config.rejectionDiagnostics) {
    assert.equal(e.rejectionDiagnosticExpected, true);
    assert.equal(c.rejectionDiagnostics.length, c.boundary === 'valid' ? 0 : 1);
    assert(c.rejectionDiagnostics.every((v: any) => v.originalScopeAuthenticated &&
      v.nextActualRequestConsumed && v.grantsRetry === false));
  }
}
assert.deepEqual(integration.cases.map((v: any) => v.boundary), ['valid', 'wrong-task',
  'plan-change', 'main-change', 'private-change', 'decision-change', 'permission-change',
  'task-cancel', 'lease-change', 'merge-main-change']);

const singleton: any[] = [];
if (config.singletonAudit) {
  const audited = await load(config.singletonAudit);
  assert.equal(audited.protocol, 'lightmao-native-singleton-edit-audit-v1');
  assert.equal(audited.passed, true);
  assert.equal(audited.greenRuntime.sha256, runtime.sha256);
  assert.equal(audited.exitAuthentication.sha256, runtime.sha256);
  assert.equal(audited.fullGoalComplete, false);
  assert.equal(audited.grantsAcceptance, false);
  assert.equal(audited.contractFixtures, 0, 'This admission includes only fresh frozen Main fixtures');
  assert.equal(audited.summaries.length, 5);
  const boundaries = new Set<string>();
  let baselines = 0;
  for (const entry of audited.summaries) {
    const e = await load(entry.path);
    assert.equal(files.at(-1)!.sha256, entry.evidenceSha256);
    assert.equal(e.protocol, 'lightmao-native-singleton-edit-fixture-v1');
    const expectedRuntime = e.control
      ? await authenticateReferenceRuntime(e.evaluatedRuntime.root, e.evaluatedRuntime.sha256) : runtime;
    if (e.control) { baselines++; assert.notEqual(expectedRuntime.sha256, runtime.sha256); }
    else { assert(!boundaries.has(e.boundary)); boundaries.add(e.boundary); }
    const f = await originalEvidence(entry.path, expectedRuntime);
    try {
      const success = !e.control && e.boundary === 'normal';
      assert.deepEqual(f.get('run', e.final.id), e.final);
      assert.equal(e.final.status, 'completed');
      assert.equal(f.requests.length, 4);
      assert.equal(f.requests[0].tools.find((v: any) => v.function.name === 'edit_file')
        .function.parameters.properties.edits.minItems, e.control ? 2 : 1);
      const edits = f.tools.filter(v => v.detail.name === 'edit_file');
      assert.equal(edits.length, 1);
      const edit = edits[0];
      assert.deepEqual(edit.value.arguments, e.args);
      assert.deepEqual(e.args.edits, [{ oldText: '"height":1280', newText: '"height":1440' }]);
      const expected = success ? e.original.replace('"height":1280', '"height":1440') : e.original;
      assert.equal(e.expected, expected);
      assert.equal(e.actual, expected);
      assert.equal(await readFile(join(e.project.root, 'docs/game-contract.json'), 'utf8'), expected);
      assert.equal(edit.detail.isError, !success);
      if (success) {
        const receipt = JSON.parse(edit.value.result.content[0].text);
        assert.deepEqual(receipt, { path: 'docs/game-contract.json', bytes: Buffer.byteLength(expected),
          previousSha256: sha(e.original), editCount: 1, sha256: sha(expected) });
      }
      assert.equal(f.rows('playtest').length, 0);
      singleton.push({ ...f.summary, control: e.control, boundary: e.boundary,
        editApplied: success, sourceSha256: sha(expected) });
    } finally { f.close(); }
  }
  assert.equal(baselines, 1);
  assert.deepEqual(boundaries, new Set(['normal', 'stale-sha', 'missing-sha', 'mixed-form']));
}

const inboxes: any[] = [];
for (const path of config.referenceInboxes) {
  const e = await load(path);
  identity(e);
  assert.equal(e.verified, true);
  assert.equal(e.originalRecordsUnchanged, true);
  assert.equal(e.grantsAcceptance, false);
  assert.equal(e.fullGoalComplete, false);
  assert.equal(e.mainInboxes.length, 4);
  assert.equal(e.reportInboxes.length, 1);
  assert.equal(e.gatewayWires.length, 10);
  const db = new DatabaseSync(join(e.dir, 'agent/local.sqlite'), { readOnly: true });
  db.exec('BEGIN');
  try {
    const rows = (kind: string) => (db.prepare('SELECT data FROM records WHERE kind=? ORDER BY rowid')
      .all(kind) as { data: string }[]).map(v => JSON.parse(v.data));
    const allEvents = rows('trace-event'), payloads = rows('trace-payload');
    const payload = (event: any) => {
      const p = payloads.find(v => v.id === event.payloadRef);
      assert(p); assert.equal(sha(p.text), p.sha256); assert.equal(p.sha256, event.payloadSha256);
      return JSON.parse(p.text);
    };
    for (const head of rows('trace-head')) {
      const chain = allEvents.filter(v => v.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
      let previous = '';
      for (const [i, event] of chain.entries()) {
        const { hash, ...body } = event;
        assert.equal(event.sequence, i + 1); assert.equal(event.previousHash, previous);
        assert.equal(sha(JSON.stringify(body)), hash); previous = hash;
        if (event.payloadRef) payload(event);
      }
      assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
    }
    const requests = allEvents.filter(v => v.kind === 'model.request');
    assert.equal(requests.length, e.gatewayWires.length);
    const used = new Set<string>();
    for (const wire of e.gatewayWires) {
      const raw = wire.raw ?? wire.body;
      const request = requests.find(v => !used.has(v.id) &&
        allEvents.some(h => h.kind === 'model.http_request' && h.spanId === v.spanId &&
          h.traceId === v.traceId && payload(h).requestBody.sha256 === sha(raw)));
      assert(request);
      used.add(request.id);
      const actual = JSON.parse(raw), declared = payload(request);
      assert.deepEqual(actual.messages, declared.messages); assert.deepEqual(actual.tools, declared.tools);
      const http = allEvents.find(v => v.kind === 'model.http_request' &&
        v.traceId === request.traceId && v.spanId === request.spanId)!;
      assert.equal(payload(http).requestBody.bytes, Buffer.byteLength(raw));
    }
    assert(rows('agent-goal').every(v => v.status !== 'completed'));
    inboxes.push({ protocol: e.protocol, requests: requests.length, fullGatewayBytesAuthenticated: true,
      originalRecordsUnchanged: true, grantsAcceptance: false });
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
}
assert.equal(inboxes.length, 2);
const browser = await load(config.browserReceipt), godot = await load(config.godotReceipt);
for (const r of [browser, godot]) {
  assert.equal(r.runtime.sha256, runtime.sha256);
  assert.equal(r.passed, true); assert.equal(r.providerRequests, 0);
}
assert.equal(browser.nativeInput, true);
assert.equal(godot.exitAuthentication.sha256, runtime.sha256);
assert.equal(godot.physicalInputs, 1); assert.equal(godot.waits, 1); assert.equal(godot.staleRejected, true);
assert(config.threeHandoffAudit, 'Latest admission requires a fresh sealed Three Main lifecycle audit');
const threeHandoffAudit = await load(config.threeHandoffAudit);
assert.equal(threeHandoffAudit.protocol, 'lightmao-three-handoff-main-native-audit-v1');
assert.equal(threeHandoffAudit.readOnlyOriginalDatabasesAuthenticated, true);
assert.equal(threeHandoffAudit.automaticAssemblyAdmissionVerified, false);
assert.equal(threeHandoffAudit.fullGoalComplete, false);
assert.deepEqual(threeHandoffAudit.cases.map((c: any) => c.boundary), [
  'valid', 'wrong-mode', 'wrong-sha', 'goal-change', 'plan-path-change',
  'main-change', 'manifest-change', 'atlas-change', 'lease-change', 'permission-change',
]);
const threeHandoffs: any[] = [];
for (const audited of threeHandoffAudit.cases) {
  assert.equal(audited.runtime.sha256, runtime.sha256);
  const f = await originalEvidence(audited.evidencePath);
  try {
    const { e, get, tools, events, payload, rows } = f;
    assert.equal(sha(await readFile(audited.evidencePath)), audited.evidenceSha256);
    assert.equal(e.boundary, audited.boundary);
    assert.equal(e.scopedAssemblyAuthorizationFixture, true);
    assert.equal(e.automaticAssemblyAdmissionVerified, false);
    assert.equal(e.syntheticBackendCandidate, true);
    const task = get('subagent-task', e.taskId);
    assert.equal(task.status, 'reported');
    assert.deepEqual(task.changes, e.originalTask.changes);
    assert.equal(sha(await readFile(join(dirname(audited.evidencePath),
      'agent/collaboration', f.owner, task.id, 'project', task.changes[0].path))), task.changes[0].after);
    const focused = events.filter((event: any) => event.traceId === e.mainRunId &&
      event.kind === 'goal.asset_handoff_focus.selected').map(payload).filter((event: any) => event.mode === 'motion-runtime');
    assert.equal(focused.length, 1);
    const focus = focused[0];
    assert.equal(focus.runtime.args.mode, 'three-runtime');
    assert.equal(focus.manifestSha256, task.changes[0].after);
    assert.equal(focus.runtime.args.expectedSourceSha256, e.prepared.manifestSha256);
    assert.equal(focus.runtime.args.sourcePath, e.prepared.manifestPath);
    const operation = tools.find(v => v.detail.toolCallId === 'native-main-install');
    assert(operation);
    const success = e.boundary === 'valid';
    assert.equal(operation.detail.isError, !success);
    const installWires = e.upstreamBodies.filter((wire: any) => ['install', 'after-drift'].includes(wire.phase))
      .map((wire: any) => JSON.parse(wire.body));
    const selected = installWires.findIndex((wire: any) => wire.tool_choice?.function?.name === 'prepare_game_asset');
    assert(selected >= 0 && installWires[selected + 1]);
    assert.deepEqual(installWires[selected].tools.map((tool: any) => tool.function.name), ['prepare_game_asset']);
    const next = JSON.stringify(installWires[selected + 1].messages);
    if (success) {
      assert.deepEqual(operation.value.arguments, focus.runtime.args);
      assert.deepEqual(operation.value.receivedArguments, {});
      const module = JSON.parse(operation.value.result.content[0].text);
      assert.deepEqual(module, e.installed);
      assert.equal(module.grantsAcceptance, false);
      assert(next.includes(module.sha256) && next.includes('loadThreeAtlas'));
      for (const file of [module, { path: module.manifestPath, sha256: module.manifestSha256 }, ...module.atlasFiles])
        assert.equal(sha(await readFile(join(e.projectRoot, file.path))), file.sha256);
      assert.deepEqual(get('agent-plan', e.sessionId), e.scopedPlan);
    } else {
      assert(next.includes('[工具失败]'));
      await assert.rejects(readFile(join(e.projectRoot, focus.runtime.path)), { code: 'ENOENT' });
    }
    if (['main-change', 'manifest-change', 'atlas-change'].includes(e.boundary)) {
      assert(e.nextRunId && e.nextRunId !== e.mainRunId);
      assert.equal(get('run', e.nextRunId).goalId, e.goal.id);
      assert.equal(get('run', e.nextRunId).status, 'completed');
    }
    assert.equal(get('run', e.mainRunId).status, 'completed');
    assert.notEqual(get('agent-goal', e.goal.id).status, 'completed');
    assert.equal(rows('playtest').length, 0);
    threeHandoffs.push({ ...f.summary, boundary: e.boundary, installed: success,
      scopedAssemblyAuthorizationFixture: true, automaticAssemblyAdmissionVerified: false });
  } finally { f.close(); }
}

const preflights: any[] = [];
const stoppedSourceMain = await load(config.stoppedSourceMainAudit);
assert.equal(stoppedSourceMain.protocol, 'stopped-source-main-native-audit-v1');
assert.equal(stoppedSourceMain.fullGoalComplete, false);
assert.equal(stoppedSourceMain.grantsAcceptance, false);
const stoppedControl = await authenticateReferenceRuntime(config.stoppedSourceControlRuntimeRoot,
  config.stoppedSourceControlRuntimeSha256);
const stoppedCases = stoppedSourceMain.cases.filter((c: any) => !c.control);
const requiredStoppedCases = [
  ...['integrate_requested', 'defer', 'reject', 'rework'].map(decision => ['none', decision]),
  ...['user_before_stop', 'user_after_stop', 'user_after_decision', 'user_after_verify',
    'goal_changed', 'contract_changed', 'grants_revoked', 'private_changed', 'main_changed',
    'attempt_changed', 'lease_conflict', 'defer_continued'].map(boundary => [boundary, 'integrate_requested']),
  ...['defer', 'reject', 'rework'].map(decision => ['decision_bypass', decision]),
];
assert.deepEqual(stoppedCases.map((c: any) => [c.boundary, c.decision]), requiredStoppedCases);
assert.equal(stoppedSourceMain.cases.filter((c: any) => c.control).length, 1);
for (const c of stoppedSourceMain.cases) {
  const expected = c.control ? stoppedControl : runtime;
  assert.equal(c.runtime.sha256, expected.sha256);
  assert.equal(c.runtime.fileCount, expected.fileCount);
  assert.equal(c.oldStopRetained, true);
  assert.equal(c.originalToolArchivesUnchanged, true);
  assert.equal(c.paidCalls, 0);
  const e = await load(c.evidence);
  assert.equal(files.at(-1)!.sha256, c.evidenceSha256);
  identity(e, expected);
  assert.equal(e.cleanupComplete, true);
  assert.equal(e.paidCalls, 0);
  assert.equal(e.fullGoalComplete, false);
  assert.equal(e.resumedChildren.length, c.control ? 1 : 0);
  assert.equal(e.afterCleanup.status, c.finalStatus);
}
const sourceInterruption = await load(config.sourceInterruptionAudit);
assert.equal(sourceInterruption.protocol, 'source-submission-interruption-native-audit-v1');
assert.equal(sourceInterruption.fullGoalComplete, false);
assert.equal(sourceInterruption.grantsAcceptance, false);
assert.deepEqual(sourceInterruption.cases.map((c: any) => [c.boundary, c.stop]),
  ['before_finalize', 'before_checkpoint'].flatMap(boundary =>
    ['host_shutdown', 'user_cancel'].map(stop => [boundary, stop])));
for (const c of sourceInterruption.cases) {
  assert.equal(c.control, false);
  assert.equal(c.evaluatedRuntime.sha256, runtime.sha256);
  assert.equal(c.evaluatedRuntime.fileCount, runtime.fileCount);
  assert.equal(c.sourceVisibleAfterRestart, true);
  assert.equal(c.requests, 3);
  assert.equal(c.paidCalls, 0);
  const e = await load(c.evidence);
  assert.equal(files.at(-1)!.sha256, c.evidenceSha256);
  identity(e);
}
// The independent auditors above each verify original SQLite records, every
// hash chain, both raw HTTP layers, source bytes and the actual observed
// behavior. Bind their fresh successful cases to this exact release as well;
// old working-tree failure controls remain clearly labelled in those audits.
async function latestCapability(path: string, protocol: string, key: 'cases' | 'summaries',
  modes: string[]) {
  const audited = await load(path);
  assert.equal(audited.protocol, protocol);
  assert.equal(audited.fullGoalComplete, false);
  assert.equal(audited.grantsAcceptance, false);
  const fresh = audited[key].filter((entry: any) => !entry.control);
  assert.deepEqual(fresh.map((entry: any) => entry.mode ?? entry.scenario), modes);
  const summaries: any[] = [];
  for (const entry of fresh) {
    assert.equal(entry.runtime.sha256, runtime.sha256);
    assert.equal(entry.runtime.fileCount, runtime.fileCount);
    assert.equal(entry.exitAuthentication.sha256, runtime.sha256);
    const e = await load(entry.evidence);
    assert.equal(files.at(-1)!.sha256, entry.evidenceSha256);
    identity(e);
    assert.deepEqual(e.errors, []);
    assert.equal(e.paidCalls ?? e.paidSubmissions, 0);
    assert.equal(e.evaluatedCaseWrites, 0);
    assert.equal(e.grantsAcceptance, false);
    summaries.push({ evidence: entry.evidence, evidenceSha256: entry.evidenceSha256,
      mode: entry.mode ?? entry.scenario, runtimeSha256: runtime.sha256,
      events: entry.events ?? entry.verifiedEvents,
      archives: entry.archives ?? entry.toolArchives ?? entry.verifiedToolArchives,
      requests: entry.requests ?? entry.mainChildRequests ?? entry.modelRequests,
      grantsAcceptance: false });
  }
  return { auditSha256: files.find(file => file.path === resolve(path))!.sha256, cases: summaries };
}
const modelImage = await latestCapability(config.modelImageAudit,
  evolution ? 'lightmao-model-image-tools-audiovisual-native-audit-v1'
    : 'lightmao-model-image-tools-native-audit-v1', 'summaries', ['hot-switch', 'smart-art-child']);
const referenceProduction = await latestCapability(config.referenceProductionAudit,
  evolution ? 'lightmao-reference-production-native-audit-v2'
    : 'lightmao-reference-production-native-audit-v1', 'cases', ['overview', 'three-library']);
const godotStartup = await latestCapability(config.godotStartupAudit,
  evolution ? 'lightmao-godot-startup-native-audit-v2'
    : 'lightmao-godot-startup-native-audit-v1', 'cases', ['godot-startup', 'godot-startup-native-run']);
const imageAudit = JSON.parse(await readFile(resolve(config.modelImageAudit), 'utf8'));
assert.equal(imageAudit.originalDatabasesReadOnly, true);
assert.equal(imageAudit.paidCallsByThisAuditor, 0);
assert(imageAudit.summaries.filter((entry: any) => !entry.control).every((entry: any) =>
  entry.fullGatewayBytesAuthenticated && entry.upstreamBytesAuthenticated &&
  entry.declarationsMatchOriginalTrace && entry.actualJpegAuthenticated));
assert(imageAudit.summaries.find((entry: any) =>
  !entry.control && entry.scenario === 'hot-switch').liveModelRejection);
const productionAudit = JSON.parse(await readFile(resolve(config.referenceProductionAudit), 'utf8'));
assert.equal(productionAudit.verified, true);
assert.equal(productionAudit.readOnlyDatabases, true);
assert(productionAudit.cases.filter((entry: any) => !entry.control).every((entry: any) =>
  entry.dutySurfaces.main && entry.dutySurfaces.review && entry.dutySurfaces.initialAssets &&
  entry.existingRefusalsPreserved && (evolution
    ? entry.roleScopeUnchanged && entry.toolsAndRoleScopeUnchanged === false
    : entry.toolsAndRoleScopeUnchanged)));
if (evolution) {
  assert.equal(productionAudit.toolEvolutionProfile, evolution);
  assert.equal(productionAudit.originalStrictEqualityAuditPreserved, true);
  for (const entry of productionAudit.cases.filter((c: any) => !c.control)) {
    const before = productionAudit.cases.find((c: any) => c.control && c.mode === entry.mode);
    assert(before);
    const controlEvidence = await load(before.evidence), evidence = await load(entry.evidence);
    assert.equal(sha(await readFile(before.evidence)), before.evidenceSha256);
    const tools = (e: any, assets = false) => JSON.parse(e.wires.find((w: any) => {
      const names = (JSON.parse(w.body).tools ?? []).map((t: any) => t.function.name);
      return names.includes(assets ? 'write_game_asset_handoff' : 'update_plan');
    }).body).tools;
    assert.deepEqual(await compareEvolution(tools(controlEvidence), tools(evidence)),
      entry.toolEvolution);
    assert.deepEqual(await compareEvolution(
      tools(controlEvidence, true), tools(evidence, true), 'assets'), entry.assetToolEvolution);
  }
}
const startupAudit = JSON.parse(await readFile(resolve(config.godotStartupAudit), 'utf8'));
assert.equal(startupAudit.verified, true);
assert.equal(startupAudit.readOnlyDatabases, true);
if (evolution) {
  assert.equal(startupAudit.toolEvolutionProfile, evolution);
  assert.equal(startupAudit.originalStrictEqualityAuditPreserved, true);
  const before = startupAudit.cases.find((c: any) => c.control);
  const after = startupAudit.cases.find((c: any) => !c.control && c.mode === 'godot-startup');
  assert(before && after);
  const a = await load(before.evidence), b = await load(after.evidence);
  assert.equal(sha(await readFile(before.evidence)), before.evidenceSha256);
  assert.deepEqual(await compareEvolution(
    JSON.parse(a.wires[0].body).tools, JSON.parse(b.wires[0].body).tools), after.toolEvolution);
}
assert(startupAudit.cases.filter((entry: any) => !entry.control)
  .every((entry: any) => entry.startupCorrectionBeforeDispatch &&
    entry.originalRolePathsPreserved && entry.review.unchangedParsedVerdict));
const nativeStartup = startupAudit.cases.find((entry: any) => entry.mode === 'godot-startup-native-run');
assert.deepEqual(nativeStartup.jobs.map((job: any) => job.action), ['validate', 'run']);
assert(nativeStartup.jobs.every((job: any) => job.status === 'completed' &&
  job.phases.length && job.phases.every((phase: any) => phase.code === 0 && phase.errorCount === 0)));
assert.equal(startupAudit.preserved.length, 2);
assert(config.motionAssemblyAudit, 'Latest admission requires fresh automatic motion plan evidence');
const motionAssemblyAudit = await load(config.motionAssemblyAudit);
assert.equal(motionAssemblyAudit.protocol, 'lightmao-automatic-motion-plan-native-audit-v1');
assert.equal(motionAssemblyAudit.readOnlyOriginalDatabasesAuthenticated, true);
assert.equal(motionAssemblyAudit.fullGoalComplete, false);
assert.equal(motionAssemblyAudit.grantsAcceptance, false);
assert.deepEqual(motionAssemblyAudit.cases.map((c: any) => c.boundary),
  ['three', 'web', 'wrong-key', 'reference-change', 'entry-lease']);
const motionAssembly: any[] = [];
for (const recorded of motionAssemblyAudit.cases) {
  const original = await load(recorded.evidencePath);
  identity(original);
  const authenticated = await auditAutomaticMotionPlan(recorded.evidencePath);
  assert.equal(authenticated.evidenceSha256, recorded.evidenceSha256);
  assert.equal(authenticated.runtime!.sha256, runtime.sha256);
  assert.equal(authenticated.boundary, recorded.boundary);
  assert.equal(authenticated.automaticPlanAdmitted, ['three', 'web'].includes(recorded.boundary));
  assert.equal(authenticated.seededMotionPlan, false);
  motionAssembly.push(authenticated);
}
assert.equal(config.preflights.length, 2);
for (const [i, path] of config.preflights.entries()) {
  const r = await load(path), prior = await load(config.originalBenchmarkReceipts[i]);
  const engine = i === 0 ? 'Three.js' : 'Godot';
  assert.equal(r.preflightPassed, true);
  assert.equal(r.evaluatedRuntime.sha256, runtime.sha256);
  assert.equal(r.prompt, referenceGamePromptForEngine(engine));
  assert.equal(r.promptSha256, sha(r.prompt)); assert.equal(r.promptSha256, prior.promptSha256);
  assert.equal(r.reference.sha256, prior.reference.sha256);
  assert.deepEqual(r.caps, prior.caps);
  assert.equal(r.invocation.maxMinutes, prior.invocations[0].maxMinutes);
  assert.equal(r.invocation.maxMinutes, 45);
  assert.equal(r.requests.length, 0);
  assert.equal(r.coldStartGate.generationJobsAtStart, 0);
  assert.deepEqual(r.coldStartGate.generatedAssetIdsAtStart, []);
  preflights.push({ engine, promptSha256: r.promptSha256, referenceSha256: r.reference.sha256,
    originalPromptReferenceAndCapsPreserved: true, paidRequests: 0 });
}
const report = {
  protocol: 'lightmao-runtime-native-admission-audit-v7', at: new Date().toISOString(),
  runtime, controlRuntime: control, creation, capabilities, media, integration: {
    cases: integration.cases.length, events: integration.cases.reduce((s: number, v: any) => s + v.events, 0),
    archives: integration.cases.reduce((s: number, v: any) => s + v.toolArchives, 0),
    originalAuditSha256: files.find(v => v.path === resolve(config.integrationAudit))!.sha256,
  }, singleton, inboxes, threeHandoffs, motionAssembly, modelImage, referenceProduction, godotStartup,
  stoppedSourceMain: { cases: stoppedCases.length,
    events: stoppedCases.reduce((n: number, c: any) => n + c.events, 0),
    archives: stoppedCases.reduce((n: number, c: any) => n + c.toolArchives, 0),
    auditSha256: files.find(f => f.path === resolve(config.stoppedSourceMainAudit))!.sha256,
    controlRuntime: stoppedControl },
  sourceInterruption: { cases: sourceInterruption.cases.length,
    events: sourceInterruption.cases.reduce((n: number, c: any) => n + c.events, 0),
    auditSha256: files.find(f => f.path === resolve(config.sourceInterruptionAudit))!.sha256 },
  browserFailures: { cases: browserFailures.cases.length,
    events: browserFailures.cases.reduce((n: number, c: any) => n + c.events, 0),
    auditSha256: files.find(f => f.path === resolve(config.browserFailureAudit))!.sha256 },
  nativeBrowser: { nativeInput: true, providerRequests: 0 },
  nativeGodot: { physicalInputs: 1, waits: 1, staleRejected: true, providerRequests: 0 },
  preflights, exitAuthentication: await authenticateReferenceRuntime(config.runtimeRoot, config.runtimeSha256),
  evidenceFiles: files, paidCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
};
await writeFile(resolve(values.output), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), runtime: runtime.sha256,
  creation: creation.length, capabilities: capabilities.length, media: media.length,
  integration: report.integration, singleton: singleton.length, inboxes: inboxes.length,
  threeHandoffs: threeHandoffs.length, motionAssembly: motionAssembly.length, preflights: preflights.length,
  modelImage: modelImage.cases.length, referenceProduction: referenceProduction.cases.length,
  godotStartup: godotStartup.cases.length,
  stoppedSourceMain: report.stoppedSourceMain.cases, sourceInterruption: report.sourceInterruption.cases,
  browserFailures: report.browserFailures.cases,
  paidCalls: 0, fullGoalComplete: false }));
