import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import {
  decideHistorySnapshot,
  discardHistoryFinding,
  historySnapshots,
  learnFromMemoryHistory,
  mineMemoryHistory,
} from '../apps/agent/memory-history-learning.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import {
  ProjectMemoryFiles,
  reconcileAllProjectMemory,
} from '../apps/agent/project-memory-files.ts';
import type { DreamComplete } from '../apps/agent/project-dream-candidates.ts';
import { setImpactFeedback } from '../apps/agent/memory-impact.ts';

const owner = 'user',
  project = 'project';
const lesson = {
  title: '结算流水',
  claim: '结算流水在合并后按流水号去重。',
  type: 'workflow',
  appliesWhen: '月末结算流水',
  verifyWith: '逐笔比对原始受理清单与最终账目',
  withdrawWhen: '流水号字段发生变化时停用',
  tags: ['结算'],
  evidence: [0, 1],
};
const detail = '还应排除撤销交易。';
const answer = (findings: unknown[]) => ({ text: JSON.stringify({ findings }) });
const reviewed = (complete: DreamComplete, key: string, review?: DreamComplete['review']) =>
  Object.assign(complete, {
    cacheKey: key,
    review:
      review ?? (async (_context: unknown, items: unknown[]) => new Set(items.map((_, i) => i))),
  });
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'project-dream-'));
  const root = join(dir, 'project');
  await mkdir(root);
  const store = new Store(join(dir, 'db'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await grantMemoryProject(store, owner, project, root);
  const updated = new Date(Date.now() - 10_000).toISOString();
  const seed = (id: string, tail = 0, stamp = updated) =>
    store.put('session', owner, {
      id,
      projectId: project,
      status: 'completed',
      updatedAt: stamp,
      messages: [
        { id: 'm', role: 'user', text: lesson.claim + (id === 'b' ? detail : '') },
        ...Array.from({ length: tail }, (_, i) => ({
          id: String(i),
          role: 'assistant',
          text: '助手声称已完成步骤' + i,
        })),
      ],
    });
  const tool = (sessionId: string, failed = false) => {
    const id = 'tool-' + sessionId;
    const text = JSON.stringify({
      result: {
        content: [
          { type: 'text', text: failed ? 'TypeError private diagnostic' : '结算流水去重比对完成' },
        ],
      },
    });
    store.put('tool-detail', owner, {
      id,
      projectId: project,
      sessionId,
      name: 'test',
      state: failed ? 'failed' : 'completed',
      isError: failed,
      payloadChars: text.length,
      sha256: memoryContentSha(text),
    });
    store.put('tool-payload', owner, { id, text });
  };
  const mem = new ProjectMemoryFiles(store, root);
  const learn = (findings: unknown[], key = 'model') =>
    learnFromMemoryHistory(store, owner, project, root, 8, {
      notes: [],
      complete: reviewed(async () => answer(findings), key),
    });
  return { root, store, mem, seed, tool, learn };
}

test('focused older sessions and receipts survive assistant-heavy samples and source caps', async (t) => {
  const { store, seed, tool } = await fixture(t);
  for (let i = 0; i < 25; i++) {
    const id = 's-' + i;
    seed(id, 10, i === 24 ? '2025-01-01' : '2026-01-01');
    tool(id);
  }
  let called = 0;
  await mineMemoryHistory(store, owner, project, 16, {
    notes: [],
    focusSessions: ['s-24'],
    complete: async ({ prompt }) => {
      const { samples } = JSON.parse(prompt) as {
        samples: { kind: string; role: string; session: string; traceTarget: number }[];
      };
      assert.equal(samples[0].session, 's-24');
      assert.equal(samples[0].traceTarget, 0);
      assert.equal(samples.filter((s) => s.role === 'user').length, 16);
      assert.equal(samples.filter((s) => s.kind === 'tool').length, 16);
      assert.ok(samples.length <= 48);
      called++;
      return answer([]);
    },
  });
  assert.equal(called, 1);
});

test('a lone scheduled session is reviewed but cannot substantiate a cross-session rule', async (t) => {
  const { store, seed, tool } = await fixture(t);
  seed('a');
  tool('a');
  let calls = 0;
  const run = await mineMemoryHistory(store, owner, project, 8, {
    notes: [],
    focusSessions: ['a'],
    complete: reviewed(async () => {
      calls++;
      return answer([lesson]);
    }, 'single'),
  });
  assert.equal(calls, 1);
  assert.equal(run.findings, 0);
  assert.equal(run.rejected, 1);
});

test('project lessons preserve steps, verification and alternate approaches without personal preferences', async (t) => {
  const { seed, mem, learn } = await fixture(t);
  seed('a');
  seed('b');
  const result = await learn([
    {
      ...lesson,
      claim: lesson.claim.repeat(36),
      keepStep: '先合并',
      correctStep: '避免重复计入',
      outcomeDifference: '核对撤销交易后金额一致',
      alternative: '改为按原始单据审计',
    },
    { ...lesson, type: 'preference' },
    { ...lesson, scope: 'personal' },
    { ...lesson, claim: '用户喜欢每次都附上清单。' },
    { ...lesson, type: 'warning' },
  ]);
  assert.equal(result.findings, 1);
  assert.equal(result.rejected, 4);
  const [row] = mem.provisionalSearch(owner, project, lesson.title);
  assert.match(row.text, /保留步骤：先合并/);
  assert.match(row.text, /纠正步骤：避免重复计入/);
  assert.match(row.text, /成败差异：核对撤销交易后金额一致/);
  const prompt = await mem.index(owner, project, lesson.title);
  assert.match(prompt, /"verifyWith":"逐笔比对原始受理清单与最终账目"/);
  assert.match(prompt, /"alternative":"改为按原始单据审计"/);
});

test('withdrawal follows the normalized claim and exact evidence across regrouping, retagging and new models', async (t) => {
  const { root, store, seed, mem, learn } = await fixture(t);
  seed('a');
  seed('b');
  const initial = await learn([lesson]);
  const other = { ...lesson, title: '对账步骤', claim: '将清单与最终账目逐项比较。' };
  const changed = {
    ...lesson,
    evidence: [1, 0],
    title: '新标题',
    tags: ['新标签'],
    claim: lesson.claim.replace('。', '！'),
  };
  await learn([other, changed], 'other');
  await decideHistorySnapshot(store, owner, project, root, initial.snapshotId!, 'discard');
  await learn([changed, other], 'third');
  const notes = await mem.list(owner, project, '', 0, 10, 'review');
  assert.deepEqual(
    notes.map((n) => n.title),
    [other.title],
  );
  assert.equal(mem.provisionalSearch(owner, project, changed.title).length, 0);
});

test('verified short warnings expire relative to failure evidence, regardless of later reviews', async (t) => {
  const { store, seed, mem, tool, learn } = await fixture(t);
  seed('a');
  seed('b');
  tool('a', true);
  const warning = {
    ...lesson,
    type: 'warning',
    claim: '流水合并时报 TypeError，先核对字段。',
    evidence: [1, 2],
  };
  assert.equal((await learn([warning])).findings, 1);
  assert.equal(mem.provisionalSearch(owner, project, lesson.title).length, 1);
  const [snapshot] = historySnapshots(store, owner, project);
  assert.ok(snapshot.findings[0].expiresAt);
  const future = Date.now() + 8 * 86_400_000;
  t.mock.method(Date, 'now', () => future);
  assert.equal((await learn([warning], 'new-model')).findings, 0);
  assert.equal(mem.provisionalSearch(owner, project, lesson.title).length, 0);
});

test('secondary citations and optional trace supplements reach independent review and drift blocks adoption', async (t) => {
  const { store, seed, mem, root } = await fixture(t);
  seed('a');
  seed('b');
  let reviews = 0;
  const trace = {
    text: JSON.stringify({ traceRequest: { target: 1, reason: 'conditions', focus: 'failure' } }),
  };
  const check = async (context: unknown) => {
    assert.equal(
      (context as { traceSupplement: { integrity: string } }).traceSupplement.integrity,
      'unavailable',
    );
    reviews++;
    return new Set([0]);
  };
  await learnFromMemoryHistory(store, owner, project, root, 8, {
    notes: [],
    complete: reviewed(
      async ({ prompt }) => (JSON.parse(prompt).traceSupplement ? answer([lesson]) : trace),
      'extract',
      check,
    ),
  });
  const summary = await mem.generateDreamCandidates(
    owner,
    project,
    reviewed(
      async ({ prompt }) => {
        assert.ok(prompt.includes(detail));
        if (!prompt.includes('traceSupplement=')) return trace;
        return {
          text: JSON.stringify({
            candidates: [
              {
                replaceText: lesson.claim,
                proposedText: lesson.claim + detail,
                evidenceRef: 'source-1',
                evidenceQuote: detail,
              },
            ],
          }),
        };
      },
      'correct',
      check,
    ),
  );
  assert.deepEqual(summary.errors, []);
  assert.equal(summary.candidates, 1);
  assert.equal(reviews, 2);
  const [edit] = mem.listDreamCandidates(owner, project);
  assert.equal(edit.source.sessionId, 'b');
  store.remove('session', 'b', owner);
  await assert.rejects(mem.decideDreamCandidate(owner, project, edit.id, 'approved'), /变化/);
});

test('current revision negative feedback reopens cached review once without turning feedback into proof', async (t) => {
  const { store, seed, mem, learn } = await fixture(t);
  seed('a');
  seed('b');
  await learn([lesson]);
  const [row] = mem.provisionalSearch(owner, project, lesson.title);
  const reg = store.get<{ liveSha: string }>('project-memory-file-v2', row.id, owner)!;
  const version = memoryContentSha(JSON.stringify(['note', row.id, reg.liveSha, row.revision]));
  const seen: string[] = [];
  const run = () =>
    mem.generateDreamCandidates(owner, project, async ({ prompt }) => {
      seen.push(prompt);
      return { text: '{"candidates":[]}' };
    });
  assert.equal((await run()).called, 1);
  store.put('memory-impact-run-v1', owner, {
    id: 'run',
    projectId: project,
    items: [
      { kind: 'note', lesson: row.id, version: 'other', feedback: ['wrong'], feedbackRevision: 1 },
      { kind: 'note', lesson: row.id, version, feedback: [], feedbackRevision: 0 },
    ],
  });
  assert.equal((await run()).called, 0);
  setImpactFeedback(store, owner, project, 'run', {
    lesson: row.id,
    version,
    feedback: ['rework'],
    feedbackRevision: 0,
  });
  assert.equal((await run()).called, 1);
  assert.match(seen[1], /"rework":1/);
  assert.match(seen[1], /"wrong":0/);
  assert.equal((await run()).called, 0);
  setImpactFeedback(store, owner, project, 'run', {
    lesson: row.id,
    version,
    feedback: [],
    feedbackRevision: 1,
  });
  assert.equal((await run()).called, 1);
  assert.doesNotMatch(seen[2], /"rework":1/);
});

test('a regular maintenance pass and a deterministic scan cannot publish an interrupted model batch', async (t) => {
  const { root, store, seed, mem } = await fixture(t);
  seed('a');
  seed('b');
  await reconcileAllProjectMemory(store);
  assert.equal(store.list('memory-history-session', owner).length, 0);
  const draft = await mineMemoryHistory(store, owner, project, 8, {
    notes: [],
    complete: reviewed(async () => answer([lesson]), 'scheduled'),
  });
  assert.equal(draft.findings, 1);
  await reconcileAllProjectMemory(store);
  await learnFromMemoryHistory(store, owner, project, root);
  assert.equal(historySnapshots(store, owner, project)[0].status, 'pending');
  assert.equal(mem.provisionalSearch(owner, project, lesson.title).length, 0);
});

test('regular extraction reuses six sampled receipts instead of walking the full archive', async (t) => {
  const { store, seed } = await fixture(t);
  seed('a');
  seed('b');
  const archive = new ToolContextArchive(store);
  for (let i = 0; i < 24; i++) {
    const failed = i % 2 === 0;
    archive.save(
      { ownerId: owner, projectId: project, sessionId: 'a', runId: 'a' },
      { name: 'read_file', id: 't' + i, arguments: { path: 'private.csv' } },
      {
        content: [{ type: 'text', text: failed ? 'ENOENT SECRET' : 'check completed' }],
        details: {},
      },
      failed,
      new Date(Date.now() - 60000 + i).toISOString(),
    );
  }
  const read = t.mock.method(store, 'get');
  let calls = 0;
  await mineMemoryHistory(store, owner, project, 8, {
    notes: [],
    complete: async ({ prompt }) => {
      assert.equal(
        read.mock.calls.filter((call) => call.arguments[0] === 'tool-payload').length,
        6,
      );
      const { traces } = JSON.parse(prompt);
      assert.equal(traces[0].steps.length, 6);
      assert.equal(traces[0].steps[0].outcome, 'failed');
      assert.equal(traces[0].steps[1].outcome, 'completed');
      assert.doesNotMatch(prompt, /private.csv|SECRET|traceSupplement/);
      calls++;
      return answer([]);
    },
  });
  assert.equal(calls, 1);
});

test('old discarded batches protect the same lesson during the first regrouped review after upgrade', async (t) => {
  const { store, seed, learn } = await fixture(t);
  seed('a');
  seed('b');
  await mineMemoryHistory(store, owner, project, 8, {
    notes: [],
    complete: reviewed(async () => answer([lesson]), 'legacy'),
  });
  const [snapshot] = historySnapshots(store, owner, project);
  store.put('memory-history-snapshot', owner, { ...snapshot, status: 'discarded' });
  const result = await learn([{ ...lesson, tags: ['new'], evidence: [1, 0] }], 'new');
  assert.equal(result.findings, 0);
  assert.equal(historySnapshots(store, owner, project).length, 1);
});

test('a stale pending proposal does not block an independently rechecked edit after negative feedback', async (t) => {
  const { store, seed, mem, learn } = await fixture(t);
  seed('a');
  seed('b');
  await learn([lesson]);
  const [row] = mem.provisionalSearch(owner, project, lesson.title);
  const reg = store.get<{ liveSha: string }>('project-memory-file-v2', row.id, owner)!;
  const version = memoryContentSha(JSON.stringify(['note', row.id, reg.liveSha, row.revision]));
  const proposal = {
    replaceText: lesson.claim,
    proposedText: lesson.claim + detail,
    evidenceRef: 'source-1',
    evidenceQuote: detail,
  };
  const run = () =>
    mem.generateDreamCandidates(
      owner,
      project,
      reviewed(async () => ({ text: JSON.stringify({ candidates: [proposal] }) }), 'review'),
    );
  assert.equal((await run()).candidates, 1);
  const [pending] = mem.listDreamCandidates(owner, project);
  store.put('memory-impact-run-v1', owner, {
    id: 'r',
    projectId: project,
    items: [{ kind: 'note', lesson: row.id, version, feedback: ['wrong'], feedbackRevision: 1 }],
  });
  await assert.rejects(mem.decideDreamCandidate(owner, project, pending.id, 'approved'), /变化/);
  assert.equal((await run()).candidates, 1);
  const checked = mem.listDreamCandidates(owner, project).find((item) => item.id !== pending.id)!;
  assert.equal(
    (await mem.decideDreamCandidate(owner, project, checked.id, 'approved')).status,
    'approved',
  );
});

test('a single withdrawal is atomic, scoped and idempotent, retaining other findings until explicitly withdrawn', async (t) => {
  const { root, store, seed, mem, learn } = await fixture(t);
  seed('a');
  seed('b');
  const other = { ...lesson, title: '对账流程', claim: '财务复核时先比对原始受理清单。' };
  const draft = await mineMemoryHistory(store, owner, project, 8, {
    notes: [],
    complete: reviewed(async () => answer([lesson, other]), 'model'),
  });
  const id = draft.snapshotId!;
  const discard = (index: number) => discardHistoryFinding(store, owner, project, id, index);
  assert.throws(() => discard(0), { statusCode: 409 });
  assert.throws(() => discardHistoryFinding(store, 'different', project, id, 0), {
    statusCode: 404,
  });
  assert.throws(() => discardHistoryFinding(store, owner, 'different', id, 0), { statusCode: 404 });
  await decideHistorySnapshot(store, owner, project, root, id, 'accept');
  assert.throws(() => discard(2), { statusCode: 400 });
  assert.throws(() => discard(0.5), { statusCode: 400 });
  store.db.exec(`CREATE TRIGGER abort_withdraw BEFORE UPDATE ON records
    WHEN NEW.kind='memory-history-snapshot' BEGIN SELECT RAISE(ABORT,'fixture abort'); END;`);
  assert.throws(() => discard(0), /fixture abort/);
  store.db.exec('DROP TRIGGER abort_withdraw');
  assert.equal((await mem.list(owner, project, '', 0, 10, 'review')).length, 2);
  const first = discard(0);
  assert.equal(first.status, 'accepted');
  assert.deepEqual(first.discardedIndices, [0]);
  assert.deepEqual(discard(0), first);
  assert.deepEqual(
    (await mem.list(owner, project, '', 0, 10, 'review')).map((n) => n.title),
    [other.title],
  );
  assert.equal((await learn([{ ...lesson, evidence: [1, 0] }], 'new')).findings, 0);
  const last = discard(1);
  assert.equal(last.status, 'discarded');
  assert.deepEqual(last.discardedIndices, [0, 1]);
  assert.deepEqual(discard(1), last);
  assert.equal((await mem.list(owner, project, '', 0, 10, 'review')).length, 0);
});

test('a scheduled deterministic scan checks authorization at commit without enabling per-finding actions on local batches', async (t) => {
  const { store, seed, tool, root } = await fixture(t);
  for (const id of ['a', 'b']) {
    seed(id);
    tool(id, true);
    const ref = 'tool-' + id;
    const receipt = store.get<{ id: string; name?: string }>('tool-detail', ref, owner)!;
    delete receipt.name;
    store.put('tool-detail', owner, receipt);
  }
  let checked = 0;
  await learnFromMemoryHistory(store, owner, project, root, 8, undefined, async () => {
    checked++;
  });
  assert.equal(checked, 1);
  const [local] = historySnapshots(store, owner, project);
  assert.equal(local.origin, 'local');
  assert.equal(local.status, 'accepted');
  assert.throws(() => discardHistoryFinding(store, owner, project, local.id, 0), {
    statusCode: 409,
  });
});

test('one malformed candidate cannot discard another; verifying uniqueness is not a factual claim', async (t) => {
  const { seed, learn, store } = await fixture(t);
  seed('a');
  seed('b');
  const result = await learn([
    { ...lesson, evidence: [0, 1, 0, 1, 0, 1] },
    { ...lesson, verifyWith: '核对输出是否按流水号唯一，并检查所有结果' },
    { ...lesson, claim: '所有场景的唯一方案是按流水号去重。' },
  ]);
  assert.equal(result.rejected, 2);
  assert.equal(result.findings, 1);
  assert.equal(
    historySnapshots(store, owner, project)[0].findings[0].verifyWith,
    '核对输出是否按流水号唯一，并检查所有结果',
  );
});

test('message excerpts retain original positions including corrections in the middle or tail', async (t) => {
  const { store } = await fixture(t);
  for (const [id, offset] of [
    ['a', 700],
    ['b', 1500],
  ] as const) {
    const text =
      '本项目财务日报按受理号去重。' +
      '前'.repeat(offset) +
      '最终更正，必须保留重复的所有行。' +
      '后'.repeat(1500 - offset);
    store.put('session', owner, {
      id,
      status: 'completed',
      projectId: project,
      updatedAt: '2027-01-01',
      messages: [{ id: 'request', role: 'user', text }],
    });
  }
  let reviewed = 0;
  const result = await mineMemoryHistory(store, owner, project, 8, {
    notes: [],
    complete: reviewedModel(),
  });
  function reviewedModel() {
    return Object.assign(
      async ({ prompt }: { prompt: string }) => {
        type S = { session: string; offset: number; text: string; sample: number };
        const { samples } = JSON.parse(prompt) as { samples: S[] };
        for (const id of ['a', 'b']) {
          const slices = samples.filter((s) => s.session === id);
          assert.equal(
            slices.reduce((n, s) => n + s.text.length, 0),
            600,
          );
          const original = store.get<{ messages: { text: string }[] }>('session', id, owner)!
            .messages[0].text;
          for (const sample of slices)
            assert.equal(
              sample.text,
              original.slice(sample.offset, sample.offset + sample.text.length),
            );
          assert.ok(slices.some((s) => s.text.includes('最终更正，必须保留重复的所有行。')));
        }
        return answer([
          {
            ...lesson,
            title: '最新规则',
            claim: '必须保留重复的所有行。',
            evidence: samples.filter((s) => s.text.includes('最终更正')).map((s) => s.sample),
          },
        ]);
      },
      {
        cacheKey: 'segments',
        review: async () => {
          reviewed++;
          return new Set([0]);
        },
      },
    );
  }
  assert.equal(result.findings, 1);
  assert.equal(reviewed, 1);
  for (const source of historySnapshots(store, owner, project)[0].findings[0].sources)
    assert.ok(source.range!.start > 300);
});
