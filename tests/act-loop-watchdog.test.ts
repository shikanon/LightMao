import assert from 'node:assert/strict';
import test from 'node:test';
import {
  actLoopCheckInterval,
  actLoopObservation,
  ActLoopWatchdog,
} from '../apps/agent/act-loop-watchdog.ts';

function filePage(offset = 0, version = 'a', args: unknown = { path: 'src/Game.gd' }) {
  return actLoopObservation(
    'read_file',
    args,
    {
      content: [{ type: 'text', text: 'observed scene bytes' }],
      details: {
        inspection: {
          path: 'src/Game.gd',
          fileSha256: version.repeat(64),
          offset,
          end: offset + 10,
          totalChars: 500,
        },
      },
    },
    false,
  );
}

test('12 and 30 are not ceilings for genuinely new source pages', () => {
  const watchdog = new ActLoopWatchdog(actLoopCheckInterval());
  for (let turn = 1; turn <= 75; turn++) {
    const result = watchdog.finishTurn([filePage(turn * 5)]);
    if (turn % 30 === 0) {
      assert.equal(result?.decision, 'continue');
      assert.equal(result.turn, turn);
      assert.equal(result.consecutiveRepeatedTurns, 0);
    } else assert.equal(result, undefined);
  }
});

test('repeating the same two observations in a cycle is stopped only at a checkpoint', () => {
  const watchdog = new ActLoopWatchdog(30);
  for (let turn = 1; turn < 30; turn++)
    assert.equal(watchdog.finishTurn([filePage((turn % 2) * 10)]), undefined);
  const result = watchdog.finishTurn([filePage()]);
  assert.deepEqual(result, {
    turn: 30,
    interval: 30,
    decision: 'stop',
    consecutiveRepeatedTurns: 28,
    requiredRepeatedTurns: 10,
    repeatedTools: ['read_file'],
  });
});

test('changed source, unclassified effects, and a natural final reply break the streak', () => {
  const waiting = actLoopObservation(
    'get_media_job',
    { jobId: 'old' },
    { content: [{ type: 'text', text: 'running' }] },
    false,
  );
  assert.equal(waiting, undefined);
  for (const last of [[filePage(0, 'b')], [filePage(), waiting], []]) {
    const watchdog = new ActLoopWatchdog(30);
    for (let turn = 1; turn < 30; turn++) watchdog.finishTurn([filePage()]);
    const result = watchdog.finishTurn(last);
    assert.equal(result?.decision, 'continue');
    assert.equal(result.consecutiveRepeatedTurns, 0);
  }
});

test('the configurable interval measures completed turns, not calls within a batch', () => {
  const interval = actLoopCheckInterval('6');
  assert.equal(interval, 6);
  assert.throws(() => actLoopCheckInterval('30.5'), /LIGHTMAO_ACT_LOOP_CHECK_INTERVAL/);
  assert.throws(() => actLoopCheckInterval('0'), /LIGHTMAO_ACT_LOOP_CHECK_INTERVAL/);
  const watchdog = new ActLoopWatchdog(interval);
  for (let i = 0; i < 5; i++)
    assert.equal(watchdog.finishTurn([filePage(), filePage()]), undefined);
  assert.equal(watchdog.finishTurn([filePage()])?.decision, 'stop');
});

test('archive wrappers and page parameters do not turn identical native bytes into progress', () => {
  const archive = (ref: string, hash: string) =>
    actLoopObservation(
      'read_tool_result',
      { ref, view: 'result', limit: 1000 },
      {
        content: [{ type: 'text', text: `new envelope ${ref}` }],
        details: {
          inspection: { origin: 'tool-archive', fileSha256: hash.repeat(64), offset: 0, end: 10 },
        },
      },
      false,
    );
  assert.deepEqual(archive('first', 'a'), archive('second', 'a'));
  assert.notDeepEqual(archive('first', 'a'), archive('second', 'b'));
  assert.deepEqual(filePage(0), filePage(0, 'a', { path: './src/Game.gd', limit: 100 }));
  assert.notDeepEqual(filePage(0), filePage(10));
});

test('read failures repeat on identical evidence while arbitrary tool failures are unknown', () => {
  const failedRead = (path: string) =>
    actLoopObservation(
      'list_files',
      { path },
      { content: [{ type: 'text', text: 'directory missing' }] },
      true,
    );
  assert.deepEqual(failedRead('lost'), failedRead('lost'));
  assert.notDeepEqual(failedRead('lost'), failedRead('other'));
  assert.equal(
    actLoopObservation(
      'edit_file',
      {},
      { content: [{ type: 'text', text: 'outcome unknown' }] },
      true,
    ),
    undefined,
  );
});
