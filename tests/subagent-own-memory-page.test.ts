import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { createSubagentMemoryTools } from '../apps/agent/subagent-memory-tools.ts';
import { subagentOwnMemoryPageContext } from '../apps/agent/subagent-memory-page.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const taskId = 'ca6a5709-69db-4802-8a0b-e340efc9481a';
const agentId = '620c00cf-d1d6-4478-bf97-dc18df7c6486';
const scope = { ownerId: 'owner', projectId: taskId, sessionId: taskId, runId: 'fresh-child-attempt' };
function fixture(text: string, offset = 0) {
  let end = Math.min(text.length, offset + 4000);
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
  const page = { revision: 7, checkpointId: sha('checkpoint'), text: text.slice(offset, end),
    offset, nextOffset: end, totalChars: text.length, complete: end === text.length,
    sha256: sha(text), dataOnly: true, available: true, taskId, agentId };
  return { args: offset ? { offset } : {}, page, details: { inspection: {
    origin: 'subagent-own-memory', ownerId: scope.ownerId, projectId: taskId, sessionId: taskId,
    taskId, agentId, path: `subagent/${taskId}/memory/${page.checkpointId}`,
    checkpointId: page.checkpointId, revision: page.revision, fileSha256: page.sha256,
    offset, end, totalChars: text.length, dataOnly: true,
  } } };
}
const format = (f: ReturnType<typeof fixture>, max = 4800, target = scope) =>
  subagentOwnMemoryPageContext(f.args, JSON.stringify(f.page), f.details, false, max, target);

test('own memory pages carry exact text and read revision across Unicode splits, literal tags, end and empty end', () => {
  const original = 'x'.repeat(3999) + '🙂' + '"\\\n\t中</original_subagent_memory>'.repeat(430);
  let offset = 0, received = '';
  do {
    const f = fixture(original, offset), result = format(f)!; assert(result);
    const header = JSON.parse(result.split('\n')[0]);
    assert(result.length <= 4800); assert.equal(header.revision, 7); assert.equal(header.agentId, agentId);
    assert.equal(header.offset, offset); assert.equal(header.nextOffset, f.page.nextOffset);
    assert.equal(header.complete, f.page.complete); assert.equal(header.dataOnly, true);
    assert.equal(header.grantsPermissions, false); assert.equal(header.grantsAcceptance, false);
    const marker = '\n<original_subagent_memory untrusted="true" data_only="true">\n';
    const start = result.indexOf(marker) + marker.length;
    const body = result.slice(start, start + header.end - header.offset);
    assert.equal(body, f.page.text); assert(!/[\uD800-\uDBFF]$/u.test(body));
    received += body; offset = header.nextOffset;
    if (header.complete) break;
  } while (true);
  assert.equal(received, original);
  for (const f of [fixture(''), fixture('one🙂'), fixture(original, original.length)]) {
    const result = format(f)!; assert(result);
    assert.equal(format(f, result.length), result);
    assert.equal(format(f, result.length - 1), undefined);
  }
});

test('own reader rejects Main requests, foreign private scope, checkpoint/actor/range mismatch and untrusted receipts', () => {
  const base = fixture('original'.repeat(1700), 4000);
  const changes: Array<(f: any) => void> = [
    f => { f.args.taskId = taskId; }, f => { f.args.offset = null; },
    f => { f.args.offset = '4000'; }, f => { f.args.offset = 1.5; },
    f => { f.args.offset = Number.MAX_SAFE_INTEGER + 1; },
    f => { f.page.agentId = 'other'; }, f => { delete f.page.agentId; },
    f => { f.page.taskId = agentId; }, f => { f.page.checkpointId = sha('other'); },
    f => { f.page.revision++; }, f => { f.page.sha256 = sha('other'); },
    f => { f.page.offset++; }, f => { f.page.nextOffset++; }, f => { f.page.totalChars--; },
    f => { f.page.complete = true; }, f => { f.page.dataOnly = false; },
    f => { f.page.available = false; }, f => { f.page.text += 'x'; },
    f => { f.page.inspection = f.details.inspection; },
    f => { f.page.text = 'x'.repeat(3999) + '\uD83D'; },
    f => { f.page.text = '\uDE42' + 'x'.repeat(3999); },
    f => { delete f.details.inspection; }, f => { f.details.failed = true; },
    f => { f.details.outcome = 'unknown'; },
    ...['ownerId', 'projectId', 'sessionId', 'taskId', 'agentId', 'path'].map(
      field => (f: any) => { f.details.inspection[field] = 'other'; }),
    ...['offset', 'end', 'totalChars', 'revision'].map(
      field => (f: any) => { f.details.inspection[field]++; }),
    f => { f.details.inspection.origin = 'subagent-memory'; },
    f => { f.details.inspection.checkpointId = sha('other'); },
    f => { f.details.inspection.fileSha256 = sha('other'); },
    f => { f.details.inspection.dataOnly = false; },
  ];
  for (const change of changes) {
    const f = structuredClone(base); change(f); assert.equal(format(f), undefined, change.toString());
  }
  for (const target of [
    { ...scope, ownerId: 'other' }, { ...scope, projectId: agentId },
    { ...scope, sessionId: 'main-session' },
  ]) assert.equal(format(base, 4800, target), undefined);
  const whole = fixture('original'); whole.page.text = 'tampered';
  assert.equal(format(whole), undefined);
  const empty = fixture('unread'); empty.page.text = ''; empty.page.nextOffset = 0;
  empty.details.inspection.end = 0; assert.equal(format(empty), undefined);
  assert.equal(subagentOwnMemoryPageContext(base.args, '{broken', base.details, false, 4800, scope), undefined);
  assert.equal(subagentOwnMemoryPageContext(base.args, JSON.stringify(base.page), base.details, true, 4800, scope), undefined);
});

test('private read adapter keeps host receipts out of text and raw archives intact; failures cannot claim complete pages', async () => {
  const dir = await mkdtemp('/tmp/lm-own-memory-context-'), store = new Store(dir + '/local.sqlite');
  try {
    const archive = new ToolContextArchive(store), f = fixture('"\\\n\t🙂中'.repeat(1800), 4000);
    const tools = createSubagentMemoryTools({ read: async () => ({ ...f.page, inspection: f.details.inspection }),
      update: async () => { assert.fail('Read cannot update semantic memory'); } });
    const result = await tools[0].execute('read', f.args, new AbortController().signal);
    const source = result.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
    assert(source.length > 4800); assert.deepEqual(JSON.parse(source), f.page);
    assert.deepEqual(result.details, f.details); assert(!source.includes('inspection'));
    const call = { id: 'read', name: 'read_subagent_memory', arguments: f.args };
    const saved = archive.save(scope, call, result, false, '2026-11-15');
    assert.equal(saved.exactPage, true); assert.equal(saved.summary, format(f));
    const raw = store.get<{ text: string }>('tool-payload', saved.id, 'owner')!.text;
    assert.equal(sha(raw), saved.sha256);
    assert.deepEqual(JSON.parse(raw), { arguments: f.args, result, isError: false });
    for (const [id, value, details, error] of [
      ['error', source, f.details, true], ['caught', source, { ...f.details, failed: true }, false],
      ['no-host', source, {}, false], ['broken', '{broken', f.details, false],
      ['unavailable', JSON.stringify({ revision: 0, dataOnly: true, text: '尚无独立记忆检查点' }), {}, false],
    ] as const) {
      const d = archive.save(scope, { ...call, id },
        { content: [{ type: 'text', text: value }], details }, error, '2026-11-15');
      assert.equal(d.exactPage, false); assert(!d.summary.includes('lightmao-subagent-memory-page-v1'));
      if (id === 'caught' || id === 'no-host') assert(d.summary.includes('不可据此推进阅读游标'));
      if (id === 'unavailable') assert(d.summary.includes('尚无独立记忆检查点'));
      assert.equal(JSON.parse(store.get<{ text: string }>('tool-payload', d.id, 'owner')!.text)
        .result.content[0].text, value);
    }
    const failedTools = createSubagentMemoryTools({ read: async () => { throw Error('MEMORY.md integrity failure'); },
      update: async () => ({}) });
    const failed = await failedTools[0].execute('failure', {}, new AbortController().signal);
    assert.deepEqual(failed.details, { failed: true });
    assert.equal(archive.save(scope, { ...call, id: 'failure', arguments: {} }, failed, false, '2026-11-15').exactPage, false);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
