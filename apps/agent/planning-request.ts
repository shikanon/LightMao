/** Force the host's existing plan-refresh gate at the wire boundary. This only
 * selects an already authorized function; it never grants or executes a tool. */
export function planningRequestPayload(
  payload: unknown,
  state: { needsPlanRefresh: boolean; progressReport?: boolean },
): Record<string, unknown> | undefined {
  if (!state.needsPlanRefresh || state.progressReport) return undefined;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const body = payload as Record<string, unknown>;
  const tools = body.tools;
  if (!Array.isArray(tools) || tools.length !== 1) return undefined;
  const tool = tools[0];
  if (
    !tool ||
    typeof tool !== 'object' ||
    tool.type !== 'function' ||
    !tool.function ||
    typeof tool.function !== 'object' ||
    tool.function.name !== 'update_plan'
  )
    return undefined;

  // The gateway accepts exactly one output-limit field. A compatible caller may
  // have used the alternative spelling before this bounded planning request.
  const { max_completion_tokens: _alternativeLimit, ...rest } = body;
  return {
    ...rest,
    tool_choice: { type: 'function', function: { name: 'update_plan' } },
    reasoning_effort: 'none',
    thinking: { type: 'disabled' },
    parallel_tool_calls: false,
    max_tokens: 8192,
  };
}
