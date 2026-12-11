import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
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
  const dir = await mkdtemp(join(tmpdir(), 'lm-memory-files-'));
  const db = new Store(join(dir, 'local.sqlite'));
  const root = join(dir, 'project');
  await mkdir(root, { recursive: true });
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
  counterTo?: string;
} = {}) {
  const fm: string[] = [];
  fm.push(`title: ${JSON.stringify(overrides.title ?? 'Renderer decision')}`);
  fm.push(`category: ${overrides.category ?? 'decisions'}`);
  fm.push(`status: ${overrides.status ?? 'draft'}`);
  if (overrides.links) fm.push(`links: ${JSON.stringify(overrides.links)}`);
  if (overrides.counterTo) fm.push(`counterTo: ${JSON.stringify(overrides.counterTo)}`);
  if (overrides.source) fm.push(`source: ${JSON.stringify(overrides.source)}`);
  return `---\n${fm.join('\n')}\n---\n\n${overrides.body ?? 'Use the new renderer path.'}\n`;
}

async function putNote(root: string, rel: string, content: string) {
  const abs = join(root, 'memory', rel);
  await mkdir(join(abs, '..'), { recursive: true });
  await writeFile(abs, content, 'utf8');
}

function seedMessage(db: Store, id: string, text: string) {
  db.put('session', OWNER, { id: SESSION, projectId: PROJECT, messages: [{ id, role: 'user', text }] });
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

test('human approval files an inbox note into its category and projects a bounded index + README', async (t) => {
  const { root, mem } = await fixture(t);
  await putNote(root, '_inbox/engine.md', noteMarkdown({ category: 'architecture' }));
  let views = await mem.list(OWNER, PROJECT);
  const id = views[0].id;
  await mem.review(OWNER, PROJECT, id, 1, 'approved', 'verified by human');
  views = await mem.list(OWNER, PROJECT);
  assert.equal(views[0].status, 'approved');
  assert.equal(views[0].path, 'architecture/engine.md');
  const index = await mem.index(OWNER, PROJECT);
  assert.match(index, /Renderer decision/);
  assert.match(index, /memory\/architecture\/engine\.md/);
  const readme = await readFile(join(root, 'memory', 'README.md'), 'utf8');
  assert.match(readme, /architecture\/engine\.md/);
  // The README is not treated as a note.
  const after = await mem.list(OWNER, PROJECT);
  assert.equal(after.length, 1);
});

test('agent correction to an approved note is live with valid evidence, audited, and rollback restores the file', async (t) => {
  const { root, db, mem } = await fixture(t);
  seedMessage(db, 'm1', 'old approach uses 441');
  seedMessage(db, 'm2', 'we switched to 472 after profiling');
  await putNote(
    root,
    'decisions/engine.md',
    noteMarkdown({
      source: { kind: 'message', sessionId: SESSION, ref: 'm1', quote: 'old approach uses 441' },
      body: 'Use 441.',
    }),
  );
  let view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  view = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(view.revision, 2);
  assert.ok((await mem.index(OWNER, PROJECT)).includes('Renderer decision'));

  // Agent directly rewrites the file with new evidence.
  await putNote(
    root,
    'decisions/engine.md',
    noteMarkdown({
      source: { kind: 'message', sessionId: SESSION, ref: 'm2', quote: 'we switched to 472' },
      body: 'Use 472.',
    }),
  );
  await mem.sync(OWNER, PROJECT);
  view = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(view.status, 'approved');
  assert.equal(view.auditStatus, 'pending');
  assert.equal(view.revision, 3);
  assert.equal(view.text, 'Use 472.');
  // Valid new evidence keeps it injectable immediately.
  assert.ok((await mem.index(OWNER, PROJECT)).includes('Renderer decision'));
  const queue = await mem.queue(OWNER, PROJECT);
  assert.equal(queue.corrections.length, 1);

  // Rollback restores the approved baseline bytes.
  await mem.revertCorrection(OWNER, PROJECT, view.id, 3, 'wrong switch');
  const restored = await readFile(join(root, 'memory', 'decisions', 'engine.md'), 'utf8');
  assert.match(restored, /Use 441\./);
  const after = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(after.text, 'Use 441.');
  assert.equal((await mem.queue(OWNER, PROJECT)).corrections.length, 0);
});

test('correction with invalid evidence is held out of the index until confirmed', async (t) => {
  const { root, mem } = await fixture(t);
  await putNote(root, 'pitfalls/x.md', noteMarkdown({ body: 'baseline' }));
  let view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  view = await mem.entry(OWNER, PROJECT, view.id);
  await putNote(root, 'pitfalls/x.md', noteMarkdown({ body: 'unsupported claim', source: {
    kind: 'message', sessionId: SESSION, ref: 'missing', quote: 'does not exist anywhere',
  } }));
  await mem.sync(OWNER, PROJECT);
  view = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(view.evidenceValid, false);
  assert.equal(await mem.index(OWNER, PROJECT), '');
  // Human confirms the edit anyway -> trusted baseline.
  await mem.confirmCorrection(OWNER, PROJECT, view.id, view.revision);
  assert.ok((await mem.index(OWNER, PROJECT)).includes('x'));
});

test('host frontmatter rewrites preserve tags and unknown custom fields', async (t) => {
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
  const rewritten = await readFile(join(root, 'memory', 'decisions', 'tagged.md'), 'utf8');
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

test('locked note edits are not adopted; baseline stays effective and a locked-divergence attention is raised', async (t) => {
  const { root, mem } = await fixture(t);
  await putNote(root, 'constraints/locked.md', noteMarkdown({ category: 'constraints', body: 'stable rule' }));
  let view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  view = await mem.entry(OWNER, PROJECT, view.id);
  await mem.setLocked(OWNER, PROJECT, view.id, view.revision, true, 'human lock');
  view = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(view.locked, true);

  await putNote(root, 'constraints/locked.md', noteMarkdown({ category: 'constraints', body: 'agent changed rule' }));
  await mem.sync(OWNER, PROJECT);
  view = await mem.entry(OWNER, PROJECT, view.id);
  assert.equal(view.pendingLockedEdit, true);
  assert.equal(view.text, 'stable rule');
  const queue = await mem.queue(OWNER, PROJECT);
  assert.ok(queue.attention.some((a) => a.kind === 'locked-divergence'));

  // Revert clears the divergence and restores baseline.
  await mem.revertCorrection(OWNER, PROJECT, view.id, view.revision);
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

test('memoryPathLock detects locked notes for the delete_file host gate', async (t) => {
  const { root, mem } = await fixture(t);
  await putNote(root, 'constraints/keep.md', noteMarkdown({ category: 'constraints', body: 'locked rule' }));
  let view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  view = await mem.entry(OWNER, PROJECT, view.id);
  await mem.setLocked(OWNER, PROJECT, view.id, view.revision, true, 'human lock');
  const gate = mem.memoryPathLock(OWNER, PROJECT, './memory/constraints/keep.md');
  assert.equal(gate.underMemory, true);
  assert.equal(gate.locked, true);
  assert.equal(gate.noteId, view.id);
});

test('index enforces at most four titles and the byte budget', async (t) => {
  const { root, mem } = await fixture(t);
  const longTitle = '很'.repeat(48);
  for (let i = 0; i < 6; i++) {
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
  assert.ok(count <= 4);
  assert.ok(Buffer.byteLength(titleLines, 'utf8') <= 640);
});

test('recall tool returns only effective memories and rejects short query', async (t) => {
  const { root, mem } = await fixture(t);
  await putNote(root, 'workflow/ship.md', noteMarkdown({ category: 'workflow', body: 'Run the checks before ship.' }));
  const view = (await mem.list(OWNER, PROJECT))[0];
  await mem.review(OWNER, PROJECT, view.id, 1, 'approved');
  const tool = mem.tools(OWNER, PROJECT, SESSION)[0] as unknown as {
    execute: (id: string, args: unknown) => Promise<{ content: { text: string }[] }>;
  };
  const parse = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text);
  const ok = parse(await tool.execute('call-1', { query: 'checks' }));
  assert.match(JSON.stringify(ok), /Run the checks/);
  const short = parse(await tool.execute('call-2', { query: 'a' }));
  assert.ok(short.error);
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

test('legacy SQLite experiences migrate to markdown with status and id preserved, idempotently', async (t) => {
  const { root, db } = await fixture(t);
  db.put('project', OWNER, { id: PROJECT, root });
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
  const approved = db.get<{ id: string; status: string; locked: boolean }>(
    'project-memory-file-v1',
    'legacy-note-1',
    OWNER,
  );
  assert.equal(approved?.status, 'approved');
  assert.equal(approved?.locked, true);
  const md = await readFile(join(root, 'memory', 'migrated', 'legacy-note-1.md'), 'utf8');
  assert.match(md, /Legacy rule/);
  assert.match(md, /locked: true/);
  // Approved migrated note is immediately indexed.
  const mem = new ProjectMemoryFiles(db, root);
  assert.ok((await mem.index(OWNER, PROJECT)).includes('Legacy rule'));
  // Second run is a no-op for notes.
  const second = await migrateLegacyProjectExperience(db);
  assert.equal(second.notes, 0);
  assert.equal(second.skipped, 2);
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
