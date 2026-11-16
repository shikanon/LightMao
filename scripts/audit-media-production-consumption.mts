import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

// Builtin-only audit of the original native delivery and Main's subsequent
// queries/imports. Authored model responses are protocol inputs, not fidelity QA.
const { values } = parseArgs({ options: {
  evidence: { type: 'string' }, output: { type: 'string' },
} });
assert(values.evidence && values.output);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const evidencePath = resolve(values.evidence), rawEvidence = await readFile(evidencePath);
const e = JSON.parse(rawEvidence.toString()), root = dirname(evidencePath);
assert(['incremental-art-audio-import', 'incremental-art-audio-runtime',
  'incremental-art-audio-playtest', 'incremental-art-audio-planned'].includes(e.evidenceMode));
const defaultProduction = ['incremental-art-audio-playtest', 'incremental-art-audio-planned'].includes(e.evidenceMode);
const runtimeProduction = e.evidenceMode !== 'incremental-art-audio-import';
assert.deepEqual(e.errors, []); assert(e.artSubmitted && e.mainReadProduction);
assert.equal(e.artRequests, 7); assert.equal(e.realProviderCalls, 0);
assert.equal(e.paidSubmissions, 0); assert.equal(e.evaluatedCaseWrites, 0);
assert.equal(e.productionBudgetsChanged, false); assert.equal(e.grantsAcceptance, false);
assert.deepEqual(e.productionSourceAtStart, e.productionSourceAtEnd);
assert(e.productionSourceAtStart.length >= 12);
for (const file of e.productionSourceAtStart) assert.equal(sha(await readFile(file.path)), file.sha256);
const bodies = (wires: any[]) => wires.map(w => {
  assert.equal(sha(w.body), w.sha256); assert.equal(Buffer.byteLength(w.body), w.bytes);
  return JSON.parse(w.body);
});
const upstream = bodies(e.wires), gateway = bodies(e.gatewayWires);
const system = (body: any) => body.messages.filter((m: any) => m.role === 'system')
  .map((m: any) => m.content).join('\n');
const paired = (body: any) => {
  const received = gateway.find(w => digest(w.messages) === digest(body.messages));
  assert(received, 'Original Main request must occur in both HTTP layers');
  assert.deepEqual(received.tools, body.tools); assert.deepEqual(received.tool_choice, body.tool_choice);
};
for (const body of upstream.filter(b => b.stream)) paired(body);
const rows = (db: DatabaseSync, kind: string): any[] => db.prepare(
  'SELECT id,owner,data FROM records WHERE kind=? ORDER BY rowid',
).all(kind).map(row => {
  const data = JSON.parse(String(row.data));
  assert.equal(data.id, row.id); return data;
});
const localPath = join(root, 'local.sqlite'), cloudPath = join(root, 'server.sqlite');
const databaseBefore = await Promise.all([localPath, cloudPath].map(async path => ({ path, sha256: sha(await readFile(path)) })));
const db = new DatabaseSync(localPath, { readOnly: true }), cloud = new DatabaseSync(cloudPath, { readOnly: true });
let native: any;
try {
  const events = rows(db, 'trace-event'), heads = rows(db, 'trace-head');
  const payloads = new Map(rows(db, 'trace-payload').map(p => [p.id, p]));
  let verifiedEvents = 0;
  for (const head of heads) {
    let previous = '';
    const chain = events.filter(ev => ev.traceId === head.id).sort((a, b) => a.sequence - b.sequence);
    for (const [index, event] of chain.entries()) {
      const { hash, ...body } = event;
      assert.equal(event.sequence, index + 1); assert.equal(event.previousHash, previous);
      assert.equal(hash, digest(body)); previous = hash; verifiedEvents++;
      if (event.payloadRef) {
        const payload = payloads.get(event.payloadRef); assert(payload);
        assert.equal(sha(payload.text), payload.sha256); assert.equal(event.payloadSha256, payload.sha256);
      }
    }
    assert.equal(head.sequence, chain.length); assert.equal(head.lastHash, previous);
  }
  assert.equal(verifiedEvents, events.length);
  const details = rows(db, 'tool-detail'), archives = new Map(rows(db, 'tool-payload').map(p => [p.id, p]));
  for (const d of details) {
    const p = archives.get(d.id); assert(p);
    assert.equal(sha(p.text), d.sha256);
    assert.equal(d.id, sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    const raw = JSON.parse(p.text);
    assert.equal(raw.isError, d.isError);
  }
  const tool = (callId: string) => {
    const detail = details.find(d => d.toolCallId === callId); assert(detail);
    const raw = JSON.parse(archives.get(detail.id).text);
    assert.equal(detail.state, 'completed'); assert.equal(detail.isError, false);
    const content = raw.result.content[0].text;
    const page = raw.result.details.filePage && /^([^\n]+)\n<file_contents untrusted="true">\n([\s\S]*)\n<\/file_contents>$/u.exec(content);
    return { detail, raw, result: page
      ? { ...JSON.parse(page[1]), text: page[2] }
      : JSON.parse(content) };
  };
  const nextRequest = (callId: string) => {
    const body = upstream.find(b => b.stream && b.messages.findLast((m: any) => m.role === 'tool')?.tool_call_id === callId);
    assert(body); paired(body); return body;
  };
  const task = rows(db, 'subagent-task').find(t => t.role.id === 'assets'); assert(task);
  const goal = rows(db, 'agent-goal').find(g => g.id === task.goalBinding.goalId); assert(goal);
  const run = rows(db, 'run').find(r => r.id === task.parentRunId); assert(run);
  assert.equal(run.status, 'completed'); assert.equal(run.projectId, e.project.id); assert.equal(run.sessionId, e.sessionId);
  assert.equal(run.goalId, goal.id);
  const mainRunIds = new Set<string>([run.id, ...e.productionContinuationRuns]);
  assert.equal(e.productionContinuationRuns.length, 1);
  for (const runId of mainRunIds) {
    const current = rows(db, 'run').find(r => r.id === runId); assert(current);
    assert.equal(current.status, 'completed'); assert.equal(current.goalId, goal.id);
    assert.equal(current.projectId, e.project.id); assert.equal(current.sessionId, e.sessionId);
  }
  const reviewIntent = rows(db, 'goal-review-intent').find(i => i.sourceRunId === run.id);
  const reviewResult = rows(db, 'goal-review-result').find(i => i.id === reviewIntent?.id);
  assert(reviewIntent && reviewResult); assert.equal(reviewIntent.goalId, goal.id);
  assert.equal(reviewIntent.contractHash, goal.contractHash); assert.equal(reviewResult.result.action, 'continue');
  assert.equal(goal.contractHash, task.goalBinding.contractHash);
  const contracts = rows(db, 'goal-contract').filter(c => c.goalId === goal.id);
  assert.equal(contracts.length, 1);
  const contract = contracts[0], { sha256: contractSha256, ...contractBody } = contract;
  assert.equal(contractSha256, digest(contractBody)); assert.equal(contractSha256, goal.contractHash);
  assert.equal(contract.sessionId, e.sessionId); assert.equal(contract.projectId, e.project.id);
  assert.equal(contract.objective, run.prompt); assert.equal(contract.evidencePolicy, goal.evidencePolicy);
  assert.equal(contract.visualMinScore, goal.visualMinScore);
  assert.equal(run.workMode, 'goal');
  if (defaultProduction) {
    assert.deepEqual(e.initialRunRequest, { mode: 'ark', prompt: run.prompt, referenceIds: [e.reference.id] });
    assert.equal(goal.evidencePolicy, 'playtest'); assert.equal(goal.visualMinScore, 90);
    assert.equal(goal.mediaBudget, undefined);
    assert.notEqual(goal.status, 'completed');
    assert.equal(rows(db, 'goal-completion-candidate').length, 0);
  } else {
    assert.equal(goal.evidencePolicy, 'artifact'); assert.deepEqual(goal.mediaBudget, { image: 0, video: 0 });
  }
  const focusReads = [];
  for (const read of e.productionFocusReads ?? []) {
    assert.equal(e.evidenceMode, 'incremental-art-audio-planned');
    const actual = tool(read.id);
    assert.equal(actual.detail.name, 'read_file'); assert(mainRunIds.has(actual.detail.runId));
    assert.equal(actual.detail.projectId, e.project.id); assert.equal(actual.detail.sessionId, e.sessionId);
    assert.equal(actual.raw.arguments.path, read.path); assert.equal(actual.result.sha256, read.sha256);
    assert.equal(sha(actual.result.text), read.sha256);
    const focus = rows(db, 'goal-execution-focus').find(f => f.id === read.key); assert(focus);
    assert.equal(focus.runId, actual.detail.runId); assert.equal(focus.read.path, read.path);
    const declaration = upstream.find(b => b.stream && b.tools?.length === 1 &&
      b.tools[0].function.name === 'read_file' && system(b).includes(read.key));
    assert(declaration); paired(declaration);
    assert.deepEqual(declaration.tools[0].function.parameters, {
      type: 'object', properties: {}, additionalProperties: false,
    });
    assert.deepEqual(declaration.tool_choice, { type: 'function', function: { name: 'read_file' } });
    const line = system(declaration).split('\n').find((line: string) =>
      line.startsWith('{"protocol":"LIGHTMAO_GOAL_EXECUTION_FOCUS_V1"'));
    assert(line);
    const declared = JSON.parse(line);
    assert.equal(declared.key, read.key); assert.equal(declared.sourceVersion, focus.sourceVersion);
    assert.deepEqual(actual.raw.arguments, declared.read); assert.equal(declared.expectedFileSha256, read.sha256);
    assert.deepEqual(actual.raw.receivedArguments, {});
    assert.equal(declared.grantsPermissions, false); assert.equal(declared.grantsAcceptance, false);
    nextRequest(read.id);
    focusReads.push({ ...read, ref: actual.detail.id, sourceSha256: focus.sourceVersion });
  }
  const planner = (e.productionPlanCalls ?? []).map((id: string) => {
    assert.equal(e.evidenceMode, 'incremental-art-audio-planned');
    const planned = tool(id); assert.equal(planned.detail.name, 'update_plan');
    assert.equal(planned.detail.projectId, e.project.id); assert.equal(planned.detail.sessionId, e.sessionId);
    assert(mainRunIds.has(planned.detail.runId));
    assert.equal(planned.result.goalId, goal.id); assert.equal(planned.result.contractHash, goal.contractHash);
    assert.equal(planned.result.objective, run.prompt);
    const entryPlan = id === 'main-production-entry-plan';
    assert(planned.result.steps.some((s: any) => s.status === 'in_progress' &&
      s.editTarget?.path === (entryPlan ? 'index.html' : 'src/main.js') &&
      s.editTarget.contextPaths.includes(entryPlan ? 'src/main.js' : 'index.html')));
    nextRequest(id);
    return { id, ref: planned.detail.id, revision: planned.result.revision, window: planned.result.window };
  });
  if (e.evidenceMode === 'incremental-art-audio-planned') {
    assert(planner.some((p: any) => p.id === 'main-production-initial-plan')); assert(focusReads.length);
    const plan = rows(db, 'agent-plan').find(p => p.goalId === goal.id); assert(plan);
    assert.equal(plan.contractHash, goal.contractHash);
    assert.equal(plan.revision, planner.at(-1).revision);
  }
  assert.equal(task.projectId, e.project.id); assert.equal(task.sessionId, e.sessionId);
  const record = rows(db, 'subagent-asset-production').find(r => r.id === task.assetProduction.ref); assert(record);
  const { id, sha256, ...recordBody } = record;
  assert.equal(sha256, digest(recordBody)); assert.equal(id, digest(['subagent-asset-production', e.owner, sha256]));
  assert.equal(record.ownerId, e.owner); assert.equal(record.taskId, task.id);
  assert.equal(record.projectId, task.projectId); assert.equal(record.sessionId, task.sessionId);
  assert.equal(record.attemptId, task.runtimeAttempt.id); assert.equal(record.sourceSha256, task.branchSha256);
  assert.equal(record.contractSha256, task.sourceBinding.contractSha256);
  assert.equal(record.document.sha256, task.assetProduction.fileSha256);
  assert.equal(sha(e.productionText), record.document.sha256); assert.deepEqual(JSON.parse(e.productionText), record.report);
  assert.equal(record.report.scopeReview, 'pending'); assert.equal(record.report.status, 'needs_parent');
  assert.equal(record.report.grantsAcceptance, false); assert.equal(record.report.packs.length, 2);
  assert.equal(record.report.objective, task.objective); assert.equal(record.report.acceptance, task.acceptance);
  assert.deepEqual(record.report.goalBinding, task.goalBinding);
  assert(record.report.references.some((r: any) => r.id === e.reference.id && r.sha256 === e.reference.sha256));
  const submitted = tool('art-explicit-production-report');
  assert.deepEqual(submitted.raw.result.details.assetProduction, task.assetProduction);
  const branch = rows(db, 'project').find(p => p.id === task.id); assert(branch);
  const main = rows(db, 'project').find(p => p.id === e.project.id); assert(main);
  assert.equal(sha(await readFile(join(main.root, task.sourceBinding.contractPath))), record.contractSha256);
  for (const file of record.files) {
    const bytes = await readFile(join(branch.root, file.path));
    assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
  }
  const base = rows(db, 'subagent-base').find(b => b.id === task.id).snapshot;
  assert.equal(digest(base.files), task.baseSha256);
  const files = new Map(base.files.map((f: any) => [f.path, f]));
  for (const file of record.files) files.set(file.path, file);
  assert.equal(digest([...files.values()].sort((a: any, b: any) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), task.branchSha256);
  assert(task.changes.length <= 16);
  for (const [index, pack] of record.report.packs.entries()) {
    const handed = tool('art-real-handoff-' + index), pixels = tool('art-real-pixels-' + index);
    assert.equal(pixels.result.qa.visibilityPassed, true);
    assert.equal(pack.toolDetailRef, handed.detail.id); assert.equal(pack.toolDetailSha256, handed.detail.sha256);
    assert.equal(pack.sha256, handed.raw.result.details.sha256); assert.equal(handed.result.readyToYield, false);
  }
  const material = record.report.mediaBatches[0].materials[0];
  assert.equal(material.kind, 'audio'); assert.equal(material.status, 'completed');
  assert.equal(material.verification, 'receipt-only'); assert.equal(material.assetId, e.audioPair.assetId);
  assert.equal(material.sha256, e.audioPair.sha256); assert(material.remaining.length);
  assert.equal(record.report.slots.find((s: any) => s.slot === 'combat.sound').candidateEvidence, 'audio-receipt-only');
  assert.equal(record.report.slots.find((s: any) => s.slot === 'hero.motion').status, 'unknown');
  const childQuery = tool('art-original-audio-query'), mainQuery = tool('main-production-audio-query');
  assert.equal(childQuery.detail.projectId, task.id); assert.equal(childQuery.detail.sessionId, task.id);
  assert.equal(childQuery.detail.runId, task.runtimeAttempt.id);
  assert.equal(material.toolDetailRef, childQuery.detail.id); assert.equal(material.toolDetailSha256, childQuery.detail.sha256);
  assert.equal(mainQuery.detail.projectId, main.id); assert.equal(mainQuery.detail.sessionId, e.sessionId);
  assert.equal(mainQuery.detail.runId, run.id); assert.equal(mainQuery.raw.arguments.jobId, material.jobId);
  for (const query of [childQuery, mainQuery]) {
    assert.equal(query.result.jobId, material.jobId); assert.equal(query.result.asset.id, material.assetId);
    assert.equal(query.result.asset.sha256, material.sha256); assert.equal(query.result.source, material.source);
  }
  let offset: number | null = 0, text = '';
  const pages = [];
  for (let turn = 7; offset !== null; turn++) {
    assert(turn <= 10);
    const pageRead = tool('main-read-production-page-' + turn), page = pageRead.result;
    const request = nextRequest(pageRead.detail.toolCallId);
    assert.equal(page.offset, offset); assert.equal(page.file.afterSha256, record.document.sha256);
    assert(request.messages.findLast((m: any) => m.role === 'tool').content.includes(page.text));
    assert(system(request).includes('"assetProductionObligations"')); assert(system(request).includes(material.jobId));
    text += page.text; offset = page.nextOffset;
    pages.push({ offset: page.offset, nextOffset: offset, ref: pageRead.detail.id, sha256: pageRead.detail.sha256 });
  }
  assert.equal(text, e.productionText); assert.equal(pages.length, 3);
  const expected = [...record.report.packs.map((p: any) => p.candidates[0]), material];
  const imports = [];
  const focusedImports = [];
  for (const [index, candidate] of expected.entries()) {
    const imported = tool('main-production-import-' + index), reported = e.productionImports[index];
    const job = rows(cloud, 'generation').find(j => j.id === candidate.jobId); assert(job);
    assert.equal(job.ownerId, e.owner); assert.equal(job.projectId, main.id); assert.equal(job.sessionId, task.id);
    assert.equal(job.requestId.split(':')[0], task.runtimeAttempt.id); assert.equal(job.status, 'completed');
    const asset = rows(cloud, 'asset').find(a => a.id === candidate.assetId); assert(asset);
    assert.equal(cloud.prepare("SELECT owner FROM records WHERE kind='asset' AND id=?").get(asset.id)?.owner, e.owner);
    assert.equal(asset.sha256, candidate.sha256);
    const bytes = await readFile(join(root, 'objects', asset.object?.key ?? asset.id));
    assert.equal(sha(bytes), candidate.sha256); assert.equal(bytes.length, asset.size);
    assert.equal(imported.detail.projectId, main.id); assert.equal(imported.detail.sessionId, e.sessionId);
    assert(mainRunIds.has(imported.detail.runId)); assert.equal(imported.result.originalReference, false);
    for (const key of ['jobId', 'assetId', 'sha256']) {
      assert.equal(imported.result[key], candidate[key]); assert.equal(reported[key], candidate[key]);
    }
    assert.equal(imported.raw.arguments.jobId, candidate.jobId);
    assert.equal(imported.raw.arguments.expectedSha256, candidate.sha256);
    assert.equal(imported.raw.arguments.path, reported.path); assert.equal(imported.result.path, reported.path);
    assert.equal(reported.toolDetailRef, imported.detail.id);
    const focused = (e.productionFocusImports ?? []).find((f: any) => f.id === imported.detail.toolCallId);
    if (focused) {
      assert.equal(e.evidenceMode, 'incremental-art-audio-planned'); assert(index < 2);
      const focus = rows(db, 'game-asset-handoff-focus').find(f => f.id === focused.key); assert(focus);
      assert.equal(focus.runId, imported.detail.runId); assert.equal(focus.taskId, task.id);
      const declaration = upstream.find(b => b.stream && b.tools?.length === 1 &&
        b.tools[0].function.name === 'import_generated_asset' && system(b).includes(focused.key));
      assert(declaration); paired(declaration);
      assert.deepEqual(declaration.tools[0].function.parameters, {
        type: 'object', properties: {}, additionalProperties: false,
      });
      assert.deepEqual(declaration.tool_choice, { type: 'function', function: { name: 'import_generated_asset' } });
      const line = system(declaration).split('\n').find((line: string) =>
        line.startsWith('{"protocol":"LIGHTMAO_GAME_ASSET_HANDOFF_FOCUS_V4"'));
      assert(line);
      const declared = JSON.parse(line);
      assert.equal(declared.key, focused.key); assert.equal(declared.taskId, task.id);
      assert.equal(declared.goalId, goal.id); assert.equal(declared.contractHash, goal.contractHash);
      assert.equal(declared.sourceVersion, focus.sourceVersion);
      assert.equal(declared.manifestSha256, focus.manifestSha256);
      assert.equal(declared.manifestSha256, record.report.packs[index].sha256);
      assert.equal(declared.candidates.length, 1); assert.equal(declared.candidates[0].assetId, candidate.assetId);
      assert.deepEqual(declared.candidates[0].importArgs, focused.args);
      assert.deepEqual(imported.raw.arguments, focused.args);
      assert.deepEqual(imported.raw.receivedArguments, {});
      assert.equal(declared.grantsPermissions, false); assert.equal(declared.grantsAcceptance, false);
      focusedImports.push({ ...focused, ref: imported.detail.id, sourceSha256: focus.sourceVersion });
    }
    assert.deepEqual(await readFile(join(main.root, reported.path)), bytes);
    const wire = nextRequest(imported.detail.toolCallId);
    assert(JSON.stringify(wire.messages).includes(candidate.sha256));
    if (index === 2) {
      assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
      assert.equal(asset.mime, 'audio/wav'); assert.equal(imported.result.sourceKind, 'model-generated-audio');
    }
    imports.push({ path: reported.path, jobId: candidate.jobId, assetId: candidate.assetId,
      sha256: candidate.sha256, bytes: bytes.length, toolDetailRef: imported.detail.id, toolDetailSha256: imported.detail.sha256 });
  }
  assert.equal(e.productionImports.length, 3);
  assert.equal(focusedImports.length, (e.productionFocusImports ?? []).length);
  if (e.evidenceMode === 'incremental-art-audio-planned') assert(focusedImports.length);
  let playback;
  if (runtimeProduction) {
    const installed = tool('main-production-audio-runtime');
    assert.deepEqual(installed.raw.arguments, { mode: 'web-audio-runtime', outputDir: 'assets/runtime/audio' });
    assert.deepEqual(installed.result, { ...e.productionRuntimeReceipt, protocol: 'lightmao-web-audio-v1' });
    const runtimeBytes = await readFile(join(main.root, installed.result.path));
    assert.equal(sha(runtimeBytes), installed.result.sha256); assert.equal(runtimeBytes.length, installed.result.bytes);
    assert.equal(installed.detail.projectId, main.id); assert.equal(installed.detail.sessionId, e.sessionId);
    assert(mainRunIds.has(installed.detail.runId));
    const consumerFiles = [];
    for (const [index, path] of ['src/main.js', 'index.html'].entries()) {
      const read = tool(e.productionConsumerReadIds?.[index] ?? 'main-production-read-consumer-' + index),
        edit = tool('main-production-wire-consumer-' + index);
      assert.equal(read.raw.arguments.path, path); assert.equal(edit.raw.arguments.path, path);
      assert.equal(edit.raw.arguments.oldText, read.result.text);
      assert.equal(read.result.nextOffset, null);
      assert.equal(sha(read.result.text), read.result.sha256);
      assert.equal(edit.detail.projectId, main.id); assert.equal(edit.detail.sessionId, e.sessionId);
      assert(mainRunIds.has(read.detail.runId) && mainRunIds.has(edit.detail.runId));
      assert(Date.parse(read.detail.at) < Date.parse(edit.detail.at));
      assert.equal((await readFile(join(main.root, path))).toString(), edit.raw.arguments.newText);
      const afterRead = upstream.find(b => b.stream && b.messages.some((m: any) =>
        m.role === 'tool' && m.tool_call_id === read.detail.toolCallId));
      assert(afterRead); paired(afterRead);
      assert(afterRead.messages.find((m: any) => m.tool_call_id === read.detail.toolCallId).content.includes(read.result.text));
      consumerFiles.push({ path, sha256: sha(edit.raw.arguments.newText), readRef: read.detail.id, editRef: edit.detail.id });
      if (index === 1 && e.productionEntryFocusReuse) {
        assert.equal(e.evidenceMode, 'incremental-art-audio-planned');
        const reused = e.productionEntryFocusReuse;
        assert.equal(reused.readRef, read.detail.id); assert.equal(reused.sha256, read.result.sha256);
        const declaration = upstream.find(b => b.stream && system(b).includes(reused.key) &&
          b.tools?.some((t: any) => t.function.name === 'edit_file'));
        assert(declaration); paired(declaration);
        const line = system(declaration).split('\n').find((line: string) =>
          line.startsWith('{"protocol":"LIGHTMAO_GOAL_EXECUTION_FOCUS_V1"'));
        assert(line);
        const focus = JSON.parse(line), page = focus.pages.find((p: any) => p.path === path);
        assert(page); assert.equal(page.ref, read.detail.id); assert.equal(page.contents, read.result.text);
        assert.equal(page.fileSha256, read.result.sha256);
        assert.deepEqual(focus.editBinding, { path, expectedSha256: read.result.sha256 });
        assert.equal(focus.grantsPermissions, false); assert.equal(focus.grantsAcceptance, false);
        assert.deepEqual(edit.raw.receivedArguments, { oldText: read.result.text, newText: edit.raw.arguments.newText });
      }
    }
    const playbackBytes = await readFile(join(root, e.productionPlayback.path));
    assert.equal(sha(playbackBytes), e.productionPlayback.sha256);
    const p = JSON.parse(playbackBytes.toString());
    assert.equal(p.protocol, 'native-production-playback-v1'); assert.equal(p.fixtureAuthored, true);
    assert.equal(p.originalProjectWrites, 0); assert.equal(p.grantsAcceptance, false);
    assert.equal(digest(p.source.files), p.source.sha256); assert.equal(p.source.sha256, e.productionPlayback.sourceSha256);
    for (const file of p.source.files) {
      const bytes = await readFile(join(main.root, file.path));
      assert.equal(sha(bytes), file.sha256); assert.equal(bytes.length, file.bytes);
    }
    for (const response of p.responses) {
      assert.equal(response.status, 200);
      const file = p.source.files.find((f: any) => f.path === response.path); assert(file);
      assert.equal(response.sha256, file.sha256); assert.equal(response.bytes, file.bytes);
    }
    for (const path of ['index.html', 'src/main.js', installed.result.path, 'assets/combat.wav'])
      assert(p.responses.some((r: any) => r.path === path));
    assert.equal(p.before.gameState.phase, 'ready'); assert.equal(p.after.gameState.phase, 'settled');
    assert.equal(p.after.gameState.played, true); assert.equal(p.after.gameState.error, '');
    assert.equal(p.after.gameState.firstReport.effects.combat.voices, 1);
    assert.equal(p.after.gameState.audio.effects.combat.voices, 0);
    assert.equal(p.action.observationId, p.before.id);
    assert(p.before.actions.some((a: any) => a.id === p.action.actionId && a.label === p.action.label));
    const wav = await readFile(join(root, 'production-playback.wav'));
    const webm = await readFile(join(root, 'production-playback.webm'));
    assert.equal(sha(wav), p.capture.wavSha256); assert.equal(wav.length, p.capture.wavBytes);
    assert.equal(sha(webm), p.capture.webmSha256); assert.equal(webm.length, p.capture.webmBytes);
    assert.equal(sha(wav), e.productionPlayback.wavSha256); assert.equal(sha(webm), e.productionPlayback.webmSha256);
    assert.equal(webm.readUInt32BE(0), 0x1a45dfa3);
    assert.equal(p.capture.hostAudioMuted, true); assert.equal(p.capture.enableLocalEcho, false);
    assert(BigInt(p.capture.endedMonotonicNs) > BigInt(p.capture.startedMonotonicNs));
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
    assert.equal(wav.readUInt32LE(4), wav.length - 8); assert.equal(wav.readUInt32LE(16), 16);
    assert.equal(wav.readUInt16LE(20), 1); assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(24), 24000); assert.equal(wav.readUInt32LE(28), 48000);
    assert.equal(wav.readUInt16LE(32), 2); assert.equal(wav.readUInt16LE(34), 16);
    assert.equal(wav.toString('ascii', 36, 40), 'data'); assert.equal(wav.readUInt32LE(40), wav.length - 44);
    const frames = (wav.length - 44) / 2;
    let square = 0, peak = 0, band440 = 0;
    for (let i = 0; i < frames; i++) {
      const sample = wav.readInt16LE(44 + i * 2) / 32768;
      square += sample * sample; peak = Math.max(peak, Math.abs(sample));
    }
    // Independent 80ms sliding DFT of the actual recorded PCM.
    const size = 1920;
    for (let start = 0; start + size <= frames; start += 240) {
      let real = 0, imaginary = 0, weights = 0;
      for (let i = 0; i < size; i++) {
        const weight = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1));
        const sample = wav.readInt16LE(44 + (start + i) * 2) / 32768 * weight;
        const angle = 2 * Math.PI * 440 * i / 24000;
        real += sample * Math.cos(angle); imaginary += sample * Math.sin(angle); weights += weight;
      }
      band440 = Math.max(band440, 2 * Math.hypot(real, imaginary) / weights);
    }
    const pcm = { sampleRate: 24000, channels: 1, frameCount: frames, durationSeconds: frames / 24000,
      rms: Math.sqrt(square / frames), peak, silent: peak === 0 };
    for (const [key, value] of Object.entries(pcm)) assert.equal(p.capture[key], value);
    assert(pcm.rms > 0.001); assert(band440 > 0.005, 'The imported 440Hz event must occur in actual native PCM');
    playback = { path: e.productionPlayback.path, sha256: e.productionPlayback.sha256,
      sourceSha256: p.source.sha256, runtime: { path: installed.result.path, sha256: installed.result.sha256 },
      consumerFiles, pcm, independentBand440: band440, wavSha256: sha(wav), webmSha256: sha(webm),
      responseCount: p.responses.length, originalProjectWrites: 0 };
  } else assert.equal(e.productionPlayback, undefined);
  assert.equal(e.mainCalls, (playback ? 17 : 14) + focusReads.length +
    planner.filter((p: any) => p.id.includes('refresh')).length +
    (e.evidenceMode === 'incremental-art-audio-planned' ? 3 -
      Number(e.productionConsumerReadIds[1].startsWith('main-production-focused-read-')) : 0));
  const attempts = gateway.map((body: any, index: number) => ({
    index, bodySha256: e.gatewayWires[index].sha256,
    upstreamIndices: upstream.flatMap((sent: any, sentIndex: number) =>
      digest(sent.messages) === digest(body.messages) ? [sentIndex] : []),
  }));
  assert(attempts.every((a: any) => a.upstreamIndices.length),
    'Every captured gateway attempt must retain its actual upstream message match');
  const usage = rows(cloud, 'usage');
  assert.equal(usage.length, upstream.length);
  assert(usage.every(u => u.userId === e.owner));
  // Two authored source workers are deliberately held and canceled after
  // Main's checks. Retain their actual interrupted status, not a 200 guess.
  assert(usage.every(u => u.status === 'completed' && u.upstreamStatus === 200 ||
    u.status === 'interrupted' && u.agentModelRole === 'coding' && u.upstreamStatus === undefined));
  native = { verifiedEvents, verifiedArchives: details.length, mainCalls: e.mainCalls,
    upstreamRequests: upstream.length, gatewayRequests: gateway.length, pages, imports,
    httpAttempts: { gateway: attempts,
      upstreamUsage: usage.map(u => ({ id: u.id, traceId: u.traceId, spanId: u.spanId,
        status: u.status, upstreamStatus: u.upstreamStatus })),
      gatewayResponseStatuses: 'not captured; matching bodies do not prove individual response status' },
    childAudioQuery: childQuery.detail.id, mainAudioQuery: mainQuery.detail.id,
    continuation: { runIds: [...mainRunIds], reviewIntent: reviewIntent.id, decision: reviewResult.result.action },
    ...(playback ? { playback } : {}),
    goal: { id: goal.id, status: goal.status, contractHash: goal.contractHash,
      evidencePolicy: goal.evidencePolicy, visualMinScore: goal.visualMinScore, mediaBudget: goal.mediaBudget,
      defaultAdmission: defaultProduction, ...(defaultProduction ? { originalRequest: e.initialRunRequest } : {}),
      planner, focusReads, focusedImports },
    report: { ref: id, sha256, fileSha256: record.document.sha256, scopeReview: record.report.scopeReview },
  };
} finally { db.close(); cloud.close(); }
for (const file of databaseBefore) assert.equal(sha(await readFile(file.path)), file.sha256);
const output = {
  protocol: 'independent-media-production-consumption-audit-v1',
  evidence: { path: evidencePath, sha256: sha(rawEvidence) }, native,
  auditor: { path: import.meta.filename, sha256: sha(await readFile(import.meta.filename)) },
  sources: e.productionSourceAtStart, databasesUnchanged: true,
  realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
  capsChanged: false, grantsAcceptance: false,
  limitations: [
    'Author-written generation records, model responses and 0.1-second PCM fixture; protocol evidence only.',
    'Finite authored playback proves this event only; complete reference audio, synchronization and faithful game reproduction remain unverified.',
  ],
};
await writeFile(values.output, JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output: resolve(values.output), sha256: sha(await readFile(values.output)),
  verifiedEvents: native.verifiedEvents, imports: native.imports.length, grantsAcceptance: false }));
