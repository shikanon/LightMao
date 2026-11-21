import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { snapshotRequiredRuleSources, requiredRuleHash } from '../apps/agent/game-required-rule-source.ts';
import { RequiredRuleInventoryService } from '../apps/agent/game-required-rule-inventory.ts';
import { requiredRuleReferenceCandidates } from '../apps/agent/game-required-rule-reference.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { perceptionNativeOriginalsMediaType } from '../packages/shared/perception-originals.ts';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const signal = () => new AbortController().signal;
async function fixture(t: any) {
  const root = await mkdtemp('/tmp/lm-required-rule-reference-');
  const store = new Store(join(root, 'original.sqlite'));
  const owner = randomUUID(), project = randomUUID(), session = randomUUID(), id = randomUUID();
  const source = Buffer.from('Explicit free original source fixture; not a real recording.');
  const images = [Buffer.from('Authored saved observed frame'), Buffer.from('Authored saved unused frame')];
  const audio = Buffer.from('Authored original overview WAV; no audio semantics certified.');
  const folder = join(root, 'reference-media', hash(owner), id);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'original'), source);
  await writeFile(join(folder, 'seen.jpg'), images[0]);
  await writeFile(join(folder, 'unused.jpg'), images[1]);
  await writeFile(join(folder, 'sound.wav'), audio);
  const jobs = new Map<string, any>(), gets: Array<{
    method?: string; path: string; archiveRequest: boolean; responseText: string;
  }> = [];
  let duringGet = async () => {};
  const server = createServer(async (req, res) => {
    assert.equal(req.method, 'GET', 'Reference adapter must not POST or revalidate');
    assert.equal(req.headers.authorization, 'Bearer free-reference-control');
    const jobId = req.url!.split('/').at(-1)!;
    await duringGet();
    // The current API negotiates native originals on the same URL, using
    // Accept. This fixture has no provider archives: never return a normalized
    // job as a native archive or count that independent GET as another job.
    const archiveRequest = req.headers.accept === perceptionNativeOriginalsMediaType;
    const responseText = JSON.stringify(archiveRequest ? { error: 'original provider archive unavailable' }
      : jobs.get(jobId) || { error: 'original job unavailable' });
    gets.push({ method: req.method, path: req.url!, archiveRequest, responseText });
    res.writeHead(!archiveRequest && jobs.has(jobId) ? 200 : 404, { 'content-type': 'application/json' });
    res.end(responseText);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const backend = `http://127.0.0.1:${(server.address() as any).port}`;
  const ref: any = {
    id, projectId: project, name: 'Free original-reference adapter control', status: 'ready',
    mime: 'video/mp4', bytes: source.length, sha256: hash(source), createdAt: '2026-11-19T00:00:00Z',
    width: 160, height: 96, durationSeconds: 12, hasVideo: true, hasAudio: true,
    frames: images.map((bytes, index) => ({ id: index ? 'unused' : 'seen', bytes: bytes.length,
      sha256: hash(bytes), seconds: index ? 10 : 2 })),
    audios: [{ id: 'sound', bytes: audio.length, sha256: hash(audio), offsetSeconds: 0, durationSeconds: 12 }],
    analyses: ['vision', 'audio'].map(purpose => ({ purpose, jobId: randomUUID(), status: 'queued' })),
  };
  const save = () => store.put('reference-media', owner, { ...ref, ownerId: owner });
  save();
  for (const analysis of ref.analyses) {
    jobs.set(analysis.jobId, {
      id: analysis.jobId, projectId: project, sessionId: session, runId: 'free-original-run',
      requestId: `reference:${id}:${analysis.purpose}`, purpose: analysis.purpose,
      model: 'explicit-free-substitute', status: 'completed', sourceVersion: ref.sha256,
      inputSha256: hash('Original backend-reported input'), outputSha256: hash('Original backend-reported output'),
      inputManifest: analysis.purpose === 'vision'
        ? [{ id: 'reference-seen', kind: 'image', seconds: 2, sha256: hash(images[0]), bytes: images[0].length }]
        : [{ id: 'sound', kind: 'audio', seconds: 0, durationSeconds: 12,
          sha256: hash(audio), bytes: audio.length }],
      result: { summary: 'Authored original observation', observations: [{
        evidenceId: analysis.purpose === 'vision' ? 'reference-seen' : 'sound',
        text: analysis.purpose === 'vision' ? 'Authored visible selection.' : 'Authored sound signal.',
        confidence: .6,
      }], unknowns: ['Unknown transition.', 'Unknown transition.'] },
    });
  }
  const service = new ReferenceMediaService(store, root, { requireAccess: async (p: string, o: string) => {
    assert.equal(p, project); assert.equal(o, owner);
  } } as any, { spawn: () => assert.fail('Reference read cannot decode') } as any, backend, {} as any);
  await (service as any).readiness;
  (service as any).binary = undefined;
  const goal: any = {
    id: randomUUID(), projectId: project, sessionId: session, contractHash: hash('canonical-goal'),
    objective: '复刻全部已选原片中的规则。', userConstraints: [], status: 'active',
  };
  const load = (ids: string[] = [id], s = signal()) =>
    service.requiredRuleReferences(owner, project, ids, 'free-reference-control', s);
  const packet = async (ids?: string[]) => snapshotRequiredRuleSources({
    owner, projectId: project, sessionId: session, goal, selectedReferenceIds: ids || [id], ...await load(ids),
  }, store);
  const monitored = [
    'apps/agent/game-required-rule-source.ts', 'apps/agent/game-required-rule-reference.ts',
    'apps/agent/game-required-rule-protocol.ts', 'apps/agent/game-required-rule-inventory.ts',
    'apps/agent/reference-media.ts', 'apps/agent/game-contract-review.ts',
    'apps/agent/game-contract-audio-evidence.ts', 'apps/agent/game-contract-video-evidence.ts',
    'apps/agent/perception-tools.ts', 'apps/agent/tool-context.ts', 'apps/agent/server.ts',
    'tests/game-required-rule-reference.test.ts',
    'apps/api/perception.ts', 'packages/shared/perception-originals.ts',
    'packages/shared/perception.ts', 'apps/agent/perception-original-archive.ts',
  ];
  const files = await Promise.all(monitored.map(async path => {
    const bytes = await readFile(new URL('../' + path, import.meta.url));
    return { path, bytes: bytes.length, sha256: hash(bytes) };
  }));
  await writeFile(join(root, 'protocol-runtime-files.json'), JSON.stringify({ files,
    scope: 'free-host-reference-adapter-only', mainSdkValidated: false, wholeGameVerified: false }));
  t.after(async () => {
    await writeFile(join(root, 'actual-http-originals.json'), JSON.stringify({ owner, project, session, id, backend,
      gets, jobs: [...jobs.values()], goal, source: { sha256: hash(source), bytes: source.length },
      providerArchiveValidated: false, wholeGameVerified: false }));
    await service.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    if (process.env.LIGHTMAO_KEEP_REQUIRED_RULE_REFERENCE_FIXTURE === '1') console.log('required-rule-reference-originals=' + root);
    else await rm(root, { recursive: true, force: true });
  });
  return { root, store, owner, project, session, id, ref, save, load, packet, images, folder,
    jobs, gets, goal, backend, duringGet: (action: () => Promise<void>) => { duringGet = action; } };
}

test('actual original-reference GET authenticates overview pixels and audio without historical writes', async t => {
  const f = await fixture(t);
  const before = f.store.get('reference-media', f.id, f.owner);
  const data = await f.load();
  assert.equal(f.gets.filter(row => !row.archiveRequest).length, 2);
  assert.equal(f.gets.filter(row => row.archiveRequest).length, 2);
  assert.deepEqual(f.store.get('reference-media', f.id, f.owner), before);
  assert.equal(data.perceptions.length, 2);
  assert(data.hostReferenceEvidence.candidates.every(row => row.status === 'authenticated'));
  for (const row of data.hostReferenceEvidence.candidates) {
    assert.equal(row.receipt!.responseSha256, hash(row.receipt!.responseText));
    assert(f.gets.some(get => get.responseText === row.receipt!.responseText));
  }
  const packet = snapshotRequiredRuleSources({
    owner: f.owner, projectId: f.project, sessionId: f.session, goal: f.goal,
    selectedReferenceIds: [f.id], ...data,
  }, f.store);
  assert.equal(packet.units.filter(unit => unit.kind === 'reference-unknown' && unit.text === 'Unknown transition.').length, 4);
  assert.equal(packet.units.filter(unit => (unit.original as any)?.providerArchive?.status === 'unavailable').length, 2);
  assert(packet.gaps.some(row => row.code === 'provider-original-archive-unverified'));
  assert.equal(data.hostReferenceEvidence.providerArchiveValidation, 'not-authenticated');
  await writeFile(join(f.root, 'adapter-packet.json'), JSON.stringify(packet));
});

test('a corrupt unused original overview image is retained as a gap before any visual GET', async t => {
  const f = await fixture(t);
  await writeFile(join(f.folder, 'unused.jpg'), Buffer.from(f.images[1]).fill(0));
  const data = await f.load();
  assert.equal(f.gets.filter(row => !row.archiveRequest).length, 1);
  assert.equal(f.gets.filter(row => row.archiveRequest).length, 1);
  assert.equal(data.hostReferenceEvidence.candidates.find(row => row.purpose === 'vision')!.status, 'unavailable');
  assert.equal(data.perceptions.length, 1);
  const packet = await f.packet();
  assert(packet.units.some(unit => unit.kind === 'reference-unknown' && unit.original));
  assert(packet.gaps.some(row => row.code === 'original-reference-unavailable'));
  await writeFile(join(f.root, 'adapter-packet.json'), JSON.stringify(packet));
});

test('missing selected source retains every raw window address and does not shrink selected references', async t => {
  const f = await fixture(t), missing = randomUUID(), intentId = hash('missing-source-intent');
  f.store.put('reference-window-observation-intent', f.owner, {
    id: intentId, referenceId: missing, purpose: 'audio', jobId: randomUUID(), sourceVersion: hash('old-source'),
  });
  const packet = await f.packet([f.id, missing]);
  assert.equal(packet.selectedReferenceIds.length, 2);
  const raw = packet.hostReferenceEvidence!.candidates.find(row => row.referenceId === missing)!;
  assert.equal((raw.original as any).id, intentId);
  assert.equal(raw.status, 'unavailable');
  assert(packet.units.some(unit => (unit.original as any)?.referenceId === missing));
  await writeFile(join(f.root, 'adapter-packet.json'), JSON.stringify(packet));
});

test('incompatible, unsubmitted and duplicate raw task rows survive candidate discovery', async t => {
  const f = await fixture(t);
  for (const [index, purpose] of ['audio', 'invalid', 'vision'].entries()) {
    f.store.put('reference-window-observation-intent', f.owner, {
      id: hash('bad-intent-' + index), referenceId: f.id, purpose,
      sourceVersion: hash('incompatible-source'), ...(index === 2 ? {} : { jobId: f.ref.analyses[0].jobId }),
    });
  }
  const rows = requiredRuleReferenceCandidates(f.store, f.owner, f.ref);
  assert.equal(rows.length, 5);
  const packet = await f.packet();
  assert.equal(packet.hostReferenceEvidence!.candidates.length, 5);
  assert.equal(packet.hostReferenceEvidence!.candidates.filter(row => row.status === 'unavailable').length, 3);
  assert.equal(f.gets.filter(row => !row.archiveRequest).length, 2);
  assert.equal(f.gets.filter(row => row.archiveRequest).length, 2);
  await writeFile(join(f.root, 'adapter-packet.json'), JSON.stringify(packet));
});

test('original source mutation during GET refuses the whole reference snapshot', async t => {
  const f = await fixture(t);
  f.duringGet(async () => { await writeFile(join(f.folder, 'original'), 'changed source bytes'); });
  await assert.rejects(f.load(), /字节|哈希/u);
});

test('complete original unknown-only result remains visible when historical observation snapshot cannot use it', async t => {
  const f = await fixture(t);
  const job = f.jobs.get(f.ref.analyses[0].jobId);
  job.result.observations = [];
  job.result.unknowns = ['No rule is visible in this submitted still.', 'No rule is visible in this submitted still.'];
  const packet = await f.packet();
  const original = packet.hostReferenceEvidence!.candidates.find(row => row.jobId === job.id)!;
  assert.deepEqual(JSON.parse(original.receipt!.responseText).result.unknowns, job.result.unknowns);
  assert(packet.gaps.some(row => row.code === 'original-analysis-unusable'));
  assert(packet.units.some(unit => (unit.original as any)?.jobId === job.id));
  await writeFile(join(f.root, 'adapter-packet.json'), JSON.stringify(packet));
});

test('rule inventory request contains actual authenticated reference GET originals and all unknowns', async t => {
  const f = await fixture(t), requests: any[] = [];
  const inventory = new RequiredRuleInventoryService({
    store: f.store, assertAuthority: async s => s.throwIfAborted(),
    loadSources: async s => ({ owner: f.owner, projectId: f.project, sessionId: f.session,
      goal: f.goal, selectedReferenceIds: [f.id], ...await f.load(undefined, s) }),
    invoke: async request => {
      requests.push(request);
      const packet = JSON.parse(request.messages[1].content);
      const rules = packet.units.filter((unit: any) => unit.kind !== 'reference-unknown').map((unit: any) => ({
        unitIds: [unit.id], classification: unit.kind === 'user-requirement' ? 'constraint' : 'observed',
        title: unit.text, initialConditions: ['Unverified original initial conditions'], inputIntent: 'Observed selection',
        expectedTransition: unit.text, visibleEffects: ['Original visible feedback'],
        audio: { obligation: 'unknown', expectation: 'Semantic audio evidence is missing' },
        lifecycle: ['input'], uncertainties: [],
      }));
      const reply = { status: 'partial', summary: 'Explicit free substitute; no full game certification', rules,
        unitReview: packet.units.map((unit: any) => ({
          unitId: unit.id, disposition: unit.kind === 'reference-unknown' ? 'unknown' : 'rules',
          ruleIndices: rules.flatMap((rule: any, index: number) => rule.unitIds.includes(unit.id) ? [index] : []),
          reason: 'Retain every original source unit',
        })),
        openQuestions: packet.units.filter((unit: any) => unit.kind === 'reference-unknown').map((unit: any) => ({
          unitIds: [unit.id], question: 'Inspect the complete original unknown for source unit ' + unit.id,
          nextObservation: 'Inspect original source evidence; its full text remains in the source packet',
        })),
      };
      return { httpStatus: 200, responseText: JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(reply) } }],
      }) };
    },
  });
  const outcome = await inventory.extract(signal());
  assert.equal(outcome.status, 'partial');
  assert.equal(outcome.applicability, 'current');
  assert.equal(requests.length, 1);
  const packet = JSON.parse(requests[0].messages[1].content);
  assert.equal(packet.hostReferenceEvidence.candidates.length, 2);
  assert.equal(outcome.sourcePacketSha256, requiredRuleHash((() => {
    const { unitRegistry: _, ...body } = packet; return body;
  })()));
  assert.equal(outcome.requiredRuleCompleteness, 'not-certified');
  assert.equal(outcome.wholeGameVerified, false);
  await inventory.extract(signal());
  assert.equal(requests.length, 1, 'same original request must not invoke twice');
  const tools = createPerceptionTools({
    references: {} as any, playtests: {} as any, owner: f.owner, project: f.project, session: f.session,
    run: 'free-ordinary-tool-control', token: 'unused-free-tool-token',
    allowed: ['analyze_reference', 'list_references'], runs: new Set(), referenceIds: new Set([f.id]),
    requiredRuleInventory: {
      extract: async s => {
        const result = await inventory.extract(s || signal());
        return inventory.page(f.owner, result.ref, s || signal());
      },
      page: (ref, offset, snapshot, s) => inventory.page(f.owner, ref, s || signal(), offset, snapshot),
    },
  });
  const extract = tools.find(tool => tool.name === 'analyze_reference')!;
  const read = tools.find(tool => tool.name === 'list_references')!;
  assert.equal((await extract.execute('reject-narrowing',
    { purpose: 'required-rules', referenceId: f.id })).details?.failed, true);
  const first = await extract.execute('extract-rules', { purpose: 'required-rules' });
  const pages: any[] = [];
  let page = JSON.parse(summarizeToolOutput('analyze_reference', (first.content[0] as any).text, false, 1580));
  let complete = '';
  for (;;) {
    assert.equal(page.offset, complete.length);
    assert(page.text.length > 0);
    complete += page.text; pages.push(page);
    assert.equal(page.complete, page.nextOffset === null);
    if (page.nextOffset === null) break;
    const next = await read.execute('read-page-' + pages.length, {
      view: 'required_rules', requiredRuleRef: page.ref, offset: page.nextOffset, snapshot: page.snapshot,
    });
    page = JSON.parse(summarizeToolOutput('list_references', (next.content[0] as any).text, false, 1580));
  }
  assert.deepEqual(JSON.parse(complete), outcome);
  assert(pages.length > 1);
  assert.equal(requests.length, 1);
  const defaultTools = createPerceptionTools({
    references: {} as any, playtests: {} as any, owner: f.owner, project: f.project, session: f.session,
    run: 'unavailable', token: '', allowed: ['analyze_reference'], runs: new Set(),
  });
  assert.equal((await defaultTools.find(tool => tool.name === 'analyze_reference')!
    .execute('not-authorized', { purpose: 'required-rules' })).details?.failed, true);
  const malformedRead = await read.execute('reject-narrow-read', {
    view: 'required_rules', requiredRuleRef: outcome.ref, referenceId: f.id,
  });
  assert.equal(malformedRead.details?.failed, true);
  await writeFile(join(f.root, 'actual-tool-pages.json'), JSON.stringify({ pages, complete, sdkValidated: false }));
  await writeFile(join(f.root, 'inventory-outcome.json'), JSON.stringify(outcome));
});

test('pause signal and source-index mutation stop authentic reference delivery', async t => {
  const f = await fixture(t);
  const stop = new AbortController(); stop.abort();
  await assert.rejects(f.load(undefined, stop.signal));
  assert.equal(f.gets.length, 0);
  f.duringGet(async () => { f.ref.analyses.push({ purpose: 'vision', jobId: randomUUID(), status: 'queued' }); f.save(); });
  await assert.rejects(f.load(), /记录|索引/u);
});
