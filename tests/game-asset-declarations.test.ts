import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { readGameAssetDeclarations } from '../apps/agent/game-asset-declarations.ts';
import { assertGameContractFormat, GameContractFormatError } from '../apps/agent/game-contract-format.ts';
import { gameAssetCoveragePage, summarizeGameAssetCoverage } from '../apps/agent/game-asset-coverage.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const base = { observedFacts: ['Synthetic protocol observation'], entry: 'index.html',
  modules: { main: { path: 'index.html', owner: 'main' } } };
function coverage(contract: unknown, paths: string[] = []) {
  const contractText = JSON.stringify(contract);
  const files = [{ path: 'docs/game-contract.json', bytes: Buffer.byteLength(contractText),
    sha256: sha(contractText) }, ...paths.map(path => ({
      path, bytes: Buffer.byteLength(path), sha256: sha(path),
    }))];
  const source: EngineSnapshot = { files, sha256: sha(JSON.stringify(files)),
    totalBytes: files.reduce((total, file) => total + file.bytes, 0), excluded: [], excludedCount: 0 };
  return summarizeGameAssetCoverage({
    projectId: 'project', scope: { sessionId: 'session', runIds: new Set(['main']) },
    source, contractText, contractSha256: sha(contractText),
  });
}

test('both declaration collections retain all fourteen dotted requirements across coverage pages', () => {
  const slots = Array.from({ length: 14 }, (_, index) => ({
    slot: 'hero.' + index, path: 'assets/' + index + '.png', required: true,
  }));
  const alias = { ...base, assetSlots: slots }, canonical = { ...base, assets: { slots } };
  const declaredAlias = readGameAssetDeclarations(alias), declaredCanonical = readGameAssetDeclarations(canonical);
  assert.equal(declaredAlias.status, 'declared');
  assert.equal(declaredCanonical.status, 'declared');
  if (declaredAlias.status !== 'declared' || declaredCanonical.status !== 'declared') assert.fail();
  assert.deepEqual(declaredAlias.slots, declaredCanonical.slots);
  for (const contract of [alias, canonical]) {
    const bytes = JSON.stringify(contract);
    assertGameContractFormat(contract, 'web');
    const report = coverage(contract);
    assert.equal(report.counts?.missingRequired, 14);
    assert.equal(report.contract?.sha256, sha(bytes));
    const first = gameAssetCoveragePage(report, 0, 8);
    const second = gameAssetCoveragePage(report, first.nextOffset!, 8);
    assert.deepEqual([...first.slots, ...second.slots].map(slot => [slot.slot, slot.path]),
      slots.map(slot => [slot.slot, slot.path]));
    assert.equal(second.nextOffset, null);
    assert.equal(report.grantsAcceptance, false);
    assert.equal(report.grantsPermissions, false);
    assert.equal(JSON.stringify(contract), bytes);
  }
});

test('keyed dotted names keep required optional unknown and explicit alternative paths distinct', () => {
  const report = coverage({ ...base, assetSlots: {
    'hero.idle': { path: 'assets/body.png', required: true, runtimePaths: ['assets/loaded.png'] },
    'ui.badge': { path: 'assets/badge.png', required: false },
    'sfx.skill': { path: 'assets/skill.wav' },
  } }, ['assets/loaded.png', 'assets/skill-other.wav']);
  assert.deepEqual(report.counts, {
    declaredSlots: 3, missingSlots: 2, missingRequired: 0,
    missingOptional: 1, missingUnspecified: 1, explicitAlternativeSlots: 1,
  });
  assert.equal(report.slots[0].paths[1].http, 'not_observed');
  assert.equal(report.slots[2].filePresence, 'missing');
});

test('explicit malformed or competing collections fail format and coverage with bounded pointers', () => {
  const valid = { slot: 'hero.idle', path: 'assets/body.png', required: true };
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ assetSlots: null }, '/assetSlots'],
    [{ assetSlots: [] }, '/assetSlots'],
    [{ assetSlots: Array.from({ length: 129 }, (_, i) => ({ ...valid, slot: 'hero.' + i })) }, '/assetSlots'],
    [{ assetSlots: [valid, valid] }, '/assetSlots/1/slot'],
    [{ assetSlots: [{ ...valid, path: '../body.png' }] }, '/assetSlots/0/path'],
    [{ assetSlots: [{ ...valid, path: 'private/password.png' }] }, '/assetSlots/0/path'],
    [{ assetSlots: [{ ...valid, path: 'https://example.com/body.png' }] }, '/assetSlots/0/path'],
    [{ assetSlots: [{ ...valid, path: 'assets/' }] }, '/assetSlots/0/path'],
    [{ assetSlots: [{ ...valid, required: 'false' }] }, '/assetSlots/0/required'],
    [{ assetSlots: [{ ...valid, runtimePaths: ['.env.png'] }] }, '/assetSlots/0/runtimePaths'],
    [{ assetSlots: { 'other.idle': valid } }, '/assetSlots/other.idle/slot'],
    [{ assetSlots: { 'bad/name~': valid } }, '/assetSlots/bad~1name~0/slot'],
    [{ assets: { slots: [valid] }, assetSlots: [valid] }, '/assetSlots'],
    [{ assets: { slots: [valid] }, assetSlots: [{ ...valid, path: 'other.png' }] }, '/assetSlots'],
  ];
  for (const [declarations, pointer] of cases) {
    const contract = { ...base, ...declarations };
    const result = readGameAssetDeclarations(contract);
    assert.equal(result.status, 'invalid');
    if (result.status !== 'invalid') assert.fail();
    assert.equal(result.issues[0].path, pointer);
    assert(result.issues.length <= 12 && result.issues[0].path.length <= 240);
    assert.throws(() => assertGameContractFormat(contract, 'web'), (error: unknown) =>
      error instanceof GameContractFormatError && error.issues.some(issue => issue.path === pointer));
    assert.equal(coverage(contract).status, 'unavailable');
  }
});

test('absent declarations remain unspecified and validation supplies no missing game requirements', () => {
  assert.deepEqual(readGameAssetDeclarations(base), { status: 'absent' });
  assertGameContractFormat(base, 'web');
  assert.equal(coverage(base).status, 'unavailable');
  assert.throws(() => assertGameContractFormat({ ...base, entry: { html: 'index.html' } }, 'web'),
    GameContractFormatError);
});
