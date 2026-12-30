import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { Run, Session, AgentGoal } from '../packages/shared/types.ts';
import {
  MemoryImpact,
  readImpact,
  recentImpact,
  setImpactFeedback,
} from '../apps/agent/memory-impact.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { MemoryDelivery } from '../apps/agent/project-memory-delivery.ts';
import { observeCitedCorrection } from '../apps/agent/project-memory-feedback.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { listFailureHints } from '../apps/agent/memory-failure-hints.ts';
import { assignMemory, memoryTempDir, grantMemoryProject } from './project-memory-fixture.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';

const owner = 'owner',
  projectId = 'project';
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(memoryTempDir(), 'lm-impact-'));
  const db = new Store(join(dir, 'data.db'));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const intake = new ProjectMemoryIntake(db, async () => dir);
  const archive = new ToolContextArchive(db);
  const report = (lesson = 'a', offset = 0) => readImpact(db, owner, projectId, lesson, offset);
  const note = (id: string, revision = 1) =>
    db.put('project-memory-file-v2', owner, {
      id,
      projectId,
      revision,
      status: 'approved',
      baselineSha: 'same',
      liveSha: 'same',
      baselineRevision: revision,
      title: 'fixture',
      body: 'do not copy note',
    });
  note('a');
  note('b');
  let n = 0;
  function start(opts: Partial<Run> = {}, change: Partial<Session> = {}, goal?: AgentGoal) {
    const id = 'run' + ++n;
    const stamp = new Date(Date.now() - 100000 + n * 1000).toISOString();
    const run: Run = {
      id,
      projectId,
      sessionId: 's' + id,
      mode: 'ark',
      workMode: 'act',
      prompt: 'do not copy prompt',
      status: 'running',
      text: 'do not copy answer',
      startedAt: stamp,
      endedAt: stamp,
      toolCount: 0,
      toolErrorCount: 0,
      ...opts,
    };
    const session: Session = {
      id: run.sessionId,
      projectId,
      status: 'running',
      createdAt: stamp,
      updatedAt: stamp,
      projectRevision: 1,
      transcript: [],
      title: 'private',
      messages: [{ role: 'user', mode: 'ark', id: 'u', runId: id, text: run.prompt, at: stamp }],
      ...change,
    };
    db.put('session', owner, session);
    const impact = new MemoryImpact(db, owner, run, session, goal);
    const delivery = new MemoryDelivery((ids, access, phase, text) => {
      intake.recordRecall(owner, projectId, id, ids, access, phase);
      impact.record(ids, access, phase, text);
    });
    const request = (ids: string[] = [], tokens = 100, model = 'fixture', text = 'data only') => {
      delivery.prepare(ids, 'shown', text);
      impact.request(model, 1);
      delivery.observe({ messages: [{ role: 'system', content: text }] });
      impact.attempt();
      impact.response(tokens);
    };
    let i = 0;
    const fail = (path = 'missing.txt', tamper = false) => {
      const detail = archive.save(
        { ownerId: owner, projectId, sessionId: run.sessionId, runId: id },
        { name: 'read_file', id: 'call' + ++i, arguments: { path } },
        { content: [{ type: 'text', text: 'ENOENT private error' }], details: {} },
        true,
        stamp,
      );
      if (tamper) db.put('tool-payload', owner, { id: detail.id, text: 'forged' });
      impact.failure(detail.id);
      run.toolCount!++;
      run.toolErrorCount!++;
    };
    function finish(status: Run['status'] = 'completed', text = '') {
      run.status = status;
      db.put('session', owner, {
        ...session,
        status,
        messages: [...session.messages, { id: 'm', role: 'assistant', runId: id, text }],
      });
      intake.recordCitations(owner, projectId, id, text);
      impact.finish();
    }
    return { request, fail, finish, run, delivery, impact };
  }
  return { start, db, dir, note, report };
}

test('only final wire delivery counts, including native function outputs, once per run and version', (t) => {
  const { start, db, report, note } = fixture(t);
  const a = start();
  const text = JSON.stringify({ memories: { id: 'a', text: 'never copied' } });
  a.delivery.prepare(['a'], 'search', text, 'c');
  a.delivery.prepare(['b'], 'shown', 'user echo');
  a.impact.request('fixture');
  a.delivery.observe({
    messages: [
      { role: 'user', content: 'user echo' },
      { type: 'function_call_output', call_id: 'other', output: text },
    ],
  });
  a.delivery.observe({ messages: [{ type: 'function_call_output', call_id: 'c', output: text }] });
  a.impact.attempt();
  a.impact.response(30);
  a.request(['a'], 40);
  a.finish('completed', '[memory:a] [memory:b]');
  a.impact.finish();
  const result = report();
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].tokens, 70);
  assert.equal(result.versions[0].cited, 1);
  assert.equal(result.versions[0].helped, 0);
  assert.equal(result.versions[0].unrated, 1);
  assert.equal(result.versions[0].avoided, 0);
  assert.deepEqual(report('b').rows, []);
  assert.doesNotMatch(
    JSON.stringify(db.list('memory-impact-run-v1')),
    /do not copy|never copied|user echo/,
  );
  const cancelled = start();
  cancelled.delivery.prepare(['a'], 'shown', 'unsent');
  cancelled.impact.request('fixture');
  cancelled.delivery.observe({ messages: [{ role: 'system', content: 'unsent' }] });
  cancelled.finish('cancelled');
  assert.equal(report().rows.length, 1);
  const mixed = start();
  mixed.delivery.prepare(['a'], 'shown', 'prepared');
  note('a', 2);
  mixed.impact.request('fixture');
  mixed.delivery.observe({ messages: [{ role: 'system', content: 'prepared' }] });
  mixed.impact.attempt();
  mixed.finish();
  assert.equal(report().rows.length, 1);
  const b = start();
  b.request(['a']);
  b.finish();
  assert.deepEqual(
    report().versions.map((v) => v.revision),
    [2, 1],
  );
});

test('signed costs require same independent task, model, project revision and other delivered versions', (t) => {
  const { start, report, note, db } = fixture(t);
  const before = start({ toolCount: 3 });
  before.request(['b'], 200);
  before.finish();
  const run = start({ toolCount: 2 });
  run.request(['b', 'a'], 280);
  run.finish();
  assert.deepEqual(report().rows[0].cost, {
    controlRun: before.run.id,
    toolsSaved: 1,
    tokensSaved: -80,
    possibleAvoidance: false,
  });
  assert.equal(report('b').rows[0].cost, null);
  for (const sample of [
    start({ prompt: 'different' }),
    start({}, { parentId: 'root' }),
    start({ sessionId: before.run.sessionId }),
    start({}, { projectRevision: 2 }),
    start({ taskId: 'job' }),
    start({ assetIds: ['asset'] }),
    start({ workMode: 'plan' }),
    start({}, { transcript: [{}] }),
  ]) {
    sample.request(['a', 'b']);
    sample.finish();
    assert.equal(report().rows[0].cost, null);
  }
  const different = start();
  different.request(['a', 'b'], 50, 'other');
  different.finish();
  assert.equal(report().rows[0].cost, null);
  note('b', 2);
  const changed = start();
  changed.request(['a', 'b']);
  changed.finish();
  assert.equal(report().rows[0].cost, null);
  const recent = recentImpact(db, owner, projectId);
  assert.equal(recent.rows.length, 12);
  assert.equal(recent.next, 12);
  assert.equal(recent.rows[0].runId, changed.run.id);
  assert.deepEqual(
    recent.rows.slice(0, 2).map((r) => r.lesson),
    ['a', 'b'],
  );
  assert.equal(recentImpact(db, 'other', projectId).rows.length, 0);
  const group = report().versions[0];
  assert.equal(group.toolPairs, 1);
  assert.equal(group.tokensSaved, -80);
  assert.equal(group.tokenPairs, 1);
});

test('missing usage, retries, interruptions and delayed goal evidence never manufacture wins', (t) => {
  const { start, report, db } = fixture(t);
  const a = start({ toolCount: 2 });
  a.request([], 0);
  a.finish();
  const b = start();
  b.request(['a']);
  b.finish();
  assert.equal(report().rows[0].cost?.tokensSaved, null);
  assert.equal(report().versions[0].tokenPairs, 0);
  const retry = start();
  retry.request(['a']);
  retry.impact.attempt();
  retry.finish();
  assert.equal(report().rows[0].tokens, null);
  assert.equal(report().rows[0].cost, null);
  const interrupted = start();
  interrupted.request(['a']);
  interrupted.finish('interrupted');
  assert.equal(report().rows[0].status, 'interrupted');
  assert.equal(report().rows[0].cost, null);
  const goal = {
    id: 'goal',
    sessionId: 'session',
    projectId,
    contractHash: 'contract',
    status: 'active',
  } as AgentGoal;
  const last = start({ goalId: goal.id, sessionId: goal.sessionId }, {}, goal);
  last.request(['a']);
  last.finish();
  db.put('agent-goal', owner, {
    ...goal,
    status: 'completed',
    completion: { contractHash: 'contract', at: new Date().toISOString() },
  });
  assert.equal(report().rows[0].goalAccepted, true);
  assert.equal(report().versions[0].helped, 0);
  db.put('agent-goal', owner, { ...goal, contractHash: 'changed' });
  assert.equal(report().rows[0].goalAccepted, null);
});

test('feedback is owner scoped, reversible, conflict checked and distinct from subsequent user correction', (t) => {
  const { db, report, start } = fixture(t);
  const a = start();
  a.request(['a']);
  a.finish('completed', '[memory:a]');
  const row = report().rows[0];
  const input = {
    lesson: 'a',
    version: row.version,
    feedbackRevision: 0,
    feedback: ['helped', 'wrong', 'rework'] as ('helped' | 'wrong' | 'rework')[],
  };
  assert.throws(() => setImpactFeedback(db, 'other', projectId, row.runId, input), /找不到/);
  assert.throws(() => setImpactFeedback(db, owner, 'other', row.runId, input), /找不到/);
  assert.throws(
    () => setImpactFeedback(db, owner, projectId, row.runId, { ...input, version: 'wrong' }),
    /找不到/,
  );
  assert.equal(readImpact(db, 'other', projectId, 'a').rows.length, 0);
  assert.equal(readImpact(db, owner, 'other', 'a').rows.length, 0);
  setImpactFeedback(db, owner, projectId, row.runId, input);
  assert.throws(() => setImpactFeedback(db, owner, projectId, row.runId, input), /刷新/);
  const v = report().versions[0];
  assert.deepEqual([v.helped, v.wrong, v.rework, v.review], [1, 1, 1, true]);
  const msg = {
    id: 'follow',
    mode: 'ark' as const,
    role: 'user' as const,
    text: '刚才那条经验不适用',
    at: new Date().toISOString(),
  };
  assignMemory(msg,row.sessionId,{action:'feedback'});
  observeCitedCorrection(db, owner, projectId, row.sessionId, { ...msg, sample: true });
  assert.equal(report().rows[0].corrected, false);
  observeCitedCorrection(db, owner, projectId, row.sessionId, msg);
  setImpactFeedback(db, owner, projectId, row.runId, {
    ...input,
    feedbackRevision: 1,
    feedback: [],
  });
  const result = report().versions[0];
  assert.deepEqual(
    [result.corrected, result.review, result.wrong, result.rework, result.helped],
    [1, true, 0, 0, 0],
  );
});

test('historical failures require matching verified receipts, timing and an independent comparison', async (t) => {
  const { start, db, dir, report } = fixture(t);
  await grantMemoryProject(db, owner, projectId, dir);
  const before = start();
  before.request([]);
  before.fail();
  before.finish();
  const lesson = listFailureHints(db, owner, projectId).items[0].id;
  const mem = new ProjectMemoryFiles(db, dir);
  const query = '核查 missing.txt';
  let ids: string[] = [];
  const text = await mem.index(
    owner,
    projectId,
    query,
    (seen) => {
      ids = seen;
    },
    { prompt: query, failureMode: 'risk' },
  );
  assert.deepEqual(ids, [lesson]);
  const after = start({ toolCount: 1 });
  after.request(ids, 125, 'fixture', text);
  after.finish();
  assert.equal(report(lesson).rows[0].cost?.possibleAvoidance, true);
  assert.equal(report(lesson).versions[0].avoided, 0);
  const repeat = start();
  repeat.request(ids, 100, 'fixture', text);
  repeat.fail();
  repeat.fail();
  repeat.finish();
  assert.equal(report(lesson).versions[0].repeated, 1);
  const early = start();
  early.fail();
  early.request(ids, 100, 'fixture', text);
  early.finish();
  assert.equal(report(lesson).rows[0].repeated, false);
  assert.equal(report(lesson).rows[0].cost?.possibleAvoidance, false);
  const useTool = start();
  const [tool] = mem.tools(owner, projectId, useTool.run.sessionId, (...args) =>
    useTool.delivery.prepare(...args),
  );
  const result = await tool.execute('call', { query });
  const content = (result.content[0] as { text: string }).text;
  assert.match(content, /hints/);
  useTool.impact.request('fixture');
  useTool.impact.attempt();
  useTool.delivery.observe({ messages: [{ role: 'tool', tool_call_id: 'call', content }] });
  useTool.finish();
  assert.equal(report(lesson).rows[0].runId, useTool.run.id);
  const unrelated = start();
  unrelated.request(ids, 100, 'fixture', text);
  unrelated.fail('other.txt');
  unrelated.fail('missing.txt', true);
  unrelated.finish();
  assert.equal(report(lesson).versions[0].repeated, 1);
  assert.doesNotMatch(JSON.stringify(db.list('memory-impact-run-v1')), /missing.txt|private error/);
});

test('trial counterexamples remain visible across pages and never transfer to a new generation', (t) => {
  const { start, db, report } = fixture(t);
  const trial = {
    id: 'trial',
    projectId,
    receiptSha: 'abc',
    lesson: { claim: 'private' },
    generation: 0,
  };
  db.put('project-memory-trial', owner, trial);
  for (let i = 0; i < 13; i++) {
    const a = start();
    a.request(['trial']);
    const prior = db.get<{ id: string }>('project-memory-usage', a.run.id, owner)!;
    db.put('project-memory-usage', owner, {
      ...prior,
      verified: ['trial'],
      contradicted: i === 0 ? ['trial'] : [],
    });
    a.finish();
  }
  db.put('project-memory-trial', owner, { ...trial, generation: 1 });
  const b = start();
  b.request(['trial']);
  b.finish();
  const first = report('trial');
  assert.equal(first.next, 12);
  assert.equal(first.rows.length, 12);
  assert.equal(first.versions.length, 2);
  assert.deepEqual(
    first.versions.map((v) => [v.runs, v.verified, v.contradicted, v.review]),
    [
      [1, 0, 0, false],
      [13, 13, 1, true],
    ],
  );
  const last = report('trial', 12);
  assert.equal(last.next, null);
  assert.equal(last.rows.length, 2);
  assert.equal(last.rows[1].contradicted, true);
});
