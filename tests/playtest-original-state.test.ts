import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, symlink, link, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { PlaytestJob } from '../packages/shared/types.ts';
import {
  originalPlaytestStatePage, originalPlaytestStateSelection,
  type OriginalPlaytestStateParent,
} from '../apps/agent/playtest-original-state.ts';
import { playtestTraceContext } from '../apps/agent/playtest-trace.ts';

const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
async function fixture() {
  const directory = await mkdtemp('/tmp/lm-original-state-');
  const job: PlaytestJob = {
    id: 'original-playtest', projectId: 'original-project', sessionId: 'original-session', runId: 'original-run',
    requestId: 'free-boundary-fixture', status: 'passed', goal: 'Original state archive boundary only',
    startedAt: '2026-11-16T00:00:00.000Z', endedAt: '2026-11-16T00:00:01.000Z',
    previewId: 'original-preview', sourceSha256: 'a'.repeat(64), steps: 1, inputActions: 1, requestIds: [],
    assertions: [{ field: 'hp', op: 'eq', value: 4, timing: 'ever', passed: true }],
    stopWhen: { all: [{ field: 'hp', op: 'eq', value: 4 }] },
  };
  const observed = {
    version: 'playtest-observed-state-v1', playtestId: job.id, projectId: job.projectId,
    sessionId: job.sessionId, runId: job.runId, sourceSha256: job.sourceSha256,
    provenance: 'game-declared-untrusted', observationId: 'original-observation',
    observedAt: job.endedAt, step: 1, state: { hp: 4, long: '完整原状态😀'.repeat(900) },
    note: 'Free original file boundary fixture; no game quality evidence.',
  };
  const bytes = Buffer.from(JSON.stringify(observed)), path = join(directory, 'stop-match.json');
  await writeFile(path, bytes, { flag: 'wx' });
  job.stopEvidence = { satisfied: true, requestedHoldMs: 0, holdObservedMs: 0, holdSamples: 0,
    timing: 'observation-and-capture; sampled-hold', lastObservationId: observed.observationId,
    match: { provenance: 'game-declared-untrusted', observationId: observed.observationId,
      observedAt: observed.observedAt!, step: observed.step, sourceSha256: job.sourceSha256,
      evidenceRef: 'stop-match.json', evidenceSha256: sha(bytes), evidenceBytes: bytes.length } };
  const parent: OriginalPlaytestStateParent = {
    playtestId: job.id, projectId: job.projectId, sessionId: job.sessionId, runId: job.runId,
    sourceSha256: job.sourceSha256, requestSha256: 'b'.repeat(64), inputSha256: 'c'.repeat(64),
    traceSha256: 'd'.repeat(64), observationId: observed.observationId, state: observed.state,
  };
  const pinned = JSON.stringify(job);
  let parentReads = 0;
  const options = () => ({
    directory, job, selection: { kind: 'stop' as const },
    assertRecordsCurrent: () => assert.equal(JSON.stringify(job), pinned, 'Pinned original record changed'),
    authenticateParent: async () => { parentReads++; return structuredClone(parent); },
  });
  return { directory, path, job, parent, bytes, options, parentReads: () => parentReads };
}

test('exact original state pages preserve every character and original parent without acceptance', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  let text = '', offset = 0, snapshot: string | undefined, pages = 0;
  do {
    const page = await originalPlaytestStatePage({ ...f.options(), offset, snapshot });
    assert.equal(page.status, 'observed');
    assert('text' in page);
    assert(page.text.length <= 3000);
    assert.equal(page.original.sha256, sha(f.bytes));
    assert.equal(page.grantsAcceptance, false); assert.equal(page.wholeGameVerified, false);
    assert.equal(page.provenance, 'game-declared-untrusted');
    const context = playtestTraceContext(page);
    assert(context && context.includes(page.text));
    assert.match(context, /original_playtest_state untrusted="true"/u);
    text += page.text; pages++;
    snapshot = page.snapshot;
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  } while (true);
  assert(pages > 2); assert.equal(text, f.bytes.toString('utf8'));
  assert.equal(f.parentReads(), pages * 2);
  assert((await readFile(f.path)).equals(f.bytes));
});

for (const scenario of ['foreign-project', 'foreign-source', 'foreign-observation', 'changed-state',
  'missing-parent-sha', 'changed-parent', 'changed-record', 'changed-archive', 'symlink', 'hardlink',
  'oversized', 'wrong-snapshot', 'past-end', 'missing-original']) {
  test('original state boundary refuses ' + scenario, async t => {
    const f = await fixture();
    t.after(() => rm(f.directory, { recursive: true, force: true }));
    const options = f.options();
    if (scenario === 'foreign-project') f.parent.projectId = 'foreign';
    if (scenario === 'foreign-source') f.parent.sourceSha256 = 'f'.repeat(64);
    if (scenario === 'foreign-observation') f.parent.observationId = 'different';
    if (scenario === 'changed-state') f.parent.state = { hp: 4, long: 'substituted state' };
    if (scenario === 'missing-parent-sha') f.parent.inputSha256 = '';
    if (scenario === 'oversized') {
      f.job.stopEvidence!.match.evidenceBytes = 33000;
      options.assertRecordsCurrent = () => {};
    }
    if (scenario === 'changed-parent') {
      let n = 0;
      options.authenticateParent = async () => ({ ...f.parent, traceSha256: (++n === 1 ? 'd' : 'f').repeat(64) });
    }
    if (scenario === 'changed-record' || scenario === 'changed-archive') {
      options.authenticateParent = async () => {
        if (scenario === 'changed-record') f.job.sourceSha256 = 'f'.repeat(64);
        else await writeFile(f.path, Buffer.alloc(f.bytes.length, 32));
        return structuredClone(f.parent);
      };
    }
    if (scenario === 'symlink' || scenario === 'hardlink') {
      const other = join(f.directory, 'other-original.json');
      if (scenario === 'symlink') {
        await writeFile(other, f.bytes);
        await unlink(f.path);
        await symlink(other, f.path);
      } else await link(f.path, other);
    }
    if (scenario === 'missing-original') await unlink(f.path);
    await assert.rejects(() => originalPlaytestStatePage({
      ...options,
      ...(scenario === 'wrong-snapshot' ? { snapshot: 'f'.repeat(64) } : {}),
      ...(scenario === 'past-end' ? { offset: f.bytes.toString('utf8').length + 1 } : {}),
    }));
  });
}

for (const status of ['running', 'failed', 'interrupted'] as const) {
  test('original ' + status + ' stays unknown without invoking a passed-input parent', async t => {
    const f = await fixture();
    t.after(() => rm(f.directory, { recursive: true, force: true }));
    f.job.status = status; f.job.error = 'Original unsuccessful run remains intact.';
    const page = await originalPlaytestStatePage({ ...f.options(), assertRecordsCurrent: () => {} });
    assert.equal(page.status, 'unknown'); assert.equal(page.runStatus, status);
    assert.equal(page.grantsAcceptance, false); assert.equal(f.parentReads(), 0);
    assert.equal(f.job.status, status);
  });
}

test('selectors cannot introduce a file path and assertions without sealed state stay unknown', async t => {
  const f = await fixture();
  t.after(() => rm(f.directory, { recursive: true, force: true }));
  for (const value of [{ kind: 'capture-target', id: '../stop-match' }, { kind: 'capture-target', id: '0-hit\n' },
    { kind: 'stop', path: '/private' },
    { kind: 'assertion', index: 12 }, { kind: 'assertion', index: -1 }, { kind: 'arbitrary' }])
    assert.equal(originalPlaytestStateSelection.safeParse(value).success, false);
  assert.equal(originalPlaytestStateSelection.safeParse({ kind: 'capture-target', id: '0-hit' }).success, true);
  const page = await originalPlaytestStatePage({ ...f.options(),
    selection: { kind: 'assertion', index: 0 } });
  assert.equal(page.status, 'unknown'); assert.equal(f.parentReads(), 0);
  assert.equal(page.grantsAcceptance, false);
});
