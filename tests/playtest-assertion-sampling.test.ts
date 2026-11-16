import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recordPlaytestAssertionSamples, playtestAssertionSamplingContext,
} from '../apps/agent/playtest-assertion-sampling.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
const source = 'a'.repeat(64);
const timestamp = (index: number) => new Date(Date.UTC(2026, 10, 12, 20, 0, index)).toISOString();
const job = () => ({
  sourceSha256: source, steps: 0,
  assertions: [{ field: 'timer', op: 'lte', value: 100, timing: 'ever' }] as any[],
});
const observe = (current: ReturnType<typeof job>, index: number, value: unknown, phase = 'battle') => {
  current.steps = index;
  recordPlaytestAssertionSamples(current, {
    id: `observation-${index}`, gameState: { timer: value, phase },
  }, timestamp(index));
};

test('a temporal failure can show a declining counter and later reset without changing its result', () => {
  const current = job();
  observe(current, 0, 119, 'lineup');
  observe(current, 1, 114);
  observe(current, 2, 102);
  observe(current, 3, 102, 'victory');
  observe(current, 4, 119, 'lineup');
  Object.assign(current.assertions[0], { passed: false, observed: 119 });
  const sampling = current.assertions[0].sampledObservations;
  assert.equal(sampling.min.value, 102);
  assert.equal(sampling.min.phase, 'battle');
  assert.equal(sampling.last.value, 119);
  assert.equal(sampling.last.phase, 'lineup');
  const summary = summarizeToolOutput('run_browser_playtest', JSON.stringify({
    id: 'temporal-failure', status: 'failed', runtimeSummary: current,
    log: 'Detailed native trace remains in the archive. '.repeat(60),
  }), true);
  assert(summary.includes('"min":[102,'));
  assert(summary.includes('"last":[119,"lineup"'));
  assert(summary.includes('grantsAcceptance":false'));
  assert(summary.includes('不得改已确认的游戏行为去迎合测试'));
  assert(summary.length <= 1580);
  assert.equal(current.assertions[0].passed, false);
  assert.equal(current.assertions[0].observed, 119);
});

test('sampling preserves passing evidence and distinguishes missing, numeric and unsupported values', () => {
  const current = job();
  Object.assign(current.assertions[0], { passed: true, observed: 99, evidence: { id: 'original-evidence' } });
  for (const [index, value] of [undefined, 114, 102, 119, NaN, '119', { hidden: 1 }].entries())
    observe(current, index, value);
  const assertion = current.assertions[0], sampling = assertion.sampledObservations;
  assert.equal(assertion.passed, true);
  assert.equal(assertion.observed, 99);
  assert.deepEqual(assertion.evidence, { id: 'original-evidence' });
  assert.equal(sampling.samples, 7);
  assert.equal(sampling.missingSamples, 1);
  assert.equal(sampling.numericSamples, 3);
  assert.equal(sampling.unavailableValueSamples, 2);
  assert.equal(sampling.min.value, 102);
  assert.equal(sampling.max.value, 119);
  assert.equal(playtestAssertionSamplingContext(current).length, 0);
});

test('duplicates, changed sources, and malformed persisted ranges cannot overwrite original samples', () => {
  const current = job();
  observe(current, 0, 119);
  const saved = JSON.stringify(current.assertions[0].sampledObservations);
  observe(current, 0, 100);
  assert.equal(JSON.stringify(current.assertions[0].sampledObservations), saved);
  current.sourceSha256 = 'b'.repeat(64);
  observe(current, 1, 90);
  assert.equal(JSON.stringify(current.assertions[0].sampledObservations), saved);
  Object.assign(current.assertions[0], { passed: false });
  assert.equal(playtestAssertionSamplingContext(current).length, 0);
  current.sourceSha256 = source;
  current.assertions[0].sampledObservations.min.value = 200;
  const malformed = JSON.stringify(current.assertions[0].sampledObservations);
  observe(current, 2, 80);
  assert.equal(JSON.stringify(current.assertions[0].sampledObservations), malformed);
  assert.equal(playtestAssertionSamplingContext(current).length, 0);
});

test('old results have no invented range and prototype state cannot supply samples', () => {
  assert.equal(playtestAssertionSamplingContext({
    sourceSha256: source, assertions: [{ field: 'timer', passed: false, observed: 119 }],
  }).length, 0);
  const current = job();
  recordPlaytestAssertionSamples(current, {
    id: 'native-observation', gameState: Object.create({ timer: 1 }),
  }, timestamp(0));
  assert.equal(current.assertions[0].sampledObservations.first.missing, true);
});

test('statistics and model feedback stay bounded and omitted details remain explicit', () => {
  const current = job();
  for (let index = 0; index < 5000; index++) observe(current, index, index % 120);
  const sampling = current.assertions[0].sampledObservations;
  assert.equal(sampling.samples, 5000);
  assert.equal(sampling.min.value, 0);
  assert.equal(sampling.max.value, 119);
  assert(JSON.stringify(sampling).length < 1600);
  current.assertions = Array.from({ length: 12 }, (_, index) => ({
    ...current.assertions[0], field: `counter${index}`, passed: false,
  }));
  const lines = playtestAssertionSamplingContext(current), coverage = JSON.parse(lines[0]);
  assert.equal(coverage.failedAssertions, 12);
  assert.equal(coverage.shownFailures + coverage.omittedSampleDetails, 12);
  assert(coverage.shownFailures > 0);
  assert(lines.join('\n').length <= 950);
  for (const line of lines.slice(0, -1)) assert.doesNotThrow(() => JSON.parse(line));
  assert(lines.at(-1)!.includes('仅覆盖实际采样点'));
});
