import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  AudioLines,
  Bluetooth,
  Cat,
  Check,
  ChevronsUpDown,
  ContactRound,
  LoaderCircle,
  MessageSquare,
  RotateCcw,
  ShieldCheck,
  UserRound,
  X,
} from 'lucide-react';
import { Toggle } from '../components/UI';
import { SettingHelp } from './SettingHelp';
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

const palettes = [
  { name: '暖橘', swatch: '#ff9c46', coat: '#ffd26a', stripe: '#e7813d' },
  { name: '银蓝', swatch: '#81b3ef', coat: '#9ccfe4', stripe: '#5989ae' },
  { name: '薄荷', swatch: '#55cea7', coat: '#8bdfc2', stripe: '#3b987d' },
];

function CardPortrait({ avatar, palette }: { avatar: number; palette: number }) {
  if (avatar === 1)
    return (
      <svg viewBox="0 0 54 52" width={108} aria-hidden="true" shapeRendering="crispEdges">
        {Object.entries(portraitColors).map(([key, color]) => (
          <path
            key={key}
            fill={'#' + (typeof color === 'string' ? color : color[palette])}
            d={portraitPaths[key]}
          />
        ))}
      </svg>
    );
  const { coat, stripe } = palettes[palette];
  return (
    <svg viewBox="0 0 36 32" width={108} aria-hidden="true" shapeRendering="crispEdges">
      <g fill="#09131d">
        <path d="M5 19h22v8h4v-6h5v9h-7v2H5z" />
        <path d="M3 1h3l5 5h10l5-5h3v7h2v12h-3v2H5v-2H2V8h1z" />
      </g>
      <g fill={coat}>
        <path d="M7 22h18v6h7v-6h3v7h-8v2H7z" />
        <path d="M5 3l5 5h12l5-5v6h2v9h-2v2H6v-2H4V9h1z" />
      </g>
      <path
        fill={stripe}
        d="M12 8h2v3h-2zM16 8h2v4h-2zM20 8h2v3h-2zM4 12h3v1H4zM26 12h3v1h-3zM32 25h3v1h-3z"
      />
      <path
        fill="#fff4d9"
        d="M6 17h6v-2h9v2h6v3H6zM11 25h11v6H11zM32 22h3v2h-3zM0 16h5v1H0zM28 16h4v1h-4z"
      />
      <path
        fill="#09131d"
        d="M8 12h3v4H8zM22 12h3v4h-3zM15 16h3v1h-3zM14 17h1v1h-1zM18 17h1v1h-1z"
      />
      <path fill="white" d="M8 12h1v1H8zM22 12h1v1h-1z" />
      <path fill="#ff9b82" d="M5 16h3v1H5zM25 16h3v1h-3z" />
      <path fill="#429b8c" d="M10 23h13v2H10z" />
      <path fill="#ffd26a" d="M15 24h3v3h-3z" />
    </svg>
  );
}

function ProfileEditor() {
  const m = useCard();
  const nickname = cardName(useWorkspace().cloud.user.name);
  const [name, setName] = useState(nickname);
  const [avatar, setAvatar] = useState(1);
  const [bio, setBio] = useState('');
  const [linkURL, setLink] = useState('');
  const [palette, setPalette] = useState(0);
  const [showFeedback, setShowFeedback] = useState(!!m.profile);
  const pending = !!m.profile;
  const longName = name.replace(/[^ -~]/gu, 'xx').length > 20;
  return (
    <section className="lmc-profile" aria-label="公开名片">
      <div className="lmc-line">
        <span className="lmc-symbol lmc-contact">
          <ContactRound size={17} />
        </span>
        <h3>公开名片</h3>
        <small>卡上版本 {m.revision}</small>
      </div>
      <div className="lmc-editor">
        <div className="lmc-preview" role="img" aria-label={`公开名片预览，${name}，${bio}`}>
          <div className="lmc-portrait">
            <CardPortrait avatar={avatar} palette={palette} />
          </div>
          <b className={longName ? 'lmc-long-name' : undefined}>{name || '你的昵称'}</b>
          <span>{bio || '写一句自我介绍'}</span>
        </div>
        <fieldset className="lmc-fields" disabled={pending} onChange={() => setShowFeedback(false)}>
          <legend className="sr-only">名片内容和外观</legend>
          <div className="lmc-field">
            <label htmlFor="lmc-name">昵称</label>
            <input
              id="lmc-name"
              value={name}
              maxLength={24}
              onChange={(e) => setName(e.target.value)}
              placeholder="最多 12 个汉字"
            />
            {nickname && name !== nickname && (
              <button
                className="lmc-reset"
                type="button"
                onClick={() => {
                  setShowFeedback(false);
                  setName(nickname);
                }}
                aria-label="使用账户昵称"
                data-tooltip={`使用账户昵称「${nickname}」`}
              >
                <RotateCcw size={14} />
              </button>
            )}
          </div>
          <div className="lmc-field">
            <label htmlFor="lmc-bio">简介</label>
            <input
              id="lmc-bio"
              value={bio}
              maxLength={48}
              onChange={(e) => setBio(e.target.value)}
              placeholder="写一句自我介绍，最多 24 个汉字"
            />
          </div>
          <div className="lmc-field">
            <label htmlFor="lmc-url">公开链接</label>
            <input
              id="lmc-url"
              type="url"
              value={linkURL}
              maxLength={60}
              spellCheck={false}
              onChange={(e) => setLink(e.target.value)}
              placeholder="选填，https://example.org/me"
              aria-description="限 60 个英文字符，不含查询参数，仅主动亮码时显示。"
            />
            <SettingHelp
              label="公开链接说明"
              text="仅在卡片上主动亮码时显示。请填写公开 HTTPS 链接，限 60 个英文字符，不含查询参数。"
            />
          </div>
          <div className="lmc-field" role="radiogroup" aria-label="形象">
            <span>形象</span>
            <div className="lmc-segments">
              {(
                [
                  [1, '像素本人', UserRound],
                  [0, '像素猫', Cat],
                ] as const
              ).map(([value, title, Icon]) => (
                <label key={value}>
                  <input
                    type="radio"
                    name="lmc-avatar"
                    checked={avatar === value}
                    onChange={() => setAvatar(value)}
                  />
                  <span>
                    <Icon size={14} />
                    {title}
                  </span>
                </label>
              ))}
            </div>
          </div>
          <div className="lmc-field" role="radiogroup" aria-label="配色">
            <span>配色</span>
            <div className="lmc-swatches">
              <small>{palettes[palette].name}</small>
              {palettes.map(({ name: title, swatch }, value) => (
                <label key={title} data-tooltip={title}>
                  <input
                    type="radio"
                    name="lmc-palette"
                    aria-label={title}
                    checked={value === palette}
                    onChange={() => setPalette(value)}
                  />
                  <span style={{ backgroundColor: swatch }}>
                    {value === palette && <Check size={12} strokeWidth={3} />}
                  </span>
                </label>
              ))}
            </div>
          </div>
        </fieldset>
      </div>
      <div className="lmc-line lmc-footer">
        <ShieldCheck size={16} />
        <div>
          <p role="status">{showFeedback && m.profileFeedback}</p>
          <p>在卡片上确认后才会公开。名片将整张替换，留空的内容会被清除。</p>
        </div>
        <button
          className="button primary small-button"
          disabled={!name.trim() || pending}
          onClick={() => {
            setShowFeedback(true);
            link.profile({ name, bio, link: linkURL, palette, avatar });
          }}
        >
          {pending && <LoaderCircle size={14} className="spin" />}
          {pending ? '等待卡片确认' : '发到卡片预览'}
        </button>
      </div>
    </section>
  );
}

function CardPairing() {
  const m = useCard();
  const [forget, setForget] = useState('');
  return (
    <div className="lmc-pairing">
      <div className="lmc-line">
        <div>
          <strong role="status">{m.status}</strong>
          <p>在卡片上打开「设置 → 连接目标 → 电脑」，添加或选择本机。首次连接需配对并核对摘要。</p>
        </div>
        {!m.selected && (
          <button
            className="button primary small-button"
            onClick={() => void link.request({ op: 'scan' })}
          >
            搜索轻喵卡
          </button>
        )}
      </div>
      {!m.selected &&
        m.devices.map((d) => (
          <div className="lmc-line" key={d.id}>
            <Bluetooth size={16} />
            <div>
              {d.name} {d.known && <small>已登记</small>}
            </div>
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
          <strong className="lmc-digest">{m.digest}</strong>
          <button
            className="button primary small-button"
            onClick={() => void link.request({ op: 'confirm' })}
          >
            两端一致，确认登记
          </button>
        </div>
      )}
    </div>
  );
}

function CardVoice() {
  const m = useCard();
  return (
    <section className="lmc-voice">
      <div className="lmc-line">
        <span className="lmc-symbol lmc-audio">
          <AudioLines size={17} />
        </span>
        <div>
          <h3>
            个人助手语音对话
            <SettingHelp
              label="语音对话说明"
              text="按住卡片圆键说话，松开发送。回复显示在卡片上，对话保存在当前账户。仅用于聊天，不执行项目操作。"
            />
          </h3>
          <p>录音由阿里云百炼转写。仅本次连接有效，锁屏或断开后自动关闭。</p>
        </div>
        <Toggle
          label="本次连接允许与个人助手语音对话"
          checked={!!m.assistant}
          onChange={() => link.assistant(!m.assistant)}
        />
      </div>
      {m.conversation && (
        <div className="lmc-chat" role="status">
          <small>{m.conversation.status}</small>
          {m.conversation.question && <p>你 · {m.conversation.question}</p>}
          {m.conversation.answer && <p>轻喵 · {m.conversation.answer}</p>}
        </div>
      )}
    </section>
  );
}

function CardSession() {
  const w = useWorkspace();
  const m = useCard();
  const [id, setId] = useState('');
  const sessions = w.local.sessions.filter(
    (s) =>
      !s.archivedAt &&
      w.local.projects.some(
        (p) => p.id === s.projectId && p.access !== 'revoked' && p.status !== 'archived',
      ),
  );
  const selected = sessions.find((s) => s.id === (id || w.activeSessionId)) ?? sessions[0];
  return (
    <section className="lmc-session">
      <div className="lmc-line">
        <span className="lmc-symbol lmc-message">
          <MessageSquare size={16} />
        </span>
        <div>
          <h3>关注会话</h3>
          <p>只同步状态和代号，切换会话不会改变关注对象。</p>
        </div>
        <div className="lmc-picker">
          <div>
            <select
              aria-label="轻喵卡关注会话"
              value={selected?.id ?? ''}
              disabled={!selected || m.starting}
              onChange={(e) => setId(e.target.value)}
            >
              {!selected && <option value="">暂无可关注的会话</option>}
              {sessions.map((s) => (
                <option value={s.id} key={s.id}>
                  {w.local.projects.find((p) => p.id === s.projectId)?.name} · {s.title}
                </option>
              ))}
            </select>
            <ChevronsUpDown size={14} />
          </div>
          <button
            className="button secondary small-button"
            disabled={!selected || m.starting}
            onClick={() => void share(selected)}
          >
            只读关注
          </button>
        </div>
      </div>
      {m.target && (
        <div className="lmc-line lmc-following">
          <div>
            {m.state?.alias} · {m.target.title} · {stateLabels[m.state?.state ?? 10]}
          </div>
          <button className="button secondary small-button" onClick={() => link.detach()}>
            结束关注
          </button>
        </div>
      )}
      {m.target && m.control && !!(m.caps & 4) && (
        <div className="lmc-line lmc-following">
          <div>
            <strong>允许从卡片停止普通单轮任务</strong>
            <p>仅限测试账号本次关注，已做的修改会保留。</p>
          </div>
          <Toggle
            label="测试账号允许本次关注停止普通单轮任务"
            checked={!!m.stop}
            disabled={m.starting}
            onChange={() => void link.attach(m.target!, !m.stop)}
          />
        </div>
      )}
    </section>
  );
}

export function LightMaoCardSettings() {
  const m = useCard();
  if (!window.lightmaoDesktop?.card) return null;
  return (
    <details className="settings-disclosure lmc-panel">
      <summary>
        <Bluetooth size={17} />
        轻喵卡
        {m.connected && <small className="lmc-connected">已连接 {m.state?.alias}</small>}
      </summary>
      <div className="lmc-content">
        {m.selected && (
          <button
            className="lmc-disconnect"
            onClick={() => void link.request({ op: 'disconnect' })}
          >
            断开
          </button>
        )}
        {!m.connected ? (
          <CardPairing />
        ) : (
          <>
            {m.status !== '已连接。' && (
              <p className="lmc-status" role="status">
                {m.status}
              </p>
            )}
            {!!(m.caps & 16) && <CardVoice />}
            {!!(m.caps & 1) && <CardSession />}
            {!!(m.caps & 8) && <ProfileEditor key={m.connected} />}
          </>
        )}
      </div>
    </details>
  );
}
