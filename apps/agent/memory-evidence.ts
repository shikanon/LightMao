import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { ToolDetail } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import { bindSubagentMemory, SubagentMemoryService } from './subagent-memory.ts';

/**
 * A memory note's pointer to the immutable evidence that justifies it.
 * The quote is re-read and its inclusion + hash verified on every trust
 * decision (approval, correction, index projection).
 */
export type MemoryEvidenceSource = {
  kind: 'message' | 'tool' | 'child';
  sessionId: string;
  ref: string;
  quote: string;
  sha256: string;
  taskId?: string;
};

export const memoryContentSha = (value: string) =>
  createHash('sha256').update(value).digest('hex');

/**
 * Re-read the raw source text behind a memory citation. Returns undefined when
 * the source record is missing or the tool payload hash no longer matches.
 * Callers must additionally assert `text.includes(source.quote)`.
 */
export function readMemoryEvidence(
  store: Store,
  owner: string,
  project: string,
  s: MemoryEvidenceSource,
): string | undefined {
  if (s.kind === 'message') {
    const row = store.db
      .prepare(
        `SELECT json_extract(m.value,'$.text') AS text FROM records r,json_each(r.data,'$.messages') m
         WHERE r.kind='session' AND r.owner=? AND r.id=?
           AND json_extract(r.data,'$.projectId')=? AND json_extract(m.value,'$.id')=?`,
      )
      .get(owner, s.sessionId, project, s.ref) as { text?: string } | undefined;
    return typeof row?.text === 'string' ? row.text : undefined;
  }
  if (s.kind === 'child') {
    const task = s.taskId && store.get<SubAgentTask>('subagent-task', s.taskId, owner);
    if (!task || task.projectId !== project || task.sessionId !== s.sessionId || !task.memory)
      return undefined;
    const bound = bindSubagentMemory(owner, task, { actorId: task.agentId });
    const checkpoint = SubagentMemoryService.authenticateCheckpoint(store, bound, s.ref);
    return [
      ...checkpoint.state.facts.map((f) => f.text),
      ...checkpoint.state.attempts.map((f) => `${f.outcome}: ${f.hypothesis}`),
    ].join('\n');
  }
  const detail = store.get<ToolDetail>('tool-detail', s.ref, owner);
  if (!detail || detail.projectId !== project || detail.sessionId !== s.sessionId)
    return undefined;
  const payload = store.get<{ text: string }>('tool-payload', s.ref, owner);
  if (!payload || memoryContentSha(payload.text) !== detail.sha256) return undefined;
  const parts = JSON.parse(payload.text)?.result?.content;
  if (!Array.isArray(parts)) return undefined;
  return parts
    .filter((x: { type?: string }) => x.type === 'text')
    .map((x: { text?: string }) => x.text ?? '')
    .join('\n');
}
