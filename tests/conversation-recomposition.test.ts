import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Store } from '../packages/shared/store.ts';
import type { ChatMessage, Session } from '../packages/shared/types.ts';
import { ConversationCitationGraph } from '../apps/agent/conversation-citation-graph.ts';
import {
  normalizeConversationSummaryLineage,
  modelVisibleSummaryItems,
  type StoredConversationMemoryItem,
} from '../apps/agent/conversation-summary-lineage.ts';
import {
  planConversationRecomposition,
  composeConversationRecomposition,
  conversationRecompositionAttemptId,
  conversationRecompositionDigest,
  ConversationRecompositionStore,
  CONVERSATION_RECOMPOSITION_KINDS,
  CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION,
  type Work,
  type WorkRef,
  type Scope,
  type Proof,
  type ReadyPlan,
  type Validation,
} from '../apps/agent/conversation-recomposition.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stamp = '2026-11-05T00:00:00.000Z';
const scope: Scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', mode: 'ark' };
const witness = {
  attemptId: hash('failed-complete-attempt'),
  inputArchiveSha256: hash('original-input'),
  responseArchiveSha256: hash('original-complete-response'),
};
const inputItems = [
  { kind: 'goal', text: '  Preserve the canonical user objective exactly.  ' },
  { kind: 'constraint', text: 'Do not replace the approved reference or grant acceptance.' },
  { kind: 'pending', text: 'Need the actual runtime QA for original request-A.' },
  { kind: 'reported', text: 'Provider receipt unknown; fee unconfirmed; never retry native-ID.' },
  { kind: 'reported', text: 'Renderer layout was reported at source-A.' },
  { kind: 'reported', text: 'Renderer layout was reported at source-B.' },
  { kind: 'decision', text: 'Use the existing sprite atlas.' },
  { kind: 'reported', text: 'Animation wiring was reported at source-B.' },
] as const;
function model(
  items: readonly { kind: StoredConversationMemoryItem['kind']; text: string }[] = inputItems,
) {
  const messages: ChatMessage[] = items.map((item, index) => ({
    id: 'message-' + index,
    role: ['goal', 'constraint'].includes(item.kind) ? 'user' : 'assistant',
    text: item.text,
    mode: 'ark',
    at: stamp,
  }));
  const units = messages.map((message) => {
    const body = {
      messageId: message.id,
      role: message.role,
      part: 0,
      parts: 1,
      text: message.text,
      outcome: 'unknown',
    };
    return { ...body, hash: hash(body) };
  });
  const stored: StoredConversationMemoryItem[] = items.map((item, index) => ({
    ...item,
    sourceIds: [messages[index].id],
  }));
  const body = {
    id: hash({
      owner: scope.ownerId,
      project: scope.projectId,
      units: units.map((unit) => unit.hash),
      mode: 'ark',
    }),
    projectId: scope.projectId,
    mode: 'ark' as const,
    at: stamp,
    unitHashes: units.map((unit) => unit.hash),
    items: stored,
  };
  const work: Work = { ...body, sha256: hash(body) };
  const sourceRef: WorkRef = { kind: 'conversation-work', id: work.id, sha256: work.sha256 };
  const payload = {
    version: 1,
    citationProtocol: 'source-handles-v1',
    previous: stored.map((item, index) => ({ ...item, sourceRef: 'p' + index })),
    sourceParts: [],
    citationCatalog: messages.map((message, index) => ({
      ref: 'p' + index,
      sources: [
        {
          messageId: message.id,
          role: message.role,
          authority: message.role === 'user' ? 'user' : 'data',
          parts: [{ part: 0, parts: 1, hash: units[index].hash }],
        },
      ],
    })),
    maxChars: 4000,
  };
  return { messages, units, work, sourceRef, payload };
}
function ready(data = model()): ReadyPlan {
  const result = planConversationRecomposition({
    scope,
    sourceRef: data.sourceRef,
    work: data.work,
    payload: data.payload,
    maxChars: 4000,
    witness,
  });
  assert.equal(result.status, 'ready');
  return result.plan;
}
function response(plan: ReadyPlan) {
  const groups = new Map<string, string[]>();
  for (const ref of plan.rewritableRefs) {
    const kind = plan.payload.previous[Number(ref.slice(1))].kind;
    groups.set(kind, [...(groups.get(kind) || []), ref]);
  }
  return {
    items: [...groups].map(([kind, sourceRefs]) => ({
      kind,
      text: 'Merged current ' + kind + ' evidence; historical state remains recoverable.',
      sourceRefs,
    })),
  };
}
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const code = (expected: string) => (error: unknown) =>
  error instanceof Error && (error as { code?: string }).code === expected;
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'lm-recomposition-')),
    path = join(root, 'agent.sqlite');
  const store = new Store(path),
    data = model();
  store.put('conversation-work', scope.ownerId, data.work);
  const session: Session = {
    id: scope.sessionId,
    projectId: scope.projectId,
    title: 'Synthetic recomposition',
    messages: data.messages,
    transcript: [],
    status: 'idle',
    createdAt: stamp,
    updatedAt: stamp,
  };
  store.put('session', scope.ownerId, session);
  const graph = new ConversationCitationGraph(store, {
    ownerId: scope.ownerId,
    projectId: scope.projectId,
  });
  const service = new ConversationRecompositionStore(store);
  const approvals = new Map<
    string,
    { proof: Proof; items: StoredConversationMemoryItem[]; sourceRef: WorkRef }
  >();
  const validate: Validation = (event) => {
    if (
      conversationRecompositionDigest(event.scope) !== conversationRecompositionDigest(scope) ||
      hash(event.work.unitHashes) !== hash(data.work.unitHashes)
    )
      return { status: 'invalid' };
    if (event.phase === 'source')
      return event.work.id === data.work.id && event.work.sha256 === data.work.sha256
        ? { status: 'verified' }
        : { status: 'invalid' };
    const expected = approvals.get(event.proof.attemptId);
    return expected &&
      conversationRecompositionDigest(expected.proof) ===
        conversationRecompositionDigest(event.proof) &&
      conversationRecompositionDigest(expected.sourceRef) ===
        conversationRecompositionDigest(event.sourceRef) &&
      hash(expected.items) === hash(event.work.items)
      ? { status: 'verified' }
      : { status: 'unknown' };
  };
  const approve = (
    items: StoredConversationMemoryItem[],
    sourceRef = data.sourceRef,
    suffix = '',
  ) => {
    const proof: Proof = {
      attemptId: hash(['new-recomposition-attempt', suffix]),
      inputArchiveSha256: hash(['new-input', suffix]),
      responseArchiveSha256: hash(['complete200-stop-response', suffix]),
      witnessAttemptId: witness.attemptId,
      planSha256: hash(['plan', suffix]),
    };
    approvals.set(proof.attemptId, { proof, items: clone(items), sourceRef });
    return proof;
  };
  const append = (
    items: StoredConversationMemoryItem[],
    sourceRef = data.sourceRef,
    proof = approve(items, sourceRef),
    callback = validate,
  ) => {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const child = service.append({
        scope,
        sourceRef,
        proof,
        items,
        at: stamp,
        maxChars: 4000,
        validate: callback,
      });
      store.db.exec('COMMIT');
      return child;
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  };
  const normalize = (plan = ready(data)) => {
    const composed = composeConversationRecomposition({
      plan,
      value: JSON.stringify(response(plan)),
    });
    return normalizeConversationSummaryLineage({
      value: { items: composed.items },
      sources: data.messages,
      maxChars: composed.normalizationMaxChars,
      binding: {
        input: plan.inputText,
        inputHash: hash(plan.inputText),
        catalog: JSON.parse(plan.inputText).citationCatalog,
        units: data.units,
      },
      graph,
      sessionId: scope.sessionId,
      byteLimit: 4000,
    }).items;
  };
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    path,
    store,
    service,
    data,
    graph,
    approvals,
    approve,
    append,
    normalize,
    validate,
  };
}

test('previous-only plan protects exact goals/constraints/pending/external unknowns and declares a distinct host operation with failure witness', () => {
  const data = model(),
    plan = ready(data),
    sent = JSON.parse(plan.inputText);
  assert.deepEqual(plan.protectedRefs, ['p0', 'p1', 'p2', 'p3']);
  assert.deepEqual(plan.rewritableRefs, ['p4', 'p5', 'p6', 'p7']);
  assert.deepEqual(sent.sourceParts, []);
  assert.equal(sent.operation.newlyConsumedUnits, 0);
  assert.deepEqual(sent.operation.witness, witness);
  assert.deepEqual(sent.operation.sourceRef, data.sourceRef);
  assert.equal(sent.visibleTarget, 3200);
  assert(sent.textTarget > 0 && sent.textTarget < 2600);
  assert.notEqual(hash(plan.inputText), hash(JSON.stringify(data.payload)));
  const id = conversationRecompositionAttemptId({ scope, sourceRef: data.sourceRef, witness });
  assert.equal(
    id,
    conversationRecompositionAttemptId({
      scope: { ...scope },
      sourceRef: data.sourceRef,
      witness: clone(witness),
    }),
  );
  assert.notEqual(
    id,
    conversationRecompositionAttemptId({
      scope,
      sourceRef: data.sourceRef,
      witness: { ...witness, attemptId: hash('different') },
    }),
  );
  assert(Object.isFrozen(plan.work.items));
  const combined = composeConversationRecomposition({ plan, value: response(plan) });
  for (const ref of plan.protectedRefs) {
    const original = data.work.items[Number(ref.slice(1))];
    assert(
      combined.items.some(
        (item) =>
          item.kind === original.kind &&
          item.text === original.text &&
          item.sourceRefs.length === 1 &&
          item.sourceRefs[0] === ref,
      ),
    );
  }
  assert.equal(combined.operation, 'host_preserved_protected_plus_model_rewritten');
  assert(combined.minimumVisibleChars <= 3200);
  assert.deepEqual(data.work, model().work);
});

test('a Goal can use remaining serialized headroom when protected text fills the usual reserve', () => {
  const data = model([
    ...Array.from({ length: 15 }, (_, index) => ({ kind: 'pending' as const, text: String(index).padEnd(560, 'p') })),
    { kind: 'reported', text: 'An older verified visual observation.' },
    { kind: 'reported', text: 'A superseded layout observation.' },
  ]);
  const planned = planConversationRecomposition({
    scope, sourceRef: data.sourceRef, work: data.work,
    payload: { ...data.payload, maxChars: 12000 }, maxChars: 12000, witness,
    operationVersion: CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION,
  });
  assert.equal(planned.status, 'ready');
  const plan = planned.plan;
  assert.equal(plan.protectedRefs.length, 15);
  assert(plan.textTarget >= 1 && plan.textTarget <= 600);
  const composed = composeConversationRecomposition({
    plan, value: { items: [{ kind: 'reported', text: 'Earlier layout observations.', sourceRefs: plan.rewritableRefs }] },
  });
  assert.deepEqual(composed.items.slice(0, 15).map(({ text }) => text), data.work.items.slice(0, 15).map(({ text }) => text));
  assert(composed.minimumVisibleChars <= plan.visibleTarget);
});

test('model output must cover all rewritable pRefs with same-kind merges and cannot rewrite protected or introduce sRefs/sourceIds', () => {
  const plan = ready(),
    valid = response(plan);
  const invalid = [
    { items: [] },
    { items: valid.items.slice(1) },
    {
      items: [
        { kind: 'reported', text: 'Changed protected', sourceRefs: ['p0', ...plan.rewritableRefs] },
      ],
    },
    { items: valid.items.map((item, i) => (i ? item : { ...item, sourceRefs: ['s0'] })) },
    { items: valid.items.map((item, i) => (i ? item : { ...item, kind: 'goal' })) },
    {
      items: valid.items.map((item, i) =>
        i ? item : { ...item, sourceRefs: [...item.sourceRefs, item.sourceRefs[0]] },
      ),
    },
    { items: [{ kind: 'reported', text: 'Invented original', sourceIds: ['message-4'] }] },
    { ...valid, protectedItems: [] },
  ];
  for (const value of invalid)
    assert.throws(() => composeConversationRecomposition({ plan, value }));
  assert.throws(
    () => composeConversationRecomposition({ plan, value: JSON.stringify(valid).slice(0, -2) }),
    code('RECOMPOSITION_INVALID'),
  );
  assert.throws(
    () => composeConversationRecomposition({ plan: { ...plan, textTarget: 9999 }, value: valid }),
    code('RECOMPOSITION_CORRUPT'),
  );
});

test('unknown and fee uncertainty in either language is protected; overfull protected state is explicitly noncompressible, never cut', () => {
  const descriptions = [
    '外部回执未知，原任务不能重发。',
    '费用未确认，保留原ID。',
    'Receipt UNKNOWN; billing fee unconfirmed.',
    'Do not resubmit; payment status uncertain.',
  ];
  for (const description of descriptions) {
    const data = model([
      { kind: 'reported', text: description },
      { kind: 'reported', text: 'Compress ordinary historical renderer facts.' },
    ]);
    assert.deepEqual(ready(data).protectedRefs, ['p0']);
  }
  const tooFull = model([
    ...Array.from({ length: 7 }, () => ({ kind: 'pending' as const, text: 'x'.repeat(450) })),
    { kind: 'reported', text: 'An ordinary rewritable historical report.' },
  ]);
  const protectedBudget = planConversationRecomposition({
    scope,
    ...tooFull,
    maxChars: 4000,
    witness,
  });
  assert.equal(protectedBudget.status, 'not_compressible');
  if (protectedBudget.status === 'not_compressible')
    assert.equal(protectedBudget.reason, 'protected_budget');
  const onlyProtected = model([{ kind: 'goal', text: 'Keep all constraints.' }]);
  const result = planConversationRecomposition({
    scope,
    ...onlyProtected,
    maxChars: 4000,
    witness,
  });
  assert.equal(result.status, 'not_compressible');
  if (result.status === 'not_compressible') assert.equal(result.reason, 'nothing_to_rewrite');
  const many = model(
    Array.from({ length: 12 }, () => ({
      kind: 'reported' as const,
      text: 'ordinary-' + 'x'.repeat(480),
    })),
  );
  const plan = ready(many);
  assert.throws(
    () =>
      composeConversationRecomposition({
        plan,
        value: {
          items: plan.rewritableRefs.map((ref) => ({
            kind: 'reported',
            text: 'x'.repeat(500),
            sourceRefs: [ref],
          })),
        },
      }),
    code('RECOMPOSITION_BUDGET'),
  );
});

test('source seal, exact previous payload, witness, namespace and original graph references fail closed before planning', () => {
  const data = model();
  for (const patch of [
    { witness: undefined },
    { witness: { ...witness, inputArchiveSha256: 'bad' } },
    { work: { ...data.work, sha256: hash('forged') } },
    { payload: { ...data.payload, sourceParts: [{ text: 'new raw unit' }] } },
    { payload: { ...data.payload, previous: data.payload.previous.slice(1) } },
    {
      payload: {
        ...data.payload,
        previous: data.payload.previous.map((item, i) =>
          i ? item : { ...item, text: 'changed goal' },
        ),
      },
    },
    {
      payload: {
        ...data.payload,
        citationCatalog: data.payload.citationCatalog.map((item, i) =>
          i ? item : { ...item, ref: 's0' },
        ),
      },
    },
  ])
    assert.throws(() =>
      planConversationRecomposition({ scope, ...data, maxChars: 4000, witness, ...patch } as never),
    );
});

test('composition passes actual lineage normalization, keeps protected originals and leaves legacy Work/raw history untouched', (t) => {
  const f = fixture(t),
    beforeWork = JSON.stringify(f.store.get('conversation-work', f.data.work.id, scope.ownerId));
  const normalized = f.normalize();
  assert(JSON.stringify(modelVisibleSummaryItems(normalized)).length <= 3200);
  for (const index of [0, 1, 2, 3])
    assert(
      normalized.some(
        (item) =>
          item.kind === f.data.work.items[index].kind &&
          item.text === f.data.work.items[index].text,
      ),
    );
  assert.equal(
    JSON.stringify(f.store.get('conversation-work', f.data.work.id, scope.ownerId)),
    beforeWork,
  );
  assert.deepEqual(
    f.store.get<Session>('session', scope.sessionId, scope.ownerId)!.messages,
    f.data.messages,
  );
});

test('immutable derived Work/link append in a caller transaction, reopen, idempotently reuse one child and exact-read before successors', (t) => {
  const f = fixture(t),
    items = f.normalize(),
    proof = f.approve(items),
    before = JSON.stringify(f.data.work);
  const first = f.append(items, f.data.sourceRef, proof);
  const firstRef: WorkRef = {
    kind: CONVERSATION_RECOMPOSITION_KINDS.work,
    id: first.id,
    sha256: first.sha256,
  };
  const { sha256, ...body } = first;
  assert.equal(sha256, hash(body), 'Existing Context.check uses original JSON-order Work seals');
  const secondItems = clone(items),
    rewritten = secondItems.find((item) => item.kind === 'decision')!;
  rewritten.text = 'Use the approved atlas and preserve the original references.';
  const second = f.append(secondItems, firstRef, f.approve(secondItems, firstRef, 'second'));
  assert.equal(f.service.read({ scope, ref: firstRef, validate: f.validate }).id, first.id);
  const head = f.service.resolve({ scope, rootRef: f.data.sourceRef, validate: f.validate });
  assert.equal(head.work.id, second.id);
  assert.equal(head.chain.length, 2);
  assert.deepEqual(head.work.unitHashes, f.data.work.unitHashes);
  assert.equal(
    f.append(items, f.data.sourceRef, proof).id,
    first.id,
    'Same source/proof/input remains idempotent even after a successor',
  );
  const reopened = new Store(f.path);
  try {
    const fresh = new ConversationRecompositionStore(reopened);
    assert.equal(
      fresh.resolve({ scope, rootRef: f.data.sourceRef, validate: f.validate }).ref.id,
      second.id,
    );
  } finally {
    reopened.close();
  }
  assert.equal(
    JSON.stringify(f.store.get('conversation-work', f.data.work.id, scope.ownerId)),
    before,
  );
  assert.equal(f.store.list(CONVERSATION_RECOMPOSITION_KINDS.work).length, 2);
  assert.equal(f.store.list(CONVERSATION_RECOMPOSITION_KINDS.link).length, 2);
  for (const [kind, record] of [
    [CONVERSATION_RECOMPOSITION_KINDS.work, first],
    [
      CONVERSATION_RECOMPOSITION_KINDS.link,
      f.store.list<any>(CONVERSATION_RECOMPOSITION_KINDS.link)[0],
    ],
  ] as const) {
    assert.throws(() => f.store.put(kind, scope.ownerId, record), /immutable/);
    assert.throws(() => f.store.remove(kind, record.id, scope.ownerId), /immutable/);
  }
});

test('unknown/invalid/async proof callbacks, foreign scope, changed protected text and no transaction cannot publish a checkpoint', (t) => {
  const f = fixture(t),
    items = f.normalize(),
    proof = f.approve(items);
  assert.throws(
    () =>
      f.service.append({
        scope,
        sourceRef: f.data.sourceRef,
        proof,
        items,
        at: stamp,
        maxChars: 4000,
        validate: f.validate,
      }),
    code('RECOMPOSITION_TRANSACTION'),
  );
  for (const callback of [
    () => ({ status: 'unknown' }),
    () => ({ status: 'invalid' }),
    async () => ({ status: 'verified' }),
  ])
    assert.throws(
      () => f.append(items, f.data.sourceRef, proof, callback as Validation),
      code('RECOMPOSITION_PROOF_UNVERIFIED'),
    );
  assert.throws(
    () =>
      f.append(items, f.data.sourceRef, {
        ...proof,
        responseArchiveSha256: hash('unverified-output'),
      }),
    code('RECOMPOSITION_PROOF_UNVERIFIED'),
  );
  const protectedChanged = clone(items);
  protectedChanged[0].text = 'Rewritten user goal';
  assert.throws(() => f.append(protectedChanged), code('RECOMPOSITION_PROTECTED'));
  for (const patch of [
    { ownerId: 'foreign' },
    { projectId: 'foreign' },
    { sessionId: 'foreign' },
    { mode: 'demo' as const },
  ])
    assert.throws(() =>
      f.service.read({
        scope: { ...scope, ...patch },
        ref: f.data.sourceRef,
        validate: f.validate,
      }),
    );
  assert.equal(f.store.list(CONVERSATION_RECOMPOSITION_KINDS.work).length, 0);
  assert.equal(f.store.list(CONVERSATION_RECOMPOSITION_KINDS.link).length, 0);
});

test('CAS conflicts roll back all tentative rows and never replace the winner', (t) => {
  const f = fixture(t),
    items = f.normalize(),
    first = f.append(items);
  const changed = clone(items);
  changed.find((item) => item.kind === 'decision')!.text = 'A different same-kind decision.';
  assert.throws(
    () => f.append(changed, f.data.sourceRef, f.approve(changed, f.data.sourceRef, 'loser')),
    code('RECOMPOSITION_CONFLICT'),
  );
  assert.equal(f.store.list(CONVERSATION_RECOMPOSITION_KINDS.work).length, 1);
  assert.equal(
    f.service.resolve({ scope, rootRef: f.data.sourceRef, validate: f.validate }).ref.id,
    first.id,
  );
});

test('missing parent/child/link, tampered bodies and cyclic links cannot become an empty or arbitrary newer head', (t) => {
  const f = fixture(t),
    first = f.append(f.normalize());
  const link = f.store.list<any>(CONVERSATION_RECOMPOSITION_KINDS.link)[0];
  f.store.db.exec(
    'DROP TRIGGER immutable_conversation_recomposition_link_update; DROP TRIGGER immutable_conversation_recomposition_link_delete; DROP TRIGGER immutable_conversation_recomposition_work_update; DROP TRIGGER immutable_conversation_recomposition_work_delete;',
  );
  const original = JSON.stringify(first);
  f.store.put(CONVERSATION_RECOMPOSITION_KINDS.work, scope.ownerId, { ...first, items: [] });
  assert.throws(() =>
    f.service.resolve({ scope, rootRef: f.data.sourceRef, validate: f.validate }),
  );
  f.store.put(CONVERSATION_RECOMPOSITION_KINDS.work, scope.ownerId, JSON.parse(original));
  f.store.remove(CONVERSATION_RECOMPOSITION_KINDS.link, link.id, scope.ownerId);
  assert.throws(
    () => f.service.resolve({ scope, rootRef: f.data.sourceRef, validate: f.validate }),
    code('RECOMPOSITION_CORRUPT'),
  );
  const cyclicBody = { ...link, childRef: f.data.sourceRef };
  delete cyclicBody.sha256;
  f.store.put(CONVERSATION_RECOMPOSITION_KINDS.link, scope.ownerId, {
    ...cyclicBody,
    sha256: conversationRecompositionDigest(cyclicBody),
  });
  assert.throws(() =>
    f.service.resolve({ scope, rootRef: f.data.sourceRef, validate: f.validate }),
  );
  f.store.put(CONVERSATION_RECOMPOSITION_KINDS.link, scope.ownerId, link);
  f.store.remove(CONVERSATION_RECOMPOSITION_KINDS.work, first.id, scope.ownerId);
  assert.throws(
    () => f.service.resolve({ scope, rootRef: f.data.sourceRef, validate: f.validate }),
    code('RECOMPOSITION_CORRUPT'),
  );
  f.store.put(CONVERSATION_RECOMPOSITION_KINDS.work, scope.ownerId, JSON.parse(original));
  f.store.remove('conversation-work', f.data.work.id, scope.ownerId);
  assert.throws(
    () =>
      f.service.read({
        scope,
        ref: { kind: CONVERSATION_RECOMPOSITION_KINDS.work, id: first.id, sha256: first.sha256 },
        validate: f.validate,
      }),
    code('RECOMPOSITION_CORRUPT'),
  );
});

test('two independent SQLite processes race for one source: one immutable child wins and the other rolls back', async (t) => {
  const f = fixture(t),
    items = f.normalize();
  const url = pathToFileURL(join(process.cwd(), 'apps/agent/conversation-recomposition.ts')).href;
  const storeUrl = pathToFileURL(join(process.cwd(), 'packages/shared/store.ts')).href;
  const baseProof = f.approve(items);
  const script = `import {Store} from ${JSON.stringify(storeUrl)};import {ConversationRecompositionStore} from ${JSON.stringify(url)};
const o=JSON.parse(process.argv[1]),store=new Store(o.path),service=new ConversationRecompositionStore(store);process.stdout.write('ready\\n');
process.stdin.once('data',()=>{try{store.db.exec('BEGIN IMMEDIATE');const work=service.append({...o,validate:()=>({status:'verified'})});store.db.exec('COMMIT');process.stdout.write(JSON.stringify({status:'won',id:work.id})+'\\n');}catch(error){if(store.db.isTransaction)store.db.exec('ROLLBACK');process.stdout.write(JSON.stringify({status:'lost',code:error.code})+'\\n');}finally{store.close();}});`;
  const children = [0, 1].map((index) => {
    const data = {
      path: f.path,
      scope,
      sourceRef: f.data.sourceRef,
      proof: { ...baseProof, attemptId: hash(['race', index]) },
      items,
      at: stamp,
      maxChars: 4000,
    };
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify(data)],
      { cwd: process.cwd(), env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '',
      stderr = '';
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('ready\n')) ready();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const done = new Promise<any>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code !== 0) reject(Error(stderr || stdout));
        else {
          try {
            resolve(JSON.parse(stdout.trim().split('\n').at(-1)!));
          } catch (error) {
            reject(error);
          }
        }
      });
    });
    return {
      child,
      started: Promise.race([
        started,
        done.then(() => {
          throw Error('Child ended before race');
        }),
      ]),
      done,
    };
  });
  t.after(() => children.forEach((entry) => entry.child.kill()));
  await Promise.all(children.map((entry) => entry.started));
  children.forEach((entry) => entry.child.stdin.end('go'));
  const result = await Promise.all(children.map((entry) => entry.done));
  assert.equal(result.filter((entry) => entry.status === 'won').length, 1);
  assert.equal(
    result.filter((entry) => entry.status === 'lost' && entry.code === 'RECOMPOSITION_CONFLICT')
      .length,
    1,
  );
  assert.equal(f.store.list(CONVERSATION_RECOMPOSITION_KINDS.work).length, 1);
  assert.equal(f.store.list(CONVERSATION_RECOMPOSITION_KINDS.link).length, 1);
});

if (process.env.LIGHTMAO_RECOMPOSITION_FIXTURE)
  test('private R723 items can be planned without shipping original records in the repository', () => {
    const fixture = JSON.parse(readFileSync(process.env.LIGHTMAO_RECOMPOSITION_FIXTURE!, 'utf8'));
    // This is the real prior item text/catalog, on an explicit synthetic prefix.
    // It tests planning, not re-attestation of production lineage or a live write.
    const previous = fixture.previousWork[1].items as StoredConversationMemoryItem[];
    const body = {
      id: hash({
        owner: scope.ownerId,
        project: scope.projectId,
        units: [hash('synthetic-prefix')],
        mode: 'ark',
      }),
      projectId: scope.projectId,
      mode: 'ark' as const,
      at: stamp,
      unitHashes: [hash('synthetic-prefix')],
      items: previous,
    };
    const work: Work = { ...body, sha256: hash(body) },
      sourceRef: WorkRef = { kind: 'conversation-work', id: work.id, sha256: work.sha256 };
    const original = JSON.parse(fixture.batches[1].input.text),
      payload = {
        ...original,
        sourceParts: [],
        citationCatalog: original.citationCatalog.filter((entry: { ref: string }) =>
          entry.ref.startsWith('p'),
        ),
      };
    const result = planConversationRecomposition({
      scope,
      sourceRef,
      work,
      payload,
      maxChars: 4000,
      witness,
    });
    assert.equal(result.status, 'ready');
    assert(result.plan.protectedRefs.length >= 11);
    assert(result.plan.rewritableRefs.length > 0);
    assert.equal(result.plan.visibleTarget, 3200);
  });
