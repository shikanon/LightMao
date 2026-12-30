import { z } from 'zod';
import type { ChatMessage } from '../../packages/shared/types.ts';
import { memoryContentSha } from './memory-evidence.ts';

export const memoryDirectiveSchema = z
  .object({
    action: z.enum([
      'remember',
      'correct',
      'observe',
      'feedback',
      'session',
      'turn',
      'resetSession',
      'resetTurn',
    ]),
    quote: z.string().trim().min(1).max(1200),
    title: z.string().trim().min(1).max(100).optional(),
    value: z.string().trim().min(1).max(600).optional(),
    previous: z.string().trim().min(1).max(600).optional(),
    noteId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/)
      .optional(),
    temporary: z.boolean().optional(),
  })
  .strict();
export type MemoryDirective = z.infer<typeof memoryDirectiveSchema>;
export type Receipt = NonNullable<ChatMessage['memoryDirective']>;
export function currentMemorySource(
  messages: readonly ChatMessage[],
  allowed: readonly string[],
  runId: string,
) {
  const message = messages.findLast(
    (m) => m.role === 'user' && allowed.includes(m.id) && (!m.steering || m.steering.applied),
  );
  if (
    !message ||
    message.origin ||
    message.sample ||
    (message.steering?.resumedBy ?? message.runId) !== runId
  )
    return;
  return message;
}

export function localDirective(d?: MemoryDirective) {
  if (!d?.title) return;
  const scope =
    d.action === 'session' || d.action === 'resetSession'
      ? 'session'
      : d.action === 'turn' || d.action === 'resetTurn'
        ? 'turn'
        : undefined;
  if (!scope) return;
  return {
    title: d.title,
    text: d.value ?? '',
    scope,
    reset: d.action === 'resetSession' || d.action === 'resetTurn',
  } as const;
}

// Only literal spans in the current authenticated user message can set a value.
// Neither the assistant's paraphrase nor text copied to a fork grants authority.
export function bindMemoryDirective(
  message: Pick<ChatMessage, 'text' | 'id' | 'role' | 'origin' | 'sample'>,
  sessionId: string,
  raw: unknown,
): Receipt {
  const d = memoryDirectiveSchema.parse(raw);
  if (
    message.role !== 'user' ||
    message.origin ||
    message.sample ||
    !message.text.includes(d.quote) ||
    message.text.indexOf(d.quote) !== message.text.lastIndexOf(d.quote)
  )
    throw Error('记忆操作需要当前用户本人消息中唯一的完整原句。');
  const local = localDirective(d);
  if (d.action === 'feedback') {
    if (
      (d.noteId && !d.quote.includes('[memory:' + d.noteId + ']')) ||
      d.title ||
      d.value ||
      d.previous
    )
      throw Error('反馈必须对应本次原句中的记忆编号或上次回答的唯一引用。');
  } else {
    if (
      !d.title ||
      !d.quote.includes(d.title) ||
      d.noteId ||
      (d.previous &&
        (d.action !== 'correct' || !d.quote.includes(d.previous) || d.previous === d.value)) ||
      (local?.reset || d.action === 'observe' ? !!d.value : !d.value || !d.quote.includes(d.value))
    )
      throw Error('名称、原值和新值都必须逐字出自本次指令。恢复默认和经验观察不填写新值。');
    if (
      local &&
      (d.title.length > 60 ||
        /[\p{Cc}=：:]/u.test(d.title) ||
        (d.value && (d.value.length > 180 || /[\p{Cc}\u2028\u2029]/u.test(d.value))))
    )
      throw Error('局部约定的名称或内容格式不正确。');
    if (!local && d.quote.length < 8) throw Error('项目记忆需要至少 8 个字符的完整原句。');
  }
  return { ...d, sessionId, messageId: message.id, sha256: memoryContentSha(message.text) };
}

export function readMemoryDirective(
  text: string,
  raw: unknown,
  messageId: string,
  sessionId?: string,
) {
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return;
    }
  }
  if (!raw || typeof raw !== 'object') return;
  const { sha256, sessionId: source, messageId: id, ...fields } = raw as Receipt;
  if (
    id !== messageId ||
    !source ||
    (sessionId && source !== sessionId) ||
    sha256 !== memoryContentSha(text)
  )
    return;
  try {
    return bindMemoryDirective({ id, text, role: 'user' }, source, fields);
  } catch {
    return;
  }
}
