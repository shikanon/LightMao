import { createHash } from 'node:crypto';
import { z } from 'zod';

/** Private build/host metadata. A project manifest or model argument is never
 * a catalogue authority. The worker must authenticate the actual project bytes
 * before assigning a path to this surface. */
export const packagedModuleSurfaceSchema = z.object({
  protocol: z.literal('packaged-esm-surface-v1'),
  engine: z.literal('threejs'), version: z.literal('0.187.0'),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  bytes: z.number().int().positive().max(4 * 1024 * 1024),
  names: z.array(z.string().min(1).max(100).regex(/^[a-z_$][a-z0-9_$]*$/iu)).min(1).max(512),
  namesSha256: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict().superRefine((v, ctx) => {
  if (JSON.stringify([...new Set(v.names)].sort()) !== JSON.stringify(v.names) ||
    createHash('sha256').update(JSON.stringify(v.names)).digest('hex') !== v.namesSha256)
    ctx.addIssue({ code: 'custom', message: '发行模块公开名称摘要不匹配' });
});
export type PackagedModuleSurface = z.infer<typeof packagedModuleSurfaceSchema>;
export type VerifiedPackagedModule = PackagedModuleSurface & { path: string };
export const packagedModuleLimits = { files: 4, bytes: 16 * 1024 * 1024 } as const;
