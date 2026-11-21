import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { PlaytestJob } from '../packages/shared/types.ts';
import {
  beginPlaytestExecutionBoundary, finishPlaytestExecutionBoundary,
  installPlaytestExecutionBoundaryRecords, readPlaytestExecutionBoundary,
} from '../apps/agent/playtest-execution-boundary.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

test('host context failure stays unknown in signed original pages and exposes only bounded sanitized diagnosis', async t => {
  const root = await mkdtemp('/tmp/lm-execution-boundary-diagnostic-');
  const store = new Store(join(root, 'local.sqlite'));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  installPlaytestExecutionBoundaryRecords(store);
  const owner = randomUUID(), files = [{ path: 'index.html', bytes: 6, sha256: sha('<html>') }];
  const source = { files, sha256: sha(JSON.stringify(files)), totalBytes: 6, excluded: [], excludedCount: 0 };
  // Focused failure injection; this test does not claim a native SDK/browser
  // execution or reference fidelity.
  const executor = {
    fileSourceBoundary: () => ({ generation: 1, inFlight: 0 }),
    file: async () => structuredClone(source),
  } as unknown as IsolatedExecutor;
  const job = { id: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(),
    runId: randomUUID(), status: 'running', sourceSha256: source.sha256, captures: [] } as unknown as PlaytestJob;
  const context = { read: async () => {
    throw Object.assign(Error('Original child identity unavailable. Bearer fake-private-token ' +
      'https://fixture.invalid/?token=fake-signed-value ' + 'bounded '.repeat(200)),
    { code: 'GAME_PLAYTEST_HOST_CONTEXT_INVALID' });
  } };
  const start = await beginPlaytestExecutionBoundary({ store, executor, root, owner, job, context });
  assert(start); assert.equal(start.capture.context, undefined);
  assert.equal(start.capture.reason, 'authenticated-host-context-unavailable');
  assert.equal(start.capture.contextFailure?.code, 'GAME_PLAYTEST_HOST_CONTEXT_INVALID');
  const message = start.capture.contextFailure?.message;
  assert(message); assert(message.startsWith('Original child identity unavailable.'));
  assert(message.length <= 320); assert(message.includes('<redacted>'));
  assert(!message.includes('fake-private-token') && !message.includes('fake-signed-value'));
  assert(!message.includes('https://fixture.invalid'));
  job.status = 'passed';
  job.browserRequestSha256 = sha('fixture request');
  job.browserInputLog = { sha256: sha('fixture input'), bytes: 13 } as any;
  await finishPlaytestExecutionBoundary({ store, executor, root, owner, job, context, start,
    runtimeSnapshot: source, traceSha256: sha('fixture trace'), traceBytes: 13 });
  assert.equal(job.executionBoundary?.status, 'unknown');
  assert.equal(job.executionBoundary?.reason, 'authenticated-host-context-unavailable');
  let offset = 0, snapshot: string | undefined, full = '';
  for (;;) {
    const page = await readPlaytestExecutionBoundary(store, owner, job, offset, snapshot, async () => {});
    assert('text' in page); assert.equal(page.status, 'unknown');
    assert.equal(page.grantsAcceptance, false); assert.equal(page.grantsPermissions, false);
    full += page.text; snapshot = page.snapshot;
    if (page.complete) break;
    assert(page.nextOffset !== null); offset = page.nextOffset;
  }
  const original = JSON.parse(full);
  assert.deepEqual(original.start, start);
  assert.equal(original.finish.capture.contextFailure.code, 'GAME_PLAYTEST_HOST_CONTEXT_INVALID');
  assert.equal(original.finish.status, 'unknown');
  for (const record of [original.start, original.finish]) {
    assert.equal(record.grantsAcceptance, false);
    const { id, sha256, ...body } = record;
    assert.equal(sha(JSON.stringify(body)), sha256);
    assert.equal(sha(JSON.stringify([record.protocol, owner, sha256])), id);
    assert.throws(() => store.db.prepare('UPDATE records SET data=? WHERE kind=? AND id=? AND owner=?')
      .run('{}', record.protocol, record.id, owner), /immutable playtest execution/u);
  }
});
