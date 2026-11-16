import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseFrozenGameContract } from '../apps/agent/game-collaboration-orchestrator.ts';
import { GameContractFormatError } from '../apps/agent/game-contract-format.ts';

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const condition = { field: 'enemy.hp', op: 'eq', value: 6 };
function fixture(): any {
  return {
    observedFacts: ['Explicit free contract fixture; original reference gameplay is unproven.'],
    entry: 'index.html',
    modules: {
      rules: { path: 'gameplay/rules.js', owner: 'gameplay', exports: ['attack'] },
      feedback: { path: 'runtime/feedback.js', owner: 'framework', dependsOn: ['rules'], exports: ['showHit'] },
      main: { path: 'index.html', owner: 'main' },
      unrelated: { path: 'runtime/palette.js', owner: 'framework' },
    },
    events: {
      attackHit: {
        producer: { path: 'gameplay/rules.js', method: 'attack' },
        consumers: [{ path: 'runtime/feedback.js', method: 'showHit' }],
        payload: { entityId: 'string', hp: 'number', timeSeconds: 'number; seconds' },
      },
    },
    functionalSlices: [{
      id: 'attack-hit', title: 'Confirmed attack input, HP observation, rendered hit feedback and captured sound',
      engine: 'web', moduleIds: ['rules', 'feedback', 'main'], eventIds: ['attackHit'],
      integrationPaths: ['index.html'], initialConditions: [structuredClone(condition)],
      playerInputs: [{ id: 'attack', intent: 'Use the currently observed attack control',
        actionId: 'attack', operation: 'CLICK', when: [structuredClone(condition)] }],
      checks: [
        { id: 'damage', kind: 'behavior', inputIds: ['attack'], expectation: 'Enemy HP changes from six to four',
          assertion: { field: 'enemy.hp', op: 'eq', value: 4, timing: 'ever' },
          expectedEvidence: 'original-state-observation' },
        { id: 'hit-pixels', kind: 'render', inputIds: ['attack'], expectation: 'Visible hit feedback at the observed transition',
          captureTargetId: 'hit-frame', when: [{ field: 'enemy.hp', op: 'eq', value: 4 }],
          expectedEvidence: 'original-rendered-pixels' },
        { id: 'hit-sound', kind: 'audio', inputIds: ['attack'], expectation: 'Capture actual audio for this transition',
          when: [{ field: 'enemy.hp', op: 'eq', value: 4 }], expectedSignal: 'audible',
          expectedEvidence: 'original-pcm' },
      ],
      unknowns: ['Nonzero samples do not prove hit identity or audiovisual synchronization.',
        'Original whole-game rules, pixels, continuous motion and full soundtrack remain unproven.'],
    }],
  };
}
function read(c: any, engine: 'web' | 'godot' = 'web') {
  const parsed = parseFrozenGameContract(JSON.stringify(c), 'Preserve the complete original game requirement.', engine);
  return parsed.functionalSlices;
}
test('declared slice retains exact concrete module/event interfaces and never grants played progress', () => {
  const c = fixture(), result = read(c), slice = result.slices[0];
  assert.equal(result.coverage, 'declared-only');
  assert.equal(result.wholeGameVerified, false); assert.equal(result.grantsAcceptance, false);
  assert.equal(result.grantsPermissions, false);
  assert.deepEqual(slice.declaration, c.functionalSlices[0]);
  assert.equal(slice.sha256, sha(c.functionalSlices[0]));
  assert.deepEqual(slice.modules.map(m => [m.id, m.owner]), [
    ['rules', 'gameplay'], ['feedback', 'framework'], ['main', 'main'],
  ]);
  assert.deepEqual(slice.events[0].interface, c.events.attackHit);
  assert.equal(slice.events[0].sha256, sha(c.events.attackHit));
  for (const m of slice.modules) {
    assert.deepEqual(m.interface, c.modules[m.id]); assert.equal(m.sha256, sha(c.modules[m.id]));
  }
  const changed = fixture(); changed.events.attackHit.payload.timeSeconds = 'number; milliseconds';
  assert.notEqual(read(changed).slices[0].events[0].sha256, slice.events[0].sha256);
});
test('old concrete or semantic contracts without slices retain unknown coverage', () => {
  const c = fixture(); delete c.functionalSlices;
  assert.equal(read(c).coverage, 'undeclared');
  assert.deepEqual(read(c).slices, []);
  assert.equal(read({ observedFacts: ['Explicit semantic fixture'], entry: 'index.html',
    interfaces: { damage: 'unknown implementation' } }).coverage, 'undeclared');
});
const faults: Array<[string, (c: any) => void]> = [
  ['duplicate slice', c => c.functionalSlices.push(structuredClone(c.functionalSlices[0]))],
  ['foreign module', c => c.functionalSlices[0].moduleIds.push('foreign')],
  ['semantic module', c => { c.modules.rules = 'attack API'; }],
  ['duplicate concrete declaration', c => { c.modules.alias = structuredClone(c.modules.rules); }],
  ['foreign event', c => c.functionalSlices[0].eventIds.push('unobservedEvent')],
  ['incomplete event interface', c => { delete c.events.attackHit.payload; }],
  ['foreign event method file', c => { c.events.attackHit.consumers[0].path = 'runtime/palette.js'; }],
  ['missing producer', c => { c.functionalSlices[0].moduleIds = ['feedback', 'main']; }],
  ['cross-role dependency cycle', c => { c.modules.rules.dependsOn = ['feedback']; }],
  ['omitted Main input module', c => { c.modules.main.dependsOn = ['unrelated']; }],
  ['omitted same-role input module', c => { c.modules.feedback.dependsOn.push('unrelated'); }],
  ['same-role dependency cycle', c => { c.modules.feedback.dependsOn = ['unrelated'];
    c.modules.unrelated.dependsOn = ['feedback']; c.functionalSlices[0].moduleIds.push('unrelated'); }],
  ['non-Main integration', c => { c.functionalSlices[0].integrationPaths = ['runtime/feedback.js']; }],
  ['missing actual entry', c => { c.modules.glue = { path: 'glue.js', owner: 'main' };
    c.functionalSlices[0].moduleIds.push('glue'); c.functionalSlices[0].integrationPaths = ['glue.js']; }],
  ['outside integration path', c => c.functionalSlices[0].integrationPaths.push('../other.html')],
  ['engine mismatch', c => { c.functionalSlices[0].engine = 'godot'; }],
  ['missing behavioral comparison value', c => { delete c.functionalSlices[0].checks[0].assertion.value; }],
  ['invalid numeric comparison', c => { c.functionalSlices[0].initialConditions = [{ field: 'enemy.hp', op: 'gte', value: 'four' }]; }],
  ['malformed input condition', c => { c.functionalSlices[0].playerInputs[0].when[0].field = 'enemy[-1]'; }],
  ['unsupported capture target', c => { c.functionalSlices[0].checks[1].captureTargetId = 'hit:frame'; }],
  ['duplicate input identity', c => c.functionalSlices[0].playerInputs.push(structuredClone(c.functionalSlices[0].playerInputs[0]))],
  ['foreign check input', c => { c.functionalSlices[0].checks[1].inputIds = ['other']; }],
  ['input without its media checks', c => { const s = c.functionalSlices[0];
    s.playerInputs.push({ ...structuredClone(s.playerInputs[0]), id: 'second-input' });
    s.checks.push({ ...structuredClone(s.checks[0]), id: 'second-damage', inputIds: ['second-input'] }); }],
  ['empty check list', c => { c.functionalSlices[0].checks = []; }],
  ['missing pixels check', c => { c.functionalSlices[0].checks[1] = { ...c.functionalSlices[0].checks[0], id: 'another-damage' }; }],
  ['state in place of actual sound', c => { c.functionalSlices[0].checks[2].expectedEvidence = 'sound-log'; }],
  ['model-authored runtime binding', c => { c.functionalSlices[0].sourceSha256 = 'f'.repeat(64); }],
];
for (const [name, mutate] of faults) test('slice refuses ' + name, () => {
  const c = fixture(); mutate(c);
  assert.throws(() => read(c), GameContractFormatError);
});
test('Godot declarations use native observed keys and actual Main project entry', () => {
  const c = fixture();
  c.entry = 'project.godot';
  c.modules.main = { paths: ['project.godot', 'scenes/Main.tscn'], owner: 'main' };
  c.functionalSlices[0].engine = 'godot';
  c.functionalSlices[0].integrationPaths = ['project.godot', 'scenes/Main.tscn'];
  c.functionalSlices[0].playerInputs[0].operation = 'PRESS_KEY';
  assert.equal(read(c, 'godot').coverage, 'declared-only');
  c.functionalSlices[0].playerInputs[0].operation = 'CLICK';
  assert.throws(() => read(c, 'godot'), GameContractFormatError);
});
