import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import { refreshMainGoalContext } from '../apps/agent/main-request-context.ts';
import { memoryGuidance, MemoryCheckpoints } from '../apps/agent/memory-guidance.ts';
import { Store } from '../packages/shared/store.ts';
import { SessionWorkspace } from '../apps/agent/session-workspace.ts';
import { readGoalReport, saveGoalReport } from '../apps/agent/goal-report.ts';

test('the latest Goal contract keeps recovery once, including fallback and clearing stale standalone advice', () => {
  const recovery = { requiredAction: 'rebase', readCoverage: [{ path: 'a.ts', next: 42 }] };
  const common = { needsPlanRefresh: true, progressReport: false, nextDirective: recovery };
  const prior = refreshMainGoalContext([{ role: 'system', timestamp: 1, content: '', sections: {
    agentPolicy: 'policy', goalNextDirective: 'obsolete',
  }}], { ...common, policy: { goalId: 'abc', recovery } });
  const head = getCurrentSystemMessage(prior)!.sections!;
  assert.equal(head.goalNextDirective, '');
  assert.equal(Object.values(head).join('').split('rebase').length, 2);
  assert.match(head.durableGoal!, /"next":42/);
  assert.match(head.rollingPlanCheckpoint!, /update_plan/);
  for (const policy of [{}, { recovery: { requiredAction: 'other' } }]) {
    const next = refreshMainGoalContext(prior, { ...common, policy });
    assert.deepEqual(JSON.parse(getCurrentSystemMessage(next)!.sections!.goalNextDirective!), recovery);
  }
});

test('memory reminders are contextual, survive restricted turns and do not confer evidence or write grants', () => {
  for (const writable of [true, false]) {
    const rule = memoryGuidance(writable);
    assert.match(rule, /project_memory.*适用范围.*假设.*不授予权限/);
    assert.match(rule, /search_tool_result.*ref、view、offset.*read_tool_result/);
    assert.doesNotMatch(rule, /selectLesson|codePaths|trialId|playtest/);
    assert.equal(rule.includes('propose_project_memory'), writable);
  }
  const events = new MemoryCheckpoints();
  const tools = ['project_memory', 'load_capabilities'];
  const check = (check: string, status: string) =>
    events.observe('verify_project', { verification: { check, status } }, status === 'passed');
  check('build', 'failed');
  check('test', 'passed');
  assert.equal(events.hint(tools), '');
  check('build', 'passed');
  assert.equal(events.hint(['update_plan']), '');
  assert.match(events.hint(tools), /失败.*通过.*复验/);
  assert.equal(events.hint(tools), '');
  events.observe('record_progress', {}, true);
  assert.match(events.hint(tools), /项目经验/);
  events.observe('record_progress', {}, true);
  assert.equal(events.hint(tools), '');
});

test('Goal reports are content-bound, isolated from project changes, and never follow linked directories', async t => {
  const base = await mkdtemp(join(tmpdir(), 'lm-goal-report-'));

  const root = join(base, 'project'), dataDir = join(base, 'host');
  await mkdir(root);
  await mkdir(dataDir);
  const store = new Store(join(dataDir, 'db'));
  t.after(async () => {
    store.close();
    await rm(base, { recursive: true, force: true });
  });
  const scope = { ownerId: 'owner', projectId: 'p', sessionId: 's', runId: 'r' };
  const workspace = new SessionWorkspace(store, dataDir, scope);
  const input = {
    root, workspace, goalId: randomUUID(), contractHash: 'a'.repeat(64), files: [],
    projectWritable: false, authorize: async () => {}, signal: new AbortController().signal,
    report: { findings: '清单无重复记录。', verification: '核对 12 条唯一编号。', limitations: '不含上月。' },
  };
  await assert.rejects(saveGoalReport({ ...input, report: { ...input.report, findings: ' ' } }));
  const local = await saveGoalReport(input);
  assert.equal(local.goalReport, 'local');
  assert.equal(local.reportVersion?.version, 1);
  assert.equal(workspace.execute({ action: 'list' }).items?.[0].id, local.reportVersion?.id);
  await assert.rejects(readFile(join(dataDir, 'goal-reports')), { code: 'ENOENT' });
  await assert.rejects(readGoalReport({ ...input, contractHash: 'b'.repeat(64) }, local), /契约/);
  await assert.rejects(readGoalReport(input, { ...local, reportVersion: undefined }), /版本/);
  await assert.rejects(readGoalReport({
    ...input, workspace: new SessionWorkspace(store, dataDir, { ...scope, sessionId: 'other' }),
  }, local));
  await assert.rejects(readFile(join(root, '.lightmao')), { code: 'ENOENT' });
  assert.match(await readGoalReport(input, local), /核对 12 条唯一编号/);
  const write = { ...input, projectWritable: true };
  const evidence = await saveGoalReport(write);
  assert.equal(evidence.goalReport, 'project');
  assert.deepEqual(evidence.reportVersion, local.reportVersion);
  assert.deepEqual(await saveGoalReport(write), evidence);
  await assert.rejects(readGoalReport({ ...input, goalId: randomUUID() }, evidence));
  assert.ok(evidence.ref.startsWith(join(root, '.lightmao', 'reports')));
  await writeFile(evidence.ref, 'unverified');
  await assert.rejects(readGoalReport(input, evidence), /变化/);
  await assert.rejects(saveGoalReport(write), /变化/);
  assert.equal(await readFile(evidence.ref, 'utf8'), 'unverified');
  const other = join(base, 'second');
  await mkdir(other);
  await symlink(root, join(other, '.lightmao'), 'junction');
  assert.equal((await saveGoalReport({ ...write, root: other })).goalReport, 'local');
  await assert.rejects(saveGoalReport({ ...write, authorize: async () => { throw Error('revoked'); } }), /revoked/);
  const revised = await saveGoalReport({ ...input, report: { ...input.report, findings: '复核后存在重复。' } });
  assert.deepEqual(revised.reportVersion, { id: local.reportVersion!.id, version: 2 });
  await assert.rejects(readGoalReport({ ...input, requireCurrent: true }, local), /版本/);
  assert.match(await readGoalReport(input, local), /清单无重复记录/);
  assert.match(await readGoalReport({ ...input, requireCurrent: true }, revised), /复核后存在重复/);
  await assert.rejects(readGoalReport(input, { ...local, reportVersion: revised.reportVersion }), /版本/);
  workspace.execute({ action: 'replace', ...revised.reportVersion, text: '尚未审核的改动' });
  await assert.rejects(readGoalReport({ ...input, requireCurrent: true }, revised), /版本/);
  assert.match(await readGoalReport(input, revised), /复核后存在重复/);
});
