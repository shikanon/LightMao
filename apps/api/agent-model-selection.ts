import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Store } from '../../packages/shared/store.ts';
import type { ModelConfig, User } from '../../packages/shared/types.ts';
import {
  agentModelRouting,
  selectableAgentModelIds,
} from '../../packages/shared/agent-model-routing.ts';

const selection = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('configured'), revision: z.number().int().nonnegative() }).strict(),
  z.object({ mode: z.literal('smart'), revision: z.number().int().nonnegative() }).strict(),
  z
    .object({
      mode: z.literal('fixed'),
      modelId: z.enum(selectableAgentModelIds),
      revision: z.number().int().nonnegative(),
    })
    .strict(),
]);
export class AgentModelSelectionService {
  constructor(
    private store: Store,
    private model: () => ModelConfig,
  ) {}
  read(owner: string) {
    const stored =
      this.store.get<{ id: string; selection: unknown }>('agent-model-selection', owner, owner) ||
      // Read the earlier single-row representation only for its actual owner.
      this.store.get<{ id: string; selection: unknown }>('agent-model-selection', 'current', owner);
    return agentModelRouting(this.model(), stored ? selection.parse(stored.selection) : undefined);
  }
  // Bootstrap and inference must agree even if two lanes select different models.
  forRequest(owner: string, taskModel: unknown) {
    if (taskModel === undefined) return this.read(owner);
    const modelId = z.enum(selectableAgentModelIds).parse(taskModel);
    return {
      ...agentModelRouting(this.model(), { mode: 'fixed', modelId, revision: 0 }),
      taskModelId: modelId,
    };
  }
  register(
    app: FastifyInstance,
    actor: (req: object) => User,
    audit: (actor: string, action: string, detail: string) => unknown,
  ) {
    app.get('/api/model-selection', async (req) => this.read(actor(req).id));
    app.patch('/api/model-selection', async (req) => {
      const owner = actor(req).id,
        input = selection.parse(req.body);
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        const current = this.read(owner);
        if (current.revision !== input.revision)
          throw Object.assign(Error('模型选择已变化，请刷新后再选择；当前请求未改变设置'), {
            statusCode: 409,
          });
        this.store.put('agent-model-selection', owner, {
          id: owner,
          selection: { ...input, revision: input.revision + 1 },
        });
        audit(
          owner,
          'agent-model-selection.update',
          input.mode + (input.mode === 'fixed' ? ':' + input.modelId : ''),
        );
        this.store.db.exec('COMMIT');
        return this.read(owner);
      } catch (error) {
        this.store.db.exec('ROLLBACK');
        throw error;
      }
    });
  }
}
