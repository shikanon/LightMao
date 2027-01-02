import { execFileSync } from 'node:child_process';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { memoryTempDir, grantMemoryProject } from './project-memory-fixture.ts';
import {
  decideHistorySnapshot,
  learnFromMemoryHistory,
  historySnapshots,
} from '../apps/agent/memory-history-learning.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { matchesHistoryScope, reviewedDreamModel } from '../apps/agent/dream-evidence.ts';
import { idleBudget, idleDream, nextIdleProject } from '../apps/agent/dream-idle.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { historyTrace } from '../apps/agent/history-traces.ts';
import { modelFailureHints } from '../apps/agent/memory-failure-hints.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';

const owner = 'owner',
  project = 'project';
const title = '终审单据';
const claim = '终审单据仅红版按受理号去重。';
const lesson = {
  title,
  claim,
  type: 'workflow',
  appliesWhen: '仅红版',
  verifyWith: '对照流水',
  withdrawWhen: '版本发生变化',
  tags: [title],
  evidence: [0, 1],
};
const yes = {
  index: 0,
  entailed: true,
  scopePreserved: true,
  noContradiction: true,
  noCausalLeap: true,
};
async function fixture(t: TestContext) {
  const base = await mkdtemp(join(memoryTempDir(), 'dream-suite-')),
    root = join(base, 'project');
  await mkdir(root);
  const store = new Store(join(base, 'db'));
  t.after(async () => {
    store.close();
    await rm(base, { recursive: true, force: true });
  });
  await grantMemoryProject(store, owner, project, root);
  const at = new Date(Date.now() - 500000).toISOString();
  const seed = (id: string, role = 'user') =>
    store.put('session', owner, {
      id,
      updatedAt: at,
      projectId: project,
      status: 'completed',
      messages: [{ id: 'msg', role, text: id + claim }],
    });
  seed('one');
  seed('two');
  const mem = new ProjectMemoryFiles(store, root);
  const log: unknown[] = [];
  const model = (key: string, verdicts: unknown[] = [yes]) =>
    reviewedDreamModel(async ({ prompt }) => {
      const input = JSON.parse(prompt);
      log.push(input);
      if (input.samples) assert.ok(input.samples.every((s: { role: string }) => s.role === 'user'));
      return {
        model: key,
        tokens: 111,
        text: JSON.stringify(input.samples ? { findings: [lesson] } : { verdicts }),
      };
    }, key);
  const learn = (key: string, verdicts?: unknown[]) =>
    learnFromMemoryHistory(store, owner, project, root, 8, {
      notes: [],
      complete: model(key, verdicts),
    });
  return { store, root, mem, seed, log, model, learn };
}
test('review rejects unsupported summary, keeps evidence and isolated per-model caches', async (t) => {
  const { learn, store, mem, seed, log } = await fixture(t);
  assert.equal((await learn('weak', [{ ...yes, scopePreserved: false }])).rejected, 1);
  assert.equal(log.length, 2);
  assert.equal((await learn('weak')).findings, 0);
  assert.equal(log.length, 2);
  assert.equal((await learn('other')).findings, 1);
  assert.equal(log.length, 4);
  const [batch] = historySnapshots(store, owner, project);
  assert.equal(batch.status, 'accepted');
  assert.equal(batch.findings[0].sources.length, 2);
  const [hit] = mem.provisionalSearch(owner, project, title);
  assert.equal(hit.memoryKind, 'hypothesis');
  assert.equal(hit.appliesWhen, '仅红版');
  assert.equal(hit.withdrawWhen, '版本发生变化');
  assert.match(hit.text, /对照流水/);
  assert.match(await mem.index(owner, project, title + '红版'), /按受理号/);
  assert.doesNotMatch(await mem.index(owner, project, title + '黄版'), /按受理号/);
  await mem.setRankingFeedback(owner, project, hit.id, hit.revision, 'demote', '不再适用');
  assert.doesNotMatch(await mem.index(owner, project, title + '红版'), /按受理号/);
  assert.equal(mem.provisionalSearch(owner, project, title).length, 1);
  seed('one', 'assistant');
  assert.equal(mem.provisionalSearch(owner, project, title).length, 0);
});
test('unverified assistant agreement cannot produce a project lesson', async (t) => {
  const { seed, learn, log } = await fixture(t);
  seed('one', 'assistant');
  seed('two', 'assistant');
  assert.equal((await learn('test')).findings, 0);
  assert.deepEqual(log, []);
});
test('missing independent verdict cannot publish or poison retry', async (t) => {
  const { learn, log, store } = await fixture(t);
  await assert.rejects(learn('a', []), /不完整/);
  assert.deepEqual(historySnapshots(store, owner, project), []);
  assert.equal((await learn('a')).findings, 1);
  assert.equal(log.length, 4);
});
test('reviewing edits uses the physical model cache key separately from approval evidence', async (t) => {
  const { mem } = await fixture(t);
  const text = 'one' + claim;
  const id = await mem.createIntakeDraft(owner, project, 'sample.md', {
    title,
    category: 'decisions',
    body: '按姓名去重',
    source: {
      sessionId: 'one',
      ref: 'msg',
      quote: text,
      sha256: memoryContentSha(text),
      kind: 'message',
    },
  });
  await mem.review(owner, project, id, 1, 'approved');
  const model = (key: string, ok: boolean) =>
    reviewedDreamModel(
      async ({ prompt }) => ({
        text: JSON.stringify(
          prompt.includes('"claims":')
            ? { verdicts: [{ ...yes, entailed: ok }] }
            : {
                candidates: [
                  { replaceText: '按姓名去重', proposedText: claim, evidenceQuote: text },
                ],
              },
        ),
      }),
      key,
    );
  assert.equal((await mem.generateDreamCandidates(owner, project, model('a', false))).rejected, 1);
  assert.equal((await mem.generateDreamCandidates(owner, project, model('a', true))).called, 0);
  assert.equal((await mem.generateDreamCandidates(owner, project, model('b', true))).candidates, 1);
  const [edit] = mem.listDreamCandidates(owner, project);
  assert.equal((await mem.entry(owner, project, id)).text, '按姓名去重');
  await mem.decideDreamCandidate(owner, project, edit.id, 'approved');
  assert.equal((await mem.entry(owner, project, id)).text, claim);
});
test('personal idle pulses rotate only enabled projects and reserve one visit across windows', async t => {
  const { store } = await fixture(t);
  idleBudget(store, owner, project, 0);
  idleBudget(store, 'another-owner', project, 1);
  assert.equal(nextIdleProject(store, owner), undefined);
  idleBudget(store, owner, 'red', 1);
  idleBudget(store, owner, 'blue', 1);
  const first = nextIdleProject(store, owner);
  assert.ok(first === 'red' || first === 'blue');
  assert.equal(nextIdleProject(store, owner), undefined);
  const previous = store.list<{ id: string; projectId: string }>('memory-idle-dream', owner)
    .find(row => row.projectId === first)!;
  store.put('memory-idle-dream', owner, { ...previous, lastVisit: Date.now() - 190_000 });
  assert.equal(nextIdleProject(store, owner), first === 'red' ? 'blue' : 'red');
  assert.equal(nextIdleProject(store, 'another-owner'), project);
});

test('idle note corrections are opt-in, share the history budget, skip unchanged evidence and require approval', async t => {
  const { store, root, mem } = await fixture(t);
  const text = 'one' + claim;
  const id = await mem.createIntakeDraft(owner, project, 'sample.md', {
    title, category: 'decisions', body: '按姓名去重',
    source: { sessionId: 'one', ref: 'msg', quote: text, sha256: memoryContentSha(text), kind: 'message' },
  });
  await mem.review(owner, project, id, 1, 'approved');
  const nextWindow = () => {
    const [b] = store.list<{ id: string }>('memory-idle-dream', owner);
    store.put('memory-idle-dream', owner, { ...b, lastAt: Date.now() - 20 * 60_000 });
  };
  assert.equal(idleBudget(store, owner, project, 3).reviewNotes, false);
  const empty = reviewedDreamModel(async () => ({ text: '{"findings":[]}', tokens: 111 }), 'a');
  await idleDream(store, owner, project, root, () => true, async () => {}, async () => empty);
  assert.equal(idleBudget(store, owner, project).lastKind, 'history');
  assert.deepEqual(mem.listDreamCandidates(owner, project), []);
  nextWindow();
  idleBudget(store, owner, project, 3, true);
  let requests = 0;
  const caller = reviewedDreamModel(async ({ prompt }) => {
    requests++;
    return { tokens: 20, text: JSON.stringify(prompt.includes('"claims":')
      ? { verdicts: [yes] }
      : { candidates: [{ replaceText: '按姓名去重', proposedText: claim, evidenceQuote: text }] }) };
  }, 'a');
  const tick = () => idleDream(store, owner, project, root, () => true, async () => {}, async () => caller);
  await Promise.all([tick(), tick()]);
  assert.equal(requests, 2);
  const budget = idleBudget(store, owner, project);
  assert.equal(budget.lastKind, 'notes');
  assert.equal(budget.lastFindings, 1);
  assert.equal(budget.runs, 2);
  assert.equal(budget.calls, 3);
  assert.equal(budget.tokens, 151);
  assert.equal(mem.listDreamCandidates(owner, project, 'pending').length, 1);
  assert.equal((await mem.entry(owner, project, id)).text, '按姓名去重');
  nextWindow();
  assert.equal(await tick(), undefined);
  assert.equal(requests, 2);
  assert.equal(idleBudget(store, owner, project).runs, 2);
  assert.equal(idleBudget(store, owner, project, 0).reviewNotes, false);
});

test('foreground work aborts a pending idle model request and prevents publication', async t => {
  const { store, root } = await fixture(t);
  idleBudget(store, owner, project, 1);
  const window = new AbortController();
  const complete = reviewedDreamModel(async ({ signal }) => {
    assert.ok(signal);
    window.abort();
    signal.throwIfAborted();
    return { text: JSON.stringify({ findings: [lesson] }) };
  }, 'foreground');
  await assert.rejects(idleDream(store, owner, project, root, () => true,
    async () => {}, async () => complete, window.signal), { name: 'AbortError' });
  assert.deepEqual(historySnapshots(store, owner, project), []);
  assert.equal(idleBudget(store, owner, project).lastResult, 'failed');
  assert.equal(idleBudget(store, owner, project).calls, 1);
});

test('idle learning defaults off and charges one bounded batch across concurrent clients', async (t) => {
  const { store, root, model, log } = await fixture(t);
  let free = true;
  const tick = () =>
    idleDream(
      store,
      owner,
      project,
      root,
      () => free,
      async () => {},
      async () => model('idle'),
    );
  assert.equal(await tick(), undefined);
  idleBudget(store, owner, project, 1);
  free = false;
  assert.equal(await tick(), undefined);
  free = true;
  await Promise.all([tick(), tick(), tick()]);
  assert.equal(log.length, 2);
  const b = idleBudget(store, owner, project);
  assert.equal(b.calls, 2);
  assert.equal(b.tokens, 222);
  assert.equal(b.unknown, 0);
  assert.equal(b.runs, 1);
  assert.equal(b.lastResult, 'ok');
  assert.equal(b.lastFindings, 1);
  assert.equal(idleBudget(store, 'other', project).dailyRuns, 0);
  idleBudget(store, owner, project, 0);
  idleBudget(store, owner, project, 1);
  assert.equal(await tick(), undefined);
  assert.equal(log.length, 2);
  assert.throws(() => idleBudget(store, owner, project, 4));
});
test('disabling during inference blocks the next request and publication', async (t) => {
  const { store, root } = await fixture(t);
  idleBudget(store, owner, project, 1);
  const complete = reviewedDreamModel(async () => {
    idleBudget(store, owner, project, 0);
    return { text: JSON.stringify({ findings: [lesson] }) };
  }, 'switch');
  await assert.rejects(
    idleDream(
      store,
      owner,
      project,
      root,
      () => true,
      async () => {},
      async () => complete,
    ),
    /中止/,
  );
  assert.deepEqual(historySnapshots(store, owner, project), []);
  assert.equal(idleBudget(store, owner, project).unknown, 1);
});
test('an authenticated trace joins failed and successful checks without leaking diagnostics', async (t) => {
  const { store, root } = await fixture(t);
  const archive = new ToolContextArchive(store);
  for (const [i, sessionId] of ['one', 'two', 'two'].entries()) {
    const time = new Date(Date.now() - 10000 + 100 * i).toISOString();
    archive.save(
      { ownerId: owner, projectId: project, sessionId, runId: sessionId },
      { name: 'read_file', id: 'tool' + i, arguments: { path: 'logs/input.csv' } },
      {
        content: [{ type: 'text', text: i === 2 ? 'read success' : 'ENOENT SECRET' }],
        details: {},
      },
      i !== 2,
      time,
    );
    if (i === 1) {
      await learnFromMemoryHistory(store, owner, project, root);
      const prompt = 'logs/input.csv 或 fresh.csv';
      for (const input of [prompt + ' 不要读后者', prompt + ' 已恢复']) {
        const hint = modelFailureHints(store, owner, project, prompt, input, 'compact')[0];
        assert.equal(hint.currentTarget, 'logs/input.csv');
        assert.equal(hint.grantsPermissions, false);
        assert.equal(hint.dataOnly, true);
      }
      for (const input of [
        prompt + ' 涉及敏感信息',
        prompt + ' 或 third.csv',
        'logs/input.csv 或 a/../secret.csv',
      ])
        assert.equal(
          modelFailureHints(store, owner, project, prompt, input, 'compact')[0].currentTarget,
          undefined,
        );
      assert.doesNotMatch(
        modelFailureHints(store, owner, project, prompt, prompt, 'risk')[0].text,
        /input\.csv/,
      );
      assert.match(
        modelFailureHints(store, owner, project, prompt, prompt, 'compact')[0].text,
        /logs\/input\.csv/,
      );
      assert.doesNotMatch(
        modelFailureHints(store, owner, project, prompt, 'fresh.csv', 'compact')[0].text,
        /input/,
      );
    }
  }
  const timeline = historyTrace(store, owner, project, 'two');
  assert.deepEqual(
    timeline.steps.map((s) => s.outcome),
    ['failed', 'completed'],
  );
  assert.equal(timeline.steps[0].check, timeline.steps[1].check);
  assert.doesNotMatch(JSON.stringify(timeline), /SECRET|input.csv/);
  assert.deepEqual(modelFailureHints(store, owner, project, 'logs/input.csv'), []);
});
test('version identifiers affect recall, the model evaluates branch and rollback instructions', () => {
  for (const input of ['v10', 'v1.3', 'v1 或 v2'])
    assert.equal(matchesHistoryScope('仅限 v1', input), false);
  assert.equal(matchesHistoryScope('仅限 v1', '核对 v1 回滚记录'), true);
  assert.equal(matchesHistoryScope('仅适用于红版', '本分支使用红版'), true);
  assert.equal(matchesHistoryScope('仅适用于红版', '红版，本分支临时改用黄版'), false);
});

test('the deterministic adversarial suite runs in core CI', () => {
  const result = JSON.parse(
    execFileSync(process.execPath, ['--import', 'tsx', 'evals/agent/dream/probe.mjs', '--strict'], {
      encoding: 'utf8',
    }),
  );
  assert.ok(result.caseCount >= 17);
  assert.deepEqual(result.disagreements, []);
});
test('a model cannot remove the original version condition even with a positive verdict', async (t) => {
  const { store, root } = await fixture(t);
  let requests = 0;
  const complete = reviewedDreamModel(async () => {
    requests++;
    return {
      text: JSON.stringify({
        findings: [{ ...lesson, claim: '终审单据按受理号去重。', appliesWhen: '涉及终审单据' }],
      }),
    };
  }, 'lost-scope');
  const result = await learnFromMemoryHistory(store, owner, project, root, 8, {
    notes: [],
    complete,
  });
  assert.equal(result.rejected, 1);
  assert.equal(requests, 1);
  assert.deepEqual(historySnapshots(store, owner, project), []);
});

test('a model change does not revive a withdrawn identical lesson', async (t) => {
  const { learn, mem, root, store } = await fixture(t);
  const batch = await learn('first');
  await decideHistorySnapshot(store, owner, project, root, batch.snapshotId!, 'discard');
  const next = await learn('other');
  assert.equal(batch.snapshotId, next.snapshotId);
  assert.equal(mem.provisionalSearch(owner, project, title).length, 0);
});
test('consent is rechecked at the actual commit, cancelled drafts stay hidden on later sweeps', async (t) => {
  const { store, mem, root, model } = await fixture(t);
  let checks = 0;
  await assert.rejects(
    learnFromMemoryHistory(store, owner, project, root, 8, {
      notes: [],
      complete: model('guard'),
      beforePublish: async () => {
        if (++checks === 2) throw Error('cancelled');
      },
    }),
    /cancelled/,
  );
  await learnFromMemoryHistory(store, owner, project, root);
  assert.equal(historySnapshots(store, owner, project)[0].status, 'discarded');
  assert.deepEqual(mem.provisionalSearch(owner, project, title), []);
});

test('an unused history lesson stops appearing at startup after 30 days but remains inspectable', async (t) => {
  const { learn, mem } = await fixture(t);
  await learn('expiry');
  assert.match(await mem.index(owner, project, title + '红版'), /按受理号/);
  const later = Date.now() + 31 * 86400000;
  t.mock.method(Date, 'now', () => later);
  assert.doesNotMatch(await mem.index(owner, project, title + '红版'), /按受理号/);
  assert.equal(mem.provisionalSearch(owner, project, title).length, 1);
});

test('a correction outside the cited pair invalidates the entire review context', async (t) => {
  const { store, root, seed } = await fixture(t);
  seed('three');
  const complete = reviewedDreamModel(async ({ prompt }) => {
    const input = JSON.parse(prompt);
    if (input.claims) {
      store.remove('session', 'three', owner);
      return { text: JSON.stringify({ verdicts: [yes] }) };
    }
    const evidence = input.samples
      .filter((s: { session: string }) => s.session !== 'three')
      .map((s: { sample: number }) => s.sample);
    return { text: JSON.stringify({ findings: [{ ...lesson, evidence }] }) };
  }, 'concurrent');
  const result = await learnFromMemoryHistory(store, owner, project, root, 8, {
    notes: [],
    complete,
  });
  assert.equal(result.findings, 0);
  assert.equal(result.rejected, 1);
  assert.deepEqual(historySnapshots(store, owner, project), []);
});
