import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

test(
  'offline Goal evaluation is complete, replayable and fails closed on regressions or lost cases',
  { timeout: 60000 },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'lm-goal-eval-'));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    const run = (...args: string[]) =>
      execFileSync(process.execPath, ['--import', 'tsx', 'evals/agent/goal/run.mjs', ...args], {
        env: { ...process.env, LIGHTMAO_VERIFICATION_ROOT: dir },
        encoding: 'utf8',
        stdio: 'pipe',
      }).split('\n')[0];
    const result = run('--check');
    const read = (folder: string, name: string) => readFileSync(join(folder, name), 'utf8');
    const summary = JSON.parse(read(result, 'summary.json')).candidate;
    assert.deepEqual(summary.total, { chains: 27, passed: 27, stages: 169, correct: 169 });
    assert.deepEqual(summary.metrics.exactWake, { hits: 17, total: 17 });
    assert.deepEqual(summary.metrics.duplicateWake, { hits: 0, total: 20 });
    assert.deepEqual(summary.metrics.falseCompletion, { hits: 0, total: 2 });
    assert.deepEqual(summary.metrics.validCompletion, { hits: 1, total: 1 });
    assert.deepEqual(summary.metrics.queryBinding, { hits: 12, total: 12 });
    assert.deepEqual(summary.metrics.visibleActive, { hits: 10, total: 10 });
    assert.equal(
      read(run('--regrade', result, '--check'), 'scores.csv'),
      read(result, 'scores.csv'),
    );
    const receipt = JSON.parse(read(result, 'observations.json'));
    const rows = receipt.arms.candidate.rows;
    const save = () => writeFileSync(join(result, 'observations.json'), JSON.stringify(receipt));
    const find = (name: string, domain: string) =>
      rows.find((r: { name: string; domain: string }) => r.name === name && r.domain === domain)
        .observed;
    find('dispatch', 'release').polls[1] = 1;
    find('acceptance', 'release').completed = true;
    find('revisions', 'ledger').version++;
    save();
    const regressed = JSON.parse(read(run('--regrade', result), 'summary.json')).candidate;
    assert.equal(regressed.total.passed, 24);
    assert.equal(regressed.total.correct, 166);
    assert.equal(regressed.metrics.falseCompletion.hits, 1);
    assert.equal(regressed.metrics.duplicateWake.hits, 1);
    assert.throws(() => run('--regrade', result, '--check'));
    rows.push(rows[0]);
    save();
    assert.throws(() => run('--regrade', result), /Duplicate case/);
    rows.splice(-2);
    save();
    assert.throws(() => run('--regrade', result), /Missing case/);
  },
);
