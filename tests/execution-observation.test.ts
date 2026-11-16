import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { playtestExecution } from '../apps/agent/execution-observation.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import type { PlaytestJob } from '../packages/shared/types.ts';

function failed(): PlaytestJob {
  return {
    id: randomUUID(),
    projectId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    requestId: randomUUID(),
    status: 'failed',
    sourceSha256: 'a'.repeat(64),
    previewId: randomUUID(),
    goal: 'Reach the next wave with real inputs',
    startedAt: new Date().toISOString(),
    steps: 16,
    inputActions: 15,
    requestIds: [randomUUID()],
    lastObservedState: { phase: 'battle', wave: 3, enemies: [{ hp: 166 }], elapsed: 10.79 },
    assertions: [{ field: 'wave', op: 'gte', value: 4, observed: 3, passed: false }],
    error: '实际试玩未达到断言',
  };
}
test('repeating the same failed battle with new IDs, steps and clocks is the same execution; changed health or assertion observations are new evidence', () => {
  const a = failed(),
    b = failed();
  b.steps = 64;
  b.lastObservedState = { elapsed: 999, enemies: [{ hp: 166 }], wave: 3, phase: 'battle' };
  assert.equal(playtestExecution(a).signature, playtestExecution(b).signature);
  b.lastObservedState.enemies = [{ hp: 80 }];
  assert.notEqual(playtestExecution(a).signature, playtestExecution(b).signature);
  b.lastObservedState = a.lastObservedState;
  b.assertions[0].observed = 4;
  assert.notEqual(playtestExecution(a).signature, playtestExecution(b).signature);
});
test('large playtest results keep directly observed failed assertions and useful runtime findings in the main conversation', () => {
  const job = failed();
  const summary = summarizeToolOutput(
    'run_browser_playtest',
    JSON.stringify({
      id: job.id,
      error: job.error,
      runtimeSummary: {
        ...job,
        runtimeDiagnostics: {
          captureId: 'final',
          captureSha256: 'b'.repeat(64),
          findings: [{ code: 'image_overflow', naturalWidth: 512, parentWidth: 96 }],
        },
      },
      logs: 'unimportant '.repeat(8000),
    }),
    true,
  );
  assert.match(summary, /"observed": 3/);
  assert.match(summary, /"expected": 4/);
  assert.match(summary, /image_overflow/);
  assert.match(summary, /512/);
  assert.match(summary, /96/);
  assert.match(summary, /a{64}/);
  assert(summary.length <= 1580);
});
