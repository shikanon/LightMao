import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal } from '../packages/shared/types.ts';
import type { PerceptionJob, ReferenceMedia } from '../packages/shared/perception.ts';
import {
  snapshotRequiredRuleSources, requiredRuleHash, requiredRuleDigest,
  type RequiredRuleSourcePacket, type RequiredRuleSourceInput,
} from '../apps/agent/game-required-rule-source.ts';
import {
  parseRequiredRuleReply, RequiredRuleProtocolError,
} from '../apps/agent/game-required-rule-protocol.ts';
import {
  RequiredRuleInventoryService, requiredRuleRecordKinds,
  type RequiredRuleExtractionRequest, type RequiredRuleInventoryHost,
} from '../apps/agent/game-required-rule-inventory.ts';
import { RequiredRuleMappingService, REQUIRED_RULE_MAPPING_KIND } from '../apps/agent/game-required-rule-mapping.ts';
import { restoreRequiredRuleDisplay } from '../apps/agent/game-required-rule-display.ts';
import {
  freezeGameFunctionalSliceContract, installGameFunctionalSliceContractRecords,
} from '../apps/agent/game-functional-slice-contract.ts';
import { parseFrozenGameContract } from '../apps/agent/game-collaboration-orchestrator.ts';
import { bindRequiredRuleToolResult, requiredRuleInvestigation, requiredRuleReadCurrent,
  mergeRequiredRuleReads } from '../apps/agent/game-required-rule-read.ts';
import { summarizeToolOutput, ToolContextArchive, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';
import { reviewCheckpoint } from '../apps/agent/long-horizon.ts';

const signal = () => new AbortController().signal;
const reply = (decision: unknown, finish = 'stop') => ({
  httpStatus: 200, responseText: JSON.stringify({ choices: [
    { finish_reason: finish, message: { role: 'assistant', content: JSON.stringify(decision) } },
  ] }),
});
function decision(packet: RequiredRuleSourcePacket): any {
  const rules = packet.units.filter(unit => unit.kind !== 'reference-unknown').map(unit => ({
    unitIds: [unit.id], classification: unit.kind === 'user-requirement' ? 'constraint' : 'observed',
    title: unit.text, initialConditions: ['Preserve the independently sourced initial condition.'],
    inputIntent: 'Use the independently observed control.',
    expectedTransition: unit.text, visibleEffects: ['Compare original visible before/after feedback.'],
    audio: { obligation: 'unknown', expectation: 'Original sound semantics have not been established.' },
    lifecycle: ['input', 'stage-transition'], uncertainties: [],
  }));
  return {
    status: 'partial', summary: 'Free protocol substitute; genuine semantic quality is not being evaluated.',
    rules,
    unitReview: packet.units.map(unit => ({
      unitId: unit.id, disposition: unit.kind === 'reference-unknown' ? 'unknown' : 'rules',
      ruleIndices: rules.flatMap((rule, index) => rule.unitIds.includes(unit.id) ? [index] : []),
      reason: unit.kind === 'reference-unknown' ? 'Retain the complete original unknown.' : 'Keep this original requirement.',
    })),
    openQuestions: packet.units.filter(unit => unit.kind === 'reference-unknown').map(unit => ({
      unitIds: [unit.id], question: unit.text, nextObservation: 'Inspect the indicated original reference span.',
    })),
  };
}
async function fixture(t: any) {
  const root = await mkdtemp('/tmp/lm-required-rule-inventory-');
  const path = join(root, 'original.sqlite');
  let store = new Store(path);
  const sourceBytes = Buffer.from('unpaid original source protocol fixture; no video inference');
  const frameBytes = Buffer.from('unpaid original frame protocol fixture; no pixel quality inference');
  await writeFile(join(root, 'source.bin'), sourceBytes);
  await writeFile(join(root, 'frame.bin'), frameBytes);
  const runtimeFiles = [
    'apps/agent/game-required-rule-source.ts', 'apps/agent/game-required-rule-protocol.ts',
    'apps/agent/game-required-rule-inventory.ts', 'apps/agent/game-required-rule-mapping.ts',
    'apps/agent/game-required-rule-read.ts', 'apps/agent/long-horizon.ts',
    'apps/agent/tool-context.ts',
    'apps/agent/game-contract-review.ts', 'apps/agent/game-contract-review-protocol.ts',
    'apps/agent/game-contract-audio-evidence.ts', 'apps/agent/game-contract-video-evidence.ts',
    'apps/agent/game-functional-slices.ts', 'apps/agent/game-functional-slice-contract.ts',
    'tests/game-required-rule-inventory.test.ts',
  ];
  const identities = await Promise.all(runtimeFiles.map(async path => {
    const bytes = await readFile(new URL('../' + path, import.meta.url));
    return { path, bytes: bytes.length, sha256: requiredRuleDigest(bytes.toString()) };
  }));
  await writeFile(join(root, 'protocol-runtime-files.json'), JSON.stringify({
    scope: 'focused-host-protocol-control-only', files: identities,
    wholeGameVerified: false, semanticModelValidated: false, mainSdkValidated: false,
  }));
  const projectId = randomUUID(), sessionId = randomUUID(), referenceId = randomUUID(), jobId = randomUUID();
  const media: ReferenceMedia = {
    id: referenceId, projectId, name: 'Unpaid source fixture', mime: 'video/mp4',
    bytes: sourceBytes.length, sha256: requiredRuleDigest(sourceBytes.toString()), status: 'ready',
    createdAt: new Date().toISOString(), hasVideo: true, hasAudio: true, durationSeconds: 12,
    frames: [{ id: 'selection', seconds: 2.5, bytes: frameBytes.length,
      sha256: requiredRuleDigest(frameBytes.toString()) }],
    audios: [], analyses: [{ purpose: 'vision', jobId, status: 'completed' }],
  };
  const job: PerceptionJob = {
    id: jobId, projectId, sessionId, runId: 'unpaid-reference-run', requestId: `reference:${referenceId}:vision`,
    purpose: 'vision', model: 'free-protocol-substitute', status: 'completed',
    createdAt: media.createdAt, updatedAt: media.createdAt,
    sourceVersion: media.sha256, inputSha256: requiredRuleHash({ fixture: true }),
    outputSha256: requiredRuleHash({ originalReply: true }),
    inputManifest: [{ ...media.frames[0], id: 'reference-selection', kind: 'image' }],
    result: { summary: 'Protocol-only supplied observations.',
      observations: [
        { evidenceId: 'reference-selection', text: 'The opening stage has three selection slots.', confidence: 0.95 },
        { evidenceId: 'reference-selection', text: 'A separate battle-stage selection is visible.', confidence: 0.9 },
      ], unknowns: ['The exact random coefficients are unknown.', 'The exact random coefficients are unknown.'] },
  };
  const goal: AgentGoal = {
    id: randomUUID(), projectId, sessionId, objective: '完整复刻原片中的所有选择阶段。',
    provider: 'ark', evidencePolicy: 'playtest', status: 'active', contractHash: requiredRuleHash({ user: 'original' }),
    maxRounds: 12, rounds: 0, noProgressRounds: 0, revision: 1, evidence: [],
    userConstraints: [{ text: '不能遗漏战斗途中选择。', at: media.createdAt }],
    createdAt: media.createdAt, updatedAt: media.createdAt,
  };
  const input: RequiredRuleSourceInput = {
    owner: 'owner', projectId, sessionId, goal, selectedReferenceIds: [referenceId],
    references: [{ ownerId: 'owner', media }], perceptions: [{ ownerId: 'owner', job }],
  };
  let allowed = true, loads = 0;
  const host = (invoke?: RequiredRuleInventoryHost['invoke']): RequiredRuleInventoryHost => ({
    store,
    assertAuthority: async s => { s.throwIfAborted(); assert(allowed, 'ordinary authority denied'); },
    loadSources: async s => {
      loads++; s.throwIfAborted();
      assert.equal(requiredRuleDigest((await readFile(join(root, 'source.bin'))).toString()), media.sha256);
      assert.equal(requiredRuleDigest((await readFile(join(root, 'frame.bin'))).toString()), media.frames[0].sha256);
      return structuredClone(input);
    },
    invoke: invoke || (async request => reply(decision(JSON.parse(request.messages[1].content)))),
  });
  const restart = () => { store.close(); store = new Store(path); return store; };
  t.after(async () => {
    store.close();
    if (process.env.LIGHTMAO_KEEP_REQUIRED_RULE_FIXTURE === '1') console.log('required-rule-originals=' + root);
    else await rm(root, { recursive: true, force: true });
  });
  return { root, input, host, restart, store: () => store, loads: () => loads,
    setAllowed: (value: boolean) => { allowed = value; } };
}

test('authenticated displayed rule pages preserve debt and reject forged, changed or repeated investigation', async t => {
  const f = await fixture(t), service = new RequiredRuleInventoryService(f.host());
  const outcome = await service.extract(signal()), page = await service.page('owner', outcome.ref, signal());
  const native = { content: [{ type: 'text' as const, text: JSON.stringify(page) }], details: {} };
  const scope = { ownerId: 'owner', projectId: f.input.projectId, sessionId: f.input.sessionId,
    goalId: f.input.goal.id, goalContractHash: f.input.goal.contractHash! };
  const summary = summarizeToolOutput('analyze_reference', JSON.stringify(page), false);
  const args = { purpose: 'required-rules' };
  assert.equal(requiredRuleInvestigation('analyze_reference', args, native, scope, summary), undefined);
  bindRequiredRuleToolResult(page, native);
  const read = requiredRuleInvestigation('analyze_reference', args, native, scope, summary)!;
  assert(read && requiredRuleReadCurrent(read, 'owner', f.input.goal));
  assert(requiredRuleInvestigation('analyze_reference', args, { ...native, details: { ...native.details } },
    scope, summary), 'Ordinary wrapper retains the authenticated original content object');
  assert.equal(requiredRuleInvestigation('analyze_reference', args, { ...native, content: [...native.content] },
    scope, summary), undefined, 'A copied content array cannot acquire host authority');
  assert.equal(read.end, page.offset + JSON.parse(summary).text.length);
  assert(read.end < page.offset + page.text.length, 'Hidden original page characters cannot count as reading');
  assert.equal(requiredRuleInvestigation('analyze_reference', args, structuredClone(native), scope, summary), undefined);
  assert.equal(requiredRuleInvestigation('analyze_reference', { ...args, goalId: scope.goalId }, native, scope, summary), undefined);
  assert.equal(requiredRuleInvestigation('analyze_reference', args, native, { ...scope, ownerId: 'foreign' }, summary), undefined);
  assert.equal(requiredRuleReadCurrent(structuredClone(read), 'owner', f.input.goal), false);
  assert.equal(requiredRuleReadCurrent(read, 'owner', { ...f.input.goal, status: 'paused' }), false);
  assert.equal(requiredRuleReadCurrent(read, 'owner', { ...f.input.goal, contractHash: 'e'.repeat(64) }), false);
  const archive = new ToolContextArchive(f.store());
  const detail = archive.save({ ...scope, runId: 'ordinary-rule-read' },
    { id: 'actual-rule-page', name: 'analyze_reference', arguments: args }, native, false,
    '2026-11-19T00:00:00Z');
  const displayed = JSON.parse(detail.summary);
  assert.equal(detail.exactPage, true);
  assert.equal(displayed.text, page.text);
  assert.equal(displayed.contextOmittedChars, 0);
  assert(detail.summary.length <= TOOL_CONTEXT_LIMITS.page + 800);
  const archiveRead = requiredRuleInvestigation('analyze_reference', args, native, scope, detail.summary)!;
  assert(archiveRead && requiredRuleReadCurrent(archiveRead, 'owner', f.input.goal));
  assert.equal(archiveRead.end, page.offset + displayed.text.length);
  assert(archiveRead.end > read.end, 'Goal ledger must use the actual larger archived display');
  assert.equal(requiredRuleInvestigation('analyze_reference', args, archive.result(detail), scope,
    detail.summary), undefined, 'Serialized archive wrappers cannot acquire native page authority');
  native.content[0].text += ' ';
  assert.equal(requiredRuleInvestigation('analyze_reference', args, native, scope, summary), undefined);
  native.content[0].text = JSON.stringify(page);
  const changed = { ...JSON.parse(summary), text: 'invented' };
  assert.equal(requiredRuleInvestigation('analyze_reference', args, native, scope, JSON.stringify(changed)), undefined);
  const first = mergeRequiredRuleReads([], read), repeat = mergeRequiredRuleReads(first.coverage, read);
  assert.equal(first.newChars, read.end); assert.equal(repeat.newChars, 0);
  const input = { phase: 'tool' as const, sourceVersion: 'a'.repeat(64), environmentVersion: 'b'.repeat(64),
    operation: { name: 'analyze_reference', argsSha256: 'c'.repeat(64), succeeded: true }, requiredRuleRead: read };
  const options = { checkpointId: 'free-rule-read', at: '2026-11-19T00:00:00Z',
    planRevision: 1, evidencePolicy: 'playtest' as const };
  const initial = reviewCheckpoint(undefined, input, options);
  assert.equal(initial.noProgressCheckpoints, 1);
  assert.equal(initial.staleInvestigationCheckpoints, 0);
  assert.deepEqual(initial.verifiedEvidence, []); assert.equal(initial.validationDebt, 0);
  let repeated = initial;
  for (let n = 0; n < 16; n++) repeated = reviewCheckpoint(repeated, input, options);
  assert.equal(repeated.noProgressCheckpoints, 17);
  assert.equal(repeated.staleInvestigationCheckpoints, 16); assert.equal(repeated.action, 'blocked');
  const adjacentPage = await service.page('owner', outcome.ref, signal(), read.end, page.snapshot);
  const adjacentNative = { content: [{ type: 'text', text: JSON.stringify(adjacentPage) }], details: {} };
  bindRequiredRuleToolResult(adjacentPage, adjacentNative);
  const adjacentArgs = { view: 'required_rules', requiredRuleRef: outcome.ref, offset: read.end, snapshot: page.snapshot };
  const adjacent = requiredRuleInvestigation('list_references', adjacentArgs, adjacentNative, scope,
    summarizeToolOutput('list_references', JSON.stringify(adjacentPage), false))!;
  assert(adjacent); assert(mergeRequiredRuleReads(first.coverage, adjacent).newChars > 0);
  const indebted = { ...initial, noProgressCheckpoints: 20, validationDebt: 7,
    repeatedFailure: 3, failureSignature: 'f'.repeat(64),
    activity: { ...initial.activity!, checkpointsWithoutPlaytestValidation: 20 } };
  const afterFreshRead = reviewCheckpoint(indebted, { ...input,
    operation: { ...input.operation, name: 'list_references' }, requiredRuleRead: adjacent }, options);
  assert.equal(afterFreshRead.noProgressCheckpoints, 21);
  assert.equal(afterFreshRead.staleInvestigationCheckpoints, 0);
  assert.equal(afterFreshRead.validationDebt, 7);
  assert.equal(afterFreshRead.repeatedFailure, 3);
  assert.equal(afterFreshRead.failureSignature, indebted.failureSignature);
  assert.equal(afterFreshRead.activity!.checkpointsWithoutPlaytestValidation, 21);
  assert.deepEqual(afterFreshRead.verifiedEvidence, []);
  assert.equal(afterFreshRead.activity!.sourceChanges, 0);
  assert.equal(afterFreshRead.activity!.executionAttempts, 0);
  await writeFile(join(f.root, 'rule-read-control.private.json'), JSON.stringify({
    page, native, summary, read, first, repeat, initial, repeated, adjacentPage, adjacent, scope,
    detail, archiveRead, indebted, afterFreshRead,
    serializedReadAuthorized: false, wholeGameVerified: false, grantsAcceptance: false,
  }, null, 2), { flag: 'wx' });
});

test('reference-only snapshot ignores implementation/plan fields and retains every repeated original unknown', async t => {
  const f = await fixture(t), before = snapshotRequiredRuleSources(f.input, f.store());
  const legacy = f.input as any;
  legacy.contract = { text: '{"functionalSlices":[{"id":"opening-only"}]}' };
  legacy.goal.acceptanceAnchors = [{ id: 'narrow', text: 'Opening only', acceptance: 'Skip battle selection' }];
  legacy.goal.runtime = { sourceVersion: requiredRuleHash('changed-code') };
  assert.deepEqual(snapshotRequiredRuleSources(f.input, f.store()), before);
  assert(!JSON.stringify(before).includes('opening-only'));
  assert(!before.availableSources.some(source => source.kind === 'contract'));
  assert.equal(before.units.length, 6);
  assert.equal(new Set(before.units.map(unit => unit.id)).size, 6);
  assert.deepEqual(before.sourceCoverage[0].visualUnsubmittedSpans, [{ startSeconds: 0, endSeconds: 12 }]);
  assert.deepEqual(before.sourceCoverage[0].audioUnsubmittedSpans, [{ startSeconds: 0, endSeconds: 12 }]);
  assert.equal(before.sourceCoverage[0].semanticCoverage, 'not-certified');
  const changed = structuredClone(f.input); changed.references[0].ownerId = 'foreign';
  assert(snapshotRequiredRuleSources(changed, f.store()).gaps.length);
  changed.goal.sessionId = 'foreign';
  assert.throws(() => snapshotRequiredRuleSources(changed, f.store()), /规范Goal/u);
});

const faults: Array<[string, (d: any, packet: RequiredRuleSourcePacket) => void, string]> = [
  ['omitted rule source', d => { d.unitReview.splice(3, 1); }, 'SOURCE_UNIT_COVERAGE'],
  ['invented unit', d => { d.rules[0].unitIds = ['f'.repeat(64)]; }, 'UNIT_UNKNOWN'],
  ['invented implementation source', d => { d.rules[0].sourceRefs = [{ kind: 'contract', id: 'x' }]; }, 'INVALID_SCHEMA'],
  ['unbacked observed rule', d => { d.rules[0].classification = 'observed'; }, 'OBSERVATION_UNPROVEN'],
  ['silence from pixels', d => { d.rules[2].audio.obligation = 'explicitly-not-required'; }, 'AUDIO_EXEMPTION_UNPROVEN'],
  ['sound from pixels', d => { d.rules[2].audio.obligation = 'required-signal'; }, 'AUDIO_UNPROVEN'],
  ['rule mapped to wrong original unit', d => { d.unitReview[0].ruleIndices = [1]; }, 'RULE_UNIT_MAPPING'],
  ['lost uncertainty', d => { d.openQuestions = []; }, 'UNKNOWN_DROPPED'],
  ['claim complete despite source gaps', d => { d.status = 'extracted'; }, 'EXTRACTION_CONTRADICTED'],
  ['duplicate original disposition', d => { d.unitReview.push(d.unitReview[0]); }, 'SOURCE_UNIT_COVERAGE'],
  ['unit aliases hide duplication', d => { d.rules[0].unitIds.push('u1'); }, 'UNIT_DUPLICATE'],
];
for (const [name, mutate, code] of faults) test('rule protocol refuses ' + name, async t => {
  const f = await fixture(t), packet = snapshotRequiredRuleSources(f.input, f.store()), d = decision(packet);
  mutate(d, packet);
  assert.throws(() => parseRequiredRuleReply(reply(d), packet),
    error => error instanceof RequiredRuleProtocolError && error.code === code);
});
test('strict stop and no-tool boundaries preserve source-bound stable rule identities', async t => {
  const f = await fixture(t), packet = snapshotRequiredRuleSources(f.input, f.store()), d = decision(packet);
  for (const finish of ['length', 'tool_calls', 'cancelled'])
    assert.throws(() => parseRequiredRuleReply(reply(d, finish), packet), RequiredRuleProtocolError);
  const raw = reply(d), envelope = JSON.parse(raw.responseText);
  envelope.choices[0].message.tool_calls = [{ id: 'forbidden' }];
  assert.throws(() => parseRequiredRuleReply({ ...raw, responseText: JSON.stringify(envelope) }, packet),
    RequiredRuleProtocolError);
  const original = parseRequiredRuleReply(raw, packet);
  for (const rule of d.rules) rule.unitIds = rule.unitIds.map((id: string) =>
    'u' + (packet.units.findIndex(unit => unit.id === id) + 1));
  for (const row of d.unitReview) row.unitId = 'u' + (packet.units.findIndex(unit => unit.id === row.unitId) + 1);
  for (const row of d.openQuestions) row.unitIds = row.unitIds.map((id: string) =>
    'u' + (packet.units.findIndex(unit => unit.id === id) + 1));
  assert.deepEqual(parseRequiredRuleReply(reply(d), packet), original);
  assert(original.rules.some(rule => rule.title.includes('battle-stage')));
  assert.equal(original.requiredRuleCompleteness, 'not-certified');
  assert.equal(original.grantsAcceptance, false);
});

test('immutable request response parser result survive restart without replay and reauthenticate every page', async t => {
  const f = await fixture(t);
  let calls = 0;
  const invoke = async (request: Readonly<RequiredRuleExtractionRequest>) => {
    calls++; assert.equal(request.tools.length, 0);
    assert(request.messages[0].content.includes('输入不含实现合同'));
    assert(!request.messages[1].content.includes('functionalSlices'));
    return reply(decision(JSON.parse(request.messages[1].content)));
  };
  const service = new RequiredRuleInventoryService(f.host(invoke));
  const original = await service.extract(signal());
  assert.equal(original.status, 'partial'); assert.equal(original.applicability, 'current');
  assert.equal(calls, 1); assert.equal(f.store().list(requiredRuleRecordKinds[2], 'owner').length, 1);
  const originals = requiredRuleRecordKinds.map(kind => f.store().list(kind, 'owner'));
  for (const kind of requiredRuleRecordKinds) {
    const record = f.store().list<any>(kind, 'owner')[0];
    assert.throws(() => f.store().put(kind, 'owner', { ...record, altered: true }), /immutable/u);
    assert.throws(() => f.store().remove(kind, record.id, 'owner'), /immutable/u);
  }
  f.restart();
  const restarted = new RequiredRuleInventoryService(f.host(invoke));
  assert.deepEqual(await restarted.extract(signal()), original);
  let text = '', offset = 0, snapshot: string | undefined, pages = 0;
  for (;;) {
    const page = await restarted.page('owner', original.ref, signal(), offset, snapshot);
    assert(page.text.length <= 3000); text += page.text; pages++;
    snapshot = page.snapshot;
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  assert(pages > 1); assert.deepEqual(restoreRequiredRuleDisplay(JSON.parse(text)), original);
  await assert.rejects(restarted.page('owner', original.ref, signal(), 1, requiredRuleHash(original)), /原链.*变化/u);
  assert.equal(calls, 1);
  assert.deepEqual(requiredRuleRecordKinds.map(kind => f.store().list(kind, 'owner')), originals);
  await writeFile(join(f.root, 'source.bin'), 'same-path substituted source');
  const stale = await restarted.read('owner', original.ref, signal());
  assert.equal(stale.applicability, 'unknown'); assert.equal(stale.status, 'partial');
  await assert.rejects(restarted.page('owner', original.ref, signal(), offset, snapshot), /原链.*变化/u);
  assert.equal(calls, 1);
});

for (const failure of ['transport-unknown', 'truncated', 'malformed'] as const)
  test('preserves ' + failure + ' originals without automatic resubmission', async t => {
    const f = await fixture(t); let calls = 0;
    const invoke = async (request: Readonly<RequiredRuleExtractionRequest>) => {
      calls++;
      if (failure === 'transport-unknown') throw Error('unpaid reply lost');
      return failure === 'truncated' ? reply(decision(JSON.parse(request.messages[1].content)), 'length') : reply({});
    };
    const first = await new RequiredRuleInventoryService(f.host(invoke)).extract(signal());
    assert.equal(first.status, failure === 'transport-unknown' ? 'unknown' : 'invalid');
    const records = requiredRuleRecordKinds.map(kind => f.store().list(kind, 'owner'));
    f.restart();
    assert.deepEqual(await new RequiredRuleInventoryService(f.host(invoke)).extract(signal()), first);
    assert.deepEqual(requiredRuleRecordKinds.map(kind => f.store().list(kind, 'owner')), records);
    assert.equal(calls, 1);
  });

test('competing service sees original pending request and never invokes a duplicate effect', async t => {
  const f = await fixture(t); let calls = 0, resolve!: (value: ReturnType<typeof reply>) => void;
  let arrived!: () => void;
  const started = new Promise<void>(r => { arrived = r; });
  const invoke = async (request: Readonly<RequiredRuleExtractionRequest>) => {
    calls++; arrived();
    return new Promise<ReturnType<typeof reply>>(r => {
      resolve = () => r(reply(decision(JSON.parse(request.messages[1].content))));
    });
  };
  const firstService = new RequiredRuleInventoryService(f.host(invoke));
  const work = firstService.extract(signal()); await started;
  const competing = await new RequiredRuleInventoryService(f.host(invoke)).extract(signal());
  assert.equal(competing.status, 'unknown'); assert.equal(calls, 1);
  resolve(reply({}));
  const finished = await work;
  assert.equal(finished.status, 'partial');
  assert.deepEqual(await firstService.read('owner', finished.ref, signal()), finished);
});

test('authority stop after raw response retains originals but refuses current applicability', async t => {
  const f = await fixture(t);
  const service = new RequiredRuleInventoryService(f.host(async request => {
    f.setAllowed(false);
    return reply(decision(JSON.parse(request.messages[1].content)));
  }));
  const outcome = await service.extract(signal());
  assert.equal(outcome.status, 'partial'); assert.equal(outcome.applicability, 'unknown');
  assert(requiredRuleRecordKinds.every(kind => f.store().list(kind, 'owner').length === 1));
  await assert.rejects(service.extract(signal()), /authority denied/u);
  f.setAllowed(true);
  assert.equal((await service.read('owner', outcome.ref, signal())).applicability, 'current');
});
test('modified original response refuses cached inventory and never repairs its immutable chain', async t => {
  const f = await fixture(t), service = new RequiredRuleInventoryService(f.host());
  const outcome = await service.extract(signal());
  const response: any = f.store().get(requiredRuleRecordKinds[1], outcome.ref, 'owner');
  f.store().db.exec('DROP TRIGGER immutable_required_rule_inventory_update');
  f.store().put(requiredRuleRecordKinds[1], 'owner', { ...response, responseText: reply({}).responseText });
  await assert.rejects(service.read('owner', outcome.ref, signal()), /SHA/u);
});

test('reference change immediately before effect preserves the claim and makes no invocation', async t => {
  const f = await fixture(t), host = f.host();
  let loads = 0, calls = 0;
  const originalLoad = host.loadSources;
  host.loadSources = async s => {
    loads++;
    if (loads === 2) await writeFile(join(f.root, 'source.bin'), 'changed before effect');
    return originalLoad(s);
  };
  host.invoke = async request => { calls++; return reply(decision(JSON.parse(request.messages[1].content))); };
  const service = new RequiredRuleInventoryService(host), outcome = await service.extract(signal());
  assert.equal(outcome.status, 'unknown'); assert.equal(outcome.applicability, 'unknown');
  assert.equal(calls, 0);
  assert.equal(f.store().list(requiredRuleRecordKinds[0], 'owner').length, 1);
  assert.equal(f.store().list(requiredRuleRecordKinds[1], 'owner').length, 0);
  await writeFile(join(f.root, 'source.bin'), 'unpaid original source protocol fixture; no video inference');
  host.loadSources = originalLoad;
  assert.equal((await service.extract(signal())).status, 'unknown');
  assert.equal(calls, 0, 'A claimed unknown intent cannot be silently resubmitted after sources recover.');
});

test('local HTTP capture carries the complete original source packet and retains exact raw response', async t => {
  const f = await fixture(t);
  let requests = 0;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const parsed = JSON.parse(body) as RequiredRuleExtractionRequest;
    requests++;
    const packet = JSON.parse(parsed.messages[1].content);
    assert.equal(packet.units.length, 6);
    assert.equal(packet.selectedReferenceIds[0], f.input.selectedReferenceIds[0]);
    assert.equal(packet.sourceCoverage[0].visualSamples.length, 1);
    assert.deepEqual(packet.sourceCoverage[0].visualUnsubmittedSpans, [{ startSeconds: 0, endSeconds: 12 }]);
    assert.equal(packet.goal.objective, f.input.goal.objective);
    assert(!Object.hasOwn(packet, 'contract')); assert.deepEqual(parsed.tools, []);
    const raw = reply(decision(packet));
    await writeFile(join(f.root, 'original-http-request.json'), body);
    await writeFile(join(f.root, 'original-http-response.txt'), raw.responseText);
    response.writeHead(200, { 'content-type': 'application/json' }); response.end(raw.responseText);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const invoke = async (request: Readonly<RequiredRuleExtractionRequest>, s: AbortSignal) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/free-reference-rule-protocol`, {
      method: 'POST', body: JSON.stringify(request), signal: s,
      headers: { 'content-type': 'application/json' },
    });
    return { httpStatus: response.status, responseText: await response.text() };
  };
  const service = new RequiredRuleInventoryService(f.host(invoke));
  const outcome = await service.extract(signal());
  const saved: any = f.store().get(requiredRuleRecordKinds[0], outcome.ref, 'owner');
  assert.deepEqual(JSON.parse(await readFile(join(f.root, 'original-http-request.json'), 'utf8')), saved.request);
  const response: any = f.store().get(requiredRuleRecordKinds[1], outcome.ref, 'owner');
  assert.equal(await readFile(join(f.root, 'original-http-response.txt'), 'utf8'), response.responseText);
  assert.equal(outcome.originals.responseSha256, requiredRuleDigest(response.responseText));
  assert.equal(outcome.status, 'partial'); assert.equal(outcome.requiredRuleCompleteness, 'not-certified');
  assert.deepEqual(await service.extract(signal()), outcome); assert.equal(requests, 1);
});

async function mappingFixture(t: any) {
  const f = await fixture(t), inventory = new RequiredRuleInventoryService(f.host());
  const extracted = await inventory.extract(signal());
  const state = { field: 'hp', op: 'eq', value: 6 };
  const contract = { observedFacts: ['Free host protocol fixture, not original-game acceptance.'], entry: 'index.html',
    modules: { main: { path: 'index.html', owner: 'main' } },
    functionalSlices: [{ id: 'opening-only', title: 'Implementation declares opening only', engine: 'web',
      moduleIds: ['main'], eventIds: [], integrationPaths: ['index.html'], initialConditions: [state],
      playerInputs: [{ id: 'select', actionId: 'select', operation: 'CLICK', intent: 'Choose', when: [state] }],
      checks: [
        { id: 'state', kind: 'behavior', inputIds: ['select'], expectation: 'State', assertion: state,
          expectedEvidence: 'original-state-observation' },
        { id: 'pixels', kind: 'render', inputIds: ['select'], expectation: 'Pixels', when: [state],
          captureTargetId: 'selected', expectedEvidence: 'original-rendered-pixels' },
        { id: 'pcm', kind: 'audio', inputIds: ['select'], expectation: 'PCM', when: [state],
          expectedSignal: 'audible', expectedEvidence: 'original-pcm' },
      ], unknowns: ['Semantic effects remain unverified.'] }],
  };
  const text = JSON.stringify(contract), parsed = parseFrozenGameContract(text, f.input.goal.objective, 'web');
  const files = [{ path: 'docs/game-contract.json', sha256: requiredRuleDigest(text), bytes: Buffer.byteLength(text) }];
  const fileHash = requiredRuleDigest(JSON.stringify(files));
  const binding = { ownerId: 'owner', projectId: f.input.projectId, sessionId: f.input.sessionId,
    orchestrationId: 'actual-free-dispatch', goalId: f.input.goal.id, goalContractHash: f.input.goal.contractHash!,
    contractSha256: requiredRuleDigest(text), originalSourceSha256: fileHash };
  installGameFunctionalSliceContractRecords(f.store());
  const pointer = freezeGameFunctionalSliceContract(f.store(), { ...binding, contractText: text,
    engine: 'web', entry: parsed.entry, roles: parsed.plan.roles, mainPaths: parsed.mainPaths,
    snapshot: { files, sha256: fileHash, totalBytes: files[0].bytes, excluded: [], excludedCount: 0 } })!;
  let currentText = text;
  const service = new RequiredRuleMappingService({ store: f.store(), inventory,
    loadContract: async () => ({ owner: 'owner', pointer, contractText: currentText, binding }) });
  const checks = ['state', 'pixels', 'pcm'].map(checkId => ({ sliceId: 'opening-only', checkId }));
  return { ...f, extracted, service, checks, setText: (value: string) => { currentText = value; } };
}
test('narrow declared implementation cannot shrink the independently required rule inventory', async t => {
  const f = await mappingFixture(t), rules = f.extracted.inventory!.rules;
  const mapping = await f.service.freeze('owner', f.extracted.ref,
    [{ ruleId: rules[0].id, reason: 'Main supplied only one rule.', checks: f.checks }], signal());
  assert.equal(mapping.rows.length, rules.length);
  assert.equal(mapping.structuralCoverage, 'partial');
  assert(mapping.rows.some(row => row.rule.title.includes('battle-stage') && row.structuralStatus === 'unmapped'));
  assert.deepEqual(mapping.originalOpenQuestions, f.extracted.inventory!.openQuestions);
  assert.equal(mapping.semanticCoverage, 'unknown'); assert.equal(mapping.grantsAcceptance, false);
  assert.deepEqual((await f.service.read('owner', mapping.id, signal())).rows, mapping.rows);
  assert.throws(() => f.store().put(REQUIRED_RULE_MAPPING_KIND, 'owner', { ...mapping, rows: [] }), /immutable/u);
  let text = '', offset = 0, snapshot: string | undefined;
  for (;;) {
    const page = await f.service.page('owner', mapping.id, signal(), offset, snapshot);
    text += page.text; snapshot = page.snapshot;
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  assert.deepEqual(restoreRequiredRuleDisplay(JSON.parse(text)), mapping);
  await assert.rejects(f.service.page('owner', mapping.id, signal(), 1, mapping.sha256), /原清单变化/u);
  f.setText('{"substituted":true}');
  await assert.rejects(f.service.read('owner', mapping.id, signal()), /合同字节/u);
});
test('mapping validates all original check IDs and shared checks do not mint semantic coverage', async t => {
  const f = await mappingFixture(t), rules = f.extracted.inventory!.rules;
  for (const raw of [
    [{ ruleId: 'f'.repeat(64), reason: 'invented', checks: [] }],
    [{ ruleId: rules[0].id, reason: 'invented', checks: [{ sliceId: 'foreign', checkId: 'state' }] }],
    [{ ruleId: rules[0].id, reason: 'invented', checks: [{ sliceId: 'opening-only', checkId: 'foreign' }] }],
  ]) await assert.rejects(f.service.freeze('owner', f.extracted.ref, raw, signal()), /规则|切片|检查/u);
  const mapped = await f.service.freeze('owner', f.extracted.ref, rules.map(rule => ({
    ruleId: rule.id, reason: 'Explicit shared original check mapping; semantic match not established.', checks: f.checks,
  })), signal());
  assert.equal(mapped.structuralCoverage, 'mapped');
  assert(mapped.rows.every(row => row.semanticCoverage === 'unknown'));
  assert.equal(mapped.requiredRuleCompleteness, 'not-certified');
  assert.equal(mapped.wholeGameVerified, false);
});
