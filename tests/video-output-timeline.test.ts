import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePerceptionOutput } from '../apps/api/perception.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';

test('only an explicit video time basis authorizes offset mapping; a relative legacy reply or ambiguous out-of-range times fail', () => {
  const job = { purpose: 'vision', inputManifest: [{ id: 'reference-video', kind: 'video',
    seconds: 8, durationSeconds: 6 }] } as PerceptionJob;
  const output = (timeBasis?: string, startSeconds = 1.4, endSeconds = 2.4) => JSON.stringify({
    summary: 'Bounded observed skill cut-in', observations: [{ evidenceId: 'reference-video',
      text: 'A large character cut-in and diagonal beam are visible.', confidence: 0.8,
      startSeconds, endSeconds, ...(timeBasis ? { timeBasis } : {}) }],
    unknowns: ['Only submitted video; sound and exact unsampled frames remain unknown.'],
  });
  assert.throws(() => validatePerceptionOutput(job, output()), /视频时间超出/);
  const relative = validatePerceptionOutput(job, output('clip-relative'));
  assert.equal(relative.result.observations[0].startSeconds, 9.4);
  assert.equal(relative.result.observations[0].endSeconds, 10.4);
  assert.equal(relative.result.observations[0].timeBasis, 'source-absolute');
  assert(relative.normalizationNotes?.some((note) => note.includes('explicit clip-relative')));
  const absolute = validatePerceptionOutput(job, output('source-absolute', 9.4, 10.4));
  assert.equal(absolute.result.observations[0].startSeconds, 9.4);
  assert.throws(() => validatePerceptionOutput(job, output('clip-relative', 0, 6.1)), /视频时间超出/);
  assert.throws(() => validatePerceptionOutput(job, output('source-absolute', 9, 8)), /倒置/);
  const audio = { purpose: 'audio', inputManifest: [{ id: 'reference-video', kind: 'audio',
    seconds: 8, durationSeconds: 6 }] } as PerceptionJob;
  assert.throws(() => validatePerceptionOutput(audio, output('clip-relative')), /视频时间基准/);
});
