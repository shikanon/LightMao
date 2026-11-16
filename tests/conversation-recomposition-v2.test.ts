import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  CONVERSATION_RECOMPOSITION_OPERATION_VERSION,
  CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION,
  planConversationRecomposition,
  composeConversationRecomposition,
  conversationRecompositionAttemptId,
  type Scope,
  type Work,
  type WorkRef,
  type ReadyPlan,
} from '../apps/agent/conversation-recomposition.ts';
import { maxGoalSummaryVisibleChars } from '../packages/shared/model-budget.ts';

// No service, provider, original database or private fixture is accessed here.
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const scope: Scope = {
  ownerId: 'v2-fixture-owner',
  projectId: 'v2-fixture-project',
  sessionId: 'v2-fixture-session',
  mode: 'ark',
};
const witness = {
  attemptId: hash('complete-visible-overflow'),
  inputArchiveSha256: hash('unchanged-original-input'),
  responseArchiveSha256: hash('unchanged-original-response'),
};
type ItemSpec = Pick<Work['items'][number], 'kind' | 'text'>;
const protectedOriginals: ItemSpec[] = [
  { kind: 'goal', text: '  EXACT_GOAL_CANARY 原始目标，保持两端空格。  ' },
  { kind: 'constraint', text: 'EXACT_CONSTRAINT_CANARY: preserve the selected reference.' },
  { kind: 'decision', text: 'EXACT_DECISION_CANARY: use the approved two-column interface.' },
  { kind: 'pending', text: 'EXACT_PENDING_CANARY: actual runtime evidence remains outstanding.' },
  {
    kind: 'reported',
    text: 'EXACT_UNCERTAINTY_CANARY request=external-42 status=unknown; billing unconfirmed.',
  },
];
const rewritable: ItemSpec[] = [
  { kind: 'reported', text: 'Layout A rendered at original source A.' },
  { kind: 'reported', text: 'Effect B rendered under source B.' },
  { kind: 'reported', text: 'A later local observation concerns source C.' },
];

function fixture(spec: ItemSpec[] = [...protectedOriginals, ...rewritable], maxChars = 4000) {
  const unitHashes = spec.map((_, index) => hash(['original-unit', index]));
  const items = spec.map((item, index) => ({
    ...item,
    sourceIds: ['original-message-' + index],
  }));
  const body = {
    id: hash({ owner: scope.ownerId, project: scope.projectId, units: unitHashes, mode: 'ark' }),
    projectId: scope.projectId,
    mode: 'ark' as const,
    at: '2026-11-05T00:00:00.000Z',
    unitHashes,
    items,
  };
  const work: Work = { ...body, sha256: hash(body) };
  const sourceRef: WorkRef = { kind: 'conversation-work', id: work.id, sha256: work.sha256 };
  const payload = {
    version: 1,
    citationProtocol: 'source-handles-v1',
    previous: items.map((item, index) => ({ ...item, sourceRef: 'p' + index })),
    sourceParts: [],
    citationCatalog: items.map((item, index) => ({
      ref: 'p' + index,
      sources: [
        {
          messageId: item.sourceIds[0],
          role: item.kind === 'goal' || item.kind === 'constraint' ? 'user' : 'assistant',
          authority: item.kind === 'goal' || item.kind === 'constraint' ? 'user' : 'data',
          parts: [{ part: 0, parts: 1, hash: unitHashes[index] }],
        },
      ],
    })),
    maxChars,
  };
  return { scope, sourceRef, work, payload, maxChars, witness };
}

function ready(
  data = fixture(),
  operationVersion: ReadyPlan['operationVersion'] = CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION,
) {
  const result = planConversationRecomposition({ ...data, operationVersion });
  assert.equal(result.status, 'ready');
  if (result.status !== 'ready') throw Error('Synthetic input must be compressible');
  return result.plan;
}

function v2Reply(plan: ReadyPlan, text = 'The three original observations remain reported data.') {
  return { items: [{ kind: 'reported', text, sourceRefs: [...plan.rewritableRefs] }] };
}

test('V2 hides protected originals from wire while restoring every original kind/text and citation handle in host composition', () => {
  const data = fixture(),
    sourceBefore = JSON.stringify(data),
    plan = ready(data),
    wire = JSON.parse(plan.inputText);
  assert.equal(plan.operationVersion, 'host-previous-reported-group-v2');
  assert.equal(wire.groups.length, 1);
  assert.equal(wire.groups[0].kind, 'reported');
  assert.deepEqual(wire.groups[0].sourceRefs, plan.rewritableRefs);
  assert.equal(wire.groups[0].maxTextChars, Math.min(600, plan.textTarget));
  assert.deepEqual(wire.protectedRefs, ['p0', 'p1', 'p2', 'p3', 'p4']);
  assert.deepEqual(wire.rewritableRefs, ['p5', 'p6', 'p7']);
  assert.deepEqual(wire.sourceParts, []);
  assert.equal(wire.maxChars, 4000);
  assert.equal(wire.visibleTarget, 3200);
  assert.equal(wire.citationCatalog.length, data.work.items.length);
  assert.equal(Object.hasOwn(wire, 'previous'), false);
  assert.equal(Object.hasOwn(wire, 'work'), false);
  for (const item of protectedOriginals) assert.equal(plan.inputText.includes(item.text), false);
  for (const original of wire.groups[0].originals) {
    assert(plan.rewritableRefs.includes(original.sourceRef));
    assert.equal(original.text, data.payload.previous[Number(original.sourceRef.slice(1))].text);
  }
  assert.equal(wire.groups[0].originals.length, plan.rewritableRefs.length);
  const composed = composeConversationRecomposition({ plan, value: v2Reply(plan) });
  for (const [index, item] of protectedOriginals.entries()) {
    assert.deepEqual(composed.items[index], { ...item, sourceRefs: ['p' + index] });
  }
  assert.equal(composed.items.length, protectedOriginals.length + 1);
  assert.deepEqual(composed.items.at(-1)?.sourceRefs, plan.rewritableRefs);
  assert.equal(JSON.stringify(data), sourceBefore, 'Host originals are never rewritten in place');
});

test('V2 preserves a long source-bound protected statement when recomposing shorter reported text', () => {
  const constraint = { kind: 'constraint' as const, text: '保留原约束。'.padEnd(772, '字') };
  const plan = ready(fixture([constraint, ...rewritable]));
  const composed = composeConversationRecomposition({ plan, value: v2Reply(plan) });
  assert.deepEqual(composed.items[0], { ...constraint, sourceRefs: ['p0'] });
  assert(composed.minimumVisibleChars <= plan.visibleTarget);
});

test('an expanded Goal budget allows recomposition without rewriting a protected floor above 3200 characters', () => {
  const protectedItems = protectedOriginals.map(({ kind, text }) => ({
    kind,
    text: text.padEnd(740, '原'),
  }));
  const specs = [...protectedItems, ...rewritable];
  const small = planConversationRecomposition({
    ...fixture(specs), operationVersion: CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION,
  });
  assert.equal(small.status, 'not_compressible');
  if (small.status === 'not_compressible') {
    assert.equal(small.reason, 'protected_budget');
    assert(small.protectedVisibleChars > 3200);
  }
  const data = fixture(specs, 12000), plan = ready(data);
  assert.equal(plan.visibleTarget, 9600);
  const combined = composeConversationRecomposition({ plan, value: v2Reply(plan) });
  assert.deepEqual(
    combined.items.slice(0, protectedItems.length),
    protectedItems.map((item, i) => ({ ...item, sourceRefs: ['p' + i] })),
  );
  assert.deepEqual(combined.items.at(-1)?.sourceRefs, plan.rewritableRefs);
  assert.throws(() => planConversationRecomposition(data), /Visible budget/);
  assert.throws(() => ready(fixture(specs, maxGoalSummaryVisibleChars + 1)), /Visible budget/);
});

test('V2 enforces the computed target below600 without increasing4000/3200 bounds or accepting a second reported item', () => {
  const originals = protectedOriginals.map((item) => ({
    kind: item.kind,
    text: (item.text + ' ').padEnd(200, 'x'),
  }));
  const plan = ready(fixture([...originals, ...rewritable], 2000)),
    wire = JSON.parse(plan.inputText),
    limit = wire.groups[0].maxTextChars;
  assert(limit > 0 && limit < 600, 'Fixture exercises the computed budget, not only600');
  assert.equal(limit, Math.min(600, plan.textTarget));
  const composed = composeConversationRecomposition({
    plan,
    value: v2Reply(plan, 'x'.repeat(limit)),
  });
  assert(composed.minimumVisibleChars <= plan.visibleTarget);
  assert.throws(() =>
    composeConversationRecomposition({ plan, value: v2Reply(plan, 'x'.repeat(limit + 1)) }),
  );
  const split = {
    items: plan.rewritableRefs.map((ref) => ({ kind: 'reported', text: 'A', sourceRefs: [ref] })),
  };
  assert.throws(() => composeConversationRecomposition({ plan, value: split }));
});

test('V2 exact one-group coverage rejects omissions, duplicates, protected references and forged fields instead of repairing the reply', () => {
  const plan = ready();
  const variants = [
    { items: [] },
    v2Reply(plan, ''),
    { items: [{ ...v2Reply(plan).items[0], kind: 'decision' }] },
    { items: [{ ...v2Reply(plan).items[0], sourceRefs: plan.rewritableRefs.slice(1) }] },
    {
      items: [
        { ...v2Reply(plan).items[0], sourceRefs: [...plan.rewritableRefs, plan.rewritableRefs[0]] },
      ],
    },
    { items: [{ ...v2Reply(plan).items[0], sourceRefs: [...plan.rewritableRefs, 'p0'] }] },
    { items: [{ ...v2Reply(plan).items[0], sourceRefs: [...plan.rewritableRefs, 's0'] }] },
    { items: [{ ...v2Reply(plan).items[0], sourceIds: ['forged-message'] }] },
    { ...v2Reply(plan), approved: true },
  ];
  for (const value of variants) {
    const before = JSON.stringify(value);
    assert.throws(() => composeConversationRecomposition({ plan, value }));
    assert.equal(JSON.stringify(value), before, 'Rejected originals remain available unchanged');
  }
});

test('decision-only memory remains V1-compressible but has no V2 rewrite group; the V1 default and archive identity stay stable', () => {
  const data = fixture([
      { kind: 'decision', text: 'Keep the approved atlas and original staging.' },
    ]),
    v1 = ready(data, CONVERSATION_RECOMPOSITION_OPERATION_VERSION),
    legacyDefault = planConversationRecomposition(data),
    v2 = planConversationRecomposition({
      ...data,
      operationVersion: CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION,
    });
  assert.equal(legacyDefault.status, 'ready');
  if (legacyDefault.status !== 'ready') throw Error('Legacy default must remain V1');
  assert.equal(legacyDefault.plan.operationVersion, 'host-previous-only-recomposition-v1');
  assert.equal(legacyDefault.plan.sha256, v1.sha256);
  assert.equal(legacyDefault.plan.inputText, v1.inputText);
  assert.equal(
    conversationRecompositionAttemptId(legacyDefault.plan),
    conversationRecompositionAttemptId(v1),
  );
  assert.equal(v2.status, 'not_compressible');
  if (v2.status === 'not_compressible') assert.equal(v2.reason, 'nothing_to_rewrite');
  assert.doesNotThrow(() =>
    composeConversationRecomposition({
      plan: legacyDefault.plan,
      value: {
        items: [{ kind: 'decision', text: 'Original V1 decision summary.', sourceRefs: ['p0'] }],
      },
    }),
  );
  const mixed = fixture(),
    current = ready(mixed),
    legacy = ready(mixed, CONVERSATION_RECOMPOSITION_OPERATION_VERSION);
  assert.notEqual(
    conversationRecompositionAttemptId(current),
    conversationRecompositionAttemptId(legacy),
  );
  assert.equal(ready(mixed, CONVERSATION_RECOMPOSITION_OPERATION_VERSION).sha256, legacy.sha256);
});
