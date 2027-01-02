import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, Smartphone } from 'lucide-react';
import qrcode from 'qrcode-generator';
import type {
  LocalBootstrap,
  Run,
  SessionPage,
  SessionView,
} from '../../../../packages/shared/types';
import { api, post, currentAuthUser } from '../api';
import { copyText } from '../clipboard';
import type { PhoneStatus } from '../desktop';
import { PhoneUploads } from './phone-uploads';
import { cardPhone, cardAssistantCommand } from './card-phone';
import { cardName } from '../../../../packages/shared/card';
import { PhoneFiles } from './phone-files';
import { SettingHelp } from './SettingHelp';
import { browserPreference, browserPreferenceKey } from './browser-routing';

type RunView = Run & { decision?: { id: string; question: string; options: string[] } };

function id(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_:-]{1,128}$/.test(value))
    throw Error('无效的编号');
  return value;
}

// Only typed operations and projections cross the bridge. The renderer retains
// desktop authentication and uses the normal local Agent transport.
async function command(input: unknown, changed: () => void, previews: PhoneFiles, uploads: PhoneUploads, name: string) {
  const q = input as Record<string, unknown>;
  switch (q?.action) {
    case 'cardAssistant':
    case 'cardAssistantQuery':
      return cardAssistantCommand(q, post);
    case 'cardAttach':
    case 'cardCommand':
    case 'cardQuery':
    case 'cardDetach':
      return cardPhone(q, post);
    case 'voiceTicket': {
      const ticket = await post<{ ticket: string }>('/api/voice/session', {
        mode: q.mode === 'control' ? 'control' : 'chat',
      });
      return { ticket: ticket.ticket };
    }
    case 'upload':
      return uploads.append(id(q.session), q);
    case 'projects': {
      const local = await api<LocalBootstrap>('/local/bootstrap');
      return {
        mobileMedia: true,
        cardBridge: 1,
        cardName: cardName(name),
        projects: local.projects
          .filter((p) => p.status !== 'archived' && p.access !== 'revoked')
          .map(({ id, name }) => ({ id, name })),
      };
    }
    case 'sessions': {
      const params = new URLSearchParams({
        projectId: id(q.project),
        limit: '50',
      });
      if (typeof q.cursor === 'string' && q.cursor) params.set('cursor', q.cursor);
      const page = await api<SessionPage>('/local/sessions?' + params);
      return {
        sessions: page.items.map(({ id, title, status, preview }) => ({
          id,
          title,
          status,
          preview: preview?.slice(0, 120),
        })),
        cursor: page.nextCursor || '',
      };
    }
    case 'create': {
      const session = await post<SessionView>('/local/sessions', {
        projectId: id(q.project),
      });
      changed();
      return { id: session.id };
    }
    case 'preview': {
      const session = await api<SessionView>('/local/sessions/' + id(q.session));
      return previews.preview(session, q);
    }
    case 'view': {
      const session = await api<SessionView>('/local/sessions/' + id(q.session));
      const files = q.files === '1' ? await previews.list(session).catch(() => undefined) : undefined;
      const last = session.messages.at(-1);
      const runId = session.activeRunId || (session.status === 'failed' ? last?.runId : undefined);
      const run = runId ? await api<RunView>('/local/runs/' + id(runId)) : undefined;
      const decision = session.activeRunId ? run?.decision ?? null : null;
      // Older Android clients only render progress and have no choice controls.
      const progress = decision && q.decisions !== '1'
        ? ['等待你选择，请在电脑上回答或更新手机版。', decision.question, ...decision.options].join('\n')
        : run?.text?.slice(-12000);
      return {
        mobileMedia: true,
        ...(q.cardCtx !== undefined && await cardPhone(q, post).catch(() => ({ card: null }))),
        title: session.title,
        status: session.status,
        run: session.activeRunId || '',
        progress: session.activeRunId ? progress : '',
        decision,
        tools: run?.toolCount || 0,
        failure: run?.error?.slice(0, 500),
        older: session.messages.length > 50,
        messages: session.messages.slice(-50).map(({ id, role, text, assetIds, referenceIds }) => ({
          ...(role === 'user' && { attachments: (assetIds?.length || 0) + (referenceIds?.length || 0) }),
          ...(files?.has(id) && { id, files: files.get(id) }),
          role,
          text: text.length > 16000 ? text.slice(0, 16000) + '…（完整内容见电脑）' : text,
        })),
      };
    }
    case 'send': {
      if (typeof q.prompt !== 'string' || !q.prompt.trim() || q.prompt.length > 16000)
        throw Error('请输入 1 至 16000 字');
      const owner = currentAuthUser();
      const path = '/local/sessions/' + id(q.session);
      const session = await api<SessionView>(path);
      if (!owner || owner !== currentAuthUser()) throw Error('请重新配对');
      const assetIds = q.upload === undefined ? undefined : await uploads.stage(session, q.upload, owner);
      if (owner !== currentAuthUser()) throw Error('请重新配对');
      const run = await post<Run>(path + '/runs', {
        ...(assetIds && { assetIds }),
        mode: 'ark',
        prompt: q.prompt,
        browserPreference: browserPreference(browserPreferenceKey(
          owner, session.browserMode === 'isolated' ? session.id : undefined,
        )),
      });
      changed();
      return { run: run.id };
    }
    case 'decision': {
      const run = id(q.run);
      const choiceId = id(q.id);
      const session = await api<SessionView>('/local/sessions/' + id(q.session));
      if (session.activeRunId !== run) throw Error('本次选择已失效，请刷新会话');
      // Android sends string fields. Forward only a single, validated answer.
      const index = typeof q.index === 'string' && /^[0-3]$/.test(q.index) ? Number(q.index) : q.index;
      const customText = typeof q.customText === 'string' ? q.customText.trim() : '';
      let answer;
      if (q.customText === undefined && typeof index === 'number' && Number.isInteger(index) && index >= 0 && index <= 3)
        answer = { id: choiceId, index };
      else if (q.index === undefined && customText && customText.length <= 4000)
        answer = { id: choiceId, customText };
      else throw Error('请选择一项或填写其他回答');
      await post('/local/runs/' + run + '/decision', answer);
      changed();
      return { ok: true };
    }
    case 'stop':
      await post('/local/runs/' + id(q.run) + '/stop');
      changed();
      return { ok: true };
    default:
      throw Error('不支持的操作');
  }
}

export function usePhoneRemote(owner: string | undefined, refresh: () => Promise<void>, name = '') {
  const displayName = useRef({owner,name});
  displayName.current = {owner,name};
  useEffect(() => {
    const desktop = window.lightmaoDesktop;
    if (!owner || !desktop?.onPhoneCommand) return;
    const stop = () => void desktop.phone?.('stop');
    const previews = new PhoneFiles();
    const uploads = new PhoneUploads();
    const closeAssistant = desktop.onPhoneAssistantClosed?.((route) => {
      if (owner === currentAuthUser()) void post('/local/personal/card/cancel', {route}).catch(() => {});
    });
    const off = desktop.onPhoneCommand(async (input) => {
      if (owner !== currentAuthUser()) return { error: '请重新配对' };
      try {
        const result = await command(input, () => void refresh().catch(() => {}), previews, uploads,
          displayName.current.owner === owner ? displayName.current.name : '');
        return owner === currentAuthUser() ? result : { error: '请重新配对' };
      } catch (e) {
        return { error: e instanceof Error ? e.message : '请求失败' };
      }
    });
    window.addEventListener('lightmao:auth-cleared', stop);
    return () => {
      off();
      closeAssistant?.();
      uploads.clear();
      stop();
      window.removeEventListener('lightmao:auth-cleared', stop);
    };
  }, [owner, refresh]);
}

function PhoneQr({ code, label }: { code: string; label: string }) {
  const { path, size } = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(code);
    qr.make();
    const n = qr.getModuleCount();
    let path = '';
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++)
        if (qr.isDark(y, x)) path += 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z';
    return { path, size: n + 8 };
  }, [code]);
  return (
    <svg
      width={size * 4}
      height={size * 4}
      role="img"
      aria-label={label}
      viewBox={'0 0 ' + size + ' ' + size}
      shapeRendering="crispEdges"
    >
      <rect width="100%" height="100%" fill="white" />
      <path d={path} fill="black" />
    </svg>
  );
}

function AndroidDownload() {
  const [message, setMessage] = useState('');
  const preview = /^(\d{1,8}\.\d{1,8}\.\d{1,8})\/[a-f0-9]{32}$/.exec(
    window.lightmaoDesktop?.androidPreview ?? '',
  );
  const androidDownload = preview
    ? `https://lightmao.tensorbytes.com/downloads/android/${preview[0]}/LightMao.apk`
    : 'https://lightmao.tensorbytes.com/downloads/android/LightMao.apk';
  return (
    <div className="setting-row android-download">
      <div>
        <p><strong>{preview ? `Android ${preview[1]} 预览版` : 'Android 正式版'}</strong></p>
        <p>用手机相机扫码下载 APK，支持 Android 8.0 及以上版本。</p>
        <p>安装后点击「开启配对」，用轻喵 App 扫码连接。</p>
        <button
          className="text-button"
          onClick={() =>
            void copyText(androidDownload)
              .then(() => setMessage('下载链接已复制'))
              .catch(() => setMessage(androidDownload))
          }
        >
          复制下载链接
        </button>
        {message && <p role="status">{message}</p>}
      </div>
      <PhoneQr code={androidDownload} label="安卓安装包下载二维码" />
    </div>
  );
}

export function AndroidDownloadSettings() {
  return (
    <details className="settings-disclosure">
      <summary>
        <Download size={17} />
        下载 Android 版
      </summary>
      <AndroidDownload />
    </details>
  );
}

export function PhoneRemote({ onActiveChange }: { onActiveChange: (active: boolean) => void }) {
  const [state, setState] = useState<PhoneStatus>({ addresses: [] });
  const [host, setHost] = useState('internet');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const phone = window.lightmaoDesktop!.phone!;
  useEffect(() => {
    onActiveChange(!!state.address);
  }, [state.address, onActiveChange]);
  useEffect(() => {
    if (busy) return;
    let active = true;
    const check = () =>
      void phone('status')
        .then((s) => {
          if (active) setState(s);
        })
        .catch(() => {});
    check();
    const timer = setInterval(check, 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [busy, phone]);
  async function toggle() {
    setBusy(true);
    setNote('');
    try {
      const owner = currentAuthUser();
      const ticket =
        !state.address && host === 'internet'
          ? (await post<{ ticket: string }>('/api/phone/v2/open')).ticket
          : undefined;
      if (!owner || owner !== currentAuthUser()) return;
      setState(await phone(state.address ? 'stop' : 'start', host, ticket));
    } catch {
      setNote(
        host === 'internet'
          ? '无法连接轻喵中继，请确认已登录正式服务，或选择局域网地址。'
          : '无法开启，请检查本机网络和防火墙。',
      );
    } finally {
      setBusy(false);
    }
  }
  const internet = state.address ? state.internet : host === 'internet';
  const help = [
    '配对手机可查看会话、读取公开昵称并使用电脑的 Agent 权限。',
    internet ? '请保持电脑联网、唤醒并运行轻喵。' : '手机和电脑需连接同一局域网。',
  ];
  if (state.address) {
    if (internet) help.push('任务和回复端到端加密。');
    help.push(state.address + ' · 退出账号或关闭连接即失效，最长 12 小时');
  }
  help.push('请勿分享配对码。');
  return (
    <section className="settings-section">
      <div className={state.paired ? 'setting-row' : 'setting-row setting-stack'}>
        <Smartphone size={18} />
        <div>
          <strong>手机遥控</strong>
          <SettingHelp label="手机遥控说明" text={help.join('\n')} />
          {state.address && (
            <p>
              {state.internet && !state.online
                ? '网络中断，正在重连…'
                : state.paired
                  ? '手机已配对'
                  : '用手机上的轻喵扫码，3 分钟内有效'}
              {state.paired && (state.internet ? ' · 公网' : ' · 局域网')}
            </p>
          )}
          {state.paired && (
            <div>
              <label>
                <input type="checkbox" checked={!!state.cardAssistant}
                  onChange={(e) => void phone(e.target.checked ? 'assistant-on' : 'assistant-off')
                    .then(setState).catch(() => setNote('手机卡片个人助手设置失败'))} />
                允许本次配对的手机通过轻喵卡与个人助手对话
              </label>
              <p>卡片录音由阿里云百炼转写。对话保存在个人助手中，回复会显示在卡上。不会启动项目任务，锁屏或断开配对后关闭。</p>
              {state.cardControl && (
                <>
                  <p>仅测试账号。允许手机下一次共享时开启卡片停止，60 秒内有效。</p>
                  <button className="button secondary small-button" disabled={state.cardGrant}
                    onClick={() => void phone('card-grant').then(setState).catch(() => setNote('无法授权'))}>
                    {state.cardGrant ? '等待手机共享' : '授权下一次卡片共享'}
                  </button>
                </>
              )}
              <button className="button secondary small-button"
                onClick={() => void phone('card-revoke').then((next) => { setState(next); setNote('已撤销手机卡片工作共享'); }).catch(() => setNote('撤销未确认'))}>
                撤销手机卡片工作共享
              </button>
            </div>
          )}
          {state.code && <p>请勿分享配对码。</p>}
          {state.code && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <PhoneQr code={state.code} label="手机配对二维码" />
              <button
                className="text-button"
                onClick={() =>
                  void copyText(state.code!)
                    .then(() => setNote('配对码已复制'))
                    .catch(() => setNote('复制失败'))
                }
              >
                复制配对码
              </button>
            </div>
          )}
          {note && <p role="status">{note}</p>}
        </div>
        {!state.address && (
          <select aria-label="电脑网络地址" value={host} onChange={(e) => setHost(e.target.value)}>
            <option value="internet">公网 · 手机流量或 Wi-Fi</option>
            {state.addresses.map((ip) => (
              <option key={ip} value={ip}>
                {ip === '127.0.0.1' ? 'USB 调试 · ' + ip : '局域网 · ' + ip}
              </option>
            ))}
          </select>
        )}
        <button
          className="button secondary small-button"
          disabled={busy || !state.addresses.length}
          onClick={toggle}
        >
          {state.address ? '关闭连接' : '开启配对'}
        </button>
      </div>
    </section>
  );
}
