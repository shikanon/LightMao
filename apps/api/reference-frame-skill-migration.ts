import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { Skill } from '../../packages/shared/types.ts';
import { gameDevelopmentSkills } from '../../packages/shared/game-development-skills.ts';

// Independently captured full stock bodies and the 4000-character releases
// immediately before saved-media inbox guidance. Never match edited prose.
const previous = {
  'game-art-production': new Set([
    '71b1517b8da7800320e44c1a2b5bbe97ab697719e6828f50a45abeed23f9a87a',
    'c24a1e558d6881be9493a7d582b347601fa6c709bb38fff40bd5d56334d8e7a1',
  ]),
  'game-player-testing': new Set([
    '49fa43b6d78718d5debf3b0904c13204daea802ef8b3798affa0152c098a7f9e',
    'b652f95eb4a75694baf426395f1e271fc6232ea626f733ffae1bfe88ee5d1354',
  ]),
};
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

/** A separate release receipt cannot be hidden by earlier art/player receipts. */
export function seedReferenceFrameSkills(store: Store, owner: string) {
  const id = owner + ':game-reference-frame-pixels-v1';
  if (store.get('skill-upgrade', id, owner)) return;
  store.db.exec('BEGIN IMMEDIATE');
  try {
    if (!store.get('skill-upgrade', id, owner)) {
      const changed: { id: string; before: string; after: string; revision: number }[] = [];
      for (const current of store.list<Skill>('skill', owner)) {
        const hashes = previous[current.slug as keyof typeof previous];
        const stock = hashes && gameDevelopmentSkills.find(skill => skill.slug === current.slug)!;
        if (!stock || current.name !== stock.name || current.format !== stock.format ||
            typeof current.content !== 'string') continue;
        const before = digest(current.content);
        if (!hashes.has(before)) continue;
        const revision = (current.revision || 0) + 1;
        store.put('skill', owner, { ...current, content: stock.content,
          description: stock.description, revision, updatedAt: new Date().toISOString() });
        changed.push({ id: current.id, before, after: digest(stock.content), revision });
      }
      store.put('skill-upgrade', owner, { id, changed, at: new Date().toISOString(),
        policy: 'exact-stock-body-and-identity-only' });
    }
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}
