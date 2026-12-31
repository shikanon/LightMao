import type { PersonalMatch, PersonalLocation } from '../../../packages/shared/personal-agent.ts';
import { type Account, type RecordMessage, reject } from './account.ts';
import { personalDisplayText } from './display.ts';

// Used only from the personal scope of the local command palette. Search
// message text and filenames, not staged bytes or transient IM/activity data.
export function searchPersonal(a: Account, term: string): PersonalMatch[] {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(term);
  const needle = term.toLowerCase();
  const rows = a.store.db
    .prepare(
      `SELECT data FROM records r
    WHERE kind='personal-message' AND owner=?
      AND json_extract(data,'$.hidden') IS NOT 1
      AND json_extract(data,'$.dismissed') IS NOT 1
      AND json_extract(data,'$.localOnly') IS NOT 1
      AND json_extract(data,'$.sourceVersion') IS NULL
      AND json_extract(data,'$.provider') IS NULL
      AND (instr(lower(json_extract(data,'$.text')),?)>0
        OR (?=1 AND date(json_extract(data,'$.at'), 'localtime')=?)
        OR EXISTS(SELECT 1 FROM json_each(r.data,'$.files') file
          WHERE instr(lower(file.value),?)>0)
        OR EXISTS(SELECT 1 FROM json_each(r.data,'$.attachments') asset
          WHERE instr(lower(json_extract(asset.value,'$.name')),?)>0))
    ORDER BY json_extract(data,'$.seq') DESC LIMIT 30`,
    )
    .all(a.key, needle, Number(date), term, needle, needle);
  return rows.map((row) => {
    const m = JSON.parse(String(row.data)) as RecordMessage;
    const text = [
      personalDisplayText(m.text),
      ...(m.files ?? []),
      ...(m.attachments ?? []).map((f) => f.name),
    ]
      .filter(Boolean)
      .join(' · ')
      .replace(/\s+/g, ' ');
    const start = Math.max(0, text.toLowerCase().indexOf(needle) - 24);
    return {
      id: m.id,
      role: m.role,
      at: m.at,
      preview: (start ? '…' : '') + text.slice(start, start + 180),
    };
  });
}
export function locateMessage(a: Account, target: PersonalLocation) {
  const failure = () => reject(404, '找不到对应的个人助手消息，可能已被清空。');
  let id: string;
  if ('seq' in target) {
    const m = a.page(target.seq + 1, 1).messages[0];
    return m?.seq === target.seq ? m : failure();
  }
  if ('sessionId' in target) {
    const works = a.works().filter((w) => w.sessionId === target.sessionId);
    const row = a.store.db
      .prepare(
        `SELECT id FROM records r
      WHERE kind='personal-message' AND owner=?
        AND json_extract(data,'$.hidden') IS NOT 1
        AND (json_extract(data,'$.delivery.sessionId')=? OR
          (json_extract(data,'$.delivery') IS NULL AND EXISTS(
            SELECT 1 FROM json_each(r.data,'$.workIds') link WHERE link.value IN
            (SELECT value FROM json_each(?)))))
      ORDER BY json_extract(data,'$.seq') DESC LIMIT 1`,
      )
      .get(a.key, target.sessionId, JSON.stringify(works.map((w) => w.id)));
    id = row?.id ? String(row.id) : (works.at(-1)?.planId ?? failure());
  } else id = target.id;
  const message = a.get<RecordMessage>('message', id);
  return message && !message.hidden ? message : failure();
}
