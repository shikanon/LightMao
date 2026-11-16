import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { Skill } from '../../packages/shared/types.ts';
import { gameDevelopmentSkills } from '../../packages/shared/game-development-skills.ts';

const previousStockBodies = new Set([
  // Published stock bodies before runtime-resource guidance and before the
  // separate intrinsic-art / assembly acceptance guidance, respectively.
  'bd74ce757507ae5697cffd8721320e1985aebdcd585697d33eb125b05877a277',
  'e70e875e6bf03960bb80d0945e6c288172bfaa148010a771ecd80e54200ca129',
  'ddda76c8ee50bb2875559da2d55962476b432fd66c40da9d595d7ee377751d48',
  'd503874b8365245e1106f8da2ba68e1cbe960d748de9dce669854e32dd3d8298',
  '535e062f36be7a34f515742a56e27afc6141c1674c3557a055ee375b2f2ec012',
  'f2e2c900b85dfac9d02e4dee65d8e8fdeca2c00d14e447c5c026d2717aec380f',
  '2c8a7a99876beadf6abffada90d3138256ae7db155349fd2944a79be2a76f38f',
  'f673e36734bf23fa3c4fb1836c8e0e99a25231f839bb78b2d535d78f81c6fe60',
  '5e443af3b7160252eaa26533550cbf2ac77342328c777e8ac43d1635e21705ea',
  'f719111339223e64094b5fa70bc5f1692b106cf82e820a974dbd88a463365a49',
  'ad65e5c75d2ac04efbccdaebe76c0b38425580af9fb50319bc887cc026a400d1',
  'b659454f64842856aeb4c9ccdc4777fa473c5a94325510cd780872ce193e8134',
  '720c436c96c7b0605b50008b19cd2657d1a610c92663afc5b085b65638b6adad',
  '04c195bf5f75467831c08b5c0066426af9556a434df77b31d112f52d31980dfb',
  '2033fe0007d1ab6d0650fa52ddf4273dfc3cb637e3e4bbe9c5ea53dfd3fd4eff',
  'c456177aca7c19728dd2ceadaee66df83a155dabaf33a56ab555914879dbf944',
  '39b12e14ccec9ce53bd74b00f0aaa9ec80573ba99434f21f91ed74b43c892170',
  // Actual stock body before explicit non-square static-character guidance.
  '0375a48f932b9fb768f48dfd9bf1aae5d93fe9aa993f76930dd24edb5352e7d4',
  // Independently captured v17 stock before source-crop / target-use guidance.
  'fefd8e926f58267b9b6915663b057cdc4467fdd6c99f560a83cf69ed6c92cbf9',
  // Actual v18 stock immediately before direct image input.
  'd5cb808e22d3fdb088c02679c1f3798be7feb77305d0efcbc87796f4bf683b99',
  // Actual v19 stock before same-round media submission/consumption guidance.
  '26a960b322ec0de80be2805e82d9ebdda154d6971a62e64df3ca3395fd93cd28',
]);
const digest = (body: string) => createHash('sha256').update(body).digest('hex');

/** Versioned stock upgrade. Previous markers must not hide a newer release;
 * custom bodies/identities, disabled state, deletions and old receipts survive. */
export function seedGameArtProductionSkill(store: Store, owner: string) {
  const id = owner + ':game-art-production-v20';
  if (store.get('skill-upgrade', id, owner)) return;
  const next = gameDevelopmentSkills.find((skill) => skill.slug === 'game-art-production')!;
  store.db.exec('BEGIN IMMEDIATE');
  try {
    if (!store.get('skill-upgrade', id, owner)) {
      const changed: { id: string; before: string; after: string; revision: number }[] = [];
      for (const current of store.list<Skill>('skill', owner)) {
        if (
          current.slug !== next.slug ||
          current.name !== next.name ||
          current.format !== 'agent-skill' ||
          typeof current.content !== 'string'
        )
          continue;
        const before = digest(current.content);
        if (!previousStockBodies.has(before)) continue;
        const revision = (current.revision || 0) + 1;
        store.put('skill', owner, {
          ...current,
          content: next.content,
          revision,
          updatedAt: new Date().toISOString(),
        });
        changed.push({ id: current.id, before, after: digest(next.content), revision });
      }
      store.put('skill-upgrade', owner, {
        id,
        changed,
        at: new Date().toISOString(),
        policy: 'exact-stock-body-and-identity-only',
      });
    }
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}
