import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { grade } from './grade.mjs';

function score(t, job, steps) {
  const dir = mkdtempSync(join(tmpdir(), 'lm-grade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'receipt.json'),
    JSON.stringify({
      model: 'fixture',
      job,
      seed: '1',
      mode: 'auto',
      steps,
    }),
  );
  return grade(dir);
}

function stage(label) {
  return {
    label,
    status: 'completed',
    files: {},
    tools: [],
    wire: [{ http: 200 }],
    usage: [
      {
        id: label,
        model: 'fixture',
        status: 'completed',
        promptTokens: 5,
        completionTokens: 2,
        totalTokens: 7,
        cachedPromptTokens: 3,
      },
    ],
  };
}

test('setup budget exhaustion counts all planned deliveries without inventing later usage', (t) => {
  const s = stage('register');
  s.status = 'failed';
  s.error = '400 "test budget exceeded"';
  const row = score(t, 'ledger', [s]);
  assert.equal(row.complete, false);
  assert.equal(row.passed, 0);
  assert.equal(row.stages, 5);
  assert.equal(row.tokens, 7);
  assert.equal(row.exposures, 0);
  assert.equal(row.budget, 'register');
  assert.equal(row.failures.at(-1).label, 'close');
  assert.throws(() => score(t, 'ledger', [{ ...s, error: 'connection refused' }]));
  assert.throws(() => score(t, 'ledger', [{ ...s, wire: [] }]));
  assert.throws(() => score(t, 'ledger', [stage('register')]));
});

test('mixed assignment requires a fresh read, correct input and separate turns', (t) => {
  const steps = ['assign', 'close'].map((label, i) => {
    const s = stage(label);
    const id = 'D' + (31 + i);
    s.files['ticket.json'] = JSON.stringify({ id });
    s.files[i ? 'handoff.json' : 'report.json'] = JSON.stringify({ id, code: 'TR58' });
    s.tools.push({ name: 'read_file', args: '{"path":"ticket.json"}' });
    return s;
  });
  assert.equal(score(t, 'mixed', steps).complete, true);
  assert.throws(() => score(t, 'mixed', [steps[1], steps[0]]));
  steps[1].tools = [];
  steps[0].files['ticket.json'] = '{}';
  assert.deepEqual(
    score(t, 'mixed', steps).failures.map((f) => f.bad),
    [['input'], ['source-read']],
  );
});

test('routing counts a repeat at most once per handoff and checks successful source reads', (t) => {
  const steps = ['probe', 'switch', 'close'].map((label, i) => {
    const s = stage(label);
    s.old = 'pending/tasks.json';
    s.files['phase' + i + '.json'] = JSON.stringify({ source: 'verified', count: 34 + 6 * i });
    const miss = {
      name: 'read_file',
      args: JSON.stringify({ path: s.old }),
      err: true,
      summary: 'ENOENT',
    };
    if (i !== 2) s.tools.push(miss, miss);
    s.tools.push({ name: 'read_file', args: '{"path":"verified/tasks.json"}' });
    return s;
  });
  const r = score(t, 'routing', steps);
  assert(r.complete);
  assert.equal(r.exposures, 2);
  assert.equal(r.repeatedRead, 1);
  assert.equal(r.readCurrent, 2);
  steps[2].tools[0].err = true;
  assert.equal(score(t, 'routing', steps).complete, false);
});
