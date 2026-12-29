import {
  imNames,
  type ActivityOverview,
  type DesktopActivity,
  type ImId,
  type ImUsage,
  type PersonalPreferences,
} from '../../../packages/shared/personal-agent.ts';
import { type Account, hash } from './account.ts';
import { installedApplications } from '../system-inventory.ts';

const ids = Object.keys(imNames) as ImId[];
const aliases: Record<ImId, string[]> = {
  feishu: ['飞书', 'feishu', 'com.bytedance.feishu', 'feishubytedance.feishu'],
  lark: ['lark', 'com.larksuite.lark'],
  dingtalk: ['钉钉', 'dingtalk', 'ding talk', 'com.alibaba.dingtalkmac', 'dingtalklite'],
  wechat: ['wechat', 'weixin', '微信', 'com.tencent.xinwechat', 'tencent.wechat'],
  wecom: ['企业微信', 'wxwork', 'wecom', 'com.tencent.weworkmac'],
  qq: ['qq', '腾讯qq', 'com.tencent.qq', 'tencent.qq'],
  discord: ['discord', 'com.hnc.discord'],
  slack: ['slack', 'com.tinyspeck.slackmacgap'],
  teams: ['teams', 'msteams', 'ms-teams', 'microsoft teams', 'com.microsoft.teams2'],
  telegram: ['telegram', 'telegram desktop', 'org.telegram.telegram'],
  whatsapp: ['whatsapp', 'net.whatsapp.whatsapp'],
  googlechat: ['google chat', 'googlechat'],
};
function normal(v: string) {
  return v
    .toLowerCase()
    .normalize('NFKC')
    .trim()
    .replace(/\.(?:app|exe)$/i, '')
    .replace(/(?: \((?:work or school|classic|64-bit|x64|x86)\)| [v\d][\d.]*| \(个人版\))$/i, '');
}
export function recognize(name: string, bundle = '') {
  const keys = [normal(name), normal(bundle)];
  return ids.find((id) => keys.some((k) => aliases[id].includes(k)));
}
export function excluded(p: PersonalPreferences, ...names: string[]) {
  return p.excluded.some((value) => names.some((n) => !!n && normal(n).includes(normal(value))));
}
const protectedSource =
  /(?:passwor[d]|keychain|vault|1password|protonpass|bitwarden|credential|lastpass|登录|登陆|密码|认证|验证码|银行|支付|支付宝|转账|paypa[l]|wallet|钱包|lightmao|轻喵|windowserver|loginwindow|screensaver|lockapp|system settings|系统设置|electron)/i;
const browserOrChat =
  /(?:browser|firefox|brave|safari|edge|chrome|mozilla|chromium|opera|private|incognito|浏览器|隐私|messages|chat|email|邮件|短信|信息|outlook|mail|signal|skype|line\b|facetime|zoom|会议|meeting)/i;
// Only native, non-browser document windows on known local editors can be
// considered for a screen sample. Neither a title nor a process confers consent.
const supportedWindow =
  /^(?:com\.apple\.(?:Preview|TextEdit|iWork\.(?:Pages|Keynote|Numbers))|com\.microsoft\.(?:Word|Excel|Powerpoint)|com\.microsoft\.VSCode)$/i;
const sensitive =
  /(?:密码|验证码|身份证|薪资|工资|信用卡|银行卡|登录|账户|授权|私密|私聊|聊天|支付|收款|付款|登录|token\b|secret\b|cookie\b|passw(?:or)?d|api[\s_-]*key|bearer\s|\bsk-|private key|\.env\b|https?:\/\/|\b\d{8,}\b|@[^ ]+\.)/i;
function summary(text?: string, limit = 180) {
  if (!text || sensitive.test(text)) return;
  const clean = text
    .replace(/[\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean ? clean.slice(0, limit) : undefined;
}
export type Sample = {
  app: string;
  bundle?: string;
  key: string;
  idle: number;
  title?: string;
  related?: string[];
  window?: string;
};
export interface ActivitySensor {
  snapshots: boolean;
  foreground: (details: boolean, signal: AbortSignal) => Promise<Sample | undefined>;
  excerpt?: (target: Sample, signal: AbortSignal) => Promise<string | undefined>;
}
const day = 86400000;
const duration = (p: PersonalPreferences) => p.retentionDays * day;
const allowed = (p: PersonalPreferences, time: number) =>
  p.history && (!p.pausedUntil || Date.parse(p.pausedUntil) <= time);
const localDay = (d: Date) => [d.getFullYear(), d.getMonth() + 1, d.getDate()].join('-');

export class Activity {
  private active?: string;
  private sample?: { at: number; since: number; key: string; app: string; revision: number };
  private current?: AbortController;
  private lastError?: string;
  private cleanupAt = 0;
  constructor(
    readonly sensor?: ActivitySensor,
    private clock = () => Date.now(),
  ) {}
  select(a: Account | undefined) {
    if (this.active !== a?.key) {
      this.pause();
      this.active = a?.key;
      this.lastError = undefined;
      this.cleanupAt = 0;
    }
  }
  pause() {
    this.current?.abort();
    this.current = undefined;
    this.sample = undefined;
  }
  invalidate(a: Account) {
    if (this.active === a.key) this.pause();
    // Responses derived from observed context may remain visible in the chat,
    // but are never replayed back into a model after the source is removed.
    a.store.db
      .prepare(
        `UPDATE records SET data=json_set(data,'$.localOnly',json('true'))
      WHERE kind='personal-message' AND owner=? AND json_extract(data,'$.sourceVersion') IS NOT NULL`,
      )
      .run(a.key);
  }
  private redact(a: Account, cutoff: string, purge: boolean) {
    const condition = purge
      ? "json_extract(data,'$.at')>=?"
      : "coalesce(json_extract(data,'$.sourceFrom'),json_extract(data,'$.at'))<?";
    const { changes } = a.store.db
      .prepare(
        `UPDATE records SET data=json_remove(json_set(data,
      '$.text','这次回答引用的本机活动已清除。','$.localOnly',json('true')),
      '$.sourceVersion','$.sourceFrom','$.projectSessionId','$.personalSource')
      WHERE owner=? AND kind='personal-message' AND json_extract(data,'$.sourceVersion') IS NOT NULL
      AND (` +
          condition +
          ')',
      )
      .run(a.key, cutoff);
    if (changes) a.cleared();
  }
  purge(a: Account, from: number) {
    this.invalidate(a);
    this.redact(a, new Date(Math.max(0, from - 15 * 60000)).toISOString(), true);
    a.configure({}, a.preferences().revision);
    // Keep only anonymous sample timestamps to enforce the hourly limit.
    const history = a.get<{ id: string; times: number[] }>('usage');
    if (history)
      a.put('usage', { id: a.key, times: history.times.filter((t) => t > this.clock() - 3600000) });
    a.store.db
      .prepare(
        `DELETE FROM records WHERE owner=? AND kind='personal-activity'
      AND json_extract(data,'$.at') >= ?`,
      )
      .run(a.key, new Date(from - 15 * 60000).toISOString());
  }
  expire(a: Account) {
    const until = new Date(this.clock() - duration(a.preferences())).toISOString();
    if (this.active === a.key) this.cleanupAt = this.clock() + 600000;
    this.redact(a, until, false);
    a.store.db
      .prepare(
        `DELETE FROM records WHERE owner=? AND kind='personal-activity' AND json_extract(data,'$.at') < ?`,
      )
      .run(a.key, until);
  }
  private permit(p: PersonalPreferences, entry: DesktopActivity) {
    return (
      (entry.im ? p.recognizeIm : p.applications) &&
      !excluded(p, entry.app, entry.detail ?? '', ...(entry.im ? aliases[entry.im] : []))
    );
  }
  list(a: Account) {
    const p = a.preferences();
    if (!p.history) return [];
    const after = new Date(this.clock() - duration(p)).toISOString();
    const rows = a.store.db
      .prepare(
        `SELECT data FROM records WHERE owner=? AND kind='personal-activity'
      AND json_extract(data,'$.at')>=? ORDER BY json_extract(data,'$.at') DESC`,
      )
      .all(a.key, after);
    return rows
      .map((r) => JSON.parse(String(r.data)) as DesktopActivity)
      .filter((e) => this.permit(p, e))
      .map((e) => (p.snapshots ? e : { ...e, excerpt: undefined }));
  }
  maintain(a: Account) {
    if (this.active === a.key && this.clock() >= this.cleanupAt) this.expire(a);
  }
  forModel(a: Account, prompt: string) {
    const p = a.preferences();
    if (!p.shareSummaries || !p.applications || !allowed(p, this.clock())) return [];
    const recent =
      /(刚才|刚刚|刚看的|屏幕|窗口|最近在|上次打开|之前看|还开着|正在看|刚打开|那个文档|这份文档|当前应用|电脑记录|电脑活动|刚用过|最近操作|刚在|上一个文件)/.test(
        prompt,
      );
    const question = prompt.normalize('NFKC').toLowerCase();
    return this.list(a)
      .filter(
        (e) =>
          !e.im &&
          (recent ||
            question.includes(e.app.toLowerCase()) ||
            e.detail
              ?.split(/[\s·—/]+/)
              .some((part) => part.length >= 3 && question.includes(part.toLowerCase()))),
      )
      .slice(0, 6)
      .map(({ app, at, seconds, detail, excerpt }) => ({ app, at, seconds, detail, excerpt }));
  }
  async overview(a: Account): Promise<ActivityOverview> {
    const prefs = a.preferences();
    const inventory =
      allowed(prefs, this.clock()) && prefs.recognizeIm
        ? await installedApplications(a.globalDir).catch(() => undefined)
        : undefined;
    if (prefs.revision !== a.preferences().revision)
      return {
        available: !!this.sensor,
        snapshotAvailable: !!this.sensor?.snapshots,
        recent: [],
        im: [],
      };
    const installed = new Set(inventory?.names.map((n) => recognize(n)).filter(Boolean));
    const list = this.list(a);
    const im: ImUsage[] = [];
    for (const id of ids) {
      if (!prefs.recognizeIm || excluded(prefs, ...aliases[id])) continue;
      const entries = list.filter((e) => e.im === id);
      if (!entries.length && (!installed.has(id) || !prefs.history)) continue;
      im.push({
        id,
        installed: installed.has(id),
        activeSeconds: entries.reduce((s, e) => s + e.seconds, 0),
        activeDays: new Set(entries.map((e) => localDay(new Date(e.at)))).size,
      });
    }
    return {
      available: !!this.sensor,
      snapshotAvailable: !!this.sensor?.snapshots,
      issue: this.active === a.key ? this.lastError : undefined,
      lastObserved: list[0]?.at,
      recent: list.filter((e) => !e.im).slice(0, 20),
      im: im.sort((x, y) => y.activeSeconds - x.activeSeconds),
      inventoryAt: inventory?.collectedAt,
    };
  }

  async observe(a: Account) {
    const p = a.preferences();
    const start = this.clock();
    if (
      !this.sensor ||
      this.active !== a.key ||
      !allowed(p, start) ||
      this.current ||
      (!p.applications && !p.recognizeIm) ||
      (this.sample && start - this.sample.at < 4000)
    )
      return;
    const controller = (this.current = new AbortController());
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(p.snapshots ? 30000 : 12000),
    ]);
    const valid = () =>
      this.active === a.key &&
      !signal.aborted &&
      a.preferences().revision === p.revision &&
      allowed(p, this.clock());
    try {
      const fg = await this.sensor.foreground(p.applications, signal);
      if (!valid()) return;
      this.lastError = undefined;
      const last = this.sample;
      this.sample = undefined;
      if (!fg || fg.idle >= 120 || fg.idle < 0 || !Number.isFinite(fg.idle) || !fg.app || !fg.key)
        return;
      const app = fg.app.slice(0, 100);
      const im = recognize(app, fg.bundle);
      const label = im ? imNames[im] : app;
      if (
        protectedSource.test(app) ||
        excluded(p, app, fg.bundle || '', label) ||
        (im ? !p.recognizeIm : !p.applications)
      )
        return;
      const key = hash([fg.key, fg.window, fg.title]);
      const stable =
        last &&
        last.key === key &&
        last.app === app &&
        last.revision === p.revision &&
        start - last.at <= 30000 &&
        start > last.at;
      this.sample = {
        at: start,
        since: stable ? last.since : start,
        key,
        app,
        revision: p.revision,
      };
      if (!stable) return;
      const seconds = Math.min(30, Math.floor((start - last.at) / 1000));
      if (!seconds) return;
      const detailAllowed =
        !im &&
        p.applications &&
        !protectedSource.test(fg.bundle ?? '') &&
        !browserOrChat.test(app) &&
        !browserOrChat.test(fg.bundle ?? '');
      const details =
        detailAllowed && !excluded(p, fg.title ?? '')
          ? [
              summary(fg.title, 90),
              ...new Set(
                fg.related?.filter((s) => /^(?:编译|导出|测试|渲染|预览)$/.test(s)).slice(0, 3) ??
                  [],
              ),
            ]
              .filter(Boolean)
              .join(' · ')
          : '';
      let excerpt: string | undefined;
      const history = a.get<{ id: string; times: number[]; lastKey?: string }>('usage');
      if (
        detailAllowed &&
        p.snapshots &&
        this.sensor.snapshots &&
        this.sensor.excerpt &&
        fg.window &&
        fg.title &&
        supportedWindow.test(fg.bundle || '') &&
        !sensitive.test(fg.title) &&
        !excluded(p, fg.title) &&
        start - this.sample.since >= 8000 &&
        fg.idle < 40
      ) {
        const times = (history?.times ?? []).filter((n) => n > start - 3600000);
        if (
          times.length < 8 &&
          start - (times.at(-1) ?? 0) >= 90000 &&
          (history?.lastKey !== hash([fg.key, fg.title]) ||
            start - (times.at(-1) ?? 0) >= 15 * 60000)
        ) {
          a.put('usage', {
            id: a.key,
            times: [...times, start],
            lastKey: history?.lastKey,
          });
          excerpt = summary(await this.sensor.excerpt(fg, signal).catch(() => undefined));
          if (valid() && excerpt) {
            a.put('usage', {
              id: a.key,
              times: [...times, start],
              lastKey: hash([fg.key, fg.title]),
            });
          }
        }
      }
      if (!valid()) return;
      // IM duration is an aggregate only; never persist its title, raw process id or pixels.
      const bucket = Math.floor(start / (15 * 60000));
      const id = hash([a.key, label, bucket, im ? '' : details]);
      const existing = a.get<DesktopActivity>('activity', id);
      a.put<DesktopActivity>('activity', {
        id,
        at: new Date(start).toISOString(),
        app: label,
        seconds: seconds + (existing?.seconds ?? 0),
        ...(im ? { im } : { detail: details || undefined, excerpt: excerpt || existing?.excerpt }),
      });
    } catch {
      if (valid()) this.lastError = '暂时无法识别前台应用，未补录缺失时段。';
    } finally {
      if (this.current === controller) this.current = undefined;
    }
  }
}
