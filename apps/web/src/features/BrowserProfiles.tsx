import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight, Plus, Shield, Users, UserRound, X } from 'lucide-react';
import type { BrowserProfile } from '../desktop';
import { patch, post } from '../api';
import { useWorkspace } from '../context';

const shared = { id: 'shared', name: '共享', userAgent: '' };
const isolated = { id: 'isolated', name: '隔离', userAgent: '' };
const defaultLabel = '默认档案';

function checkName(item: BrowserProfile, profiles: BrowserProfile[]) {
  const name = item.name.trim();
  if (item.id === isolated.id || item.id === shared.id) return;
  if (!name) return { message: '请输入档案名称' };
  if (profiles.some((p) => p.id === item.id && p.name === name)) return;
  if (name === isolated.name || name === shared.name)
    return { message: '这是模式名称，请换个名字' };
  const duplicate = profiles.find(
    (p) => p.id !== item.id && (p.name === name || (p.id === shared.id && name === defaultLabel)),
  );
  if (duplicate) return { message: '名称已使用', duplicate };
}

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

// Bind a newly created trial to the same named profile without copying cookies,
// page data or a profile identifier into the saved skill.
export function seedBrowserProfile(owner: string, project: string, session: string, id: string) {
  if (id === shared.id) return;
  if (!readProfiles('lightmao.browser.profiles.' + owner).some(p => p.id === id))
    throw Error('原浏览器档案不可用，请重新选择档案。');
  localStorage.setItem('lightmao.browser.selected.' + JSON.stringify([owner, project, session]), id);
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
    void post('/local/browser-preference', { project, session, profile: selected })
      .catch(() => w.notify('未能同步浏览器档案，后台任务可能无法接回该档案。'));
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
    dialog: (tabs: { profile?: BrowserProfile; target?: unknown }[]) =>
      dialog?.scope === scope && (
        <ProfileDialog
          manualTabs={tabs.filter((tab) => !tab.target && tab.profile)}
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
              const invalid = checkName(item, profiles);
              if (invalid) throw Error(invalid.message);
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
  manualTabs,
  profiles,
  privateProfile,
  sharedProfile,
  active,
  close,
  save,
  hasPage,
}: {
  manualTabs: { profile?: BrowserProfile }[];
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
  const nameHint = useId();
  const [nameEdited, setNameEdited] = useState(false);
  const invalid = checkName(item, profiles);
  const nameError = (nameEdited || item.name) && invalid;
  const duplicate = invalid?.duplicate;
  const focusSelected = useRef(false);
  const selectedButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (focusSelected.current) {
      focusSelected.current = false;
      selectedButton.current?.focus();
    }
  }, [sharedItem, newItem]);
  const otherTabs = manualTabs.some(({ profile }) => profile && profile.id !== item.id);
  useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  function resetFeedback() {
    setConfirm(false);
    setError('');
    setNameEdited(false);
  }
  const nameField = (
    <>
      <input
        className="input"
        aria-label="档案名称"
        aria-invalid={!!nameError}
        aria-describedby={nameError ? nameHint : undefined}
        required
        autoFocus={!existing}
        maxLength={32}
        placeholder="输入档案名称"
        value={item.name}
        onChange={(e) => {
          setNameEdited(true);
          setError('');
          setItem({ ...item, name: e.target.value });
        }}
      />
      {nameError && (
        <div className="profile-name-error">
          <span role="alert" id={nameHint}>
            {nameError.message}
          </span>
          {duplicate && (
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setNewItem(undefined);
                focusSelected.current = true;
                setSharedItem(duplicate);
                resetFeedback();
              }}
            >
              选择已有档案
            </button>
          )}
        </div>
      )}
    </>
  );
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
          if (!busy && !confirm && !invalid) void submit();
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
            ? '仅允许 Agent 在当前会话使用登录状态。'
            : 'Agent 可在使用同一档案的会话间共享登录状态。'}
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
              nameField
            ) : (
              <div className="shared-profile-list">
                {profiles.map((p) => (
                  <button
                    type="button"
                    key={p.id}
                    disabled={busy}
                    ref={p.id === sharedItem.id ? selectedButton : undefined}
                    aria-pressed={p.id === sharedItem.id}
                    onClick={() => {
                      if (p.id !== sharedItem.id) setSharedItem(p);
                      resetFeedback();
                    }}
                  >
                    <UserRound size={15} />
                    <span>{p.id === shared.id ? defaultLabel : p.name}</span>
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
            高级设置{existing && nameError ? ' · 请修改档案名称' : ''}
          </summary>
          {!builtin && existing && <div>档案名称{nameField}</div>}
          <label>
            User-Agent
            <input
              className="input"
              maxLength={512}
              placeholder="跟随当前浏览器"
              value={item.userAgent}
              onChange={(e) => {
                setError('');
                setItem({ ...item, userAgent: e.target.value });
              }}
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
          {otherTabs && <small>已手动打开的标签保留原档案</small>}
          <button className="primary" type="submit" disabled={busy || confirm || !!invalid}>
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
