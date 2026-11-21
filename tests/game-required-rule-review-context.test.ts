import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { requiredRuleDigest } from '../apps/agent/game-required-rule-source.ts';
import { RequiredRuleReviewService, requiredRuleReviewRequest } from '../apps/agent/game-required-rule-review.ts';
import { packRequiredRuleReviewContext, restoreRequiredRuleReviewContext } from '../apps/agent/game-required-rule-review-context.ts';
import { finalModelRequestBudget } from '../apps/agent/model-request-budget.ts';

// Free packaging controls over explicitly retained source-v2 flat originals.
// These do not generate runtime observations or model semantic decisions.
const originals = process.env.LIGHTMAO_REQUIRED_RULE_REVIEW_ORIGINALS?.split(':');
const legacyOriginals = process.env.LIGHTMAO_REQUIRED_RULE_REVIEW_LEGACY_ORIGINALS?.split(':');
const scenarios = ['two-rules', 'all-128-rules', 'special-original-keys', 'exact-json-text',
  'missing-media', 'wav-byte-drift', 'missing-reference', 'cyclic-reference',
  'lost-media-origin', 'lost-unknown', 'pcm-byte-drift', 'source-text-drift', 'legacy-read',
  'wrong-reference-type', 'negative-reference', 'fractional-reference', 'outside-reference',
  'wrong-version', 'wrong-dictionary', 'unused-reference', 'extra-media',
  'legacy-context-read', 'legacy-compact-read', 'legacy-compact-unknown'] as const;
for (const scenario of scenarios) test('lossless whole-review context: ' + scenario, {
  skip: originals?.length !== 2 || scenario.startsWith('legacy-') && scenario !== 'legacy-read' &&
    legacyOriginals?.length !== 3 ? 'Requires explicitly selected, previously audited whole-review originals' : false,
  timeout: 10000,
}, async t => {
  const root = await realpath(await mkdtemp('/tmp/lm-required-rule-review-context-'));
  const legacyIndex = ['legacy-context-read', 'legacy-compact-read', 'legacy-compact-unknown'].indexOf(scenario);
  const origin = legacyIndex >= 0 ? legacyOriginals![legacyIndex] : originals![scenario === 'all-128-rules' ? 1 : 0];
  const raw = await readFile(join(origin, 'evidence.private.json'), 'utf8'), parent = JSON.parse(raw);
  assert.equal(parent.passed, scenario !== 'legacy-compact-unknown'); assert.equal(parent.paidCalls, 0);
  assert.equal(parent.scenario, scenario === 'legacy-compact-unknown' ? 'complete'
    : scenario === 'all-128-rules' ? 'all-128-rules' : 'full-http');
  const parentRows = parent.rows ?? parent.requiredRuleRows;
  const originalRequest = JSON.parse(parentRows.find((row: any) => row.kind === 'required-rule-review-request-v1').data);
  const files = ['apps/agent/game-required-rule-review.ts', 'apps/agent/game-required-rule-review-context.ts',
    'apps/agent/game-required-rule-review-protocol.ts', 'apps/agent/model-request-budget.ts',
    'packages/shared/model-budget.ts', 'tests/game-required-rule-review-context.test.ts',
    'scripts/audit-required-rule-review-context.mts', 'scripts/required-rule-review-context-audit.mts'];
  const identitiesOf = () => Promise.all(files.map(async path => {
    const bytes = await readFile(resolve(path)); return { path, bytes: bytes.length, sha256: requiredRuleDigest(bytes.toString('utf8')) };
  }));
  const identities = await identitiesOf();
  const input = structuredClone(parent.pristine ?? originalRequest.snapshot);
  let wire: ReturnType<typeof requiredRuleReviewRequest> | undefined, damaged: any, budget: any;
  let restored: any, legacy: any, diagnostic: string | undefined, passed = false, invokes = 0;
  t.after(async () => {
    await writeFile(join(root, 'evidence.private.json'), JSON.stringify({
      protocol: 'required-rule-review-context-control-v1', root, scenario, origin,
      originSha256: requiredRuleDigest(raw), input, wire, damaged, budget, restored, legacy,
      diagnostic, invokes, passed, paidCalls: 0, sdkValidated: false, productionCapacityValidated: false,
      realModelDecisions: 'unverified', wholeGameVerified: false, grantsAcceptance: false,
      identities, finalIdentities: await identitiesOf(),
    }), { flag: 'wx', mode: 0o600 });
    t.diagnostic('Required-rule context originals: ' + root);
  });
  if (scenario.startsWith('legacy-')) {
    const version = scenario === 'legacy-read' ? 'flat-v1' : scenario === 'legacy-context-read' ? 'context-v1' : 'compact-v2';
    assert.equal(JSON.stringify(requiredRuleReviewRequest(input, version)), JSON.stringify(originalRequest.request),
      'Rebuild the complete immutable historical request with its original version');
    let store = new Store(join(root, 'legacy.sqlite'));
    try {
      for (const row of parentRows)
        store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)').run(row.kind, row.id, row.owner, row.data);
      const host = {
        store, assertAuthority: async signal => signal.throwIfAborted(),
        loadSources: async () => structuredClone(input),
        invoke: async () => { invokes++; throw Error('Historical originals must never resubmit'); },
      } satisfies ConstructorParameters<typeof RequiredRuleReviewService>[0];
      let service = new RequiredRuleReviewService(host);
      const request = parentRows.find((row: any) => row.kind === 'required-rule-review-request-v1');
      legacy = await service.read(request.owner, request.id, new AbortController().signal);
      assert.equal(legacy.applicability, 'current');
      assert.equal(legacy.status, scenario === 'legacy-compact-unknown' ? 'unknown' : 'reviewed');
      assert.equal(legacy.grantsAcceptance, false); assert.equal(invokes, 0);
      assert.deepEqual(await service.review(originalRequest.selection, new AbortController().signal), legacy);
      store.close(); store = new Store(join(root, 'legacy.sqlite')); host.store = store;
      service = new RequiredRuleReviewService(host);
      assert.deepEqual(await service.read(request.owner, request.id, new AbortController().signal), legacy);
      assert.deepEqual(await service.review(originalRequest.selection, new AbortController().signal), legacy);
      assert.equal(invokes, 0);
    } finally { store.close(); }
    passed = true; return;
  }
  if (scenario === 'special-original-keys') input.edgeOriginal = JSON.parse(
    '{"$lmRef":"d1","$lmJson":{"$lmMedia":0},"$lmUtf8":"原文字","$lmLiteral":[["x",3]],"__proto__":{"original":true}}');
  if (scenario === 'exact-json-text') {
    const original = { text: '完整原文本和数字转义格式都必须保持 '.repeat(20), values: [1, 2, 3] };
    input.edgeOriginal = { pretty: JSON.stringify(original, null, 2) + '\n',
      nonstandard: '  { "values" : [1e0, 2.00, 3], "text" : ' + JSON.stringify(original.text) + ' } \n',
      repeated: [original, structuredClone(original)] };
  }
  if (scenario === 'pcm-byte-drift' || scenario === 'source-text-drift') {
    if (scenario === 'pcm-byte-drift') input.runtimes[0].audio[0].pcm.content.data = 'eA==';
    else input.runtimes[0].source.files[0].utf8Text += ' altered';
    assert.throws(() => packRequiredRuleReviewContext(input), /完整规则上下文/u);
    diagnostic = 'original-byte-refused'; passed = true; return;
  }
  wire = requiredRuleReviewRequest(input);
  budget = finalModelRequestBudget(wire, { id: 'doubao-seed-evolving', provider: 'lightmao:doubao-seed-evolving',
    api: 'openai-completions', contextWindow: 1_024_000, maxTokens: 8192 });
  assert.equal(budget.outputTokens, 8192);
  restored = restoreRequiredRuleReviewContext(wire.messages[1].content);
  assert.deepEqual(restored, input);
  if (['missing-media', 'wav-byte-drift', 'missing-reference', 'cyclic-reference',
    'lost-media-origin', 'lost-unknown', 'wrong-reference-type', 'negative-reference',
    'fractional-reference', 'outside-reference', 'wrong-version', 'wrong-dictionary',
    'unused-reference', 'extra-media'].includes(scenario)) {
    damaged = structuredClone(wire);
    const content = damaged.messages[1].content, packet = JSON.parse(content[0].text);
    if (scenario === 'missing-media') content.pop();
    if (scenario === 'wav-byte-drift') {
      const audio = content.find((part: any) => part.type === 'input_audio');
      const bytes = Buffer.from(audio.input_audio.data, 'base64'); bytes[bytes.length - 1] ^= 1;
      audio.input_audio.data = bytes.toString('base64');
    }
    if (scenario === 'missing-reference') delete packet.dictionary[Object.keys(packet.dictionary)[0]];
    if (scenario === 'cyclic-reference') {
      packet.dictionary[0] = { $lmRef: 0 };
    }
    if (scenario === 'wrong-reference-type') packet.snapshot = { $lmRef: 'd1' };
    if (scenario === 'negative-reference') packet.snapshot = { $lmRef: -1 };
    if (scenario === 'fractional-reference') packet.snapshot = { $lmRef: 0.5 };
    if (scenario === 'outside-reference') packet.snapshot = { $lmRef: packet.dictionary.length };
    if (scenario === 'wrong-version') packet.protocol = 'lightmao-required-rule-review-context-v3';
    if (scenario === 'wrong-dictionary') packet.dictionary = { d1: packet.snapshot };
    if (scenario === 'unused-reference') packet.dictionary.push('unreferenced full original');
    if (scenario === 'extra-media') content.push(structuredClone(content[1]));
    if (scenario === 'lost-media-origin') packet.media[0].origins.pop();
    if (scenario === 'lost-unknown') packet.snapshot.unknownRegistry = [];
    content[0].text = JSON.stringify(packet);
    assert.throws(() => restoreRequiredRuleReviewContext(content), /完整规则上下文/u);
    diagnostic = 'damaged-context-refused';
  }
  passed = true;
});
