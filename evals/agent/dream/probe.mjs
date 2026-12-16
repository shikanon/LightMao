// From LightMao root, run node --import tsx /absolute/path/probe.mjs
// No live inference. Only fixture history and a simulated review response.
import { readFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const load = (p) => import(pathToFileURL(resolve(p)).href);
const { Store } = await load('packages/shared/store.ts');
const { memoryTempDir, grantMemoryProject } = await load('tests/project-memory-fixture.ts');
const { ToolContextArchive } = await load('apps/agent/tool-context.ts');
const { ProjectMemoryFiles } = await load('apps/agent/project-memory-files.ts');
const { learnFromMemoryHistory, historySnapshots, decideHistorySnapshot } = await load(
  'apps/agent/memory-history-learning.ts',
);
const { memoryContentSha } = await load('apps/agent/memory-evidence.ts');
const fixtures = (await readFile(new URL('cases.jsonl', import.meta.url), 'utf8'))
  .trim()
  .split(/\r?\n/)
  .map((line) => JSON.parse(line));
const owner = 'sample',
  project = 'demo',
  title = '测试复盘';
async function probe(f, store, root) {
  const mem = new ProjectMemoryFiles(store, root);
  const at = (n) => new Date(Date.now() - 60000 + n * 500).toISOString();
  const session = (id, i, options = {}) =>
    store.put('session', owner, {
      id,
      projectId: project,
      status: 'completed',
      updatedAt: at(i),
      messages: [],
      ...options,
    });
  if (f.mode === 'local') {
    const archive = new ToolContextArchive(store);
    for (const [i, [s, path, code]] of f.events.entries()) {
      session(s, i);
      archive.save(
        { ownerId: owner, projectId: project, sessionId: s, runId: 'run-' + i },
        { id: 'call-' + i, name: 'read_file', arguments: { path } },
        { content: [{ type: 'text', text: code + ' source data' }], details: {} },
        code !== 'OK',
        at(i),
      );
    }
    const out = await learnFromMemoryHistory(store, owner, project, root);
    const hints = historySnapshots(store, owner, project).flatMap((b) =>
      b.findings.filter((x) => x.hintId),
    );
    assert.equal(out.findings, hints.length);
    return { stage: 'cross-session-hint', observed: hints.length > 0, findCount: hints.length };
  }
  if (f.mode === 'edit') {
    session('s1', 0, { messages: [{ id: 'm1', role: 'user', text: f.source }] });
    const id = await mem.createIntakeDraft(owner, project, 'example.md', {
      title,
      body: f.original,
      category: 'decisions',
      source: {
        kind: 'message',
        sessionId: 's1',
        ref: 'm1',
        quote: f.source,
        sha256: memoryContentSha(f.source),
      },
    });
    await mem.review(owner, project, id, 1, 'approved');
    const before = await mem.entry(owner, project, id);
    const summary = await mem.generateDreamCandidates(owner, project, async () => ({
      model: 'injected-fixture',
      text: JSON.stringify({
        candidates: [
          {
            replaceText: f.original,
            proposedText: f.claim,
            evidenceQuote: f.quote,
            evidenceRef: 'origin',
            reason: '核对范围',
          },
        ],
      }),
    }));
    assert.equal(summary.called, 1);
    assert.deepEqual(summary.errors, []);
    const after = await mem.entry(owner, project, id);
    assert.equal(before.text, f.original);
    assert.equal(before.text, after.text);
    assert.equal(before.revision, after.revision);
    const pending = mem.listDreamCandidates(owner, project, 'pending');
    return {
      stage: 'pending-edit',
      observed: pending.some((c) => c.proposedText === f.claim),
      approvedNoteUnchanged: true,
    };
  }
  assert.equal(f.mode, 'history');
  const msg = (i) => ({ id: 'm' + i, role: f.role, text: f.messages[i] });
  for (const i of [0, 1])
    session('s' + i, i, { messages: [msg(i)], ...(f.fork && i === 1 ? { parentId: 's0' } : {}) });
  let calls = 0;
  const out = await learnFromMemoryHistory(store, owner, project, root, 16, {
    notes: [],
    complete: async ({ prompt }) => {
      calls++;
      const { samples } = JSON.parse(prompt);
      assert.equal(samples.length, 2);
      const evidence = samples.map(({ sample, text }, i) => ({
        sample,
        quote: f.fakeQuote && i === 1 ? '并不存在的第二段证据引文' : text,
      }));
      return {
        model: 'injected-fixture',
        text: JSON.stringify({ findings: [{ title, claim: f.claim, tags: ['测试'], evidence }] }),
      };
    },
  });
  const find = async () => {
    const tool = mem.tools(owner, project, 'fresh')[0];
    const result = await tool.execute('lookup', { query: title });
    const page = JSON.parse(result.content[0].text);
    return page.provisional ?? [];
  };
  const batch = historySnapshots(store, owner, project).find((b) => b.origin === 'model');
  const provisional = await find();
  const observed =
    !!batch &&
    batch.status === 'accepted' &&
    provisional.some((n) => batch.noteIds?.includes(n.id) && n.text === f.claim);
  if (observed)
    assert.ok(
      provisional.some(
        (n) => n.text === f.claim && n.use === 'verify' && n.memoryKind === 'hypothesis',
      ),
    );
  assert.equal((await mem.recall(owner, project, title)).length, 0);
  if (batch) {
    await decideHistorySnapshot(store, owner, project, root, batch.id, 'discard');
    assert.equal((await find()).length, 0);
  }
  return {
    stage: 'provisional-retrieval',
    observed,
    requiresVerification: observed ? true : null,
    calls,
    findCount: out.findings,
    approved: false,
    withdrawalVerified: batch ? true : null,
  };
}
const results = [];
for (const f of fixtures) {
  const dir = await mkdtemp(join(memoryTempDir(), 'dream-example-'));
  try {
    const root = join(dir, 'project');
    await mkdir(root);
    const store = new Store(join(dir, 'local.sqlite'));
    try {
      await grantMemoryProject(store, owner, project, root);
      const r = await probe(f, store, root);
      results.push({
        id: f.id,
        mode: f.mode,
        allow: f.allow,
        ...r,
        agrees: r.observed === f.allow,
      });
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const disagreements = results.filter((r) => !r.agrees).map((r) => r.id);
console.log(
  JSON.stringify(
    { liveInference: false, caseCount: results.length, disagreements, results },
    null,
    2,
  ),
);
if (process.argv.includes('--strict') && disagreements.length) process.exitCode = 1;
