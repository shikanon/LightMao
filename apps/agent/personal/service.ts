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
import { type ModelInput, type Proposal } from './model.ts';
import { PersonalSoulStore } from './soul.ts';
import {
  chooseWorks,
  controlIntent,
  displayedContext,
  gates,
  normalize,
  shortAgree,
} from './intent.ts';
import { PersonalWork, diagnostic, view, type WorkHost } from './work.ts';
import { publish, preparePlan } from './plan.ts';
import {
  forget,
  remember,
  materials,
  recall,
  preferWork,
  sensitiveNote,
  personalRecall,
} from './context.ts';
import { PersonalIm } from './im.ts';
import type { ImRuntime } from './im-native.ts';
import { focusRequest, progress } from './attention.ts';
import { registerPersonal } from './routes.ts';

type Host = WorkHost & {
  store: Store;
  sessions: SessionService;
  dataDir: string;
  globalDir?: string;
  apiUrl: string;
  ask: (owner: string, token: string, input: ModelInput) => Promise<Proposal>;
  sensor?: ActivitySensor;
  imRuntime?: ImRuntime;
};
type Live = { id: string; controller: AbortController; text: string; done: Promise<void> };
function publicMessage(m: RecordMessage): PersonalMessage {
  const {
    requestId,
    requestDigest,
    sourceVersion,
    sourceFrom,
    hidden,
    topic,
    replyTo,
    revisions,
    ...visible
  } = m;
  return visible;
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
    this.im.leave(a);
    if (this.opening === a.owner) {
      this.opening = undefined;
      ++this.generation;
    }
    if (this.selected?.key === a.key) {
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
    return {
      historyRevision: a.historyRevision,
      messages: page.messages.map((m) => publicMessage(this.im.display(a, m))),
      hasEarlier: page.hasEarlier,
      works: preferWork(a, a.timelineWorks(refs)).map(view),
      pending,
      next: a.seq,
      turn: live ? { id: live.id, text: live.text } : undefined,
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
  send(a: Account, token: string, input: PersonalInput) {
    const requestDigest = hash(input);
    const existing = a.messageFor(input.requestId);
    if (existing) {
      if (existing.requestDigest !== requestDigest)
        reject(409, '这条消息的标识已使用，请重新发送。');
      return this.snapshot(a);
    }
    const reference = displayedContext(a, input.replyTo, input.visibleSeq);
    const live = this.turns.get(a.key);
    if (live) {
      if (
        !controlIntent(input.text) &&
        !/^(?:请|帮我)?清除\s*QQ\s*临时记录/i.test(input.text) &&
        !/(?:暂停|关闭|断开|别再|停止|撤销)(?:电脑历史|活动记录|屏幕观察|从?飞书|从?钉钉|.{0,12}授权)/.test(
          input.text,
        )
      )
        return reject(409, '上一条消息还在回复中，你的草稿已保留。');
      this.stop(a, live.id);
    }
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
      text: '',
      controller: new AbortController(),
      done: Promise.resolve(),
    };
    this.turns.set(a.key, turn);
    turn.done = this.respond(a, token, turn, message, reference, input.visibleSeq)
      .catch((error) => {
        if (!turn.controller.signal.aborted && !this.closing)
          a.say(diagnostic(error), { kind: 'error' });
      })
      .finally(() => {
        if (this.turns.get(a.key) === turn) {
          this.turns.delete(a.key);
          a.remove('turn');
        }
      });
    return this.snapshot(a);
  }

  private async direct(
    a: Account,
    token: string,
    msg: RecordMessage,
    ref: RecordMessage | undefined,
    signal: AbortSignal,
    visibleSeq?: number,
  ) {
    const text = msg.text.trim();
    if (/^发送给当前模型总结[。！!]*$/.test(text))
      return this.im.summarize(a, msg, ref, signal, (input) =>
        this.host.ask(a.owner, token, input),
      );
    const prefs = a.preferences();
    if (/^(?:请|帮我)?(?:暂停|关闭)(?:电脑历史(?:记录)?|活动记录|屏幕观察)/.test(text)) {
      const off = text.includes('关闭');
      a.configure(
        off ? { history: false } : { pausedUntil: new Date(Date.now() + 3600000).toISOString() },
        prefs.revision,
      );
      this.im.invalidate(a);
      this.activity.invalidate(a);
      a.say(off ? '已关闭电脑历史记录。' : '已暂停记录一小时，期间不会补采。', { kind: 'note' });
      return true;
    }
    if (
      /(?:常用|用得最多|最常用|使用时长|使用时间|用了多久|装了哪些).{0,10}(?:通讯|聊天|沟通|IM|飞书|钉钉|微信)|(?:通讯|聊天|沟通|IM|飞书|钉钉|微信).{0,10}(?:用得最多|最常用|使用时长|用了多久|用多久|用了多长)/i.test(
        text,
      ) &&
      !/开发|功能|实现|方案|集成|优化/.test(text)
    ) {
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
    if (
      /^(?:我)?(?:刚才|之前)(?:在忙什么|做到哪[里儿了]*|看了什么|在做什么|用过哪些应用)[？?。]*$/.test(
        text,
      )
    ) {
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
    if (
      /^(?:请|麻烦)?(?:别再|不要|停止|禁止|断开|撤销|不用再|不再|关闭|别从|别用|别读).{0,36}(?:飞书|钉钉|feishu|dingtalk)/i.test(
        text,
      ) &&
      (await this.im.direct(a, msg, ref, signal))
    )
      return true;
    // A bounded price request cannot be silently converted to an unbounded
    // provider call or a separate allowance for each branch.
    if (
      /(?:预算|上限|最多(?:花|用)|不(?:要|得)?超(?:过)?|至多).{0,12}(?:[¥￥$]\s*\d+|\d+(?:\.\d+)?\s*(?:元|块钱|美元|猫粮|tokens?))/i.test(
        text,
      )
    ) {
      a.say('目前还不能为多次模型调用和工具费用设置合并硬上限。我没有调用模型或派发工作。', {
        kind: 'note',
        localOnly: true,
      });
      return true;
    }
    if (
      /^(?:请|帮我|请你|记住)?(?:在|到|当|等|明天|下周|每[天周月])?.{0,36}提醒我/.test(text) &&
      !/(?:怎么|如何|功能|设置|界面|开发|加入|别再|不需要|不要)/.test(text)
    ) {
      a.say(
        '我现在能跟进委托进度，还不能保证按指定条件或时间提醒你。这次没有创建提醒或安排执行。',
        { kind: 'note' },
      );
      return true;
    }
    const memory = text.match(
      /^(?:请|帮我)?(?:请你)?(?:记住|记一下|以后记得)[，,：:\s]*(.{1,400})$/s,
    );
    const focus = focusRequest(text);
    const forgetText = text.match(/^(?:请|帮我)?(?:忘记|忘掉)[，,：:\s]*(.{1,400})$/s);
    if (focus || memory || forgetText) {
      a.put('message', { ...msg, localOnly: true });
      if ((focus || memory) && sensitiveNote(text)) {
        a.say('这看起来包含敏感信息，我没有保存为偏好或关注点。', {
          kind: 'note',
          localOnly: true,
        });
        return true;
      }
    }
    if (
      /^(?:请|帮我)?(?:清除|清空|取消|忘掉|移除)(?:当前|现在|我的)?(?:的)?(?:重点关注|关注重点|关注点|关注)[。！]*$/.test(
        text,
      )
    ) {
      a.configure({ focus: '' }, prefs.revision);
      a.say('已清空当前关注，已交办的工作保持不变。', { kind: 'note' });
      return true;
    }
    if (focus) {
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
    if (memory) {
      remember(a, memory[1], msg.id);
      a.say('记住了。你可以在「设置 → 个人助手 → 记忆与来源」里更正或删除。', {
        kind: 'note',
        localOnly: true,
      });
      return true;
    }
    if (forgetText) {
      const matches = a
        .memory()
        .filter((n) => normalize(n.text).includes(normalize(forgetText[1])));
      if (matches.length === 1) {
        forget(a, matches[0]);
        a.say('已从个人记忆里移除。原聊天记录仍在。', { kind: 'note' });
      } else a.say('没有找到唯一对应的个人记忆。可以在「设置 → 个人助手」里选中要移除的那条。');
      return true;
    }
    if (
      /^(?:你)?(?:记住了什么|了解我什么|知道我什么|记得我什么|我的偏好|个人记忆)[?？。]*$/.test(
        text,
      )
    ) {
      const notes = a.memory().map((n) => '- ' + n.text);
      a.say(
        notes.length ? '你明确让我记住的内容\n\n' + notes.join('\n') : '你还没有让我长期记住什么。',
        { kind: 'note', localOnly: true },
      );
      return true;
    }
    this.work.observe(a);
    const all = a.works().sort((x, y) => y.updatedAt.localeCompare(x.updatedAt));
    // A typed answer belongs to the exact question on screen. Never infer a
    // choice from an assistant summary, a previous decision, or another window.
    const choices = all.filter((w) => w.state === 'decision' && w.decision);
    if (choices.length) {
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
      if (work?.decision) {
        const value = text.replace(/[。！]+$/, '').trim();
        const ordinal = value.match(
          /^(?:我)?(?:选|用|就选|选择)?第([一二三四1234])(?:项|个|种)(?:吧)?$/,
        );
        const index = ordinal
          ? (Number(ordinal[1]) || '一二三四'.indexOf(ordinal[1]) + 1) - 1
          : work.decision.options.findIndex(
              (o) => value === o || value === '选' + o || value === '我选' + o,
            );
        if (
          index >= 0 &&
          index < work.decision.options.length &&
          !controlIntent(text) &&
          !shortAgree.test(text)
        ) {
          this.work.answer(a, work.id, work.version, { id: work.decision.id, index });
          return true;
        }
      }
    }
    if (progress(a, text, all)) return true;
    if (shortAgree.test(text) || /^(?:按计划开始|确认执行|确认开始|同意执行)[。！]*$/.test(text)) {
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
    const action = controlIntent(text);
    if (action) {
      const candidates = all.filter((w) => view(w).allowed.includes(action));
      const targets = chooseWorks(candidates, ref, text);
      if (
        !targets.length ||
        (targets.length > 1 && !/全部|所有|全都|都停|一起停|all\b/i.test(text))
      ) {
        a.say(
          candidates.length
            ? '有几项工作可能符合，请告诉我具体的项目名或回复对应的那条消息。'
            : '目前没有能执行这项操作的委托。',
          { kind: 'question', workIds: candidates.map((w) => w.id) },
        );
      } else
        await Promise.all(targets.map((w) => this.work.control(a, token, w.id, w.version, action)));
      return true;
    }
    return this.im.direct(a, msg, ref, signal);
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
    if (
      !message.attachments?.length &&
      (await this.direct(a, token, message, reference, signal, visibleSeq))
    )
      return;
    signal.throwIfAborted();
    const projects = this.host.projects.list(a.owner);
    const soul = new PersonalSoulStore(a).read();
    const { context, visible } = materials(a, projects, message, reference);
    const { files, images } = await this.host.files.context(a, message.attachments ?? [], signal);
    const consult =
      /(?:刚才|最近|之前|昨[天晚]|刚刚|当前|这份|上次|正在|电脑活动|窗口里|屏幕上|现在在|我在)/.test(
        message.text,
      );
    const command =
      /(?:开工|派发|创建|安排|开发|帮我做|执行|帮我写|导出|生成|交给|开始做|新建|实现|修复|制作|委托)/.test(
        message.text,
      );
    const activity = consult && !command ? this.activity.forModel(a, message.text) : [];
    const prefs = a.preferences();
    const revision = activity.length ? prefs.revision : undefined;
    const check = () => {
      signal.throwIfAborted();
      const current = a.preferences();
      if (revision !== undefined && revision !== current.revision)
        reject(409, '电脑历史的使用范围刚刚改变，我已丢弃原回复。');
      if (hash(current.excludedProjects) !== hash(prefs.excludedProjects))
        reject(409, '可查阅的项目刚刚改变，请重新提问。');
    };
    const ask = (lookup?: unknown) => {
      check();
      return this.host.ask(a.owner, token, {
        soul: soul.content,
        context: { ...context, lookup, activity, files },
        prompt: message.text || '请描述所附图片或文档，不执行操作。',
        signal,
        images,
        delta: (text) => {
          if (!signal.aborted && revision === undefined) turn.text = text;
        },
      });
    };
    let response = await ask();
    check();
    let source: string | undefined;
    let personalSource: number | undefined;
    if (response.kind === 'lookup') {
      const lookup = recall(a, response.query, projects, this.host.sessions, response.projectId);
      const personal = response.projectId ? [] : personalRecall(a, response.query, message.seq);
      source = lookup.length === 1 ? lookup[0].id : undefined;
      personalSource = personal.length && !lookup.length ? personal[0].seq : undefined;
      response = await ask({ sessions: lookup, previousUserMessages: personal });
      check();
    }
    if (response.kind === 'reply') {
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
    if (response.kind === 'communication') {
      await this.im.offer(a, message, response, signal);
      return;
    }
    if (response.kind === 'control') {
      const w = a.work(response.workId);
      if (
        visible.get(w.id) !== w.version ||
        !chooseWorks([w], reference, message.text).length ||
        controlIntent(message.text) !== response.action
      )
        reject(409, '这项控制需要你明确指定委托和操作，我没有更改执行状态。');
      await this.work.control(a, token, w.id, w.version, response.action);
      return;
    }
    if (
      !message.text ||
      (revision !== undefined && /^(?:这个|按刚才|照着|就按这个|它)/.test(message.text))
    )
      reject(409, '请直接说明要交给哪个项目以及它可以使用哪些材料。');
    if (activity.length)
      reject(409, '这项安排涉及本机活动。请直接指定要交给会话的项目和要求，我没有转发窗口内容。');
    if (gates(message.text).discuss && /方案|思路|计划|建议/.test(message.text)) {
      const outline = response.items
        .map((item, index) =>
          [
            index + 1 + '. ' + item.objective,
            item.constraints.length ? '需要保留的约束　' + item.constraints.join('，') : '',
            item.acceptance.length ? '建议的验收方式　' + item.acceptance.join('，') : '',
          ]
            .filter(Boolean)
            .join('\n'),
        )
        .join('\n\n');
      a.say('先看方案，这次没有创建项目或派发工作。\n\n' + outline);
      return;
    }
    const { work, confirm } = preparePlan(a, projects, response, message, visible, reference);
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
