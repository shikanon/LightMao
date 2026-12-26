import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight, Plus, Shield, Users, UserRound, X } from 'lucide-react';
import type { BrowserProfile } from '../desktop';
import { patch } from '../api';
import { useWorkspace } from '../context';

const shared = { id: 'shared', name: '共享', userAgent: '' };
const isolated = { id: 'isolated', name: '隔离', userAgent: '' };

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
      return list
        .filter((p) => p.id && p.id !== isolated.id)
        .map((p) => (p.id === shared.id ? { ...p, name: shared.name } : p));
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
  const mode = w.session?.browserMode;
  const agentKey = 'lightmao.browser.isolated.ua.' + scope;
  const [dialog, setDialog] = useState<{
    scope: string;
    current?: BrowserProfile;
    open?: (profile?: BrowserProfile) => void;
  }>();
  let saved = shared.id;
  let userAgent = '';
  try {
    saved = localStorage.getItem(selectionKey) ?? shared.id;
    userAgent = localStorage.getItem(agentKey) ?? '';
  } catch {}
  // The old empty selection meant the user explicitly avoided a shared login.
  const privateProfile = { ...isolated, userAgent };
  const sharedProfile = profiles.find((p) => p.id === saved) ?? profiles[0];
  const selected =
    mode === 'isolated' || (mode === undefined && saved === '') ? privateProfile : sharedProfile;
  useLayoutEffect(() => {
    const api = window.lightmaoDesktop?.browserPanel;
    if (!project || !session || !api) return;
    const token = crypto.randomUUID();
    void api
      .command('profile-select', token, { owner, project, session, profile: selected })
      .catch(() => w.notify('无法连接浏览器档案，请重新选择档案。'));
    return () => {
      void api.command('profile-select', token, null);
    };
  }, [scope, selected.id, selected.name, selected.userAgent]);

  function manage(current?: BrowserProfile, open?: (profile?: BrowserProfile) => void) {
    setDialog({ scope, current: open ? current : selected, open });
  }
  return {
    selected,
    newIsolated: () => w.newSession(project, undefined, 'isolated'),
    creating: w.creatingSession,
    manage,
    dialog: dialog?.scope === scope && (
      <ProfileDialog
        profiles={profiles}
        privateProfile={privateProfile}
        sharedProfile={sharedProfile}
        active={dialog.current?.id ?? selected.id}
        close={() => setDialog(undefined)}
        save={async (profile, remove) => {
          const item = {
            ...profile,
            name: profile.name.trim(),
            userAgent: profile.userAgent.trim(),
          };
          const isPrivate = item.id === isolated.id;
          const others = profiles.filter((p) => p.id !== item.id);
          if (remove) {
            await window.lightmaoDesktop!.browserPanel!.command(
              'profile-clear',
              crypto.randomUUID(),
              { owner, project, session, profile },
            );
            if (isPrivate) localStorage.removeItem(agentKey);
            else {
              const list = item.id === shared.id ? [shared, ...others] : others;
              localStorage.setItem(key, JSON.stringify(list));
              if (selected.id === item.id) localStorage.removeItem(selectionKey);
            }
          } else {
            if (
              !item.name ||
              others.some((p) => p.name === item.name) ||
              (!isPrivate && item.name === isolated.name) ||
              (item.name === '默认档案' &&
                !profiles.some((p) => p.id === item.id && p.name === item.name))
            )
              throw Error('请填写不重复的档案名称。');
            if (!/^[ -~]{0,512}$/.test(item.userAgent))
              throw Error('User-Agent 请使用可打印的英文字符，最多 512 个字符。');
            const browserMode = isPrivate ? 'isolated' : 'shared';
            const changeMode = session && mode !== browserMode;
            if (changeMode) await patch('/local/sessions/' + session, { browserMode });
            if (isPrivate) localStorage.setItem(agentKey, item.userAgent);
            else {
              const list = profiles.some((p) => p.id === item.id)
                ? profiles.map((p) => (p.id === item.id ? item : p))
                : [...profiles, item];
              localStorage.setItem(key, JSON.stringify(list));
              localStorage.setItem(selectionKey, item.id);
            }
            if (changeMode) await w.refresh();
            if (
              dialog.open &&
              (dialog.current?.id !== item.id || dialog.current?.userAgent !== item.userAgent)
            )
              dialog.open(item);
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
  privateProfile,
  sharedProfile,
  active,
  close,
  save,
  hasPage,
}: {
  profiles: BrowserProfile[];
  privateProfile: BrowserProfile;
  sharedProfile: BrowserProfile;
  active: string;
  close: () => void;
  save: (item: BrowserProfile, remove: boolean) => Promise<void>;
  hasPage: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [isPrivate, setPrivate] = useState(active === isolated.id);
  const [sharedItem, setSharedItem] = useState(
    profiles.find((p) => p.id === active) ?? sharedProfile,
  );
  const [privateItem, setPrivateItem] = useState(privateProfile);
  const [newItem, setNewItem] = useState<BrowserProfile>();
  const item = isPrivate ? privateItem : (newItem ?? sharedItem);
  const setItem = isPrivate ? setPrivateItem : newItem ? setNewItem : setSharedItem;
  const existing = isPrivate ? privateProfile : profiles.find((p) => p.id === item.id);
  const builtin = isPrivate || item.id === shared.id;
  const openLink = hasPage && (item.id !== active || item.userAgent !== existing?.userAgent);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  function resetFeedback() {
    setConfirm(false);
    setError('');
  }
  async function submit(remove = false) {
    setBusy(true);
    try {
      await save(remove && existing ? existing : item, remove);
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
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && !confirm) void submit();
        }}
      >
        <div className="profile-modes" role="group" aria-label="登录状态使用范围">
          {[shared, isolated].map(({ id, name }) => {
            const restricted = id === isolated.id;
            const Icon = restricted ? Shield : Users;
            return (
              <button
                key={id}
                type="button"
                disabled={busy}
                aria-pressed={isPrivate === restricted}
                onClick={() => {
                  setPrivate(restricted);
                  resetFeedback();
                }}
              >
                <Icon size={16} />
                {name}
              </button>
            );
          })}
        </div>
        <p>
          {isPrivate
            ? '仅允许 Agent 在当前会话使用登录状态。其他会话互不影响。'
            : '允许 Agent 在所有选用同一档案的会话中使用登录状态。'}
        </p>
        {!isPrivate && (
          <section className="shared-profiles" aria-label="共享档案">
            <div className="shared-profile-heading">
              <strong>{newItem ? '新建共享档案' : '共享档案'}</strong>
              <button
                type="button"
                disabled={busy}
                aria-label={newItem ? '取消新建' : '新建共享档案'}
                onClick={() => {
                  setNewItem(
                    newItem ? undefined : { id: crypto.randomUUID(), name: '', userAgent: '' },
                  );
                  resetFeedback();
                }}
              >
                {newItem ? (
                  '取消'
                ) : (
                  <>
                    <Plus size={14} />
                    新建
                  </>
                )}
              </button>
            </div>
            {newItem ? (
              <input
                className="input"
                aria-label="档案名称"
                required
                autoFocus
                maxLength={32}
                placeholder="输入档案名称"
                value={newItem.name}
                onChange={(e) => setNewItem({ ...newItem, name: e.target.value })}
              />
            ) : (
              <div className="shared-profile-list">
                {profiles.map((p) => (
                  <button
                    type="button"
                    key={p.id}
                    disabled={busy}
                    aria-pressed={p.id === sharedItem.id}
                    onClick={() => {
                      if (p.id !== sharedItem.id) setSharedItem(p);
                      resetFeedback();
                    }}
                  >
                    <UserRound size={15} />
                    <span>{p.id === shared.id ? '默认档案' : p.name}</span>
                    {p.id === sharedItem.id && <Check size={15} />}
                  </button>
                ))}
              </div>
            )}
          </section>
        )}
        <details
          className="profile-advanced"
          key={item.id}
          onToggle={(e) => {
            if (!e.currentTarget.open) setConfirm(false);
          }}
        >
          <summary>
            <ChevronRight size={14} />
            高级设置
          </summary>
          {!builtin && existing && (
            <label>
              档案名称
              <input
                className="input"
                required
                maxLength={32}
                value={item.name}
                onChange={(e) => setSharedItem({ ...item, name: e.target.value })}
              />
            </label>
          )}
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
          {existing &&
            (confirm ? (
              <div className="profile-confirm">
                <p>
                  {isPrivate
                    ? '将清除当前会话的隔离登录状态和网站数据'
                    : '将清除此档案在所有会话的本机登录状态和网站数据'}
                  {!builtin ? '并删除档案' : ''}。此操作无法撤销。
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
                {builtin ? '清除网站数据' : '删除档案'}
              </button>
            ))}
        </details>
        {error && <p role="alert">{error}</p>}
        <footer>
          <small>已有手动标签保留原档案</small>
          <button className="primary" type="submit" disabled={busy || confirm}>
            {!isPrivate && newItem
              ? hasPage
                ? '新建并打开原链接'
                : '新建并使用'
              : openLink
                ? '用此档案打开原链接'
                : '应用到本会话'}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
