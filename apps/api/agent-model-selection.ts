import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Store } from '../../packages/shared/store.ts';
import type { ModelConfig, User } from '../../packages/shared/types.ts';
import {
  agentModelRouting,
  selectableAgentModelIds,
} from '../../packages/shared/agent-model-routing.ts';

const imageMode = z.enum(['auto', 'on', 'off']);
const imageSetting = z
  .object({
    mode: z.literal('image-input'),
    modelId: z.string().min(1).max(160),
    imageInput: imageMode,
    revision: z.number().int().nonnegative(),
  })
  .strict();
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
    const imageInputs = this.store.get<{
      id: string;
      values: Record<string, z.infer<typeof imageMode>>;
    }>('model-image-inputs', owner, owner)?.values;
    return agentModelRouting(
      this.model(),
      stored ? selection.parse(stored.selection) : undefined,
      imageInputs,
    );
  }
  // Bootstrap and inference must agree even if two lanes select different models.
  forRequest(owner: string, taskModel: unknown) {
    if (taskModel === undefined) return this.read(owner);
    const modelId = z.enum(selectableAgentModelIds).parse(taskModel);
    return {
      ...agentModelRouting(
        this.model(),
        { mode: 'fixed', modelId, revision: 0 },
        this.read(owner).imageInputs,
      ),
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
        input = z.union([selection, imageSetting]).parse(req.body);
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        const current = this.read(owner);
        if (current.revision !== input.revision)
          throw Object.assign(Error('模型选择已变化，请刷新后再选择；当前请求未改变设置'), {
            statusCode: 409,
          });
        if (input.mode === 'image-input') {
          if (
            ![...selectableAgentModelIds, current.configuredModel.modelId].includes(input.modelId)
          )
            throw Object.assign(Error('模型已变更，请刷新设置'), { statusCode: 409 });
          const values = new Map(Object.entries(current.imageInputs ?? {}));
          if (input.imageInput === 'auto') values.delete(input.modelId);
          else values.set(input.modelId, input.imageInput);
          this.store.put('model-image-inputs', owner, {
            id: owner,
            values: Object.fromEntries(values),
          });
        }
        const next =
          input.mode === 'image-input'
            ? {
                mode: current.mode,
                ...(current.mode === 'fixed' ? { modelId: current.modelId } : {}),
              }
            : input;
        this.store.put('agent-model-selection', owner, {
          id: owner,
          selection: { ...next, revision: input.revision + 1 },
        });
        audit(
          owner,
          'agent-model-selection.update',
          input.mode === 'image-input'
            ? input.modelId + ':' + input.imageInput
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
