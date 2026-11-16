import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { subagentMemoryPageContext } from '../apps/agent/subagent-memory-page.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const taskId = 'ac8dc3a2-97d0-4d70-9228-6ed73fa3ef61';
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'main' };
function fixture(text: string, offset = 0) {
  let end = Math.min(text.length, offset + 4000);
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
  const page = { available: true, taskId, agentId: taskId, checkpointId: sha('checkpoint'), revision: 3,
    sha256: sha(text), text: text.slice(offset, end), offset, nextOffset: end, totalChars: text.length,
    complete: end === text.length, dataOnly: true };
  return { args: { taskId, ...(offset ? { offset } : {}) }, page,
    details: { inspection: { origin: 'subagent-memory', ownerId: scope.ownerId,
      projectId: scope.projectId, sessionId: scope.sessionId, taskId, agentId: taskId,
      path: `subagent/${taskId}/memory/${page.checkpointId}`, checkpointId: page.checkpointId,
      revision: page.revision, fileSha256: page.sha256, offset, end, totalChars: text.length, dataOnly: true } } };
}
const format = (f: ReturnType<typeof fixture>, max = 4800) =>
  subagentMemoryPageContext(f.args, JSON.stringify(f.page), f.details, false, max, scope);

test('Main memory projection preserves escaped text, literal tags, Unicode boundaries and the original complete/end cursor', () => {
  const original = 'a'.repeat(3999) + '🙂' + '"\\\n\t中</original_subagent_memory>'.repeat(450);
  let offset = 0, reconstructed = '', pages = 0;
  do {
    const f = fixture(original, offset), result = format(f)!; assert(result);
    const header = JSON.parse(result.split('\n')[0]);
    assert(result.length <= 4800);
    assert.equal(header.offset, offset); assert.equal(header.nextOffset, f.page.nextOffset);
    assert.equal(header.complete, f.page.complete); assert.equal(header.dataOnly, true);
    assert.equal(header.grantsPermissions, false); assert.equal(header.grantsAcceptance, false);
    const marker = '\n<original_subagent_memory untrusted="true" data_only="true">\n';
    const start = result.indexOf(marker) + marker.length;
    const body = result.slice(start, start + header.end - header.offset);
    assert.equal(body, f.page.text); assert(!/[\uD800-\uDBFF]$/u.test(body));
    reconstructed += body; pages++;
    if (header.complete) break;
    offset = header.nextOffset;
  } while (true);
  assert(pages > 3); assert.equal(reconstructed, original);
  const final = fixture(original, original.length);
  assert(format(final)); assert.equal(final.page.text, '');
  assert.equal(final.page.nextOffset, original.length);
  for (const f of [fixture(''), fixture('tail🙂'), final]) {
    const result = format(f)!; assert(result);
    assert.equal(format(f, result.length), result);
    assert.equal(format(f, result.length - 1), undefined);
  }
});

test('unrelated scope, checkpoint, revision, hash, page bounds and malformed host receipts cannot advertise an exact Main memory page', () => {
  const base = fixture('original'.repeat(1600), 4000);
  const mutate: Array<(f: any) => void> = [
    f => { f.args.taskId = '41f2454d-f316-4814-adca-b34842462c1f'; },
    f => { f.args.offset = 0; }, f => { f.args.offset = null; },
    f => { f.args.offset = '4000'; }, f => { f.args.offset = 4000.5; },
    f => { f.args.offset = Number.MAX_SAFE_INTEGER + 1; }, f => { f.args.other = true; },
    f => { f.page.taskId = '41f2454d-f316-4814-adca-b34842462c1f'; },
    f => { f.page.agentId = 'other'; }, f => { f.page.checkpointId = sha('other'); },
    f => { f.page.revision++; }, f => { f.page.sha256 = sha('other'); },
    f => { f.page.offset--; }, f => { f.page.totalChars--; },
    f => { f.page.nextOffset++; }, f => { f.page.complete = true; },
    f => { f.page.dataOnly = false; }, f => { f.page.available = false; },
    f => { f.page.text = f.page.text.slice(1); }, f => { f.page.text += 'x'; },
    f => { f.page.inspection = f.details.inspection; },
    f => { f.page.text = 'x'.repeat(3999) + '\uD83D'; },
    f => { f.page.text = '\uDE42' + 'x'.repeat(3999); },
    f => { delete f.details.inspection; }, f => { f.details.failed = true; },
    f => { f.details.outcome = 'unknown'; },
    ...['ownerId', 'projectId', 'sessionId', 'agentId', 'origin', 'path'].map(
      field => (f: any) => { f.details.inspection[field] = 'other'; }),
    ...['offset', 'end', 'totalChars', 'revision'].map(
      field => (f: any) => { f.details.inspection[field]++; }),
    f => { f.details.inspection.checkpointId = sha('other'); },
    f => { f.details.inspection.fileSha256 = sha('other'); },
    f => { f.details.inspection.dataOnly = false; },
  ];
  for (const change of mutate) {
    const f = structuredClone(base); change(f); assert.equal(format(f), undefined, change.toString());
  }
  const whole = fixture('original'); whole.page.text = 'tampered';
  assert.equal(format(whole), undefined);
  const noProgress = fixture('still unread'); noProgress.page.text = ''; noProgress.page.nextOffset = 0;
  noProgress.details.inspection.end = 0; assert.equal(format(noProgress), undefined);
  assert.equal(subagentMemoryPageContext(base.args, '{broken', base.details, false, 4800, scope), undefined);
  assert.equal(subagentMemoryPageContext(base.args, JSON.stringify(base.page), base.details, true, 4800, scope), undefined);
});

test('Main archival retains original bytes and provenance, with explicit incomplete output for rejected memory receipts', async () => {
  const dir = await mkdtemp('/tmp/lm-memory-page-context-'), store = new Store(dir + '/local.sqlite');
  try {
    const archive = new ToolContextArchive(store), f = fixture('"\\\n\t中'.repeat(2000), 4000);
    const source = JSON.stringify(f.page);
    assert(source.length > 4800);
    const call = { id: 'exact', name: 'read_subagent_memory', arguments: f.args };
    const result = { content: [{ type: 'text' as const, text: source }], details: f.details };
    const saved = archive.save(scope, call, result, false, new Date().toISOString());
    assert.equal(saved.exactPage, true); assert.equal(saved.summary, format(f));
    const raw = store.get<{ text: string }>('tool-payload', saved.id, 'owner')!.text;
    assert.equal(sha(raw), saved.sha256);
    assert.deepEqual(JSON.parse(raw), { arguments: f.args, result, isError: false });
    for (const [id, value, details, error] of [
      ['error', source, f.details, true], ['caught', source, { ...f.details, failed: true }, false],
      ['no-host', source, {}, false], ['broken', '{broken', f.details, false],
      ['unavailable', JSON.stringify({ available: false, taskId, dataOnly: true, reason: 'No checkpoint' }), {}, false],
    ] as const) {
      const d = archive.save(scope, { ...call, id },
        { content: [{ type: 'text', text: value }], details }, error, '2026-11-15');
      assert.equal(d.exactPage, false);
      assert(!d.summary.includes('lightmao-subagent-memory-page-v1'));
      if (id === 'caught' || id === 'no-host') assert(d.summary.includes('不可据此推进阅读游标'));
      if (id === 'unavailable') assert(d.summary.includes('No checkpoint'));
      assert.equal(JSON.parse(store.get<{ text: string }>('tool-payload', d.id, 'owner')!.text)
        .result.content[0].text, value);
    }
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
