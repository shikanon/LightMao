import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { Skill } from '../../packages/shared/types.ts';
import { upgradeSkills } from '../../packages/shared/catalog.ts';

const previousBody = '48d2e9f0f726520b0f48c44a22b3d3e3985e5947e284336bb95fe63374fde9a0';
const digest = (body: string) => createHash('sha256').update(body).digest('hex');

/** Existing stock Markdown records have random IDs and no slug/format.
 * Exact body and identity are required; a name match cannot overwrite an edit.
 * Deletions are never backfilled by this upgrade. */
export function seedReferenceImageProductionSkill(store: Store, owner: string) {
  const id = owner + ':reference-image-production-v1';
  if (store.get('skill-upgrade', id, owner)) return;
  const next = upgradeSkills.find(skill => skill.id === 'reference-game-replication')!;
  store.db.exec('BEGIN IMMEDIATE');
  try {
    if (!store.get('skill-upgrade', id, owner)) {
      const changed: { id: string; before: string; after: string; revision: number }[] = [];
      for (const current of store.list<Skill>('skill', owner)) {
        if (current.name !== next.name ||
            (current.slug !== undefined && current.slug !== next.id) ||
            (current.format !== undefined && current.format !== 'markdown') ||
            typeof current.content !== 'string' || digest(current.content) !== previousBody)
          continue;
        const revision = (current.revision || 0) + 1;
        store.put('skill', owner, {
          ...current, content: next.content, revision, updatedAt: new Date().toISOString(),
        });
        changed.push({ id: current.id, before: previousBody, after: digest(next.content), revision });
      }
      store.put('skill-upgrade', owner, {
        id, changed, at: new Date().toISOString(), policy: 'exact-stock-body-and-identity-only',
      });
    }
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}
