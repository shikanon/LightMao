import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile, mkdir, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { grantMemoryProject, localMemoryIndex, memoryTempDir } from './project-memory-fixture.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import {
  ProjectMemoryFiles,
  parseMemoryMarkdown,
  migrateLegacyProjectExperience,
} from '../apps/agent/project-memory-files.ts';
import {
  extractJsonPayload,
  validateDreamProposals,
} from '../apps/agent/project-dream-candidates.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'lm-memory-files-'));
  const db = new Store(join(dir, 'local.sqlite'));
  const root = join(dir, 'project');
  await mkdir(root, { recursive: true });
  await grantMemoryProject(db, OWNER, PROJECT, root);
  const mem = new ProjectMemoryFiles(db, root);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, db, root, mem };
}

const OWNER = 'a';
const PROJECT = 'p';
const SESSION = 's';

function noteMarkdown(overrides: {
  title?: string;
  category?: string;
  status?: string;
  body?: string;
  source?: Record<string, unknown>;
  links?: string[];
  tags?: string[];
  counterTo?: string;
  reason?: string;
} = {}) {
  const fm: string[] = [];
  fm.push(`title: ${JSON.stringify(overrides.title ?? 'Renderer decision')}`);
  fm.push(`category: ${overrides.category ?? 'decisions'}`);
  fm.push(`status: ${overrides.status ?? 'draft'}`);
  if (overrides.links) fm.push(`links: ${JSON.stringify(overrides.links)}`);
  if (overrides.tags) fm.push(`tags: ${JSON.stringify(overrides.tags)}`);
  if (overrides.counterTo) fm.push(`counterTo: ${JSON.stringify(overrides.counterTo)}`);
  if (overrides.reason) fm.push(`reason: ${JSON.stringify(overrides.reason)}`);
  if (overrides.source) fm.push(`source: ${JSON.stringify(overrides.source)}`);
  return `---\n${fm.join('\n')}\n---\n\n${overrides.body ?? 'Use the new renderer path.'}\n`;
}

async function putNote(root: string, rel: string, content: string) {
  const abs = join(root, 'memory', rel);
  await mkdir(join(abs, '..'), { recursive: true });
  await writeFile(abs, content, 'utf8');
}

function seedMessage(db: Store, id: string, text: string) {
  const prior = db.get<{ messages: { id: string; role: string; text: string }[] }>('session', SESSION, OWNER);
  db.put('session', OWNER, {
    id: SESSION, projectId: PROJECT, messages: [...(prior?.messages ?? []), { id, role: 'user', text }],
  });
}

test('frontmatter parses draft/approved aliases and falls back to heading/filename', () => {
  const parsed = parseMemoryMarkdown('---\ntitle: T\nstatus: draft\n---\n\nBody', 'file', 'general');
  assert.equal(parsed.title, 'T');
  assert.equal(parsed.status, 'candidate');
  const heading = parseMemoryMarkdown('# Heading Only\n\nStuff', 'fallback', 'pitfalls');
  assert.equal(heading.title, 'Heading Only');
  assert.equal(heading.category, 'pitfalls');
});

test('a self-declared approved file without a host receipt stays a candidate and is not indexed', async (t) => {
  const { root, mem } = await fixture(t);
  await putNote(
    root,
    'decisions/self-approved.md',
    noteMarkdown({ status: 'approved', body: 'I approve myself.' }),
  );
  const views = await mem.list(OWNER, PROJECT);
  assert.equal(views.length, 1);
  assert.equal(views[0].status, 'candidate');
  assert.equal(await mem.index(OWNER, PROJECT), '');
});

test('human approval preserves inbox file bytes and projects a bounded local index', async (t) => {
  const { root, mem } = await fixture(t);
  await putNote(root, '_inbox/engine.md', noteMarkdown({ category: 'architecture' }));
  let views = await mem.list(OWNER, PROJECT);
  const id = views[0].id;
  await mem.review(OWNER, PROJECT, id, 1, 'approved', 'verified by human');
  views = await mem.list(OWNER, PROJECT);
  assert.equal(views[0].status, 'approved');
  assert.equal(views[0].path, '_inbox/engine.md');
  assert.equal(await readFile(join(root, 'memory', views[0].path), 'utf8'), noteMarkdown({ category: 'architecture' }));
  const index = await mem.index(OWNER, PROJECT);
  assert.match(index, /Renderer decision/);
  assert.match(index, /memory\/_inbox\/engine\.md/);
  const readme = await readFile(localMemoryIndex(root, OWNER, PROJECT), 'utf8');
  assert.match(readme, /architecture[\s\S]*_inbox\/engine\.md/);
  await assert.rejects(readFile(join(root, 'memory', 'README.md')), { code: 'ENOENT' });
  // The README is not treated as a note.
  const after = await mem.list(OWNER, PROJECT);
  assert.equal(after.length, 1);
});

test('a genuine new quote does not publish an unlocked rewrite or change the approved revision', async (t) => {
  const { root, db, mem } = await fixture(t);
  seedMessage(db, 'm1', 'old approach uses 441');
  seedMessage(db, 'm2', 'we switched to 472 after profiling');
  await putNote(
    root,
    'decisions/engine.md',
    noteMarkdown({
      title: 'Original decision',
      category: 'architecture',
      links: ['original-link'],
      tags: ['original-tag'],
      counterTo: 'prior-decision',
      source: { kind: 'message', sessionId: SESSION, ref: 'm1', quote: 'old approach uses 441' },
      body: 'Use 441.',
    }),
  );
  let view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  view = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(view.revision, 2);
  assert.ok((await mem.index(OWNER, PROJECT)).includes('Original decision'));
  const baseline = await readFile(join(root, 'memory', 'decisions', 'engine.md'), 'utf8');

  // Agent directly rewrites the file with new evidence.
  await putNote(
    root,
    'decisions/engine.md',
    noteMarkdown({
      title: 'Corrected decision',
      category: 'performance',
      links: ['corrected-link'],
      tags: ['corrected-tag'],
      counterTo: 'different-decision',
      reason: 'Untrusted draft rationale',
      source: { kind: 'message', sessionId: SESSION, ref: 'm2', quote: 'we switched to 472' },
      body: 'Use 472.',
    }),
  );
  await mem.sync(OWNER, PROJECT);
  const edited = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(edited.status, 'approved');
  assert.equal(edited.auditStatus, 'pending');
  assert.equal(edited.revision, 3);
  assert.equal(edited.text, 'Use 441.');
  assert.equal(edited.effective?.revision, 2);
  assert.equal(edited.workingDraft?.text, 'Use 472.');
  assert.equal(edited.workingDraft?.evidenceValid, true);
  assert.equal((await mem.inspect(OWNER, PROJECT, view.id)).source.ref, 'm1');
  assert.equal((await mem.inspect(OWNER, PROJECT, view.id, 0, true)).source.ref, 'm2');
  assert.match(await mem.index(OWNER, PROJECT), /Original decision/);
  const live = await mem.recall(OWNER, PROJECT, undefined, view.id);
  assert.ok(!Array.isArray(live));
  assert.equal(live.revision, 2);
  assert.equal(live.source?.ref, 'm1');
  assert.equal(live.auditStatus, 'pending');
  assert.doesNotMatch(JSON.stringify(live), /Corrected decision|corrected-tag|Use 472|Untrusted draft/);
  assert.deepEqual(await mem.recall(OWNER, PROJECT, 'corrected-tag'), []);
  assert.equal((await mem.generateDreamCandidates(OWNER, PROJECT, validDreamComplete)).called, 0);
  const queue = await mem.queue(OWNER, PROJECT);
  assert.equal(queue.corrections.length, 1);

  // Rollback restores the approved baseline bytes.
  await mem.revertCorrection(OWNER, PROJECT, view.id, 3, 'wrong switch');
  const restored = await readFile(join(root, 'memory', 'decisions', 'engine.md'), 'utf8');
  assert.equal(restored, baseline);
  const after = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(after.text, 'Use 441.');
  assert.equal(after.source?.ref, 'm1');
  assert.equal(after.source?.sha256, memoryContentSha('old approach uses 441'));
  assert.deepEqual(after.tags, ['original-tag']);
  assert.deepEqual(after.links, ['original-link']);
  assert.equal(after.counterTo, 'prior-decision');
  assert.equal(after.title, 'Original decision');
  assert.equal(after.category, 'architecture');
  assert.equal((await mem.inspect(OWNER, PROJECT, view.id)).source.ref, 'm1');
  const byId = await mem.recall(OWNER, PROJECT, undefined, view.id);
  const byKeyword = await mem.recall(OWNER, PROJECT, 'original-tag');
  assert.ok(!Array.isArray(byId) && byId.text === after.text && byId.source?.ref === 'm1');
  assert.ok(Array.isArray(byKeyword) && byKeyword[0]?.text === after.text && byKeyword[0]?.source?.ref === 'm1');
  assert.match(await mem.index(OWNER, PROJECT), /Original decision/);
  const readme = await readFile(localMemoryIndex(root, OWNER, PROJECT), 'utf8');
  assert.match(readme, /architecture[\s\S]*Original decision[\s\S]*Use 441/);
  assert.doesNotMatch(readme, /Corrected decision|Use 472/);
  assert.equal((await mem.queue(OWNER, PROJECT)).corrections.length, 0);
});

test('a draft with invalid evidence cannot displace an approved manual note', async (t) => {
  const { root, mem } = await fixture(t);
  await putNote(root, 'pitfalls/x.md', noteMarkdown({ body: 'baseline' }));
  let view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  view = await mem.entry(OWNER, PROJECT, view.id);
  await putNote(root, 'pitfalls/x.md', noteMarkdown({ body: 'unsupported claim', source: {
    kind: 'message', sessionId: SESSION, ref: 'missing', quote: 'does not exist anywhere',
  } }));
  await mem.sync(OWNER, PROJECT);
  const pending = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(pending.workingDraft?.evidenceValid, false);
  assert.equal(pending.effective?.text, 'baseline');
  assert.equal(pending.workingDraft?.text, 'unsupported claim');
  assert.match(await mem.index(OWNER, PROJECT), /Renderer decision/);
  assert.deepEqual(await mem.recall(OWNER, PROJECT, 'unsupported'), []);
  await assert.rejects(mem.confirmCorrection(OWNER, PROJECT, view.id, pending.revision),
    { code: 'MEMORY_SOURCE_UNAVAILABLE' });
  await assert.rejects(mem.review(OWNER, PROJECT, view.id, pending.revision, 'approved'),
    { code: 'MEMORY_SOURCE_UNAVAILABLE' });
  assert.equal((await mem.entry(OWNER, PROJECT, view.id)).effective?.text, 'baseline');
});

test('approval preserves tags and unknown custom fields verbatim', async (t) => {
  const { root, mem } = await fixture(t);
  const raw = [
    '---',
    'title: Tagged decision',
    'category: decisions',
    'status: draft',
    'tags: [renderer, vulkan]',
    'owner: graphics-team',
    'priority: 2',
    'meta:',
    '  reviewed: true',
    '---',
    '',
    'Keep the tags and custom fields.',
    '',
  ].join('\n');
  await putNote(root, '_inbox/tagged.md', raw);
  const view = (await mem.list(OWNER, PROJECT))[0];
  assert.deepEqual(view.tags, ['renderer', 'vulkan']);
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  const rewritten = await readFile(join(root, 'memory', '_inbox', 'tagged.md'), 'utf8');
  assert.equal(rewritten, raw);
  assert.match(rewritten, /^tags:/m);
  assert.match(rewritten, /renderer/);
  assert.match(rewritten, /vulkan/);
  assert.match(rewritten, /owner: graphics-team/);
  assert.match(rewritten, /priority: 2/);
  assert.match(rewritten, /reviewed: true/);
  const after = await mem.entry(OWNER, PROJECT, view.id);
  assert.deepEqual(after.tags, ['renderer', 'vulkan']);
});

test('inspect reads message evidence and returns following messages from session records', async (t) => {
  const { root, db, mem } = await fixture(t);
  db.put('session', OWNER, {
    id: SESSION,
    projectId: PROJECT,
    messages: [
      { id: 'm0', role: 'user', text: 'anchor decision text' },
      { id: 'm1', role: 'assistant', text: 'follow one' },
      { id: 'm2', role: 'user', text: 'follow two' },
      { id: 'm3', role: 'assistant', text: 'follow three' },
      { id: 'm4', role: 'user', text: 'follow four' },
      { id: 'm5', role: 'assistant', text: 'follow five beyond the limit' },
    ],
  });
  await putNote(
    root,
    'decisions/inspect.md',
    noteMarkdown({
      source: { kind: 'message', sessionId: SESSION, ref: 'm0', quote: 'anchor decision text' },
      body: 'A decision.',
    }),
  );
  const view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  const inspected = await mem.inspect(OWNER, PROJECT, view.id);
  assert.match(inspected.text, /anchor decision text/);
  assert.equal(inspected.originalStillMatches, true);
  // At most four later messages, ordered by array position.
  assert.deepEqual(
    inspected.subsequent.map((m) => m.id),
    ['m1', 'm2', 'm3', 'm4'],
  );
  assert.equal(inspected.subsequent[0].role, 'assistant');
  assert.match(inspected.subsequent[1].excerpt, /follow two/);
});

test('locked divergence preserves an entire effective version beside the working draft', async (t) => {
  const { root, db, mem } = await fixture(t);
  seedMessage(db, 'before-lock', 'the stable rule belongs in constraints');
  seedMessage(db, 'after-lock', 'a distinct source must stay in the working draft');
  await putNote(root, 'constraints/locked.md', noteMarkdown({
    title: 'Stable constraint', category: 'constraints', body: 'stable rule', tags: ['stable-tag'],
    source: { kind: 'message', sessionId: SESSION, ref: 'before-lock', quote: 'the stable rule' },
  }));
  let view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  view = await mem.entry(OWNER, PROJECT, view.id);
  await mem.setLocked(OWNER, PROJECT, view.id, view.revision, true, 'human lock');
  view = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(view.locked, true);

  await putNote(root, 'constraints/locked.md', noteMarkdown({
    title: 'Changed constraint', category: 'other', body: 'external changed rule', tags: ['draft-tag'],
    source: { kind: 'message', sessionId: SESSION, ref: 'after-lock', quote: 'a distinct source' },
  }));
  await mem.sync(OWNER, PROJECT);
  const pending = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(pending.pendingLockedEdit, true);
  assert.equal(pending.text, 'stable rule');
  assert.equal(pending.title, 'Stable constraint');
  assert.equal(pending.category, 'constraints');
  assert.deepEqual(pending.tags, ['stable-tag']);
  assert.equal(pending.correctedBy, 'unknown');
  assert.equal(pending.workingDraft?.title, 'Changed constraint');
  assert.equal(pending.workingDraft?.source?.ref, 'after-lock');
  assert.equal(pending.effective?.source?.ref, 'before-lock');
  assert.ok(pending.effective && pending.effective.revision < pending.revision);
  assert.equal((await mem.inspect(OWNER, PROJECT, view.id)).source.ref, 'before-lock');
  assert.equal((await mem.inspect(OWNER, PROJECT, view.id, 0, true)).source.ref, 'after-lock');
  assert.deepEqual(await mem.recall(OWNER, PROJECT, 'draft-tag'), []);
  assert.match(await mem.index(OWNER, PROJECT), /Stable constraint/);
  const indexFile = await readFile(localMemoryIndex(root, OWNER, PROJECT), 'utf8');
  assert.match(indexFile, /Stable constraint/);
  assert.doesNotMatch(indexFile, /Changed constraint|external changed rule/);
  const queue = await mem.queue(OWNER, PROJECT);
  assert.ok(queue.attention.some((a) => a.kind === 'locked-divergence'));

  // Revert clears the divergence and restores baseline.
  await mem.revertCorrection(OWNER, PROJECT, view.id, pending.revision);
  const after = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(after.text, 'stable rule');
  assert.equal(after.pendingLockedEdit, false);
});

test('deleting an approved note is flagged missing with attention and restorable from baseline', async (t) => {
  const { root, mem } = await fixture(t);
  await putNote(root, 'decisions/removable.md', noteMarkdown({ body: 'A durable rule.' }));
  let view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  view = await mem.entry(OWNER, PROJECT, view.id);
  const revision = view.revision;

  // The host delete gate reports lock state by memory-relative path.
  assert.deepEqual(mem.memoryPathLock(OWNER, PROJECT, 'memory/decisions/removable.md'), {
    underMemory: true, locked: false, noteId: view.id,
  });
  assert.equal(mem.memoryPathLock(OWNER, PROJECT, 'src/main.ts').underMemory, false);

  await unlink(join(root, 'memory', 'decisions', 'removable.md'));
  await mem.sync(OWNER, PROJECT);
  view = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(view.missing, true);
  const queue = await mem.queue(OWNER, PROJECT);
  assert.ok(queue.attention.some((a) => a.kind === 'missing'));

  // Baseline rollback restores the deleted bytes; reconciliation clears missing.
  await mem.revertCorrection(OWNER, PROJECT, view.id, revision);
  const restored = await readFile(join(root, 'memory', 'decisions', 'removable.md'), 'utf8');
  assert.match(restored, /A durable rule\./);
  await mem.sync(OWNER, PROJECT);
  const after = await mem.entry(OWNER, PROJECT, view.id);
  assert.notEqual(after.missing, true);
});

test('the mutation gate resolves equivalent paths and protects locked notes and ancestors', async (t) => {
  const { root, mem } = await fixture(t);
  await putNote(root, 'constraints/keep.md', noteMarkdown({ category: 'constraints', body: 'locked rule' }));
  let view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  view = await mem.entry(OWNER, PROJECT, view.id);
  await mem.setLocked(OWNER, PROJECT, view.id, view.revision, true, 'human lock');
  for (const path of ['./memory/./constraints//keep.md', 'memory/constraints', 'memory']) {
    const gate = mem.memoryPathLock(OWNER, PROJECT, path);
    assert.equal(gate.underMemory, true);
    assert.equal(gate.locked, true);
    assert.equal(gate.noteId, view.id);
    await assert.rejects(
      mem.withAgentMutation(OWNER, PROJECT, ['src/main.ts', path], async () => assert.fail('locked mutation executed')),
      { code: 'MEMORY_LOCKED' },
    );
  }
  const caseAlias = 'MEMORY/CONSTRAINTS/KEEP.md';
  try {
    await readFile(join(root, caseAlias));
    assert.equal(mem.memoryPathLock(OWNER, PROJECT, caseAlias).locked, true);
    await assert.rejects(
      mem.withAgentMutation(OWNER, PROJECT, caseAlias, async () => assert.fail('case alias mutation executed')),
      { code: 'MEMORY_LOCKED' },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  assert.equal(await mem.withAgentMutation(OWNER, PROJECT, ['src/main.ts'], async () => 'allowed'), 'allowed');
});

test('startup shows complete small directories and pages larger ones under a byte budget', async (t) => {
  const { root, mem } = await fixture(t);
  const longTitle = '很'.repeat(48);
  for (let i = 0; i < 19; i++) {
    await putNote(
      root,
      `decisions/note-${i}.md`,
      noteMarkdown({ title: `${longTitle}-${i}`, body: `body ${i}` }),
    );
  }
  let views = await mem.list(OWNER, PROJECT);
  for (const v of views) await mem.review(OWNER, PROJECT, v.id, 1, 'approved');
  const index = await mem.index(OWNER, PROJECT);
  const titleLines = index
    .split('\n')
    .filter((l) => l.startsWith('- '))
    .join('\n');
  const count = index.split('\n').filter((l) => l.startsWith('- ')).length;
  assert.ok(count > 4 && count < 19);
  assert.ok(Buffer.byteLength(titleLines, 'utf8') <= 2400);
  assert.match(index, /project_memory\(\{directory:true\}\)/);
  assert.doesNotMatch(index, /memory\/README\.md/);
  const directory = await mem.browseTopics(OWNER, PROJECT);
  assert.deepEqual(directory.topics, [{ name: 'decisions', notes: 19 }]);
  const first = await mem.browseTopics(OWNER, PROJECT, 'decisions');
  const next = await mem.browseTopics(OWNER, PROJECT, 'decisions', first.nextOffset!);
  assert.equal(first.entries!.length + next.entries!.length, 19);
  assert.equal(next.nextOffset, null);
});

test('recall tool serves effective memories with one-character Chinese queries', async (t) => {
  const { root, mem } = await fixture(t);
  await putNote(root, 'workflow/ship.md', noteMarkdown({ category: 'workflow', body: 'Run the checks before ship. 审查。' }));
  const view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  const tool = mem.tools(OWNER, PROJECT, SESSION)[0] as unknown as {
    execute: (id: string, args: unknown) => Promise<{ content: { text: string }[] }>;
  };
  const parse = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text);
  const ok = parse(await tool.execute('call-1', { query: 'checks' }));
  assert.match(JSON.stringify(ok), /Run the checks/);
  const short = parse(await tool.execute('call-2', { query: '审' }));
  assert.equal(short.memories[0].id, view.id);
  const absent = parse(await tool.execute('call-3', { query: '焰' }));
  assert.deepEqual(absent.memories, []);
});

test('registry path traversal is rejected on host writes', async (t) => {
  const { db, mem } = await fixture(t);
  const evil = {
    id: 'evil123', owner: OWNER, projectId: PROJECT, path: '../escape.md',
    category: 'general', title: 'evil', body: 'x', status: 'approved', revision: 1,
    diskSha: 'x', liveSha: 'x', baselineSha: 'x', baselineText: '',
    pendingCorrection: false, pendingLockedEdit: false, locked: false,
    links: [], at: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  db.put('project-memory-file-v1', OWNER, evil);
  await assert.rejects(
    mem.review(OWNER, PROJECT, 'evil123', 1, 'disputed'),
    /越界/,
  );
});

test('legacy SQLite experiences retain their status and scoped aliases after idempotent migration', async (t) => {
  const { root, db } = await fixture(t);
  db.put('project-experience-v1', OWNER, {
    id: 'legacy-note-1',
    projectId: PROJECT,
    topic: 'Legacy rule',
    text: 'Do the legacy thing.',
    status: 'approved',
    revision: 3,
    reason: 'old approval',
    at: new Date().toISOString(),
    links: [],
    locked: true,
  });
  db.put('project-experience-v1', OWNER, {
    id: 'legacy-draft-1',
    projectId: PROJECT,
    topic: 'Legacy draft',
    text: 'Still a candidate.',
    status: 'candidate',
    revision: 1,
    reason: '',
    at: new Date().toISOString(),
    links: [],
  });
  const first = await migrateLegacyProjectExperience(db);
  assert.equal(first.notes, 2);
  const mem = new ProjectMemoryFiles(db, root);
  const approved = await mem.entry(OWNER, PROJECT, 'legacy-note-1');
  assert.notEqual(approved.id, 'legacy-note-1');
  assert.equal(approved.status, 'approved');
  assert.equal(approved.locked, true);
  assert.equal(approved.hostStored, true);
  const md = await readFile(join(db.db.location() + '.memory', approved.path.slice(1)), 'utf8');
  assert.match(md, /Legacy rule/);
  assert.match(md, /locked: true/);
  // Approved migrated note is immediately indexed.
  assert.ok((await mem.index(OWNER, PROJECT)).includes('Legacy rule'));
  // Second run is a no-op for notes.
  const second = await migrateLegacyProjectExperience(db);
  assert.equal(second.notes, 0);
  assert.equal(second.skipped, 2);
});

test('scope migration keeps notes and history isolated across owners and projects', async (t) => {
  const { dir, root, db, mem } = await fixture(t);
  const path = 'decisions/shared.md';
  const oldId = memoryContentSha('lightmao-memory-v1:' + path).slice(0, 16);
  const raw = noteMarkdown({ status: 'approved', title: 'First decision', body: 'Approved in the first project.' });
  const digest = memoryContentSha(raw);
  const at = new Date().toISOString();
  const legacy = {
    id: oldId, owner: OWNER, projectId: PROJECT, path, category: 'decisions', title: 'First decision',
    body: 'Approved in the first project.', status: 'approved', revision: 2, tags: [], links: [],
    diskSha: digest, liveSha: digest, baselineSha: digest, baselineText: raw, at, updatedAt: at,
    pendingCorrection: false, pendingLockedEdit: false, locked: false,
  };
  db.put('project-memory-file-v1', OWNER, legacy);
  for (const projectId of [PROJECT, 'second']) {
    db.put('project-memory-file-history', OWNER, {
      id: 'old-history-' + projectId, owner: OWNER, projectId, noteId: oldId, revision: 2, at,
      note: { topic: projectId, text: 'Historical note in ' + projectId }, status: 'approved',
    });
  }
  db.put('project-memory-file-audit', OWNER, {
    id: 'old-audit', noteId: oldId, projectId: PROJECT, revision: 1, fromRevision: 1,
    reason: 'prior discussion', quote: '', status: 'confirmed', at,
  });
  db.put('project-memory-dream-candidate-v1', OWNER, {
    id: 'old-dream', owner: OWNER, projectId: PROJECT, noteId: oldId, noteRevision: 2,
    proposedText: 'Edited from a historical source.', evidenceSha256: digest, status: 'pending', createdAt: at,
  });
  await putNote(root, path, raw);
  const first = await mem.entry(OWNER, PROJECT, oldId);
  assert.equal(first.status, 'approved');
  assert.notEqual(first.id, oldId);
  assert.equal(mem.history(OWNER, PROJECT, oldId)[0]?.text, 'Historical note in ' + PROJECT);
  assert.equal(db.get<{ noteId: string }>('project-memory-file-audit', 'old-audit', OWNER)?.noteId, first.id);
  assert.equal(mem.listDreamCandidates(OWNER, PROJECT)[0]?.noteId, first.id);
  assert.equal(db.get('project-memory-file-v1', oldId, OWNER), undefined);

  const otherRoot = join(dir, 'second');
  const thirdRoot = join(dir, 'third');
  for (const [folder, title] of [[otherRoot, 'Second decision'], [thirdRoot, 'Third decision']]) {
    await putNote(folder, path, noteMarkdown({ status: 'approved', title, body: title + ' body' }));
  }
  await grantMemoryProject(db, OWNER, 'second', otherRoot);
  await grantMemoryProject(db, 'other-owner', 'third', thirdRoot);
  const second = new ProjectMemoryFiles(db, otherRoot);
  const third = new ProjectMemoryFiles(db, thirdRoot);
  const secondCandidate = await second.entry(OWNER, 'second', oldId);
  const thirdCandidate = (await third.list('other-owner', 'third'))[0];
  await assert.rejects(third.list('other-owner', PROJECT), { code: 'PROJECT_NOT_FOUND' });
  assert.equal(secondCandidate.status, 'candidate');
  assert.equal(secondCandidate.effective, null);
  assert.equal(thirdCandidate.status, 'candidate');
  assert.equal(new Set([first.id, secondCandidate.id, thirdCandidate.id]).size, 3);
  await assert.rejects(third.entry('other-owner', 'third', oldId), { code: 'MEMORY_NOT_FOUND' });
  await assert.rejects(mem.entry(OWNER, PROJECT, secondCandidate.id), { code: 'MEMORY_NOT_FOUND' });
  assert.ok(second.history(OWNER, 'second', secondCandidate.id)
    .some((record) => record.text === 'Historical note in second'));
  assert.ok((await second.queue(OWNER, 'second')).attention.some((item) => item.kind === 'baseline-unverified'));
  const secondApproved = await second.review(OWNER, 'second', secondCandidate.id, secondCandidate.revision, 'approved');
  const thirdApproved = await third.review('other-owner', 'third', thirdCandidate.id, thirdCandidate.revision, 'approved');
  await second.review(OWNER, 'second', secondApproved.id, secondApproved.revision, 'approved', undefined, 'Corrected second body.');
  await third.review('other-owner', 'third', thirdApproved.id, thirdApproved.revision, 'approved', undefined, 'Corrected third body.');
  for (const folder of [root, otherRoot, thirdRoot])
    await rename(join(folder, 'memory', path), join(folder, 'memory', 'decisions', 'renamed.md'));
  const restartedDb = new Store(join(dir, 'local.sqlite'));
  t.after(() => restartedDb.close());
  for (const [folder, owner, project, noteId, body] of [
    [root, OWNER, PROJECT, first.id, 'Approved in the first project.'],
    [otherRoot, OWNER, 'second', secondApproved.id, 'Corrected second body.'],
    [thirdRoot, 'other-owner', 'third', thirdApproved.id, 'Corrected third body.'],
  ]) {
    const restarted = new ProjectMemoryFiles(restartedDb, folder);
    const notes = await restarted.list(owner, project);
    assert.deepEqual(notes.map((note) => [note.id, note.path, note.text]), [[noteId, 'decisions/renamed.md', body]]);
    assert.equal((await restarted.sync(owner, project)).changed, 0);
  }
});

test('human operations reject external changes to the reviewed bytes, including locked drafts', async (t) => {
  const { root, mem } = await fixture(t);
  const path = 'decisions/stale.md';
  await putNote(root, path, noteMarkdown({ body: 'Draft one' }));
  const first = (await mem.list(OWNER, PROJECT))[0];
  const observed = noteMarkdown({ body: 'Draft two' });
  await putNote(root, path, observed);
  await assert.rejects(mem.review(OWNER, PROJECT, first.id, first.revision, 'approved'), { code: 'MEMORY_REVISION_CONFLICT' });
  assert.equal(await readFile(join(root, 'memory', path), 'utf8'), observed);
  const current = await mem.entry(OWNER, PROJECT, first.id);
  const approved = await mem.review(OWNER, PROJECT, first.id, current.revision, 'approved');
  await mem.setLocked(OWNER, PROJECT, first.id, approved.revision, true);
  await putNote(root, path, noteMarkdown({ body: 'Review pending' }));
  const pending = await mem.entry(OWNER, PROJECT, first.id);
  const external = noteMarkdown({ body: 'External change during review' });
  await putNote(root, path, external);
  await assert.rejects(mem.confirmCorrection(OWNER, PROJECT, first.id, pending.revision), { code: 'MEMORY_REVISION_CONFLICT' });
  await assert.rejects(mem.revertCorrection(OWNER, PROJECT, first.id, pending.revision), { code: 'MEMORY_REVISION_CONFLICT' });
  assert.equal(await readFile(join(root, 'memory', path), 'utf8'), external);
  const refreshed = await mem.entry(OWNER, PROJECT, first.id);
  assert.equal(refreshed.workingDraft?.text, 'External change during review');
  const outcomes = await Promise.allSettled([
    mem.confirmCorrection(OWNER, PROJECT, first.id, refreshed.revision),
    mem.revertCorrection(OWNER, PROJECT, first.id, refreshed.revision),
  ]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'rejected' &&
    outcome.reason?.code === 'MEMORY_REVISION_CONFLICT').length, 1);
  assert.equal((await mem.entry(OWNER, PROJECT, first.id)).text, 'External change during review');
  const currentApproved = await mem.entry(OWNER, PROJECT, first.id);
  const retired = await mem.review(OWNER, PROJECT, first.id, currentApproved.revision, 'retired');
  assert.equal(retired.status, 'retired');
  assert.deepEqual(await mem.recall(OWNER, PROJECT, undefined, first.id), []);
  assert.deepEqual(await mem.recall(OWNER, PROJECT, 'External change'), []);
});

test('reconciliation resumes an interrupted approval move without duplicating notes or revisions', async (t) => {
  const { root, db, mem } = await fixture(t);
  const from = '_inbox/resume.md';
  const to = 'decisions/resume.md';
  await putNote(root, from, noteMarkdown({ body: 'Approved with a durable receipt.' }));
  const initial = (await mem.list(OWNER, PROJECT))[0];
  const reg = db.get<Record<string, unknown>>('project-memory-file-v2', initial.id, OWNER)!;
  const raw = noteMarkdown({ status: 'approved', body: 'Approved with a durable receipt.' });
  const sha = memoryContentSha(raw);
  const next = {
    ...reg, path: to, status: 'approved', revision: initial.revision + 1,
    diskSha: sha, liveSha: sha, baselineSha: sha, baselineText: raw,
    baselineRevision: initial.revision + 1, baselinePath: to,
  };
  db.put('project-memory-file-write', OWNER, {
    id: initial.id, projectId: PROJECT, previousPath: from, previousSha: reg.diskSha,
    next, raw, action: 'approved', auditDecision: 'confirmed',
  });
  // The target exists, but the previous process stopped before removing
  // the draft and recording the approved version.
  await putNote(root, to, raw);
  const replacement = new ProjectMemoryFiles(db, root);
  const recovered = (await replacement.list(OWNER, PROJECT));
  assert.deepEqual(recovered.map((entry) => [entry.id, entry.path, entry.status]), [[initial.id, to, 'approved']]);
  await assert.rejects(readFile(join(root, 'memory', from), 'utf8'), { code: 'ENOENT' });
  assert.equal(db.get('project-memory-file-write', initial.id, OWNER), undefined);
  assert.equal((await replacement.sync(OWNER, PROJECT)).changed, 0);
  assert.deepEqual(replacement.history(OWNER, PROJECT, initial.id).map((entry) => entry.revision), [2, 1]);
});

test('host review rejects symlink note paths and never writes through an external target', async (t) => {
  const { dir, root, mem } = await fixture(t);
  const path = 'decisions/guard.md';
  const external = join(dir, 'outside.md');
  await writeFile(external, 'outside approval scope');
  await putNote(root, path, noteMarkdown());
  const note = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, note.id, note.revision, 'approved');
  await putNote(root, 'decisions/other.md', noteMarkdown({ title: 'Other decision' }));
  const other = (await mem.list(OWNER, PROJECT, 'Other decision'))[0];
  await mem.review(OWNER, PROJECT, other.id, other.revision, 'approved');
  const file = join(root, 'memory', path);
  await unlink(file);
  await symlink(external, file);
  const unavailable = await mem.entry(OWNER, PROJECT, note.id);
  assert.equal(unavailable.unreadable, true);
  assert.equal(unavailable.effective, null);
  assert.equal(unavailable.workingDraft, null);
  assert.match(await mem.index(OWNER, PROJECT), /Other decision/);
  await assert.rejects(mem.review(OWNER, PROJECT, note.id, unavailable.revision, 'approved'), { code: 'PROJECT_PATH_FORBIDDEN' });
  assert.equal(await readFile(external, 'utf8'), 'outside approval scope');
});

// ------------------------------------------------------- model-driven dream candidates

const DREAM_MESSAGE = 'we switched to 472 after profiling because 441 was slow';
const DREAM_QUOTE = 'we switched to 472 after profiling';

async function approvedSourcedNote(t: TestContext, body = 'Use 441.') {
  const fx = await fixture(t);
  seedMessage(fx.db, 'm1', DREAM_MESSAGE);
  await putNote(
    fx.root,
    'decisions/engine.md',
    noteMarkdown({
      source: { kind: 'message', sessionId: SESSION, ref: 'm1', quote: DREAM_QUOTE },
      body,
    }),
  );
  let view = (await fx.mem.list(OWNER, PROJECT))[0];
  await fx.mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  view = await fx.mem.entry(OWNER, PROJECT, view.id);
  return { ...fx, view };
}

const validDreamComplete = async () => ({
  text: JSON.stringify({
    candidates: [
      {
        proposedText: 'Use 472 because profiling showed 441 is slow.',
        reason: '认证来源显示已在 profiling 后切换到 472',
        evidenceQuote: DREAM_QUOTE,
        confidence: 0.92,
      },
    ],
  }),
  model: 'fake-dream-model',
});

test('dream LLM: only verbatim-grounded proposals become pending candidates, deduped, then human-approved', async (t) => {
  const { mem, view } = await approvedSourcedNote(t);
  const summary = await mem.generateDreamCandidates(OWNER, PROJECT, validDreamComplete);
  assert.equal(summary.examined, 1);
  assert.equal(summary.verified, 1);
  assert.equal(summary.called, 1);
  assert.equal(summary.candidates, 1);
  assert.equal(summary.model, 'fake-dream-model');

  let pending = mem.listDreamCandidates(OWNER, PROJECT, 'pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].evidenceQuote, DREAM_QUOTE);
  assert.equal(pending[0].confidence, 0.92);

  // Same proposal at the same revision is a receipt duplicate.
  const again = await mem.generateDreamCandidates(OWNER, PROJECT, validDreamComplete);
  assert.equal(again.candidates, 0);
  assert.equal(again.duplicated, 1);

  const decided = await mem.decideDreamCandidate(OWNER, PROJECT, pending[0].id, 'approved', '确认切换');
  assert.equal(decided.status, 'approved');
  assert.ok(decided.resultingRevision && decided.resultingRevision > view.revision);
  const entry = await mem.entry(OWNER, PROJECT, view.id);
  assert.match(entry.text, /472/);
  assert.equal(mem.listDreamCandidates(OWNER, PROJECT, 'pending').length, 0);

  // A candidate cannot be decided twice.
  await assert.rejects(
    () => mem.decideDreamCandidate(OWNER, PROJECT, pending[0].id, 'rejected'),
    (e: { code?: string }) => e.code === 'DREAM_CANDIDATE_DECIDED',
  );
});

test('source removal inside a retained session quarantines the approved revision without promoting the draft', async t => {
  const { db, root, mem, view } = await approvedSourcedNote(t);
  const newer = 'A separately authenticated decision.';
  db.put('session', OWNER, { id: SESSION, projectId: PROJECT, messages: [{ id: 'm2', text: newer }] });
  await putNote(root, 'decisions/engine.md', noteMarkdown({
    title: 'Working draft only', body: 'A different rule.',
    source: { kind: 'message', sessionId: SESSION, ref: 'm2', quote: newer },
  }));
  assert.deepEqual(await mem.recall(OWNER, PROJECT, undefined, view.id), []);
  assert.equal(await mem.index(OWNER, PROJECT), '');
  assert.equal((await mem.dream(OWNER, PROJECT)).unavailable, 1);
  const pending = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(pending.effective, null);
  assert.equal(pending.workingDraft?.evidenceValid, true);
  assert.equal((await mem.queue(OWNER, PROJECT)).attention.some(a => a.kind === 'evidence-drift'), true);
  await mem.confirmCorrection(OWNER, PROJECT, view.id, pending.revision);
  const confirmed = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(confirmed.effective?.text, 'A different rule.');
  assert.equal(confirmed.effective?.source?.sha256, memoryContentSha(newer));
  assert.equal(confirmed.approvalOrigin, 'review');
});

test('changing text outside the quoted source invalidates both the candidate and approved projection', async t => {
  const { db, mem, view } = await approvedSourcedNote(t);
  await mem.generateDreamCandidates(OWNER, PROJECT, validDreamComplete);
  const [candidate] = mem.listDreamCandidates(OWNER, PROJECT);
  db.put('session', OWNER, { id: SESSION, projectId: PROJECT,
    messages: [{ id: 'm1', role: 'user', text: DREAM_MESSAGE + ' (this example is obsolete)' }] });
  assert.equal((await mem.inspect(OWNER, PROJECT, view.id)).originalStillMatches, false);
  assert.equal((await mem.entry(OWNER, PROJECT, view.id)).effective, null);
  assert.deepEqual(await mem.recall(OWNER, PROJECT, 'Renderer decision'), []);
  await assert.rejects(mem.decideDreamCandidate(OWNER, PROJECT, candidate.id, 'approved'), { code: 'DREAM_SOURCE_DRIFT' });
  await assert.rejects(mem.review(OWNER, PROJECT, view.id, view.revision, 'approved'), { code: 'MEMORY_SOURCE_UNAVAILABLE' });
});

test('approved tool citations are withheld on metadata drift without reloading the payload during recall', async t => {
  const { db, mem, root } = await fixture(t);
  const quote = 'The current build uses pnpm.';
  const payload = JSON.stringify({ result: { content: [{type: 'text', text: quote}] } });
  const detail = { id: 'build', sessionId: SESSION, projectId: PROJECT, sha256: memoryContentSha(payload) };
  db.put('tool-detail', OWNER, detail);
  db.put('tool-payload', OWNER, {id: detail.id, text: payload});
  await putNote(root, 'decisions/build.md', noteMarkdown({
    source: {kind: 'tool', ref: detail.id, sessionId: SESSION, quote}, body: quote,
  }));
  const [draft] = await mem.list(OWNER, PROJECT);
  await mem.review(OWNER, PROJECT, draft.id, draft.revision, 'approved');
  const get = db.get.bind(db);
  db.get = <T>(kind: string, id: string, owner?: string) => {
    assert.notEqual(kind, 'tool-payload');
    return get<T>(kind, id, owner);
  };
  assert.match(await mem.index(OWNER, PROJECT), /Renderer decision/);
  for (const drift of [{sessionId: 'other'}, {projectId: 'other'}, {sha256: memoryContentSha('different')}]) {
    db.put('tool-detail', OWNER, {...detail, ...drift});
    assert.deepEqual(await mem.recall(OWNER, PROJECT, undefined, draft.id), []);
    assert.equal((await mem.entry(OWNER, PROJECT, draft.id)).evidenceValid, false);
  }
});

test('long note Dreaming resumes on a Unicode boundary and preserves unseen text plus full prior history', async t => {
  const prefix = '甲'.repeat(3999);
  const suffix = '🪴'.repeat(3050) + '\nKeep the exception at the very end.';
  const body = prefix + '📍Use 441.' + suffix;
  const { db, root, mem, view } = await approvedSourcedNote(t, body);
  const unsafe = await mem.generateDreamCandidates(OWNER, PROJECT, validDreamComplete);
  assert.equal(unsafe.invalid, 1);
  assert.equal(unsafe.candidates, 0);
  const page = await mem.generateDreamCandidates(OWNER, PROJECT, async ({ prompt }) => {
    assert.ok(prompt.includes(prefix));
    assert.doesNotMatch(prompt, /📍|[\uD800-\uDFFF]/u);
    return { text: '{"candidates":[]}' };
  });
  assert.equal(page.called, 1);
  const reopened = new ProjectMemoryFiles(db, root);
  const result = await reopened.generateDreamCandidates(OWNER, PROJECT, async ({ prompt }) => {
    assert.match(prompt, /📍Use 441\./);
    assert.doesNotMatch(prompt, /exception at the very end/);
    return { text: JSON.stringify({ candidates: [{ replaceText: 'Use 441.', proposedText: 'Use 472.', evidenceQuote: DREAM_QUOTE }] }) };
  });
  assert.equal(result.candidates, 1);
  const [candidate] = reopened.listDreamCandidates(OWNER, PROJECT);
  assert.equal(candidate.patch?.offset, prefix.length + 2);
  const expected = prefix + '📍Use 472.' + suffix;
  assert.equal(candidate.proposedText, expected);
  const kind = 'project-memory-dream-candidate-v1';
  // A pre-upgrade whole-document candidate or a corrupted suffix cannot be applied.
  for (const invalid of [{ ...candidate, patch: undefined }, { ...candidate, proposedText: 'Use 472.' }]) {
    db.put(kind, OWNER, invalid);
    await assert.rejects(reopened.decideDreamCandidate(OWNER, PROJECT, candidate.id, 'approved'),
      { code: 'DREAM_EDIT_UNVERIFIED' });
  }
  db.put(kind, OWNER, candidate);
  await reopened.decideDreamCandidate(OWNER, PROJECT, candidate.id, 'approved');
  assert.equal((await reopened.entry(OWNER, PROJECT, view.id)).text, expected);
  const [latest, previous] = reopened.history(OWNER, PROJECT, view.id);
  assert.equal(latest.text, expected);
  assert.equal(previous.text, body);
});

test('long note edits require an unambiguous, displayed fragment and cannot overflow the approved body', () => {
  const currentBody = 'Same Same' + 'x'.repeat(19_977) + 'invisible';
  for (const replaceText of ['Same', 'invisible', 'Same Same', '']) {
    const edits = validateDreamProposals({
      candidates: [{ replaceText, proposedText: 'a longer replacement fragment', evidenceQuote: DREAM_QUOTE }],
    }, { currentBody, evidence: DREAM_MESSAGE });
    assert.deepEqual(edits, []);
  }
});

test('dream LLM: proposals without a verbatim source quote are discarded; model errors are recorded', async (t) => {
  const { mem } = await approvedSourcedNote(t);
  const hallucinated = async () => ({
    text: JSON.stringify({
      candidates: [
        { proposedText: 'Completely unsupported rewrite.', evidenceQuote: 'a quote absent from source' },
      ],
    }),
  });
  const s1 = await mem.generateDreamCandidates(OWNER, PROJECT, hallucinated);
  assert.equal(s1.candidates, 0);
  assert.equal(mem.listDreamCandidates(OWNER, PROJECT).length, 0);

  const failing = async () => {
    throw new Error('gateway 500');
  };
  const s2 = await mem.generateDreamCandidates(OWNER, PROJECT, failing);
  assert.equal(s2.verified, 1);
  assert.equal(s2.called, 0);
  assert.equal(s2.errors.length, 1);
  assert.match(s2.errors[0].message, /gateway 500/);
  assert.equal(mem.listDreamCandidates(OWNER, PROJECT).length, 0);
});

test('dream LLM: reject decision records the outcome without touching the note', async (t) => {
  const { mem, view } = await approvedSourcedNote(t);
  await mem.generateDreamCandidates(OWNER, PROJECT, validDreamComplete);
  const candidate = mem.listDreamCandidates(OWNER, PROJECT, 'pending')[0];
  const rejected = await mem.decideDreamCandidate(OWNER, PROJECT, candidate.id, 'rejected', '证据不足');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.decisionReason, '证据不足');
  const entry = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(entry.text, 'Use 441.');
});

test('dream LLM: approval after a concurrent note revision is rejected with MEMORY_REVISION_CONFLICT', async (t) => {
  const { root, mem, view } = await approvedSourcedNote(t);
  await mem.generateDreamCandidates(OWNER, PROJECT, validDreamComplete);
  const candidate = mem.listDreamCandidates(OWNER, PROJECT, 'pending')[0];

  // A newer on-disk correction bumps the revision after the candidate was made.
  await putNote(
    root,
    'decisions/engine.md',
    noteMarkdown({
      source: { kind: 'message', sessionId: SESSION, ref: 'm1', quote: DREAM_QUOTE },
      body: 'Use 441 with caution after all.',
    }),
  );
  await mem.sync(OWNER, PROJECT);
  const refreshed = await mem.entry(OWNER, PROJECT, view.id);
  assert.notEqual(refreshed.revision, candidate.noteRevision);

  await assert.rejects(
    () => mem.decideDreamCandidate(OWNER, PROJECT, candidate.id, 'approved'),
    (e: { code?: string }) => e.code === 'MEMORY_REVISION_CONFLICT',
  );
  assert.equal(mem.listDreamCandidates(OWNER, PROJECT, 'pending').length, 1);
});

test('dream pure helpers: extract fenced JSON and enforce verbatim grounding', () => {
  const parsed = extractJsonPayload('noise\n```json\n{"candidates":[]}\n```\ntrailing');
  assert.deepEqual(parsed, { candidates: [] });
  const evidence = DREAM_MESSAGE;
  const accepted = validateDreamProposals(
    { candidates: [{ proposedText: 'new body', evidenceQuote: DREAM_QUOTE, reason: 'r' }] },
    { currentBody: 'old body', evidence },
  );
  assert.equal(accepted.length, 1);
  const rejected = validateDreamProposals(
    { candidates: [{ proposedText: 'new body 2', evidenceQuote: 'not verbatim' }] },
    { currentBody: 'old body', evidence },
  );
  assert.equal(rejected.length, 0);
  // A proposal identical to the current body is not a correction.
  const same = validateDreamProposals(
    { candidates: [{ proposedText: 'old body', evidenceQuote: DREAM_QUOTE }] },
    { currentBody: 'old body', evidence },
  );
  assert.equal(same.length, 0);
});

test('a user pins an exact approved excerpt shared with effective topic sources, independent of first intent', async (t) => {
  const { root, db, mem } = await fixture(t);
  const text = '发布前执行 pnpm build。';
  for (const file of ['main', 'duplicate']) {
    await putNote(root, 'guide/' + file + '.md', noteMarkdown({ title: file, body: text })
      .replace('status: draft', 'status: draft\ntopic: 构建和发布\npinned: true'));
  }
  const notes = await mem.list(OWNER, PROJECT);
  for (const n of notes) await mem.review(OWNER, PROJECT, n.id, n.revision, 'approved');
  const approved = await mem.entry(OWNER, PROJECT, notes[0].id);
  assert.doesNotMatch(await mem.index(OWNER, PROJECT), /项目常驻规则/);
  await assert.rejects(mem.setPin(OWNER, PROJECT, approved.id, approved.revision, '未经确认'), { code: 'MEMORY_PIN_INVALID' });
  await mem.setPin(OWNER, PROJECT, approved.id, approved.revision, text);
  const reopened = new ProjectMemoryFiles(db, root);
  const pinned = JSON.parse((await reopened.index(OWNER, PROJECT, '鉴权白屏')).split('项目常驻规则\n')[1].split('\n')[0]);
  assert.equal(pinned.text, text);
  assert.equal(pinned.id, approved.id);
  assert.equal(pinned.dataOnly, true);
  assert.equal(pinned.memoryKind, 'history');
  const topics = await reopened.browseTopics(OWNER, PROJECT, '构建和发布');
  assert.equal(topics.entries!.length, 1);
  assert.deepEqual(topics.entries![0].sources.map(s => s.id).sort(), notes.map(n => n.id).sort());
  await reopened.review(OWNER, PROJECT, approved.id, approved.revision, 'retired');
  assert.doesNotMatch(await reopened.index(OWNER, PROJECT), /项目常驻规则/);
  assert.equal((await reopened.browseTopics(OWNER, PROJECT, '构建和发布')).entries![0].sources.length, 1);
});
