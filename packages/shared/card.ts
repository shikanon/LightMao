/** Narrow LMC1 projections only. Session identity and transcripts never leave LightMao. */
export interface CardState {
  ctx: string;
  rev: number;
  target: string;
  alias: string;
  state: number;
  allow: number;
  ttlMs: number;
  permit: string;
}
export interface CardCommand {
  id: string;
  op: number;
  ctx: string;
  rev: number;
  target: string;
  permit: string;
}
export interface CardResult {
  id: string;
  phase: number;
  code: number;
}
export interface CardReply {
  card: CardState | null;
  /** Local event subscription only. Never forward internal IDs to a phone or peripheral. */
  watch?: string;
  stopGranted?: boolean;
  result?: CardResult;
}
export const emptyCardRef = '0000000000000000';

export type AssistantReply = { id: string; status: 'pending' | 'failed' | 'ready'; reply?: string };

// Only an explicit display name is eligible for the editable draft. Do not
// substitute account IDs, mailboxes, or login numbers when it is missing.
export function cardName(name = '') {
  const clean = name.trim();
  if (clean.includes('@') || /^\+?[\d ()-]{7,}$/.test(clean)) return '';
  let width = 0;
  let value = '';
  for (const c of clean) {
    if (!/[\x20-\x7e\u4e00-\u9fa5\u3000-\u303f\uff01-\uff5e‘’“”…—·]/.test(c)) continue;
    width += c.charCodeAt(0) < 128 ? 8 : 16;
    if (width > 192) break;
    value += c;
  }
  return value.trim();
}
