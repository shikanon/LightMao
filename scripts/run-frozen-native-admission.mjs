import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';

// Fixed, local protocol fixtures and preflight-only recording invocations.
// This command never starts a paid case, resumes a case or raises its caps.
const { values } = parseArgs({ options: {
  'runtime-root': { type: 'string' }, 'runtime-sha256': { type: 'string' },
  output: { type: 'string' }, group: { type: 'string' },
} });
assert(values.output && values.group && values['runtime-root'] && values['runtime-sha256']);
const workspace = fileURLToPath(new URL('../', import.meta.url));
const runtime = await authenticateReferenceRuntime(values['runtime-root'], values['runtime-sha256']);
const output = resolve(values.output), group = values.group;
assert(['core-a', 'core-b', 'production', 'images', 'inboxes', 'stopped', 'interruption', 'diagnostics', 'packaged-child', 'preflight'].includes(group));
await mkdir(output, { recursive: true, mode: 0o700 });
const dir = join(output, group);
await mkdir(dir, { mode: 0o700 }); // Never overwrite a prior group or log.
const runs = [];
let completed = false;
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^LIGHTMAO_.*(?:NATIVE|STOPPED_SOURCE|SOURCE_INTERRUPTION|CONTROL|EXPECT_LOST|REFERENCE_RESUME|REFERENCE_SCORE_ONLY)/u.test(key)));
function selector(prefix) {
  return { ['LIGHTMAO_' + prefix + '_RUNTIME_ROOT']: runtime.root,
    ['LIGHTMAO_' + prefix + '_RUNTIME_SHA256']: runtime.sha256 };
}
function run(name, args, env = {}, expectedTests) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', ...args], {
    cwd: workspace, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...baseEnv, TMPDIR: '/tmp', ...env },
  });
  const text = result.stdout + result.stderr;
  const log = join(dir, name + '.log');
  return writeFile(log, text, { flag: 'wx', mode: 0o600 }).then(async () => {
    const evidence = text.split('\n').map(line => line.replace(/^# /u, ''))
      .filter(line => line.startsWith('{"evidence":')).map(line => JSON.parse(line).evidence);
    const record = { name, args, status: result.status, signal: result.signal, log, evidence,
      expectedTests, runtimeSha256: runtime.sha256, paidCalls: 0, validated: false };
    runs.push(record);
    process.stdout.write(text);
    assert.equal(result.status, 0, 'Native group failed; preserve logs and rerun only after diagnosing ' + name);
    if (expectedTests !== undefined) {
      assert.match(text, new RegExp('ℹ pass ' + expectedTests + '(?:\\r?\\n|$)', 'u'));
      assert.match(text, /ℹ fail 0(?:\r?\n|$)/u);
      assert.match(text, /ℹ skipped 0(?:\r?\n|$)/u);
    }
    record.validated = true;
  });
}
const testArgs = files => ['--test', '--test-concurrency=4', ...files.map(f => 'tests/' + f + '.test.ts')];
try {
  if (group === 'core-a') await run('core-a', testArgs([
    'subagent-creation-focus-native', 'packaged-module-surface-native', 'godot-integration-native',
    'media-submission-inbox-native',
  ]), { ...selector('CREATION_FOCUS_NATIVE'), ...selector('PACKAGED_SURFACE_NATIVE'),
    ...selector('GODOT_INTEGRATION_NATIVE'), ...selector('MEDIA_INBOX_NATIVE') }, 8);
  if (group === 'core-b') await run('core-b', testArgs([
    'subagent-source-integration-focus-native', 'file-edit-singleton-main-native',
    'three-media-handoff-main-native', 'motion-assembly-main-native',
  ]), { ...selector('SOURCE_INTEGRATION_NATIVE'), ...selector('SINGLETON_NATIVE'),
    ...selector('THREE_HANDOFF_NATIVE'), ...selector('MOTION_ASSEMBLY_NATIVE'),
    LIGHTMAO_SOURCE_INTEGRATION_REJECTION_DIAGNOSTIC: '1' }, 29);
  if (group === 'production') await run('production', [
    '--test', '--test-name-pattern=with (overview|three-library|godot-startup|godot-startup-native-run) evidence',
    'tests/game-contract-gate-agent.test.ts',
  ], { ...selector('FRONTEND_DISPATCH_NATIVE'), LIGHTMAO_REFERENCE_PRODUCTION_NATIVE_EVIDENCE: '1' }, 4);
  if (group === 'images') await run('images', testArgs(['model-image-tools-main-native']),
    selector('MODEL_IMAGE_NATIVE'), 2);
  if (group === 'diagnostics') await run('browser-failures',
    testArgs(['browser-failure-native']), {
      LIGHTMAO_BROWSER_FAILURE_RUNTIME_ROOT: runtime.root,
      LIGHTMAO_BROWSER_FAILURE_RUNTIME_SHA256: runtime.sha256,
    }, 5);
  if (group === 'packaged-child') {
    await run('packaged-child', ['--test', '--test-name-pattern=original self-read stop',
      'tests/subagent-creation-focus-native.test.ts'], {
        ...selector('CREATION_FOCUS_NATIVE'), LIGHTMAO_CREATION_FOCUS_NATIVE_PACKAGED_LIBRARY: '1',
      }, 1);
    const record = runs[0];
    assert.equal(record.evidence.length, 1);
    const evidence = JSON.parse(await readFile(record.evidence[0], 'utf8'));
    assert.equal(evidence.packagedLibrary, true);
    const evaluatedRuntime = evidence.evaluatedRuntime ?? evidence.runtime;
    assert.equal(evaluatedRuntime.sha256, runtime.sha256);
    const sha = bytes => createHash('sha256').update(bytes).digest('hex');
    await writeFile(join(output, 'packaged-child.json'), JSON.stringify({
      protocol: 'lightmao-native-supplement-v1', name: 'packaged-child', log: record.log,
      logSha256: sha(await readFile(record.log)), evidence: record.evidence[0],
      evidenceSha256: sha(await readFile(record.evidence[0])), runtime: evaluatedRuntime,
      passed: true, paidCalls: 0, grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  if (group === 'inboxes') await run('inboxes', testArgs([
    'reference-video-inbox-native', 'reference-window-inbox-native',
  ]), { ...selector('REFERENCE_VIDEO_NATIVE'), ...selector('REFERENCE_WINDOW_NATIVE'),
    LIGHTMAO_REFERENCE_VIDEO_NATIVE_REPORT: join(dir, 'video.json'),
    LIGHTMAO_REFERENCE_WINDOW_NATIVE_REPORT: join(dir, 'window.json') }, 2);
  if (group === 'stopped') {
    const scenarios = [
      ...['integrate_requested', 'defer', 'reject', 'rework'].map(decision => ({ boundary: 'none', decision })),
      ...['user_before_stop', 'user_after_stop', 'user_after_decision', 'user_after_verify',
        'goal_changed', 'contract_changed', 'grants_revoked', 'private_changed', 'main_changed',
        'attempt_changed', 'lease_conflict', 'defer_continued'].map(boundary =>
        ({ boundary, decision: 'integrate_requested' })),
      ...['defer', 'reject', 'rework'].map(decision => ({ boundary: 'decision_bypass', decision })),
    ];
    for (const scenario of scenarios) await run(scenario.boundary + '-' + scenario.decision,
      testArgs(['subagent-source-main-continuation-native']), {
        ...selector('STOPPED_SOURCE'), LIGHTMAO_STOPPED_SOURCE_BOUNDARY: scenario.boundary,
        LIGHTMAO_STOPPED_SOURCE_DECISION: scenario.decision,
      }, 1);
  }
  if (group === 'interruption') {
    for (const boundary of ['before_finalize', 'before_checkpoint'])
      for (const stop of ['host_shutdown', 'user_cancel']) await run(boundary + '-' + stop,
        testArgs(['subagent-source-submission-interruption-native']), {
          ...selector('SOURCE_INTERRUPTION'), LIGHTMAO_SOURCE_INTERRUPTION_BOUNDARY: boundary,
          LIGHTMAO_SOURCE_INTERRUPTION_STOP: stop,
        }, 1);
  }
  if (group === 'preflight') {
    // Pull the exact prior caps from both original receipts, never from defaults.
    for (const [name, engine] of [['three', 'Three.js'], ['godot', 'Godot']]) {
      const priorPath = join('/private/tmp/lightmao-engine-evaluation-tools', name + '-recording-11/receipt.json');
      const prior = JSON.parse(await readFile(priorPath, 'utf8'));
      assert.equal(prior.engine, engine);
      assert(prior.promptSha256 && prior.reference?.sha256 && prior.caps && prior.endedAt,
        'Use the original completed pair receipt with source, prompt and cumulative caps');
      assert.equal(prior.invocations[0].maxMinutes, 45);
      await run(name, ['scripts/verify-reference-game-live.mjs', '--preflight-only',
        '--runtime-root', runtime.root, '--runtime-sha256', runtime.sha256,
        '--engine', engine, '--reference', join(workspace, 'examples/游戏录屏.mp4'),
        '--max-minutes', String(prior.invocations[0].maxMinutes), '--min-score', '90',
        '--caps', JSON.stringify(prior.caps), '--output', join(dir, name)]);
    }
  }
  completed = true;
} finally {
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    protocol: 'lightmao-frozen-native-run-group-v1', group, runtime, runs,
    exitAuthentication: await authenticateReferenceRuntime(runtime.root, runtime.sha256),
    allPassed: completed && runs.length > 0 && runs.every(r => r.status === 0 && r.validated), paidCalls: 0,
    evaluatedCaseWrites: 0, fullGoalComplete: false,
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
console.log(JSON.stringify({ manifest: join(dir, 'manifest.json'), group,
  runs: runs.length, paidCalls: 0, fullGoalComplete: false }));
