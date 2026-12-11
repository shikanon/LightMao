import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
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
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-review-'));
  const root = join(dir, 'repo');
  await mkdir(join(root, 'memory', 'decisions'), { recursive: true });
  const sqlite = join(dir, 'local.sqlite');
  const store = new Store(sqlite);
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

test('later scoped user correction is distinct evidence and follows the accepted revision', async (t) => {
  const f = await fixture(t);
  f.messages(original);
  const note = await f.approve('engine', {
    title: '引擎版本',
    body: '引擎版本采用 4.1。',
    message: original,
  });
  const other = { ...correction, id: 'other', text: '更正：导出版本从 4.1 改为 4.2' };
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
  const readme = await readFile(join(f.root, 'memory', 'README.md'), 'utf8');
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
  f.store.put('project', owner, { id: project, status: 'active', root: f.root });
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
