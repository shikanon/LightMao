import { memoryContentSha } from './memory-evidence.ts';

function locator(args: unknown) {
  if (!args || typeof args !== 'object' || 'trial' in args || !('source' in args)) return;
  const src = args.source;
  if (!src || typeof src !== 'object') return;
  const { kind, ref, quote, range } = src as Record<string, unknown>;
  if (kind !== 'tool' && kind !== 'message') return;
  return memoryContentSha(JSON.stringify([kind, ref, quote, range]));
}

/** Run-local rejection cache. Only remember bad evidence locators, never an
 * authorization, permission error, or transient failure. */
export class ProposalGuard {
  private readonly rejected = new Set<string>();
  constructor(private readonly messageId?: string) {}

  failure(args: unknown, error: string) {
    if (
      !/原始证据在当前会话中不可用|该工具归档不在当前请求的可见运行范围|source\.(?:ref|range|kind|quote)[:.]/u.test(
        error,
      )
    )
      return;
    const key = locator(args);
    if (!key) return;
    if (this.rejected.size < 16) this.rejected.add(key);
    return this.reason(args);
  }

  reason(args: unknown) {
    const key = locator(args);
    if (!key || !this.rejected.has(key)) return;
    return (
      '来源无效，不要重复提交或猜测引用。' +
      (this.messageId
        ? '若原文来自本轮用户消息，source.kind=message，ref=' + this.messageId + '。'
        : '') +
      '用唯一逐字引文或准确范围，工具证据需原始工具回执。无可核实证据就跳过提议，继续原任务。'
    );
  }
}
