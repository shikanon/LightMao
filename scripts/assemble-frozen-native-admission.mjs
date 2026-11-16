import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { authenticateReferenceRuntime } from './reference-game-runtime.mjs';
import {
  referenceProductionToolEvolutionProfile,
  referenceProductionToolEvolutionRuntime,
} from './reference-production-tool-evolution.mts';
import {
  referenceProductionToolEvolutionV30Profile,
  referenceProductionToolEvolutionV30Runtime,
} from './reference-production-tool-evolution-v30.mts';
import {
  referenceProductionToolEvolutionV31Profile,
  referenceProductionToolEvolutionV31Runtime,
} from './reference-production-tool-evolution-v31.mts';
import {
  referenceProductionToolEvolutionV32Profile,
  referenceProductionToolEvolutionV32Runtime,
} from './reference-production-tool-evolution-v32.mts';
import {
  referenceProductionToolEvolutionV33Profile,
  referenceProductionToolEvolutionV33Runtime,
} from './reference-production-tool-evolution-v33.mts';
import {
  referenceProductionToolEvolutionV34Profile,
  referenceProductionToolEvolutionV34Runtime,
} from './reference-production-tool-evolution-v34.mts';

// Assemble completed native group manifests and independently audit originals.
// No Store, fixture replay, engine launch, provider call or original-case write.
const { values } = parseArgs({ options: {
  root: { type: 'string' }, preflights: { type: 'string' }, output: { type: 'string' },
  'production-root': { type: 'string' },
  'core-b-root': { type: 'string' },
} });
assert(values.root && values.preflights && values.output);
const root = resolve(values.root), preflights = resolve(values.preflights);
// An explicitly retained rerun group may live elsewhere. Its complete log,
// test count, original evidence and release SHA still receive identical checks.
const productionRoot = values['production-root'] ? resolve(values['production-root']) : root;
const coreBRoot = values['core-b-root'] ? resolve(values['core-b-root']) : root;
const workspace = fileURLToPath(new URL('../', import.meta.url));
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const coreA = await read(join(root, 'core-a/manifest.json'));
const runtime = await authenticateReferenceRuntime(coreA.runtime.root, coreA.runtime.sha256);
const packagedChild = await read(join(root, 'packaged-child.json'));
assert.equal(packagedChild.protocol, 'lightmao-native-supplement-v1');
assert.equal(packagedChild.runtime.sha256, runtime.sha256);
assert.equal(packagedChild.passed, true);
assert.equal(packagedChild.paidCalls, 0);
const childLog = await readFile(packagedChild.log);
const childEvidence = await readFile(packagedChild.evidence);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
assert.equal(digest(childLog), packagedChild.logSha256);
assert.equal(digest(childEvidence), packagedChild.evidenceSha256);
assert.match(childLog.toString(), /ℹ pass 1(?:\r?\n|$)/u);
assert.match(childLog.toString(), /ℹ fail 0(?:\r?\n|$)/u);
assert.match(childLog.toString(), /ℹ skipped 0(?:\r?\n|$)/u);
async function group(name, expected) {
  const manifest = await read(join(name === 'production' ? productionRoot : name === 'core-b' ? coreBRoot : root,
    name, 'manifest.json'));
  assert.equal(manifest.protocol, 'lightmao-frozen-native-run-group-v1');
  assert.equal(manifest.runtime.sha256, runtime.sha256);
  assert.equal(manifest.exitAuthentication.sha256, runtime.sha256);
  assert.equal(manifest.allPassed, true);
  const originals = [];
  for (const run of manifest.runs) {
    assert.equal(run.status, 0);
    const log = await readFile(run.log, 'utf8');
    assert.match(log, /ℹ fail 0(?:\r?\n|$)/u);
    assert.match(log, /ℹ skipped 0(?:\r?\n|$)/u);
    assert.match(log, new RegExp('ℹ pass ' + run.expectedTests + '(?:\\r?\\n|$)', 'u'));
    for (const evidence of run.evidence)
      originals.push({ ...await read(evidence), evidence });
  }
  assert.equal(originals.length, expected, name + ' original evidence count');
  return originals;
}
const a = await group('core-a', 8), b = await group('core-b', 29);
const stopped = await group('stopped', 19), interruptions = await group('interruption', 4);
const diagnostics = await group('diagnostics', 5);
await group('production', 4);
await group('images', 2);
const select = (items, predicate, expected) => {
  const selected = items.filter(predicate);
  assert.equal(selected.length, expected);
  return selected;
};
function audit(name, originals, extra = []) {
  const output = join(root, 'audit-' + name + '.json');
  const args = ['--import', 'tsx', join(workspace, 'scripts/audit-' + name + '-native.mts'),
    ...originals.flatMap(e => ['--evidence', e.evidence]), ...extra, '--output', output];
  const result = spawnSync(process.execPath, args, { cwd: workspace, encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024, env: { ...process.env, TMPDIR: '/tmp' } });
  process.stdout.write(result.stdout);
  assert.equal(result.status, 0, result.stderr);
  return output;
}
const integrationAudit = audit('source-integration',
  select(b, e => e.kind === 'unbilled-native-source-integration', 10));
const singletonAudit = audit('singleton-edit', [
  { evidence: '/private/tmp/lm-native-singleton-edit-EnDFjQ/evidence.private.json' },
  ...select(b, e => e.protocol === 'lightmao-native-singleton-edit-fixture-v1', 4),
], ['--green-runtime-root', runtime.root, '--green-runtime-sha256', runtime.sha256]);
const threeHandoffAudit = audit('three-handoff-main',
  select(b, e => e.protocol === 'lightmao-native-three-handoff-main-fixture-v1', 10));
const motionAssemblyAudit = audit('motion-assembly',
  select(b, e => e.protocol === 'lightmao-native-automatic-motion-plan-v1', 5));
const browserFailureAudit = audit('browser-failure', diagnostics);
const stoppedSourceMainAudit = audit('stopped-source-main', [
  { evidence: '/private/tmp/lm-stopped-source-main-eGKyV6/evidence.json' }, ...stopped,
]);
// Source interruption has its own finalization/checkpoint audit. If it was
// already completed independently, bind the exact existing report below.
const sourceInterruptionAudit = join(root, 'interruption/audit.json');
const interruptionAudit = await read(sourceInterruptionAudit);
assert.deepEqual(interruptionAudit.cases.map(c => c.evidence), interruptions.map(e => e.evidence));
const config = {
  runtimeRoot: runtime.root, runtimeSha256: runtime.sha256,
  ...(runtime.sha256 === referenceProductionToolEvolutionRuntime
    ? { capabilityEvolutionProfile: referenceProductionToolEvolutionProfile } : {}),
  ...(runtime.sha256 === referenceProductionToolEvolutionV30Runtime
    ? { capabilityEvolutionProfile: referenceProductionToolEvolutionV30Profile } : {}),
  ...(runtime.sha256 === referenceProductionToolEvolutionV31Runtime
    ? { capabilityEvolutionProfile: referenceProductionToolEvolutionV31Profile } : {}),
  ...(runtime.sha256 === referenceProductionToolEvolutionV32Runtime
    ? { capabilityEvolutionProfile: referenceProductionToolEvolutionV32Profile } : {}),
  ...(runtime.sha256 === referenceProductionToolEvolutionV33Runtime
    ? { capabilityEvolutionProfile: referenceProductionToolEvolutionV33Profile } : {}),
  ...(runtime.sha256 === referenceProductionToolEvolutionV34Runtime
    ? { capabilityEvolutionProfile: referenceProductionToolEvolutionV34Profile } : {}),
  controlRuntimeRoot: '/private/tmp/lightmao-engine-evaluation-tools/evaluated-runtime-6',
  controlRuntimeSha256: 'b250467d52ce212ea4443f2b163a2e55dca69e91c490695a9b7811bd432d549a',
  rejectionDiagnostics: true,
  creation: ['/private/tmp/lm-native-creation-focus-ZAxpSL/evidence.private.json',
    ...select(a, e => !!e.task && !!e.boundary, 3).map(e => e.evidence)],
  packagedMain: select(a, e => !!e.dependencySha256, 1)[0].evidence,
  // The production fixture also proves the child uses the original package,
  // but admission retains its independent missing-module child fixture.
  packagedChild: packagedChild.evidence,
  godotMain: select(a, e => e.protocol === 'native-godot-integration-fixture-v1', 1)[0].evidence,
  media: select(a, e => e.protocol === 'native-media-submission-inbox-fixture-v1', 3).map(e => e.evidence),
  integrationAudit, singletonAudit, threeHandoffAudit, motionAssemblyAudit, browserFailureAudit,
  referenceInboxes: ['video', 'window'].map(name => join(root, 'inboxes', name + '.json')),
  browserReceipt: join(root, 'browser-input/receipt.json'),
  godotReceipt: join(root, 'godot-input/receipt.json'),
  modelImageAudit: join(root, 'images/audit.json'),
  referenceProductionAudit: join(productionRoot, 'production/reference-audit.json'),
  godotStartupAudit: join(productionRoot, 'production/godot-audit.json'),
  stoppedSourceMainAudit, sourceInterruptionAudit,
  stoppedSourceControlRuntimeRoot: '/private/tmp/lightmao-engine-evaluation-tools/evaluated-runtime-17',
  stoppedSourceControlRuntimeSha256: '039d5c9333eafc77503da0137bfe750785cc0ecbf5328a0e682a64d97115aa1b',
  preflights: ['three', 'godot'].map(name => join(preflights, name, 'receipt.json')),
  originalBenchmarkReceipts: ['three', 'godot'].map(name =>
    join('/private/tmp/lightmao-engine-evaluation-tools', name + '-recording-11/receipt.json')),
};
const input = join(root, 'admission-input.json');
await writeFile(input, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const result = spawnSync(process.execPath, ['--import', 'tsx',
  join(workspace, 'scripts/audit-frozen-native-admission.mts'),
  '--input', input, '--output', resolve(values.output)], {
  cwd: workspace, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env, TMPDIR: '/tmp' },
});
process.stdout.write(result.stdout);
assert.equal(result.status, 0, result.stderr);
