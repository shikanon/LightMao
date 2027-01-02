import { randomUUID } from 'node:crypto';
import type { Project } from '../../../packages/shared/types.ts';
import { now } from '../../../packages/shared/types.ts';
import { isQuotaError } from '../../../packages/shared/quota-error.ts';
import {
  type Account,
  activeWork,
  hash,
  type Note,
  type RecordMessage,
  reject,
  type Work,
} from './account.ts';
import { type SessionService } from '../sessions.ts';
import type { TaskBoard } from '../task-board.ts';
import { namesProject, normalize } from './intent.ts';
import { personalContextText, personalDisplayText } from './display.ts';
import { personalReport } from './reports.ts';
import { personalDreamRecall } from './dream.ts';
import { view } from './work.ts';
import { isProjectAvailable as available } from '../../../packages/shared/project-state.ts';

const day = 86400000;
export { available };
const clip = (s: string, length = 400) => personalContextText(s).slice(0, length);

export type SessionCandidate = {
  sessionId: string;
  projectId: string;
  title: string;
  updatedAt: string;
  related?: boolean;
};

// Only offer titles for the requested project or explicit history hits. Other
// delegations must be continued by workId so they keep their original brief.
export function sessionCandidates(
  a: Account,
  projects: Project[],
  message: RecordMessage,
  reference: RecordMessage | undefined,
  board: Pick<TaskBoard, 'canDelegateSession'>,
  hits: string[] = [],
) {
  const { excludedProjects } = a.preferences();
  const allowed = projects.filter((p) => available(p) && !excludedProjects.includes(p.id));
  const named = allowed.filter((p) => namesProject(message.text, p.name)).map((p) => p.id);
  const pinned = reference?.projectSessionId ?? reference?.delivery?.sessionId;
  const ids = pinned ? [pinned, ...hits] : hits;
  if (!named.length && !ids.length) return [];
  const rows = a.store.db
    .prepare(
      `
    SELECT id AS sessionId, json_extract(data,'$.projectId') AS projectId,
      json_extract(data,'$.title') AS title, json_extract(data,'$.updatedAt') AS updatedAt
    FROM records WHERE kind='session' AND owner=? AND json_extract(data,'$.archivedAt') IS NULL
      AND (id IN (SELECT value FROM json_each(?))
        OR json_extract(data,'$.projectId') IN (SELECT value FROM json_each(?)))
    ORDER BY id IN (SELECT value FROM json_each(?)) DESC, updatedAt DESC LIMIT 24
  `,
    )
    .all(
      a.owner,
      JSON.stringify(ids),
      JSON.stringify(named),
      JSON.stringify(ids),
    ) as Omit<SessionCandidate, 'related'>[];
  const choices: SessionCandidate[] = [];
  for (const row of rows) {
    const related = pinned === row.sessionId;
    if (
      (related && reference?.delivery && row.projectId !== reference.delivery.projectId) ||
      !allowed.some((p) => p.id === row.projectId) ||
      a.bound(row.sessionId) ||
      !board.canDelegateSession(a.owner, row.projectId, row.sessionId)
    )
      continue;
    choices.push({ ...row, title: clip(row.title ?? '', 100), related: related || undefined });
    if (choices.length === 8) break;
  }
  return choices;
}

// Read a single visible handoff on demand. A keyword in a long report may
// fall well past the first screen; leave the rest out of the model prompt.
export function recallReport(
  a: Account,
  workId: string,
  query: string,
  visible: Map<string, number>,
  reference?: RecordMessage,
  projectId?: string,
) {
  if (!visible.has(workId)) return;
  const w = a.work(workId);
  if (
    w.version !== visible.get(workId) ||
    !w.projectId ||
    (projectId && projectId !== w.projectId) ||
    a.preferences().excludedProjects.includes(w.projectId)
  )
    return;
  const row = a.store.db
    .prepare(
      `
    SELECT data FROM records WHERE kind='personal-message' AND owner=?
      AND json_extract(data,'$.kind')='result' AND json_extract(data,'$.hidden') IS NOT 1
      AND json_extract(data,'$.localOnly') IS NOT 1 AND json_extract(data,'$.delivery.projectId')=?
      AND EXISTS(SELECT 1 FROM json_each(records.data,'$.workIds') WHERE value=?)
    ORDER BY id=? DESC, json_extract(data,'$.seq') DESC LIMIT 1
  `,
    )
    .get(a.key, w.projectId, workId, reference?.id ?? '');
  if (!row) return;
  const receipt = JSON.parse(String(row.data)) as RecordMessage;
  const report = personalReport(a, receipt);
  if (!report) return;
  const body = personalContextText(report);
  const hit = body.toLowerCase().indexOf(query.toLowerCase());
  // A follow-up can paraphrase a heading. For an ordinary report, let the
  // model resolve that reference from the one requested, redacted delivery.
  const whole = hit < 0 && body.length <= 8000;
  const start = Math.max(0, hit - 250);
  return {
    workId,
    sessionId: receipt.delivery?.sessionId,
    matched: hit >= 0,
    text: whole ? body : body.slice(start, start + 1200),
    partial: !whole && (start > 0 || body.length > 1200),
  };
}
export function preferWork(a: Account, items: Work[]) {
  const focus = a.preferences().focus;
  const relevant = (w: Work) =>
    Number(namesProject(focus, w.projectName) || focus.includes(w.title));
  const urgency = (w: Work) =>
    w.state === 'decision'
      ? 5
      : ['confirm', 'blocked', 'review', 'planned'].includes(w.state)
        ? 4
        : activeWork(w)
          ? 2
          : 0;
  return [...items].sort(
    (x, y) =>
      urgency(y) - urgency(x) ||
      relevant(y) - relevant(x) ||
      y.updatedAt.localeCompare(x.updatedAt),
  );
}
const reversed = <T>(input: T[]) => [...input].reverse();
export function recall(
  a: Account,
  query: string,
  projects: Project[],
  sessions: SessionService,
  projectId?: string,
) {
  const prefs = a.preferences();
  const allowed = projects.filter(
    (p) =>
      available(p) && !prefs.excludedProjects.includes(p.id) && (!projectId || p.id === projectId),
  );
  const selected = allowed.find((p) => normalize(p.name) === normalize(query));
  if (!allowed.length) return [];
  const hits = sessions.list(a.owner, {
    projectId: selected?.id ?? projectId,
    query: selected ? '' : query,
    limit: 15,
  });
  return hits.items
    .flatMap((s) => {
      const project = allowed.find((p) => p.id === s.projectId);
      if (!project) return [];
      const messages = sessions.contextSources(s.id, a.owner).messages.filter((m) => !m.sample);
      const focus = selected
        ? messages.length - 1
        : messages.findLastIndex((m) => normalize(m.text).includes(normalize(query)));
      const start = focus < 0 ? Math.max(0, messages.length - 2) : Math.max(0, focus - 1);
      return [
        {
          id: s.id,
          projectId: project.id,
          project: project.name,
          title: clip(s.title, 100),
          messages: messages
            .slice(start, start + 3)
            .map((m) => ({ role: m.origin || m.role, text: clip(m.text), at: m.at })),
        },
      ];
    })
    .slice(0, 5);
}

// Search the user's own older wording separately from project material. Never
// turn our answers, deleted memory, activity or IM excerpts into user facts.
export function personalRecall(a: Account, query: string, before: number) {
  const term = query.trim();
  if (term.length < 2) return [];
  const rows = a.store.db
    .prepare(
      `SELECT data FROM records WHERE kind='personal-message' AND owner=?
    AND json_extract(data,'$.seq')<? AND json_extract(data,'$.role')='user'
    AND json_extract(data,'$.hidden') IS NOT 1 AND json_extract(data,'$.localOnly') IS NOT 1
    AND instr(lower(json_extract(data,'$.text')),lower(?)) > 0
    ORDER BY json_extract(data,'$.seq') DESC LIMIT 8`,
    )
    .all(a.key, before, term);
  const excluded = a.preferences().excludedProjects;
  const privateSources = new Set(
    a
      .works()
      .filter((w) => w.projectId && excluded.includes(w.projectId))
      .flatMap((w) => w.sourceIds),
  );
  return rows
    .flatMap((row) => {
      const m = JSON.parse(String(row.data)) as RecordMessage;
      if (privateSources.has(m.id) || sensitiveNote(m.text)) return [];
      const text = personalContextText(m.text);
      const hit = text.toLowerCase().indexOf(term.toLowerCase());
      if (hit < 0) return [];
      const offset = Math.max(0, hit - 160);
      return [{ seq: m.seq, at: m.at, text: text.slice(offset, offset + 540) }];
    })
    .slice(0, 4);
}

// The planner can only select an unassigned user message whose request
// failed before dispatch. Keep the diagnostic itself out of the prompt.
function retrySource(
  a: Account,
  message: RecordMessage,
  reference: RecordMessage | undefined,
  page: RecordMessage[],
  usable: (m: RecordMessage) => boolean,
  all: Work[],
  shown: Work[],
) {
  const rows =
    message.replyTo && reference?.role === 'user' && !page.some((m) => m.id === reference.id)
      ? a.page(Math.min(message.seq, reference.seq + 3), 3, reference.seq - 1).messages
      : page;
  for (const error of rows) {
    if (error.kind !== 'error' || error.localOnly || error.dismissed) continue;
    // Older quota errors had no explicit link to the failed request.
    if (!error.replyTo && !isQuotaError(error.text)) continue;
    const original = rows.find((m) =>
      error.replyTo ? m.id === error.replyTo : m.seq === error.seq - 1,
    );
    if (
      !original ||
      original.role !== 'user' ||
      original.kind !== 'chat' ||
      !original.text ||
      !usable(original) ||
      all.some((w) => w.sourceIds.includes(original.id))
    )
      continue;
    if (message.replyTo && message.replyTo !== original.id && message.replyTo !== error.id)
      continue;
    if (error.seq === message.seq - 1 || (error.replyTo && message.replyTo)) return { original };
    if (error.replyTo) continue;
    // An old paused plan may have captured just the follow-up. Only offer
    // revision of that exact work, never copy it to an unrelated project.
    const next = rows.find((m) => m.seq === error.seq + 1 && m.role === 'user' && usable(m));
    const paused = next && shown.filter((w) => w.state === 'paused' && w.sourceIds[0] === next.id);
    if (paused?.length === 1) return { original, workId: paused[0].id };
    if (message.replyTo) return { original };
  }
}

export function materials(
  a: Account,
  projects: Project[],
  message: RecordMessage,
  reference?: RecordMessage,
) {
  const prefs = a.preferences();
  const text = normalize(message.text);
  const accessible = new Set(
    projects.filter((p) => available(p) && !prefs.excludedProjects.includes(p.id)).map((p) => p.id),
  );
  const all = a.works();
  const removed = new Set(
    all.filter((w) => w.projectId && !accessible.has(w.projectId)).flatMap((w) => w.sourceIds),
  );
  const work = preferWork(
    a,
    all.filter((w) => !w.projectId || accessible.has(w.projectId)),
  );
  // A lookup answer has an origin but its excerpt must not become ordinary
  // chat history. Surface only the matching assignment for a follow-up.
  const origin = reference?.projectSessionId
    ? work.find(
        (w) =>
          w.sessionId === reference.projectSessionId && !['taken', 'stopped'].includes(w.state),
      )
    : undefined;
  const shown = [
    ...(origin ? [origin] : []),
    ...work.filter(
      (w) => reference?.workIds?.includes(w.id) || normalize(text).includes(normalize(w.title)),
    ),
    ...work.filter(activeWork),
    ...work,
  ]
    .filter((w, i, all) => all.findIndex((x) => x.id === w.id) === i)
    .slice(0, 16);
  const byId = new Map(work.map((w) => [w.id, w]));
  const usable = (m: RecordMessage) =>
    !removed.has(m.id) &&
    !m.localOnly &&
    !m.hidden &&
    !m.dismissed &&
    !m.projectSessionId &&
    m.kind !== 'error' &&
    m.sourceVersion === undefined &&
    (!m.workIds?.length ||
      m.workIds.every((id) => {
        const w = byId.get(id);
        return w && (!w.projectId || accessible.has(w.projectId));
      }));
  const page = reversed(a.page(message.seq, 60).messages);
  const history = page.filter(usable);
  const retry = retrySource(a, message, reference, page, usable, all, shown);
  let budget = 10000;
  const recent: { role: string; kind: string; text: string; at: string; workIds?: string[] }[] = [];
  for (const m of history) {
    const excerpt = clip(m.text, Math.min(1200, budget));
    recent.push({ role: m.role, kind: m.kind, text: excerpt, at: m.at, workIds: m.workIds });
    budget -= Math.max(excerpt.length, 48);
    if (budget <= 0 || recent.length >= 20) break;
  }
  const visibleProjects = projects.filter(
    (p) =>
      available(p) &&
      (!prefs.excludedProjects.includes(p.id) || namesProject(message.text, p.name)),
  );
  const match = visibleProjects.filter((p) => namesProject(message.text, p.name));
  const catalog = [...match, ...visibleProjects.slice(-65)]
    .filter((p, i, all) => all.findIndex((x) => x.id === p.id) === i)
    .map(({ id, name, access, status }) => ({ id, name, access, status }));
  return {
    retry,
    visible: new Map(shown.map((w) => [w.id, w.version])),
    context: {
      date: now(),
      failedRequest: retry && {
        seq: retry.original.seq,
        text: personalContextText(retry.original.text),
        attachments: retry.original.attachments?.map((f) => f.name),
        workId: retry.workId,
      },
      focus: prefs.focus || undefined,
      dream: personalDreamRecall(a, message.text),
      preferences: a
        .memory()
        .slice(-15)
        .map((n) => n.text),
      projects: catalog,
      additionalProjects: visibleProjects.length > catalog.length,
      works: shown.map((w) => {
        const { id, title, projectId, projectName, state, revision, detail } = view(w);
        return {
          id,
          title: clip(title, 90),
          projectId,
          projectName,
          state,
          revision,
          intent: w.intent,
          workMode: w.workMode,
          progress: view(w).progress,
          assessment: w.loop?.verdict,
          allowed: view(w).allowed,
          question: w.decision && personalDisplayText(w.decision.question),
          options: w.decision?.options.map(personalDisplayText),
          detail: clip(detail ?? '', 150),
          constraints: w.constraints.map(personalContextText),
          objective: clip(w.objective),
        };
      }),
      replyTo:
        reference && usable(reference)
          ? { text: clip(reference.text), workIds: reference.workIds }
          : origin
            ? { workIds: [origin.id] }
            : undefined,
      recent: recent.reverse(),
    },
  };
}

export const sensitiveNote = (text: string) =>
  /(?:密码|口令|验证码|密钥|私钥|银行卡|身份证|账户凭据|cookie\b|bearer\s|passw(?:or)?d|api[\s_-]*key|access[\s_-]*token|secret[\s_-]*key|\bsk-[a-z\d]{8,})/i.test(
    text,
  );
export function remember(a: Account, text: string, sourceId?: string) {
  if (sensitiveNote(text)) reject(400, '个人偏好中请勿包含凭据、验证码或敏感证件信息。');
  const found = a.memory().find((n) => normalize(n.text) === normalize(text));
  if (found) return found;
  return a.put<Note>('memory', { id: randomUUID(), text, createdAt: now(), sourceId });
}
export function forget(a: Account, note: Note) {
  a.remove('memory', note.id);
  if (note.sourceId) {
    const source = a.get<RecordMessage>('message', note.sourceId);
    if (source) a.put('message', { ...source, localOnly: true });
  }
}
export function quietHour(a: Account, time: number) {
  const { quietStart: start, quietEnd: end } = a.preferences(),
    h = new Date(time).getHours();
  return start === end ? false : start < end ? h >= start && h < end : h >= start || h < end;
}
export type Suggestion = {
  id: string;
  at: number;
  messageId: string;
  muted?: boolean;
  key: string;
  projectId?: string;
};
export function canSuggest(a: Account, time = Date.now()) {
  const level = a.preferences().initiative;
  if (level === 'quiet' || quietHour(a, time)) return false;
  const recent = a.list<Suggestion>('suggestion').filter((n) => n.messageId && n.at > time - day);
  return (
    recent.length < (level === 'active' ? 3 : 1) && recent.every((n) => time - n.at >= 7200000)
  );
}
export function opportunity(
  a: Account,
  key: string,
  text: string,
  fields: Partial<RecordMessage>,
  projectId?: string,
) {
  const id = hash([a.key, key]);
  if (!canSuggest(a) || a.get('suggestion', id) || a.get('suggestion', hash([a.key, 'muted', key])))
    return;
  return a.transaction(() => {
    const msg = a.say(text, {
      ...fields,
      kind: 'suggestion',
      topic: key,
      suggestionProjectId: projectId,
    });
    a.put<Suggestion>('suggestion', { id, key, messageId: msg.id, at: Date.now(), projectId });
    return msg;
  });
}

// A return to an idle conversation is a chance to show one useful development,
// not a reason to spend tokens or send a notification about every project.
export function suggest(a: Account, projects: Project[], sessions: SessionService) {
  const works = a.works(),
    draft = a.draft();
  if (
    !canSuggest(a) ||
    a.get('turn') ||
    draft.text.trim() ||
    draft.replyTo ||
    draft.attachments.length ||
    works.some((w) => ['blocked', 'decision', 'planned', 'confirm', 'review'].includes(w.state))
  )
    return;
  const { focus, excludedProjects, mutedProjects } = a.preferences();
  // Only use the model's decision attached to the user's original message.
  // A newer opt-out supersedes an older interest even while a project is in focus.
  const interests = a
    .page(a.seq + 1, 45)
    .messages.filter(
      (m) =>
        m.role === 'user' && !m.localOnly && m.interest && Date.now() - Date.parse(m.at) < 14 * day,
    );
  const relevant = projects.filter(
    (p) => available(p) && !excludedProjects.includes(p.id) && !mutedProjects.includes(p.id),
  );
  for (const p of relevant.sort(
    (x, y) => Number(namesProject(focus, y.name)) - Number(namesProject(focus, x.name)),
  )) {
    const recent = interests.findLast((m) => m.interest?.projectId === p.id);
    if (!(recent?.interest?.enabled ?? namesProject(focus, p.name))) continue;
    const hit = sessions
      .list(a.owner, { projectId: p.id, limit: 12 })
      .items.filter(
        (s) =>
          s.status === 'completed' &&
          s.completionId &&
          s.preview &&
          !works.some((w) => w.sessionId === s.id) &&
          Date.now() - Date.parse(s.updatedAt) < 2 * day &&
          (!recent || s.updatedAt > recent.at),
      )
      .sort((l, r) => r.updatedAt.localeCompare(l.updatedAt))[0];
    if (!hit) continue;
    const last = sessions.contextSources(hit.id, a.owner).messages.at(-1);
    if (
      !last ||
      last.role !== 'assistant' ||
      last.sample ||
      last.runId !== hit.completionId ||
      (recent && last.at <= recent.at) ||
      Date.now() - Date.parse(last.at) > 2 * day
    )
      continue;
    const summary = clip(last.text, 210);
    if (!summary) continue;
    const key = hash([p.id, hit.id, last.id]);
    const result = opportunity(
      a,
      key,
      '你之前关注的「' +
        p.name +
        '」有了新结果。「' +
        hit.title +
        '」会话报告了这项进展。\n\n' +
        summary,
      { projectSessionId: hit.id, source: last.id },
      p.id,
    );
    if (result) return result;
  }
}
