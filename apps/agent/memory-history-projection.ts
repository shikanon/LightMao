import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Session } from '../../packages/shared/types.ts';
import { readMemoryDirective, localDirective } from './memory-directive.ts';

/** Label historical instructions on the model wire only. Keep the user's
 * original text, message ids, checkpoint and transcript intact. */
export function projectLocalIntentHistory(
  messages: AgentMessage[],
  session: Pick<Session, 'messages' | 'forkPoint'>,
  runId: string,
) {
  type Identity = { lightmaoRunId?: string; lightmaoMessageId?: string };
  const current = messages.findIndex(
    (m) => m.role === 'user' && (m as Identity).lightmaoRunId === runId,
  );
  if (current <= 0) return messages;
  const boundary =
    session.forkPoint && session.messages.findIndex((m) => m.id === session.forkPoint);
  const inherited = new Set(
    typeof boundary === 'number' && boundary >= 0
      ? session.messages.slice(0, boundary + 1).map((m) => m.id)
      : [],
  );
  const byId = new Map(session.messages.map((m) => [m.id, m]));
  return messages.map((m, index): AgentMessage => {
    if (index >= current || m.role !== 'user') return m;
    const first =
      typeof m.content !== 'string' && m.content.length === 1 ? m.content[0] : undefined;
    const text =
      typeof m.content === 'string' ? m.content : first?.type === 'text' ? first.text : '';
    const record = byId.get((m as Identity).lightmaoMessageId ?? '');
    if (!record?.memoryDirective || record.role !== 'user' || record.origin || record.sample)
      return m;
    const intent = localDirective(
      readMemoryDirective(record.text, record.memoryDirective, record.id),
    );
    if (!intent) return m;
    const label = inherited.has((m as Identity).lightmaoMessageId ?? '')
      ? '父会话的局部约定，不继承到此分支'
      : intent.scope === 'turn'
        ? '仅适用于原轮次，已失效'
        : intent.reset
          ? '此操作已撤销会话覆盖。恢复默认是操作，不能填入业务字段。取本轮生效值，缺失时按名称查 project_memory'
          : '较早的会话约定，以本轮有效约定为准，未列出时按名称查询 project_memory';
    const marked = '【历史记录 · ' + label + '】\n' + text;
    return { ...m, content: first?.type === 'text' ? [{ ...first, text: marked }] : marked };
  });
}

/** Archive verification needs the original call arguments. Project prior
 * directives only on the final wire, after history.prepare verifies them. */
export function projectHistoricalMemoryCalls(messages: AgentMessage[], runId: string) {
  const current = messages.findIndex(
    (m) => m.role === 'user' && (m as { lightmaoRunId?: string }).lightmaoRunId === runId,
  );
  if (current <= 0) return messages;
  return messages.map((m, index): AgentMessage => {
    if (index >= current || m.role !== 'assistant') return m;
    return {
      ...m,
      content: m.content.map((part) =>
        part.type === 'toolCall' && part.name === 'load_capabilities' && part.arguments?.memory
          ? { ...part, arguments: {} }
          : part,
      ),
    };
  });
}
