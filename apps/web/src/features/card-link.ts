import type {
  AssistantReply,
  CardCommand,
  CardReply,
  CardResult,
  CardState,
} from '../../../../packages/shared/card.ts';
import { emptyCardRef } from '../../../../packages/shared/card.ts';

type Device = { id: string; name: string; known: boolean };
type Profile = {
  id: string;
  name: string;
  bio: string;
  link: string;
  avatar: number;
  palette: number;
};
export type CardRequest =
  | { op: 'supported' | 'scan' | 'disconnect' | 'confirm' }
  | { op: 'forget' | 'connect'; id: string }
  | { op: 'profile'; profile: Profile }
  | { op: 'assistant'; enabled: boolean }
  | { op: 'transcribe'; turn: number; ticket: string }
  | { op: 'chat'; turn: number; kind: 1 | 2 | 3; text: string }
  | { op: 'state'; state: CardState }
  | { op: 'clear'; reason: number }
  | (CardResult & { op: 'result' });
export type CardEvent =
  | { type: 'device'; device: Device }
  | { type: 'status' | 'disconnected' | 'error'; text: string }
  | { type: 'verify'; digest: string }
  | { type: 'ready'; rev: number; caps: number }
  | { type: 'speech'; turn: number }
  | { type: 'transcript'; turn: number; text: string }
  | { type: 'command'; command: CardCommand }
  | { type: 'query'; id: string }
  | ({ type: 'profileResult' } & CardResult);

type Target = { session: string; project: string; title: string };
type Model = {
  devices: Device[];
  status: string;
  connected?: string;
  digest?: string;
  selected?: string;
  caps: number;
  revision?: number;
  profile?: string;
  profileFeedback?: string;
  target?: Target;
  state?: CardState;
  stop?: boolean;
  notice?: string;
  control?: boolean;
  starting?: boolean;
  assistant?: boolean;
  conversation?: { status: string; question?: string; answer?: string };
};
interface Transport {
  send: (q: CardRequest) => Promise<{ control: boolean } | undefined>;
  post: (path: string, body: object) => Promise<CardReply>;
  watch: (run: string, event: () => void, signal: AbortSignal) => Promise<void>;
  ticket?: () => Promise<string>;
  ask?: (
    kind: 'send' | 'query' | 'cancel',
    body: object,
    signal?: AbortSignal,
  ) => Promise<AssistantReply>;
}
const initial = (): Model => ({ devices: [], status: '未连接', caps: 0 });
const nonce = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
type RecordEntry = { body: CardCommand; created: number; result?: CardResult };

export class CardLink {
  private model = initial();
  private route = '';
  private voice?: { route: string; controller: AbortController; turn?: number; expires: number };
  private life = 0;
  private expires = 0;
  private transport?: Transport;
  private watch?: AbortController;
  private run?: string;
  private next?: number;
  private watchdog?: number;
  private scheduled = Infinity;
  private reading = false;
  private posting = false;
  private again = false;
  private version = 0;
  private receipts = new Map<string, RecordEntry>();
  private listeners = new Set<() => void>();

  snapshot = () => this.model;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private update(change: Partial<Model>) {
    this.model = { ...this.model, ...change };
    for (const fn of this.listeners) fn();
  }
  mount(transport: Transport) {
    this.transport = transport;
    void transport
      .send({ op: 'supported' })
      .then((info) => {
        if (transport === this.transport) this.update({ control: !!info?.control });
      })
      .catch(() => {});
    return () => {
      if (transport !== this.transport) return;
      this.dropVoice();
      this.reset();
      this.transport = undefined;
      this.model = initial();
      this.update({});
      void transport.send({ op: 'disconnect' }).catch(() => {});
    };
  }
  async request(request: CardRequest) {
    const transport = this.transport;
    if (!transport) return;
    if (request.op === 'scan') this.update({ devices: [], status: '正在启动蓝牙…' });
    if (request.op === 'connect') this.update({ selected: request.id, status: '正在连接…' });
    if (request.op === 'disconnect' || request.op === 'forget') {
      this.dropVoice();
      this.reset();
      this.update({
        connected: undefined,
        selected: undefined,
        digest: undefined,
        profile: undefined,
        revision: undefined,
        caps: 0,
        devices: [],
        status: '未连接',
      });
    }
    try {
      await transport.send(request);
    } catch {
      if (transport !== this.transport) return;
      this.dropVoice();
      this.reset();
      this.update({
        status: '轻喵卡未响应，请重新连接。',
        connected: undefined,
        selected: undefined,
        digest: undefined,
        profile: undefined,
        caps: 0,
      });
      void transport.send({ op: 'disconnect' }).catch(() => {});
    }
  }
  private dropVoice() {
    const voice = this.voice;
    if (!voice) return;
    this.voice = undefined;
    voice.controller.abort();
    this.update({ assistant: false, conversation: undefined });
    void this.transport?.ask?.('cancel', { route: voice.route }).catch(() => {});
  }
  assistant(enabled: boolean) {
    if (
      !this.transport?.ask ||
      !this.model.connected ||
      !(this.model.caps & 16) ||
      !!this.voice === enabled
    )
      return;
    if (enabled) {
      this.voice = { route: nonce(), controller: new AbortController(), expires: 0 };
      this.update({ assistant: true });
    } else this.dropVoice();
    void this.request({ op: 'assistant', enabled });
  }
  private async speech(turn: number) {
    const voice = this.voice;
    if (!voice || voice.turn !== undefined || !this.transport?.ticket) return;
    voice.turn = turn;
    voice.expires = performance.now() + 80000;
    this.update({ conversation: { status: '正在识别语音…' } });
    const ticket = await this.transport.ticket().catch(() => '');
    if (voice === this.voice && voice.turn === turn)
      void this.request({ op: 'transcribe', turn, ticket });
  }
  private async transcript(turn: number, text: string) {
    const voice = this.voice;
    const ask = this.transport?.ask;
    if (!voice || turn !== voice.turn || !ask) return;
    const { route, controller } = voice;
    const id = nonce();
    const question = text.trim();
    const fail = (status: string) => {
      if (this.voice !== voice) return;
      voice.turn = undefined;
      this.update({ conversation: { status, question } });
      void this.request({ op: 'chat', turn, kind: 3, text: status });
    };
    if (!question || question.length > 512) return fail('未能识别，请检查语音服务后重试。');
    this.update({ conversation: { status: '个人助手正在回复…', question } });
    await this.request({ op: 'chat', turn, kind: 1, text: question });
    if (voice !== this.voice) return;
    try {
      const remaining = Math.floor(voice.expires - performance.now());
      if (remaining < 1000) return fail('语音对话已超时。');
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(Math.min(remaining, 53000)),
      ]);
      let result = await ask('send', { route, id, text: question }, signal);
      while (result.id === id && result.status === 'pending') {
        await new Promise((resolve) => setTimeout(resolve, 650));
        signal.throwIfAborted();
        result = await ask('query', { route, id }, signal);
      }
      if (this.voice !== voice) return;
      if (result.id !== id || result.status !== 'ready' || !result.reply)
        return fail('本次对话未完成，请在电脑查看。');
      voice.turn = undefined;
      this.update({ conversation: { status: '已回复', question, answer: result.reply } });
      void this.request({ op: 'chat', turn, kind: 2, text: result.reply });
    } catch {
      fail('未确认回复，请在电脑查看。');
    }
  }
  profile(profile: Omit<Profile, 'id' | 'avatar'> & { avatar?: number }) {
    if (!this.model.connected || !(this.model.caps & 8) || this.model.profile) return;
    const id = nonce();
    this.update({ profile: id, profileFeedback: '请在卡片上预览并确定保存。' });
    void this.request({ op: 'profile', profile: { ...profile, id, avatar: profile.avatar ?? 1 } });
  }
  event = (event: CardEvent) => {
    if (!this.transport) return;
    const m = this.model;
    switch (event.type) {
      case 'speech':
        void this.speech(event.turn);
        return;
      case 'transcript':
        void this.transcript(event.turn, event.text);
        return;
      case 'device':
        return this.update({
          devices: [...m.devices.filter((d) => d.id !== event.device.id), event.device],
        });
      case 'verify':
        return this.update({ digest: event.digest, status: '核对卡片上的八位摘要。' });
      case 'status':
        return this.update({ status: event.text });
      case 'error':
        return this.update({
          ...(m.profile ? { profileFeedback: event.text } : { status: event.text }),
          profile: undefined,
          selected: m.connected,
        });
      case 'ready':
        if (!m.selected) {
          void this.request({ op: 'disconnect' });
          return;
        }
        return this.update({
          digest: undefined,
          connected: m.selected,
          caps: event.caps,
          revision: event.rev,
          profileFeedback: undefined,
          status: '已连接。',
        });
      case 'disconnected':
        this.dropVoice();
        this.reset();
        return this.update({
          connected: undefined,
          selected: undefined,
          digest: undefined,
          caps: 0,
          revision: undefined,
          devices: [],
          profile: undefined,
          status: event.text + ' 请重新搜索。',
        });
      case 'profileResult':
        if (event.id !== m.profile || event.phase === 1) return;
        if (event.phase === 2 && event.code === 0)
          return this.update({
            profile: undefined,
            revision: (m.revision ?? 0) + 1,
            profileFeedback: '卡片已保存名片。',
          });
        return this.update({
          profile: undefined,
          profileFeedback: event.code === 9 ? '已取消保存。' : '未确认保存，请检查卡片。',
        });
      case 'command':
        return this.command(event.command);
      case 'query': {
        const item = this.receipts.get(event.id);
        if (item?.result) void this.request({ op: 'result', ...item.result });
        else if (!item) void this.request({ op: 'result', id: event.id, phase: 4, code: 7 });
      }
    }
  };
  private reset() {
    const ctx = this.model.state?.ctx;
    if (ctx) void this.transport?.post('detach', { ctx, route: this.route }).catch(() => {});
    this.life++;
    this.version++;
    this.receipts.clear();
    this.watch?.abort();
    this.watch = undefined;
    this.run = undefined;
    this.expires = 0;
    this.posting = this.reading = this.again = false;
    clearTimeout(this.next);
    clearTimeout(this.watchdog);
    this.scheduled = Infinity;
    this.update({
      target: undefined,
      state: undefined,
      stop: false,
      notice: undefined,
      starting: false,
    });
  }
  dismiss = () => this.update({ notice: undefined });
  detach(reason = 4) {
    const ctx = this.model.state?.ctx;
    this.reset();
    if (ctx) void this.request({ op: 'clear', reason });
    this.update({ status: reason === 2 ? '状态已过期，请重新关注。' : '已结束共享。' });
  }
  async attach(target: Target, stop = false) {
    if (!this.transport || !this.model.connected || !(this.model.caps & 1) || this.model.starting)
      return;
    this.detach(5);
    const life = this.life,
      route = (this.route = nonce());
    this.update({ starting: true, status: '正在读取会话…' });
    const started = performance.now();
    try {
      const answer = await this.transport.post('attach', {
        route,
        session: target.session,
        project: target.project,
        accessory: nonce(),
        direct: true,
        stop: !!(stop && this.model.control && this.model.caps & 4),
      });
      if (life !== this.life) {
        if (answer.card)
          void this.transport?.post('detach', { route, ctx: answer.card.ctx }).catch(() => {});
        return;
      }
      this.update({ target, stop: answer.stopGranted, starting: false, status: '会话已共享。' });
      this.apply(answer, started);
    } catch {
      if (life === this.life)
        this.update({ starting: false, status: '无法关注，请检查会话与电脑连接。' });
    }
  }
  private apply(reply: CardReply, started: number) {
    const card = reply.card;
    const previous = this.model.state;
    const ttl = card ? card.ttlMs - Math.ceil(performance.now() - started) : 0;
    if (
      !card ||
      ttl < 1000 ||
      (previous && card.ctx !== previous.ctx) ||
      (previous && this.expires <= performance.now())
    )
      return this.detach(2);
    if (previous && previous.rev > card.rev) return;
    const allow = card.allow & this.model.caps;
    const state = { ...card, ttlMs: ttl, allow, permit: allow & 4 ? card.permit : emptyCardRef };
    this.expires = performance.now() + ttl;
    this.update({ state });
    void this.request({ op: 'state', state });
    clearTimeout(this.watchdog);
    this.watchdog = window.setTimeout(() => this.detach(2), ttl);
    this.schedule();
    if (this.run !== reply.watch) {
      this.watch?.abort();
      this.run = reply.watch;
      if (reply.watch) {
        const listen = (this.watch = new AbortController());
        const wake = () => {
          if (!listen.signal.aborted) this.schedule(120);
        };
        void this.transport
          ?.watch(reply.watch, wake, listen.signal)
          .then(wake)
          .catch(() => {});
      }
    }
  }
  private schedule(delay = 6000) {
    const due = performance.now() + delay;
    if (this.scheduled <= due) return;
    this.scheduled = due;
    clearTimeout(this.next);
    this.next = window.setTimeout(() => {
      this.scheduled = Infinity;
      void this.poll();
    }, delay);
  }
  private finish(item: RecordEntry, phase: number, code: number) {
    item.result = { id: item.body.id, phase, code };
    void this.request({ op: 'result', ...item.result });
  }
  private pending() {
    return [...this.receipts.values()].find(
      (r) => !r.result || r.result.phase === 1 || r.result.phase === 4,
    );
  }
  private async poll() {
    const { state, target } = this.model;
    const life = this.life,
      version = this.version;
    if (!state || !target || !this.transport) return;
    // A stop triggers watch events immediately. Never let their reads overtake
    // the stop response or report a missing receipt while it is being written.
    if (this.posting) return;
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    const pending = this.pending();
    const query = pending?.body.op === 3;
    const input = { route: this.route, ctx: state.ctx };
    const start = performance.now();
    try {
      const reply = await this.transport.post(
        query ? 'query' : 'view',
        query ? { ...input, id: pending.body.id } : { ...input, session: target.session },
      );
      if (life !== this.life || version !== this.version) return;
      if (query && reply.result?.phase === 4 && reply.card?.permit === pending.body.permit) {
        // No evidence of consumption. Do not put a possibly spent permit back on the wire.
        this.finish(pending, 4, 7);
        return this.detach(2);
      }
      this.apply(reply, start);
      if (life !== this.life || !pending) return;
      if (!query) this.finish(pending, 2, 0);
      else if (reply.result && reply.result.id === pending.body.id) {
        this.finish(pending, reply.result.phase, reply.result.code);
        if (reply.result.phase === 1) this.schedule(1000);
      }
    } catch {
      if (life === this.life && version === this.version) this.detach(2);
    } finally {
      if (life === this.life) {
        this.reading = false;
        if (this.again) {
          this.again = false;
          this.schedule(0);
        }
      }
    }
  }
  private command(q: CardCommand) {
    const reject = (code: number) => void this.request({ op: 'result', id: q.id, phase: 3, code });
    const state = this.model.state;
    const prior = this.receipts.get(q.id);
    if (prior) {
      if (
        (Object.keys(prior.body) as (keyof CardCommand)[]).some((key) => q[key] !== prior.body[key])
      )
        return reject(6);
      if (prior.result) void this.request({ op: 'result', ...prior.result });
      return;
    }
    if (
      !state ||
      !this.transport ||
      performance.now() >= this.expires ||
      state.ctx !== q.ctx ||
      state.rev !== q.rev ||
      state.target !== q.target ||
      ![1, 2, 3].includes(q.op) ||
      !(state.allow & (1 << (q.op - 1))) ||
      q.permit !== (q.op === 3 ? state.permit : emptyCardRef)
    )
      return reject(1);
    for (const [id, r] of this.receipts)
      if (r.result && r.result.phase !== 1 && performance.now() - r.created > 120000)
        this.receipts.delete(id);
    if (this.pending() || this.receipts.size >= 64) return reject(3);
    const item = { body: q, created: performance.now() };
    this.receipts.set(q.id, item);
    if (q.op === 2) {
      this.update({ notice: this.model.target?.session });
      this.finish(item, 2, 0);
      return;
    }
    this.version++;
    if (q.op === 1) {
      void this.poll();
      return;
    }
    const started = performance.now(),
      life = this.life;
    clearTimeout(this.next);
    this.scheduled = Infinity;
    this.update({ state: { ...state, allow: state.allow & 3, permit: emptyCardRef } });
    this.posting = true;
    void this.transport
      .post('stop', { route: this.route, ...q })
      .then((reply) => {
        if (life !== this.life) return;
        this.posting = false;
        if (reply.result?.id !== q.id) return this.detach(2);
        this.apply(reply, started);
        if (life !== this.life) return;
        this.finish(item, reply.result.phase, reply.result.code);
        if (reply.result.phase === 1) this.schedule(1000);
      })
      .catch(() => {
        if (life !== this.life) return;
        this.posting = false;
        this.finish(item, 4, 7);
        this.schedule(1000);
      });
  }
}
