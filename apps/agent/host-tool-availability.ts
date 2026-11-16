const opening = '<lightmao-host-tools>\n';
const closing = '\n</lightmao-host-tools>';
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const names = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(name => typeof name === 'string' && name.length > 0) &&
  new Set(value).size === value.length;

function blocked(): never {
  throw Object.assign(new Error('当前宿主工具说明与最终请求无法一致绑定；没有发送模型请求。'), {
    code: 'HOST_TOOL_AVAILABILITY_INVALID',
    submission: 'not_started',
    noAutomaticRetry: true,
  });
}

/** Render both the current declaration and its loaded pool before Main's
 * history budgeting. Broad requests therefore retain exact wire measurement. */
export function hostToolAvailabilitySection(host: Record<string, unknown>, tools: readonly string[]) {
  const broad = names(host.tools) && tools.length === host.tools.length &&
    tools.every(name => (host.tools as string[]).includes(name));
  return opening + JSON.stringify({
    ...host,
    tools,
    ...(!broad ? { availableTools: host.tools } : {}),
    instruction: broad
      ? '这是宿主当前请求实际声明的已授权工具，随阶段和加载状态更新。旧阶段的not found和旧摘要不能覆盖当前列表，也不能由此认定工具注册损坏。仅使用当前工具；需要刷新计划时先update_plan，保存后自动恢复正常工具。按当前工具真实核验结果，再判断是否阻塞；不能复制过期错误作为本轮事实。'
      :
      'tools是本次最终请求实际声明的工具；availableTools仅记录宿主本阶段已加载的候选工具。' +
      '仅按当前function声明的参数、路径和范围调用，聚焦声明外的工具或其他目标不能在本次调用。' +
      '每次请求按当前状态重新选择工具，后续是否恢复以新声明为准。' +
      '旧阶段的not found和旧摘要不能覆盖当前声明，也不能由此认定工具注册损坏。' +
      '按当前工具真实核验结果判断是否阻塞，不能复制过期错误作为本轮事实。',
  }).replaceAll('<', '\\u003c') + closing;
}

/** The section is supplied by Main's current host closure, never discovered in
 * model text. Change only its explanation; declarations and dispatch guards
 * remain authoritative. Reapplying before Trace is exact and idempotent. */
export function hostToolAvailabilityPayload<T>(payload: T, runId: string, section?: string): T {
  if (section === undefined) return payload;
  if (!section.startsWith(opening) || !section.endsWith(closing)) blocked();
  let host: unknown;
  try { host = JSON.parse(section.slice(opening.length, -closing.length)); }
  catch { blocked(); }
  if (!object(host) || host.protocol !== 'LIGHTMAO_HOST_TOOLS_V1' ||
      host.runId !== runId || !names(host.tools)) blocked();
  if (!object(payload) || !Array.isArray(payload.messages) ||
      (payload.tools !== undefined && !Array.isArray(payload.tools))) blocked();
  const declared = (payload.tools ?? []) as unknown[];
  const tools: string[] = [];
  for (const tool of declared) {
    if (!object(tool) || tool.type !== 'function' || !object(tool.function) ||
        typeof tool.function.name !== 'string' || !host.tools.includes(tool.function.name)) blocked();
    tools.push(tool.function.name);
  }
  if (!names(tools)) blocked();
  const replacement = JSON.stringify(tools) === JSON.stringify(host.tools)
    ? section : hostToolAvailabilitySection(host, tools);
  const originalMessages = payload.messages;
  let matches = 0;
  const messages = originalMessages.map((message: unknown) => {
    if (!object(message) || message.role !== 'system' || typeof message.content !== 'string')
      return message;
    const anchors = section === replacement ? [section] : [section, replacement];
    let content = message.content;
    for (const anchor of anchors) {
      const at = message.content.indexOf(anchor);
      if (at < 0) continue;
      if (message.content.indexOf(anchor, at + anchor.length) >= 0) blocked();
      matches++;
      content = message.content.slice(0, at) + replacement +
        message.content.slice(at + anchor.length);
    }
    return content === message.content ? message : { ...message, content };
  });
  if (matches !== 1) blocked();
  if (messages.every((message, index) => message === originalMessages[index])) return payload;
  return { ...payload, messages } as T;
}
