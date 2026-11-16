import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdtemp, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { readPlaytestTrace } from '../apps/agent/playtest-trace.ts';
import { readPlaytestActionPage, playtestActionPageContext } from '../apps/agent/playtest-action-pages.ts';

const original = '/tmp/lightmao-reference-task83-full-game-20261113';
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
test('original Task83 is read-only: all ten decisions and four executed inputs remain inspectable', async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-action-pages-original-'));
  const sealed = new Map<string, string>();
  const read = async (path: string) => {
    const bytes = await readFile(path); sealed.set(path, sha(bytes)); return bytes;
  };
  const database = join(original, 'agent/local.sqlite');
  await read(database);
  assert.equal((await readFile(database + '-wal').catch(() => Buffer.alloc(0))).length, 0);
  const response = spawnSync('python3', ['-c', [
    'import sqlite3,json,sys',
    'c=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro&immutable=1",uri=True)',
    'print(json.dumps(c.execute("select kind,data from records where kind in (\\\"playtest\\\",\\\"game-preview\\\")").fetchall()))',
  ].join('\n'), database], { encoding: 'utf8' });
  assert.equal(response.status, 0, response.stderr);
  const records = JSON.parse(response.stdout).map(([kind, text]: string[]) => ({ kind, value: JSON.parse(text) }));
  const job = records.find((v: any) => v.kind === 'playtest')!.value;
  const preview = records.find((v: any) => v.kind === 'game-preview')!.value;
  assert.equal(job.id, 'fa623d44-b201-4dc3-ac3c-60c29fa47b0a');
  assert.equal(job.sourceSha256, preview.sourceSha256);
  const folder = join(original, 'agent/playtests', job.ownerId, job.id), path = join(folder, 'trace.json');
  const traceBytes = await read(path);
  for (const file of preview.snapshot.files)
    assert.equal(sha(await read(join(preview.folder, 'project', file.path))), file.sha256);
  const { diagnostic } = await readPlaytestTrace(path);
  assert.equal(diagnostic.decisions, 10); assert.equal(diagnostic.omittedDecisions, 4);
  assert(!JSON.stringify(diagnostic.recentDecisions).includes('game:start'));
  const pages: any[] = [], source = {
    playtestId: job.id, projectId: job.projectId, sessionId: job.sessionId, sourceSha256: job.sourceSha256,
  };
  let cursor: any = { offset: 0 };
  do {
    const page = await readPlaytestActionPage(path, source, { ...cursor, limit: 4 }, async id => {
      const matches = job.captures.filter((c: any) => c.observationId === id && c.sourceSha256 === job.sourceSha256);
      if (matches.length !== 1) return { status: 'unknown',
        reason: matches.length ? 'ambiguous-captures' : 'no-same-source-capture' };
      const c = matches[0], bytes = await read(join(folder, c.id + '.jpg'));
      assert.equal(sha(bytes), c.sha256); assert.equal(bytes.length, c.bytes);
      return { status: 'available', id: c.id, sha256: c.sha256, bytes: c.bytes,
        ...(c.observedAt ? { observedAt: c.observedAt } : {}),
        ...(c.capturedAt ? { capturedAt: c.capturedAt } : {}), seconds: c.seconds };
    });
    assert.equal(playtestActionPageContext(page), JSON.stringify(page));
    assert.equal(page.snapshot, sha(traceBytes)); pages.push(page); cursor = page.nextCursor;
  } while (cursor);
  const rows = pages.flatMap(p => p.rows), inputs = rows.filter(r => r.execution?.operation === 'PRESS_KEY');
  assert.equal(rows.length, 10);
  assert.deepEqual(inputs.map(row => row.proposed.value.action.key), ['A', 'SPACE', '1', 'ENTER']);
  assert.equal(rows[1].after.state.value.phase, 'duel');
  assert.equal(rows[7].before.state.value.cardOpen, 1);
  assert.equal(rows[7].after.state.value.cutin, 1);
  for (const [path, hash] of sealed) assert.equal(sha(await readFile(path)), hash);
  const evidence = join(root, 'evidence.private.json');
  await writeFile(evidence, JSON.stringify({
    protocol: 'read-only-original-action-pages-v1', original, root, source, pages,
    originalSnapshotSha256: preview.sourceSha256, traceSha256: sha(traceBytes),
    files: Array.from(sealed, ([path, sha256]) => ({ path, sha256 })),
    fixtureAuthored: false, realProviderCalls: 0, evaluatedCaseWrites: 0,
    grantsAcceptance: false, fullGoalComplete: false,
  }, null, 2), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence, pages: pages.length, decisions: rows.length, actualInputs: inputs.length }));
});
