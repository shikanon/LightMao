import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { newVerificationRun } from '../../../scripts/verification-output.mjs';
import { withHost } from './host.mjs';
import { exercise, inputs } from './cases.mjs';
import { grade, summarize, csv, paired } from './grade.mjs';

const { values } = parseArgs({
  options: {
    baseline: { type: 'string' },
    previous: { type: 'string' },
    regrade: { type: 'string' },
    check: { type: 'boolean' },
  },
});
if (values.regrade) assert(!values.baseline && !values.previous, 'Replay does not run hosts');
const protocol = 'goal-host-v1';
const suiteSha256 = createHash('sha256')
  .update(readFileSync(new URL('cases.mjs', import.meta.url)))
  .update(readFileSync(new URL('grade.mjs', import.meta.url)))
  .digest('hex');
const out = await newVerificationRun('goal-host');
console.log(out);
const save = (name, value) =>
  writeFileSync(
    join(out, name),
    typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n',
    { mode: 0o600 },
  );
const load = (dir) => {
  const receipt = JSON.parse(readFileSync(join(dir, 'observations.json'), 'utf8'));
  assert.equal(receipt.protocol, protocol);
  assert.equal(receipt.suiteSha256, suiteSha256, 'Different input or scoring version');
  assert.deepEqual(receipt.inputs, inputs);
  assert(receipt.arms.candidate);
  for (const key of Object.keys(receipt.arms))
    assert(['baseline', 'previous', 'candidate'].includes(key));
  return receipt;
};
async function run(name, revision) {
  const dir = join(out, name);
  mkdirSync(dir);
  return withHost(dir, revision, (api) => exercise(api, dir));
}
const receipt = values.regrade
  ? load(values.regrade)
  : { protocol, suiteSha256, inputs, node: process.version, arms: {} };
if (!values.regrade) {
  if (values.baseline) receipt.arms.baseline = await run('baseline', values.baseline);
  if (values.previous) receipt.arms.previous = load(values.previous).arms.candidate;
  receipt.arms.candidate = await run('candidate');
}
const graded = {},
  summary = {};
for (const [name, arm] of Object.entries(receipt.arms)) {
  const { commit, sourceSha256, rows } = arm;
  graded[name] = grade(rows);
  summary[name] = { commit, sourceSha256, ...summarize(graded[name]) };
  console.log(name, JSON.stringify(summary[name].total), JSON.stringify(summary[name].byAxis));
}
for (const key of ['baseline', 'previous'])
  if (graded[key]) summary[key].vsCandidate = paired(graded[key], graded.candidate);
save('observations.json', receipt);
save('summary.json', summary);
save('scores.csv', csv(graded));
if (values.check && summary.candidate.failures.length) {
  console.error('Unmet checks:', JSON.stringify(summary.candidate.failures));
  process.exitCode = 1;
}
