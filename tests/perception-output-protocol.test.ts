import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { visualCriteria, type PerceptionJob } from '../packages/shared/perception.ts';
import {
  PerceptionService,
  perceptionValidatorVersion,
  validatePerceptionOutput,
} from '../apps/api/perception.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const output = () => ({
  summary: 'Observed sampled frames',
  observations: [],
  unknowns: ['Still frames do not prove gameplay or sound'],
  scores: visualCriteria.map((criterion, index) => ({
    criterion: criterion.id,
    score: [20, 40, 60, 80][index],
    band: ['minimal', 'partial', 'recognizable', 'close'][index],
    scoreReason: [20, 40, 60, 80][index],
    evidenceIds: ['actual-frame'],
    reason: 'Visible evidence for this criterion',
  })),
});
const scoreJob = (id = 'old-score'): PerceptionJob => ({
  id,
  projectId: 'project',
  sessionId: 'session',
  runId: 'original-run',
  requestId: id,
  purpose: 'score',
  model: 'doubao-seed-evolving',
  status: 'failed',
  createdAt: '2026-11-03T00:00:00.000Z',
  updatedAt: '2026-11-03T00:00:00.000Z',
  inputSha256: sha('actual original input'),
  sourceVersion: sha('original game source'),
  referenceVersion: sha('original reference'),
  rubricVersion: 'game-visual-v2',
  error: 'Original strict validation rejected scoreReason',
  usageId: id + '-usage',
  inputManifest: ['actual-frame', 'reference-frame'].map((id) => ({
    id,
    kind: 'image',
    sha256: sha(id),
    bytes: 10,
    seconds: 0,
  })),
});
const input = (requestId: string) => ({
  requestId,
  projectId: 'project',
  sessionId: 'session',
  runId: 'original-run',
  purpose: 'score',
  question: 'Compare only actual sampled pixels',
  sourceVersion: sha('original game source'),
  referenceVersion: sha('original reference'),
  frames: ['actual-frame', 'reference-frame'].map((id) => ({
    id,
    seconds: 0,
    mime: 'image/png',
    data: png,
  })),
});
const malformedQuote = () =>
  JSON.stringify(output()).replace('"Observed sampled frames"', '"Observed "sampled" frames"');
const malformedComma = () => JSON.stringify(output()).replace('"scores":[', '"scores":[,');

test('feedback motion evidence uses a typed finding without changing the score', () => {
  const value = output();
  const feedback = value.scores.find(s => s.criterion === 'feedback')!;
  feedback.evidenceIds.push('reference-frame');
  const check = (motionGap: unknown) => validatePerceptionOutput(
    scoreJob(), JSON.stringify({ ...value, scores: value.scores.map(s => s === feedback ? { ...s, motionGap } : s) }),
  );
  assert.equal(check(true).result.scores!.find(s => s.criterion === 'feedback')?.motionGap, true);
  assert.equal(check(true).visualScore, 47);
  assert.throws(() => check('true'));
});

test('only exact numeric scoreReason duplicates normalize, without changing scores, evidence, original text or rubric identity', () => {
  const original = output(),
    raw = JSON.stringify(original),
    job = scoreJob();
  const checked = validatePerceptionOutput(job, raw);
  assert.equal(checked.visualScore, 47);
  assert.equal(checked.rubricVersion, 'game-visual-v2');
  assert.equal(checked.outputSha256, sha(raw));
  assert.deepEqual(
    checked.normalizationNotes,
    visualCriteria.map((_, i) => `scores[${i}].scoreReason: exact duplicate of score`),
  );
  for (const [index, score] of checked.result.scores!.entries()) {
    const { scoreReason: _, ...expected } = original.scores[index];
    assert.deepEqual(score, expected);
    assert(!Object.hasOwn(score, 'scoreReason'));
  }
  assert.equal(JSON.stringify(original), raw);
  assert.deepEqual(job, scoreJob());
});

test('conflicting aliases, unknown keys, bad JSON, unsupported scores and missing actual evidence remain failures', () => {
  const cases = [
    { name: 'conflicting-number', patch: { scoreReason: 21 } },
    { name: 'numeric-string', patch: { scoreReason: '20' } },
    { name: 'boolean', patch: { scoreReason: false } },
    { name: 'null', patch: { scoreReason: null } },
    { name: 'unknown-key', patch: { unknownReason: 20 } },
    { name: 'similar-key', patch: { score_reason: 20 } },
    { name: 'no-actual-evidence', patch: { evidenceIds: ['reference-frame'] } },
    { name: 'invented-evidence', patch: { evidenceIds: ['actual-invented'] } },
    { name: 'missing-evidence', patch: { evidenceIds: [] } },
    { name: 'empty-reason', patch: { reason: '' } },
    { name: 'out-of-range', patch: { score: 101, scoreReason: 101 } },
  ];
  for (const { name, patch } of cases) {
    const value = output();
    const raw = JSON.stringify({
      ...value,
      scores: value.scores.map((score, index) => (index ? score : { ...score, ...patch })),
    });
    const job = scoreJob();
    assert.throws(() => validatePerceptionOutput(job, raw), name);
    assert.deepEqual(
      job,
      scoreJob(),
      'failed validation cannot modify the job or manufacture acceptance',
    );
    assert.deepEqual(JSON.parse(raw).scores[0], { ...value.scores[0], ...patch });
  }
  for (const raw of [
    malformedQuote(),
    malformedComma(),
    JSON.stringify({ ...output(), approved: true }),
    JSON.stringify({ ...output(), scores: output().scores.slice(0, 3) }),
  ])
    assert.throws(() => validatePerceptionOutput(scoreJob(), raw));
});

test('actual service requests JSON mode once with disabled thinking, keeps malformed replies intact and never falls back after provider rejection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-perception-protocol-http-'));
  const store = new Store(join(root, 'records.sqlite'));
  const replies = [
    { status: 200, text: JSON.stringify(output()) },
    { status: 200, text: malformedQuote() },
    { status: 200, text: malformedComma() },
    { status: 400, text: 'unsupported response_format fixture' },
  ];
  const calls: { path: string; body: Record<string, any> }[] = [];
  const upstream = createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += part;
    calls.push({ path: request.url!, body: JSON.parse(body) });
    const reply = replies[calls.length - 1];
    response.writeHead(reply?.status || 500, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify(
        reply?.status === 200
          ? {
              choices: [
                { message: { role: 'assistant', content: reply.text }, finish_reason: 'stop' },
              ],
              usage: { prompt_tokens: 9, completion_tokens: 13, total_tokens: 22 },
            }
          : { error: { message: reply?.text || 'unexpected retry' } },
      ),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const service = new PerceptionService(store, {
    arkKey: 'unbilled-fixture',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    authorize: () => {},
  });
  try {
    for (const [index, reply] of replies.entries()) {
      const request = input('intent-' + index);
      const submitted = await service.submit('owner', request);
      const completed = await service.wait('owner', submitted.id, 5);
      assert.equal(calls.length, index + 1);
      const wire = calls[index];
      assert.equal(wire.path, '/chat/completions');
      assert.equal(wire.body.model, 'doubao-seed-evolving');
      assert.deepEqual(wire.body.response_format, { type: 'json_object' });
      assert.deepEqual(wire.body.thinking, { type: 'disabled' });
      assert.equal(wire.body.stream, false);
      assert.equal(wire.body.max_tokens, 4096);
      assert(
        wire.body.messages[0].content.includes('json'),
        'Ark JSON mode requires a json instruction in the input',
      );
      assert.equal(
        wire.body.messages[1].content.filter((part: any) => part.type === 'image_url').length,
        2,
      );
      const usage = store.get<any>('usage', completed.usageId!, 'system');
      if (index === 0) {
        assert.equal(completed.status, 'completed');
        assert.equal(completed.visualScore, 47);
        assert.equal(completed.normalizationNotes?.length, 4);
        assert.equal(completed.outputSha256, sha(reply.text));
      } else assert.equal(completed.status, 'failed');
      if (reply.status === 200) {
        assert.deepEqual(store.get('perception-output', submitted.id, 'owner'), {
          id: submitted.id,
          text: reply.text,
        });
        assert.equal(usage.status, 'completed');
        assert.equal(usage.totalTokens, 22);
        if (index > 0) {
          const before = structuredClone(usage);
          assert.throws(() => service.revalidate('owner', submitted.id));
          assert.deepEqual(store.get('usage', usage.id, 'system'), before);
          assert.equal(service.get('owner', submitted.id).status, 'failed');
          assert.deepEqual(store.get('perception-output', submitted.id, 'owner'), {
            id: submitted.id,
            text: reply.text,
          });
        }
      } else {
        assert.equal(usage.status, 'upstream_400');
        assert.equal(store.get('perception-output', submitted.id, 'owner'), undefined);
      }
      assert.equal((await service.submit('owner', request)).id, submitted.id);
      assert.equal(
        calls.length,
        index + 1,
        'same intent or invalid output cannot trigger a retry or JSON-mode fallback',
      );
    }
  } finally {
    await service.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('explicit local revalidation adds a versioned derivation only; old output, billed usage and invalid or unknown jobs never change or submit again', async (t) => {
  let networkRequests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    networkRequests++;
    throw Error('network is forbidden for local revalidation');
  });
  const root = await mkdtemp(join(tmpdir(), 'lm-perception-local-revalidation-'));
  const store = new Store(join(root, 'records.sqlite'));
  const seed = (
    id: string,
    text: string | undefined,
    status: PerceptionJob['status'] = 'failed',
    usageStatus = 'completed',
  ) => {
    const job = { ...scoreJob(id), status };
    store.put('perception-job', 'owner', { ...job, ownerId: 'owner', key: sha(id) });
    if (text !== undefined) store.put('perception-output', 'owner', { id, text });
    store.put('usage', 'system', {
      id: job.usageId!,
      userId: 'owner',
      capability: 'vision',
      model: job.model,
      status: usageStatus,
      promptTokens: 100,
      completionTokens: 35,
      totalTokens: 135,
      durationMs: 75,
      at: job.createdAt,
    });
    return job;
  };
  const raw = JSON.stringify(output());
  const original = seed('exact-old', raw);
  const originalRow = structuredClone(store.get('perception-job', original.id, 'owner'));
  const service = new PerceptionService(store, {
    authorize: () => {
      throw Error('local validation cannot authorize a new model call');
    },
  });
  try {
    assert.deepEqual(
      store.get('perception-job', original.id, 'owner'),
      originalRow,
      'constructing the new validator must not recalculate historical jobs',
    );
    assert.equal(store.list('perception-validation', 'owner').length, 0);
    const usage = structuredClone(store.get('usage', original.usageId!, 'system'));
    assert.throws(() => service.revalidate('foreign-owner', original.id), /不存在/);
    const checked = service.revalidate('owner', original.id);
    assert.equal(checked.status, 'completed');
    assert.equal(checked.visualScore, 47);
    assert.equal(checked.outputSha256, sha(raw));
    assert.equal(checked.normalizationNotes?.length, 4);
    assert.equal(checked.sourceVersion, original.sourceVersion);
    assert.equal(checked.referenceVersion, original.referenceVersion);
    assert.equal(checked.rubricVersion, original.rubricVersion);
    assert.deepEqual(store.get('perception-output', original.id, 'owner'), {
      id: original.id,
      text: raw,
    });
    assert.deepEqual(store.get('usage', original.usageId!, 'system'), usage);
    const validation = store.list<any>('perception-validation', 'owner')[0];
    assert.equal(validation.validatorVersion, perceptionValidatorVersion);
    assert.equal(validation.outputSha256, sha(raw));
    assert.equal(validation.networkRequests, 0);
    assert.deepEqual(validation.normalizationNotes, checked.normalizationNotes);
    assert.equal(validation.previousStatus, 'failed');
    assert.equal(validation.previousError, original.error);
    assert.throws(() => service.revalidate('owner', original.id), /仅可本机复核/);
    const conflict = output();
    conflict.scores[0].scoreReason++;
    const missingEvidence = output();
    missingEvidence.scores[0].evidenceIds = [];
    const unknownKey = { ...output(), inventedEvidence: 'must fail' };
    const negatives = [
      seed('bad-quote', malformedQuote()),
      seed('bad-comma', malformedComma()),
      seed('score-conflict', JSON.stringify(conflict)),
      seed('missing-evidence', JSON.stringify(missingEvidence)),
      seed('unknown-key', JSON.stringify(unknownKey)),
      seed('unknown-receipt', raw, 'unknown'),
      seed('unfinished-usage', raw, 'failed', 'unknown'),
      seed('no-original-response', undefined),
    ];
    for (const job of negatives) {
      const before = {
        job: structuredClone(store.get('perception-job', job.id, 'owner')),
        output: structuredClone(store.get('perception-output', job.id, 'owner')),
        usage: structuredClone(store.get('usage', job.usageId!, 'system')),
      };
      assert.throws(() => service.revalidate('owner', job.id));
      assert.deepEqual(store.get('perception-job', job.id, 'owner'), before.job);
      assert.deepEqual(store.get('perception-output', job.id, 'owner'), before.output);
      assert.deepEqual(store.get('usage', job.usageId!, 'system'), before.usage);
    }
    assert.equal(
      store.list('perception-validation', 'owner').length,
      1,
      'failed attempts cannot create accepted derivations',
    );
    assert.equal(networkRequests, 0);
  } finally {
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

const visionOutput = () => ({
  summary: 'Visible lineup and reward differences remain',
  observations: [{
    energy: '', evidenceId: 'actual-frame',
    text: 'The actual reward icon differs from the reference', confidence: 0.93,
  }],
  unknowns: ['Static frames cannot establish sound or motion'],
});
const visionJob = (): PerceptionJob => ({ ...scoreJob(), purpose: 'vision', rubricVersion: undefined });

test('only an empty energy annotation on ordinary vision preserves every actual observation and unknown', () => {
  const raw = JSON.stringify(visionOutput());
  const checked = validatePerceptionOutput(visionJob(), raw);
  assert.equal(checked.visualScore, undefined);
  assert.equal(checked.outputSha256, sha(raw));
  assert.deepEqual(checked.result, {
    ...visionOutput(),
    observations: visionOutput().observations.map(({ energy: _, ...observation }) => observation),
  });
  assert.deepEqual(checked.normalizationNotes, [
    'observations[0].energy: empty nonsemantic vision annotation',
  ]);
  for (const energy of [null, 0, false, ' ', 'high', {}, []])
    assert.throws(() => validatePerceptionOutput(visionJob(), JSON.stringify({
      ...visionOutput(), observations: [{ ...visionOutput().observations[0], energy }],
    })));
  for (const patch of [
    { unknownAnnotation: '' }, { evidenceId: 'invented' }, { confidence: 3 }, { text: '' },
  ])
    assert.throws(() => validatePerceptionOutput(visionJob(), JSON.stringify({
      ...visionOutput(), observations: [{ ...visionOutput().observations[0], ...patch }],
    })));
  for (const job of [scoreJob(), { ...visionJob(), purpose: 'audio' as const },
    { ...visionJob(), assetPromptReview: {} as any }])
    assert.throws(() => validatePerceptionOutput(job, raw));
});

test('empty vision annotation recovery requires complete native provenance and never resubmits or rewrites original archives', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-vision-empty-annotation-'));
  const store = new Store(join(root, 'records.sqlite'));
  let calls = 0;
  const raw = JSON.stringify(visionOutput());
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) { /* drain request */ }
    calls++;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      model: 'doubao-seed-evolving',
      choices: [{ message: { content: raw }, finish_reason: calls === 1 ? 'stop' : 'length' }],
      usage: { prompt_tokens: 12, completion_tokens: 16, total_tokens: 28 },
    }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const service = new PerceptionService(store, {
    arkKey: 'unbilled-fixture', authorize: () => {},
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
  });
  try {
    const submitted = await service.submit('owner', { ...input('empty-energy'), purpose: 'vision' });
    const completed = await service.wait('owner', submitted.id, 5);
    assert.equal(completed.status, 'completed');
    // Simulate the historical strict validator's rejection using a real native
    // response. Request/response/output/usage archives are never edited.
    const failed = {
      ...store.get<any>('perception-job', submitted.id, 'owner'),
      status: 'failed', result: undefined, outputSha256: undefined, normalizationNotes: undefined,
      error: 'Original validator rejected energy',
    };
    store.put('perception-job', 'owner', failed);
    const archives = () => JSON.stringify([
      ...['perception-request', 'perception-response', 'perception-output'].map((kind) =>
        store.get(kind, submitted.id, 'owner')),
      store.get('usage', completed.usageId!, 'system'),
    ]);
    const before = archives();
    for (const patch of [
      { status: 'unknown' }, { sourceVersion: sha('different-source') },
      { inputSha256: sha('different-input') }, { usageId: 'absent' },
      { inputManifest: [] }, { runId: 'other-run' },
    ]) {
      store.put('perception-job', 'owner', { ...failed, ...patch });
      assert.throws(() => service.revalidate('owner', submitted.id));
      assert.equal(archives(), before);
      assert.equal(store.list('perception-validation', 'owner').length, 0);
    }
    store.put('perception-job', 'owner', failed);
    assert.throws(() => service.revalidate('foreign', submitted.id), /不存在/);
    const recovered = service.revalidate('owner', submitted.id);
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.visualScore, undefined);
    assert.equal(recovered.outputSha256, sha(raw));
    assert.equal(archives(), before);
    const receipt = store.list<any>('perception-validation', 'owner')[0];
    assert.equal(receipt.previousError, failed.error);
    assert.equal(receipt.validatorVersion, perceptionValidatorVersion);
    assert.equal(receipt.networkRequests, 0);
    assert.deepEqual(receipt.normalizationNotes, recovered.normalizationNotes);
    const truncated = await service.submit('owner', { ...input('incomplete-energy'), purpose: 'vision' });
    assert.equal((await service.wait('owner', truncated.id, 5)).status, 'failed');
    assert.throws(() => service.revalidate('owner', truncated.id), /完整响应/);
    assert.equal(calls, 2, 'only the two original submissions contacted the provider');
    assert.equal(store.list('perception-validation', 'owner').length, 1);
  } finally {
    await service.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
