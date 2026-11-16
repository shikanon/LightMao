import test from 'node:test';
import assert from 'node:assert/strict';
import { playtestDeclaredStartup, playtestStartupContext } from '../apps/agent/playtest-startup-context.ts';
import { playtestRuntimeSummary } from '../apps/agent/playtests.ts';
import { summarizeToolOutput, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';
import type { PlaytestJob } from '../packages/shared/types.ts';

const source = 'a'.repeat(64), other = 'b'.repeat(64);
const bootError = 'Failed to fetch dynamically imported module: http://127.0.0.1:1234/src/角色.js';
function job(): PlaytestJob {
  return {
    id: 'fixture', projectId: 'project', sessionId: 'session', previewId: 'preview',
    sourceSha256: source, rendering: 'browser-window', status: 'failed', goal: 'fixture',
    startedAt: '2026-11-15T00:00:00.000Z', endedAt: '2026-11-15T00:00:02.000Z',
    steps: 2, inputActions: 1, requestId: 'request', requestIds: [], assertions: [],
    lastObservedState: { bootReady: false },
    resourceLoads: { sourceSha256: source, observedFrom: '2026-11-15T00:00:00.000Z',
      observedUntil: '2026-11-15T00:00:02.000Z', coverage: 'partial',
      totalRequests: 4, pendingRequests: 1, omittedRequests: 0,
      entries: [{ path: 'index.html', httpStatus: 200, requests: 1, sha256: source, bytes: 10 },
        { path: 'src/角色.js', httpStatus: 404, requests: 1 },
        { path: 'src/角色.js', httpStatus: null, requests: 1 }],
      mediaWithoutObservedRequest: { count: 0, examples: [] } },
    runtimeDiagnostics: { version: 'browser-runtime-v1', observedAt: '2026-11-15T00:00:01.000Z',
      sourceSha256: source, observationId: 'original-observation', step: 1,
      browser: { provenance: 'browser-direct-observation', images: [], canvases: [], videos: [],
        timing: { pageTimeMs: 1000, observerRafTicks: 50, stateSampleCount: 2 }, truncated: false },
      gameDeclared: { provenance: 'game-declared-untrusted', status: 'available', data: { bootError, passed: true } },
      findings: [] },
  } as PlaytestJob;
}
const displayed = (lines: string[], prefix: string) => lines.filter(line => line.startsWith(prefix))
  .map(line => JSON.parse(line.slice(prefix.length)));

test('startup clue preserves original Unicode, observation identity and independent response scope', () => {
  const j = job(), raw = JSON.stringify(j), summary = playtestRuntimeSummary(j);
  assert.deepEqual(summary.declaredStartup, { sourceSha256: source, observationId: 'original-observation',
    observedAt: '2026-11-15T00:00:01.000Z', provenance: 'game-declared-untrusted', acceptance: false, bootError });
  const lines = playtestStartupContext(summary, 1580);
  assert.deepEqual(displayed(lines, '资源失败 '), j.resourceLoads!.entries.slice(1));
  assert.deepEqual(displayed(lines, '启动自报 '), [{ provenance: 'game-declared-untrusted', acceptance: false, bootError }]);
  assert(lines.join('\n').includes('HTTP partial'));
  assert(lines.join('\n').includes('不证明解码、显示或播放'));
  assert(!lines.join('\n').includes('passed'));
  assert.equal(JSON.stringify(j), raw);
});

test('empty, oversized, non-string, structurally invalid and wrong-source declarations never become startup clues', () => {
  for (const value of ['', ' \t ', 'x'.repeat(301), true, { text: bootError }, [bootError], null]) {
    const j = job(); j.runtimeDiagnostics!.gameDeclared.data!.bootError = value;
    assert.equal(playtestDeclaredStartup(j), undefined);
  }
  for (const mutate of [
    (j: any) => j.runtimeDiagnostics.sourceSha256 = other,
    (j: any) => j.runtimeDiagnostics.gameDeclared.provenance = 'browser-direct-observation',
    (j: any) => j.runtimeDiagnostics.gameDeclared.status = 'invalid',
    (j: any) => j.runtimeDiagnostics.gameDeclared.data.nested = { data: 'x'.repeat(301) },
    (j: any) => j.runtimeDiagnostics.observedAt = 'invalid',
    (j: any) => j.runtimeDiagnostics.observationId = '',
  ]) {
    const j = job(); mutate(j);
    assert.equal(playtestDeclaredStartup(j), undefined);
    assert.equal(playtestRuntimeSummary(j).declaredStartup, undefined);
  }
});

test('malformed supplied startup does not silently fall back to raw declarations', () => {
  const j = job() as any;
  for (const mutate of [
    (s: any) => s.sourceSha256 = other, (s: any) => s.provenance = 'host-rpc-boundary',
    (s: any) => s.acceptance = true, (s: any) => s.extra = 'forged',
  ]) {
    const clue = playtestDeclaredStartup(j)!; mutate(clue);
    const lines = playtestStartupContext({ ...j, declaredStartup: clue,
      resourceLoads: playtestRuntimeSummary(j).resourceLoads }, 1580);
    assert.deepEqual(displayed(lines, '启动自报 '), []);
  }
});

test('HTTP rows require matching source, bounded local path and actual non-200 status', () => {
  for (const mutate of [
    (s: any) => s.sourceSha256 = other, (s: any) => s.failures[0].path = '../escape.js',
    (s: any) => s.failures[0].path = 'x'.repeat(401),
    (s: any) => s.failures[0].httpStatus = 200, (s: any) => s.failures[0].httpStatus = '404',
    (s: any) => s.failures[0].requests = 0, (s: any) => s.failedPaths = 0,
  ]) {
    const summary = playtestRuntimeSummary(job()); mutate(summary.resourceLoads);
    assert.deepEqual(displayed(playtestStartupContext(summary, 1580), '资源失败 '), []);
  }
  for (const coverage of ['observed', 'partial', 'unavailable'] as const) {
    const summary = playtestRuntimeSummary(job()); summary.resourceLoads!.coverage = coverage;
    const lines = playtestStartupContext(summary, 1580);
    assert.equal(displayed(lines, '资源失败 ').length, 2);
    assert(lines.join('\n').includes('HTTP ' + coverage));
    assert(lines.join('\n').includes('失败路径共1个'));
  }
});

test('all budgets retain only whole rows and whole escaped bootError, including controls', () => {
  const j = job(); j.runtimeDiagnostics!.gameDeclared.data!.bootError = ('\n"\t角色').repeat(50);
  j.resourceLoads!.entries[1].path = 'src/' + '角色'.repeat(160) + '.js';
  const summary = playtestRuntimeSummary(j), error = j.runtimeDiagnostics!.gameDeclared.data!.bootError;
  for (let limit = 1; limit <= 2000; limit++) {
    const lines = playtestStartupContext(summary, limit);
    assert(lines.join('\n').length <= limit, 'original character budget ' + limit);
    for (const row of displayed(lines, '资源失败 ')) assert(j.resourceLoads!.entries.some(original =>
      JSON.stringify(original) === JSON.stringify(row)));
    for (const boot of displayed(lines, '启动自报 ')) assert.equal(boot.bootError, error);
    assert(lines.every(line => !line.includes('…')));
  }
  assert.deepEqual(playtestStartupContext(summary, NaN), []);
  assert.deepEqual(playtestStartupContext(summary, 0), []);
  assert.deepEqual(playtestStartupContext(summary, 1.5), []);
});

test('bounded failure projection reports archived scope and prioritizes startup before later details', () => {
  const j = job();
  j.resourceLoads!.entries.push(...Array.from({ length: 10 }, (_, i) => ({
    path: `src/模块${i}-${'a'.repeat(50)}.js`, requests: 1, httpStatus: 404,
  })));
  const summary = playtestRuntimeSummary(j), lines = playtestStartupContext(summary, 780);
  const shown = displayed(lines, '资源失败 ');
  assert(shown.length >= 1 && shown.length < 6);
  assert.equal(displayed(lines, '启动自报 ').length, 1);
  assert(lines.join('\n').includes(`显示${shown.length}/6条摘要失败响应，失败路径共11个`));
  summary.assertions = Array.from({ length: 12 }, (_, i) => ({
    field: 'counter' + i, op: 'eq' as const, value: 1, passed: false, observed: 0,
  }));
  const output = summarizeToolOutput('run_browser_playtest', JSON.stringify({
    ...j, runtimeSummary: summary, logRef: j.id,
  }), true);
  assert(output.length <= TOOL_CONTEXT_LIMITS.result - 220);
  assert(output.includes('资源失败 ') && output.includes('启动自报 '));
  assert(output.indexOf('资源失败 ') < output.indexOf('断言：'));
});
