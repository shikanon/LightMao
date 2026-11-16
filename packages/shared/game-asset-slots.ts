import { z } from 'zod';

export const slotMediaTypes: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};
export const gameAssetSlotToolNames = ['list_game_asset_slots', 'edit_game_asset_slot'] as const;

const assetPath = z.string().min(1).max(400);
export const previewAssetCheck = z
  .object({ path: assetPath, sha256: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
export type PreviewAssetCheck = z.infer<typeof previewAssetCheck>;
const name = z.string().trim().min(1).max(100);
const version = { slotId: z.uuid(), revision: z.number().int().min(1) };
export const gameAssetSlotAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), name, path: assetPath }).strict(),
  z
    .object({ action: z.literal('add'), ...version, sourcePath: assetPath, name: name.optional() })
    .strict(),
  z
    .object({ action: z.literal('apply'), ...version, number: z.number().int().positive() })
    .strict(),
  z.object({ action: z.literal('undo'), ...version }).strict(),
]);
export type GameAssetSlotAction = z.infer<typeof gameAssetSlotAction>;

export interface GameAssetSlotCandidate {
  number: number;
  name: string;
  sourcePath: string;
  sha256: string;
  bytes: number;
}

export interface GameAssetSlot {
  id: string;
  projectId: string;
  name: string;
  path: string;
  mime: string;
  active: number;
  revision: number;
  candidates: GameAssetSlotCandidate[];
  canUndo: boolean;
  status: 'ready' | 'pending';
}
