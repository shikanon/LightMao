import { z } from 'zod';
import { expertTeamIds } from './expert-teams.ts';

export const expertTeamIdSchema = z.enum(expertTeamIds);
export const expertTeamChoiceSchema = z.enum(['project', 'none', ...expertTeamIds]);
export const capabilityScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('global') }).strict(),
  z.object({ kind: z.literal('project'), projectId: z.uuid() }).strict(),
  z.object({ kind: z.literal('expert-team'), expertTeamId: expertTeamIdSchema }).strict(),
]);
