import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Plus, Shield, Users, UserRound, X } from 'lucide-react';
import type { BrowserProfile } from '../desktop';
import { useWorkspace } from '../context';

const shared = { id: 'shared', name: '共享', userAgent: '' };
const temporary = { id: '', name: '临时', userAgent: '' };

function readProfiles(key: string): BrowserProfile[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (
      Array.isArray(list) &&
      list[0]?.id === shared.id &&
      list.every(
        (p) =>
          p &&
          typeof p.name === 'string' &&
          typeof p.userAgent === 'string' &&
          typeof p.id === 'string',
      )
    )
      return list;
  } catch {}
  return [shared];
}

export function useBrowserProfiles(owner: string, project?: string, session?: string) {
  const w = useWorkspace();
  const key = 'lightmao.browser.profiles.' + owner;
  const scope = JSON.stringify([owner, project, session]);
  const selectionKey = 'lightmao.browser.selected.' + scope;
  const [version, refresh] = useState(0);
  const profiles = useMemo(() => readProfiles(key), [key, version]);
  const [grant, setGrant] = useState('');
  const [dialog, setDialog] = useState<{
    scope: string;
    current?: BrowserProfile;
    open?: (profile?: BrowserProfile) => void;
  }>();
  let selected: BrowserProfile | undefined;
  try {
    // A missing preference uses the shared profile. An empty ID explicitly selects temporary tabs.
    const id = localStorage.getItem(selectionKey) ?? shared.id;
    selected = profiles.find((p) => p.id === id);
  } catch {}
  const authorized = !!selected && !!session && grant === scope + selected.id;
  useLayoutEffect(() => {
    const api = window.lightmaoDesktop?.browserPanel;
    if (!authorized || !api) return;
    const token = crypto.randomUUID();
    void api
      .command('profile-grant', token, { owner, project, session, profile: selected })
      .catch(() => {
        setGrant('');
        w.notify('无法授权浏览器档案，Agent 将使用临时标签。');
      });
    return () => {
      void api.command('profile-grant', token, null);
    };
  }, [authorized, scope, selected?.id, selected?.userAgent]);

  function manage(current?: BrowserProfile, open?: (profile?: BrowserProfile) => void) {
    setDialog({ scope, current: open ? current : selected, open });
  }
  return {
    selected,
    authorized,
    manage,
    dialog: dialog?.scope === scope && (
      <ProfileDialog
        profiles={profiles}
        active={dialog.current?.id ?? ''}
        authorized={authorized ? selected?.id : undefined}
        canGrant={!!session}
        close={() => setDialog(undefined)}
        save={async (profile, allow, remove) => {
          const name = profile.name.trim(),
            userAgent = profile.userAgent.trim();
          const item = { ...profile, name, userAgent };
          const others = profiles.filter((p) => p.id !== item.id);
          if (remove) {
            await window.lightmaoDesktop!.browserPanel!.command(
              'profile-clear',
              crypto.randomUUID(),
              { owner, profile },
            );
            const list = item.id === shared.id ? [shared, ...others] : others;
            localStorage.setItem(key, JSON.stringify(list));
            if (selected?.id === item.id) {
              setGrant('');
              localStorage.removeItem(selectionKey);
            }
          } else {
            if (
              !name ||
              others.some((p) => p.name === name) ||
              (item.id && name === temporary.name)
            )
              throw Error('请填写不重复的档案名称。');
            if (!/^[ -~]{0,512}$/.test(userAgent))
              throw Error('User-Agent 请使用可打印的英文字符，最多 512 个字符。');
            if (item.id) {
              const list = profiles.some((p) => p.id === item.id)
                ? profiles.map((p) => (p.id === item.id ? item : p))
                : [...profiles, item];
              localStorage.setItem(key, JSON.stringify(list));
            }
            localStorage.setItem(selectionKey, item.id);
            setGrant(allow && item.id ? scope + item.id : '');
            if (
              dialog.open &&
              (dialog.current?.id !== item.id || dialog.current?.userAgent !== userAgent)
            )
              dialog.open(item.id ? item : undefined);
          }
          refresh((v) => v + 1);
          setDialog(undefined);
        }}
        hasPage={!!dialog.open}
      />
    ),
  };
}

function ProfileDialog({
  profiles,
  active,
  authorized,
  close,
  save,
  canGrant,
  hasPage,
}: {
  profiles: BrowserProfile[];
  active: string;
  authorized?: string;
  close: () => void;
  save: (item: BrowserProfile, allow: boolean, remove: boolean) => Promise<void>;
  canGrant: boolean;
  hasPage: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [item, setItem] = useState(profiles.find((p) => p.id === active) ?? temporary);
  const [allow, setAllow] = useState(authorized === item.id);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const existing = profiles.find((p) => p.id === item.id);
  useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  function select(p: BrowserProfile) {
    setItem(p);
    setAllow(authorized === p.id);
    setConfirm(false);
    setError('');
  }
  async function submit(remove = false) {
    setBusy(true);
    try {
      await save(remove && existing ? existing : item, allow, remove);
    } catch (e) {
      setError(
        remove
          ? '请先关闭使用此档案的标签，再清除数据。'
          : e instanceof Error
            ? e.message
            : '档案保存失败。',
      );
    } finally {
      setBusy(false);
    }
  }
  return createPortal(
    <dialog className="browser-profiles" aria-label="浏览器档案" ref={ref} onCancel={close}>
      <header>
        <strong>浏览器档案</strong>
        <button className="icon-button" aria-label="关闭档案设置" onClick={close}>
          <X size={17} />
        </button>
      </header>
      <div className="profile-body">
        <nav aria-label="本机档案">
          {[...profiles, temporary].map((p) => {
            const Icon = !p.id ? Shield : p.id === shared.id ? Users : UserRound;
            return (
              <button
                key={p.id}
                disabled={busy}
                aria-pressed={p.id === item.id}
                onClick={() => select(p)}
              >
                <Icon size={16} />
                <span>{p.name}</span>
                {p.id === item.id && <Check size={14} />}
              </button>
            );
          })}
          <button
            disabled={busy}
            aria-pressed={!!item.id && !existing}
            onClick={() => select({ id: crypto.randomUUID(), name: '', userAgent: '' })}
          >
            <Plus size={16} />
            新建档案
          </button>
        </nav>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && !confirm) void submit();
          }}
        >
          {!item.id ? (
            <>
              <strong>临时浏览</strong>
              <p>每个新标签独立登录。关闭后不保留网站数据，Agent 也会单独浏览。</p>
            </>
          ) : (
            <>
              {item.id === shared.id ? (
                <strong>共享档案（默认）</strong>
              ) : (
                <label>
                  档案名称
                  <input
                    className="input"
                    autoFocus
                    required
                    maxLength={32}
                    placeholder="例如，工作账号"
                    value={item.name}
                    onChange={(e) => setItem({ ...item, name: e.target.value })}
                  />
                </label>
              )}
              <p>同一档案的标签共享登录状态，不同档案相互隔离。数据只保存在本机当前账号下。</p>
              <label>
                User-Agent
                <input
                  className="input"
                  maxLength={512}
                  placeholder="跟随当前浏览器"
                  value={item.userAgent}
                  onChange={(e) => setItem({ ...item, userAgent: e.target.value })}
                />
              </label>
              <details>
                <summary>查看默认 User-Agent</summary>
                <small>{navigator.userAgent}</small>
              </details>
              {canGrant && (
                <label className="profile-access">
                  <input
                    type="checkbox"
                    checked={allow}
                    onChange={(e) => setAllow(e.target.checked)}
                  />
                  允许 Agent 在当前会话使用此档案的登录状态
                </label>
              )}
              {existing &&
                (confirm ? (
                  <div className="profile-confirm">
                    <p>
                      将清除该档案的本机登录状态和网站数据
                      {item.id !== shared.id ? '并删除档案' : ''}。此操作无法撤销。
                    </p>
                    <button type="button" disabled={busy} onClick={() => void submit(true)}>
                      确认清除
                    </button>
                    <button type="button" onClick={() => setConfirm(false)}>
                      取消
                    </button>
                  </div>
                ) : (
                  <button type="button" className="profile-clear" onClick={() => setConfirm(true)}>
                    {item.id === shared.id ? '清除网站数据' : '删除档案'}
                  </button>
                ))}
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <footer>
            <small>已有标签保留原档案</small>
            <button className="primary" type="submit" disabled={busy || confirm}>
              {hasPage &&
              (item.id !== active || (item.userAgent !== existing?.userAgent && item.id))
                ? '用此档案打开原链接'
                : '应用到本会话'}
            </button>
          </footer>
        </form>
      </div>
    </dialog>,
    document.body,
  );
}
