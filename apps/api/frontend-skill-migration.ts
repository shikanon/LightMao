import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { Skill } from '../../packages/shared/types.ts';
import { frontendDevelopmentSkills } from '../../packages/shared/frontend-development-skills.ts';

const previousBodySha = '834453d8f6c0c3a102956f1c0ea5526c41992bc721b11a59e49806759885dc96';
const hash = (body: string) => createHash('sha256').update(body).digest('hex');

/** Upgrade only the published stock identity and bytes, including disabled
 * stock bodies. Customized content, deletion, IDs and old markers survive. */
export function seedFrontendMediaSkill(store: Store, owner: string) {
  const id = owner + ':frontend-three-media-v2';
  if (store.get('skill-upgrade', id, owner)) return;
  const next = frontendDevelopmentSkills.find(skill => skill.slug === 'frontend-game-development')!;
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const changed = [];
    if (!store.get('skill-upgrade', id, owner)) {
      for (const current of store.list<Skill>('skill', owner)) {
        if (current.slug !== next.slug || current.name !== next.name || current.format !== next.format ||
            typeof current.content !== 'string' || hash(current.content) !== previousBodySha) continue;
        const revision = (current.revision || 0) + 1;
        store.put('skill', owner, { ...current, content: next.content, revision, updatedAt: new Date().toISOString() });
        changed.push({ id: current.id, before: previousBodySha, after: hash(next.content), revision });
      }
      store.put('skill-upgrade', owner, {
        id, changed, policy: 'exact-stock-body-and-identity-only', at: new Date().toISOString(),
      });
    }
    store.db.exec('COMMIT');
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
}
