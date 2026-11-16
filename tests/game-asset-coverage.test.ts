import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  gameAssetCoverageHandoff,
  gameAssetCoveragePage,
  summarizeGameAssetCoverage,
} from '../apps/agent/game-asset-coverage.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { PlaytestJob } from '../packages/shared/types.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const scope = { sessionId: 'session', goalId: 'goal', runIds: new Set(['main']) };
function fixture(slots: unknown, additional: string[] = []) {
  const contractText = JSON.stringify({ assets: { slots } });
  const file = (path: string, text = path) => ({ path, sha256: hash(text), bytes: Buffer.byteLength(text) });
  const files = [file('docs/game-contract.json', contractText), ...additional.map((path) => file(path))];
  const source: EngineSnapshot = { files, sha256: hash(JSON.stringify(files)),
    totalBytes: files.reduce((n, f) => n + f.bytes, 0), excluded: [], excludedCount: 0 };
  const input = { projectId: 'project', scope, source, contractText, contractSha256: hash(contractText) };
  const playtest = {
    id: 'play', projectId: 'project', sessionId: scope.sessionId, runId: 'main',
    status: 'passed', endedAt: '2026-11-11T00:00:00.000Z', sourceSha256: source.sha256,
    resourceLoads: { sourceSha256: source.sha256, coverage: 'observed',
      entries: [], mediaWithoutObservedRequest: { count: 0, paths: [] } },
  } as unknown as PlaytestJob;
  return { input, playtest, report: (job?: PlaytestJob) =>
    summarizeGameAssetCoverage({ ...input, ...(job ? { playtest: job } : {}) }) };
}

test('current declarations retain missing heroes after unrelated edits invalidate old HTTP evidence', () => {
  const slots = [
    { slot: 'hero_hood', path: 'assets/hero-hood.png', use: 'Red hood hero', required: true },
    { slot: 'hero_third', path: 'assets/hero-third.png' },
    { slot: 'optional_ui', path: 'assets/frame.png', use: '可选 is data, not a boolean' },
    { slot: 'optional_badge', path: 'assets/badge.png', required: false },
  ];
  const old = fixture(slots, ['assets/hero-red.png']);
  old.playtest.resourceLoads!.entries = [
    { path: 'assets/hero-hood.png', httpStatus: 404, requests: 1 },
    { path: 'assets/units/hero-third.png', httpStatus: 404, requests: 1 },
  ];
  const before = old.report(old.playtest);
  assert.equal(before.slots[0].paths[0].http, 'missing_response');
  assert.deepEqual(before.undeclaredMissingResponses, ['assets/units/hero-third.png']);
  const current = fixture(slots, ['assets/hero-red.png', 'styles.css']);
  const after = current.report(old.playtest);
  assert.equal(after.playtest, undefined);
  assert.equal(after.slots[0].paths[0].http, 'not_observed');
  assert.equal(after.slots[0].filePresence, 'missing');
  assert.equal(after.slots[2].requirement, 'unspecified');
  assert.deepEqual(after.counts, {
    declaredSlots: 4, missingSlots: 4, missingRequired: 1, missingUnspecified: 2,
    missingOptional: 1, explicitAlternativeSlots: 0,
  });
  assert.deepEqual(after.undeclaredMissingResponses, []);
  assert.equal(after.grantsAcceptance, false);
});

test('only explicit alternate paths map a slot; byte-matched HTTP still does not establish identity or display', () => {
  const f = fixture([
    { slot: 'hero', path: 'assets/hero.png', runtimePaths: ['assets/units/hero.png'], required: true },
    { slot: 'other_hero', path: 'assets/other.png' },
  ], ['assets/units/hero.png', 'assets/units/other.png']);
  const hero = f.input.source.files.find((file) => file.path === 'assets/units/hero.png')!;
  f.playtest.resourceLoads!.entries = [{ ...hero, httpStatus: 200, requests: 1 }];
  const result = f.report(f.playtest);
  assert.equal(result.slots[0].filePresence, 'explicit_alternative_present');
  assert.equal(result.slots[0].paths[0].file, null);
  assert.equal(result.slots[0].paths[1].http, 'byte_matched_response');
  assert.equal(result.slots[1].filePresence, 'missing');
  assert.equal(result.counts!.missingSlots, 1);
  assert.match(gameAssetCoverageHandoff(result), /不证明角色/u);
});

test('partial requests, conflicting statuses and byte mismatches are distinguished from missing files', () => {
  const f = fixture([{ slot: 'hero', path: 'hero.png' }], ['hero.png']);
  const file = f.input.source.files.find((file) => file.path === 'hero.png')!;
  f.playtest.resourceLoads!.coverage = 'partial';
  f.playtest.resourceLoads!.entries = [
    { ...file, httpStatus: 200, requests: 1 },
    { path: 'hero.png', httpStatus: 404, requests: 1 },
  ];
  assert.equal(f.report(f.playtest).slots[0].paths[0].http, 'conflicting_responses');
  f.playtest.resourceLoads!.entries = [{ ...file, sha256: hash('other'), httpStatus: 200, requests: 1 }];
  assert.equal(f.report(f.playtest).slots[0].paths[0].http, 'unverified_response');
  f.playtest.resourceLoads!.entries = [];
  assert.equal(f.report(f.playtest).slots[0].paths[0].http, 'not_observed');
  assert.equal(f.report(f.playtest).slots[0].filePresence, 'declared_path_present');
});

test('keyed slots retain exact IDs and gap-first pagination covers every slot once', () => {
  const f = fixture({
    loaded: { path: 'present.png' },
    optional: { path: 'badge.png', required: false },
    missing: { path: 'hero.png', required: true },
    unknown: { path: 'enemy.png' },
  }, ['present.png']);
  const report = f.report();
  const first = gameAssetCoveragePage(report, 0, 2);
  assert.deepEqual(first.slots.map(({ slot }) => slot), ['missing', 'unknown']);
  assert.equal(first.nextOffset, 2);
  const next = gameAssetCoveragePage(report, first.nextOffset!, 2);
  assert.deepEqual(next.slots.map(({ slot }) => slot), ['optional', 'loaded']);
  assert.equal(next.nextOffset, null);
  assert.equal(first.counts!.declaredSlots, 4);
  assert.throws(() => gameAssetCoveragePage(report, -1, 2));
  assert.throws(() => gameAssetCoveragePage(report, 0, 17));
});

for (const [name, slots] of Object.entries({
  empty: [],
  duplicate: [{ slot: 'hero', path: 'hero.png' }, { slot: 'hero', path: 'other.png' }],
  sensitive: [{ slot: 'hero', path: 'private/password.png' }],
  traversal: [{ slot: 'hero', path: '../hero.png' }],
  external: [{ slot: 'hero', path: 'https://example.com/hero.png' }],
  directory: [{ slot: 'hero', path: 'assets/' }],
  invalid_required: [{ slot: 'hero', path: 'hero.png', required: 'false' }],
  unsafe_alternate: [{ slot: 'hero', path: 'hero.png', runtimePaths: ['.env.png'] }],
  too_many: Array.from({ length: 129 }, (_, i) => ({ slot: 'slot_' + i, path: 'hero.png' })),
})) {
  test(`unsupported ${name} declarations do not become a coverage success`, () => {
    const result = fixture(slots).report();
    assert.equal(result.status, 'unavailable');
    assert.equal(result.counts, undefined);
    assert.deepEqual(result.slots, []);
  });
}

test('changed contract bytes and cross-scope or unsettled playbacks never acquire current HTTP status', () => {
  const f = fixture([{ slot: 'hero', path: 'hero.png' }]);
  f.playtest.resourceLoads!.entries = [{ path: 'hero.png', httpStatus: 404, requests: 1 }];
  for (const patch of [
    { projectId: 'foreign' }, { sessionId: 'foreign' }, { runId: 'foreign' },
    { status: 'running' }, { endedAt: undefined }, { sourceSha256: hash('stale') },
    { resourceLoads: { ...f.playtest.resourceLoads, coverage: 'unavailable' } },
  ]) {
    const result = f.report({ ...f.playtest, ...patch } as PlaytestJob);
    assert.equal(result.playtest, undefined);
    assert.equal(result.slots[0].paths[0].http, 'not_observed');
  }
  const result = summarizeGameAssetCoverage({ ...f.input, contractText: f.input.contractText + ' ' });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'contract_bytes_not_current');
});

test('large tool results and Main handoffs preserve valid bounded JSON, source and pagination', () => {
  const f = fixture(Array.from({ length: 128 }, (_, index) => ({
    slot: 'slot_' + index, path: 'assets/' + 'a'.repeat(370) + '.png',
    runtimePaths: Array.from({ length: 8 }, (_, n) => 'assets/' + 'b'.repeat(364) + n + '.png'),
    use: '敌方武将'.repeat(100), required: true,
  })));
  const report = f.report();
  const handoff = gameAssetCoverageHandoff(report);
  assert(Buffer.byteLength(handoff) <= 12000, 'Main handoff must fit its own byte budget');
  assert.equal(JSON.parse(handoff).sourceSha256, report.sourceSha256);
  const summary = summarizeToolOutput('list_game_asset_slots',
    JSON.stringify(gameAssetCoveragePage(report, 0, 8)), false, 2400);
  assert(summary.length <= 2400);
  const projected = JSON.parse(summary);
  assert.equal(projected.protocol, 'game-asset-coverage-v1');
  assert.equal(projected.sourceSha256, report.sourceSha256);
  assert.equal(projected.counts.declaredSlots, 128);
  assert.equal(projected.grantsAcceptance, false);
});
