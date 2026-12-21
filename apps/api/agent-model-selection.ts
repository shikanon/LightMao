import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentModelRouting, ModelConfig, User } from '../../packages/shared/types.ts';
import {
  agentModelRouting,
  mainReasoning,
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
const effort = z.enum(['none', 'low', 'high', 'max']);
const preferences = z.partialRecord(z.enum(selectableAgentModelIds), effort);
const change = z.union([
  selection,
  z
    .object({
      modelId: z.enum(selectableAgentModelIds),
      reasoningEffort: effort,
      revision: z.number().int().nonnegative(),
    })
    .strict(),
]);
type Stored = { id: string; selection: unknown; efforts?: unknown };
export class AgentModelSelectionService {
  constructor(
    private store: Store,
    private model: () => ModelConfig,
  ) {}
  private stored(owner: string) {
    return (
      this.store.get<Stored>('agent-model-selection', owner, owner) ||
      // Read the earlier single-row representation only for its actual owner.
      this.store.get<Stored>('agent-model-selection', 'current', owner)
    );
  }
  read(owner: string): AgentModelRouting {
    const stored = this.stored(owner);
    const routing = agentModelRouting(
      this.model(),
      stored ? selection.parse(stored.selection) : undefined,
    );
    const id = routing.roles.main.modelId;
    const efforts = preferences.parse(stored?.efforts ?? {});
    const known = selectableAgentModelIds.find((model) => model === id);
    if (known) routing.reasoning = mainReasoning(known, efforts[known]);
    return routing;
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
        input = change.parse(req.body);
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        const current = this.read(owner);
        if (current.revision !== input.revision)
          throw Object.assign(Error('模型选择已变化，请刷新后再选择；当前请求未改变设置'), {
            statusCode: 409,
          });
        const efforts = preferences.parse(this.stored(owner)?.efforts ?? {});
        let next;
        if ('reasoningEffort' in input) {
          if (input.modelId !== current.roles.main.modelId)
            throw Object.assign(Error('当前模型已切换，请重新选择思考深度'), { statusCode: 409 });
          if (!current.reasoning?.levels.includes(input.reasoningEffort))
            throw Object.assign(Error('当前模型不支持该思考深度'), { statusCode: 400 });
          efforts[input.modelId] = input.reasoningEffort;
          next =
            current.mode === 'fixed'
              ? { mode: current.mode, modelId: current.modelId }
              : { mode: current.mode };
        } else next = input;
        this.store.put('agent-model-selection', owner, {
          id: owner,
          selection: { ...next, revision: input.revision + 1 },
          efforts,
        });
        audit(
          owner,
          'agent-model-selection.update',
          'reasoningEffort' in input
            ? input.modelId + ':' + input.reasoningEffort
            : input.mode + (input.mode === 'fixed' ? ':' + input.modelId : ''),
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
