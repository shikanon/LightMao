import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { registerLocalAttachmentRoutes } from '../local-attachments.ts';
import { type Account, type Note, type RecordMessage, reject, activeWork } from './account.ts';
import { releasePersonalGoal } from './goals.ts';
import { PersonalSoulStore, soulLimit } from './soul.ts';
import { forget, remember, sensitiveNote, suggest } from './context.ts';
import { searchPersonal, locateMessage } from './history.ts';
import { personalReport, reportPaths } from './reports.ts';
import { personalActivities, personalFiles } from './sidebar.ts';
import type { PersonalAgent } from './service.ts';
import type { PersonalSettings } from '../../../packages/shared/personal-agent.ts';

const revision = z.number().int().min(0);
const assetIds = z
  .array(z.uuid())
  .max(8)
  .refine((ids) => new Set(ids).size === ids.length);
const settings = z
  .object({
    revision,
    history: z.boolean(),
    recognizeIm: z.boolean(),
    applications: z.boolean(),
    snapshots: z.boolean(),
    shareSummaries: z.boolean(),
    autoInstall: z.boolean(),
    pausedUntil: z.iso.datetime().optional(),
    retentionDays: z.number().int().min(1).max(7),
    excluded: z.array(z.string().trim().min(1).max(90)).max(80),
    initiative: z.enum(['quiet', 'balanced', 'active']),
    quietStart: z.number().int().min(0).max(23),
    quietEnd: z.number().int().min(0).max(23),
    notify: z.boolean(),
    excludedProjects: z.array(z.string().min(1).max(128)).max(5000),
    mutedProjects: z.array(z.string().min(1).max(128)).max(5000),
    focus: z.string().trim().max(220),
    focusUntil: z.iso.datetime().optional(),
    mutedProviders: z.array(z.enum(['feishu', 'dingtalk'])).max(2),
  })
  .strict();
const submission = z
  .object({
    requestId: z.uuid(),
    text: z.string().trim().max(16000),
    attachmentIds: assetIds.default([]),
    replyTo: z.string().max(80).optional(),
    visibleSeq: revision.optional(),
    draftRevision: revision.optional(),
  })
  .strict()
  .refine((m) => m.text || m.attachmentIds.length, '请输入消息或添加附件。');
const text = z.string().trim().min(1).max(soulLimit);
const decision = z.union([
  z.object({ id: z.uuid(), index: z.number().int().min(0).max(3) }).strict(),
  z.object({ id: z.uuid(), customText: z.string().trim().min(1).max(4000) }).strict(),
]);

export function registerPersonal(
  service: PersonalAgent,
  app: FastifyInstance,
  user: (req: FastifyRequest) => string,
  token: (req: FastifyRequest) => string,
) {
  const account = (r: FastifyRequest) => service.requireActive(user(r));
  const base = '/local/personal';
  const { files, projects, sessions } = service.host;
  const { activity, im, work } = service;
  const state = async (a: Account): Promise<PersonalSettings> => {
    const status = await activity.overview(a);
    service.requireActive(a.owner);
    return {
      lastSeq: a.seq,
      draftRevision: a.draft().revision,
      preferences: a.preferences(),
      soul: new PersonalSoulStore(a).read(),
      memories: a.memory(),
      activity: status,
      connections: im.connections(a),
      qq: im.qqStatus(a),
    };
  };
  const cardRef = z.string().regex(/^[a-f0-9]{32}$/);
  const cardTurn = z.object({ route: cardRef, id: cardRef }).strict();
  const cardInput = cardTurn.extend({ text: z.string().trim().min(1).max(512) });
  app.post(base + '/card/send', (req, reply) => {
    reply.header('cache-control', 'no-store');
    const { route, id, text } = cardInput.parse(req.body);
    return service.card(account(req), token(req), route, id, text);
  });
  app.post(base + '/card/query', (req, reply) => {
    reply.header('cache-control', 'no-store');
    const { route, id } = cardTurn.parse(req.body);
    return service.card(account(req), token(req), route, id);
  });
  app.post(base + '/card/cancel', (req, reply) => {
    reply.header('cache-control', 'no-store');
    const { route } = cardTurn.pick({ route: true }).parse(req.body);
    return service.cancelCard(account(req), route);
  });

  app.get(base, async (req, reply) => {
    const { before, limit, after } = z
      .object({
        before: z.coerce.number().int().positive().optional(),
        after: z.coerce.number().int().nonnegative().optional(),
        limit: z.coerce.number().int().min(1).max(120).optional(),
      })
      .strict()
      .parse(req.query);
    const a = account(req);
    reply.header('cache-control', 'no-store');
    return service.snapshot(a, before, limit, after);
  });
  app.get(base + '/messages/:id/report', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const a = account(req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const message = a.get<RecordMessage>('message', id);
    const text = message?.id === id && personalReport(a, message);
    if (!message || !text) return reject(404, '找不到报告原文，请确认项目与会话仍可访问。');
    return { text, sessionPaths: reportPaths(a, message, text) };
  });
  app.get(base + '/sidebar', async (req, reply) => {
    const { tab, offset, limit } = z
      .object({
        tab: z.enum(['activity', 'files']),
        offset: z.coerce.number().int().nonnegative().default(0),
        limit: z.coerce.number().int().min(1).max(120).default(60),
      })
      .strict()
      .parse(req.query);
    reply.header('cache-control', 'no-store');
    const a = account(req);
    return tab === 'activity' ? personalActivities(a, offset, limit) : personalFiles(a, offset, limit);
  });
  app.get(base + '/overview', async (req, reply) => {
    const a = account(req);
    reply.header('cache-control', 'no-store');
    work.observe(a);
    if (a.hasPreparing()) void work.ready(a, token(req)).catch(() => {});
    return { ...work.overview(a), observe: a.preferences().history };
  });
  app.post(base + '/search', async (req, reply) => {
    const { query } = z
      .object({ query: z.string().trim().max(200) })
      .strict()
      .parse(req.body);
    reply.header('cache-control', 'no-store');
    return searchPersonal(account(req), query);
  });
  app.post(base + '/locate', async (req, reply) => {
    const a = account(req);
    const target = z
      .union([
        z.object({ id: z.string().min(1).max(80) }).strict(),
        z.object({ seq: revision.positive() }).strict(),
        z.object({ sessionId: z.string().min(1).max(128) }).strict(),
      ])
      .parse(req.body);
    const message = locateMessage(a, target);
    reply.header('cache-control', 'no-store');
    return { id: message.id, page: service.snapshot(a, message.seq + 21, 60) };
  });
  app.get(base + '/settings', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return state(account(req));
  });
  app.put(base + '/settings', async (req) => {
    const a = account(req),
      prefs = settings.parse(req.body);
    if (sensitiveNote(prefs.focus)) reject(400, '关注点中请勿包含登录或凭据信息。');
    if (!prefs.applications) prefs.snapshots = false;
    if (prefs.history && !prefs.applications && !prefs.recognizeIm)
      reject(400, '请至少选择一项活动来源，或关闭电脑历史记录。');
    if (prefs.snapshots && !activity.sensor?.snapshots)
      reject(409, '当前设备没有可用的本机窗口识别，其他来源仍可使用。');
    if (prefs.focus !== a.preferences().focus) prefs.focusUntil = undefined;
    a.configure({ ...prefs, pausedUntil: prefs.pausedUntil }, prefs.revision);
    im.invalidate(a);
    activity.invalidate(a);
    activity.expire(a);
    return state(a);
  });
  app.post(base + '/settings/soul', async (req) => {
    const change = z
      .object({
        revision,
        fingerprint: z.string().max(64),
        action: z.enum(['write', 'undo', 'reset', 'adopt', 'discard']),
        content: text.optional(),
      })
      .strict()
      .parse(req.body);
    return new PersonalSoulStore(account(req)).update(change);
  });
  app.post(base + '/settings/preview', async (req) => {
    const a = account(req);
    const { content } = z.object({ content: text }).strict().parse(req.body);
    const result = await service.host.ask(a.owner, token(req), {
      soul: content,
      context: {},
      prompt: '我明天要演示，想自己练一遍开场。现在有点紧张，也不想背稿子。',
      preview: true,
      signal: AbortSignal.timeout(90000),
    });
    return result.kind === 'reply'
      ? { text: result.text }
      : reject(409, '本次没有生成可用的试读文本。');
  });
  app.post(base + '/settings/memory', async (req) => {
    const a = account(req);
    const data = z
      .discriminatedUnion('action', [
        z.object({ action: z.literal('remove'), id: z.uuid() }),
        z.object({
          action: z.literal('save'),
          id: z.uuid().optional(),
          text: z.string().trim().min(1).max(400),
        }),
      ])
      .parse(req.body);
    a.transaction(() => {
      if (data.id) {
        const existing = a.get<Note>('memory', data.id) ?? reject(404, '这条个人记忆已移除。');
        forget(a, existing);
      }
      if (data.action === 'save') remember(a, data.text);
    });
    return state(a);
  });
  app.post(base + '/dismiss', async (req) => {
    const a = account(req);
    const data = z.object({ id: z.uuid(), mute: z.boolean() }).strict().parse(req.body);
    const message = a.get<RecordMessage>('message', data.id);
    if (!message || message.kind !== 'suggestion' || !message.suggestionProjectId || message.hidden)
      return reject(409, '这条建议已经失效。');
    if (message.dismissed) return service.snapshot(a);
    const projectId = message.suggestionProjectId;
    a.transaction(() => {
      if (data.mute) {
        const prefs = a.preferences();
        a.configure(
          { mutedProjects: [...new Set([...prefs.mutedProjects, projectId])] },
          prefs.revision,
        );
      }
      a.put('message', {
        ...message,
        dismissed: true,
        localOnly: true,
        text: data.mute ? '已停止主动提醒这个项目。' : '已略过这条建议。',
      });
    });
    return service.snapshot(a);
  });
  app.post(base + '/activity/clear', async (req) => {
    const a = account(req);
    const { period } = z
      .object({ period: z.enum(['hour', 'today', 'all']) })
      .strict()
      .parse(req.body);
    im.invalidate(a);
    activity.purge(
      a,
      period === 'hour'
        ? Date.now() - 3600000
        : period === 'today'
          ? new Date().setHours(0, 0, 0, 0)
          : 0,
    );
    return state(a);
  });
  app.post(base + '/activity/observe', async (req) => {
    const a = account(req);
    if (service.activeOwner === a.owner) await activity.observe(a);
    return { ok: true };
  });
  app.post(base + '/leave', async (req) => {
    service.leave(account(req));
    return { ok: true };
  });
  app.post(base + '/return', async (req) => {
    const a = account(req);
    work.observe(a);
    suggest(a, projects.list(a.owner), sessions);
    await work.ready(a, token(req));
    return service.snapshot(a);
  });
  app.post(base + '/messages', async (req) =>
    service.send(account(req), token(req), submission.parse(req.body)),
  );
  app.post(base + '/stop', async (req) => {
    const a = account(req);
    service.stop(a, z.object({ id: z.uuid() }).strict().parse(req.body).id);
    return service.snapshot(a);
  });
  app.post(base + '/presented', async (req) => {
    const a = account(req);
    const { id, digest } = z
      .object({ id: z.uuid(), digest: z.string().length(64), windowId: z.uuid() })
      .strict()
      .parse(req.body);
    const msg = a.get<RecordMessage>('message', id);
    if (msg?.source === 'im-offer') await im.presented(a, msg, digest);
    else await work.presented(a, token(req), id, digest);
    return service.snapshot(a);
  });
  app.post(base + '/control', async (req) => {
    const a = account(req);
    const { id, version, action } = z
      .object({
        id: z.uuid(),
        version: revision,
        action: z.enum(['confirm', 'pause', 'cancel', 'takeover', 'retry', 'resume', 'accept']),
      })
      .strict()
      .parse(req.body);
    await work.control(a, token(req), id, version, action);
    return service.snapshot(a);
  });
  app.post(base + '/answer', async (req) => {
    const a = account(req);
    const { id, version, answer } = z
      .object({ id: z.uuid(), version: revision, answer: decision })
      .strict()
      .parse(req.body);
    work.answer(a, id, version, answer);
    return service.snapshot(a);
  });
  app.put(base + '/draft', async (req) => {
    const a = account(req);
    const {
      text,
      revision: expected,
      attachmentIds,
      replyTo,
    } = z
      .object({
        text: z.string().max(16000),
        revision,
        attachmentIds: assetIds,
        replyTo: z.string().min(1).max(80).optional(),
      })
      .strict()
      .parse(req.body);
    return files.draft(a, text, expected, attachmentIds, replyTo);
  });
  app.get(base + '/export', async (req, reply) => {
    const a = account(req);
    reply.header('cache-control', 'no-store');
    return a
      .list<RecordMessage>('message')
      .filter((m) => !m.hidden)
      .sort((x, y) => x.seq - y.seq)
      .map((m) => ({ at: m.at, role: m.role, text: m.text }));
  });
  app.post(base + '/clear', async (req) => {
    const a = account(req);
    const { seq, draftRevision } = z
      .object({ seq: revision, draftRevision: revision })
      .strict()
      .parse(req.body);
    if (a.get('turn') || seq !== a.seq || a.draft().revision !== draftRevision)
      return reject(409, '对话已有更新，请查看后再清空。');
    if (a.works().some(activeWork))
      return reject(409, '请先处理仍在跟进的委托。项目会话和交付物会保留。');
    const draft = a.draft();
    const list = a.list<RecordMessage>('message');
    im.leave(a);
    a.transaction(() => {
      for (const w of a.works()) {
        releasePersonalGoal(a,w);
        const binding = w.binding ?? w.previous?.at(-1);
        if (binding) service.host.board.retirePersonal(a.owner, w.id, binding, true);
      }
      for (const m of list) {
        if (m.requestId)
          a.put('message', {
            id: m.id,
            requestId: m.requestId,
            requestDigest: m.requestDigest,
            seq: m.seq,
            hidden: true,
          });
        else a.remove('message', m.id);
      }
      for (const kind of ['work', 'brief', 'assessment', 'suggestion'] as const)
        for (const row of a.list<{ id: string }>(kind)) a.remove(kind, row.id);
      a.saveDraft({ revision: draft.revision, text: '', attachments: [] });
      a.cleared();
    });
    await files.forget(a, [
      ...list.flatMap((m) => m.attachments?.map((file) => file.id) ?? []),
      ...draft.attachments.map((f) => f.id),
    ]);
    return { ok: true };
  });
  registerLocalAttachmentRoutes(
    app,
    files.local,
    async (req) => files.scope(account(req)),
    base + '/attachments',
  );
  im.routes(app, account);
}
