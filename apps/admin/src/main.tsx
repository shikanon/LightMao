import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Tooltips } from '../../../packages/ui/Tooltips';
import { ShieldCheck, X } from 'lucide-react';
import type { CloudBootstrap, User } from '../../../packages/shared/types';
import {
  api,
  post,
  currentAuthUser,
  hasToken,
  setToken,
  refreshAccess,
} from '../../../packages/ui/api';
import { AdminContext } from './context';
import Admin from './features/Admin';
import '../../../packages/ui/base.css';
import './admin.css';

function Console() {
  const [cloud, setCloud] = useState<CloudBootstrap>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [toast, notify] = useState('');
  const refresh = async () => {
    const account = await api<CloudBootstrap>('/api/account/bootstrap');
    if (account.user.id === currentAuthUser()) setCloud(account);
  };
  function clear() {
    setToken('');
    setCloud(undefined);
    setError('');
    notify('');
  }
  useEffect(() => {
    const expired = () => {
      clear();
      setError('登录已失效，请重新登录');
    };
    window.addEventListener('lightmao:auth-expired', expired);
    void (async () => {
      if (hasToken() || (await refreshAccess())) await refresh();
    })()
      .catch((e) => setError(e.message))
      .finally(() => setBusy(false));
    return () => window.removeEventListener('lightmao:auth-expired', expired);
  }, []);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => notify(''), 3000);
    return () => clearTimeout(id);
  }, [toast]);
  async function perform(work: () => Promise<unknown>, message: string) {
    setError('');
    try {
      await work();
      notify(message);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  if (!cloud)
    return (
      <main className="console-login">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            const form = new FormData(e.currentTarget);
            setError('');
            setBusy(true);
            try {
              const result = await post<{ token: string; user: User }>(
                '/api/auth/login',
                Object.fromEntries(form),
              );
              setToken(result.token, result.user.id);
              await refresh();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <ShieldCheck size={32} />
          <h1>LightMao 管理控制台</h1>
          <p>仅限超级管理员登录</p>
          <label>
            邮箱
            <input type="email" required name="email" autoComplete="username" />
          </label>
          <label>
            密码
            <input type="password" required name="password" autoComplete="current-password" />
          </label>
          {error && (
            <p className="admin-error" role="alert">
              {error}
            </p>
          )}
          <button className="button primary" disabled={busy}>
            登录
          </button>
        </form>
      </main>
    );
  return (
    <AdminContext.Provider value={{ cloud, notify, perform, refresh }}>
      <div className="app-shell">
        <header className="admin-topbar">
          <strong>LightMao</strong>
          <span>管理控制台</span>
          <div>
            <span>{cloud.user.name}</span>
            <button
              className="button secondary"
              onClick={async () => {
                try {
                  await post('/api/logout');
                  clear();
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            >
              退出登录
            </button>
          </div>
        </header>
        <main className="main-area">
          <Admin key={cloud.user.id} />
        </main>
        {toast && (
          <div className="toast" role="status">
            {toast}
          </div>
        )}
        {error && (
          <div className="error-banner" role="alert">
            {error}
            <button className="icon-button" aria-label="关闭错误提示" onClick={() => setError('')}>
              <X size={16} />
            </button>
          </div>
        )}
      </div>
    </AdminContext.Provider>
  );
}
createRoot(document.getElementById('root')!).render(
  <>
    <Tooltips />
    <Console />
  </>,
);
