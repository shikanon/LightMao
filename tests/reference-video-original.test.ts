import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { originalVideoFixture, originalVideoRoot, videoDigest as sha } from './reference-video-discovery-fixture.ts';

test('immutable Task83 original video windows and all observations are rediscovered without original writes', async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-reference-video-original-')), f = await originalVideoFixture();
  const decoderMode = process.env.LIGHTMAO_SAVED_VIDEO_DECODER_TEST ?? 'original';
  assert(['original', 'missing', 'changed'].includes(decoderMode));
  const binary = decoderMode === 'missing' ? undefined : decoderMode === 'changed'
    ? { path: 'not-executable', sha256: 'a'.repeat(64) } : f.binary;
  const gets: string[] = [];
  const store = {
    list: (kind: string, owner: string) => f.rows.filter(r => r.kind === kind && r.owner === owner).map(r => r.value),
    get: (kind: string, id: string, owner: string) => f.rows.find(r => r.kind === kind && r.id === id && r.owner === owner)?.value,
  };
  const service = Object.assign(Object.create(ReferenceMediaService.prototype), {
    store, dataDir: join(originalVideoRoot, 'agent'), apiUrl: f.backend, binary,
    readiness: Promise.resolve(), closing: false,
    projects: { requireAccess: async (project: string, owner: string) => {
      assert.equal(project, f.reference.projectId); assert.equal(owner, f.owner);
    } },
    executor: { spawn: () => assert.fail('No original decode') },
    cloud: async (url: string, _token: string, input: unknown) => {
      assert.equal(input, undefined); gets.push(url); return f.jobs.find(j => url.endsWith(j.id));
    },
  }) as ReferenceMediaService;
  const tool = createPerceptionTools({ references: service, playtests: {} as any, owner: f.owner,
    project: f.reference.projectId, session: 'fresh-read-only-session', run: 'fresh-read-only-run',
    token: 'unused', runs: new Set(), referenceIds: new Set([f.reference.id]), allowed: ['list_references'] })[0];
  const visible: any[] = [];
  const read = async (args: any) => {
    const result = await tool.execute('read-' + visible.length, args);
    const raw = result.content.filter(c => c.type === 'text').map(c => c.text).join('');
    const page = JSON.parse(raw); assert.equal(page.error, undefined, page.error);
    const compact = JSON.parse(summarizeToolOutput('list_references', raw, false, 1800));
    assert(compact.rows.length > 0); assert.deepEqual(compact.rows, page.rows.slice(0, compact.rows.length));
    visible.push({ args, raw, page, compact }); return compact;
  };
  const windows: any[] = []; let offset: number | null = 0, identity = '';
  do {
    const p = await read({ view: 'video_windows', referenceId: f.reference.id, offset, limit: 16,
      ...(offset ? { inventorySha256: identity } : {}) });
    identity ||= p.inventorySha256; windows.push(...p.rows); offset = p.nextOffset;
  } while (offset !== null);
  assert.equal(windows.length, 3); assert.equal(gets.length, 0);
  const observations: any[] = [], unknowns: any[] = [];
  for (const window of windows) {
    let cursor: number | null = 0, inventory = '';
    do {
      const p = await read({ ...window.read.parameters, offset: cursor, limit: 16,
        ...(cursor ? { inventorySha256: inventory } : {}) });
      inventory ||= p.inventorySha256; cursor = p.nextOffset;
      observations.push(...p.rows.filter((r: any) => r.kind === 'observation').map((r: any) => ({ jobId: p.jobId, ...r })));
      unknowns.push(...p.rows.filter((r: any) => r.kind === 'unknown').map((r: any) => ({ jobId: p.jobId, ...r })));
    } while (cursor !== null);
  }
  assert.equal(observations.length, 25);
  assert.equal(unknowns.length, f.jobs.reduce((n, j) => n + j.result.unknowns.length, 0));
  const selected = observations.find(o => o.observation.startSeconds === 14.5)!;
  const mapped: any[] = []; let cursor: number | null = 0;
  do {
    const p = await read({ view: 'video_observation', referenceId: f.reference.id,
      videoObservation: { jobId: selected.jobId, observationIndex: selected.observationIndex }, offset: cursor, limit: 16 });
    assert.equal(p.status, 'mapped'); mapped.push(...p.rows); cursor = p.nextOffset;
  } while (cursor !== null);
  assert.equal(mapped.length, 15); assert.equal(mapped[0].sourceSeconds, 14.5);
  for (const [path, hash] of f.files) assert.equal(sha(await readFile(path)), hash);
  const evidence = join(root, 'evidence.private.json');
  await writeFile(evidence, JSON.stringify({
    protocol: 'read-only-original-video-discovery-v1', original: originalVideoRoot,
    owner: f.owner, referenceId: f.reference.id, windows, observations, unknowns, visible, gets, selected, mapped,
    files: Array.from(f.files, ([path, sha256]) => ({ path, sha256 })),
    decoderMode, savedDecoderSha256: f.binary.sha256, currentDecoderSha256: binary?.sha256,
    realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
  }, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence, windows: windows.length, observations: observations.length,
    unknowns: unknowns.length, pages: visible.length }));
});
