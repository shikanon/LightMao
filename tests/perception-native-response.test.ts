import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { Store } from '../packages/shared/store.ts';
import { PerceptionService, registerPerceptionRoutes } from '../apps/api/perception.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { authenticatePerceptionOriginalArchive } from '../apps/agent/perception-original-archive.ts';
import { snapshotRequiredRuleSources } from '../apps/agent/game-required-rule-source.ts';
import { perceptionNativeOriginalsMediaType } from '../packages/shared/perception-originals.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const monitored = [
  'apps/api/perception.ts', 'apps/api/perception-native-response.ts', 'apps/agent/reference-media.ts',
  'apps/agent/perception-original-archive.ts', 'apps/agent/perception-native-response.ts',
  'apps/agent/json-source-selection.ts', 'packages/shared/perception-originals.ts',
  'packages/shared/perception.ts', 'packages/shared/store.ts', 'packages/shared/wav.ts',
  'packages/shared/video-evidence.ts', 'packages/shared/audio-frame-order-clock.ts',
  'apps/agent/game-required-rule-reference.ts', 'apps/agent/game-required-rule-source.ts',
  'apps/agent/game-contract-review.ts', 'apps/agent/game-contract-audio-evidence.ts',
  'apps/agent/game-contract-video-evidence.ts', 'tests/perception-native-response.test.ts',
  'scripts/audit-perception-native-response.mts',
];
const png = encodePng({ width: 2, height: 1, data: Buffer.from([80, 130, 220, 255, 220, 80, 30, 255]) });

async function fixture(t: any, scenario: string) {
  const root = await mkdtemp('/tmp/lm-perception-native-');
  const store = new Store(join(root, 'backend.sqlite')), local = new Store(join(root, 'local.sqlite'));
  const owner = randomUUID(), project = randomUUID(), session = randomUUID(), referenceId = randomUUID();
  const native: any[] = [], gets: any[] = [], mutations: any[] = [];
  let shape = (raw: any) => JSON.stringify(raw, null, 2) + '\n';
  let status = 200, interrupted = false, afterGet = () => {};
  const provider = createServer(async (request, response) => {
    let requestText = ''; for await (const chunk of request) requestText += chunk;
    const body = JSON.parse(requestText), evidence = JSON.parse(body.messages[1].content[0].text).evidence;
    const content = JSON.stringify({ summary: '免费人工观察：游戏语义未验证',
      observations: [{ evidenceId: evidence[0].id, text: 'Authored signal, not real game understanding', confidence: .6 }],
      unknowns: ['Complete rules and unsampled transitions remain unknown'] });
    const raw = { id: 'free-native-response', model: 'free-native-model', object: 'chat.completion', created: 1795046400,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content,
        reasoning_content: 'Free authored private reasoning is archived, not accepted as reference observation.',
        tool_calls: [], refusal: null } }],
      usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30,
        prompt_tokens_details: { audio_tokens: 2, cached_tokens: 1 },
        completion_tokens_details: { reasoning_tokens: 3 } } };
    const responseText = shape(raw), job = store.list<any>('perception-job', owner).at(-1)!;
    const headers = { 'content-type': 'application/json; charset=utf-8', 'x-request-id': 'free-native-request',
      'x-free-metadata': 'Exact authored header preserved', 'content-length': String(Buffer.byteLength(responseText)) };
    native.push({ jobId: job.id, requestText, responseText, status, headers, interrupted,
      requestAtArrival: store.get('perception-request', job.id, owner) });
    response.writeHead(status, headers);
    if (interrupted) {
      response.write(responseText.slice(0, 80), () => response.destroy());
    } else response.end(responseText);
  });
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
  const service = new PerceptionService(store, { arkKey: 'free-local-key',
    arkBase: `http://127.0.0.1:${(provider.address() as any).port}`, authorize: o => assert.equal(o, owner) });
  const api = Fastify();
  api.setErrorHandler((error: any, _request, reply) => reply.code(error.statusCode || 422).send({ error: error.message }));
  registerPerceptionRoutes(api, service, request => ({ id: (request as any).headers.authorization?.slice(7) }) as any);
  api.addHook('onSend', async (request, reply, payload) => {
    if (request.method === 'GET') gets.push({ method: request.method, path: request.url,
      accept: request.headers.accept, status: reply.statusCode, responseText: String(payload) });
    return payload;
  });
  api.addHook('onResponse', async request => {
    if (request.url.endsWith('/originals') || request.headers.accept === perceptionNativeOriginalsMediaType) afterGet();
  });
  const backend = await api.listen({ host: '127.0.0.1', port: 0 });
  const references = new ReferenceMediaService(local, root, { requireAccess: async (p: string, o: string) => {
    assert.equal(p, project); assert.equal(o, owner);
  } } as any, { spawn: () => assert.fail('Read-only archive adapter cannot decode or generate') } as any, backend, {} as any);
  await (references as any).readiness;
  const source = Buffer.from('Free authored original substitute, not supplied game recording.');
  const folder = join(root, 'reference-media', sha(owner), referenceId);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'original'), source); await writeFile(join(folder, 'seen.jpg'), png);
  const input = (requestId: string = randomUUID()) => ({ requestId, projectId: project, sessionId: session,
    runId: 'free-native-run', purpose: 'vision', question: 'Only describe actual authored input',
    sourceVersion: sha(source), frames: [{ id: 'reference-seen', seconds: 2, mime: 'image/png', data: png.toString('base64') }] });
  const submit = async (requestId?: string) => {
    const job = await service.submit(owner, input(requestId));
    return service.wait(owner, job.id, 5);
  };
  const get = async (id: string, full = true, caller: string = owner) => {
    const response = await fetch(backend + '/api/perception/' + id + '/originals', {
      headers: { authorization: 'Bearer ' + caller, ...(full ? { accept: perceptionNativeOriginalsMediaType } : {}) },
    });
    return { status: response.status, text: await response.text(), cache: response.headers.get('cache-control') };
  };
  const goal: any = { id: randomUUID(), projectId: project, sessionId: session, contractHash: sha('free-native-goal'),
    objective: '复刻全部选定原片规则', status: 'active', userConstraints: [] };
  const reference = async () => {
    const job = await submit(`reference:${referenceId}:vision`);
    local.put('reference-media', owner, { id: referenceId, ownerId: owner, projectId: project,
      name: 'Free native response control', status: 'ready', mime: 'video/mp4', bytes: source.length,
      sha256: sha(source), createdAt: '2026-11-19T00:00:00Z', width: 2, height: 1, durationSeconds: 3,
      hasVideo: true, hasAudio: false, frames: [{ id: 'seen', bytes: png.length, sha256: sha(png), seconds: 2 }],
      analyses: [{ purpose: 'vision', jobId: job.id, status: 'queued' }] });
    return job;
  };
  const load = async (signal = new AbortController().signal) => {
    const data = await references.requiredRuleReferences(owner, project, [referenceId], owner, signal);
    return snapshotRequiredRuleSources({ owner, projectId: project, sessionId: session, goal,
      selectedReferenceIds: [referenceId], ...data }, local);
  };
  const mutate = (kind: string, id: string, action: (row: any) => void, rehash = false) => {
    const before = store.get<any>(kind, id, owner);
    const after = structuredClone(before); action(after);
    if (rehash) { const { sha256: _, ...body } = after; after.sha256 = sha(JSON.stringify(body)); }
    mutations.push({ kind, id, before, after });
    store.put(kind, owner, after);
  };
  const identities = () => Promise.all(monitored.map(async path => {
    const bytes = await readFile(new URL('../' + path, import.meta.url));
    return { path, bytes: bytes.length, sha256: sha(bytes) };
  }));
  const before = await identities();
  t.after(async () => {
    await writeFile(join(root, 'control-originals.json'), JSON.stringify({
      scenario, owner, project, session, referenceId, goal, backend, source: { bytes: source.length, sha256: sha(source) },
      native, gets, mutations, scope: 'free-native-response-archive-only',
      mainSdkValidated: false, semanticModelValidated: false, wholeGameVerified: false, grantsAcceptance: false,
    }));
    await writeFile(join(root, 'protocol-runtime-files.json'), JSON.stringify({ before, after: await identities() }));
    await references.close(); await service.close(); await api.close();
    provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done()));
    store.close(); local.close();
    if (process.env.LIGHTMAO_KEEP_PERCEPTION_NATIVE_FIXTURE === '1') console.log('perception-native-originals=' + root);
    else await rm(root, { recursive: true, force: true });
  });
  return { root, store, local, owner, native, gets, service, submit, get, reference, load, mutate,
    configure: (fn: typeof shape, http = 200, broken = false) => { shape = fn; status = http; interrupted = broken; },
    onGet: (fn: () => void) => { afterGet = fn; } };
}

test('full original reader authenticates exact native bytes while legacy six-record GET stays read-only', async t => {
  const f = await fixture(t, 'complete'), job = await f.submit();
  const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  (f.service as any).schedule = () => assert.fail('Original reads cannot schedule');
  const full = await f.get(job.id), legacy = await f.get(job.id, false);
  assert.equal(full.status, 200); assert.equal(full.cache, 'no-store');
  assert.equal(JSON.parse(full.text).records.length, 7);
  assert.equal(JSON.parse(legacy.text).records.length, 6);
  const authenticated = authenticatePerceptionOriginalArchive(full.text, f.owner, job);
  assert.equal(authenticated.responseEnvelopeValidation, 'complete-native-response-authenticated');
  assert.equal(authenticatePerceptionOriginalArchive(legacy.text, f.owner, job).responseEnvelopeValidation, 'not-archived');
  assert.equal(authenticated.nativeResponse!.bodySha256, sha(f.native[0].responseText));
  assert.equal((await f.get(job.id, true, 'foreign')).status, 404);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
  await writeFile(join(f.root, 'authentication.json'), JSON.stringify(authenticated));
});

test('additional choices, tools, refusal, unknown fields, ambiguous JSON and invalid usage never certify the response', async t => {
  const f = await fixture(t, 'unsupported');
  const variants = [
    (raw: any) => { raw.choices.push(structuredClone(raw.choices[0])); return JSON.stringify(raw); },
    (raw: any) => { raw.choices[0].message.tool_calls = [{ id: 'tool', type: 'function', function: { name: 'unsafe', arguments: '{}' } }];
      return JSON.stringify(raw); },
    (raw: any) => { raw.choices[0].message.refusal = 'Actual refusal'; return JSON.stringify(raw); },
    (raw: any) => { raw.hidden_semantic_envelope = { requiredRule: 'Unknown actual field' }; return JSON.stringify(raw); },
    (raw: any) => JSON.stringify(raw).replace('"choices":', '"choices":[],"choices":'),
    (raw: any) => {
      raw.choices[0].message.content = raw.choices[0].message.content.replace('"unknowns":',
        '"unknowns":["Hidden original uncertainty"],"unknowns":');
      return JSON.stringify(raw);
    },
    (raw: any) => { raw.usage.total_tokens = 31; return JSON.stringify(raw); },
    (raw: any) => { raw.choices[0].finish_reason = 'length'; return JSON.stringify(raw); },
  ];
  for (const shape of variants) {
    f.configure(shape);
    const job = await f.submit(), original = await f.get(job.id);
    assert.equal(job.status, 'completed', 'Ordinary historical content parsing is not silently redefined');
    assert.throws(() => authenticatePerceptionOriginalArchive(original.text, f.owner, job));
    assert.equal(f.store.get<any>('perception-native-response', job.id, f.owner).bodySha256,
      sha(f.native.at(-1)!.responseText));
  }
  assert.equal(f.native.length, variants.length);
});

test('HTTP errors, malformed JSON and broken or over-limit streams retain explicit original boundaries without retry', async t => {
  const f = await fixture(t, 'transport');
  const variants = [
    { shape: () => '{"error":{"message":"Free authored HTTP rejection"}}', status: 503, capture: 'complete' },
    { shape: () => '{"choices":', status: 200, capture: 'complete' },
    { shape: () => 'x'.repeat(600000), status: 200, capture: 'over-boundary' },
    { shape: () => 'x'.repeat(1000), status: 200, capture: 'incomplete', broken: true },
  ];
  for (const variant of variants) {
    f.configure(variant.shape, variant.status, variant.broken);
    const job = await f.submit(), original = await f.get(job.id);
    assert.notEqual(job.status, 'completed');
    const native = f.store.get<any>('perception-native-response', job.id, f.owner);
    assert.equal(native.capture, variant.capture);
    assert.equal(native.wholeBodySha256, variant.capture === 'complete' ? sha(f.native.at(-1)!.responseText) : null);
    assert.throws(() => authenticatePerceptionOriginalArchive(original.text, f.owner, job));
  }
  assert.equal(f.native.length, 4);
});

test('native identity, byte or metadata drift and missing linked records cannot fall back to legacy authentication', async t => {
  const f = await fixture(t, 'tamper');
  const changes = [
    (row: any) => { row.ownerId = 'foreign'; },
    (row: any) => { row.bodyBase64 = Buffer.from('changed wire').toString('base64'); },
    (row: any) => { row.capture = 'incomplete'; row.wholeBodySha256 = null; },
    (row: any) => { row.requestBodySha256 = sha('changed request'); },
  ];
  for (const change of changes) {
    const job = await f.submit();
    f.mutate('perception-native-response', job.id, change, true);
    const original = await f.get(job.id);
    assert.throws(() => authenticatePerceptionOriginalArchive(original.text, f.owner, job));
  }
  const job = await f.submit();
  const before = f.store.get('perception-native-response', job.id, f.owner);
  f.store.remove('perception-native-response', job.id, f.owner);
  await writeFile(join(f.root, 'missing-native.json'), JSON.stringify({ id: job.id, original: before }));
  const original = await f.get(job.id);
  assert.throws(() => authenticatePerceptionOriginalArchive(original.text, f.owner, job), /缺行/u);
  assert.equal(f.native.length, 5);
});

test('ordinary reference adapter seals the full GET and keeps rule semantics and unsampled coverage unverified', async t => {
  const f = await fixture(t, 'adapter'), job = await f.reference();
  const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  const packet = await f.load();
  assert.equal(packet.hostReferenceEvidence!.responseEnvelopeValidation, 'complete-native-response-authenticated');
  assert(!packet.gaps.some(row => row.code.startsWith('provider-response-envelope-')));
  assert(packet.gaps.length > 0); assert.equal(packet.wholeGameVerified, false); assert.equal(packet.grantsAcceptance, false);
  const candidate = packet.hostReferenceEvidence!.candidates[0];
  assert.equal(candidate.jobId, job.id);
  const original = f.local.get<any>('perception-original-read-v1', candidate.providerArchive!.receipt!.ref, f.owner);
  assert(f.gets.some(get => get.accept === perceptionNativeOriginalsMediaType && get.responseText === original.responseText));
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
  assert.equal(f.native.length, 1);
  await writeFile(join(f.root, 'adapter-packet.json'), JSON.stringify(packet));
});

test('unverified full envelopes retain all observations, native originals and a separate unknown source unit', async t => {
  const f = await fixture(t, 'adapter-unknown');
  f.configure(raw => { raw.unknown_actual_envelope = 'Cannot discard this claim'; return JSON.stringify(raw); });
  await f.reference();
  const packet = await f.load(), candidate = packet.hostReferenceEvidence!.candidates[0];
  assert.equal(packet.hostReferenceEvidence!.responseEnvelopeValidation, 'not-authenticated');
  assert.equal(candidate.providerArchive!.nativeRecordPresent, true);
  assert.equal(candidate.providerArchive!.status, 'unavailable');
  assert(packet.gaps.some(row => row.code === 'provider-response-envelope-unverified'));
  assert(packet.units.some(unit => unit.kind === 'reference-observation'));
  assert(packet.units.some(unit => (unit.original as any)?.providerArchive?.status === 'unavailable'));
  await writeFile(join(f.root, 'adapter-packet.json'), JSON.stringify(packet));
});

test('native drift before final delivery and an ordinary stop refuse reference delivery', async t => {
  const f = await fixture(t, 'adapter-drift'), job = await f.reference();
  const stop = new AbortController(); stop.abort();
  await assert.rejects(f.load(stop.signal)); assert.equal(f.gets.length, 0);
  let changed = false;
  f.onGet(() => {
    if (changed) return; changed = true;
    f.mutate('perception-native-response', job.id, row => { row.statusText = 'changed original header state'; });
  });
  await assert.rejects(f.load(), /保存档案变化/u);
  assert.equal(f.native.length, 1);
});

test('read-only historical originals remain byte-identical and not archived through the new reader', async t => {
  const legacyRoot = process.env.LIGHTMAO_PERCEPTION_LEGACY_ROOT;
  if (!legacyRoot) { t.skip('Provide an independently audited retained legacy original root'); return; }
  assert(/^\/tmp\/lm-perception-original-[\w-]+$/u.test(legacyRoot));
  const f = await fixture(t, 'legacy');
  const path = resolve(legacyRoot, 'backend.sqlite');
  const db = new DatabaseSync(path, { readOnly: true });
  let rows: any[];
  try { rows = db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as any[]; }
  finally { db.close(); }
  const jobRow = rows.find(row => row.kind === 'perception-job' && JSON.parse(row.data).status === 'completed')!;
  assert(jobRow);
  const saved = JSON.parse(jobRow.data), caller = saved.ownerId, id = saved.id;
  const originals = rows.filter(row => row.id === id && row.owner === caller &&
    ['perception-job', 'perception-input', 'perception-request', 'perception-response', 'perception-output'].includes(row.kind) ||
    row.kind === 'usage' && row.id === saved.usageId);
  assert.equal(originals.length, 6);
  for (const row of originals)
    f.store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)').run(row.kind, row.id, row.owner, row.data);
  (f.service as any).schedule = () => assert.fail('Historical read cannot resume');
  const { ownerId: _owner, key: _key, ...job } = saved;
  const original = await f.get(id, true, caller);
  const packet = JSON.parse(original.text);
  assert.equal(packet.responseEnvelope, 'not-archived'); assert.equal(packet.records.length, 6);
  assert.equal(authenticatePerceptionOriginalArchive(original.text, caller, job).responseEnvelopeValidation, 'not-archived');
  for (const row of packet.records) assert.equal(row.text, originals.find(value => value.kind === row.kind)!.data);
  assert.equal(f.native.length, 0);
  await writeFile(join(f.root, 'legacy-source.json'), JSON.stringify({ root: legacyRoot, originals, job }));
});
