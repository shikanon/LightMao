import { useMemo, useState } from 'react';
import qrcode from 'qrcode-generator';
import {
  imNames,
  imSkills,
  type ImOperation,
  type ChatMode,
  type PersonalConnection,
} from '../../../../../packages/shared/personal-agent';
import { Toggle } from '../../components/UI';
import { api, post } from '../../api';
import { useWorkspace } from '../../context';
import { base } from './usePersonalDraft';

const labels: Record<PersonalConnection['status'], string> = {
  absent: '未安装',
  installed: '已安装，尚未授权',
  disabled: '已断开',
  authorizing: '等待登录',
  identity: '请核对账号',
  connected: '已完成单次查询',
  verified: '可按需复查',
  unavailable: '需要重新核验',
  expired: '许可已过期',
};
function Login({ url }: { url: string }) {
  const image = useMemo(() => {
    try {
      const qr = qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      return qr.createDataURL(5, 12);
    } catch {
      return '';
    }
  }, [url]);
  return (
    <div className="personal-qr">
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          const open = window.lightmaoDesktop?.openWebUrl;
          if (open) {
            e.preventDefault();
            void open(url);
          }
        }}
      >
        打开飞书授权页面
      </a>
      {image && <img width={172} src={image} alt="飞书授权二维码" />}
    </div>
  );
}
export function Communications({
  connection: c,
  changed,
  muted,
  toggleMute,
}: {
  connection: PersonalConnection;
  changed: (c: PersonalConnection) => void;
  muted: boolean;
  toggleMute: () => void;
}) {
  const w = useWorkspace();
  const [busy, working] = useState('');
  const [error, report] = useState('');
  const [picker, setPicker] = useState<{
    revision: number;
    groups: { id: string; name: string }[];
  }>();
  const groups = picker?.revision === c.revision ? picker.groups : undefined;
  async function listGroups() {
    working('groups');
    report('');
    setPicker(undefined);
    try {
      const groups = await post<{ id: string; name: string }[]>(base + '/im/feishu/groups', {
        revision: c.revision,
      });
      setPicker({ revision: c.revision, groups });
    } catch (e) {
      report((e as Error).message);
    } finally {
      working('');
    }
  }
  const [target, setTarget] = useState(c.target ?? '');
  const [purpose, setPurpose] = useState(c.purpose ?? '');
  const [days, range] = useState(c.days ?? 1);
  const [once, choose] = useState(true);
  const [mode, selectMode] = useState<ChatMode>(c.mode ?? 'group');
  const [limit, setLimit] = useState<20 | 100>(c.limit ?? 20);
  const direct = mode === 'p2p';
  const label = direct ? '单聊' : '群聊';
  const name = imNames[c.id],
    skill = imSkills[c.id];
  const origin = skill.source + '/releases/tag/v' + skill.connector;
  const lark = c.id === 'feishu';
  async function act(action: ImOperation['action']) {
    setPicker(undefined);
    working(action);
    report('');
    const op: ImOperation = {
      action,
      revision: c.revision,
      provider: c.id,
      ...(action === 'login' || action === 'identity' ? { mode } : {}),
      ...(action === 'authorize' ? { target, days, once, purpose, mode, limit } : {}),
    };
    try {
      const result = await post<PersonalConnection>(base + '/im', op);
      changed(result);
      if (
        action === 'identity' ||
        action === 'finish' ||
        action === 'login' ||
        action === 'disconnect' ||
        action === 'uninstall'
      ) {
        setLimit(20);
        setTarget('');
        setPurpose('');
        choose(true);
      }
      if (action === 'authorize' || action === 'check') w.setPage('personal');
    } catch (e) {
      report((e as Error).message);
      void api<{ connections: PersonalConnection[] }>(base + '/settings')
        .then((s) => {
          const value = s.connections.find((x) => x.id === c.id);
          if (value) changed(value);
        })
        .catch(() => {});
    } finally {
      working('');
    }
  }
  const button = (action: ImOperation['action'], label: string, disabled = false) => (
    <button
      className="button"
      disabled={disabled || (!!busy && action !== 'disconnect')}
      onClick={() => void act(action)}
    >
      {busy === action ? '正在处理…' : label}
    </button>
  );
  return (
    <details className="personal-sub">
      <summary>
        {name}{' '}
        <small>
          只读试点 · {labels[c.status]}
          {c.version ? ' · v' + c.version : ''}
        </small>
      </summary>
      <div className="personal-stack">
        <p>
          {lark
            ? '使用官方 CLI 和本人飞书账号。按所选会话类型申请只读权限，单聊只能从本人的近期联系人中选择。'
            : '通过官方 DWS 使用组织已批准的本人账号。在本机登录后核对组织和用户，单聊需提供同组织对方的用户 ID。'}
        </p>
        <small>
          {skill.id} · v{skill.version} ·{' '}
          <a
            href={origin}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (window.lightmaoDesktop?.openWebUrl) {
                e.preventDefault();
                void window.lightmaoDesktop.openWebUrl(origin);
              }
            }}
          >
            官方连接器 v{skill.connector}
          </a>
        </small>
        <p>
          安装不会读取消息。平台许可可能更广，轻喵只核对选定的一个会话，不使用机器人、不发消息、不下载附件。摘录在本机显示
          10 分钟。仅在你明确回复要求发送时交给当前模型总结，不转给项目。
        </p>
        {c.status === 'absent' ? (
          <div>{button('install', '安装只读技能')}</div>
        ) : (
          <>
            <div className="personal-inline">
              <select
                className="input"
                aria-label={name + '会话类型'}
                disabled={!!busy || c.status === 'authorizing'}
                value={mode}
                onChange={(e) => {
                  selectMode(e.target.value as ChatMode);
                  setPicker(undefined);
                  setTarget('');
                  setPurpose('');
                  choose(true);
                  setLimit(20);
                  report('');
                }}
              >
                <option value="group">群聊</option>
                <option value="p2p">单聊</option>
              </select>
              {c.status === 'unavailable' && button('install', '重新安装')}
              {button('identity', lark ? '核对飞书用户登录' : '核对本机登录')}
              {lark &&
                c.status !== 'authorizing' &&
                button('login', direct ? '申请飞书单聊只读权限' : '申请飞书群消息只读权限')}
              {c.status === 'authorizing' && button('finish', '已在飞书授权，继续')}
            </div>
            {c.accountId && mode !== (c.mode ?? 'group') && (
              <small>请重新核对本人登录。核对后会替换当前会话的许可。</small>
            )}
            {c.verificationUrl && <Login url={c.verificationUrl} />}
            {c.reason && <p>{c.reason}</p>}
            {c.accountId && mode === (c.mode ?? 'group') && (
              <div className="personal-stack">
                <strong>
                  {c.account} · {c.tenant}
                </strong>
                <small>
                  {c.accountId} / {c.tenantId}
                </small>
                {c.lastRead && (
                  <small>
                    最近核对 {new Date(c.lastRead).toLocaleString()} · {c.target} · {c.purpose}
                  </small>
                )}
                {c.status === 'verified' && (
                  <>
                    <p>
                      许可至 {new Date(c.expiresAt!).toLocaleString()}。每次回看所选{label}最近{' '}
                      {c.days} 天，最多 {c.limit ?? 20} 条。
                    </p>
                    <div>{button('check', '按原范围再核对一次')}</div>
                  </>
                )}
                {lark && (
                  <>
                    <div className="personal-inline">
                      <button
                        className="button"
                        disabled={!!busy}
                        onClick={() => void listGroups()}
                      >
                        {busy === 'groups'
                          ? '正在核对…'
                          : direct
                            ? '选择最近活跃的单聊'
                            : '选择最近活跃的群'}
                      </button>
                      <small>仅列出本人最近 20 个{label}，不读取正文。</small>
                    </div>
                    {groups &&
                      (groups.length ? (
                        <select
                          aria-label={direct ? '选择飞书单聊' : '选择飞书群'}
                          className="input"
                          value={groups.some((g) => g.id === target) ? target : ''}
                          onChange={(e) => setTarget(e.target.value)}
                        >
                          <option value="">请选择要核对的{label}</option>
                          {groups.map((g) => (
                            <option key={g.id} value={g.id}>
                              {g.name} · {g.id.slice(-6)}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <small>
                          {direct ? '未找到可核验的单聊。' : '未找到可选群，仍可手动填写群 ID。'}
                        </small>
                      ))}
                  </>
                )}
                {!(direct && lark) && (
                  <label>
                    {direct ? '对方用户 ID' : '群 ID'}
                    <input
                      className="input"
                      value={target}
                      onChange={(e) => setTarget(e.target.value)}
                      maxLength={170}
                      autoComplete="off"
                      placeholder={
                        lark
                          ? 'oc_ 开头的群 ID'
                          : direct
                            ? '同组织联系人的 userId'
                            : 'cid 开头的群 ID'
                      }
                    />
                  </label>
                )}
                {direct && lark && target && !groups && (
                  <small>已选会话 · {target.slice(-6)}</small>
                )}
                <label>
                  这次要核对什么
                  <input
                    className="input"
                    value={purpose}
                    onChange={(e) => setPurpose(e.target.value)}
                    maxLength={100}
                    placeholder="关键词，例如演示范围"
                  />
                </label>
                <div className="personal-inline">
                  <select
                    className="input"
                    aria-label="回看时段"
                    value={days}
                    onChange={(e) => range(Number(e.target.value))}
                  >
                    {[1, 3, 7].map((n) => (
                      <option value={n} key={n}>
                        最近 {n} 天
                      </option>
                    ))}
                  </select>
                  <select
                    className="input"
                    aria-label="核对条数"
                    value={limit}
                    onChange={(e) => setLimit(e.target.value === '100' ? 100 : 20)}
                  >
                    <option value={20}>最多 20 条</option>
                    <option value={100}>最多 100 条</option>
                  </select>
                  <select
                    className="input"
                    aria-label="授权期限"
                    value={once ? 'once' : 'week'}
                    onChange={(e) => choose(e.target.value === 'once')}
                  >
                    <option value="once">仅限这一次</option>
                    <option value="week">7 天内可按需复查</option>
                  </select>
                  {button(
                    'authorize',
                    direct ? '同意并核对单聊' : '同意并核对该群',
                    !purpose.trim() ||
                      !target.trim() ||
                      (direct && lark && !groups?.some((g) => g.id === target)),
                  )}
                </div>
              </div>
            )}
            <div className="personal-inline">
              {c.status !== 'disabled' && button('disconnect', '断开并清除本机许可')}
              {button('uninstall', '移除技能')}
            </div>
            <small>断开后不再读取。平台授权仍可在对应平台的授权管理中撤销。</small>
          </>
        )}
        <div className="personal-inline">
          允许轻喵建议连接{name}
          <Toggle label={'建议连接' + name} checked={!muted} onChange={toggleMute} />
        </div>
        {error && (
          <div role="alert" className="personal-error">
            {error}
          </div>
        )}
      </div>
    </details>
  );
}
