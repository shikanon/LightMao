import {
  REQUEST_CONTEXT_RESERVE_TOKENS,
  workingContextWindow,
  workingOutputTokenBudget,
} from '../../packages/shared/model-budget.ts';

/**
 * Early, recoverable guard for tool outputs that are too large to be delivered
 * to the model in a single turn.
 *
 * The archive projection already caps the text the model sees, but its generic
 * fallback is a lossy head/tail excerpt. When the RAW output is larger than the
 * conservative per-turn input ceiling, we replace that silent compression with
 * an explicit TOOL_OUTPUT_TOO_LARGE error that tells the model how to page,
 * narrow the query, or spill the output to a project file. The full raw result
 * is still persisted in tool-payload and remains readable via read_tool_result.
 *
 * Sizing uses UTF-8 bytes as a conservative upper bound on tokens, matching
 * model-request-budget.ts (the same convention used for the 413 guard).
 */

export const TOOL_OUTPUT_TOO_LARGE_CODE = 'TOOL_OUTPUT_TOO_LARGE';

/** Never block outputs smaller than this even for tiny/unknown windows. */
export const MIN_TOOL_OUTPUT_GUARD_BYTES = 8000;

export interface ToolOutputMeasure {
  textChars: number;
  utf8Bytes: number;
  /** Conservative upper-bound token estimate (UTF-8 bytes). */
  upperBoundTokens: number;
}

export interface ToolOutputGuardPolicy {
  /** Raw UTF-8 bytes (== conservative token upper bound) one output may have. */
  maxOutputBytes: number;
  modelId?: string;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
}

export interface ToolOutputGuardDecision {
  blocked: boolean;
  code: typeof TOOL_OUTPUT_TOO_LARGE_CODE;
  measure: ToolOutputMeasure;
  limitBytes: number;
  /** Stable, machine-readable receipt persisted on ToolDetail. */
  receipt: {
    code: typeof TOOL_OUTPUT_TOO_LARGE_CODE;
    originalChars: number;
    originalUtf8Bytes: number;
    inputLimitBytes: number;
  };
}

export function measureToolOutputText(text: string): ToolOutputMeasure {
  const utf8Bytes = Buffer.byteLength(text, 'utf8');
  return { textChars: text.length, utf8Bytes, upperBoundTokens: utf8Bytes };
}

/**
 * Derive the largest single tool output that can plausibly fit in one model
 * request: the effective working context window minus the protocol reserve and
 * the configured output budget.
 */
export function toolOutputGuardPolicy(config?: {
  modelId?: string;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
}): ToolOutputGuardPolicy {
  const modelId = config?.modelId;
  const contextWindowTokens = workingContextWindow(modelId, config?.contextWindowTokens);
  const outputBudget = workingOutputTokenBudget(
    contextWindowTokens,
    config?.maxOutputTokens,
    modelId,
  );
  const inputCeilingTokens = Math.max(
    MIN_TOOL_OUTPUT_GUARD_BYTES,
    contextWindowTokens - REQUEST_CONTEXT_RESERVE_TOKENS - outputBudget,
  );
  return {
    maxOutputBytes: inputCeilingTokens,
    modelId,
    contextWindowTokens,
    maxOutputTokens: config?.maxOutputTokens,
  };
}

export function evaluateToolOutputGuard(
  text: string,
  policy: ToolOutputGuardPolicy,
  options: {
    /** Certified exact page / dedicated bounded projection already caps size. */
    certifiedBounded?: boolean;
    isError?: boolean;
  } = {},
): ToolOutputGuardDecision {
  const measure = measureToolOutputText(text);
  const blocked =
    !options.isError &&
    options.certifiedBounded !== true &&
    measure.utf8Bytes > policy.maxOutputBytes;
  return {
    blocked,
    code: TOOL_OUTPUT_TOO_LARGE_CODE,
    measure,
    limitBytes: policy.maxOutputBytes,
    receipt: {
      code: TOOL_OUTPUT_TOO_LARGE_CODE,
      originalChars: measure.textChars,
      originalUtf8Bytes: measure.utf8Bytes,
      inputLimitBytes: policy.maxOutputBytes,
    },
  };
}

function toolSpecificRemediation(name: string): string {
  const tool = name.startsWith('mcp__') ? name.slice('mcp__'.length) : name;
  if (tool === 'read_file' || tool === 'read_file_page' || tool === 'read_file_json') {
    return '用 offset/limit 逐页读取原文（每页最多 4000 字符，跟随 nextOffset），或用 line 定位行区间；也可先用 search_project 缩小范围。';
  }
  if (tool === 'search_project') {
    return '收窄 query、glob 或 path 后重试，并使用返回的 cursor/nextOffset 翻页，不要一次取全部匹配。';
  }
  if (tool === 'read_engine_log' || tool === 'run_godot') {
    return '用 read_engine_log 传入 jobId 与 offset/limit 分页读取日志（每页最多 4000 字符），不要重复运行 run_godot。';
  }
  if (tool === 'read_session_history') {
    return '用 query/messageId 过滤，或用 offset/limit 分页读取会话历史。';
  }
  if (tool === 'read_subagent_log' || tool === 'read_subagent_memory' ||
    tool === 'read_subagent_task_context') {
    return '用 offset/limit/query 分页或过滤子Agent日志/记忆/上下文。';
  }
  if (tool === 'read_playtest_log' || tool === 'run_browser_playtest' ||
    tool === 'run_godot_playtest') {
    return '用 read_playtest_log 的 offset/limit 分页读取日志，或收窄 playtest/filter 参数。';
  }
  if (tool === 'read_web_guidance' || tool === 'read_skill_resource') {
    return '用 offset/limit 或 section/query 分段读取该资源。';
  }
  if (tool === 'read_tool_result') {
    return '缩小 limit 或用 query 过滤后按 offset 继续分页。';
  }
  return '收窄该工具的参数（offset/limit/query/cursor/过滤条件）后重试；若工具支持把结果写入项目内文件（outputPath/outFile 等），先落盘，再用 read_file 的 offset/limit 分页读取。';
}

/**
 * Build the model-facing, recoverable error text. Never includes the oversized
 * body; it only carries measurements, the archive ref, and concrete next steps.
 */
export function buildToolOutputTooLargeText(input: {
  name: string;
  decision: ToolOutputGuardDecision;
  ref: string;
}): string {
  const { name, decision, ref } = input;
  const { measure, limitBytes } = decision;
  return [
    `工具输出超过当前模型单轮输入上限，已提前拦截，未把超大原文送入上下文。`,
    `code: ${TOOL_OUTPUT_TOO_LARGE_CODE}`,
    `tool: ${name}`,
    `size: ${measure.textChars} 字符 / ${measure.utf8Bytes} UTF-8 字节（保守上界约 ${measure.upperBoundTokens} tokens）`,
    `limit: 单工具输出保守上限 ${limitBytes} 字节（按当前模型上下文窗口与输出预算估算）`,
    `完整原始输出已归档，ref=${ref}；可用 read_tool_result({ ref: "${ref}", offset: 0, limit: 4000 }) 分页回读，不会重新执行该工具。`,
    `请不要用相同参数重复调用。按以下任一方式取数：`,
    `1) ${toolSpecificRemediation(name)}`,
    `2) 用 search_tool_result({ref,query}) 定位匹配，再用 read_tool_result 按返回的 view 和 offset 回读；`,
    `3) 让该工具把完整结果先写入项目内文件，再用 read_file 跟随 nextOffset 逐页读取。`,
  ].join('\n');
}
