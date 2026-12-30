import test, { type TestContext } from 'node:test';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { noteUsage, reviewPriority } from '../apps/agent/project-memory-usage.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { assignMemory, grantMemoryProject, localMemoryIndex, memoryTempDir } from './project-memory-fixture.ts';
import {
  ProjectMemoryFiles,
  reconcileAllProjectMemory,
} from '../apps/agent/project-memory-files.ts';

const owner = 'review-owner',
  project = 'review-project',
  session = 'review-session';
type Message = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at?: string;
  origin?: string;
  sample?: boolean;
};

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'lightmao-review-'));
  const root = join(dir, 'repo');
  await mkdir(join(root, 'memory', 'decisions'), { recursive: true });
  const sqlite = join(dir, 'local.sqlite');
  const store = new Store(sqlite);
  await grantMemoryProject(store, owner, project, root);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  function messages(...values: Message[]) {
    store.put('session', owner, { id: session, projectId: project, messages: values });
  }
  const memory = new ProjectMemoryFiles(store, root);
  async function approve(
    name: string,
    detail: {
      title?: string;
      body: string;
      message?: Message;
      codePaths?: string[];
      counterTo?: string;
    },
  ) {
    const title = detail.title ?? name;
    const metadata = [
      'title: ' + JSON.stringify(title),
      'category: decisions',
      ...(detail.message
        ? [
            'source: ' +
              JSON.stringify({
                kind: 'message',
                sessionId: session,
                ref: detail.message.id,
                quote: detail.message.text,
              }),
          ]
        : []),
      ...(detail.codePaths ? ['codePaths: ' + JSON.stringify(detail.codePaths)] : []),
      ...(detail.counterTo ? ['counterTo: ' + JSON.stringify(detail.counterTo)] : []),
    ];
    await writeFile(
      join(root, 'memory', 'decisions', name + '.md'),
      ['---', ...metadata, '---', '', detail.body, ''].join('\n'),
    );
    const rows = await memory.list(owner, project, title);
    const note = rows.find((row) => row.title === title);
    assert.ok(note);
    return memory.review(owner, project, note.id, note.revision, 'approved', '人工核对');
  }
  return { dir, sqlite, store, root, memory, messages, approve };
}

const original: Message = { id: 'original', role: 'user', text: '引擎版本定为 4.1。' };
const correction: Message = {
  id: 'correction',
  role: 'user',
  text: '更正：引擎版本从 4.1 改为 4.2',
};
assignMemory(correction,session,{action:'correct',title:'引擎版本',previous:'4.1',value:'4.2'});

test('later scoped user correction is distinct evidence and follows the accepted revision', async (t) => {
  const f = await fixture(t);
  f.messages(original);
  const note = await f.approve('engine', {
    title: '引擎版本',
    body: '引擎版本采用 4.1。',
    message: original,
  });
  const other = { ...correction, id: 'other', text: '更正：导出版本从 4.1 改为 4.2' };
  assignMemory(other,session,{action:'correct',title:'导出版本',previous:'4.1',value:'4.2'});
  f.messages(
    original,
    other,
    { ...correction, id: 'generated', origin: 'goal-supervisor' },
    { ...correction, id: 'assistant', role: 'assistant' },
    { ...correction, id: 'sample', sample: true },
  );
  assert.equal((await f.memory.dream(owner, project)).disputed, 0);
  assert.equal((await f.memory.entry(owner, project, note.id)).reviewObservations?.length, 0);
  f.messages(original, other, correction);
  assert.equal(await f.memory.observeUserCorrection(owner, project, session, correction.id), 1);
  const recalled = await f.memory.recall(owner, project, undefined, note.id);
  assert.ok(!Array.isArray(recalled));
  assert.equal(recalled.reviewObservations?.[0]?.kind, 'user-correction');
  const result = await f.memory.recall(owner, project, '引擎版本');
  assert.ok(Array.isArray(result));
  assert.equal(result[0]?.reviewObservations?.[0]?.kind, 'user-correction');
  const readme = await readFile(localMemoryIndex(f.root, owner, project), 'utf8');
  assert.match(readme, /待复核.*后续更正/);
  assert.doesNotMatch(readme, /引擎版本采用 4\.1/);
  const inspected = await f.memory.inspect(owner, project, note.id);
  assert.equal(inspected.source.ref, original.id);
  assert.equal(inspected.reviewObservations[0].kind, 'user-correction');

  const dream = await f.memory.generateDreamCandidates(owner, project, async (input) => {
    assert.match(input.prompt, /来源原文[^]*4\.1/);
    assert.match(input.prompt, /后续证据[^]*4\.2/);
    return {
      text: JSON.stringify({
        candidates: [
          {
            proposedText: '引擎版本采用 4.2。',
            proposedTitle: '引擎版本决定',
            evidenceRef: 'observation-1',
            evidenceQuote: correction.text,
            reason: '用户明确替代',
          },
        ],
      }),
    };
  });
  assert.equal(dream.candidates, 1);
  const [candidate] = f.memory.listDreamCandidates(owner, project);
  assert.equal(candidate.originalSource?.ref, original.id);
  assert.equal(candidate.source.ref, correction.id);
  const accepted = await f.memory.decideDreamCandidate(owner, project, candidate.id, 'approved');
  assert.equal(accepted.status, 'approved');
  const updated = await f.memory.entry(owner, project, note.id);
  assert.equal(updated.text, '引擎版本采用 4.2。');
  assert.equal(updated.title, '引擎版本决定');
  assert.equal(updated.source?.ref, correction.id);
  assert.equal(updated.reviewObservations?.length, 0);
});

test('a newer authentic user correction supersedes a matching decision across sessions in its own project', async (t) => {
  const f = await fixture(t);
  const first = { ...original, at: '2026-12-11T10:00:00Z' };
  const sameSession = { ...correction, id: 'first-correction', at: '2026-12-11T11:00:00Z' };
  const latest = {
    ...correction,
    text: '更正：引擎版本从 4.1 改为 4.3',
    at: '2026-12-12T12:00:00Z',
  };
  assignMemory(sameSession,session,{action:'correct',title:'引擎版本',previous:'4.1',value:'4.2'});
  f.messages(first, sameSession);
  const note = await f.approve('engine', {
    title: '引擎版本',
    body: first.text,
    message: first,
  });
  const unrelated = await f.approve('exporter', {
    title: '导出版本',
    body: '导出版本也设为 4.1。',
    message: first,
  });
  const later = 'later-session';
  const wrong = { ...latest, id: 'earlier', at: '2026-12-10T12:00:00Z' };
  const host = { ...latest, id: 'host', origin: 'host-diagnostic' };
  const noOldValue = { ...latest, id: 'no-old-value', text: '更正：引擎版本应为 4.3' };
  for (const item of [latest,wrong,host]) assignMemory(item,later,{action:'correct',title:'引擎版本',previous:'4.1',value:'4.3'});
  assignMemory(noOldValue,later,{action:'correct',title:'引擎版本',value:'4.3'});
  f.store.put('session', owner, {
    id: later,
    projectId: project,
    messages: [wrong, host, noOldValue, latest],
  });
  f.store.put('session', owner, { id: 'outside', projectId: 'other-project', messages: [latest] });
  for (const msg of [wrong, host, noOldValue])
    assert.equal(await f.memory.observeUserCorrection(owner, project, later, msg.id), 0);
  assert.equal(await f.memory.observeUserCorrection(owner, project, 'outside', latest.id), 0);
  assert.equal(await f.memory.observeUserCorrection(owner, project, later, latest.id), 1);
  assert.equal(await f.memory.observeUserCorrection(owner, project, later, latest.id), 0);
  await f.memory.dream(owner, project);
  const reopened = new Store(f.sqlite);
  try {
    const service = new ProjectMemoryFiles(reopened, f.root);
    const effective = await service.entry(owner, project, note.id);
    const observation = effective.reviewObservations?.[0];
    assert.equal(observation?.kind === 'user-correction' && observation.source.sessionId, later);
    assert.equal(observation?.kind === 'user-correction' && observation.current, '4.3');
    assert.equal(effective.source?.sessionId, session);
    assert.equal((await service.entry(owner, project, unrelated.id)).reviewObservations?.length, 0);
  } finally {
    reopened.close();
  }
});

test('an explicit later version assignment can recover its unique old version and exact excerpt', async (t) => {
  const f = await fixture(t);
  f.messages(original);
  const note = await f.approve('engine', {
    title: '引擎版本',
    body: original.text,
    message: original,
  });
  const statement = '更正：引擎版本应为 4.2';
  const pasted = {
    ...correction,
    id: 'pasted',
    text: '这是粘贴的记录。\n' + statement,
  };
  const late = {
    ...correction,
    text: ' '.repeat(2600) + '\n' + statement + '\n' + '这段只是背景。'.repeat(450),
  };
  assignMemory(late,session,{action:'correct',title:'引擎版本',value:'4.2',quote:statement});
  f.messages(original, pasted, late);
  assert.equal(await f.memory.observeUserCorrection(owner, project, session, pasted.id), 0);
  assert.equal(await f.memory.observeUserCorrection(owner, project, session, late.id), 1);
  const observation = (await f.memory.entry(owner, project, note.id)).reviewObservations?.[0];
  assert.equal(observation?.kind === 'user-correction' && observation.previous, '4.1');
  const reviewed = await f.memory.generateDreamCandidates(owner, project, async (input) => {
    assert.match(input.prompt, /更正：引擎版本应为 4\.2/u);
    return { text: '{"candidates":[]}' };
  });
  assert.equal(reviewed.called, 1);
});

test('bounded model review reaches the seventh note after reopening and skips completed unchanged inputs', async (t) => {
  const f = await fixture(t);
  const messages = Array.from({ length: 7 }, (_, i): Message => ({
    id: 'source-' + i,
    role: 'user',
    text: '会话中确认的项目决定内容 ' + i,
  }));
  f.messages(...messages);
  for (const item of messages) await f.approve(item.id, { body: item.text, message: item });
  const seen = new Set<string>();
  const complete = async ({ prompt }: { prompt: string }) => {
    const note = /【记忆笔记标题】\n(source-\d)/u.exec(prompt)?.[1];
    assert.ok(note && !seen.has(note));
    seen.add(note);
    return { text: '{"candidates":[]}' };
  };
  const batch = await f.memory.generateDreamCandidates(owner, project, complete);
  assert.equal(batch.called, 6, JSON.stringify(batch));
  const reopened = new Store(f.sqlite);
  t.after(() => reopened.close());
  const memory = new ProjectMemoryFiles(reopened, f.root);
  assert.equal((await memory.generateDreamCandidates(owner, project, complete)).called, 1);
  assert.equal(seen.size, 7);
  assert.equal((await memory.generateDreamCandidates(owner, project, complete)).called, 0);
});

test('Dreaming caps costly scans, prioritizes known changes and advances the cold cursor across failed runs', async t => {
  const f = await fixture(t);
  f.messages(original);
  const path = 'versions.ts';
  const code = 'export const version = 1;';
  await writeFile(join(f.root, path), code);
  const notes = [];
  for (let i = 0; i < 41; i++) {
    const title = '模块' + i + '版本';
    const id = await f.memory.createIntakeDraft(owner, project, 'scan-' + i + '.md', {
      title, category: 'decisions', body: title + '采用 4.1。',
      source: { kind: 'message', sessionId: session, ref: original.id,
        quote: original.text, sha256: memoryContentSha(original.text) },
      codeVersions: [{path, sha256: memoryContentSha(code)}],
    });
    notes.push({id, title});
  }
  notes.sort((a, b) => a.id.localeCompare(b.id));
  // Both high-priority records are outside the initial rotation.
  const corrected = notes[40], drifted = notes[39];
  await f.memory.review(owner, project, corrected.id, 1, 'approved');
  f.messages(original, assignMemory({...correction, text: '更正：' + corrected.title + '从 4.1 改为 4.2'},session,{action:'correct',title:corrected.title,previous:'4.1',value:'4.2'}));
  assert.equal(await f.memory.observeUserCorrection(owner, project, session, correction.id), 1);
  await writeFile(join(f.root, path), 'export const version = 2;');
  await f.memory.inspect(owner, project, drifted.id);
  const latest = 'export const version = 3;';
  await writeFile(join(f.root, path), latest);
  const first = await f.memory.generateDreamCandidates(owner, project, async () => {
    throw new Error('model unavailable');
  }, {limit: 1});
  assert.equal(first.scanned, 32);
  assert.equal(first.examined, 1);
  assert.equal(first.errors[0]?.noteId, corrected.id);
  const changed = async (memory: ProjectMemoryFiles) => (await memory.list(owner, project, '', 0, 100))
    .filter(note => note.reviewObservations?.some(o => o.kind === 'code-drift' &&
      o.current.state === 'read' && o.current.sha256 === memoryContentSha(latest))).map(n => n.id);
  const scanned = await changed(f.memory);
  assert.equal(scanned.length, 32);
  assert.ok(scanned.includes(drifted.id));
  assert.ok(!scanned.includes(notes[38].id));
  const reopened = new Store(f.sqlite);
  t.after(() => reopened.close());
  const again = new ProjectMemoryFiles(reopened, f.root);
  const second = await again.generateDreamCandidates(owner, project, async () => ({text:'{"candidates":[]}'}));
  assert.equal(second.scanned, 32);
  assert.equal(second.called, 6);
  assert.equal((await changed(again)).length, notes.length);
});

test('vanished sources and repeated model errors cannot block later review work', async t => {
  const f = await fixture(t);
  const sources = Array.from({ length: 8 }, (_, i): Message => ({
    id: 'item-' + i, role: 'user', text: '已确认的项目约定 ' + i,
  }));
  f.messages(...sources);
  for (const item of sources) {
    const note = await f.approve(item.id, { body: item.text, message: item });
    if (item === sources[6]) await f.memory.setPin(owner, project, note.id, note.revision, item.text);
  }
  f.messages(...sources.slice(6));
  let summary = await f.memory.generateDreamCandidates(owner, project, async ({ prompt }) => {
    assert.match(prompt, /item-6/);
    throw new Error('temporary timeout');
  }, { limit: 1 });
  assert.equal(summary.errors[0]?.message, 'temporary timeout');
  summary = await f.memory.generateDreamCandidates(owner, project, async ({ prompt }) => {
    assert.match(prompt, /item-7/);
    return { text: '{"candidates":[]}' };
  }, { limit: 1 });
  assert.equal(summary.called, 1);
  assert.equal(summary.errors.length, 0);
  summary = await f.memory.generateDreamCandidates(owner, project, async ({ prompt }) => {
    assert.match(prompt, /item-6/);
    return { text: '{"candidates":[]}' };
  });
  assert.equal(summary.called, 1);
  assert.equal((await f.memory.dream(owner, project)).unavailable, 6);
  assert.equal((await f.memory.list(owner, project, '', 0, 30, 'effective')).length, 2);
});

test('one live model review owns an unchanged note across two service instances', async (t) => {
  const f = await fixture(t);
  f.messages(original);
  await f.approve('engine', { body: original.text, message: original });
  let started!: () => void;
  const hasStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let end!: () => void;
  const mayFinish = new Promise<void>((resolve) => {
    end = resolve;
  });
  const first = f.memory.generateDreamCandidates(owner, project, async () => {
    started();
    await mayFinish;
    return { text: '{"candidates":[]}' };
  });
  await hasStarted;
  try {
    const second = await new ProjectMemoryFiles(f.store, f.root).generateDreamCandidates(
      owner,
      project,
      async () => {
        assert.fail('another request already owns the model review');
      },
    );
    assert.equal(second.called, 0);
  } finally {
    end();
    assert.equal((await first).called, 1);
  }
});

test('working-tree code changes, renames and removals produce selective evidence without revoking a note', async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.root, 'src'));
  const relevant = join(f.root, 'src', 'engine.ts');
  await writeFile(relevant, 'export const version = 41;\n');
  await writeFile(join(f.root, 'src', 'unrelated.ts'), 'unrelated\n');
  await writeFile(join(f.dir, 'outside.ts'), 'outside the workspace\n');
  await symlink(join(f.dir, 'outside.ts'), join(f.root, 'src', 'outside.ts'));
  const note = await f.approve('engine', {
    body: '当前引擎源码设置了 41。',
    codePaths: ['src/engine.ts', '../outside.ts', 'src/outside.ts'],
  });
  const preference = await f.approve('preference', { body: '默认输出中文。' });
  const recalled = await f.memory.recall(owner, project, 'src/engine.ts');
  assert.ok(Array.isArray(recalled));
  assert.deepEqual(recalled.map(n => n.id), [note.id]);
  assert.deepEqual(await f.memory.recall(owner, project, 'src/engine.tsx'), []);
  assert.deepEqual((await f.memory.list(owner, project, 'src/engine.ts')).map(n => n.id), [note.id]);
  await writeFile(join(f.root, 'src', 'unrelated.ts'), 'changed unrelated\n');
  assert.equal((await f.memory.dream(owner, project)).reviewObservations, 0);
  await writeFile(relevant, 'export const version = 41;\n\n');
  await reconcileAllProjectMemory(f.store);
  let current = await f.memory.entry(owner, project, note.id);
  assert.equal(current.status, 'approved');
  assert.equal(current.revision, note.revision);
  assert.equal(current.reviewObservations?.[0].kind, 'code-drift');
  assert.equal((await f.memory.entry(owner, project, preference.id)).reviewObservations?.length, 0);
  const page = await f.memory.inspectReviewCode(owner, project, note.id, 'src/engine.ts');
  assert.match(page.text!, /version = 41/);
  assert.notDeepEqual(page.observation.approved, page.observation.current);
  await assert.rejects(
    () => f.memory.inspectReviewCode(owner, project, note.id, 'src/outside.ts'),
    {
      code: 'MEMORY_CODE_OBSERVATION_NOT_FOUND',
    },
  );
  await f.memory.review(
    owner,
    project,
    note.id,
    current.revision,
    'approved',
    '格式变化，结论维持',
  );
  assert.equal((await f.memory.dream(owner, project)).reviewObservations, 0);
  await rename(relevant, join(f.root, 'src', 'renamed.ts'));
  assert.equal((await f.memory.dream(owner, project)).reviewObservations, 1);
  current = await f.memory.entry(owner, project, note.id);
  const drift = current.reviewObservations?.[0];
  assert.equal(drift?.kind === 'code-drift' && drift.current.state, 'missing');
  assert.equal(current.status, 'approved');
});

test('code-grounded correction cannot adopt a changed review snapshot', async (t) => {
  const f = await fixture(t);
  const relative = 'engine.ts';
  const path = join(f.root, relative);
  await writeFile(path, 'export const version = 41;\n');
  f.messages(original);
  const note = await f.approve('engine', {
    body: original.text,
    message: original,
    codePaths: [relative],
  });
  await writeFile(path, 'export const version = 42;\n');
  const summary = await f.memory.generateDreamCandidates(owner, project, async (input) => {
    assert.match(input.prompt, /当前源码 engine\.ts[^]*export const version = 42;/u);
    return {
      text: JSON.stringify({
        candidates: [
          {
            proposedText: '引擎源码固定为 4.2。',
            evidenceRef: 'observation-1',
            evidenceQuote: 'export const version = 42;',
            reason: '当前源码定义变化',
          },
        ],
      }),
    };
  });
  assert.equal(summary.candidates, 1);
  const [candidate] = f.memory.listDreamCandidates(owner, project);
  assert.equal(candidate.observation?.kind, 'code-drift');
  await writeFile(path, 'export const version = 43;\n');
  await assert.rejects(
    () => f.memory.decideDreamCandidate(owner, project, candidate.id, 'approved'),
    {
      code: 'DREAM_SOURCE_DRIFT',
    },
  );
  assert.equal((await f.memory.entry(owner, project, note.id)).text, original.text);
});

test('cross-note integration keeps the referenced revisions and is a human acknowledgement', async (t) => {
  const f = await fixture(t);
  f.messages(original, correction);
  const before = await f.approve('engine', {
    title: '引擎版本',
    body: original.text,
    message: original,
  });
  const next = await f.approve('replacement', {
    body: correction.text,
    message: correction,
    counterTo: before.id,
  });
  const summary = await f.memory.dream(owner, project);
  assert.equal(summary.crossNoteProposals, 1);
  const [p] = f.memory.listDreamCandidates(owner, project);
  assert.equal(p.noteId, before.id);
  assert.equal(p.relatedNote?.id, next.id);
  assert.equal(p.source.ref, correction.id);
  assert.equal(p.originalSource?.ref, original.id);
  const approved = await f.memory.decideDreamCandidate(owner, project, p.id, 'approved');
  assert.equal(approved.status, 'approved');
  assert.equal((await f.memory.entry(owner, project, before.id)).text, original.text);
  assert.equal((await f.memory.entry(owner, project, next.id)).text, correction.text);
  assert.equal((await f.memory.dream(owner, project)).crossNoteProposals, 0);
  assert.equal(
    (await f.memory.decideDreamCandidate(owner, project, p.id, 'reopen')).status,
    'pending',
  );
});

test('large files have streamed fingerprints and bounded, version-checked UTF-8 pages', async (t) => {
  const f = await fixture(t);
  const path = join(f.root, 'big.ts');
  const prefix = '构建配置 '.repeat(45000);
  await writeFile(path, prefix + '41');
  const n = await f.approve('engine', { body: '查看构建配置。', codePaths: ['big.ts'] });
  await writeFile(path, prefix + '42');
  const result = await f.memory.dream(owner, project);
  assert.equal(result.reviewObservations, 1);
  const first = await f.memory.inspectReviewCode(owner, project, n.id, 'big.ts');
  assert.equal(first.text!.length, 4000);
  assert.equal(first.nextOffset, 4000);
  const end = await f.memory.inspectReviewCode(owner, project, n.id, 'big.ts', prefix.length);
  assert.equal(end.text, '42');
  assert.equal(end.nextOffset, null);
});

test('distinct runs promote recently read drift for model review; search exposure alone is insufficient', async (t) => {
  const f = await fixture(t);
  f.messages(original);
  await writeFile(join(f.root, 'build.ts'), 'const mode = 1;');
  const hot = await f.approve('hot', { body: '经常读取的构建规则', message: original, codePaths: ['build.ts'] });
  const cold = await f.approve('cold', { body: '偶尔显示的构建规则', message: original, codePaths: ['build.ts'] });
  const intake = new ProjectMemoryIntake(f.store, async () => f.root);
  const tool = f.memory.tools(owner, project, session,
    (ids, access) => intake.recordRecall(owner, project, 'one-run', ids, access))[0];
  await tool.execute('search', { query: '构建规则' });
  await tool.execute('read', { id: hot.id });
  await tool.execute('reread', { id: hot.id });
  const usage = noteUsage(f.store, owner, project, hot.id);
  assert.equal(usage.recallCount, 1);
  assert.equal(usage.readCount, 1);
  assert.equal(noteUsage(f.store, owner, project, cold.id).readCount, 0);
  assert.ok(reviewPriority(usage, true, false, false, Date.now()) >
    reviewPriority(usage, true, false, false, Date.now() + 32 * 86400000));
  await writeFile(join(f.root, 'build.ts'), 'const mode = 2;');
  let prompt = '';
  await f.memory.generateDreamCandidates(owner, project, async input => {
    prompt = input.prompt; return { text: '{"candidates":[]}' };
  }, { limit: 1 });
  assert.match(prompt, /经常读取/);
});

test('first-turn excerpts support direct citations and a later explicit correction downranks the exact tool-sourced revision', async t => {
  const f = await fixture(t);
  const text = '本地构建仍使用 npm run build。';
  const payload = JSON.stringify({ result: { content: [{ type: 'text', text }] } });
  f.store.put('tool-detail', owner, { id: 'build-tool', projectId: project, sessionId: session, sha256: memoryContentSha(payload) });
  f.store.put('tool-payload', owner, { id: 'build-tool', text: payload });
  await writeFile(join(f.root, 'memory', 'decisions', 'build.md'), [
    '---', 'title: 构建命令', 'category: decisions',
    'source: ' + JSON.stringify({ kind: 'tool', sessionId: session, ref: 'build-tool', quote: text }),
    '---', text,
  ].join('\n'));
  const target = (await f.memory.list(owner, project))[0];
  const approved = await f.memory.review(owner, project, target.id, target.revision, 'approved');
  assert.equal(approved.evidenceValid, true);
  const competing = await f.approve('other', { title: '构建命令指南', body: '打开项目指南核对命令。' });
  const intake = new ProjectMemoryIntake(f.store, async () => f.root);
  const run = 'run-one';
  const index = await f.memory.index(owner, project, '构建命令', ids => intake.recordRecall(owner, project, run, ids, 'shown'));
  assert.match(index, /"dataOnly":true/);
  assert.match(index, /本地构建仍使用 npm run build。/);
  intake.recordCitations(owner, project, run, `按项目规则构建 [memory:${approved.id}] [memory:made-up]`);
  const usage = f.store.get<{ cited: string[]; shown: string[]; recalled: string[] }>('project-memory-usage', run, owner)!;
  assert.deepEqual(usage.cited, [approved.id]);
  assert.equal(noteUsage(f.store, owner, project, approved.id).citationCount, 1);
  assert.ok(usage.shown.includes(approved.id));
  assert.deepEqual(usage.recalled, []);
  const assistant = { id: 'last', role: 'assistant', text: `用 npm [memory:${approved.id}]`, runId: run };
  const msg = { id: 'followup', role: 'user' as const, mode: 'ark' as const, at: new Date().toISOString(),
    text: '更正：构建命令改用 pnpm build' };
  f.store.put('session', owner, { id: session, projectId: project, messages: [assistant] });
  assignMemory(msg,session,{action:'correct',title:'构建命令',value:'pnpm build'});
  intake.captureUserMessage(owner, project, session, msg);
  f.store.put('session', owner, { id: session, projectId: project, messages: [assistant, msg] });
  const flagged = await f.memory.entry(owner, project, approved.id);
  assert.equal(flagged.rankingFeedback?.kind, 'user-correction');
  assert.equal((await f.memory.entry(owner, project, competing.id)).rankingFeedback, undefined);
  const rows = await f.memory.recall(owner, project, '构建命令');
  assert.ok(Array.isArray(rows));
  assert.equal(rows[0].id, competing.id);
  assert.match(await f.memory.index(owner, project, '构建命令'), /已有反例/);
  await f.memory.setRankingFeedback(owner, project, approved.id, approved.revision, 'restore', '此规则仅用于旧版镜像');
  assert.equal((await f.memory.entry(owner, project, approved.id)).rankingFeedback, undefined);
  const natural = { ...msg, id: 'natural', text: '刚才那条经验不适用' };
  assignMemory(natural,session,{action:'feedback'});
  intake.captureUserMessage(owner, project, session, natural);
  f.store.put('session', owner, { id: session, projectId: project, messages: [assistant, natural] });
  assert.equal((await f.memory.entry(owner, project, approved.id)).rankingFeedback?.reason, natural.text);
  await f.memory.setRankingFeedback(owner, project, approved.id, approved.revision, 'restore', '已核实');
  intake.recordRecall(owner, project, run, [competing.id], 'shown');
  intake.recordCitations(owner, project, run, `[memory:${approved.id}] [memory:${competing.id}]`);
  const ambiguous = { ...msg, id: 'which', text: '你刚才引用的那条记忆用错了' };
  assignMemory(ambiguous,session,{action:'feedback'});
  intake.captureUserMessage(owner, project, session, ambiguous);
  f.store.put('session', owner, { id: session, projectId: project, messages: [assistant, ambiguous] });
  assert.equal((await f.memory.entry(owner, project, approved.id)).rankingFeedback, undefined);
  assert.equal((await f.memory.entry(owner, project, competing.id)).rankingFeedback, undefined);
  await f.memory.setRankingFeedback(owner, project, approved.id, approved.revision, 'demote', '已报告当前命令失效');
  assert.equal((await f.memory.entry(owner, project, approved.id)).rankingFeedback?.kind, 'user-feedback');
  await f.memory.review(owner, project, approved.id, approved.revision, 'approved', '修正规则', '新规则，改用 pnpm build。');
  assert.equal((await f.memory.entry(owner, project, approved.id)).rankingFeedback, undefined);
});
