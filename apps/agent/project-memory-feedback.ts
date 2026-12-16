import { markImpactCorrection } from './memory-impact.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { ChatMessage } from '../../packages/shared/types.ts';
import { memoryContentSha, readMemoryEvidence, type MemoryEvidenceSource } from './memory-evidence.ts';
import { parseProjectMemoryCorrection } from './project-memory-correction.ts';
import { memoryRuleKey } from './project-memory-replacement.ts';

const kind = 'project-memory-ranking-signal';
export type RankingFeedback = { kind: 'user-feedback' | 'user-correction'; reason: string };
type Signal = {
  id: string; projectId: string; version: string; reason: string; action: 'demote' | 'restore';
  at: string; source?: MemoryEvidenceSource; acknowledged?: string;
};
type RankedNote = { id: string; owner: string; projectId: string; liveSha: string; title: string; body: string };
type CitedNote = RankedNote & {
  status: string; revision: number; diskSha: string; baselineRevision?: number; baselineSha?: string;
  pendingCorrection?: boolean; pendingLockedEdit?: boolean;
};

export function writeRankingSignal(store: Store, owner: string, signal: Omit<Signal, 'at'>) {
  store.put<Signal>(kind, owner, { ...signal, at: new Date().toISOString() });
}

export function rankingSignal(store: Store, note: RankedNote, correction?: MemoryEvidenceSource): RankingFeedback | undefined {
  const signal = store.get<Signal>(kind, note.id, note.owner);
  if (signal?.projectId === note.projectId && signal.version === note.liveSha) {
    if (signal.action === 'demote') {
      // A user message ref is only committed if its originating session write succeeded.
      if (!signal.source || readMemoryEvidence(store, note.owner, note.projectId, signal.source) === signal.source.quote)
        return { kind: signal.source ? 'user-correction' : 'user-feedback', reason: signal.reason };
    } else if (correction && signal.acknowledged === correction.sha256 + ':' + correction.ref) {
      return;
    }
  }
  if (correction) return { kind: 'user-correction', reason: correction.quote };
}

/** This runs within the same transaction as persisting the new, authenticated user turn. */
export function observeCitedCorrection(store: Store, owner: string, projectId: string, sessionId: string, message: ChatMessage) {
  const text = message.text.trim();
  if (message.origin || message.sample || message.role !== 'user' || text.length > 600 ||
      /[\r\n?？]/u.test(text) || /^(?:[>“「"'\x60]|举例|例如|假设|据说|转述|引用|以下)/u.test(text)) return;
  const explicit = text.match(/^(?:更正[：:]\s*)?(?:这条(?:记忆|规则)?\s*)?\[memory:([a-zA-Z0-9_-]{1,128})\]\s*(?:[，,:：]\s*)?(?:不对|错了|有误|已过时|不适用|incorrect\b|is wrong\b)/iu);
  const correction = /^(更正|纠正|Correction)\s*[:：]/iu.test(text) ? parseProjectMemoryCorrection(text) : undefined;
  const lastCitation = /^(?:不对[，,。]\s*)?(?:你|您)?(?:刚才|刚刚|上次|上个回答中?)(?:引用的|采信的|用的|提到的)?(?:那条|这条)?(?:项目)?(?:经验|记忆|规则|建议)(?:在这里|在这个项目|对本项目|这次)?(?:用错了|不适用|不正确|不对|错了|已过时|有误)(?:[。！!，,]|$)/u.test(text);
  if (!explicit && !correction && !lastCitation) return;
  const prev = store.db.prepare(`SELECT json_extract(m.value,'$.runId') AS runId
    FROM records s, json_each(s.data,'$.messages') m WHERE s.kind='session' AND s.id=? AND s.owner=?
      AND json_extract(s.data,'$.projectId')=? AND json_extract(m.value,'$.role')='assistant'
      AND json_extract(m.value,'$.origin') IS NULL AND coalesce(json_extract(m.value,'$.sample'),0)=0
    ORDER BY cast(m.key AS INTEGER) DESC LIMIT 1`).get(sessionId, owner, projectId) as { runId?: string } | undefined;
  if (!prev?.runId) return;
  const usage = store.get<{ projectId: string; cited: string[]; versions?: Record<string, string | null>;
    revisions?: Record<string, number | null> }>(
    'project-memory-usage', prev.runId, owner);
  if (usage?.projectId !== projectId || (lastCitation && usage.cited.length !== 1)) return;
  const candidates = usage.cited.flatMap(id => {
    const note = store.get<CitedNote>('project-memory-file-v2', id, owner);
    if (note?.projectId !== projectId || !note.liveSha || usage.versions?.[id] !== note.liveSha) return [];
    if (note.status === 'approved' ? note.baselineSha !== note.liveSha : note.diskSha !== note.liveSha) return [];
    const revision = note.status === 'approved' ? note.baselineRevision : note.revision;
    if (revision === undefined || usage.revisions?.[id] !== revision) return [];
    if (explicit) return explicit[1] === id ? [note] : [];
    if (lastCitation) return [note];
    // Only inferred feedback needs the title and body. While a draft is
    // pending, those fields are not the approved text that reached the user.
    if (note.diskSha !== note.liveSha || note.pendingCorrection || note.pendingLockedEdit) return [];
    return correction && memoryRuleKey(note.title) === memoryRuleKey(correction.subject) &&
      !note.body.includes(correction.current) && (!correction.previous || note.body.includes(correction.previous)) ? [note] : [];
  });
  if (candidates.length !== 1) return;
  const note = candidates[0];
  markImpactCorrection(store, owner, projectId, sessionId, prev.runId, note.id);
  writeRankingSignal(store, owner, { id: note.id, projectId, version: note.liveSha, action: 'demote',
    reason: text, source: { kind: 'message', sessionId, ref: message.id, sha256: memoryContentSha(message.text), quote: message.text } });
}
