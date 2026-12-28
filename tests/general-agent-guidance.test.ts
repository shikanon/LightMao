import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getCurrentSystemMessage } from '@earendil-works/pi-ai';
import { refreshMainGoalContext } from '../apps/agent/main-request-context.ts';
import { memoryGuidance, MemoryCheckpoints } from '../apps/agent/memory-guidance.ts';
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
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project'), dataDir = join(base, 'host');
  await mkdir(root);
  await mkdir(dataDir);
  const input = {
    root, dataDir, goalId: randomUUID(), contractHash: 'a'.repeat(64), files: [],
    projectWritable: false, authorize: async () => {}, signal: new AbortController().signal,
    report: { findings: '清单无重复记录。', verification: '核对 12 条唯一编号。', limitations: '不含上月。' },
  };
  await assert.rejects(saveGoalReport({ ...input, report: { ...input.report, findings: ' ' } }));
  const local = await saveGoalReport(input);
  assert.equal(local.goalReport, 'local');
  await assert.rejects(readFile(join(root, '.lightmao')), { code: 'ENOENT' });
  assert.match(await readGoalReport(input, local), /核对 12 条唯一编号/);
  const write = { ...input, projectWritable: true };
  const evidence = await saveGoalReport(write);
  assert.equal(evidence.goalReport, 'project');
  assert.deepEqual(await saveGoalReport(write), evidence);
  await assert.rejects(readGoalReport({ ...input, goalId: randomUUID() }, evidence));
  await writeFile(join(root, evidence.ref), 'unverified');
  await assert.rejects(readGoalReport(input, evidence), /变化/);
  await assert.rejects(saveGoalReport(write), /变化/);
  assert.equal(await readFile(join(root, evidence.ref), 'utf8'), 'unverified');
  const other = join(base, 'second');
  await mkdir(other);
  await symlink(root, join(other, '.lightmao'), 'junction');
  assert.equal((await saveGoalReport({ ...write, root: other })).goalReport, 'local');
  await assert.rejects(saveGoalReport({ ...write, authorize: async () => { throw Error('revoked'); } }), /revoked/);
});
