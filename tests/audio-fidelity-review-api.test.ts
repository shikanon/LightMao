import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createApi } from '../apps/api/server.ts';

test('the authenticated audio API requires explicit independent, complete and exactly bound fidelity verdicts', { timeout: 25000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-audio-fidelity-api-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const wav = Buffer.alloc(44 + 4800);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
  wav.writeUInt32LE(4800, 40);
  for (let index = 0; index < 2400; index++) wav.writeInt16LE(index % 2 ? -8192 : 8192, 44 + index * 2);
  const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
  const projectId = randomUUID(), sessionId = randomUUID(), runId = randomUUID();
  const actual = { evidenceId: 'actual-audio', sha256: digest(wav), bytes: wav.length, offsetSeconds: 2, durationSeconds: 0.1 };
  const reference = { ...actual, evidenceId: 'reference-audio', offsetSeconds: 0.3 };
  const context = {
    version: 'game-audio-fidelity-v1',
    projectId, sessionId, referenceId: randomUUID(), playtestId: randomUUID(), clipId: 'audio-0',
    sourceVersion: digest('source'), referenceVersion: digest('reference'),
    manifestSha256: digest('native-audio-manifest'), actual, reference,
  };
  const span = (sample: typeof actual) => ({
    evidenceId: sample.evidenceId, description: 'Synthetic alternating tone, identical in this bounded sample',
    startSeconds: sample.offsetSeconds, endSeconds: sample.offsetSeconds + sample.durationSeconds,
  });
  const faithful = () => ({
    version: 'game-audio-fidelity-v1', decision: 'faithful',
    criteria: ['music', 'effects', 'speech', 'mix', 'timing'].map((criterion) => ({
      criterion, status: 'matched', confidence: 0.98, actual: span(actual), reference: span(reference),
    })),
    uncertainties: [],
  });
  let mode = 'faithful', calls = 0;
  const systemPrompts: string[] = [];
  const provider = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const packet = JSON.parse(raw);
    calls++;
    systemPrompts.push(packet.messages[0].content);
    const review: any = faithful();
    if (mode === 'missing') review.criteria.pop();
    if (mode === 'difference') review.criteria[0].status = 'different';
    if (mode === 'weak') review.criteria[4].confidence = 0.4;
    if (mode === 'unknown') review.uncertainties.push('Cannot confirm sound event correspondence');
    if (mode === 'partial') review.criteria[0].actual.endSeconds -= 0.05;
    if (mode === 'wrong-evidence') review.criteria[0].actual.evidenceId = 'reference-audio';
    const result = {
      summary: 'Disposable sound protocol fixture',
      observations: [actual, reference].map((sample) => ({
        evidenceId: sample.evidenceId, text: 'Heard the supplied synthetic tone', confidence: 0.98,
        startSeconds: sample.offsetSeconds, endSeconds: sample.offsetSeconds + sample.durationSeconds,
      })),
      unknowns: [],
      ...(mode === 'missing-verdict' ? {} : { audioFidelityReview: review }),
    };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ finish_reason: mode === 'truncated' ? 'length' : 'stop', message: { content: JSON.stringify(result) } }],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    }));
  });
  await new Promise<void>((ready) => provider.listen(0, '127.0.0.1', ready));
  t.after(async () => {
    provider.closeAllConnections();
    await new Promise<void>((done) => provider.close(() => done()));
  });
  const api = await createApi({
    dataDir: join(directory, 'api'), demo: true, arkKey: 'unpaid-audio-fidelity-fixture',
    arkBase: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
  });
  t.after(() => api.app.close());
  const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  const headers = { authorization: 'Bearer ' + auth.token };
  const input = () => ({
    requestId: randomUUID(), projectId, sessionId, runId, purpose: 'audio',
    sourceVersion: context.sourceVersion, referenceVersion: context.referenceVersion,
    question: 'Compare only these supplied WAV samples',
    frames: [], audios: [actual, reference].map((sample) => ({
      id: sample.evidenceId, offsetSeconds: sample.offsetSeconds, durationSeconds: sample.durationSeconds,
      format: 'wav', data: wav.toString('base64'),
    })),
    audioFidelityReview: context,
  });
  const submitted = await api.app.inject({ method: 'POST', url: '/api/perception', headers, payload: input() });
  assert.equal(submitted.statusCode, 202, submitted.body);
  const originalId = submitted.json().id;
  await api.perception.wait(auth.user.id, originalId, 5);
  const original = api.perception.get(auth.user.id, originalId);
  assert.equal(original.status, 'completed', JSON.stringify(original));
  assert.equal(original.result?.audioFidelityReview?.decision, 'faithful');
  assert.equal(original.audioFidelityReview?.contextSha256, digest(JSON.stringify(context)));
  assert(systemPrompts[0].includes('music'));
  assert(systemPrompts[0].includes('actual-audio'));
  const archive = api.store.get('perception-response', originalId, auth.user.id);
  for (const variant of ['missing', 'difference', 'weak', 'unknown', 'partial', 'wrong-evidence', 'missing-verdict', 'truncated', 'ordinary']) {
    mode = variant;
    const payload: any = input();
    if (variant === 'ordinary') delete payload.audioFidelityReview;
    const response = await api.app.inject({ method: 'POST', url: '/api/perception', headers, payload });
    assert.equal(response.statusCode, 202, response.body);
    await api.perception.wait(auth.user.id, response.json().id, 5);
    const job = api.perception.get(auth.user.id, response.json().id);
    assert.equal(job.status, 'failed', variant + ': ' + JSON.stringify(job));
    assert.equal(job.result, undefined, 'invalid claims never install a successful verdict');
    if (variant === 'truncated')
      assert.throws(() => api.perception.revalidate(auth.user.id, job.id), /完整/);
  }
  const beforeInvalid = calls;
  for (const field of ['sha256', 'offsetSeconds', 'durationSeconds', 'projectId', 'sourceVersion']) {
    const payload: any = input();
    const changed = structuredClone(context);
    if (field === 'projectId') changed.projectId = randomUUID();
    else if (field === 'sourceVersion') changed.sourceVersion = digest('foreign-source');
    else (changed.actual as any)[field] = field === 'sha256' ? digest('changed-audio') : 9;
    payload.audioFidelityReview = changed;
    assert.equal((await api.app.inject({ method: 'POST', url: '/api/perception', headers, payload })).statusCode, 400, field);
  }
  const missingReference = input();
  missingReference.audios.pop();
  assert.equal((await api.app.inject({ method: 'POST', url: '/api/perception', headers, payload: missingReference })).statusCode, 400);
  const falseDuration = input();
  falseDuration.audioFidelityReview = structuredClone(context);
  for (const audio of falseDuration.audios) audio.durationSeconds = 0.2;
  falseDuration.audioFidelityReview.actual.durationSeconds = 0.2;
  falseDuration.audioFidelityReview.reference.durationSeconds = 0.2;
  assert.equal((await api.app.inject({
    method: 'POST', url: '/api/perception', headers, payload: falseDuration,
  })).statusCode, 400, 'a matching declared manifest cannot replace actual PCM frame duration');
  assert.equal(calls, beforeInvalid, 'unbound inputs are refused before provider submission');
  assert.deepEqual(api.store.get('perception-response', originalId, auth.user.id), archive, 'later failures never rewrite original archives');
});
