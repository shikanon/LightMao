import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal } from '../packages/shared/types.ts';
import { requiredRuleHash, requiredRuleDigest, snapshotRequiredRuleSources } from '../apps/agent/game-required-rule-source.ts';
import { RequiredRuleInventoryService } from '../apps/agent/game-required-rule-inventory.ts';
import { RequiredRuleMappingService } from '../apps/agent/game-required-rule-mapping.ts';
import { parseRequiredRuleReview, RequiredRuleReviewProtocolError } from '../apps/agent/game-required-rule-review-protocol.ts';
import { restoreRequiredRuleReviewContext } from '../apps/agent/game-required-rule-review-context.ts';
import { finalModelRequestBudget } from '../apps/agent/model-request-budget.ts';
import {
  RequiredRuleReviewService, requiredRuleReviewKinds, requiredRuleReviewRequest,
  snapshotRequiredRuleReview, type RequiredRuleReviewHost, type RequiredRuleReviewSnapshot,
  type RequiredRuleReviewSources,
} from '../apps/agent/game-required-rule-review.ts';

// Explicit native-original-backed host protocol controls. The retained original
// Child fixture has independently audited real source/input/JPEG/PNG/WAV bytes.
// Requirement extraction and review are authored substitutes, not inference.
// This does not test SDK delivery or production model capacity.
const originalRoot = process.env.LIGHTMAO_REQUIRED_RULE_RUNTIME_ORIGINAL;
const cases = ['full-http', 'all-128-rules', 'omitted-rule', 'invented-evidence',
  'declared-state-only', 'missing-audio-citation', 'lost-unknown', 'truncated',
  'tool-reply', 'unknown-no-retry', 'concurrent-no-retry', 'source-before-submit',
  'source-after-response', 'user-stop', 'original-chain-corruption',
  'source-byte-drift', 'missing-input-occurrence', 'missing-image', 'missing-audio'] as const;
const s = () => new AbortController().signal;
const wrapped = (content: unknown, finish = 'stop') => ({
  httpStatus: 200, responseText: JSON.stringify({ choices: [{
    finish_reason: finish, message: { role: 'assistant', content: JSON.stringify(content) },
  }] }),
});
function authoredReview(snapshot: RequiredRuleReviewSnapshot) {
  return {
    summary: 'Explicit free protocol substitute; no actual rule semantics or fidelity measured.',
    rules: snapshot.inventory.inventory!.rules.map(rule => ({
      ruleId: rule.id, status: 'supported',
      initialConditions: 'Inspect the original initial declared state together with real pixels.',
      input: 'Both original trusted attacks are retained, including their complete before/after state.',
      transition: 'This is an authored decision for a host protocol control only.',
      visible: 'The actual original native pixels are supplied as image parts.',
      audio: 'The complete saved original WAV is supplied as an audio part.',
      lifecycle: 'No claim of complete gameplay lifecycle.',
      evidenceIds: snapshot.evidenceRegistry.filter(row => ['source', 'input', 'image', 'audio'].includes(row.kind))
        .map(row => row.key), uncertainty: [],
    })),
    unknowns: snapshot.unknownRegistry.map(row => ({ key: row.key, disposition: 'unresolved',
      reason: 'Preserve the full original unknown; no completeness or acceptance is granted.' })),
  };
}
for (const scenario of cases) test('independent whole-rule original review: ' + scenario, {
  skip: !originalRoot ? 'Requires explicitly selected, previously audited native Child originals' : false,
  timeout: 10000,
}, async t => {
  const root = await realpath(await mkdtemp('/tmp/lm-required-rule-review-'));
  const original = JSON.parse(await readFile(join(originalRoot!, 'evidence.private.json'), 'utf8'));
  assert.equal(original.scenario, 'child-complete'); assert.equal(original.passed, true);
  assert.equal(original.paidCalls, 0);
  const runtime = structuredClone(original.packet), contract = runtime.hostContext.slices[0].record;
  const sourcePath = join(root, 'native-packet.private.json');
  await writeFile(sourcePath, JSON.stringify(runtime), { flag: 'wx', mode: 0o600 });
  const files = ['apps/agent/game-required-rule-review.ts', 'apps/agent/game-required-rule-review-protocol.ts',
    'apps/agent/game-required-rule-review-context.ts', 'apps/agent/model-request-budget.ts',
    'packages/shared/model-budget.ts', 'tests/game-required-rule-review.test.ts',
    'scripts/audit-required-rule-review.mts', 'scripts/required-rule-review-context-audit.mts'];
  const identities = await Promise.all(files.map(async path => {
    const bytes = await readFile(resolve(path)); return { path, bytes: bytes.length,
      sha256: requiredRuleDigest(bytes.toString('utf8')) };
  }));
  let store = new Store(join(root, 'local.sqlite'));
  store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
    .run(contract.protocol, contract.id, original.owner, JSON.stringify(contract));
  const normative = runtime.hostContext.lineage.current;
  const goal = { ...normative, id: normative.goalId, contractHash: normative.sha256,
    status: 'active', sessionId: contract.sessionId, projectId: contract.projectId } as unknown as AgentGoal;
  const sourceInput = { owner: original.owner, projectId: contract.projectId, sessionId: contract.sessionId,
    goal, selectedReferenceIds: [], references: [], perceptions: [] };
  const sources = snapshotRequiredRuleSources(sourceInput, store);
  const count = scenario === 'all-128-rules' ? 128 : 2;
  const inventoryService = new RequiredRuleInventoryService({
    store, assertAuthority: async signal => { signal.throwIfAborted(); },
    loadSources: async () => structuredClone(sourceInput),
    invoke: async () => wrapped({ status: 'partial', summary: 'Authored source-only requirements; reference absent.',
      rules: Array.from({ length: count }, (_, index) => ({
        unitIds: [sources.units[0].id], classification: 'constraint',
        title: 'Authored original-byte protocol requirement ' + index,
        initialConditions: ['Original authored start'], inputIntent: 'Retain every actual original command occurrence.',
        expectedTransition: 'Retain all original data for independently sourced protocol row ' + index,
        visibleEffects: ['Retain actual original pixels'], audio: {
          obligation: 'required-signal', expectation: 'Retain the actual original saved WAV and PCM.' },
        lifecycle: ['input'], uncertainties: [],
      })),
      unitReview: [{ unitId: sources.units[0].id, disposition: 'rules',
        ruleIndices: Array.from({ length: count }, (_, index) => index),
        reason: 'Authored source-only rows, not recording semantics.' }],
      openQuestions: [],
    }),
  });
  const inventory = await inventoryService.extract(s());
  assert.equal(inventory.status, 'partial'); assert.equal(inventory.applicability, 'current');
  const mappingService = new RequiredRuleMappingService({ store, inventory: inventoryService,
    loadContract: async () => ({ owner: original.owner, pointer: { ref: contract.id, sha256: contract.sha256 },
      contractText: runtime.hostContext.contractText, binding: contract }) });
  const mapping = await mappingService.freeze(original.owner, inventory.ref,
    inventory.inventory!.rules.map(rule => ({ ruleId: rule.id, reason: 'Explicit full protocol mapping.',
      checks: contract.definitions.slices[0].declaration.checks.map((check: any) => ({
        sliceId: 'two-attacks', checkId: check.id,
      })) })), s());
  const selection = { mappingRef: mapping.id, playtestIds: [runtime.playtestId] };
  const evidence: RequiredRuleReviewSources = { sources, inventory, mapping, runtimes: [runtime] };
  const pristine = snapshotRequiredRuleReview(evidence, selection);
  const requests: any[] = [], wires: any[] = [];
  const budgets: ReturnType<typeof finalModelRequestBudget>[] = [];
  let loads = 0, invokes = 0, allowed = true, passed = false, outcome: any, diagnostic: any;
  const provider = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    const input = JSON.parse(body), snapshot = restoreRequiredRuleReviewContext(input.messages[1].content);
    const reply = wrapped(authoredReview(snapshot));
    wires.push({ path: request.url, body, bodySha256: requiredRuleDigest(body), ...reply,
      responseSha256: requiredRuleDigest(reply.responseText) });
    response.writeHead(reply.httpStatus, { 'content-type': 'application/json' }).end(reply.responseText);
  });
  t.after(async () => {
    const rows = store.db.prepare("SELECT kind,id,owner,data FROM records WHERE kind LIKE 'required-rule-%' ORDER BY kind,id").all();
    store.close(); provider.closeAllConnections();
    await new Promise<void>(done => provider.close(() => done()));
    const finalIdentities = await Promise.all(files.map(async path => {
      const bytes = await readFile(resolve(path)); return { path, bytes: bytes.length,
        sha256: requiredRuleDigest(bytes.toString('utf8')) };
    }));
    await writeFile(join(root, 'evidence.private.json'), JSON.stringify({
      protocol: 'required-rule-review-control-v1', root, scenario, originalRoot, nativePacketSha256: requiredRuleHash(original.packet),
      selection, pristine, outcome, diagnostic, invokes, loads, requests, budgets, wires, rows, identities, finalIdentities,
      passed, paidCalls: 0, sdkValidated: false, realModelDecisions: 'unverified',
      productionCapacityValidated: false, grantsAcceptance: false, wholeGameVerified: false,
    }), { flag: 'wx', mode: 0o600 });
    t.diagnostic('Required-rule review originals: ' + root);
  });
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
  const host: RequiredRuleReviewHost = {
    store,
    assertAuthority: async signal => { signal.throwIfAborted(); assert(allowed, 'user stopped'); },
    loadSources: async () => {
      loads++;
      const actual = JSON.parse(await readFile(sourcePath, 'utf8'));
      assert.equal(requiredRuleHash(actual), requiredRuleHash(runtime));
      const value = structuredClone(evidence);
      if (scenario === 'source-before-submit' && loads > 1 ||
        scenario === 'source-after-response' && invokes > 0) value.sources.goal.objective += ' changed';
      return value;
    },
    invoke: async (request, signal) => {
      const budget = finalModelRequestBudget(request, { id: 'doubao-seed-evolving',
        provider: 'lightmao:doubao-seed-evolving', api: 'openai-completions',
        contextWindow: 1_024_000, maxTokens: 8192 });
      assert.equal(budget.outputTokens, 8192); budgets.push(budget);
      invokes++; requests.push(structuredClone(request));
      assert.equal(store.list(requiredRuleReviewKinds[0], original.owner).length, 1, 'Persist before effect');
      if (scenario === 'unknown-no-retry') throw Error('transport lost after request claim');
      const snapshot = restoreRequiredRuleReviewContext(request.messages[1].content);
      if (scenario === 'full-http') {
        const response = await fetch('http://127.0.0.1:' + (provider.address() as any).port + '/api/v1/chat/completions',
          { method: 'POST', body: JSON.stringify(request), signal });
        return { httpStatus: response.status, responseText: await response.text() };
      }
      const decision = authoredReview(snapshot);
      if (scenario === 'omitted-rule') decision.rules.pop();
      if (scenario === 'invented-evidence') decision.rules[0].evidenceIds.push('e999999');
      if (scenario === 'declared-state-only') decision.rules[0].evidenceIds = snapshot.evidenceRegistry
        .filter((row: any) => row.kind === 'state').map((row: any) => row.key);
      if (scenario === 'missing-audio-citation') decision.rules[0].evidenceIds = snapshot.evidenceRegistry
        .filter((row: any) => row.kind !== 'audio').map((row: any) => row.key);
      if (scenario === 'lost-unknown') decision.unknowns.pop();
      const reply = wrapped(decision, scenario === 'truncated' ? 'length' : 'stop');
      if (scenario === 'tool-reply') {
        const body = JSON.parse(reply.responseText);
        body.choices[0].message.tool_calls = [{ type: 'function' }]; reply.responseText = JSON.stringify(body);
      }
      return reply;
    },
  };
  const service = new RequiredRuleReviewService(host);
  if (['source-byte-drift', 'missing-input-occurrence', 'missing-image', 'missing-audio'].includes(scenario)) {
    const value = structuredClone(evidence);
    if (scenario === 'source-byte-drift') value.runtimes[0].source.files[0].data = 'eA==';
    if (scenario === 'missing-input-occurrence') value.runtimes[0].inputs.transitions.pop();
    if (scenario === 'missing-image') value.runtimes[0].captures.pop();
    if (scenario === 'missing-audio') value.runtimes[0].audio.pop();
    assert.throws(() => snapshotRequiredRuleReview(value, selection));
    assert.equal(invokes, 0); diagnostic = 'incomplete-or-damaged-original-refused'; passed = true; return;
  }
  if (scenario === 'user-stop') {
    allowed = false; await assert.rejects(service.review(selection, s()), /user stopped/u);
    assert.equal(invokes, 0); assert.equal(store.list(requiredRuleReviewKinds[0], original.owner).length, 0);
    diagnostic = 'authority-refused-before-request'; passed = true; return;
  }
  if (scenario === 'concurrent-no-retry') {
    const outcomes = await Promise.all([service.review(selection, s()), service.review(selection, s())]);
    assert.equal(invokes, 1); outcome = outcomes.find(value => value.status === 'reviewed');
    assert(outcome);
  } else outcome = await service.review(selection, s());
  assert.equal(outcome.grantsAcceptance, false); assert.equal(outcome.wholeGameVerified, false);
  assert.equal(outcome.coreLoop, 'unverified');
  const errors: Record<string, string> = { 'omitted-rule': 'RULE_COVERAGE', 'invented-evidence': 'EVIDENCE_UNKNOWN',
    'declared-state-only': 'EVIDENCE_INSUFFICIENT', 'missing-audio-citation': 'EVIDENCE_INSUFFICIENT',
    'lost-unknown': 'UNKNOWN_COVERAGE', truncated: 'TRUNCATED_OUTPUT', 'tool-reply': 'INCOMPLETE_ENVELOPE' };
  if (errors[scenario]) {
    assert.equal(outcome.status, 'invalid');
    const result = store.get<any>(requiredRuleReviewKinds[3], outcome.ref, original.owner);
    assert.equal(result.interpretation.diagnosticCode, errors[scenario]);
    diagnostic = errors[scenario];
  } else if (scenario === 'source-before-submit' || scenario === 'unknown-no-retry') {
    assert.equal(outcome.status, 'unknown'); assert.equal(invokes, scenario === 'source-before-submit' ? 0 : 1);
  } else {
    assert.equal(outcome.status, 'reviewed');
    assert.equal(outcome.decision.rules.length, count);
    assert.equal(outcome.decision.unknowns.length, pristine.unknownRegistry.length);
    assert.equal(outcome.decision.requiredRuleCompleteness, 'not-certified');
  }
  if (scenario === 'source-before-submit' || scenario === 'source-after-response')
    assert.equal(outcome.applicability, 'unknown');
  if (scenario === 'full-http' || scenario === 'all-128-rules') {
    const request = requests[0], content = request.messages[1].content;
    assert.equal(content.filter((part: any) => part.type === 'image_url').length,
      new Set([...runtime.captures.map((capture: any) => capture.content.data), runtime.finalPixels.content.data]).size);
    assert.equal(content.filter((part: any) => part.type === 'input_audio').length, runtime.audio.length);
    const restored = restoreRequiredRuleReviewContext(content);
    assert.equal(restored.runtimes[0].inputs.transitions.length, 2);
    assert.deepEqual(restored, JSON.parse(JSON.stringify(pristine)));
    assert.deepEqual(request, requiredRuleReviewRequest(pristine));
    assert.throws(() => store.db.prepare("DELETE FROM records WHERE kind=?").run(requiredRuleReviewKinds[0]), /immutable/u);
  }
  if (scenario === 'original-chain-corruption') {
    store.db.exec('DROP TRIGGER immutable_required_rule_review_update');
    const result = store.get<any>(requiredRuleReviewKinds[3], outcome.ref, original.owner);
    store.db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?')
      .run(JSON.stringify({ ...result, interpretation: { status: 'reviewed', decision: {} } }),
        requiredRuleReviewKinds[3], outcome.ref);
    await assert.rejects(service.read(original.owner, outcome.ref, s()), /SHA/u);
    diagnostic = 'original-result-corruption-refused'; passed = true; return;
  }
  if (scenario === 'unknown-no-retry') {
    store.close(); store = new Store(join(root, 'local.sqlite'));
    host.store = store;
    const restarted = new RequiredRuleReviewService(host);
    const repeat = await restarted.review(selection, s()); assert.equal(repeat.status, 'unknown'); assert.equal(invokes, 1);
  } else if (!scenario.startsWith('source-')) {
    const repeat = await service.review(selection, s());
    assert.equal(repeat.ref, outcome.ref); assert.equal(invokes, 1);
  }
  // Parser claims remain explicitly separate from actual semantic correctness.
  if (scenario === 'declared-state-only')
    assert.throws(() => parseRequiredRuleReview(wrapped({ ...authoredReview(pristine), rules: [] }), pristine),
      (error: unknown) => error instanceof RequiredRuleReviewProtocolError && error.code === 'RULE_COVERAGE');
  passed = true;
});
