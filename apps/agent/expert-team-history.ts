import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Run } from '../../packages/shared/types.ts';

/** Across scopes keep the conversation, but don't replay tool calls, results,
 * reasoning, or system instructions that were loaded for a different scope. */
export function expertTeamHistory(runs: Run[], visibleRuns: ReadonlySet<string>) {
  const boundaries = runs
    .map((run) => ({ at: Date.parse(run.startedAt), visible: visibleRuns.has(run.id) }))
    .sort((a, b) => a.at - b.at);
  return (messages: AgentMessage[]): AgentMessage[] => messages.flatMap<AgentMessage>((message) => {
    if (message.role === 'user') return [message];
    if (message.role === 'system') {
      const sections = message.sections;
      if (!sections) return [];
      // Missing sections must stay absent. The SDK treats an explicit undefined
      // as a section update and tries to render it as text at preflight.
      const visibleSections: Record<string, string> = {};
      for (const key of ['sampleConversation', 'interruptedRun', 'runOutcome']) {
        const value = sections[key];
        if (typeof value === 'string' && value) visibleSections[key] = value;
      }
      return Object.keys(visibleSections).length
        ? [{ role: 'system', content: '', timestamp: message.timestamp, sections: visibleSections }]
        : [];
    }
    if (message.role === 'assistant' && message.provider === 'lightmao-context') return [];
    const visible = boundaries.findLast((boundary) => boundary.at <= message.timestamp)?.visible;
    if (visible) return [message];
    if (message.role !== 'assistant') return [];
    const content = message.content.filter((part) => part.type === 'text');
    return content.length ? [{ ...message, content, stopReason: 'stop' }] : [];
  });
}
