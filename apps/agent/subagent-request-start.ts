import type { Agent, AgentMessage } from '@earendil-works/pi-agent-core';

/** Request assembly only. The caller must already authenticate recovery,
 * original source and a complete tool boundary; this grants no authority. */
export async function startSubagentRequest(
  agent: Pick<Agent, 'prompt' | 'continue'>,
  initialPrompt: string,
  restoredMessages?: readonly AgentMessage[],
) {
  const last = restoredMessages?.findLast(message => message.role !== 'system');
  if (!last) await agent.prompt(initialPrompt);
  else if (last.role === 'user' || last.role === 'toolResult') await agent.continue();
  else await agent.prompt(
    '继续当前子任务。按当前role_task_context回读完整原规格和当前约束，核对实际源码，保留原记忆和未验证项；不重放已执行的工具或结果未知的外部任务。',
  );
}
