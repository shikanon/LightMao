import { useEffect, useState, useSyncExternalStore } from 'react';
import { Bluetooth, Cat, X } from 'lucide-react';
import { api, currentAuthUser, watchRun } from '../api';
import { useWorkspace } from '../context';
import { CardLink } from './card-link';
import { pixels, colors as portraitColors } from './card-portrait';
import { cardName } from '../../../../packages/shared/card';
import type { Session } from '../../../../packages/shared/types';
import './lightmao-card.css';

const link = new CardLink();
export const useCard = () => useSyncExternalStore(link.subscribe, link.snapshot, link.snapshot);
const stateLabels = [
  '休息中',
  '执行中',
  '等你回答',
  '请看电脑',
  '复核中',
  '已完成',
  '出错了',
  '已停止',
  '已中断',
  '已暂停',
  '需查看',
];
export function useLightMaoCard(owner?: string) {
  useEffect(() => {
    const d = window.lightmaoDesktop;
    const send = d?.card;
    if (!owner || !send || !d.onCardEvent) return;
    const unmount = link.mount({
      send,
      ticket: async () => {
        if (currentAuthUser() !== owner) throw Error('登录已变化');
        const reply = await api<{ ticket: string }>('/api/voice/session', {
          method: 'POST',
          body: JSON.stringify({ mode: 'control' }),
          signal: AbortSignal.timeout(6000),
        });
        if (currentAuthUser() !== owner) throw Error('登录已变化');
        return reply.ticket;
      },
      ask: async (action, body, signal) => {
        if (currentAuthUser() !== owner) throw Error('登录已变化');
        const timeout = AbortSignal.timeout(7000);
        return api('/local/personal/card/' + action, {
          method: 'POST',
          body: JSON.stringify(body),
          signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        });
      },
      post: async (action, body) => {
        if (currentAuthUser() !== owner) throw Error('登录已变化');
        return api('/local/card/' + action, {
          method: 'POST',
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
      },
      watch: (id, emit, signal) =>
        watchRun(
          id,
          (event) => {
            if (
              [
                'run.finished',
                'decision.requested',
                'decision.answered',
                'tool.finished',
                'tool.started',
              ].includes(event.type)
            )
              emit();
          },
          signal,
        ),
    });
    const off = d.onCardEvent(link.event);
    const stop = () => {
      off();
      unmount();
    };
    window.addEventListener('lightmao:auth-cleared', stop);
    return () => {
      stop();
      window.removeEventListener('lightmao:auth-cleared', stop);
    };
  }, [owner]);
}

export function CardNotice() {
  const w = useWorkspace();
  const { notice, state } = useCard();
  if (!notice || !state) return null;
  return (
    <aside className="lmc-notice" role="status">
      <Cat size={17} /> 轻喵卡 · {state.alias} 提醒你查看会话
      <button
        className="button primary small-button"
        onClick={() => {
          link.dismiss();
          w.openSession(notice);
        }}
      >
        查看
      </button>
      <button className="icon-button" aria-label="关闭卡片提醒" onClick={link.dismiss}>
        <X size={16} />
      </button>
    </aside>
  );
}

type Selection = Pick<Session, 'id' | 'title' | 'projectId'>;
const share = (s: Selection, stop = false) =>
  link.attach({ session: s.id, project: s.projectId, title: s.title }, stop);

export function CardSessionAction({ session }: { session: Selection }) {
  const w = useWorkspace();
  const m = useCard();
  if (!window.lightmaoDesktop?.card) return null;
  const following = m.target?.session === session.id;
  return (
    <button
      type="button"
      className="session-manage-action"
      disabled={m.starting}
      onClick={() => {
        if (following) {
          link.detach();
          w.notify('已结束卡片关注');
        } else if (!m.connected || !(m.caps & 1))
          w.notify('先在「设置 → 常规 → 轻喵卡」连接支持状态同步的设备');
        else void share(session).then(() => w.notify(link.snapshot().status));
      }}
    >
      <Cat size={16} />
      {following ? '结束卡片关注' : '在轻喵卡上关注'}
      <small>{following ? m.state?.alias : '只同步状态'}</small>
    </button>
  );
}

const portraitPaths: Record<string, string> = {};
pixels.forEach((row, y) => {
  for (let x = 0; x < row.length;) {
    const symbol = row[x];
    let end = x + 1;
    while (row[end] === symbol) end++;
    if (symbol !== '.')
      portraitPaths[symbol] =
        (portraitPaths[symbol] ?? '') +
        'M' +
        x +
        ' ' +
        y +
        'h' +
        (end - x) +
        'v1h' +
        (x - end) +
        'z';
    x = end;
  }
});

function ProfileEditor() {
  const m = useCard();
  const nickname = cardName(useWorkspace().cloud.user.name);
  const [name, setName] = useState(nickname);
  const [avatar, setAvatar] = useState(1);
  const [bio, setBio] = useState('');
  const [linkURL, setLink] = useState('');
  const [palette, setPalette] = useState(0);
  const colors = ['#ffb968', '#99bded', '#78debb'];
  return (
    <div className="lmc-profile">
      <div className="lmc-preview" aria-label="公开名片预览">
        {avatar === 1 ? (
          <svg viewBox="0 0 54 52" width={108} aria-hidden="true" shapeRendering="crispEdges">
            {Object.entries(portraitColors).map(([key, color]) => (
              <path
                key={key}
                fill={'#' + (typeof color === 'string' ? color : color[palette])}
                d={portraitPaths[key]}
              />
            ))}
          </svg>
        ) : (
          <svg viewBox="0 0 16 12" aria-hidden="true" shapeRendering="crispEdges" width={72}>
            <path fill={colors[palette]} d="M2 0h2v1h1v1h6V1h1V0h2v4h1v6h-2v1H3v-1H1V4h1Z" />
            <path fill="#152535" d="M4 5h2v2H4zM10 5h2v2h-2zM7 7h2v1H7ZM6 8h1v1H6ZM9 8h1v1H9Z" />
          </svg>
        )}
        <b>{name || '你的昵称'}</b>
        <span>{bio || '写一句自我介绍'}</span>
      </div>
      <div className="lmc-fields">
        <label>
          昵称
          <input
            className="input"
            value={name}
            maxLength={24}
            onChange={(e) => setName(e.target.value)}
            placeholder="最多 12 个汉字"
          />
        </label>
        {nickname && (
          <button className="text-button" type="button" onClick={() => setName(nickname)}>
            使用账户昵称
          </button>
        )}
        <label>
          简介
          <input
            className="input"
            value={bio}
            maxLength={48}
            onChange={(e) => setBio(e.target.value)}
            placeholder="最多 24 个汉字"
          />
        </label>
        <label>
          公开链接
          <input
            className="input"
            value={linkURL}
            maxLength={60}
            onChange={(e) => setLink(e.target.value)}
            placeholder="可选，https://example.org/me"
          />
        </label>
        <label>
          形象
          <select value={avatar} onChange={(e) => setAvatar(Number(e.target.value))}>
            <option value="1">像素本人</option>
            <option value="0">像素猫</option>
          </select>
        </label>
        <label>
          配色
          <select value={palette} onChange={(e) => setPalette(Number(e.target.value))}>
            <option value="0">暖橘</option>
            <option value="1">银蓝</option>
            <option value="2">薄荷</option>
          </select>
        </label>
        <p>
          昵称从账户填入，可以修改。点击发送并在卡上确认才会公开。整张替换，留空会清除对应内容。链接限
          60 个英文字符，无查询参数，仅主动亮码时显示。
        </p>
        <button
          className="button secondary small-button"
          disabled={!name.trim() || !!m.profile}
          onClick={() => link.profile({ name, bio, link: linkURL, palette, avatar })}
        >
          {m.profile ? '等待卡片确认' : '发到卡片预览'}
        </button>
      </div>
    </div>
  );
}

export function LightMaoCardSettings() {
  const w = useWorkspace();
  const m = useCard();
  const [forget, setForget] = useState('');
  const [id, setId] = useState('');
  const sessions = w.local.sessions.filter(
    (s) =>
      !s.archivedAt &&
      w.local.projects.some(
        (p) => p.id === s.projectId && p.access !== 'revoked' && p.status !== 'archived',
      ),
  );
  const selected = sessions.find((s) => s.id === (id || w.activeSessionId)) ?? sessions[0];
  if (!window.lightmaoDesktop?.card) return null;
  return (
    <details className="settings-disclosure lmc-panel">
      <summary>
        <Bluetooth size={17} />
        轻喵卡{m.connected && <small>已连接 {m.state?.alias}</small>}
      </summary>
      <div className="lmc-content">
        <div className="lmc-line">
          <span role="status">{m.status}</span>
          {m.selected ? (
            <button
              className="button secondary small-button"
              onClick={() => void link.request({ op: 'disconnect' })}
            >
              断开
            </button>
          ) : (
            <button
              className="button secondary small-button"
              onClick={() => void link.request({ op: 'scan' })}
            >
              搜索轻喵卡
            </button>
          )}
        </div>
        {!m.connected && (
          <>
            <p>
              在卡片「设置 → 连接目标 →
              电脑」添加或选中本机。首次连接按系统提示配对，再核对两端摘要。
            </p>
            {!m.selected &&
              m.devices.map((d) => (
                <div className="lmc-line" key={d.id}>
                  <span>
                    {d.name} {d.known ? '· 已登记' : ''}
                  </span>
                  {d.known && (
                    <button
                      className="button secondary small-button"
                      onClick={() => {
                        if (forget === d.id) void link.request({ op: 'forget', id: d.id });
                        setForget(forget === d.id ? '' : d.id);
                      }}
                    >
                      {forget === d.id ? '确认忘记' : '忘记'}
                    </button>
                  )}
                  <button
                    className="button secondary small-button"
                    onClick={() => void link.request({ op: 'connect', id: d.id })}
                  >
                    连接
                  </button>
                </div>
              ))}
            {m.digest && (
              <div className="lmc-line">
                <strong>{m.digest}</strong>
                <button
                  className="button primary small-button"
                  onClick={() => void link.request({ op: 'confirm' })}
                >
                  两端一致，确认登记
                </button>
              </div>
            )}
          </>
        )}
        {m.connected && (
          <>
            {!!(m.caps & 16) && (
              <div className="lmc-assistant">
                <label>
                  <input
                    type="checkbox"
                    checked={!!m.assistant}
                    onChange={(e) => link.assistant(e.target.checked)}
                  />
                  本次连接允许与个人助手语音对话
                </label>
                <p>
                  在卡上按住圆键说话，松开即发送。录音交给阿里云百炼转写，文字由当前账户的个人助手回答并保存在对话中。回复显示在卡上。只用于聊天，不执行项目操作。锁屏或断开后关闭。
                </p>
                {m.conversation && (
                  <div role="status">
                    <small>{m.conversation.status}</small>
                    {m.conversation.question && <p>你 · {m.conversation.question}</p>}
                    {m.conversation.answer && <p>轻喵 · {m.conversation.answer}</p>}
                  </div>
                )}
              </div>
            )}
            {!!(m.caps & 1) && (
              <>
                <strong>关注一个会话</strong>
                <p>只同步状态和代号。切换工作台会话不会改变关注对象。</p>
                <div className="lmc-line">
                  <select
                    aria-label="轻喵卡关注会话"
                    value={selected?.id ?? ''}
                    onChange={(e) => setId(e.target.value)}
                  >
                    {sessions.map((s) => (
                      <option value={s.id} key={s.id}>
                        {w.local.projects.find((p) => p.id === s.projectId)?.name} · {s.title}
                      </option>
                    ))}
                  </select>
                  <button
                    className="button secondary small-button"
                    disabled={!selected || m.starting}
                    onClick={() => void share(selected)}
                  >
                    只读关注
                  </button>
                </div>
                {m.target && (
                  <div className="lmc-line">
                    <span>
                      {m.state?.alias} · {m.target.title} · {stateLabels[m.state?.state ?? 10]}
                    </span>
                    <button className="button secondary small-button" onClick={() => link.detach()}>
                      结束关注
                    </button>
                  </div>
                )}
                {m.target && m.control && !!(m.caps & 4) && (
                  <label>
                    <input
                      type="checkbox"
                      checked={!!m.stop}
                      onChange={(e) => void link.attach(m.target!, e.target.checked)}
                    />
                    测试账号允许本次关注停止普通单轮任务。已做的修改会保留。
                  </label>
                )}
              </>
            )}
            {!!(m.caps & 8) && (
              <>
                <strong>公开名片 · 卡上版本 {m.revision}</strong>
                <ProfileEditor key={m.connected} />
              </>
            )}
          </>
        )}
      </div>
    </details>
  );
}
