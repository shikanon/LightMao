import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { requiredRuleDigest, requiredRuleHash } from '../apps/agent/game-required-rule-source.ts';
import {
  RequiredRuleReviewService, requiredRuleReviewRequest, requiredRuleReviewKinds,
  type RequiredRuleReviewSnapshot,
} from '../apps/agent/game-required-rule-review.ts';
import {
  parseRequiredRuleReview, RequiredRuleReviewProtocolError, LEGACY_REQUIRED_RULE_REVIEW_PARSER,
} from '../apps/agent/game-required-rule-review-protocol.ts';
import { requiredRuleReplyDescriptor } from '../apps/agent/game-required-rule-review-reply.ts';
import { restoreRequiredRuleReviewContext } from '../apps/agent/game-required-rule-review-context.ts';
import { compactAuthoredRuleReply } from './required-rule-compact-reply.ts';
import { finalModelRequestBudget } from '../apps/agent/model-request-budget.ts';

// Free protocol controls from explicitly selected, already audited full
// native-byte originals. No SDK, tokenizer, semantic reasoning or paid model.
const originals = process.env.LIGHTMAO_REQUIRED_RULE_REPLY_ORIGINALS?.split(':');
const scenarios = ['two-rules', 'all-128-rules', 'distinct-rule-analyses', 'all-8192-unknowns',
  'distinct-unknown-reasons', 'exact-shared-text', 'duplicate-rule', 'missing-rule',
  'invented-alias', 'missing-text', 'recursive-text', 'duplicate-text', 'unused-text',
  'missing-evidence-set', 'invented-evidence', 'lost-unknown', 'overlap-unknown',
  'reversed-unknown', 'outside-scope-group', 'individual-outside-scope',
  'tool-text', 'truncated', 'concurrent-no-retry', 'transport-no-retry',
  'legacy-flat-read', 'legacy-context-read', 'alias-table-drift',
  'inline-two-rules', 'inline-all-128-rules', 'mixed-distinct-rule-analyses', 'inline-invented-evidence'] as const;
const signal = () => new AbortController().signal;
const wrap = (reply: unknown, finish = 'stop') => ({ httpStatus: 200,
  responseText: JSON.stringify({ choices: [{ finish_reason: finish,
    message: { role: 'assistant', content: JSON.stringify(reply) } }] }) });

for (const scenario of scenarios) test('complete compact rule reply: ' + scenario, {
  skip: originals?.length !== 2 ? 'Requires two explicitly selected audited original review roots' : false,
  timeout: 10000,
}, async t => {
  const root = await realpath(await mkdtemp('/tmp/lm-required-rule-reply-'));
  const large = ['all-128-rules', 'distinct-rule-analyses', 'all-8192-unknowns',
    'inline-all-128-rules', 'mixed-distinct-rule-analyses'].includes(scenario);
  const representation = scenario.startsWith('inline-') ? 'inline' :
    scenario.startsWith('mixed-') ? 'mixed' : 'dictionary';
  const origin = scenario === 'legacy-context-read' ? process.env.LIGHTMAO_REQUIRED_RULE_REPLY_CONTEXT_ORIGINAL!
    : originals![large ? 1 : 0];
  assert(origin, 'Explicit retained context-v1 original is required');
  const parentRaw = await readFile(join(origin, 'evidence.private.json'), 'utf8');
  const parent = JSON.parse(parentRaw);
  assert.equal(parent.passed, true); assert.equal(parent.paidCalls, 0);
  const snapshot: RequiredRuleReviewSnapshot = structuredClone(parent.pristine);
  if (scenario === 'all-8192-unknowns') snapshot.unknownRegistry = Array.from({ length: 8192 }, (_, index) => ({
    key: 'q' + (index + 1), origin: 'explicit-artificial-output-boundary',
    original: { index, text: 'Distinct original unverified boundary occurrence ' + index },
  }));
  const files = ['apps/agent/game-required-rule-review-reply.ts', 'apps/agent/game-required-rule-review-protocol.ts',
    'apps/agent/game-required-rule-review.ts', 'apps/agent/game-required-rule-review-context.ts',
    'tests/game-required-rule-review-reply.test.ts', 'tests/required-rule-compact-reply.ts',
    'scripts/audit-required-rule-review-reply.mts', 'scripts/required-rule-review-reply-audit.mts'];
  const identitiesOf = () => Promise.all(files.map(async path => {
    const bytes = await readFile(resolve(path)); return { path, bytes: bytes.length,
      sha256: requiredRuleDigest(bytes.toString('utf8')) };
  }));
  const identities = await identitiesOf(), store = new Store(join(root, 'local.sqlite'));
  const original = {
    summary: 'Free original-byte transport fixture; no semantic fidelity conclusion.',
    rules: snapshot.inventory.inventory!.rules.map((rule, index) => ({
      ruleId: rule.id, status: 'unknown',
      initialConditions: 'Complete original initial condition retained.',
      input: 'All actual native input occurrences retained.',
      transition: 'Native fixture transition semantics remain unverified.',
      visible: 'All original saved native pixels retained.',
      audio: 'All original WAV and PCM bytes retained.',
      lifecycle: 'Complete gameplay lifecycle unverified.',
      evidenceIds: snapshot.evidenceRegistry.filter(row => row.kind !== 'state').map(row => row.key),
      uncertainty: ['Authored reply cannot establish actual rule semantics.'],
      ...(['distinct-rule-analyses', 'mixed-distinct-rule-analyses'].includes(scenario) ? Object.fromEntries(
        ['initialConditions', 'input', 'transition', 'visible', 'audio', 'lifecycle'].map(field =>
          [field, 'Rule ' + (index + 1) + ' ' + field + ': native evidence retained; semantics unknown.'])) : {}),
    })),
    unknowns: snapshot.unknownRegistry.map((row, index) => ({
      key: row.key, disposition: 'unresolved',
      reason: scenario === 'distinct-unknown-reasons' ? 'Occurrence ' + index + ': ' + JSON.stringify(row.original).slice(0, 1000) +
        ' remains unverified in these bounded native observations.' : 'This original unknown remains unresolved; no completeness is certified.',
    })),
  };
  if (scenario === 'exact-shared-text') original.rules[0].visible = '  原文字保留空白、换行与$lmRef同名文字。\n';
  if (scenario === 'individual-outside-scope') {
    original.unknowns[0].disposition = 'outside-bounded-rule-scope';
    original.unknowns[0].reason = 'Explicit authored single-item protocol decision: the missing full reference recording ' +
      'does not establish or refute retention of the selected native fixture bytes; reference fidelity remains unknown.';
  }
  const compact: any = compactAuthoredRuleReply(snapshot, original, representation);
  let wire: any, budget: any, budgetFailure: any, raw: any, outcome: any, decision: any, diagnostic: any, passed = false, invokes = 0;
  t.after(async () => {
    const rows = store.db.prepare("SELECT kind,id,owner,data FROM records WHERE kind LIKE 'required-rule-%' ORDER BY kind,id").all();
    store.close();
    await writeFile(join(root, 'evidence.private.json'), JSON.stringify({
      protocol: 'required-rule-review-reply-control-v1', root, scenario, origin, representation,
      originSha256: requiredRuleDigest(parentRaw), snapshot, original, compact, wire, budget, budgetFailure, raw, outcome,
      decision, diagnostic, invokes, rows, passed, identities, finalIdentities: await identitiesOf(),
      sizes: { legacyReplyUtf8: Buffer.byteLength(JSON.stringify(original)),
        compactReplyUtf8: Buffer.byteLength(JSON.stringify(compact)) },
      paidCalls: 0, sdkValidated: false, preciseOutputTokenizer: false, realModelDecisions: 'unverified',
      productionCapacityValidated: false, grantsAcceptance: false, wholeGameVerified: false,
    }), { flag: 'wx', mode: 0o600 });
    t.diagnostic('Required-rule reply originals: ' + root);
  });
  if (scenario === 'legacy-flat-read' || scenario === 'legacy-context-read') {
    const request = parent.rows.find((row: any) => row.kind === requiredRuleReviewKinds[0]);
    const saved = JSON.parse(request.data);
    assert.equal(!!JSON.parse(saved.request.messages[1].content[0].text).dictionary, scenario === 'legacy-context-read');
    for (const row of parent.rows) store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
      .run(row.kind, row.id, row.owner, row.data);
    const service = new RequiredRuleReviewService({ store, assertAuthority: async s => s.throwIfAborted(),
      loadSources: async () => structuredClone(snapshot),
      invoke: async () => { invokes++; throw Error('Legacy original must not resubmit'); } });
    outcome = await service.read(request.owner, request.id, signal());
    assert.equal(outcome.status, 'reviewed'); assert.equal(outcome.applicability, 'current');
    assert.equal(outcome.decision!.protocol, LEGACY_REQUIRED_RULE_REVIEW_PARSER);
    const repeat = await service.review(snapshot.selection, signal());
    assert.deepEqual(repeat, outcome); assert.equal(invokes, 0); passed = true; return;
  }
  wire = requiredRuleReviewRequest(snapshot);
  assert.deepEqual(JSON.parse(wire.messages[1].content[0].text).reply, requiredRuleReplyDescriptor(snapshot));
  assert.deepEqual(restoreRequiredRuleReviewContext(wire.messages[1].content), JSON.parse(JSON.stringify(snapshot)));
  try {
    budget = finalModelRequestBudget(wire, { id: 'doubao-seed-evolving', provider: 'lightmao:doubao-seed-evolving',
      api: 'openai-completions', contextWindow: 1_024_000, maxTokens: 8192 });
  } catch (error: any) {
    assert.equal(scenario, 'all-8192-unknowns'); assert.equal(error.code, 'CONTEXT_INPUT_TOO_LARGE');
    assert.equal(error.submission, 'not_started'); assert.equal(error.noAutomaticRetry, true);
    budgetFailure = { code: error.code, submission: error.submission,
      noAutomaticRetry: error.noAutomaticRetry, contextBudget: error.contextBudget };
  }
  // Artificial 8192 distinct unknowns may exceed the original input guard.
  if (scenario !== 'all-8192-unknowns') assert.equal(budget.outputTokens, 8192);
  else { assert(budgetFailure); assert.equal(invokes, 0); }
  const expectedErrors: Partial<Record<typeof scenario, string>> = {
    'duplicate-rule': 'RULE_COVERAGE', 'missing-rule': 'RULE_COVERAGE', 'invented-alias': 'RULE_COVERAGE',
    'missing-text': 'REPRESENTATION_REFERENCE', 'recursive-text': 'INVALID_SCHEMA',
    'duplicate-text': 'REPRESENTATION_DUPLICATE', 'unused-text': 'REPRESENTATION_UNUSED',
    'missing-evidence-set': 'REPRESENTATION_REFERENCE', 'invented-evidence': 'EVIDENCE_UNKNOWN',
    'lost-unknown': 'UNKNOWN_COVERAGE', 'overlap-unknown': 'UNKNOWN_COVERAGE',
    'reversed-unknown': 'UNKNOWN_COVERAGE', 'outside-scope-group': 'INVALID_SCHEMA',
    'tool-text': 'TOOL_MARKUP', truncated: 'TRUNCATED_OUTPUT',
    'inline-invented-evidence': 'EVIDENCE_UNKNOWN',
  };
  if (scenario === 'duplicate-rule') compact.rules[1][0] = compact.rules[0][0];
  if (scenario === 'missing-rule') compact.rules.pop();
  if (scenario === 'invented-alias') compact.rules[0][0] = 128;
  if (scenario === 'missing-text') compact.rules[0][2] = 8191;
  if (scenario === 'recursive-text') compact.texts[0] = { ref: 0 };
  if (scenario === 'duplicate-text') compact.texts.push(compact.texts[0]);
  if (scenario === 'unused-text') compact.texts.push('Unused authored original text.');
  if (scenario === 'missing-evidence-set') compact.rules[0][8] = 8191;
  if (scenario === 'invented-evidence') compact.evidenceSets[0].push('e999999');
  if (scenario === 'inline-invented-evidence') compact.rules[0][8].push('e999999');
  if (scenario === 'lost-unknown') compact.unknowns[0][0][0][1]--;
  if (scenario === 'overlap-unknown') compact.unknowns.push(compact.unknowns[0]);
  if (scenario === 'reversed-unknown') compact.unknowns[0][0] = [[2, 1]];
  if (scenario === 'outside-scope-group') compact.unknowns[0][1] = 'outside-bounded-rule-scope';
  if (scenario === 'tool-text') compact.texts[0] = '<tool_call>run</tool_call>';
  raw = wrap(compact, scenario === 'truncated' ? 'length' : 'stop');
  if (['concurrent-no-retry', 'transport-no-retry', 'alias-table-drift'].includes(scenario)) {
    const service = new RequiredRuleReviewService({ store, assertAuthority: async s => s.throwIfAborted(),
      loadSources: async () => structuredClone(snapshot), invoke: async () => {
        invokes++; if (scenario === 'transport-no-retry') throw Error('Transport effect unknown');
        return raw;
      } });
    const results = await Promise.all([service.review(snapshot.selection, signal()), service.review(snapshot.selection, signal())]);
    assert.equal(invokes, 1);
    outcome = results.find(row => row.status === 'reviewed') ?? results[0];
    if (scenario === 'alias-table-drift') {
      store.db.exec('DROP TRIGGER immutable_required_rule_review_update');
      const request = store.get<any>(requiredRuleReviewKinds[0], outcome.ref, snapshot.sources.ownerId);
      const first = request.request.messages[1].content[0], packet = JSON.parse(first.text);
      packet.reply.rules[0].ruleId = packet.reply.rules[1].ruleId; first.text = JSON.stringify(packet);
      const { sha256, ...body } = request;
      store.db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?')
        .run(JSON.stringify({ ...body, sha256: requiredRuleHash(body) }), requiredRuleReviewKinds[0], outcome.ref);
      await assert.rejects(service.read(snapshot.sources.ownerId, outcome.ref, signal()), /原审阅请求/u);
      diagnostic = 'authenticated-alias-table-drift-refused';
    } else {
      const repeat = await new RequiredRuleReviewService({ store, assertAuthority: async s => s.throwIfAborted(),
        loadSources: async () => structuredClone(snapshot), invoke: async () => { invokes++; throw Error('Do not retry'); } })
        .review(snapshot.selection, signal());
      assert.equal(repeat.status, scenario === 'transport-no-retry' ? 'unknown' : 'reviewed');
      assert.equal(invokes, 1);
    }
    passed = true; return;
  }
  if (expectedErrors[scenario]) {
    assert.throws(() => parseRequiredRuleReview(raw, snapshot), (error: unknown) =>
      error instanceof RequiredRuleReviewProtocolError && error.code === expectedErrors[scenario]);
    diagnostic = expectedErrors[scenario];
  } else {
    decision = parseRequiredRuleReview(raw, snapshot);
    const normalized = { summary: decision.summary, rules: decision.rules.map((row: any) => Object.fromEntries(
      Object.keys(original.rules[0]).map(key => [key, (row as any)[key]]))),
      unknowns: decision.unknowns.map((row: any) => row.review) };
    assert.deepEqual(normalized, original);
    assert.equal(decision.grantsAcceptance, false); assert.equal(decision.coreLoop, 'unverified');
    assert.equal(decision.rules.length, snapshot.inventory.inventory!.rules.length);
  }
  passed = true;
});
