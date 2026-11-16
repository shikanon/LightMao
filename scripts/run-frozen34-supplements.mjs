import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import { referenceProductionToolEvolutionV34Runtime } from './reference-production-tool-evolution-v34.mts';

// Exact existing unbilled fixtures. No paid case, restart or cap change.
const { values } = parseArgs({ options: {
  root: { type: 'string' }, group: { type: 'string' },
} });
assert(values.root && ['audio', 'inputs', 'handoff'].includes(values.group));
const root = resolve(values.root), group = values.group, dir = join(root, group);
const runtime = await authenticateReferenceRuntime(
  '/private/tmp/lightmao-engine-evaluation-tools/evaluated-runtime-34',
  referenceProductionToolEvolutionV34Runtime);
await mkdir(dir, { mode: 0o700 });
const runs = [], sha = b => createHash('sha256').update(b).digest('hex');
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith('LIGHTMAO_')));
const selector = prefix => ({
  ['LIGHTMAO_' + prefix + '_RUNTIME_ROOT']: runtime.root,
  ['LIGHTMAO_' + prefix + '_RUNTIME_SHA256']: runtime.sha256,
});
async function run(name, args, env = {}, expectedTests) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', ...args], {
    cwd: resolve('.'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...baseEnv, TMPDIR: '/tmp', ...env },
  });
  const log = join(dir, name + '.log'), text = result.stdout + result.stderr;
  await writeFile(log, text, { flag: 'wx', mode: 0o600 });
  const record = { name, args, env, status: result.status, signal: result.signal,
    log, logSha256: sha(text), expectedTests };
  runs.push(record); process.stdout.write(text);
  assert.equal(result.status, 0, name + ' failed; retained original log');
  if (expectedTests !== undefined) {
    for (const [label, n] of [['pass', expectedTests], ['fail', 0], ['skipped', 0], ['cancelled', 0]])
      assert.match(text, new RegExp('ℹ ' + label + ' ' + n + '(?:\\r?\\n|$)', 'u'));
  }
}
let passed = false;
try {
  if (group === 'audio') {
    const old = JSON.parse(await readFile('/private/tmp/lightmao-runtime33-native/audio/manifest.json', 'utf8'));
    assert.equal(old.passed, true);
    assert.deepEqual(old.runs.map(r => [r.name, r.expectedTests]),
      [['exact', 4], ['fidelity', 1], ['inbox-original-source', 1]]);
    for (const prior of old.runs) {
      const env = { ...prior.env };
      for (const key of Object.keys(env)) {
        if (key.endsWith('_RUNTIME_ROOT')) env[key] = runtime.root;
        if (key.endsWith('_RUNTIME_SHA256')) env[key] = runtime.sha256;
      }
      if (prior.name === 'inbox-original-source')
        env.LIGHTMAO_REFERENCE_WINDOW_NATIVE_REPORT = join(dir, 'window-v3-inbox.json');
      await run(prior.name, prior.args, env, prior.expectedTests);
    }
  }
  if (group === 'inputs') {
    await run('browser', ['/private/tmp/lightmao-engine-evaluation-tools/verify-frozen-native.mjs',
      runtime.root, runtime.sha256, join(root, 'browser-input')]);
    await run('godot', ['/private/tmp/lightmao-engine-evaluation-tools/verify-frozen-godot-wait.mjs',
      runtime.root, runtime.sha256, join(root, 'godot-input')]);
  }
  if (group === 'handoff')
    await run('handoff', ['--test', 'tests/godot-compiler-handoff-native.test.ts'],
      selector('GODOT_COMPILER_HANDOFF'), 2);
  passed = true;
} finally {
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    protocol: 'lightmao-frozen34-supplements-v1', runtimeRoot: runtime.root, runtimeSha256: runtime.sha256,
    runs, passed, paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false,
    exitAuthentication: await authenticateReferenceRuntime(runtime.root, runtime.sha256),
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
