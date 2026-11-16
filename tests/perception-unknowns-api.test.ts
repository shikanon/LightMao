import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { Store } from '../packages/shared/store.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { visualCriteria, type PerceptionJob } from '../packages/shared/perception.ts';
import type { User } from '../packages/shared/types.ts';
import { PerceptionService, registerPerceptionRoutes } from '../apps/api/perception.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const unknowns = '  Audio was not supplied; continuous actions and unseen frames remain unknown.  ';
const note = 'unknowns: original string retained as one array item';
const png = encodePng({ width: 1, height: 1, data: Uint8Array.of(120, 50, 20, 255) }).toString('base64');
const input = (purpose: 'vision' | 'score' = 'vision') => ({
  requestId: randomUUID(), projectId: 'unpaid-project', sessionId: 'unpaid-session',
  runId: 'unpaid-run', purpose, question: 'Local protocol fixture only; no fidelity finding.',
  frames: (purpose === 'score' ? ['reference-frame', 'actual-frame'] : ['actual-frame'])
    .map(id => ({ id, seconds: 0, mime: 'image/png', data: png })),
  ...(purpose === 'score' ? { sourceVersion: sha('source'), referenceVersion: sha('reference') } : {}),
});
const output = (uncertainties: unknown = unknowns) => ({
  summary: 'Local unpaid HTTP fixture; no quality conclusion.',
  observations: [{ evidenceId: 'actual-frame', text: 'Protocol fixture observation.', confidence: 0.5 }],
  unknowns: uncertainties,
});

async function fixture(owner = randomUUID()) {
  const root = await mkdtemp(join(tmpdir(), 'lm-unknowns-api-'));
  const store = new Store(join(root, 'fixture.sqlite'));
  const calls: unknown[] = [];
  let rawText = JSON.stringify(output()), finishReason = 'stop', authorizations = 0;
  const upstream = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    calls.push(JSON.parse(raw));
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({
      id: 'unpaid-response', model: 'unpaid-model',
      usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 },
      choices: [{ finish_reason: finishReason, message: { role: 'assistant', content: rawText } }],
    }));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const service = new PerceptionService(store, {
    arkKey: 'unpaid-fixture-key',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    authorize: () => { authorizations++; },
  });
  const api = Fastify();
  api.setErrorHandler((error, _request, reply) => reply.code(
    error instanceof ZodError ? 422 : (error as { statusCode?: number }).statusCode || 422,
  ).send({ error: error instanceof Error ? error.message : 'Fixture failure' }));
  registerPerceptionRoutes(api, service, request => ({
    id: (request as { headers: Record<string, unknown> }).headers.authorization === 'Bearer fixture-owner'
      ? owner : 'foreign-owner',
  }) as User);
  const headers = { authorization: 'Bearer fixture-owner' };
  const recover = (id: string, selectedHeaders = headers) =>
    api.inject({ method: 'POST', url: `/api/perception/${id}/revalidate`, headers: selectedHeaders });
  return {
    owner, store, service, calls, recover,
    authorizations: () => authorizations,
    respond(text: string, finish = 'stop') { rawText = text; finishReason = finish; },
    async submit(body: unknown = input()) {
      const response = await api.inject({ method: 'POST', url: '/api/perception',
        headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
      assert.equal(response.statusCode, 202, response.body);
      const id = response.json().id;
      const settled = await api.inject({ method: 'GET', url: `/api/perception/${id}?wait=25`, headers });
      assert.equal(settled.statusCode, 200, settled.body);
      return settled.json<PerceptionJob>();
    },
    async close() {
      await service.close();
      await api.close();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('actual HTTP observation preserves singleton uncertainty verbatim and authenticates explicit local recovery', async () => {
  const f = await fixture();
  try {
    const raw = JSON.stringify(output());
    f.respond(raw);
    const settled = await f.submit();
    assert.equal(settled.status, 'completed', JSON.stringify(settled));
    assert.deepEqual(settled.result!.unknowns, [unknowns]);
    assert.deepEqual(settled.result!.observations, output().observations);
    assert.deepEqual(settled.normalizationNotes, [note]);
    assert.equal(settled.visualScore, undefined);
    assert.equal(settled.outputSha256, sha(raw));
    assert.equal(f.calls.length, 1);
    const archived = () => ['perception-request', 'perception-response', 'perception-output'].map(kind =>
      f.store.get(kind, settled.id, f.owner));
    const originals = structuredClone(archived());
    assert.deepEqual(f.store.get('perception-output', settled.id, f.owner), { id: settled.id, text: raw });
    const internal = f.store.get<{ id: string; [key: string]: unknown }>('perception-job', settled.id, f.owner)!;
    const { result: _result, normalizationNotes: _notes, ...failed } = internal;
    f.store.put('perception-job', f.owner, { ...failed, status: 'failed', error: 'Original fixture schema failure' });
    const authorizationCount = f.authorizations();
    const recovered = await f.recover(settled.id);
    assert.equal(recovered.statusCode, 200, recovered.body);
    assert.deepEqual(recovered.json().result, settled.result);
    assert.equal(f.calls.length, 1);
    assert.equal(f.authorizations(), authorizationCount, 'Revalidation cannot authorize a new model request');
    assert.deepEqual(archived(), originals, 'Original paid-response equivalents are immutable');
    const validation = f.store.list<Record<string, unknown>>('perception-validation', f.owner);
    assert.equal(validation.length, 1);
    assert.equal(validation[0].previousStatus, 'failed');
    assert.equal(validation[0].previousError, 'Original fixture schema failure');
    assert.equal(validation[0].outputSha256, sha(raw));
    assert.equal(validation[0].networkRequests, 0);
    assert.equal(validation[0].validatorVersion, 'perception-v1.15-ordinary-unknowns-envelope');
  } finally { await f.close(); }
});

test('singleton conversion requires a complete response and authenticated archives, never a guessed retry', async () => {
  const f = await fixture();
  try {
    for (const finish of ['length', 'content_filter', 'unknown']) {
      f.respond(JSON.stringify(output()), finish);
      const job = await f.submit();
      assert.equal(job.status, 'failed', finish);
      const failed = structuredClone(f.store.get('perception-job', job.id, f.owner));
      const recovered = await f.recover(job.id);
      assert.equal(recovered.statusCode, 409, recovered.body);
      assert.deepEqual(f.store.get('perception-job', job.id, f.owner), failed);
    }
    const mutations: Array<[string, (value: any) => void]> = [
      ['request', value => { value.scope.projectId = 'different-project'; }],
      ['response', value => { value.finishReason = 'length'; }],
      ['output', value => { value.text += ' '; }],
      ['usage', value => { value.status = 'unknown'; }],
    ];
    for (const [target, mutate] of mutations) {
      f.respond(JSON.stringify(output()));
      const job = await f.submit();
      const internal = f.store.get<any>('perception-job', job.id, f.owner);
      f.store.put('perception-job', f.owner, { ...internal, status: 'failed', result: undefined });
      const kind = target === 'usage' ? 'usage' : 'perception-' + target;
      const id = target === 'usage' ? job.usageId! : job.id;
      const owner = target === 'usage' ? 'system' : f.owner;
      const original = f.store.get<any>(kind, id, owner);
      const changed = structuredClone(original);
      mutate(changed);
      f.store.put(kind, owner, changed);
      assert.equal((await f.recover(job.id)).statusCode, 409, target);
      f.store.put(kind, owner, original);
      assert.equal((await f.recover(job.id, { authorization: 'Bearer foreign-owner' })).statusCode, 404);
      assert.equal((await f.recover(job.id)).statusCode, 200, target);
    }
    assert.equal(f.calls.length, 7, 'Only seven explicit unpaid submissions, no recovery replay');
  } finally { await f.close(); }
});

test('ordinary observation normalization preserves schema limits and cannot admit score or review authority', async () => {
  const f = await fixture();
  try {
    const refusals: Array<[string, unknown]> = [
      ['blank', output('   ')], ['oversized', output('x'.repeat(601))],
      ['null', output(null)], ['number', output(1)], ['object', output({ text: unknowns })],
      ['invented-evidence', { ...output(), observations: [
        { ...output().observations[0], evidenceId: 'not-in-this-input' },
      ] }],
      ['unknown-field', { ...output(), accepted: true }],
      ['review-escalation', { ...output(), assetPromptReview: { decision: 'aligned' } }],
      ['audio-escalation', { ...output(), audioFidelityReview: { decision: 'faithful' } }],
    ];
    for (const [name, value] of refusals) {
      f.respond(JSON.stringify(value));
      const job = await f.submit();
      assert.equal(job.status, 'failed', name);
      assert.equal(job.result, undefined, name);
      assert.equal(job.visualScore, undefined, name);
      const callCount = f.calls.length;
      assert.equal((await f.recover(job.id)).statusCode, 422, name);
      assert.equal(f.calls.length, callCount);
    }
    f.respond(JSON.stringify({
      ...output(), scores: visualCriteria.map(c => ({
        criterion: c.id, score: 95, band: 'faithful',
        evidenceIds: ['actual-frame', 'reference-frame'], reason: 'Unpaid fixture only.',
      })),
    }));
    const score = await f.submit(input('score'));
    assert.equal(score.status, 'failed');
    assert.equal(score.visualScore, undefined);
    assert.equal((await f.recover(score.id)).statusCode, 422);
    for (const value of [output([]), output(['Original array stays unchanged.']), output('x'.repeat(600))]) {
      f.respond(JSON.stringify(value));
      const job = await f.submit();
      assert.equal(job.status, 'completed', JSON.stringify(job));
      assert.deepEqual(job.result!.unknowns, typeof value.unknowns === 'string' ? [value.unknowns] : value.unknowns);
    }
  } finally { await f.close(); }
});

test('actual ordinary audio HTTP path preserves transcript and timing while rejecting out-of-window claims', async () => {
  const f = await fixture();
  try {
    const wav = Buffer.alloc(44 + 16000 * 2);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(32000, 40);
    for (let n = 0; n < 16000; n++) wav.writeInt16LE(Math.round(1000 * Math.sin(n * .1)), 44 + n * 2);
    const audioInput = () => ({
      requestId: randomUUID(), projectId: 'unpaid-project', purpose: 'audio',
      question: 'Unpaid audio protocol fixture; no fidelity judgment.',
      audios: [{ id: 'reference-audio', offsetSeconds: 8, durationSeconds: 1,
        format: 'wav', data: wav.toString('base64') }],
    });
    const observation = { evidenceId: 'reference-audio', text: 'Unpaid protocol fixture.',
      confidence: .5, startSeconds: 8, endSeconds: 9, transcript: 'Fixture transcript.' };
    const raw = JSON.stringify({ ...output(), observations: [observation] });
    f.respond(raw);
    const job = await f.submit(audioInput());
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.deepEqual(job.result!.observations, [observation]);
    assert.deepEqual(job.result!.unknowns, [unknowns]);
    assert.equal(job.outputSha256, sha(raw));
    assert.equal(job.visualScore, undefined);
    for (const fields of [
      { endSeconds: 9.01 }, { startSeconds: 7.9 },
      { startSeconds: 8.8, endSeconds: 8.2 }, { timeBasis: 'clip-relative' },
    ]) {
      f.respond(JSON.stringify({ ...output(), observations: [{ ...observation, ...fields }] }));
      const failed = await f.submit(audioInput());
      assert.equal(failed.status, 'failed');
      assert.equal(failed.result, undefined);
      assert.notEqual((await f.recover(failed.id)).statusCode, 200);
    }
    assert.equal(f.calls.length, 5);
  } finally { await f.close(); }
});

const sourceDb = process.env.LIGHTMAO_UNKNOWN_OBSERVATION_SOURCE_DB;
test('copied original native video failure recovers through API without changing or replaying the evaluated case',
  { skip: !sourceDb }, async t => {
    const source = new DatabaseSync(sourceDb!, { readOnly: true });
    const id = 'afdfd6cc-5808-4b07-9beb-68d83efeac5a';
    const owner = '8e798133-856b-442a-a1d8-0d3e6aab4b2f';
    const get = (kind: string, key = id, selectedOwner = owner) => {
      const row = source.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(kind, key, selectedOwner);
      assert.equal(typeof row?.data, 'string');
      return row!.data as string;
    };
    const jobText = get('perception-job'), job = JSON.parse(jobText);
    assert.equal(job.status, 'failed');
    assert.equal(job.purpose, 'vision');
    assert.equal(job.inputManifest[0].kind, 'video');
    const entries = ['perception-job', 'perception-request', 'perception-response', 'perception-output']
      .map(kind => ({ kind, id, owner, text: get(kind) }));
    entries.push({ kind: 'usage', id: job.usageId, owner: 'system', text: get('usage', job.usageId, 'system') });
    const f = await fixture(owner);
    try {
      const originals = entries.map(e => JSON.parse(e.text));
      for (const [index, entry] of entries.entries()) f.store.put(entry.kind, entry.owner, originals[index]);
      const raw = JSON.parse(get('perception-output')).text;
      assert.equal(sha(raw), '7e67341ecbc0b195056a34a66d230b8887aec51a4492050e918d8ffbe8758aa3');
      const parsed = JSON.parse(raw);
      const recovered = await f.recover(id);
      assert.equal(recovered.statusCode, 200, recovered.body);
      const result = recovered.json<PerceptionJob>();
      assert.deepEqual(result.result!.unknowns, [parsed.unknowns]);
      assert.deepEqual(result.result!.observations, parsed.observations.map((o: any) => ({
        ...o, timeBasis: 'source-absolute',
      })));
      assert.equal(result.result!.summary, parsed.summary);
      assert.equal(result.visualScore, undefined);
      assert.equal(result.outputSha256, sha(raw));
      assert.equal(f.calls.length, 0);
      assert.equal(f.authorizations(), 0);
      for (const entry of entries) {
        assert.equal(get(entry.kind, entry.id, entry.owner), entry.text, 'Original source SQLite record changed');
        if (entry.kind !== 'perception-job')
          assert.deepEqual(f.store.get(entry.kind, entry.id, entry.owner), JSON.parse(entry.text));
      }
      const invalid = structuredClone(parsed);
      invalid.observations[0].endSeconds = 13;
      // Test altered output only in our disposable copy, retaining its old signed receipt.
      f.store.put('perception-job', owner, job);
      f.store.put('perception-output', owner, { id, text: JSON.stringify(invalid) });
      assert.notEqual((await f.recover(id)).statusCode, 200, 'Tampered/out-of-range observation cannot be admitted');
      t.diagnostic(JSON.stringify({ originalOutputSha256: sha(raw), observations: parsed.observations.length,
        sourceReadOnly: true, fixtureRecoveryOnly: true, providerRequests: 0, fidelityAcceptance: false }));
    } finally { await f.close(); source.close(); }
  });
