import { z } from 'zod';
import { gameExpertTeam } from './expert-teams.ts';

export const capabilityScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('global') }).strict(),
  z.object({ kind: z.literal('project'), projectId: z.uuid() }).strict(),
  z.object({ kind: z.literal('expert-team'), expertTeamId: z.literal(gameExpertTeam.id) }).strict(),
]);
