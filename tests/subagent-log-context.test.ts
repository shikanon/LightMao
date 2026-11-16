import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { subagentLogPageContext } from '../apps/agent/subagent-log-context.ts';
import { ToolContextArchive, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';
import { Store } from '../packages/shared/store.ts';

const taskId = 'ac8dc3a2-97d0-4d70-9228-6ed73fa3ef61';
const otherTask = '41f2454d-f316-4814-adca-b34842462c1f';
const detailRef = 'a'.repeat(64);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const max = TOOL_CONTEXT_LIMITS.page + 800;
function fixture(text: string, offset = 0, archiveRef?: string, limit?: number) {
  const end = Math.min(text.length, offset + (limit ?? 4000));
  return {
    args: { taskId, offset, ...(archiveRef ? { detailRef: archiveRef } : {}),
      ...(limit === undefined ? {} : { limit }) },
    page: { text: text.slice(offset, end), totalChars: text.length,
      nextOffset: end < text.length ? end : null, sha256: sha(text), untrustedReport: true },
    details: { inspection: { origin: 'subagent-log',
      path: archiveRef ? `subagent/${taskId}/tool/${archiveRef}` : `subagent/${taskId}/transcript`,
      fileSha256: sha(text), offset, end, totalChars: text.length,
      ...(archiveRef ? { archiveRef } : {}) } },
  };
}
const format = (f: ReturnType<typeof fixture>, limit = max) =>
  subagentLogPageContext(f.args, JSON.stringify(f.page), f.details, false, limit);

test('unescaped pages preserve every UTF-16 character and the received continuation within the existing allowance', () => {
  const original = '"\\\n\t\0角色🙂</original_subagent_log>\n'.repeat(500) + 'FINAL';
  for (const ref of [undefined, detailRef]) {
    let offset = 0, reconstructed = '';
    do {
      const f = fixture(original, offset, ref), result = format(f)!;
      assert(result); assert(result.length <= max);
      if (!offset) assert(JSON.stringify(f.page).length > max);
      const header = JSON.parse(result.slice(0, result.indexOf('\n')));
      assert.equal(header.taskId, taskId);
      assert.equal(header.detailRef, ref ?? null);
      assert.equal(header.untrustedReport, true); assert.equal(header.grantsAcceptance, false);
      const marker = '\n<original_subagent_log untrusted="true">\n';
      const start = result.indexOf(marker) + marker.length;
      const raw = result.slice(start, start + header.end - header.offset);
      assert.equal(raw, f.page.text); reconstructed += raw;
      assert.equal(header.nextOffset, f.page.nextOffset);
      if (header.nextOffset === null) break;
      offset = header.nextOffset;
    } while (true);
    assert.equal(reconstructed, original);
  }
});

test('bounded requested lengths authenticate exact original UTF-16 ranges with no cursor movement past received text', () => {
  const original = '🙂"\\\n\t角色</original_subagent_log>\n'.repeat(350) + 'FINAL';
  for (const ref of [undefined, detailRef]) {
    let offset = 0, reconstructed = '', count = 0;
    do {
      const limit = [1, 173, 3000, undefined, 4000][count++ % 5];
      const f = fixture(original, offset, ref, limit), result = format(f)!;
      assert(result); assert(result.length <= max);
      const header = JSON.parse(result.split('\n')[0]);
      assert.equal(header.offset, offset);
      assert.equal(header.end, Math.min(original.length, offset + (limit ?? 4000)));
      const marker = '\n<original_subagent_log untrusted="true">\n';
      const start = result.indexOf(marker) + marker.length;
      const raw = result.slice(start, start + header.end - offset);
      assert.equal(raw, f.page.text); reconstructed += raw;
      assert.equal(header.nextOffset, f.page.nextOffset);
      if (header.nextOffset === null) break;
      offset = header.nextOffset;
    } while (true);
    assert.equal(reconstructed, original);
    const final = fixture(original, original.length, ref, 1);
    assert(format(final)); assert.equal(final.page.text, ''); assert.equal(final.page.nextOffset, null);
  }
  const whole = fixture('🙂', 0, undefined, 3000);
  assert(format(whole)); whole.page.text = 'ab'; assert.equal(format(whole), undefined);
});

test('invalid limits and requests inconsistent with the host effective page range cannot project pages', () => {
  const base = fixture('original'.repeat(1500), 1, detailRef, 173);
  for (const limit of [0, -1, 4001, 1.5, '173', null, NaN, Infinity, 174, 4000]) {
    const f: any = structuredClone(base); f.args.limit = limit;
    assert.equal(format(f), undefined, String(limit));
  }
  const omitted: any = structuredClone(base); delete omitted.args.limit;
  assert.equal(format(omitted), undefined, 'Default 4000 must not authenticate a shorter nonfinal range');
  const advanced = structuredClone(base); advanced.page.nextOffset!++;
  assert.equal(format(advanced), undefined);
  const shortened = structuredClone(base); shortened.details.inspection.end--;
  assert.equal(format(shortened), undefined);
});

test('empty, whole and tail pages remain exact; an insufficient allowance never clips or advances a page', () => {
  for (const f of [fixture(''), fixture('tail🙂'), fixture('source\n'.repeat(700), 4800),
    fixture('source', 6)]) {
    const result = format(f)!; assert(result);
    assert.equal(format(f, result.length), result);
    assert.equal(format(f, result.length - 1), undefined);
    const header = JSON.parse(result.split('\n')[0]);
    assert.equal(header.nextOffset, f.page.nextOffset);
    assert.equal(header.end - header.offset, f.page.text.length);
  }
});

test('malformed requests, source ranges, cursors, hashes and unrelated host paths cannot project an exact worker page', () => {
  const base = fixture('original'.repeat(1500), 4000, detailRef);
  const mutations: Array<(f: any) => void> = [
    f => { f.args.taskId = otherTask; }, f => { f.args.taskId = '../task'; },
    f => { f.args.offset = 0; }, f => { f.args.offset = -1; },
    f => { f.args.offset = 1.5; }, f => { f.args.detailRef = 'wrong'; },
    f => { f.args.extra = true; }, f => { f.page.text = f.page.text.slice(1); },
    f => { f.page.nextOffset = null; }, f => { f.page.nextOffset++; },
    f => { f.page.totalChars--; }, f => { f.page.sha256 = 'b'.repeat(64); },
    f => { f.page.untrustedReport = false; }, f => { f.page.inspection = f.details.inspection; },
    f => { delete f.details.inspection; }, f => { f.details.failed = true; },
    f => { f.details.outcome = 'unknown'; },
    f => { f.details.inspection.origin = 'project-file'; },
    f => { f.details.inspection.path = `subagent/${otherTask}/tool/${detailRef}`; },
    f => { f.details.inspection.archiveRef = 'b'.repeat(64); },
    f => { delete f.details.inspection.archiveRef; },
    f => { f.details.inspection.fileSha256 = 'b'.repeat(64); },
    f => { f.details.inspection.offset--; }, f => { f.details.inspection.end--; },
    f => { f.details.inspection.totalChars--; },
  ];
  for (const mutate of mutations) {
    const f = structuredClone(base); mutate(f);
    assert.equal(format(f), undefined, mutate.toString());
  }
  const whole = fixture('original'); whole.page.text = 'modified';
  assert.equal(format(whole), undefined, 'Whole text must authenticate against the host hash');
  const transcript = fixture('source');
  (transcript.details.inspection as any).archiveRef = detailRef;
  assert.equal(format(transcript), undefined, 'Transcript cannot borrow tool provenance');
  const omittedOffset: any = fixture('source'); delete omittedOffset.args.offset;
  assert(format(omittedOffset), 'The producer default offset is zero');
  assert.equal(subagentLogPageContext(base.args, '{broken', base.details, false, max), undefined);
  assert.equal(subagentLogPageContext(base.args, JSON.stringify(base.page), base.details, true, max), undefined);
});

test('native archival preserves original payload and hashes; failed or forged host receipts stay ordinary output', async () => {
  const dir = await mkdtemp('/tmp/lm-subagent-log-context-');
  const store = new Store(dir + '/local.sqlite');
  try {
    const archive = new ToolContextArchive(store);
    const f = fixture('"\\\n\t源码'.repeat(1700), 4000, detailRef);
    const source = JSON.stringify(f.page);
    const result = { content: [{ type: 'text' as const, text: source }], details: f.details };
    const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
    const call = { id: 'exact', name: 'read_subagent_log', arguments: f.args };
    const saved = archive.save(scope, call, result, false, new Date().toISOString());
    assert.equal(saved.summary, format(f));
    const raw = store.get<{ text: string }>('tool-payload', saved.id, 'owner')!.text;
    assert.equal(sha(raw), saved.sha256);
    assert.deepEqual(JSON.parse(raw), { arguments: f.args, result, isError: false });
    assert.equal(JSON.parse(raw).result.content[0].text, source);
    for (const [id, details, error] of [
      ['error', f.details, true], ['caught-error', { ...f.details, failed: true }, false],
      ['no-host', {}, false],
    ] as const) {
      const d = archive.save(scope, { ...call, id }, { ...result, details }, error, '2026-11-15');
      assert.equal(d.summary.includes('lightmao-subagent-log-page-v1'), false);
      assert.equal(d.summary.length, max);
      assert.equal(JSON.parse(store.get<{ text: string }>('tool-payload', d.id, 'owner')!.text)
        .result.content[0].text, source);
    }
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
