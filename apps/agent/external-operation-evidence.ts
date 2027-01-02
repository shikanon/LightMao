import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';

export type ExternalIntent = { account: string; object: string; action: string; state: string };
export type EvidenceScope = {
  ownerId: string;
  projectId: string;
  sessionId: string;
  workId?: string;
  workRevision?: number;
  goalId?: string;
  runId?: string;
};
export type ExternalItemStatus = 'confirmed' | 'pending' | 'unknown' | 'failed';
export interface ExternalItem {
  ref: string;
  evidenceRef?: string;
  method?: 'browser_observe' | 'computer_observe' | 'mcp_read';
  status: ExternalItemStatus;
  object: string;
  action: string;
  expectedState: string;
  accountInObjective?: string;
  businessId?: string;
  checkedAt?: string;
}
export type ExternalOperationSummary = Record<ExternalItemStatus, number> & {
  items: ExternalItem[];
  omitted: number;
  digest: string;
};

export function hasExternalReadback(summary: ExternalOperationSummary) {
  return summary.confirmed > 0 && !summary.failed && !summary.unknown && !summary.pending;
}

export const externalKind = 'external-operation-v1';
export const businessKey = ({ account, object, action }: ExternalIntent) =>
  createHash('sha256')
    .update(JSON.stringify([account.trim(), object.trim(), action.trim()]))
    .digest('hex');

export function validIntent(raw: unknown): raw is ExternalIntent {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const fields = raw as Record<string, unknown>;
  return (
    Object.keys(fields).length === 4 &&
    ['account', 'object', 'action', 'state'].every((k) => {
      const v = fields[k];
      return (
        typeof v === 'string' &&
        v.length <= 160 &&
        !!v.trim() &&
        v === v.trim() &&
        !/[\u0000-\u001f]/u.test(v)
      );
    })
  );
}

type Entry = {
  id: string;
  workId?: string;
  workRevision?: number;
  checkedWorkRevision?: number;
  state: string;
  intent: ExternalIntent;
  actual?: ExternalIntent;
  checkedAt?: string;
  businessId?: string;
  evidence?: string;
  readback?: string;
  method?: ExternalItem['method'];
};

// Count explicit business identities only. Neither bare UI clicks nor shell exits
// nor a write acknowledgement tell us how many user-requested items succeeded.
export function externalOperationSummary(
  store: Store,
  scope: EvidenceScope,
  objective?: string,
  limit = 12,
): ExternalOperationSummary {
  const found = new Map<string, Entry>();
  const rows = store.db
    .prepare(
      `
    SELECT data FROM records WHERE kind=? AND owner=?
      AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
      AND (json_extract(data,'$.workId')=? OR json_extract(data,'$.goalId')=? OR json_extract(data,'$.runId')=?)
      AND json_type(data,'$.intent')='object' AND json_extract(data,'$.state')!='superseded'
      ORDER BY rowid
  `,
    )
    .all(
      externalKind,
      scope.ownerId,
      scope.projectId,
      scope.sessionId,
      scope.workId ?? null,
      scope.goalId ?? null,
      scope.runId ?? null,
    );
  for (const row of rows) {
    const item: Entry = JSON.parse(String(row.data));
    if (!validIntent(item.intent)) continue;
    // A Goal can be amended in place. Its ID, run lineage or an earlier
    // version of the same assignment must not certify the new contract.
    if (
      (scope.workId !== undefined || scope.workRevision !== undefined) &&
      (!scope.workId ||
        item.workId !== scope.workId ||
        (item.checkedWorkRevision ?? item.workRevision) !== scope.workRevision)
    )
      continue;
    found.set(businessKey(item.intent), item);
  }
  const items: ExternalItem[] = [];
  const counts = { confirmed: 0, pending: 0, unknown: 0, failed: 0 };
  const seal = createHash('sha256');
  for (const [key, row] of found) {
    const { object, action, state } = row.intent;
    const confirmed =
      row.state === 'confirmed' &&
      row.readback &&
      row.evidence &&
      row.method &&
      row.checkedAt &&
      validIntent(row.actual) &&
      businessKey(row.actual) === key &&
      row.actual.state === state;
    const status: ExternalItemStatus = confirmed
      ? 'confirmed'
      : row.state === 'dispatched'
        ? 'pending'
        : ['not_applied', 'failed', 'not_executed'].includes(row.state)
          ? 'failed'
          : 'unknown';
    counts[status]++;
    const item: ExternalItem = {
      ref: 'r_' + row.id.slice(0, 12),
      status,
      object,
      action,
      expectedState: state,
      ...(confirmed && { evidenceRef: 'r_' + row.evidence!.slice(0, 12), method: row.method }),
      ...(confirmed &&
        objective?.includes(row.intent.account) && { accountInObjective: row.intent.account }),
      ...(confirmed && row.businessId && { businessId: row.businessId }),
      ...(row.checkedAt && { checkedAt: row.checkedAt }),
    };
    seal.update(JSON.stringify([key, row.id, row.evidence, row.readback, item]));
    items.push(item);
  }
  // Preserve all counts and the digest, even for a much larger batch. Show
  // unresolved entries first. Only repeat an account already in the objective.
  items.sort((a, b) => Number(a.status === 'confirmed') - Number(b.status === 'confirmed'));
  const shown = items.slice(0, Math.max(1, Math.min(48, limit)));
  return {
    ...counts,
    items: shown,
    omitted: items.length - shown.length,
    digest: seal.digest('hex'),
  };
}

const dictionary = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function exact(value: string) {
  const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\p{L}\\p{N}_.-])' + literal + '(?![\\p{L}\\p{N}_-]|\\.\\w)', 'u');
}

// An object, state and supplied ID must be visible together. Never join
// fragments across sibling records, controls, URLs, arguments or diagnostics.
function textRecords(text: string, actual: ExternalIntent, businessId?: string) {
  const account = exact(actual.account);
  const object = exact(actual.object);
  const state = exact(actual.state);
  const id = businessId && exact(businessId);
  const lines = text.split(/\r?\n/);
  const headers = lines.filter((line) => /^(?:account|账号|帐号|账户)\s*[:：]/i.test(line.trim()));
  const scoped =
    headers.length === 1
      ? account.test(headers[0])
      : !headers.length && lines[0]?.trim() === actual.account;
  return lines.filter(
    (line) =>
      (scoped || account.test(line)) &&
      object.test(line) &&
      state.test(line) &&
      (!id || id.test(line)),
  );
}

// A read-only provider may identify its account once for the entire list.
// An explicit row-local account or state always overrides enclosing metadata.
function matchingRecords(raw: unknown, actual: ExternalIntent, businessId?: string) {
  const out: string[] = [];
  function visit(value: unknown, inherited: boolean, depth: number) {
    if (depth > 8 || out.length > 1) return;
    if (Array.isArray(value)) {
      for (const row of value) visit(row, inherited, depth + 1);
      return;
    }
    const data = dictionary(value);
    if (!data || data.isError === true) return;
    const scalars = Object.entries(data).filter(
      ([, v]) => typeof v === 'string' || typeof v === 'number',
    );
    const values = (pattern: RegExp) =>
      scalars.filter(([k]) => pattern.test(k)).map(([, v]) => String(v));
    const account = values(
      /^(?:account|account_?id|account_?name|owner|owner_?id|账号|帐号|账户)$/i,
    );
    const matches = account.length ? account.includes(actual.account) : inherited;
    const primaryState = values(/^(?:state|status|状态)$/i);
    const observedState = primaryState.length
      ? primaryState
      : values(
          /^(?:(?:publish|delivery|message|order|task|job|item)_?(?:state|status)|folder|label|sha|version)$/i,
        );
    if (
      matches &&
      observedState.includes(actual.state) &&
      values(
        /^(?:id|name|title|object|subject|filename|ref|branch|sha|commit|(?:business|item|message|video|post|job|order|task|object|record|request|file)_?(?:id|title|name)|标题|名称|编号|对象)$/i,
      ).includes(actual.object) &&
      (!businessId ||
        values(
          /^(?:id|(?:business|item|message|video|post|job|order|task|object|record|request|file)_?id|sha|commit|编号)$/i,
        ).includes(businessId))
    )
      out.push(JSON.stringify(scalars));
    for (const [key, child] of Object.entries(data)) {
      if (
        /^(?:args|arguments|input|request|diagnostics|metadata|_meta|error|debug|query|filter)$/i.test(
          key,
        )
      )
        continue;
      if (child && typeof child === 'object') visit(child, matches, depth + 1);
    }
  }
  visit(raw, false, 0);
  return out;
}

// Only the browser's visible body, never its entry, query, controls or downloads.
// MCPs vary between structuredContent and a text envelope. Prefer the former.
function records(text: string, actual: ExternalIntent, businessId?: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return textRecords(text, actual, businessId);
  }
  const data = dictionary(raw);
  if (data?.isError === true) return [];
  if (data?.structuredContent !== undefined)
    return matchingRecords(data.structuredContent, actual, businessId);
  if (typeof data?.text === 'string') return textRecords(data.text, actual, businessId);
  if (Array.isArray(data?.content))
    return data.content.flatMap((item) => {
      const part = dictionary(item);
      if (part?.type !== 'text' || typeof part.text !== 'string') return [];
      try {
        return matchingRecords(JSON.parse(part.text), actual, businessId);
      } catch {
        return textRecords(part.text, actual, businessId);
      }
    });
  return matchingRecords(raw, actual, businessId);
}

// The witness attests only the association. Business meaning still needs
// independent review. Absence from a list is never evidence of non-delivery.
export function readbackDigest(
  text: string,
  actual: ExternalIntent,
  businessId?: string,
  otherObjects?: Iterable<string>,
) {
  if (
    !validIntent(actual) ||
    !text ||
    (businessId !== undefined && (!businessId.trim() || businessId.length > 160))
  )
    return;
  const rows = records(text, actual, businessId);
  if (rows.length !== 1) return;
  if (otherObjects) {
    for (const object of otherObjects) {
      if (object !== actual.object && exact(object).test(rows[0])) return;
    }
  }
  return createHash('sha256')
    .update(JSON.stringify([businessKey(actual), actual.state, rows[0]]))
    .digest('hex');
}
