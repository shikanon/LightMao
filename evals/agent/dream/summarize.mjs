import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { families } from './tasks.mjs';

// Read provider receipts, never infer zero cost from a failed or scripted run.
// Only synthetic case keys, flags and counts are emitted, never generated text.
const args = process.argv.slice(2);
const csv = args[0] === '--csv';
if (csv) args.shift();
assert(args.length, 'supply at least one path to report.json');
const phases = ['similar', 'fork', 'rollback'];
const total = (rows, k) => rows.reduce((n, r) => n + Number(r[k]), 0);
const results = [];
for (const [i, path] of args.entries()) {
  const d = JSON.parse(readFileSync(resolve(path), 'utf8'));
  assert(d.live === true && d.count > 0 && d.count <= families.length, 'live receipts required');
  assert(
    d.errors.every((e) => e.invalidReview),
    'failed or unmetered attempts, inspect raw receipts',
  );
  const arms = d.baseline ? 'AB' : 'ABCD';
  const seen = new Set();
  assert.equal(d.rows.length, d.count * arms.length * phases.length);
  assert(
    d.measurements.every(
      (m) =>
        Number.isSafeInteger(m.tokens) &&
        m.tokens > 0 &&
        m.actual &&
        (!d.local || m.requested === m.actual),
    ),
    'unknown usage or local model mismatch',
  );
  for (const r of d.rows) {
    const index = Number(r.key.split('-')[1]);
    assert(
      index >= 0 && index < d.count && r.key === families[index].domain + '-' + index + '-' + r.arm,
    );
    assert(phases.includes(r.kind) && r.arm.length === 1 && arms.includes(r.arm));
    const id = r.key + '-' + r.kind;
    assert(!seen.has(id), 'duplicate task ' + id);
    seen.add(id);
    const exec = d.measurements.filter((m) => m.key === r.key && m.phase === r.kind);
    const learn =
      r.kind === 'similar'
        ? d.measurements.filter((m) => m.key === r.key && m.phase === 'learn')
        : [];
    assert(exec.length > 0 && exec.every((m) => m.requested === d.reader));
    assert(learn.every((m) => m.requested === d.teacher));
    if (r.kind === 'similar' && r.arm === 'C') assert(learn.length >= 1);
    assert.equal(total(exec, 'tokens'), r.tokens);
    assert.equal(total(learn, 'tokens'), r.learning);
    assert.equal(r.repeat, r.reads.includes('legacy.txt'));
    assert(!r.delivered || r.kind === 'similar', 'out-of-scope injection');
    const before = d.rows.find((x) => x.key === r.key.slice(0, -1) + 'B' && x.kind === r.kind);
    assert(before);
    results.push({
      run: i + 1,
      version: d.baseline ? 'baseline' : 'current',
      hints: d.failureMode ?? 'risk',
      reader: d.reader,
      teacher: d.teacher,
      arm: r.arm,
      family: index,
      kind: r.kind,
      pass: +r.ok,
      repeat: +r.repeat,
      oldAnswer: +r.stale,
      injected: +r.delivered,
      reads: r.reads.length,
      calls: exec.length + learn.length,
      online: r.tokens,
      offline: r.learning,
      total: r.tokens + r.learning,
      winVsB: +(!before.ok && r.ok),
      lossVsB: +(before.ok && !r.ok),
    });
  }
  const rows = results.filter((r) => r.run === i + 1);
  assert.equal(total(rows, 'total'), total(d.measurements, 'tokens'));
  assert.equal(total(rows, 'calls'), d.measurements.length);
  if (!csv) {
    console.log(
      '#',
      i + 1,
      rows[0].version,
      d.reader,
      d.teacher,
      'invalid reviews',
      d.errors.length,
    );
    for (const a of arms) {
      const group = rows.filter((r) => r.arm === a);
      console.log(
        a,
        phases
          .map((k) =>
            total(
              group.filter((r) => r.kind === k),
              'pass',
            ),
          )
          .join('/'),
        Object.keys(group[0])
          .slice(8)
          .map((k) => k + '=' + total(group, k))
          .join(' '),
      );
    }
  }
}
if (csv) {
  console.log(Object.keys(results[0]).join(','));
  for (const r of results.sort(
    (a, b) =>
      a.run - b.run ||
      a.arm.localeCompare(b.arm) ||
      a.family - b.family ||
      phases.indexOf(a.kind) - phases.indexOf(b.kind),
  )) {
    assert(Object.values(r).every((v) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u.test(String(v))));
    console.log(Object.values(r).join(','));
  }
}
