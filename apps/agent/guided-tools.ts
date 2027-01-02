import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { StreamFunction, ToolCall } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { isGuidedTool } from './capability-guides.ts';

const invoke = 'invoke_capability';
const gateway: AgentTool = {
  name: invoke,
  label: '调用技能工具',
  description:
    '执行当前可用的技能工具。用 search_capabilities 查找，read_skill_resource({skillId,tool}) 查参数。',
  parameters: Type.Object(
    {
      tool: Type.String({ minLength: 1, maxLength: 200 }),
      arguments: Type.Object({}, { additionalProperties: true }),
    },
    { additionalProperties: false },
  ),
  // Only a declaration. Never dispatch from inside a generic tool handler:
  // Pi must run preparation, validation, scheduling and all guards on the real tool.
  async execute() {
    throw Error('工具不可用或调用格式有误。请重新搜索本轮可用工具。');
  },
};

// Keep the decision in the running model. These instructions survive context
// compaction without scheduling extra turns or injecting search results.
export function discoveryPolicy(role: 'plan' | 'main' | 'child', compact = false) {
  if (compact && role === 'main')
    return '用户指定优先。经验有条件，失效换假设做小验证，未知先查单勿重发。索引不全。按需用 search_capabilities 查能力，project_memory 查经验。read_skill_resource 查章节或参数，不授权。按声明用 invoke_capability({tool,arguments})，其他用 load_capabilities。';
  const memory = role === 'child' ? 'read_subagent_memory 查本任务的经验' : 'project_memory 查项目经验';
  const planning = role === 'plan'
    ? '规划时从交付目标和验收条件推断隐含需求。即使能自行完成，也评估关键步骤借助专业能力或已有经验能否明显提高质量、节省成本或减少试错。值得比较且方案不明时，按子目标查找。'
    : '';
  return '优先用户指定的技能。' + planning +
    '索引不全。按需用 search_capabilities 找技能和工具，' + memory + '。' +
    '经验的适用条件可能不全。先看当前证据，条件不符、触及退出条件或试用失败就放下旧方法，保留已验证成果，换假设做最小验证。外部结果未知或处理中先查原单，勿换渠道重发。' +
    (role === 'child' ? '受阻交接时保留失败回执、未决项和可区分原因的下一步。' : '') +
    '用 read_skill_resource 只读需要的技能、章节或单个工具参数。技能不授权。' +
    '技能工具用 invoke_capability({tool,arguments})，以本轮声明为准。' +
    (role === 'main' ? '未映射的工具可在提供 load_capabilities 时按需加载。' : '');
}

// Emit one advisory alongside a real check result. This does not request a
// turn, run discovery, change acceptance or interpret a user's words.
export class QualityDiscovery {
  private state: 'initial' | 'pending' | 'shown' = 'initial';

  noteGap = () => {
    if (this.state === 'initial') this.state = 'pending';
  };

  reset() {
    this.state = 'initial';
  }

  take(tools: readonly Pick<AgentTool, 'name'>[]) {
    if (this.state !== 'pending' || !tools.some(t => t.name === 'search_capabilities')) return '';
    this.state = 'shown';
    return '检查发现交付差距。根据反馈判断能否直接修复。经验失效时记清失败事实与未知项，换一个能解释差距的假设、数据源或实现路径，先做能区分原因的小验证。可按具体差距用 search_capabilities 探索其他能力。遵守指定方法和重试限制，修复后按原标准复验。' +
      (tools.some(t => t.name === 'record_progress') ?
        '若实际采用了经验，可随 record_progress 的 experience 附本轮使用和失败检查回执，勿为此重试。' : '');
  }
}

/** Keep candidate declarations only until the host has selected its targeted
 * request. If no claim succeeds, discard them before sending the ordinary turn. */
export const childGuidedTool = (name: string) =>
  name !== 'read_subagent_memory' && isGuidedTool(name);

export function guidedDeclarations(
  tools: readonly AgentTool[],
  candidates: readonly string[] = [],
  guided = isGuidedTool,
) {
  const direct = tools.filter((tool) => !guided(tool.name));
  if (direct.length === tools.length) return direct;
  return [
    ...direct,
    gateway,
    ...tools.filter((t) => guided(t.name) && candidates.includes(t.name)),
  ];
}

export function ordinaryPayload(payload: unknown, guided = isGuidedTool) {
  const wire = payload as { tools?: { function?: { name?: string } }[] };
  if (!wire?.tools?.some((t) => t.function?.name === invoke)) return payload;
  return { ...wire, tools: wire.tools.filter((t) => !guided(t.function?.name ?? '')) };
}

export function resolveGuidedCall(call: ToolCall): ToolCall {
  if (call.name !== invoke || call.argumentsError) return call;
  const { tool, arguments: args } = call.arguments;
  if (
    typeof tool !== 'string' ||
    !isGuidedTool(tool) ||
    Object.keys(call.arguments).length !== 2 ||
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args)
  )
    return call;
  return { ...call, name: tool, arguments: args as ToolCall['arguments'] };
}

/** Project history for both Chat Completions and Responses. Keep archived
 * calls, permissions, accounting, tool IDs and receipts in native form. */
export function guidedStream(stream: StreamFunction, guided = isGuidedTool): StreamFunction {
  return (model, context, options) => {
    let declared = false;
    const messages = context.messages.map((message) => {
      if (message.role === 'toolResult' && guided(message.toolName))
        return { ...message, toolName: invoke };
      if (message.role !== 'assistant') return message;
      return {
        ...message,
        content: message.content.map((part) =>
          part.type === 'toolCall' && guided(part.name)
            ? { ...part, name: invoke, arguments: { tool: part.name, arguments: part.arguments } }
            : part,
        ),
      };
    });
    const response = stream(
      model,
      { ...context, messages },
      {
        ...options,
        onPayload: async (payload, m) => {
          const wire = (await options?.onPayload?.(payload, m)) ?? payload;
          const tools = (wire as { tools?: { function?: { name?: string } }[] }).tools;
          declared = !!tools?.some((t) => t.function?.name === invoke);
          return wire;
        },
      },
    );
    // Pi consumes result() after the final stream event and resolves names
    // exclusively against this request's executable set. Never replay a call.
    const result = response.result().then((message) =>
      !declared
        ? message
        : {
            ...message,
            content: message.content.map((part) =>
              part.type === 'toolCall' ? resolveGuidedCall(part) : part,
            ),
          },
    );
    response.result = () => result;
    return response;
  };
}
