import test from 'node:test';
import assert from 'node:assert/strict';
import { playtestCondition, playtestConditionMatches, playtestConditionValue,
  playtestFieldPattern } from '../apps/agent/playtest-conditions.ts';
import { playtestInput } from '../apps/agent/playtests.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { recordPlaytestAssertionSamples, playtestAssertionSamplingContext } from '../apps/agent/playtest-assertion-sampling.ts';

test('array and nested-array comparisons retain exact scalar and missing semantics', () => {
  const state = { units: [{ id: 'hero', hp: 89, alive: false }], lineup: ['hero', null],
    grid: [[0, 2], [3, 4]], slots: { '0': { energy: 100 } } };
  for (const [field, expected] of [['units.0.hp', 89], ['units.0.alive', false],
    ['lineup.1', null], ['grid.1.0', 3], ['slots.0.energy', 100], ['units.length', 1]] as const) {
    assert.equal(playtestCondition.safeParse({ field, op: 'truthy' }).success, true);
    assert.equal(playtestConditionValue(state, field), expected);
  }
  assert.equal(playtestConditionMatches({ field: 'units.0.hp', op: 'eq', value: 89 }, state), true);
  assert.equal(playtestConditionMatches({ field: 'units.0.hp', op: 'gte', value: 90 }, state), false);
  assert.equal(playtestConditionMatches({ field: 'units.0.hp', op: 'eq', value: '89' }, state), false);
  assert.equal(playtestConditionMatches({ field: 'lineup.1', op: 'truthy' }, state), false);
  assert.equal(playtestConditionMatches({ field: 'lineup.1', op: 'eq', value: null }, state), true);
  assert.equal(playtestConditionMatches({ field: 'lineup.2', op: 'eq', value: null }, state), false);
  assert.equal(playtestConditionMatches({ field: 'lineup.1', op: 'ne', value: null }, state), false);
  assert.equal(playtestCondition.safeParse({ field: 'lineup.1', op: 'eq', value: null }).success, true);
  for (const op of ['ne', 'eq', 'truthy', 'gte', 'lte'] as const)
    assert.equal(playtestConditionMatches({ field: 'units.1.hp', op, value: 0 }, state), false);
  assert.equal(playtestConditionMatches({ field: 'units.0.alive', op: 'eq', value: false }, state), true);
  assert.equal(playtestConditionValue({ units: [Object.create({ hp: 89 })] }, 'units.0.hp'), undefined);
  const sparse = Array(1);
  Object.setPrototypeOf(sparse, { '0': { hp: 89 } });
  assert.equal(playtestConditionValue({ units: sparse }, 'units.0.hp'), undefined);
});

test('noncanonical indices, prototype names, expressions and excess depth fail both parser and direct reader', () => {
  const state = { units: [{ hp: 89 }], constructor: { hp: 1 } };
  for (const field of ['units.00.hp', 'units.01.hp', 'units.-1.hp', 'units.+0.hp', 'units.1e0.hp',
    'units[0].hp', 'units..hp', 'units.0.__proto__', 'constructor.hp', 'units.prototype',
    '0.hp', 'units.0.hp ', 'units.0.hp\n', 'a.0.b.1.c.2.d', '/units/0/hp']) {
    assert.equal(playtestCondition.safeParse({ field, op: 'truthy' }).success, false, field);
    assert.equal(playtestConditionValue(state, field), undefined, field);
  }
  assert.equal(playtestCondition.safeParse({ field: 'a.0.b.1.c.2', op: 'truthy' }).success, true);
  for (const field of ['units.9007199254740993.hp', 'units.99999999999999999999.hp'])
    assert.equal(playtestConditionValue(state, field), undefined, field);
});

test('all condition consumers and both engine tool declarations share the exact array grammar', () => {
  const condition = { field: 'units.0.hp', op: 'eq' as const, value: 89 };
  const input = playtestInput.parse({ requestId: 'array-schema', goal: 'Observe unit HP',
    assertions: [condition], actionRules: [{ when: [condition], actionId: 'attack' }],
    stopWhen: { all: [condition], after: [{ ...condition, field: 'lineup.3' }] },
    captureTargets: [{ id: 'hit', all: [condition] }], audioSampleWhen: [condition],
    videoSample: { seconds: 1, when: [condition] } });
  assert.equal(input.assertions[0].field, condition.field);
  const tools = createPlaytestTools({ service: {} as any, owner: 'owner', project: 'project',
    session: 'session', run: 'run', token: 'unpaid', allowed: ['run_browser_playtest', 'run_godot_playtest'],
    runs: new Set(), authorize: async () => {}, authorizeGodot: async () => {} });
  for (const tool of tools) {
    const schema: any = tool.parameters;
    for (const field of [schema.properties.assertions.items.properties.field,
      schema.properties.stopWhen.properties.all.items.properties.field,
      schema.properties.stopWhen.properties.after.items.properties.field])
      assert.equal(field.pattern, playtestFieldPattern);
    if (tool.name === 'run_browser_playtest') {
      assert.equal(schema.properties.actionRules.items.properties.when.items.properties.field.pattern, playtestFieldPattern);
      assert.equal(schema.properties.audioSampleWhen.items.properties.field.pattern, playtestFieldPattern);
      assert.equal(schema.properties.videoSample.properties.when.items.properties.field.pattern, playtestFieldPattern);
    }
    assert(schema.properties.assertions.items.properties.field.description.includes('units.0.id'));
  }
});

test('temporal samples read per-unit values without moving or replacing passing evidence', () => {
  const job: any = { sourceSha256: 'a'.repeat(64), steps: 1,
    assertions: [{ field: 'units.0.hp', op: 'eq', value: 89, timing: 'ever',
      passed: true, observed: 89, evidence: { id: 'original-evidence' } }] };
  for (const [index, hp] of [100, 89, 100].entries()) {
    job.steps = index;
    recordPlaytestAssertionSamples(job, { id: 'sample-' + index, gameState: { phase: 'battle', units: [{ hp }] } },
      new Date(Date.UTC(2026, 10, 15, 0, 0, index)).toISOString());
  }
  const assertion = job.assertions[0];
  assert.equal(assertion.sampledObservations.min.value, 89);
  assert.equal(assertion.sampledObservations.last.value, 100);
  assert.equal(assertion.observed, 89); assert.equal(assertion.passed, true);
  assert.deepEqual(assertion.evidence, { id: 'original-evidence' });
  assertion.passed = false;
  const context = playtestAssertionSamplingContext(job).join('\n');
  assert(context.includes('units.0.hp')); assert(context.includes('"min":[89,'));
});

test('null slot samples stay distinct from missing indices in diagnostic context', () => {
  const job: any = { sourceSha256: 'a'.repeat(64), steps: 0,
    assertions: [{ field: 'lineup.0', op: 'eq', value: 'hero', passed: false }] };
  recordPlaytestAssertionSamples(job, { id: 'slot-missing', gameState: { lineup: [] } },
    '2026-11-15T00:00:00.000Z');
  job.steps = 1;
  recordPlaytestAssertionSamples(job, { id: 'slot-empty', gameState: { lineup: [null] } },
    '2026-11-15T00:00:01.000Z');
  const sampling = job.assertions[0].sampledObservations;
  assert.equal(sampling.missingSamples, 1); assert.equal(sampling.unavailableValueSamples, 0);
  assert.equal(sampling.first.missing, true); assert.equal(sampling.last.value, null);
  assert(playtestAssertionSamplingContext(job).join('\n').includes('"last":[null,'));
});
