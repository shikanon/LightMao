import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Cat, Clock, Monitor, Bell, Brain, ArrowUpRight, RotateCw } from 'lucide-react';
import {
  imNames,
  type PersonalPreferences,
  type PersonalSettings as State,
  type PersonalSoul,
} from '../../../../../packages/shared/personal-agent';
import { useWorkspace } from '../../context';
import { api, post } from '../../api';
import { Spinner, Toggle } from '../../components/UI';
import { copyText } from '../../clipboard';
import { base } from './usePersonalDraft';
import { QqHistory } from './QqHistory';
import { DreamSchedule, DreamStatus, type DreamBudget } from '../DreamSchedule';
import type { personalDreamList } from '../../../../agent/personal/dream';
import { Communications } from './Communications';

const when = (time?: string) =>
  time
    ? new Date(time).toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '尚未记录';
const hours = Array.from({ length: 24 }, (_, i) => i);
function Row({
  name,
  detail,
  children,
  icon,
}: {
  name: string;
  detail?: string;
  children: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className="setting-row personal-row">
      {icon}
      <div>
        <strong>{name}</strong>
        {detail && <p>{detail}</p>}
      </div>
      {children}
    </div>
  );
}
type PersonalDreamView = {
  budget: DreamBudget;
  usage: { limit: number; calls: number };
  items: ReturnType<typeof personalDreamList>;
};
const types = {
  preference: '个人偏好',
  delegation: '调度',
  verification: '验收',
  workflow: '通用方法',
  warning: '短期警示',
};
function PersonalDream({ scope }: { scope: string }) {
  const path = base + '/dream';
  const [view, setView] = useState<PersonalDreamView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const c = new AbortController();
    void api<PersonalDreamView>(path, { signal: c.signal })
      .then((next) => {
        if (!c.signal.aborted) setView(next);
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [path, scope]);
  async function change(operation: object) {
    setBusy(true);
    setError('');
    try {
      setView(await post<PersonalDreamView>(path, operation));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Row
        icon={<Clock size={18} />}
        name="个人助手 Dream（计费）"
        detail="只在有新完成的任务且空闲时复盘。审阅模型会读取未排除项目的相关对话、委托和验收记录，必要时补充执行轨迹。每批至多三次请求。"
      >
        {view && (
          <DreamSchedule
            budget={view.budget}
            disabled={busy}
            save={(intervalHours) => void change({ intervalHours })}
          />
        )}
      </Row>
      {error && (
        <p className="personal-error" role="alert">
          {error}
        </p>
      )}
      {view && (
        <details className="personal-sub">
          <summary>个人经验与用量（{view.items.length}）</summary>
          <div className="personal-stack">
            <p>
              偏好、调度和验收经验只供个人助手使用。委托时可向项目提供相关通用方法和短期警示。关闭后停止学习和使用，已保存的经验可逐条撤回。
            </p>
            <DreamStatus budget={view.budget} />
            <div className="personal-inline">
              <label htmlFor="personal-dream-limit">本账号每日定时复盘请求上限</label>
              <select
                id="personal-dream-limit"
                disabled={busy}
                value={view.usage.limit}
                onChange={(e) => void change({ dailyRequestLimit: Number(e.target.value) })}
              >
                {[6, 12, 24, 48, 96, 192].map((value) => (
                  <option key={value} value={value}>
                    {value} 次
                  </option>
                ))}
              </select>
            </div>
            <p>
              个人助手和各项目共用，今日已请求 {view.usage.calls}{' '}
              次。额度不足以完成一批时顺延。手动复盘单独计费。
            </p>
            {view.items.map((item) => (
              <div className="personal-inline" key={item.id}>
                <div>
                  <strong>
                    {types[item.kind]} · {item.title}
                  </strong>
                  <p>{item.summary}</p>
                </div>
                <button
                  disabled={busy}
                  onClick={() => void change({ discard: item.id, revision: item.revision })}
                >
                  撤回
                </button>
              </div>
            ))}
          </div>
        </details>
      )}
    </>
  );
}
function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings-group" aria-label={title}>
      <h2>{title}</h2>
      <div className="settings-block">{children}</div>
    </section>
  );
}
type Save = (patch: Partial<PersonalPreferences>) => Promise<void>;

function Soul({ soul, changed }: { soul: PersonalSoul; changed: (next: PersonalSoul) => void }) {
  const w = useWorkspace();
  const [content, setContent] = useState(soul.content);
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [busy, working] = useState(false);
  async function update(action: 'write' | 'undo' | 'reset' | 'adopt' | 'discard' | 'preview') {
    working(true);
    setError('');
    try {
      if (action === 'preview') {
        const result = await post<{ text: string }>(base + '/settings/preview', { content });
        setPreview(result.text);
        return;
      }
      const result = await post<PersonalSoul>(base + '/settings/soul', {
        action,
        fingerprint: soul.fingerprint,
        revision: soul.revision,
        ...(action === 'write' ? { content } : {}),
      });
      setContent(result.content);
      changed(result);
      setPreview('');
      w.notify('人格已保存，下一轮对话生效');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      working(false);
    }
  }
  return (
    <>
      <Row
        icon={<Cat />}
        name="全局人格"
        detail="这份 soul.md 决定轻喵的性格、说话方式和做事习惯。只用于当前账号的个人助手。"
      >
        <button
          className="text-button"
          onClick={() =>
            void copyText(soul.path)
              .then(() => w.notify('已复制位置'))
              .catch(() => w.notify(soul.path))
          }
        >
          复制路径
        </button>
      </Row>
      <details className="personal-sub" open={soul.issue ? true : undefined}>
        <summary>
          编辑 soul.md <small>第 {soul.revision} 版</small>
        </summary>
        <div className="personal-stack">
          <small>{soul.path}</small>
          {soul.issue && <div className="personal-error">{soul.issue}</div>}
          {soul.external && (
            <details>
              <summary>查看外部改动</summary>
              <pre>{soul.external}</pre>
            </details>
          )}
          {soul.issue && (
            <div className="personal-inline">
              {soul.external && (
                <button className="button" disabled={busy} onClick={() => void update('adopt')}>
                  采纳外部版本
                </button>
              )}
              <button className="button" disabled={busy} onClick={() => void update('discard')}>
                恢复已保存版本
              </button>
            </div>
          )}
          <textarea
            className="input"
            rows={12}
            value={content}
            maxLength={16000}
            disabled={busy}
            aria-label="全局人格内容"
            onChange={(e) => setContent(e.target.value)}
          />
          <div className="personal-inline">
            <button
              className="button primary"
              disabled={busy || !!soul.issue || !content.trim() || content === soul.content}
              onClick={() => void update('write')}
            >
              保存人格
            </button>
            <button
              className="button"
              disabled={busy || !content.trim()}
              onClick={() => void update('preview')}
            >
              试读
            </button>
            {soul.hasPrevious && (
              <button
                className="text-button"
                disabled={busy || !!soul.issue}
                onClick={() => void update('undo')}
              >
                回到上一版
              </button>
            )}
            <button
              className="text-button"
              disabled={busy || !!soul.issue}
              onClick={() => void update('reset')}
            >
              恢复默认
            </button>
          </div>
          <small>试读会用当前模型回答一条演示问题，不保存到对话，不派发任务。</small>
          {preview && <div className="personal-prose">{preview}</div>}
          {error && (
            <p className="personal-error" role="alert">
              {error}
            </p>
          )}
        </div>
      </details>
    </>
  );
}

function History({
  state,
  save,
  busy,
  clear,
}: {
  state: State;
  save: Save;
  busy: boolean;
  clear: (period: string) => void;
}) {
  const { activity, preferences: p } = state;
  const [exclusions, setExclusions] = useState(p.excluded.join('、'));
  const paused = !!p.pausedUntil && Date.parse(p.pausedUntil) > Date.now();
  const [period, choose] = useState('hour');
  const [screen, setScreen] = useState('');
  useEffect(() => {
    if (!p.history || !p.snapshots || !window.lightmaoDesktop?.systemPermissions) return;
    let disposed = false;
    const check = () =>
      void window.lightmaoDesktop?.systemPermissions
        ?.check()
        .then((status) => {
          if (!disposed && status.platform === 'darwin') setScreen(status.screen);
        })
        .catch(() => {
          if (!disposed) setScreen('unknown');
        });
    check();
    window.addEventListener('focus', check);
    return () => {
      disposed = true;
      window.removeEventListener('focus', check);
    };
  }, [p.history, p.snapshots, state]);
  return (
    <Group title="电脑历史记录">
      <Row
        icon={<Monitor />}
        name="留意这台电脑上的活动"
        detail={
          !activity.available
            ? '当前运行环境不支持前台识别。'
            : p.history
              ? paused
                ? '已暂停至 ' + when(p.pausedUntil)
                : '最近记录　' + when(activity.lastObserved)
              : '开启后仅在本机整理选定的应用活动，帮助你找回工作线索。可随时暂停或清除。'
        }
      >
        <Toggle
          checked={p.history}
          label="电脑历史记录"
          disabled={busy || (!p.history && !activity.available)}
          onChange={() => void save({ history: !p.history, pausedUntil: undefined })}
        />
      </Row>
      {p.history && (
        <>
          <Row
            name="应用与进程"
            detail="估算前台活跃时长、相关进程类别和受支持的文档标题。浏览器不取网页内容。"
          >
            <Toggle
              label="应用与进程"
              checked={p.applications}
              disabled={busy}
              onChange={() => void save({ applications: !p.applications })}
            />
          </Row>
          <Row
            name="识别常用通讯应用"
            detail="匹配已安装应用，估算前台使用时间。不会读取聊天、群名或通知。"
          >
            <Toggle
              label="识别常用通讯应用"
              checked={p.recognizeIm}
              disabled={busy}
              onChange={() => void save({ recognizeIm: !p.recognizeIm })}
            />
          </Row>
          <Row
            name="偶尔截取文档窗口"
            detail={
              activity.snapshotAvailable
                ? '仅对支持的前台文档窗口临时截屏，在本机识别错误、导出等状态。图像不落盘、不上传。跳过聊天和浏览器。'
                : '这台设备不支持本机窗口识别。'
            }
          >
            <Toggle
              label="偶尔截取文档窗口"
              checked={p.snapshots}
              disabled={busy || !activity.snapshotAvailable || !p.applications}
              onChange={() => void save({ snapshots: !p.snapshots })}
            />
          </Row>
          {p.snapshots && window.lightmaoDesktop?.systemPermissions && (
            <button
              className="text-button"
              onClick={() => void window.lightmaoDesktop?.systemPermissions?.settings('screen')}
            >
              {screen === 'granted'
                ? '已获得屏幕权限 · 管理权限'
                : screen === 'denied' || screen === 'restricted' || screen === 'not-determined'
                  ? '尚无屏幕权限 · 前往系统设置允许轻喵录制屏幕'
                  : '在系统设置中检查屏幕权限'}{' '}
              <ArrowUpRight size={13} />
            </button>
          )}
          <Row
            name="允许模型使用相关摘要"
            detail="开启后，会将与对话相关的应用、文档标题和识别到的状态提供给当前模型，可能增加用量。"
          >
            <Toggle
              label="允许模型使用相关摘要"
              checked={p.shareSummaries}
              disabled={busy || !p.applications}
              onChange={() => void save({ shareSummaries: !p.shareSummaries })}
            />
          </Row>
          <div className="personal-inline personal-padded">
            <button
              className="button"
              disabled={busy}
              onClick={() =>
                void save({
                  pausedUntil: paused ? undefined : new Date(Date.now() + 3600000).toISOString(),
                })
              }
            >
              {paused ? '恢复记录' : '暂停一小时'}
            </button>
            {!paused && (
              <button
                className="text-button"
                disabled={busy}
                onClick={() =>
                  void save({
                    pausedUntil: new Date(new Date().setHours(24, 0, 0, 0)).toISOString(),
                  })
                }
              >
                今天不再记录
              </button>
            )}
          </div>
          {activity.issue && <p className="personal-error">{activity.issue}</p>}
          <details className="personal-sub">
            <summary>管理范围与最近记录</summary>
            <div className="personal-stack">
              <div className="personal-inline">
                <input
                  className="input"
                  value={exclusions}
                  placeholder="排除的应用名，用顿号分隔"
                  aria-label="排除应用"
                  onChange={(e) => setExclusions(e.target.value)}
                />
                <button
                  className="button"
                  disabled={busy}
                  onClick={() =>
                    void save({
                      excluded: exclusions
                        .split(/[、,，\n]/)
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                >
                  保存排除项
                </button>
              </div>
              {p.recognizeIm && (
                <>
                  <strong>近 {p.retentionDays} 天前台活跃时长估算</strong>
                  <small>只统计开启期间的使用。开会或阅读也会计入。</small>
                  {activity.im.length ? (
                    activity.im.map((x) => (
                      <div key={x.id} className="personal-inline">
                        {imNames[x.id]}{' '}
                        <small>
                          {x.installed ? '已安装 · ' : ''}
                          {x.activeDays} 天 · {Math.floor(x.activeSeconds / 60)} 分钟
                        </small>
                      </div>
                    ))
                  ) : (
                    <small>还没有识别到通讯应用。</small>
                  )}
                </>
              )}
              {activity.recent.map((row) => (
                <div className="personal-inline" key={row.id}>
                  <small>{when(row.at)}</small> {row.app} ·{' '}
                  {Math.max(1, Math.round(row.seconds / 60))} 分钟
                  {row.detail && <span>{row.detail}</span>}
                  {row.excerpt && <small>{row.excerpt}</small>}
                </div>
              ))}
            </div>
          </details>
        </>
      )}
      <details className="personal-sub">
        <summary>
          保留与清除 <small>最近 {p.retentionDays} 天</small>
        </summary>
        <div className="personal-stack">
          <div className="personal-inline">
            <select
              aria-label="保留期限"
              className="input"
              value={p.retentionDays}
              disabled={busy}
              onChange={(e) => void save({ retentionDays: Number(e.target.value) })}
            >
              {[1, 2, 3, 4, 5, 6, 7].map((n) => (
                <option key={n} value={n}>
                  保留 {n} 天
                </option>
              ))}
            </select>
            <select
              aria-label="清除范围"
              className="input"
              value={period}
              onChange={(e) => choose(e.target.value)}
            >
              <option value="hour">最近一小时</option>
              <option value="today">今天</option>
              <option value="all">所有活动</option>
            </select>
            <button className="button" disabled={busy} onClick={() => clear(period)}>
              清除记录
            </button>
          </div>
          <small>
            关闭后不再采集或引用，已有记录按期限删除。清除不影响已经显示在对话中的回复。
          </small>
        </div>
      </details>
    </Group>
  );
}

export function PersonalSettings() {
  const w = useWorkspace();
  const [state, setState] = useState<State>();
  const [busy, working] = useState(false);
  const [error, report] = useState('');
  const [note, setNote] = useState('');
  const [noteId, setNoteId] = useState<string>();
  const [focus, setFocus] = useState('');
  const [erase, confirmErase] = useState(false);
  const reload = useCallback(async () => {
    const value = await api<State>(base + '/settings');
    setState(value);
    setFocus(value.preferences.focus);
    report('');
  }, []);
  useEffect(() => {
    void reload().catch((e) => report(e.message));
  }, [reload]);
  async function perform(action: () => Promise<void>) {
    if (busy) return;
    working(true);
    report('');
    try {
      await action();
    } catch (e) {
      report((e as Error).message);
    } finally {
      working(false);
    }
  }
  const save: Save = (patch) =>
    perform(async () => {
      if (!state) return;
      const next = await api<State>(base + '/settings', {
        method: 'PUT',
        body: JSON.stringify({ ...state.preferences, ...patch }),
      });
      setState(next);
      if ('history' in patch || 'notify' in patch) await w.refresh();
    });
  function remember(action: 'save' | 'remove', id?: string) {
    void perform(async () => {
      const result = await post<State>(base + '/settings/memory', {
        action,
        id,
        text: action === 'save' ? note : undefined,
      });
      setState(result);
      setNote('');
      setNoteId(undefined);
    });
  }
  function download() {
    void perform(async () => {
      const list = await api<{ at: string; role: string; text: string }[]>(base + '/export');
      const data = list
        .map(
          (row) =>
            '## ' + (row.role === 'user' ? '我' : '轻喵') + ' · ' + row.at + '\n\n' + row.text,
        )
        .join('\n\n');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([data], { type: 'text/markdown;charset=utf-8' }));
      link.download = 'LightMao-个人助手.md';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    });
  }
  const header = (
    <div className="general-heading">
      <h1>个人助手</h1>
      <button
        className="icon-button"
        aria-label="刷新个人助手设置"
        onClick={() => void perform(reload)}
      >
        <RotateCw size={15} />
      </button>
    </div>
  );
  if (!state)
    return (
      <div className="general-settings">
        {header}
        {error ? <div role="alert">{error}</div> : <Spinner />}
      </div>
    );
  const p = state.preferences;
  return (
    <div className="general-settings personal-settings">
      {header}
      {error && (
        <div role="alert" className="personal-error">
          {error}
        </div>
      )}
      <Group title="人格">
        <Soul
          key={state.soul.revision}
          soul={state.soul}
          changed={(soul) => setState((s) => s && { ...s, soul })}
        />
      </Group>
      <Group title="主动帮助与通知">
        <Row
          icon={<Bell />}
          name="主动帮助"
          detail="回到对话时，提醒值得留意的变化。必要的提问和交付结果始终保留。"
        >
          <select
            className="input"
            aria-label="主动帮助频率"
            value={p.initiative}
            disabled={busy}
            onChange={(e) =>
              void save({ initiative: e.target.value as PersonalPreferences['initiative'] })
            }
          >
            <option value="quiet">仅回应</option>
            <option value="balanced">适中</option>
            <option value="active">更主动</option>
          </select>
        </Row>
        <Row name="待处理提示" detail="在个人助手入口显示需要你决定的事项数量。">
          <Toggle
            label="待处理提示"
            checked={p.notify}
            disabled={busy}
            onChange={() => void save({ notify: !p.notify })}
          />
        </Row>
        <Row icon={<Clock />} name="免打扰" detail="这段时间不主动提议。起止相同时全天可用。">
          <div className="personal-inline">
            {(['quietStart', 'quietEnd'] as const).map((key) => (
              <select
                key={key}
                className="input"
                aria-label={key === 'quietStart' ? '开始免打扰' : '结束免打扰'}
                value={p[key]}
                disabled={busy}
                onChange={(e) => void save({ [key]: Number(e.target.value) })}
              >
                {hours.map((n) => (
                  <option value={n} key={n}>
                    {String(n).padStart(2, '0')}:00
                  </option>
                ))}
              </select>
            ))}
          </div>
        </Row>
        <form
          className="personal-inline personal-padded"
          onSubmit={(e) => {
            e.preventDefault();
            void save({ focus });
          }}
        >
          <input
            aria-label="当前关注"
            className="input"
            value={focus}
            placeholder="当前最关心的事，也可以直接在对话里告诉轻喵"
            maxLength={220}
            onChange={(e) => setFocus(e.target.value)}
          />
          {p.focusUntil && focus === p.focus && <small>关注至 {when(p.focusUntil)}</small>}
          <button className="button" disabled={busy || focus === p.focus}>
            保存关注
          </button>
        </form>
      </Group>
      <History
        state={state}
        save={save}
        busy={busy}
        clear={(period) =>
          void perform(async () => {
            setState(await post<State>(base + '/activity/clear', { period }));
            w.notify('已清除记录');
          })
        }
      />
      <Group title="记忆与来源">
        <PersonalDream scope={JSON.stringify(p.excludedProjects)} />
        <Row
          icon={<Brain />}
          name="个人记忆"
          detail="仅保存你明确要求记住的偏好。个人助手可以按需查阅能访问的项目和会话。"
        >
          <span>{state.memories.length} 条</span>
        </Row>
        <details className="personal-sub">
          <summary>管理个人记忆</summary>
          <div className="personal-stack">
            {state.memories.map((n) => (
              <div key={n.id} className="personal-inline">
                <span>{n.text}</span>
                <button
                  className="text-button"
                  onClick={() => {
                    setNote(n.text);
                    setNoteId(n.id);
                  }}
                >
                  编辑
                </button>
                <button className="text-button" onClick={() => remember('remove', n.id)}>
                  移除
                </button>
              </div>
            ))}
            <form
              className="personal-inline"
              onSubmit={(e) => {
                e.preventDefault();
                remember('save', noteId);
              }}
            >
              <input
                className="input"
                aria-label="个人记忆内容"
                value={note}
                placeholder="希望轻喵长期记住的偏好"
                maxLength={400}
                onChange={(e) => setNote(e.target.value)}
              />
              <button className="button" disabled={!note.trim() || busy}>
                {noteId ? '保存修改' : '记住'}
              </button>
            </form>
          </div>
        </details>
        <details className="personal-sub">
          <summary>项目会话与提醒</summary>
          <div className="personal-stack">
            <p>
              关闭查阅后，轻喵不再从该项目搜索旧会话或主动提议。你仍可点名交办新任务，已交办的任务也会继续汇报。
            </p>
            {w.local.projects
              .filter((project) => project.status === 'active' && project.access !== 'revoked')
              .map((project) => {
                const included = !p.excludedProjects.includes(project.id);
                const active = !p.mutedProjects.includes(project.id);
                const toggle = (list: string[]) =>
                  list.includes(project.id)
                    ? list.filter((id) => id !== project.id)
                    : [...list, project.id];
                return (
                  <div className="personal-scope" key={project.id}>
                    <div>
                      <strong>{project.name}</strong>
                      <small>{project.root}</small>
                    </div>
                    <div className="personal-inline">
                      查阅
                      <Toggle
                        checked={included}
                        label={'允许查阅' + project.name}
                        disabled={busy}
                        onChange={() => void save({ excludedProjects: toggle(p.excludedProjects) })}
                      />
                    </div>
                    <div className="personal-inline">
                      主动提醒
                      <Toggle
                        checked={included && active}
                        label={'提醒' + project.name}
                        disabled={busy || !included}
                        onChange={() => void save({ mutedProjects: toggle(p.mutedProjects) })}
                      />
                    </div>
                  </div>
                );
              })}
            {!w.local.projects.some(
              (project) => project.status === 'active' && project.access !== 'revoked',
            ) && <small>目前没有可查阅的项目。</small>}
          </div>
        </details>
        <Row
          name="允许主动安装已审核的只读技能"
          detail="仅限下面列出的通讯应用。当核对任务确实需要时，轻喵会先说明用途，读取前另行请求许可。"
        >
          <Toggle
            label="允许主动安装已审核的只读技能"
            checked={p.autoInstall}
            disabled={busy}
            onChange={() => void save({ autoInstall: !p.autoInstall })}
          />
        </Row>
        {state.connections.map((connection) => (
          <Communications
            key={connection.id}
            connection={connection}
            changed={(value) =>
              setState(
                (s) =>
                  s && {
                    ...s,
                    connections: s.connections.map((c) =>
                      c.id === value.id && c.revision <= value.revision ? value : c,
                    ),
                  },
              )
            }
            muted={p.mutedProviders.includes(connection.id)}
            toggleMute={() =>
              void save({
                mutedProviders: p.mutedProviders.includes(connection.id)
                  ? p.mutedProviders.filter((x) => x !== connection.id)
                  : [...p.mutedProviders, connection.id],
              })
            }
          />
        ))}
        <QqHistory initial={state.qq} />
        <details className="personal-sub">
          <summary>对话数据</summary>
          <div className="personal-stack">
            <p>
              只处理个人助手的对话和草稿。人格、个人记忆、项目会话及原交付物保留。仍在跟进的工作需要先结束或接管。
            </p>
            <div className="personal-inline">
              <button className="button" onClick={download}>
                导出对话
              </button>
              {!erase ? (
                <button className="text-button" onClick={() => confirmErase(true)}>
                  清空对话
                </button>
              ) : (
                <>
                  <button
                    className="button"
                    onClick={() =>
                      void perform(async () => {
                        await post(base + '/clear', {
                          seq: state.lastSeq,
                          draftRevision: state.draftRevision,
                        });
                        await reload();
                        confirmErase(false);
                        await w.refresh();
                        w.notify('已清空个人助手对话');
                      })
                    }
                  >
                    确认清空，无法恢复
                  </button>
                  <button className="text-button" onClick={() => confirmErase(false)}>
                    取消
                  </button>
                </>
              )}
            </div>
          </div>
        </details>
      </Group>
    </div>
  );
}
