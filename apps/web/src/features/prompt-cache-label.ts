import type { PromptCacheUsage } from '../../../../packages/shared/chat-usage';

const number = new Intl.NumberFormat('zh-CN');

export function promptCacheLabel({
  cachedPromptTokens,
  promptTokens,
}: PromptCacheUsage | Record<string, unknown>): string {
  if (typeof cachedPromptTokens !== 'number') return '厂商未返回命中用量';
  const n = number.format(cachedPromptTokens);
  const counts =
    typeof promptTokens !== 'number'
      ? `${n} Token`
      : `${n} / ${number.format(promptTokens)} 输入 Token`;
  return cachedPromptTokens > 0 ? `命中 ${counts}` : `未命中（${counts}）`;
}
