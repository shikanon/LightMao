import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import {
  listProjectMemoryTrials, pauseProjectMemoryTrial, ProjectMemoryTrials, resumeProjectMemoryTrial,
  searchProjectMemoryTrials,
} from '../apps/agent/project-memory-trials.ts';
import { sourceMutationDigest, workerFileMutationEffect } from '../apps/agent/source-mutation.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';

const owner = 'repair-owner', project = 'repair-project', session = 'session', run = 'main-run';
const assertion = {field: 'score', op: 'gte', value: 1};
const hypothesis = 'The score counter was not advanced after the first interaction.';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'lightmao-repair-'));
  const root = join(dir, 'repo');
  await mkdir(root);
  const db = new Store(join(dir, 'local.sqlite'));
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  await grantMemoryProject(db, owner, project, root);
  const files = new ProjectMemoryFiles(db, root);
  const intake = new ProjectMemoryIntake(db, async () => root);
  const trials = new ProjectMemoryTrials(db, files);
  const archive = new ToolContextArchive(db);
  const traces = new TraceService(db);
  traces.start({ owner, project, session, run }, { kind: 'run' });
  const scope = {ownerId: owner, projectId: project, sessionId: session, runId: run};
  function publish(call: { id: string; name: string; arguments: Record<string, unknown> },
    value: object, failed: boolean, details = {}, other?: string) {
    const bound = other ? { ...scope, sessionId: other, runId: other + '-run' } : scope;
    const initial = archive.begin(bound, call, new Date().toISOString());
    const event = {toolCallId: call.id, name: call.name};
    traces.event(owner, bound.runId, 'tool.started', { ...event, detail: initial });
    const detail = archive.save(bound, call,
      { content: [{ type: 'text', text: JSON.stringify(value) }], details: { ...details, failed } },
      failed, new Date().toISOString());
    if (!other && !failed && call.name === 'run_browser_playtest')
      intake.captureMainRepair(owner, project, session, run, detail.id);
    traces.event(owner, bound.runId, 'tool.finished', { ...event, detail, isError: failed });
    return detail;
  }
  function check(id: string, passed: boolean, version: string, extra = {}, other?: string) {
    const args = {entry: 'game.html', goal: 'score', assertions: [assertion], ...extra};
    return publish({ id, name: 'run_browser_playtest',
      arguments: args }, {
      status: passed ? 'passed' : 'failed', assertions: args.assertions.map(a => ({ ...a, passed })), sourceSha256: memoryContentSha(version),
    }, !passed, {}, other);
  }
  function edit(id: string, real = true, path = 'game.js') {
    const args = {path, oldText: 'score += 0', newText: 'score += 1'};
    const call = {id, name: 'edit_file', arguments: args};
    const sourceMutation = { protocol: 'project-source-mutation-v1', ...scope, toolName: call.name,
      toolCallId: id, toolArgumentsSha256: sourceMutationDigest(args),
      effects: [workerFileMutationEffect(call.name, args, [args.path], {ok: true})] };
    return publish(call, { edited: true }, false, real ? {sourceMutation} : {});
  }
  const tool = intake.tool(owner, project, session, new Set([run]),
    request => trials.manage(owner, project, session, run, request));
  async function request(trial: object) {
    const response = await tool.execute('submit', {trial});
    return JSON.parse((response.content[0] as {text: string}).text);
  }
  function select(failedRef: string, evidenceRef: string, suffix = '') {
    return request({action: 'select-repair', failedRef, hypothesis, repairLesson: {
      title: 'Score counter', claim: 'Check the counter increment in game.js if the score stays at zero.' + suffix,
      appliesWhen: 'The first interaction fails to increase the score.',
      verifyWith: 'Run the same score assertion again.', withdrawWhen: 'Score remains zero.',
      expectedText: '"passed":true', evidenceRef,
    }});
  }
  return {db, files, trials, intake, check, edit, request, select};
}

test('Main only selects a changed, retested build with real file effects and the same target and conditions', async t => {
  const f = await fixture(t);
  const failure = f.check('failed', false, 'v1');
  f.edit('unattested', false);
  const first = f.check('temporary', true, 'v2');
  const [weak] = await f.request({action: 'inspect-repair'});
  assert.equal(weak.strength, 'diagnostic');
  await assert.rejects(f.select(failure.id, first.id));
  f.edit('real');
  const same = f.check('unchanged', true, 'v1');
  await assert.rejects(f.select(failure.id, same.id));
  for (const [i, args] of [{entry:'other.html'}, {goal:'combo'}, {maxSteps:5}, {audioSampleSeconds:1}].entries()) {
    const changed = f.check('condition-' + i, true, 'v3', args);
    await assert.rejects(f.select(failure.id, changed.id));
  }
  assert.equal(listProjectMemoryTrials(f.db, owner, project).items.length, 0);
  assert.deepEqual(await f.trials.manage(owner, project, 'different-session', run, {action:'inspect-repair'}), []);
  assert.deepEqual(await f.files.list(owner, project), []);
});

test('changing an assertion between failure and success breaks the comparison even when both receipts match their arguments', async t => {
  const f = await fixture(t);
  const failure = f.check('failure', false, 'before');
  f.edit('fix');
  const conditions = [{value: 0}, {field: 'points'}, {op: 'lte'}, {timing: 'ever'}, {tolerance: 100}];
  for (const [i, changed] of conditions.entries()) {
    const pass = f.check('changed-' + i, true, 'after', {assertions: [{...assertion, ...changed}]});
    await assert.rejects(f.select(failure.id, pass.id));
  }
  assert.deepEqual(await f.request({action: 'inspect-repair'}), []);
  const same = f.check('same', true, 'after', {assertions: [{op:'gte', value:1, field:'score'}]});
  assert.equal((await f.select(failure.id, same.id)).repair.strength, 'retested');
});

test('test-only and fixture-only changes keep diagnostic receipts without becoming a repair lesson', async t => {
  const f = await fixture(t);
  const paths = ['tests/score.js', 'src/__tests__/score.ts', 'src/score.spec.ts', 'game.test.mjs',
    'addons/test_score.gd', 'web/__mocks__/input.ts', 'mocks/data.json', 'assets/fixtures/level.json'];
  for (const [i, path] of paths.entries()) {
    const failure = f.check('failure-' + i, false, 'before-' + i);
    f.edit('test-change-' + i, true, path);
    const pass = f.check('pass-' + i, true, 'after-' + i);
    const [latest] = await f.request({action: 'inspect-repair'});
    assert.equal(latest.strength, 'diagnostic', path);
    assert.deepEqual(latest.changes.map((c: {path:string}) => c.path), [path]);
    await assert.rejects(f.select(failure.id, pass.id));
  }
  assert.equal(listProjectMemoryTrials(f.db, owner, project).items.length, 0);
});

test('a runtime change beside its test remains eligible even with test-like words in a game name', async t => {
  const f = await fixture(t);
  for (const [i, path] of ['playtest.js', 'ContestGame/scripts/contest.gd', 'game-test/src/latest.ts'].entries()) {
    const failure = f.check('failure-' + i, false, 'before-' + i);
    f.edit('regression-' + i, true, 'tests/score.test.ts');
    f.edit('runtime-' + i, true, path);
    const pass = f.check('pass-' + i, true, 'after-' + i);
    const trial = await f.select(failure.id, pass.id);
    assert.equal(trial.repair.strength, 'retested', path);
    assert.equal(trial.repair.causal, false);
    assert.equal(trial.repair.changes.length, 2);
  }
});

test('a Main repair remains a hypothesis after independent verification, with unique delivered IDs and suspension on failure', async t => {
  const f = await fixture(t);
  const failure = f.check('failed', false, 'v1');
  const edit = f.edit('fixed');
  const pass = f.check('retested', true, 'v2');
  const trial = await f.select(failure.id, pass.id);
  assert.equal(trial.repair.strength, 'retested');
  assert.equal(trial.repair.causal, false);
  assert.equal(trial.repair.hypothesis, hypothesis);
  assert.deepEqual(JSON.parse(trial.source.quote), { ...assertion, passed: true });
  assert.deepEqual(trial.repair.changes.map((c: {ref:string}) => c.ref), [edit.id]);
  assert.equal(trial.status, 'trial');
  assert.equal((await f.select(failure.id, pass.id)).id, trial.id);
  const proof = f.check('confirm', true, 'v2', {}, 'next');
  f.intake.recordRecall(owner, project, 'next-run', [trial.id], 'search', 'prepared');
  assert.equal(f.trials.observeRecalled(owner, project, 'next', 'next-run', proof.id), 0);
  f.intake.recordRecall(owner, project, 'next-run', [trial.id], 'search', 'delivered');
  const different = f.check('different', true, 'v2', {maxSteps:10}, 'next');
  assert.equal(f.trials.observeRecalled(owner, project, 'next', 'next-run', different.id), 0);
  for (let i = 0; i < 2; i++) assert.equal(f.trials.observeRecalled(owner, project, 'next', 'next-run', proof.id), 1);
  const usage = (id: string) => f.db.get<{verified:string[]; contradicted:string[]}>('project-memory-usage', id, owner)!;
  assert.deepEqual(usage('next-run').verified, [trial.id]);
  await f.trials.publishPending(owner, project);
  const [item] = listProjectMemoryTrials(f.db, owner, project).items;
  assert.equal(item.publication, 'needs_review');
  assert.equal(item.candidateStatus, 'candidate');
  assert.deepEqual(await f.files.recall(owner, project, 'counter'), []);
  const draft = await f.files.entry(owner, project, item.candidateId!);
  assert.ok(draft.text.includes(hypothesis) && draft.text.includes(edit.id));
  const approved = await f.files.review(owner, project, draft.id, draft.revision, 'approved');
  f.intake.recordRecall(owner, project, 'third-run', [approved.id], 'read', 'delivered');
  const counter = f.check('counter', false, 'v3', {}, 'third');
  assert.equal(f.trials.observeRecalled(owner, project, 'third', 'third-run', counter.id), 1);
  assert.deepEqual(usage('third-run').contradicted, [approved.id]);
  assert.deepEqual(await f.files.recall(owner, project, undefined, approved.id), []);
});

test('withdrawing the middle write removes trial evidence and prevents approval', async t => {
  const f = await fixture(t);
  const failure = f.check('failed', false, 'v1');
  const edit = f.edit('edit');
  const pass = f.check('ok', true, 'v2');
  const trial = await f.select(failure.id, pass.id);
  const proof = f.check('verified', true, 'v2', {}, 'next');
  const checked = await f.trials.verify(owner, project, 'next', 'next-run', trial.id, proof.id);
  const draft = await f.files.entry(owner, project, checked.candidateId!);
  f.db.remove('tool-payload', edit.id, owner);
  await assert.rejects(f.files.review(owner, project, draft.id, draft.revision, 'approved'),
    { code: 'MEMORY_TRIAL_EVIDENCE_UNAVAILABLE' });
  assert.doesNotMatch(await f.files.index(owner, project, 'Score counter'), /Score counter/);
});

async function repairWithProof(t: TestContext) {
  const f = await fixture(t);
  const failure = f.check('failed', false, 'v1');
  f.edit('edit');
  const pass = f.check('ok', true, 'v2');
  const trial = await f.select(failure.id, pass.id);
  const proof = f.check('verified', true, 'v2', {}, 'next');
  const verify = (sessionId: string) => {
    const receipt = f.check('verified', true, 'v2', {}, sessionId);
    return f.trials.verify(owner, project, sessionId, sessionId + '-run', trial.id, receipt.id);
  };
  return { ...f, trial, proof, verify };
}

test('a withdrawn validation disappears from delivery and fresh proof binds only a new review draft', async t => {
  const f = await repairWithProof(t);
  const checked = await f.trials.verify(owner, project, 'next', 'next-run', f.trial.id, f.proof.id);
  const draft = await f.files.entry(owner, project, checked.candidateId!);
  const payload = f.db.get<{id: string; text: string}>('tool-payload', f.proof.id, owner)!;
  assert.equal(searchProjectMemoryTrials(f.db, owner, project, 'Score counter')[0].status, 'validated');
  f.db.remove('tool-payload', f.proof.id, owner);
  const [lost] = listProjectMemoryTrials(f.db, owner, project).items;
  assert.equal(lost.status, 'trial');
  assert.equal(lost.validationUnavailable, true);
  assert.equal(lost.validation, undefined);
  assert.equal(lost.previousValidationRef, f.proof.id);
  assert.deepEqual(searchProjectMemoryTrials(f.db, owner, project, undefined, f.trial.id), []);
  assert.doesNotMatch(await f.files.index(owner, project, 'Score counter'), /Score counter/);
  const blocked = () => assert.rejects(f.files.review(owner, project, draft.id, draft.revision, 'approved'),
    { code: 'MEMORY_TRIAL_EVIDENCE_UNAVAILABLE' });
  await blocked();
  const fresh = await f.verify('third');
  assert.notEqual(fresh.candidateId, draft.id);
  assert.equal(fresh.publication, 'needs_review');
  assert.notEqual(fresh.validation?.ref, f.proof.id);
  const replacement = await f.files.entry(owner, project, fresh.candidateId!);
  assert.equal(replacement.status, 'candidate');
  assert.ok(replacement.text.includes(fresh.validation!.ref));
  assert.ok(!replacement.text.includes(f.proof.id));
  assert.equal((await f.files.entry(owner, project, draft.id)).text, draft.text);
  f.db.put('tool-payload', owner, payload);
  await blocked();
  assert.equal((await f.verify('fourth')).candidateId, fresh.candidateId);
  await f.files.review(owner, project, replacement.id, replacement.revision, 'approved');
  const recalled = await f.files.recall(owner, project, 'Score counter');
  assert.ok(Array.isArray(recalled));
  assert.deepEqual(recalled.map(n => n.id), [replacement.id]);
});

test('a replacement proof never revives an approved note or attributes its past deliveries to a new draft', async t => {
  const f = await repairWithProof(t);
  const checked = await f.trials.verify(owner, project, 'next', 'next-run', f.trial.id, f.proof.id);
  const draft = await f.files.entry(owner, project, checked.candidateId!);
  const original = await f.files.review(owner, project, draft.id, draft.revision, 'approved');
  f.intake.recordRecall(owner, project, 'later-run', [original.id], 'read', 'delivered');
  f.db.put('tool-payload', owner, {id: f.proof.id, text: '{}'});
  assert.equal((await f.files.entry(owner, project, draft.id)).effective, null);
  const fresh = await f.verify('third');
  const archived = await f.files.entry(owner, project, draft.id);
  assert.equal(archived.revision, original.revision);
  assert.equal(archived.text, original.text);
  assert.equal(archived.status, 'approved');
  assert.equal(archived.effective, null);
  assert.deepEqual(await f.files.recall(owner, project, undefined, draft.id), []);
  const replacement = await f.files.entry(owner, project, fresh.candidateId!);
  assert.equal(replacement.status, 'candidate');
  const counter = f.check('counter', false, 'v3', {}, 'later');
  assert.equal(f.trials.observeRecalled(owner, project, 'later', 'later-run', counter.id), 0);
  await f.files.review(owner, project, replacement.id, replacement.revision, 'approved');
  const recalled = await f.files.recall(owner, project, 'Score counter');
  assert.ok(Array.isArray(recalled));
  assert.deepEqual(recalled.map(n => n.id), [replacement.id]);
});

test('a delayed publisher cannot reconnect an old draft after pause, resume and revalidation', async t => {
  const f = await repairWithProof(t);
  let staleId = '';
  const delayed = new ProjectMemoryTrials(f.db, {
    createIntakeDraft: async (...args) => {
      staleId = await f.files.createIntakeDraft(...args);
      pauseProjectMemoryTrial(f.db, owner, project, f.trial.id);
      resumeProjectMemoryTrial(f.db, owner, project, f.trial.id);
      await f.verify('third');
      return staleId;
    },
    entry: f.files.entry.bind(f.files),
    review: f.files.review.bind(f.files),
  });
  const fresh = await delayed.verify(owner, project, 'next', 'next-run', f.trial.id, f.proof.id);
  assert.notEqual(fresh.candidateId, staleId);
  const stale = await f.files.entry(owner, project, staleId);
  await assert.rejects(f.files.review(owner, project, stale.id, stale.revision, 'approved'),
    { code: 'MEMORY_TRIAL_EVIDENCE_UNAVAILABLE' });
  assert.equal(fresh.validation?.sessionId, 'third');
  const current = await f.files.entry(owner, project, fresh.candidateId!);
  assert.ok(current.text.includes(fresh.validation!.ref));
});

test('trial previews remain bounded while a tool query can page through every matching trial', async t => {
  const f = await fixture(t);
  const failure = f.check('failed', false, 'v1');
  f.edit('edit');
  const pass = f.check('ok', true, 'v2');
  const expected = new Set<string>();
  for (let i = 0; i < 10; i++) {
    const trial = await f.select(failure.id, pass.id, ' Scope ' + i + '. ' + '🎮'.repeat(300));
    expected.add(trial.id);
  }
  const query = 'Score counter';
  assert.equal(searchProjectMemoryTrials(f.db, owner, project, query).length, 2);
  assert.match(await f.files.index(owner, project, query), /待人工复核/);
  const [tool] = f.files.tools(owner, project, 'new-session');
  const seen = new Set<string>();
  let cursor = {};
  for (let index = 0; index < expected.size; index++) {
    const result = await tool.execute('page-' + index, {query, ...cursor});
    const page = JSON.parse((result.content[0] as {text:string}).text);
    assert.equal(page.total, expected.size);
    for (const row of page.trials) {
      assert.ok(!seen.has(row.id));
      assert.equal(row.title, query);
      assert.match(row.claim, /counter increment/);
      assert.equal(row.withdrawWhen, 'Score remains zero.');
      assert.equal(row.requiresReview, true);
      assert.match(row.caution, /待人工复核/);
      seen.add(row.id);
    }
    if (page.nextOffset === null) break;
    cursor = {version: page.version, offset: page.nextOffset};
  }
  assert.deepEqual(seen, expected);
});
