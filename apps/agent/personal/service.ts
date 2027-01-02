import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Store } from '../../../packages/shared/store.ts';
import {
  imNames,
  type PersonalInput,
  type PersonalSnapshot,
  type PersonalMessage,
} from '../../../packages/shared/personal-agent.ts';
import { now } from '../../../packages/shared/types.ts';
import type { SessionService } from '../sessions.ts';
import {
  Account,
  hash,
  type RecordMessage,
  reject,
  setupIndex,
  type TurnRecord,
} from './account.ts';
import { Activity, type ActivitySensor } from './activity.ts';
import { InvalidPlan, type ModelInput, type Proposal } from './model.ts';
import { PersonalSoulStore } from './soul.ts';
import { displayedContext, namesProject, normalize } from './intent.ts';
import { PersonalWork, diagnostic, view, type WorkHost } from './work.ts';
import { publish, preparePlan } from './plan.ts';
import {
  forget,
  remember,
  materials,
  recall,
  recallReport,
  sessionCandidates,
  preferWork,
  sensitiveNote,
  personalRecall,
} from './context.ts';
import { PersonalIm } from './im.ts';
import type { ImRuntime } from './im-native.ts';
import { focusRequest, progress } from './attention.ts';
import { registerPersonal } from './routes.ts';
import { personalDisplayText, personalDisplayWork } from './display.ts';
import { reportPaths, reportPresenter } from './reports.ts';

type Host = WorkHost & {
  onLeave?: (a:Account)=>void;
  store: Store;
  sessions: SessionService;
  dataDir: string;
  globalDir?: string;
  apiUrl: string;
  ask: (owner: string, token: string, input: ModelInput) => Promise<Proposal>;
  sensor?: ActivitySensor;
  imRuntime?: ImRuntime;
};
type Live = {
  id: string;
  controller: AbortController;
  text: string;
  done: Promise<void>;
  awaitingPlan?: boolean;
  cardScope?: string;
};
function publicMessage(a: Account, m: RecordMessage): PersonalMessage {
  const {
    reportHash,
    requestId,
    requestDigest,
    cardScope,
    sourceVersion,
    sourceFrom,
    hidden,
    interest,
    topic,
    replyTo,
    revisions,
    ...visible
  } = m;
  const { delivery } = visible;
  const text = personalDisplayText(visible.text);
  return {
    ...visible,
    text,
    assessmentSummary: visible.assessmentSummary && personalDisplayText(visible.assessmentSummary),
    sessionPaths: reportPaths(a, m, text),
    delivery: delivery && { ...delivery, title: personalDisplayText(delivery.title) },
  };
}
export class PersonalAgent {
  readonly activity: Activity;
  readonly work: PersonalWork;
  readonly im: PersonalIm;
  private turns = new Map<string, Live>();
  private recovered = new Set<string>();
  private selected?: Account;
  private generation = 0;
  private opening?: string;
  // A delayed response from the previous account must not reclaim the desktop.
  beginBootstrap(owner: string) {
    if (this.opening !== owner) {
      this.opening = owner;
      ++this.generation;
    }
    const started = this.generation;
    return (token: string) =>
      started === this.generation ? this.overview(owner, token) : undefined;
  }
  requireActive(owner: string) {
    if (!this.selected || this.selected.owner !== owner || this.closing)
      return reject(409, '个人助手的当前账号已改变，请重新加载。');
    return this.selected;
  }
  private timer: NodeJS.Timeout;
  private closing = false;
  constructor(readonly host: Host) {
    setupIndex(host.store);
    this.work = new PersonalWork(host, (a) =>
      !this.closing && this.selected?.key === a.key ? this.selected : undefined,
    );
    this.activity = new Activity(host.sensor);
    this.im = new PersonalIm(this.activity, host.imRuntime);
    this.timer = setInterval(() => {
      if (this.selected && !this.closing) {
        try {
          this.im.expire(this.selected);
          this.activity.maintain(this.selected);
          this.work.observe(this.selected);
        } catch {
          /* Retry reconciliation from durable state. */
        }
      }
    }, 1500);
    this.timer.unref();
  }
  account(owner: string) {
    return new Account(
      this.host.store,
      owner,
      this.host.globalDir ?? join(this.host.dataDir, 'global'),
      this.host.apiUrl,
    );
  }
  activate(owner: string) {
    const a = this.account(owner);
    if (this.selected?.key !== a.key) {
      if (this.selected) this.leave(this.selected);
      this.selected = a;
      this.activity.select(a);
    }
    if (!this.recovered.has(a.key)) {
      this.work.restoreDeliveries(a);
      this.recovered.add(a.key);
      const previous = a.get<TurnRecord>('turn');
      if (previous && !this.turns.has(a.key)) {
        a.transaction(() => {
          a.say('上次回复在应用退出时中断，消息还在。我没有自动重发。', { kind: 'note' });
          a.remove('turn');
        });
      }
      this.activity.expire(a);
      void this.host.files.local.expirePersonal(a.key, Date.now() - 86400000).catch(() => {});
    }
    return a;
  }
  leave(a: Account) {
    this.turns.get(a.key)?.controller.abort();
    this.work.leave(a);
    this.im.leave(a);
    if (this.opening === a.owner) {
      this.opening = undefined;
      ++this.generation;
    }
    if (this.selected?.key === a.key) {
      this.host.onLeave?.(a);
      this.selected = undefined;
      this.activity.select(undefined);
    }
  }
  get activeOwner() {
    return this.selected?.owner;
  }
  overview(owner: string, token: string) {
    const a = this.activate(owner);
    this.work.observe(a);
    if (a.hasPreparing()) void this.work.ready(a, token).catch(() => {});
    return { ...this.work.overview(a), observe: a.preferences().history };
  }
  snapshot(a: Account, before?: number, limit = 60, after?: number): PersonalSnapshot {
    this.work.observe(a);
    const page = a.page(before, limit, after);
    const live = this.turns.get(a.key);
    const pending = this.work.overview(a).pending;
    const refs = page.messages.flatMap((m) => m.workIds ?? []);
    const present = reportPresenter(a);
    return {
      historyRevision: a.historyRevision,
      // Give the latest delivery priority within the inline report budget.
      messages: page.messages
        .reverse()
        .map((m) => publicMessage(a, present(this.im.display(a, m))))
        .reverse(),
      hasEarlier: page.hasEarlier,
      works: preferWork(a, a.timelineWorks(refs)).map((work) => personalDisplayWork(view(work))),
      pending,
      next: a.seq,
      turn: live ? { id: live.id, text: personalDisplayText(live.text) } : undefined,
      ...(!before && !after ? { draft: a.draft() } : {}),
    };
  }
  stop(a: Account, id: string) {
    const current = this.turns.get(a.key);
    if (!current || current.id !== id) return;
    current.controller.abort();
    this.turns.delete(a.key);
    a.transaction(() => {
      a.remove('turn');
      a.say('已停止这次回复，已经派出的工作仍会继续。', { kind: 'note' });
    });
  }
  // One turn at a time in the real personal conversation. Requests and replies
  // can be looked up only in this host's current, random authorisation scope.
  card(a: Account, token: string, route: string, id: string, text?: string) {
    const scope = hash(['lmc1', a.key, route]);
    const raw = hash([scope, id]);
    // Use an internal UUID so the normal desktop Stop button still works.
    const requestId = [raw.slice(0, 8), raw.slice(8, 12), '4' + raw.slice(13, 16),
      'a' + raw.slice(17, 20), raw.slice(20, 32)].join('-');
    if (text !== undefined)
      this.submit(a, token, { requestId, text, attachmentIds: [] }, scope);
    const live = this.turns.get(a.key);
    if (live?.id === requestId && live.cardScope === scope)
      return { id, status: 'pending' };
    const answer = a.get<RecordMessage>('message', hash([scope, requestId, 'answer']));
    if (answer?.cardScope !== scope || answer.kind !== 'chat' || answer.role !== 'assistant')
      return { id, status: 'failed' };
    return { id, status: 'ready', reply: Array.from(personalDisplayText(answer.text)).slice(0, 512).join('') };
  }

  cancelCard(a: Account, route: string) {
    const turn = this.turns.get(a.key);
    if (turn?.cardScope === hash(['lmc1', a.key, route])) this.stop(a, turn.id);
    return { ok: true };
  }

  send(a: Account, token: string, input: PersonalInput) {
    this.submit(a, token, input);
    return this.snapshot(a);
  }

  private submit(a: Account, token: string, input: PersonalInput, cardScope?: string) {
    const requestDigest = hash(input);
    const existing = a.messageFor(input.requestId);
    if (existing) {
      if (existing.requestDigest !== requestDigest || existing.cardScope !== cardScope)
        reject(409, '这条消息的标识已使用，请重新发送。');
      return;
    }
    const last = !cardScope && !input.replyTo && a.page((input.visibleSeq ?? a.seq) + 1, 1).messages.at(-1);
    const reference = cardScope ? undefined :
      last && last.kind === 'result' && last.role === 'assistant'
        ? last
        : displayedContext(a, input.replyTo, input.visibleSeq);
    const live = this.turns.get(a.key);
    // Only the stop endpoint can interrupt the outstanding model request.
    // A new message may be a query about cancellation rather than a command.
    if (live) return reject(409, '上一条消息还在回复中，你的草稿已保留。');
    const assets = this.host.files.assets(a, input.attachmentIds);
    const message = a.transaction(() => {
      if (input.draftRevision !== undefined) {
        const draft = a.draft();
        if (
          draft.text.trim() !== input.text ||
          draft.replyTo !== input.replyTo ||
          hash(draft.attachments.map((f) => f.id)) !== hash(input.attachmentIds)
        )
          reject(409, '发送的内容与当前草稿不一致，请重新加载核对。');
        a.saveDraft({ revision: input.draftRevision, text: '', attachments: [] });
      }
      this.host.files.local.retain(this.host.files.scope(a), input.attachmentIds);
      const msg = a.say(input.text, {
        role: 'user',
        id: hash([a.key, input.requestId]),
        requestId: input.requestId,
        requestDigest,
        ...(cardScope ? { cardScope, localOnly: true } : {}),
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        ...(assets.length ? { attachments: assets } : {}),
      });
      a.put<TurnRecord>('turn', {
        id: a.key,
        messageId: msg.id,
        requestId: input.requestId,
        startedAt: now(),
      });
      return msg;
    });
    const turn: Live = {
      id: input.requestId,
      cardScope,
      text: '',
      controller: new AbortController(),
      done: Promise.resolve(),
    };
    this.turns.set(a.key, turn);
    turn.done = this.respond(a, token, turn, message, reference, input.visibleSeq)
      .catch((error) => {
        if (turn.controller.signal.aborted || this.closing) return;
        if (cardScope) {
          a.say('轻喵卡对话未完成，请重新提问。', { kind: 'error', localOnly: true });
          return;
        }
        a.say(diagnostic(error), {
          kind: 'error',
          replyTo: turn.awaitingPlan ? message.id : undefined,
        });
      })
      .finally(() => {
        if (this.turns.get(a.key) === turn) {
          this.turns.delete(a.key);
          a.remove('turn');
        }
      });
  }

  private async activityAction(
    a: Account,
    action: Extract<Proposal, { kind: 'activity' }>['action'],
    signal: AbortSignal,
  ) {
    const prefs = a.preferences();
    if (action === 'pause' || action === 'disable') {
      const off = action === 'disable';
      a.configure(
        off ? { history: false } : { pausedUntil: new Date(Date.now() + 3600000).toISOString() },
        prefs.revision,
      );
      this.im.invalidate(a);
      this.activity.invalidate(a);
      a.say(off ? '已关闭电脑历史记录。' : '已暂停记录一小时，期间不会补采。', { kind: 'note' });
      return true;
    }
    if (action === 'usage') {
      const usage = await this.activity.overview(a);
      signal.throwIfAborted();
      const rows = usage.im.slice(0, 8).map((row) => {
        const time = row.activeSeconds
          ? row.activeSeconds < 60
            ? '不足 1 分钟'
            : Math.floor(row.activeSeconds / 60) + ' 分钟'
          : '没有可用的前台记录';
        return (
          '- ' +
          imNames[row.id] +
          '　' +
          time +
          (row.activeDays ? '，分布在 ' + row.activeDays + ' 天' : '') +
          (row.installed ? '，安装清单中有记录' : '')
        );
      });
      const answer =
        !prefs.history || !prefs.recognizeIm
          ? '尚未开启常用通讯应用识别。可以在「设置 → 个人助手 → 电脑历史记录」里单独开启。'
          : rows.length
            ? '过去 ' +
              prefs.retentionDays +
              ' 天在这台电脑上观察到的情况。\n\n' +
              rows.join('\n') +
              '\n\n前台活跃时间只包含开启期间的估算，不含后台常驻、锁屏和未观察的时段。没有读取聊天内容。'
            : '允许的观察时段中还没有足够的记录。';
      a.say(answer, { kind: 'note', localOnly: true, sourceVersion: prefs.revision });
      return true;
    }
    if (action === 'recent') {
      const seen = this.activity.list(a).filter((e) => !e.im);
      if (seen.length) {
        a.say(
          '最近的本机活动\n\n' +
            seen
              .slice(0, 5)
              .map(
                (e) =>
                  '- ' +
                  new Date(e.at).toLocaleTimeString('zh-CN') +
                  '　' +
                  [e.app, e.detail, e.excerpt].filter(Boolean).join(' · '),
              )
              .join('\n') +
            '\n\n这些记录只能说明当时看过什么，不能证明工作完成。',
          {
            localOnly: true,
            sourceVersion: prefs.revision,
            sourceFrom: seen.slice(0, 5).at(-1)?.at,
          },
        );
        return true;
      }
    }
    a.say('没有可用于核对的本机活动记录。', { kind: 'note', localOnly: true });
  }

  private preference(
    a: Account,
    msg: RecordMessage,
    { action, value, period }: Extract<Proposal, { kind: 'preference' }>,
  ) {
    const prefs = a.preferences();
    a.put('message', { ...msg, localOnly: true });
    if (action === 'clearFocus') {
      a.configure({ focus: '' }, prefs.revision);
      a.say('已清空当前关注，已交办的工作保持不变。', { kind: 'note' });
      return true;
    }
    const original = () =>
      value && msg.text.includes(value) ? value : reject(409, '偏好内容必须引用本次用户原话。');
    if ((action === 'focus' || action === 'remember') && sensitiveNote(msg.text)) {
      a.say('这看起来包含敏感信息，我没有保存为偏好或关注点。', { kind: 'note', localOnly: true });
      return;
    }
    if (action === 'focus') {
      const focus = focusRequest(original(), period);

      if (focus.focusUntil && Date.parse(focus.focusUntil) <= Date.now()) {
        a.say('这个时段已经过去了，当前关注保持不变。');
        return true;
      }
      a.configure(focus, prefs.revision);
      const until = focus.focusUntil
        ? '，到' +
          new Date(focus.focusUntil).toLocaleString('zh-CN', {
            month: 'numeric',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }) +
          '自动结束'
        : '';
      a.say('我会优先留意这件事' + until + '。其他已经交办的工作照常跟进。', {
        kind: 'note',
        localOnly: true,
      });
      return true;
    }
    if (action === 'remember') {
      remember(a, original(), msg.id);
      a.say('记住了。你可以在「设置 → 个人助手 → 记忆与来源」里更正或删除。', {
        kind: 'note',
        localOnly: true,
      });
      return true;
    }
    if (action === 'forget') {
      const target = normalize(original());
      const matches = a.memory().filter((n) => target && normalize(n.text).includes(target));
      if (matches.length === 1) {
        forget(a, matches[0]);
        a.say('已从个人记忆里移除。原聊天记录仍在。', { kind: 'note' });
      } else a.say('没有找到唯一对应的个人记忆。可以在「设置 → 个人助手」里选中要移除的那条。');
      return true;
    }
    if (action === 'list') {
      const notes = a.memory().map((n) => '- ' + n.text);
      a.say(
        notes.length ? '你明确让我记住的内容\n\n' + notes.join('\n') : '你还没有让我长期记住什么。',
        { kind: 'note', localOnly: true },
      );
      return true;
    }
  }

  private async applyControl(
    a: Account,
    token: string,
    msg: RecordMessage,
    ref: RecordMessage | undefined,
    visibleSeq: number | undefined,
    visible: Map<string, number>,
    decision: Extract<Proposal, { kind: 'control' | 'approval' | 'choice' | 'progress' }>,
  ) {
    this.work.observe(a);
    const all = a.works().sort((x, y) => y.updatedAt.localeCompare(x.updatedAt));
    if (decision.kind === 'progress') {
      if (decision.workIds?.some((id) => !visible.has(id))) reject(409, '没有找到对应的委托。');
      return progress(a, decision, all);
    }
    if (decision.kind === 'choice') {
      const choices = all.filter((w) => w.state === 'decision' && w.decision);
      const latest = a.page(msg.seq, 1).messages.at(-1);
      const target = msg.replyTo
        ? ref
        : latest && latest.seq === visibleSeq && choices.length === 1
          ? latest
          : undefined;
      const work = choices.find(
        (w) =>
          target?.kind === 'question' &&
          target.source === w.decision?.id &&
          target.workIds?.includes(w.id) &&
          target.revisions?.[w.id] === w.revision,
      );
      if (
        !work?.decision ||
        visible.get(work.id) !== work.version ||
        decision.index >= work.decision.options.length
      )
        return reject(409, '没有对应这条回复的有效选择，请核对原问题。');
      return this.work.answer(a, work.id, work.version, {
        id: work.decision.id,
        index: decision.index,
      });
    }
    if (decision.kind === 'approval') {
      if (
        !msg.replyTo &&
        all.filter((w) => w.state === 'confirm' || w.state === 'planned').length > 1
      ) {
        a.say('有多份计划等你确认。请回复要开始的那条计划，或在对应的计划下选择。');
        return true;
      }
      const waiting = all.filter(
        (w) =>
          w.state === 'confirm' &&
          visible.get(w.id) === w.version &&
          w.planId === ref?.id &&
          ref.kind === 'plan' &&
          (msg.replyTo ||
            (visibleSeq === ref.seq && a.page(msg.seq, 1).messages[0]?.id === ref.id)),
      );
      if (!waiting.length) {
        a.say(
          all.some((w) => w.state === 'confirm')
            ? '这句话没有对应到当前计划。请回复要开始的那条计划。'
            : '好。现在没有等待确认的计划，我不会因此开工。',
        );
        return true;
      }
      if (waiting.length > 1) {
        a.say('有多项安排在等确认，请在对应的计划下选择要开始的那一项。');
        return true;
      }
      for (const w of waiting) await this.work.control(a, token, w.id, w.version, 'confirm');
      return true;
    }
    // Validate all targets before executing the first action. Never expand
    // a model-selected id to a whole group by searching the user's text.
    const ids = new Set([decision.workId, ...(decision.additionalWorkIds ?? [])]);
    const targets = [...ids].map((id) => a.work(id));
    for (const w of targets) {
      if (
        visible.get(w.id) !== w.version ||
        !view(w).allowed.includes(decision.action) ||
        (msg.replyTo && (!ref?.workIds?.includes(w.id) || ref.revisions?.[w.id] !== w.revision))
      )
        reject(409, '目标委托或版本与当前要求不符，我没有更改执行状态。');
    }
    await Promise.all(
      targets.map((w) => this.work.control(a, token, w.id, w.version, decision.action)),
    );
  }

  private async respond(
    a: Account,
    token: string,
    turn: Live,
    message: RecordMessage,
    reference?: RecordMessage,
    visibleSeq?: number,
  ) {
    const signal = turn.controller.signal;
    if (turn.cardScope) {
      // This branch deliberately runs before IM, lookup and project planning.
      // No ordinary chat, assistant deliveries or work identifiers enter BLE.
      const cardScope = turn.cardScope;
      const recent = a.page(message.seq, 32).messages
        .filter((m) => m.cardScope === cardScope && m.kind === 'chat')
        .slice(-8)
        .map(({ role, text }) => ({ role, text: text.slice(0, 1024) }));
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(50_000)]);
      const result = await this.host.ask(a.owner, token, {
        cardChat: true,
        soul: new PersonalSoulStore(a).read().content,
        context: { recent },
        prompt: message.text,
        signal: bounded,
      });
      bounded.throwIfAborted();
      this.requireActive(a.owner);
      if (result.kind !== 'reply' || result.follow) throw Error('轻喵卡只允许对话');
      a.say(result.text, {
        id: hash([cardScope, turn.id, 'answer']),
        cardScope,
        localOnly: true,
      });
      return;
    }
    // A reply to this explicit consent command shares one local IM excerpt
    // with an isolated model call. Do not send the excerpt to the planner.
    if (
      !message.attachments?.length &&
      (await this.im.summarize(a, message, reference, signal, (input) =>
        this.host.ask(a.owner, token, input),
      ))
    )
      return;
    signal.throwIfAborted();
    this.work.observe(a);
    const projects = this.host.projects.list(a.owner);
    const soul = new PersonalSoulStore(a).read();
    const { context, visible, retry } = materials(a, projects, message, reference);
    let candidates = sessionCandidates(a, projects, message, reference, this.host.board);
    const { files, images } = await this.host.files.context(a, message.attachments ?? [], signal);
    const prefs = a.preferences();
    let activity: ReturnType<Activity['forModel']> = [];
    let revision: number | undefined;
    const check = () => {
      signal.throwIfAborted();
      const current = a.preferences();
      if (revision !== undefined && revision !== current.revision)
        reject(409, '电脑历史的使用范围刚刚改变，我已丢弃原回复。');
      if (hash(current.excludedProjects) !== hash(prefs.excludedProjects))
        reject(409, '可查阅的项目刚刚改变，请重新提问。');
    };
    let lookupResult: unknown;
    const ask = (lookup?: unknown, clarification?: string) => {
      check();
      lookupResult = lookup;
      return this.host.ask(a.owner, token, {
        soul: soul.content,
        context: {
          ...context,
          sessionCandidates: candidates,
          lookup,
          activity,
          files,
          clarification,
        },
        prompt: message.text || '请描述所附图片或文档，不执行操作。',
        signal,
        images,
        delta: (text) => {
          if (!signal.aborted && revision === undefined) turn.text = text;
        },
      });
    };
    // An interrupted model turn has not dispatched anything. A later
    // validation or control error must never make the request replayable.
    turn.awaitingPlan = true;
    let response = await ask().catch(async error=>{
      if (!(error instanceof InvalidPlan)) throw error;
      check();
      const fixed=await ask(undefined,'上一次计划格式不符合约定。只重写 plan 的 JSON，保留全部原要求及确认边界。请检查 '+error.fields.join('、'));
      if(fixed.kind!=='plan') throw error;
      return fixed;
    });
    turn.awaitingPlan = false;
    check();
    let source: string | undefined;
    let personalSource: number | undefined;
    if (response.kind === 'lookup' && response.workId) {
      const report = recallReport(
        a,
        response.workId,
        response.query,
        visible,
        reference,
        response.projectId,
      );
      source = report?.sessionId;
      response = await ask({ report: report ?? null });
      check();
    } else if (response.kind === 'lookup') {
      const lookup = recall(a, response.query, projects, this.host.sessions, response.projectId);
      candidates = sessionCandidates(
        a,
        projects,
        message,
        reference,
        this.host.board,
        lookup.map((s) => s.id),
      );
      const personal = response.projectId ? [] : personalRecall(a, response.query, message.seq);
      source = lookup.length === 1 ? lookup[0].id : undefined;
      personalSource = personal.length && !lookup.length ? personal[0].seq : undefined;
      response = await ask({ sessions: lookup, previousUserMessages: personal });
      check();
    }
    if (retry && response.kind === 'plan' && response.retryOf === undefined) {
      // A plan based on just a follow-up can silently discard the original
      // brief. Ask the planner to resolve the reference before any dispatch.
      response = await ask(
        lookupResult,
        '请核对当前要求与 failedRequest 的关系。继续原要求时在 plan 顶层返回 retryOf 对应的数字序号，独立计划返回 retryOf:null。',
      );
      check();
      if (response.kind !== 'reply' && (response.kind !== 'plan' || response.retryOf === undefined))
        reject(409, '上次未完成的要求仍已保存。请回复对应消息，确认要继续的工作。');
    }
    if ('quote' in response && (!message.text || response.quote !== message.text.trim()))
      reject(409, '没有核对到当前完整原话，未改变委托或偏好。');
    if (response.kind === 'activity' && response.action === 'lookup') {
      if (prefs.revision !== a.preferences().revision) reject(409, '电脑历史的使用范围刚刚改变。');
      activity = this.activity.forModel(a, message.text, true);
      if (!activity.length)
        return void a.say('没有可用于核对的本机活动记录。', { kind: 'note', localOnly: true });
      revision = prefs.revision;
      response = await ask();
      check();
      if (response.kind !== 'reply') return reject(409, '本机活动只用于回答问题，不能派发工作。');
    }
    if (response.kind === 'reply') {
      const follow = response.follow;
      if (
        follow &&
        revision === undefined &&
        !source &&
        !personalSource &&
        follow.quote === message.text.trim() &&
        !prefs.excludedProjects.includes(follow.projectId) &&
        projects.some((p) => p.id === follow.projectId && namesProject(message.text, p.name))
      ) {
        a.put('message', {
          ...message,
          interest: { projectId: follow.projectId, enabled: follow.enabled },
        });
      }
      a.say(response.text, {
        projectSessionId: source,
        personalSource,
        sourceVersion: revision,
        sourceFrom: activity.at(-1)?.at,
        localOnly: personalSource || activity.length ? true : undefined,
      });
      return;
    }
    if (response.kind === 'lookup') {
      a.say('现有记录不足以确定是哪一项。可以告诉我项目名称或上次讨论用的关键词吗？', {
        kind: 'question',
      });
      return;
    }
    if (response.kind === 'unsupported') {
      a.say(
        response.reason === 'budget'
          ? '目前还不能为多次模型调用和工具费用设置合并硬上限。已解读本次要求，未派发工作。'
          : '我现在能跟进委托进度，还不能保证按指定条件或时间提醒你。这次没有创建提醒或安排执行。',
        { kind: 'note', localOnly: true },
      );
      return;
    }
    if (response.kind === 'communication') {
      await this.im.direct(a, message, response, reference, signal);
      return;
    }
    if (response.kind === 'preference' || response.kind === 'activity') {
      if (prefs.revision !== a.preferences().revision)
        reject(409, '设置已在其他窗口改变，请核对最新状态。');
      if (response.kind === 'preference') this.preference(a, message, response);
      else await this.activityAction(a, response.action, signal);
      return;
    }
    if (response.kind !== 'plan') {
      await this.applyControl(a, token, message, reference, visibleSeq, visible, response);
      return;
    }
    if (!message.text) reject(409, '请直接说明要交给哪个项目以及它可以使用哪些材料。');
    // The model call may outlive an edit, archive, or a new run. Revalidate
    // only titles that were actually shown in this turn before binding one.
    const choices = response.items.some((item) => item.sessionId)
      ? sessionCandidates(
          a,
          projects,
          message,
          reference,
          this.host.board,
          candidates.map((c) => c.sessionId),
        ).filter((c) =>
          candidates.some(
            (shown) =>
              shown.sessionId === c.sessionId &&
              shown.projectId === c.projectId &&
              shown.updatedAt === c.updatedAt,
          ),
        )
      : [];
    const { work, confirm, discussionItems } = preparePlan(
      a,
      projects,
      response,
      message,
      visible,
      reference,
      choices,
      retry,
      context.dream,
    );
    if (discussionItems.length)
      a.say(
        (work.length ? '以下部分仅提供方案。' : '先看方案，这次没有创建项目或派发工作。') +
          '\n\n' +
          discussionItems.join('\n\n'),
      );
    if (!work.length) return;
    await this.work.revise(a, work, signal);
    check();
    publish(a, work, confirm);
  }
  routes(
    app: FastifyInstance,
    user: (req: FastifyRequest) => string,
    token: (req: FastifyRequest) => string,
  ) {
    registerPersonal(this, app, user, token);
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    this.activity.select(undefined);
    for (const turn of this.turns.values()) turn.controller.abort();
    await Promise.allSettled([
      this.work.close(),
      this.im.close(),
      ...Array.from(this.turns.values(), (t) => t.done),
    ]);
  }
}
