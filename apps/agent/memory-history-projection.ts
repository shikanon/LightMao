import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Session } from '../../packages/shared/types.ts';
import { parseLocalIntent, resetsIntent } from './memory-intent.ts';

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
  return messages.map((m, index): AgentMessage => {
    if (index >= current || m.role !== 'user') return m;
    const first =
      typeof m.content !== 'string' && m.content.length === 1 ? m.content[0] : undefined;
    const text =
      typeof m.content === 'string' ? m.content : first?.type === 'text' ? first.text : '';
    if (text.length > 300) return m;
    const intent = parseLocalIntent(text);
    if (!intent) return m;
    const label = inherited.has((m as Identity).lightmaoMessageId ?? '')
      ? '父会话的局部约定，不继承到此分支'
      : intent.scope === 'turn'
        ? '仅适用于原轮次，已失效'
        : resetsIntent(intent.text)
          ? '此操作已撤销会话覆盖。恢复默认是操作，不能填入业务字段。取本轮生效值，缺失时按名称查 project_memory'
          : '较早的会话约定，以本轮有效约定为准，未列出时按名称查询 project_memory';
    const marked = '【历史记录 · ' + label + '】\n' + text;
    return { ...m, content: first?.type === 'text' ? [{ ...first, text: marked }] : marked };
  });
}
