import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { newVerificationRun } from '../../scripts/verification-output.mjs';
import {
  deliver,
  gradeArtifact,
  prepareTask,
  scenarios,
  scriptedAction,
} from './memory-task-cases.mjs';

const read = async (file) => JSON.parse(await readFile(file, 'utf8'));

test('blind packets reproduce only the task inputs and reject mismatches', async () => {
  const base = await newVerificationRun('memory-tasks-check');
  const run = (...args) =>
    execFileSync(process.execPath, ['--import', 'tsx', 'evals/agent/memory-tasks.mjs', ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, LIGHTMAO_VERIFICATION_ROOT: base },
    })
      .trim()
      .split('\n')
      .at(-1);
  const prepared = run('--prepare');
  const args = ['--replay', prepared];
  const ids = new Set();
  for (const dir of ['x', 'y']) {
    const { tasks } = await read(join(prepared, dir, 'prompts.json'));
    assert.equal(tasks.length, scenarios.length);
    const answers = {};
    for (const { id, ...task } of tasks) {
      assert(!ids.has(id));
      ids.add(id);
      assert.deepEqual(Object.keys(task).sort(), ['files', 'memory', 'output', 'request']);
      assert(!JSON.stringify(task).includes(base));
      answers[id] = scriptedAction(task);
    }
    const file = join(prepared, dir, 'answers.json');
    await writeFile(file, JSON.stringify(answers));
    args.push('--answers', file);
  }
  assert.throws(() => run(...args.slice(0, -2)), /missing answer id/u);
  assert.throws(() => run(...args, ...args.slice(-2)), /duplicate answer id/u);
  const report = await read(join(run(...args), 'metrics.json'));
  assert.equal(report.mode, 'replay');
  assert.equal(report.requestsSentByRunner, 0);
  assert.equal(report.billing, null);
  assert.equal(report.results.length, ids.size);
  assert(report.results.every((row) => ids.has(row.id)));
  for (const arm of [
    'goal',
    'reviewed',
    'topic',
    'rollback',
    'branch',
    'restored',
    'new',
    'parent',
  ]) {
    assert(report.results.find((row) => row.arm === arm).delivered, arm);
  }
  const file = join(prepared, 'x', 'prompts.json');
  const packet = await read(file);
  packet.tasks[0].request = 'changed';
  await writeFile(file, JSON.stringify(packet));
  assert.throws(() => run(...args), /modified blind packet/u);
});

test('host rejects unsafe actions and grades stale, tampered and out-of-scope artifacts', async () => {
  const base = await newVerificationRun('memory-grading-check');
  const code = await prepareTask(join(base, 'code'), 'code', 'rollback');
  const bad = await deliver(code, 'code', 'rollback', { size: '32; throw Error()' });
  assert.equal(bad.status, 'invalid');
  assert(!bad.delivered);
  const old = await deliver(code, 'code', 'rollback', { size: 100 });
  assert(old.adoptedOldValue && !old.delivered);
  await writeFile(join(code.root, 'chunks.mjs'), 'throw Error()');
  assert(!(await gradeArtifact(code.root, 'code', 'rollback')).delivered);
  const single = await prepareTask(join(base, 'unconfirmed'), 'fallback', 'unaltered');
  const guess = await deliver(single, 'fallback', 'unaltered', { source: 'snapshot' });
  assert(guess.delivered && !guess.supported);
  const branch = await prepareTask(join(base, 'fork'), 'fork', 'branch');
  const leak = await deliver(branch, 'fork', 'branch', { format: 'JSON' });
  assert(leak.wrongScope && !leak.delivered);
});
