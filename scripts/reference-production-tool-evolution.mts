import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// An explicit frozen29 declaration evolution, not a permissive normalization.
// Full ordered tool hashes pin every field, including descriptions. These were
// independently inspected in controls 4V0FBK/2W75KY/FYRX6o and native29
// iLpZGy/0NguTP/VfESIZ. No production selector/schema builder is imported.
export const referenceProductionToolEvolutionProfile = 'audiovisual-and-native-audio-v29';
export const referenceProductionToolEvolutionRuntime =
  '4d8f8feb8c6d9de84cee9b63e1cdc55045ae123db84b5d7ded875a02344616cd';
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const beforeToolsSha256 = '1afba8869e1c9e5dca95b04396a87fc4a525916adb907fbffc8d0c681d94b903';
const afterToolsSha256 = '4dafacdee114a093ecabf83e89f5824b5b63eba83d7b0bfd14862dce1c8b05b3';
const changes = [
  ['run_browser_playtest',
    '16f41355c73a6f8a15300a732ac36612d21ef81c0c6500e1d17d1513a6f2b3b0',
    'cf8a04767bf3a3af4a26ee8daaf0d5425272cc9349a64c155a7127261dfdfe8f'],
  ['list_references',
    '2a14f5dad21ed12507fa295eea7c52f684773edf94b8f6d2c812f8d29b4f1513',
    'b32334675d9d8a95f3785d6af2c432bb06d163db11bb186720c6b6a1dcfdb09e'],
  ['analyze_reference',
    '67e5402a40db67b26ff035be963953ea4760d2239a90430bc35af5f40f2f36a7',
    '17acbfd2234172e86f0ab0b56fb0ea17550828351a190472fd51af8b4ba5c61e'],
  ['inspect_playtest_capture',
    'f7cf0eda3c777ebf183a405457542a5873680481520d4843e95ac1d5fe067550',
    '0ba0b88afdf1911872d65365fed46dbfe436452ba002a4e64fd4bcf5c519a4a9'],
] as const;
type Difference = { path: string; before?: unknown; after?: unknown };
function differences(before: any, after: any, path: string): Difference[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (before && after && typeof before === 'object' && typeof after === 'object' &&
    !Array.isArray(before) && !Array.isArray(after))
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .flatMap(k => differences(before[k], after[k], path + '/' + k));
  return [{ path, ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }) }];
}
export function assertReferenceProductionToolEvolution(before: any[], after: any[],
  surface: 'main' | 'assets' = 'main') {
  const oldToolsHash = surface === 'main' ? beforeToolsSha256
    : '774ed7dc0fea74437fad32055da4d0d73d255d5c9a6d56d6d21f1f6ea474b113';
  const newToolsHash = surface === 'main' ? afterToolsSha256
    : '4314a32d0d1a4b2d309c03212956e609d8eedd48001cbee3225bd3ab4792adfd';
  assert.equal(sha(before), oldToolsHash, 'Unknown control declaration; strict audit required');
  assert.equal(sha(after), newToolsHash, 'Unknown evolved declaration; no unlisted delta allowed');
  assert.deepEqual(after.map(t => t.function.name), before.map(t => t.function.name));
  const expectedChanges = changes.filter(([name]) =>
    surface === 'main' || name === 'list_references' || name === 'analyze_reference');
  const changed = after.filter((t, i) => JSON.stringify(t) !== JSON.stringify(before[i]));
  assert.deepEqual(changed.map(t => t.function.name), expectedChanges.map(([name]) => name));
  const deltas = expectedChanges.map(([name, oldHash, newHash]) => {
    const old = before.find(t => t.function.name === name), next = after.find(t => t.function.name === name);
    assert.equal(sha(old), oldHash); assert.equal(sha(next), newHash);
    return { name, beforeSha256: oldHash, afterSha256: newHash,
      fields: differences(old, next, name) };
  });
  for (const [index, t] of after.entries())
    if (!changed.includes(t)) assert.deepEqual(t, before[index]);
  return {
    profile: referenceProductionToolEvolutionProfile, surface,
    beforeToolsSha256: oldToolsHash, afterToolsSha256: newToolsHash, toolCount: after.length,
    toolNamesAndOrderUnchanged: true, otherToolsUnchanged: true,
    declarationChanges: deltas, allToolsUnchanged: false,
  };
}
