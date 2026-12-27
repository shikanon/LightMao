import { textPageLimit } from './read-page-limit.ts';
import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { WebGuidance } from './web-guidance.ts';
import type { IsolatedExecutor } from './isolation.ts';
export function createWebGuidanceTools(input: {
  executor: IsolatedExecutor; allowed: readonly string[]; authorize: (name: string) => Promise<void>;
}): AgentTool[] {
  const service = new WebGuidance(input.executor);
  return [
    {
      name: 'search_web_guidance', label: '搜索官方Web指南',
      description: 'Search pinned official Modern Web Guidance offline. Returns guide IDs and descriptions with provenance. Read relevant guides on demand; no execution or permission grant.',
      parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false }),
      execute: async (_: string, args: unknown, signal?: AbortSignal) => {
        await input.authorize('search_web_guidance');
        const result = await service.search(args, signal);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: result.source };
      },
    },
    {
      name: 'read_web_guidance',
      prepareArguments: textPageLimit.prepareArguments,
      label: '分页读取官方Web指南',
      description: 'Retrieve one original official guide by ID, paged to 4000 characters with full-text SHA. Continue with nextOffset and expectedSha256. Preserve upstream feature refusals; never edit policy or read raw files to bypass.',
      parameters: Type.Object({
        id: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,100}$' }),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: textPageLimit.parameter,
        expectedSha256: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
      }, { additionalProperties: false }),
      execute: async (_: string, args: unknown, signal?: AbortSignal) => {
        await input.authorize('read_web_guidance');
        const result = await service.read(args, signal);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
          details: 'error' in result ? { ...result.source, failed: true, outcome: 'failed' } : result.source,
        };
      },
    },
  ].filter(tool => input.allowed.includes(tool.name));
}
