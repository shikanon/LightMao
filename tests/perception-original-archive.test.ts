import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Store } from '../packages/shared/store.ts';
import { PerceptionService, registerPerceptionRoutes } from '../apps/api/perception.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { authenticatePerceptionOriginalArchive } from '../apps/agent/perception-original-archive.ts';
import { snapshotRequiredRuleSources } from '../apps/agent/game-required-rule-source.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const png = encodePng({ width: 2, height: 2, data: Buffer.from([
  180, 90, 40, 255, 20, 140, 90, 255, 40, 80, 160, 255, 220, 200, 80, 255,
]) });
function wav() {
  const output = Buffer.alloc(44 + 4800);
  output.write('RIFF'); output.writeUInt32LE(output.length - 8, 4); output.write('WAVE', 8);
  output.write('fmt ', 12); output.writeUInt32LE(16, 16); output.writeUInt16LE(1, 20);
  output.writeUInt16LE(1, 22); output.writeUInt32LE(24000, 24); output.writeUInt32LE(48000, 28);
  output.writeUInt16LE(2, 32); output.writeUInt16LE(16, 34); output.write('data', 36);
  output.writeUInt32LE(output.length - 44, 40);
  return output;
}
const audio = wav();
const monitored = [
  'apps/api/perception.ts', 'apps/agent/reference-media.ts',
  'apps/agent/perception-original-archive.ts', 'packages/shared/perception-originals.ts',
  'packages/shared/perception.ts', 'packages/shared/store.ts',
  'packages/shared/audio-frame-order-clock.ts', 'packages/shared/wav.ts', 'packages/shared/video-evidence.ts',
  'apps/agent/game-required-rule-reference.ts', 'apps/agent/game-required-rule-source.ts',
  'apps/agent/game-contract-review.ts', 'apps/agent/game-contract-audio-evidence.ts',
  'apps/agent/game-contract-video-evidence.ts', 'tests/perception-original-archive.test.ts',
];
async function fixture(t: any) {
  const root = await mkdtemp('/tmp/lm-perception-original-');
  const store = new Store(join(root, 'backend.sqlite')), local = new Store(join(root, 'local.sqlite'));
  const owner = randomUUID(), project = randomUUID(), session = randomUUID(), referenceId = randomUUID();
  const source = Buffer.from('Explicit free source substitute, not the supplied game recording.');
  const sourceSha = sha(source);
  const folder = join(root, 'reference-media', sha(owner), referenceId);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'original'), source);
  await writeFile(join(folder, 'seen.jpg'), png);
  await writeFile(join(folder, 'sound.wav'), audio);
  const native: any[] = [], gets: any[] = [];
  let replyText: string | undefined, finish = 'stop', status = 200, afterOriginalGet = () => {};
  const upstream = createServer(async (request, response) => {
    assert.equal(request.method, 'POST');
    let requestText = '';
    for await (const chunk of request) requestText += chunk;
    const body = JSON.parse(requestText), evidence = JSON.parse(body.messages[1].content[0].text).evidence;
    const output = replyText ?? JSON.stringify({ summary: 'Free authored observation, semantics not verified',
      observations: [{ evidenceId: evidence[0].id, text: 'Authored original signal', confidence: .6 }],
      unknowns: ['Unverified complete rule semantics'] });
    const responseText = JSON.stringify({ id: 'free-native-response', model: 'free-native-model',
      choices: [{ finish_reason: finish, message: { role: 'assistant', content: output } }],
      usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 } });
    const job = store.list<any>('perception-job', owner).at(-1)!;
    native.push({ jobId: job.id, requestText, responseText, status,
      requestAtArrival: store.get('perception-request', job.id, owner) });
    response.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'free-native-request' });
    response.end(responseText);
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const service = new PerceptionService(store, {
    arkKey: 'explicit-free-local-key', arkBase: `http://127.0.0.1:${(upstream.address() as any).port}`,
    authorize: caller => assert.equal(caller, owner),
  });
  const api = Fastify();
  api.setErrorHandler((error: any, _request, reply) => reply.code(error.statusCode || 422).send({ error: error.message }));
  registerPerceptionRoutes(api, service, request => ({
    id: (request as any).headers.authorization === 'Bearer free-owner' ? owner : 'foreign-owner',
  }) as any);
  api.addHook('onSend', async (request, _reply, payload) => {
    if (request.method === 'GET') gets.push({ method: request.method, path: request.url,
      responseText: String(payload) });
    return payload;
  });
  api.addHook('onResponse', async request => {
    if (request.url.endsWith('/originals') ||
      request.headers.accept === 'application/vnd.lightmao.perception-native-originals+json') afterOriginalGet();
  });
  const backend = await api.listen({ host: '127.0.0.1', port: 0 });
  const headers = { authorization: 'Bearer free-owner' };
  const references = new ReferenceMediaService(local, root, { requireAccess: async (p: string, o: string) => {
    assert.equal(p, project); assert.equal(o, owner);
  } } as any, { spawn: () => assert.fail('Archive reads cannot decode') } as any, backend, {} as any);
  await (references as any).readiness;
  const input = (purpose: 'vision' | 'audio' = 'vision', requestId = randomUUID()) => ({
    requestId, projectId: project, sessionId: session, runId: 'free-original-run', purpose,
    question: 'Describe only these original samples', sourceVersion: sourceSha,
    ...(purpose === 'vision' ? { frames: [{ id: 'reference-seen', seconds: 2, mime: 'image/png', data: png.toString('base64') }] }
      : { audios: [{ id: 'sound', offsetSeconds: 0, durationSeconds: .1, format: 'wav', data: audio.toString('base64') }] }),
  });
  const submit = async (raw = input()) => {
    const job = await service.submit(owner, raw);
    return service.wait(owner, job.id, 5);
  };
  const get = async (id: string, foreign = false) => {
    const response = await fetch(backend + '/api/perception/' + id + '/originals', {
      headers: foreign ? { authorization: 'Bearer foreign-owner' } : headers,
    });
    return { status: response.status, text: await response.text(), cache: response.headers.get('cache-control') };
  };
  let ref: any;
  const reference = async () => {
    const jobs = [];
    for (const purpose of ['vision', 'audio'] as const)
      jobs.push(await submit(input(purpose, `reference:${referenceId}:${purpose}`)));
    ref = { id: referenceId, ownerId: owner, projectId: project, name: 'Free original archive source',
      status: 'ready', mime: 'video/mp4', bytes: source.length, sha256: sourceSha,
      createdAt: '2026-11-19T00:00:00Z', width: 2, height: 2, durationSeconds: 3,
      hasVideo: true, hasAudio: true,
      frames: [{ id: 'seen', bytes: png.length, sha256: sha(png), seconds: 2 }],
      audios: [{ id: 'sound', bytes: audio.length, sha256: sha(audio), offsetSeconds: 0, durationSeconds: .1 }],
      analyses: jobs.map(job => ({ purpose: job.purpose, jobId: job.id, status: 'queued' })),
    };
    local.put('reference-media', owner, ref);
    return jobs;
  };
  const load = (signal = new AbortController().signal) =>
    references.requiredRuleReferences(owner, project, [referenceId], 'free-owner', signal);
  const goal: any = { id: randomUUID(), projectId: project, sessionId: session, contractHash: sha('free-goal'),
    objective: '复刻完整选定参考中的游戏规则', status: 'active', userConstraints: [] };
  const snapshot = (data: any) => snapshotRequiredRuleSources({
    owner, projectId: project, sessionId: session, goal, selectedReferenceIds: [referenceId], ...data,
  }, local);
  t.after(async () => {
    await writeFile(join(root, 'control-originals.json'), JSON.stringify({
      owner, project, session, referenceId, backend, goal, native, gets, source: { bytes: source.length, sha256: sourceSha },
      scope: 'free-saved-native-archives-only', mainSdkValidated: false, wholeGameVerified: false,
    }));
    await references.close(); await service.close(); await api.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    store.close(); local.close();
    if (process.env.LIGHTMAO_KEEP_PERCEPTION_ORIGINAL_FIXTURE === '1') console.log('perception-originals=' + root);
    else await rm(root, { recursive: true, force: true });
  });
  const files = await Promise.all(monitored.map(async path => {
    const raw = await readFile(new URL('../' + path, import.meta.url));
    return { path, bytes: raw.length, sha256: sha(raw) };
  }));
  await writeFile(join(root, 'protocol-runtime-files.json'), JSON.stringify({ files }));
  return { root, store, local, owner, project, session, referenceId, native, gets, input, submit, get, reference, load, snapshot,
    service, backend, goal, response: (text: string | undefined, ended = 'stop', http = 200) => {
      replyText = text; finish = ended; status = http;
    }, onOriginalGet: (action: () => void) => { afterOriginalGet = action; } };
}

test('actual original GET retains exact six SQLite records and independently reconstructs the original wire', async t => {
  const f = await fixture(t), job = await f.submit(), before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  (f.service as any).schedule = () => assert.fail('Original GET must not schedule');
  const original = await f.get(job.id);
  assert.equal(original.status, 200); assert.equal(original.cache, 'no-store');
  const result = authenticatePerceptionOriginalArchive(original.text, f.owner, job);
  assert.equal(result.status, 'recorded-archives-authenticated');
  assert.equal(result.responseEnvelopeValidation, 'not-archived');
  assert.equal(result.request.requestBodySha256, sha(f.native[0].requestText));
  for (const record of JSON.parse(original.text).records) {
    const row = f.store.db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(record.kind, record.id) as any;
    assert.equal(record.text, row.data); assert.equal(record.sha256, sha(row.data));
  }
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
  assert.equal(f.native.length, 1);
  await writeFile(join(f.root, 'authentication.json'), JSON.stringify(result));
});

test('owner isolation and queued or missing originals never invoke scheduling or repair', async t => {
  const f = await fixture(t), job = await f.submit();
  const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  assert.equal((await f.get(job.id, true)).status, 404);
  assert.equal((await f.get('invalid')).status, 400);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
  const id = randomUUID();
  f.store.put('perception-job', f.owner, { ...f.store.get<any>('perception-job', job.id, f.owner),
    id, status: 'queued', usageId: undefined, result: undefined, outputSha256: undefined });
  (f.service as any).schedule = () => assert.fail('Queued original reads must not schedule');
  const missing = await f.get(id);
  assert.equal(missing.status, 200);
  assert.equal(JSON.parse(missing.text).records.length, 1);
  assert.throws(() => authenticatePerceptionOriginalArchive(missing.text, f.owner, { ...job, id }), /缺行/u);
  const internal = f.store.get<any>('perception-job', job.id, f.owner);
  f.store.put('usage', 'system', { id: 'foreign-usage', userId: 'foreign-owner', perceptionJobId: job.id, status: 'completed' });
  f.store.put('perception-job', f.owner, { ...internal, usageId: 'foreign-usage' });
  const foreignUsage = await f.get(job.id);
  assert(!JSON.parse(foreignUsage.text).records.some((row: any) => row.kind === 'usage'));
  assert.equal(f.native.length, 1);
});

test('independent archive verification rejects changed input, rehashed request, output, usage and reported result', async t => {
  const f = await fixture(t);
  const mutations: Array<{ kind: string; rehash?: boolean; change: (row: any) => void }> = [
    { kind: 'perception-input', change: row => { row.input.question = 'different original question'; } },
    { kind: 'perception-request', rehash: true, change: row => { row.scope.projectId = randomUUID(); } },
    { kind: 'perception-request', rehash: true, change: row => { row.requestBodySha256 = sha('different wire'); } },
    { kind: 'perception-response', rehash: true, change: row => { row.finishReason = 'length'; } },
    { kind: 'perception-output', change: row => { row.text += ' '; } },
    { kind: 'usage', change: row => { row.totalTokens++; } },
    { kind: 'perception-job', change: row => { row.result.observations[0].text = 'fabricated result'; } },
  ];
  for (const mutation of mutations) {
    const job = await f.submit(), id = mutation.kind === 'usage' ? job.usageId! : job.id;
    const owner = mutation.kind === 'usage' ? 'system' : f.owner;
    const row = f.store.get<any>(mutation.kind, id, owner);
    mutation.change(row);
    if (mutation.rehash) { const { sha256: _, ...body } = row; row.sha256 = sha(JSON.stringify(body)); }
    f.store.put(mutation.kind, owner, row);
    const original = await f.get(job.id);
    assert.equal(original.status, 200);
    assert.throws(() => authenticatePerceptionOriginalArchive(original.text, f.owner,
      mutation.kind === 'perception-job' ? f.service.get(f.owner, job.id) : job), /不符/u, mutation.kind);
  }
  assert.equal(f.native.length, mutations.length);
});

test('non-stop and HTTP-rejected native replies retain saved failures without any retry', async t => {
  const f = await fixture(t);
  for (const finish of ['length', 'content_filter', 'unknown']) {
    f.response(undefined, finish);
    const job = await f.submit(), raw = await f.get(job.id);
    assert.equal(JSON.parse(raw.text).records.find((row: any) => row.kind === 'perception-response') !== undefined, true);
    assert.throws(() => authenticatePerceptionOriginalArchive(raw.text, f.owner, job));
  }
  f.response(undefined, 'stop', 503);
  const failed = await f.submit(), original = await f.get(failed.id);
  assert.equal(failed.status, 'failed');
  assert.equal(JSON.parse(original.text).records.length, 5);
  assert.throws(() => authenticatePerceptionOriginalArchive(original.text, f.owner, failed));
  assert.equal(f.native.length, 4);
});

test('original ordinary uncertainty, empty vision annotation and audio boundary normalization remain exact', async t => {
  const f = await fixture(t);
  const outputs = [
    { purpose: 'vision' as const, text: JSON.stringify({ summary: 'Authored still',
      observations: [{ evidenceId: 'reference-seen', text: 'Original visible signal', confidence: .5, energy: '',
        startSeconds: 2, startSeconds_legacy: 2 }], unknowns: 'Exact original unknown uncertainty' }) },
    { purpose: 'audio' as const, text: JSON.stringify({ summary: 'Authored audio',
      observations: [{ evidenceId: 'sound', text: 'Original audio signal', confidence: .5, endSeconds: .104 }],
      unknowns: ['Uncertain original audio event', 'Uncertain original audio event'] }) },
  ];
  for (const output of outputs) {
    f.response(output.text);
    const job = await f.submit(f.input(output.purpose)), original = await f.get(job.id);
    assert.equal(job.status, 'completed');
    const result = authenticatePerceptionOriginalArchive(original.text, f.owner, job);
    assert.equal(result.output.text, output.text);
    assert.equal(result.outputSha256, sha(output.text));
  }
  assert.equal(f.native.length, 2);
});

test('reference adapter authenticates native saved archives while keeping the full response and semantics gaps', async t => {
  const f = await fixture(t);
  await f.reference();
  const beforeBackend = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  const beforeReference = f.local.get('reference-media', f.referenceId, f.owner);
  const data = await f.load(), packet = f.snapshot(data);
  assert.equal(data.hostReferenceEvidence.providerArchiveValidation, 'recorded-archives-authenticated');
  assert.equal(data.hostReferenceEvidence.responseEnvelopeValidation, 'complete-native-response-authenticated');
  assert(!packet.gaps.some(row => row.code === 'provider-response-envelope-unarchived'));
  assert(!packet.gaps.some(row => row.code === 'provider-original-archive-unverified'));
  assert.equal(packet.wholeGameVerified, false); assert.equal(packet.grantsAcceptance, false);
  for (const candidate of data.hostReferenceEvidence.candidates) {
    const capture = f.local.get<any>('perception-original-read-v1', candidate.providerArchive!.receipt!.ref, f.owner);
    assert.equal(capture.responseSha256, sha(capture.responseText));
    assert.equal(capture.jobId, candidate.jobId);
    assert(f.gets.some(row => row.path === '/api/perception/' + candidate.jobId &&
      row.responseText === capture.responseText));
  }
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), beforeBackend);
  assert.deepEqual(f.local.get('reference-media', f.referenceId, f.owner), beforeReference);
  assert.equal(f.native.length, 2);
  assert.equal(f.gets.filter(row => JSON.parse(row.responseText).protocol === 'perception-native-originals-v1').length, 4);
  await writeFile(join(f.root, 'adapter-packet.json'), JSON.stringify(packet));
});

test('missing native archive preserves its reference observations and explicit unknown source row', async t => {
  const f = await fixture(t), jobs = await f.reference();
  f.store.remove('perception-request', jobs[0].id, f.owner);
  const data = await f.load(), packet = f.snapshot(data);
  assert.equal(data.perceptions.length, 2);
  assert.equal(data.hostReferenceEvidence.providerArchiveValidation, 'not-authenticated');
  assert(packet.gaps.some(row => row.code === 'original-provider-archive-unavailable'));
  assert(packet.units.some(row => (row.original as any)?.providerArchive?.status === 'unavailable'));
  assert.equal(f.native.length, 2);
  await writeFile(join(f.root, 'adapter-packet.json'), JSON.stringify(packet));
});

test('native archive drift before final delivery and an ordinary abort both refuse delivery', async t => {
  const f = await fixture(t), jobs = await f.reference();
  const stop = new AbortController(); stop.abort();
  await assert.rejects(f.load(stop.signal));
  assert.equal(f.gets.length, 0);
  let changed = false;
  f.onOriginalGet(() => {
    if (changed) return;
    changed = true;
    const original = f.store.get<any>('perception-request', jobs[0].id, f.owner);
    original.sanitizedUserText = 'changed saved native original';
    f.store.put('perception-request', f.owner, original);
  });
  await assert.rejects(f.load(), /保存档案变化/u);
  assert.equal(f.native.length, 2);
});
