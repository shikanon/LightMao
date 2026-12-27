import { randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import { nonblank } from './workflow-contract.ts';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';

const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (s) =>
        safeDiagnosticText(s, max) === s &&
        !/ark-[\w-]{12,}|密码|密钥|验证码|cookie|password|token|api.?key|授权权限|批准付款/i.test(
          s,
        ),
      '问题和选项不能包含凭据或授权要求',
    );
const form = z
  .object({
    question: line(240),
    options: z
      .array(line(120))
      .min(2)
      .max(4)
      .refine((xs) => new Set(xs).size === xs.length),
  })
  .strict();
const answerSchema = z.union([
  z.object({ id: z.uuid(), index: z.number().int().min(0).max(3) }).strict(),
  z.object({ id: z.uuid(), customText: z.string().trim().min(1).max(4000) }).strict(),
]);
type Answer = z.infer<typeof answerSchema>;
type Request = {
  owner: string;
  choice: { id: string; question: string; options: string[] };
  resolve: (answer: Answer) => void;
};

/** Ephemeral, cancellable preference. This result never updates access grants,
 * persistent user instructions or the user's Goal contract. */
export class UserDecisions {
  private pending = new Map<string, Request>();
  current(owner: string, run: string) {
    const item = this.pending.get(run);
    return item?.owner === owner ? item.choice : undefined;
  }
  answer(owner: string, run: string, body: unknown) {
    const choice = answerSchema.parse(body);
    const item = this.pending.get(run);
    if (!item || item.owner !== owner || item.choice.id !== choice.id ||
        ('index' in choice && choice.index >= item.choice.options.length))
      throw Object.assign(Error('本次选择已失效，请查看当前会话。'), { statusCode: 409 });
    item.resolve(choice);
    return { ok: true };
  }
  tool(
    owner: string,
    run: string,
    parent: AbortSignal,
    emit: (type: string, data: Record<string, unknown>) => void,
  ): AgentTool {
    const asked = new Set<string>();
    return {
      name: 'request_user_choice',
      label: '等待用户选择',
      executionMode: 'sequential',
      description:
        '仅在已穷尽可行路径，确需用户决定取舍时，单独调用并等待选择。先推进不受影响的工作。界面会自动提供“其他”输入框，用户可自行回答，选项只列具体方案。只询问具体偏好，不索取敏感信息，不代替权限、登录或付费确认。',
      parameters: Type.Object(
        {
          question: nonblank(240),
          options: Type.Array(nonblank(120), {
            minItems: 2,
            maxItems: 4,
            uniqueItems: true,
          }),
        },
        { additionalProperties: false },
      ),
      execute: async (_id, raw, signal) => {
        const stop = signal ? AbortSignal.any([parent, signal]) : parent;
        stop.throwIfAborted();
        const { question, options } = form.parse(raw);
        if (this.pending.has(run) || asked.has(question))
          throw Error('已有相同或待处理的选择，请结合已有回复继续。');
        const id = randomUUID();
        asked.add(question);
        let abort: () => void = () => {};
        try {
          const answer = await new Promise<Answer>((resolve, reject) => {
            abort = () => reject(stop.reason);
            stop.addEventListener('abort', abort, { once: true });
            this.pending.set(run, {
              owner,
              choice: { id, question, options },
              resolve: (reply) => {
                this.pending.delete(run);
                resolve(reply);
              },
            });
            emit('decision.requested', { id, question, options });
          });
          stop.throwIfAborted();
          emit('decision.answered', { id });
          const data = {
            ...('index' in answer
              ? { selection: options[answer.index], index: answer.index }
              : { selection: answer.customText, index: null, custom: true }),
            grantsPermissions: false,
            grantsAcceptance: false,
          };
          return { content: [{ type: 'text', text: JSON.stringify(data) }], details: data };
        } finally {
          stop.removeEventListener('abort', abort);
          if (this.pending.get(run)?.choice.id === id) this.pending.delete(run);
        }
      },
    };
  }
}
