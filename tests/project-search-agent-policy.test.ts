import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
import { reviewCheckpoint } from '../apps/agent/long-horizon.ts';
import { SubagentProgressTracker, subagentToolNames } from '../apps/agent/collaboration-policy.ts';
import type { GoalRuntimeState } from '../packages/shared/long-horizon.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const pool = ['read_file', 'search_project', 'write_file'].map((name) => ({ name })) as AgentTool[];
test('source search is demand loaded for coding and readonly Plan, never grants a disabled plugin, and leaves ordinary chat small', async () => {
  const plain = capabilityLoader(pool, '检查完整历史', false);
  assert(!plain.select().some((tool) => tool.name === 'search_project'));
  for (const prompt of ['检查历史目标后继续，不写文件。', '保留会话，不修改原始工程。'])
    assert(
      !capabilityLoader(pool, prompt, false)
        .select()
        .some((tool) => tool.name === 'search_project'),
    );
  assert(
    capabilityLoader(pool, '不写文件，只读取项目源码定位函数', false)
      .select()
      .some((tool) => tool.name === 'search_project'),
  );
  for (const planning of [false, true]) {
    const names = capabilityLoader(pool, '分析这个游戏的代码和项目', planning)
      .select()
      .map((tool) => tool.name);
    assert(names.includes('search_project'));
    if (planning) assert(!names.includes('write_file'));
  }
  const loader = plain.select().find((tool) => tool.name === 'load_capabilities')!;
  await loader.execute('load-code', { groups: ['code'] }, new AbortController().signal);
  assert(plain.select().some((tool) => tool.name === 'search_project'));
  assert(
    !capabilityLoader(
      pool.filter((tool) => tool.name !== 'search_project'),
      '游戏代码',
      false,
    )
      .select()
      .some((tool) => tool.name === 'search_project'),
  );
  for (const kind of ['implementer', 'reviewer', 'tester'] as const)
    assert(
      subagentToolNames({
        id: kind,
        name: kind,
        kind,
        writePaths: [],
        responsibility: 'Inspect current code',
        deliveryContract: 'Report exact facts',
      }).includes('search_project'),
    );
});

function step(
  previous: GoalRuntimeState | undefined,
  index: number,
  query: string,
  range?: [number, number],
) {
  return reviewCheckpoint(
    previous,
    {
      phase: 'tool',
      sourceVersion: sha('same source'),
      environmentVersion: sha('same environment'),
      operation: {
        name: 'search_project',
        argsSha256: sha(query),
        resultSha256: sha(query + index),
        succeeded: true,
      },
      ...(range
        ? {
            inspection: {
              origin: 'project-file' as const,
              path: 'src/render.js',
              fileSha256: sha('file'),
              offset: range[0],
              end: range[1],
              totalChars: 31000,
            },
          }
        : {}),
    },
    {
      checkpointId: 'checkpoint-' + index,
      at: new Date(index * 1000).toISOString(),
      planRevision: 1,
      evidencePolicy: 'playtest',
    },
  );
}

test('actual source snippets count only their UTF16 ranges, not a full file, quality progress or completion evidence', () => {
  const first = step(undefined, 1, 'drawBoss', [1000, 1200]);
  assert.equal(first.readCoverage?.length, 1);
  assert.deepEqual(first.readCoverage![0].ranges, [[1000, 1200]]);
  assert.equal(first.readCoverage![0].totalChars, 31000);
  assert.equal(first.investigationProgress, 1);
  assert.equal(first.noProgressCheckpoints, 1);
  assert.equal(first.verifiedEvidence.length, 0);
  const overlap = step(first, 2, 'Boss', [1100, 1250]);
  assert.equal(overlap.investigationProgress, 2);
  assert.deepEqual(overlap.readCoverage![0].ranges, [[1000, 1250]]);
  assert.equal(overlap.noProgressCheckpoints, 2);
  const repeat = step(overlap, 3, 'another query spelling', [1000, 1250]);
  assert.equal(repeat.investigationProgress, 2);
  assert.equal(repeat.staleInvestigationCheckpoints, 1);
  assert.equal(repeat.noProgressCheckpoints, 3);
});

test('new query IDs or result wrappers without delivered source bytes cannot wash a stale search loop', () => {
  let current: GoalRuntimeState | undefined;
  for (let i = 0; i < 18; i++) current = step(current, i + 1, 'missing-' + i);
  assert.equal(current!.investigationProgress || 0, 0);
  assert.equal(current!.verifiedEvidence.length, 0);
  assert(current!.staleInvestigationCheckpoints! >= 16);
  assert.equal(current!.action, 'blocked');
});

const snapshot = (): EngineSnapshot => ({
  files: [{ path: 'src/render.js', sha256: sha('file'), bytes: 31000 }],
  totalBytes: 31000,
  sha256: sha('same source'),
  excluded: [],
  excludedCount: 0,
});
test('child search uses fresh actual ranges; repeated result variations do not create a deliverable or indefinite progress', () => {
  const tracker = new SubagentProgressTracker({ maxTurns: 4, checkpointEveryTurns: 4 }, snapshot());
  const result = {
    content: [{ type: 'text', text: 'Actual bounded snippet' }],
    details: {
      inspection: {
        origin: 'project-file',
        path: 'src/render.js',
        fileSha256: sha('file'),
        offset: 1000,
        end: 1200,
        totalChars: 31000,
      },
    },
  };
  tracker.recordToolResult('search_project', { query: 'drawBoss' }, result, false);
  assert.equal(tracker.checkpoint(4, snapshot()).shouldStop, false);
  let decision;
  for (let i = 2; i <= 5; i++) {
    tracker.recordToolResult('search_project', { query: 'variant-' + i }, result, false);
    decision = tracker.checkpoint(i * 4, snapshot());
  }
  assert.equal(decision!.shouldStop, true);
  assert.equal(decision!.reason, 'no_progress');
});
