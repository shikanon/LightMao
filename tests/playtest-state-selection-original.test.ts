import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdtemp, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveObservedStateFramePairs, type ObservedStatePair } from '../apps/agent/playtest-state-selection.ts';
import { actualScoreStage } from '../apps/agent/reference-score-stages.ts';

const original = '/tmp/lightmao-reference-task83-full-game-20261113';
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
test('original Task83 transition, card panel and cutin are selectable read-only without rewriting stage labels', async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-state-selection-original-'));
  const files = new Map<string, string>();
  const read = async (path: string) => {
    const bytes = await readFile(path); files.set(path, sha(bytes)); return bytes;
  };
  const database = join(original, 'agent/local.sqlite');
  await read(database);
  assert.equal((await readFile(database + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const response = spawnSync('python3', ['-c', [
    'import sqlite3,json,pathlib,sys',
    'c=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'j=json.loads(c.execute("select data from records where kind=\\\"playtest\\\"").fetchone()[0])',
    'p=json.loads(c.execute("select data from records where kind=\\\"game-preview\\\"").fetchone()[0])',
    'e=[json.loads(d) for (d,) in c.execute("select data from records where kind=\\\"trace-event\\\"") if json.loads(d).get("traceId")==j["runId"]]',
    'payloads={r["payloadRef"]:json.loads(c.execute("select data from records where kind=\\\"trace-payload\\\" and id=?",(r["payloadRef"],)).fetchone()[0]) for r in e if r.get("payloadRef") and r.get("name")=="浏览器实际观测"}',
    'print(json.dumps({"job":j,"preview":p,"events":e,"payloads":payloads},ensure_ascii=False))',
  ].join('\n'), database], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  assert.equal(response.status, 0, response.stderr);
  const { job, preview, events, payloads } = JSON.parse(response.stdout);
  assert.equal(job.id, 'fa623d44-b201-4dc3-ac3c-60c29fa47b0a');
  assert.equal(job.sourceSha256, preview.sourceSha256);
  for (const file of preview.snapshot.files)
    assert.equal(sha(await read(join(preview.folder, 'project', file.path))), file.sha256);
  const observations = events.filter((event: any) => payloads[event.payloadRef]).map((event: any) => {
    const payload = payloads[event.payloadRef];
    assert.equal(sha(payload.text), event.payloadSha256);
    assert.equal(sha(payload.text), payload.sha256);
    return { name: event.name, payload: JSON.parse(payload.text) };
  });
  const selection: ObservedStatePair[] = [
    { referenceFrameId: 'frame-2', actualWhen: { all: [
      { field: 'phase', op: 'eq', value: 'duel' }, { field: 'battlePending', op: 'eq', value: 1 },
    ] } },
    { referenceFrameId: 'frame-7', actualWhen: { all: [
      { field: 'phase', op: 'eq', value: 'battle' }, { field: 'cardOpen', op: 'eq', value: 1 },
    ] } },
    { referenceFrameId: 'frame-8', actualWhen: { all: [
      { field: 'phase', op: 'eq', value: 'battle' }, { field: 'cutin', op: 'eq', value: 1 },
    ] } },
  ];
  const pairs = resolveObservedStateFramePairs(job, selection, observations);
  assert.deepEqual(pairs.map(pair => pair.actualCaptureId), ['capture-2', 'capture-7', 'capture-8']);
  const folder = join(original, 'agent/playtests', job.ownerId, job.id);
  for (const pair of pairs) {
    const capture = job.captures.find((capture: any) => capture.id === pair.actualCaptureId);
    const bytes = await read(join(folder, capture.id + '.jpg'));
    assert.equal(sha(bytes), capture.sha256); assert.equal(bytes.length, capture.bytes);
  }
  assert.equal(actualScoreStage('duel', 1), undefined);
  assert.throws(() => resolveObservedStateFramePairs(job, [{
    referenceFrameId: 'frame-1', actualWhen: { all: [{ field: 'phase', op: 'eq', value: 'draft' }] },
  }], observations), { code: 'PLAYTEST_STAGE_CAPTURE_MISSING' });
  for (const [path, hash] of files) assert.equal(sha(await readFile(path)), hash);
  const evidence = join(root, 'evidence.private.json');
  await writeFile(evidence, JSON.stringify({
    protocol: 'read-only-original-state-selection-v1', original, root,
    jobId: job.id, sourceSha256: job.sourceSha256, selection, pairs,
    files: Array.from(files, ([path, sha256]) => ({ path, sha256 })),
    fixtureAuthored: false, realProviderCalls: 0, evaluatedCaseWrites: 0,
    stageLabelsRewritten: false, proposedPairsOnly: true, grantsAcceptance: false, fullGoalComplete: false,
  }, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence, pairs }));
});
