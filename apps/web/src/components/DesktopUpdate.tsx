import { useEffect, useRef, useState } from 'react';
import { ArrowUpCircle, CheckCircle2, FolderOpen, RotateCw } from 'lucide-react';
import { version } from '../../../../package.json';
import {
  newerVersion,
  validReleaseUrl,
  type Releases,
} from '../../../../packages/shared/publications';
import { usePublication } from '../usePublication';
import { useWorkspace } from '../context';
import { sessionRunning } from '../features/session-notifications';
import type { UpdateState } from '../desktop';

export function useUpdateState() {
  const desktop = window.lightmaoDesktop;
  const [state, setState] = useState<UpdateState>({ phase: 'idle' });
  useEffect(() => {
    if (!desktop?.onUpdateProgress) return;
    let observed = false;
    const off = desktop.onUpdateProgress((next) => {
      observed = true;
      setState(next);
    });
    void desktop
      .updateState?.()
      .then((next) => {
        if (!observed) setState(next);
      })
      .catch(() => {});
    return () => {
      observed = true;
      off();
    };
  }, [desktop]);
  return [state, setState] as const;
}

// Keep the notice mounted even when settings replaces the workspace sidebar.
export function UpdateNotice() {
  const { notify } = useWorkspace();
  const [state] = useUpdateState();
  const announced = useRef('');
  const next = state.latest || state.version;
  useEffect(() => {
    if (!next || !newerVersion(next, version) || announced.current === next) return;
    const announce = () => {
      if (document.hidden || announced.current === next) return;
      announced.current = next;
      notify(`发现新版本 v${next}，可在设置 → 常规查看更新`);
    };
    if (!document.hidden) return announce();
    document.addEventListener('visibilitychange', announce);
    return () => document.removeEventListener('visibilitychange', announce);
  }, [next, notify]);
  return null;
}

export function DesktopUpdate() {
  const w = useWorkspace();
  const desktop = window.lightmaoDesktop;
  const [state, setState] = useUpdateState();
  const { data } = usePublication<Releases>(
    '/api/desktop-releases',
    !!desktop?.target && !!w.cloud.features?.publications,
    5 * 60_000,
  );
  const release = data?.items.find((r) => r.target === desktop?.target);
  const published =
    release &&
    newerVersion(release.version, version) &&
    validReleaseUrl(release.url, release.version);
  const phase = state.phase;
  const siteVersion = state.latest && newerVersion(state.latest, version) ? state.latest : undefined;
  const next = state.version || siteVersion || (published ? release.version : undefined);
  if (!desktop?.startUpdate || (!next && phase === 'idle'))
    return null;
  const labels = {
    idle: '发现新版本',
    check: '准备下载',
    download: '下载中',
    verify: '正在校验',
    install: '安装中',
    installed: '已安装，重启生效',
    ready: '已下载，打开目录',
    hot: '应用界面更新',
    failed: '更新失败，重试',
  };
  const waiting = phase === 'hot' && w.local.sessions.some(sessionRunning);
  const busy = ['check', 'download', 'verify', 'install'].includes(phase);
  const percent = state.phase === 'download' ? state.percent : undefined;
  return (
    <button
      type="button"
      className="nav-item desktop-update"
      data-tooltip={
        state.phase === 'hot' ? (waiting ? '有任务正在执行，完成后可更新' : '刷新界面至 ' + state.version + '，无需退出客户端') :
        state.phase === 'failed'
          ? state.message
          : phase === 'idle'
            ? '下载更新，支持时自动安装'
            : labels[phase]
      }
      disabled={busy || phase === 'installed' || waiting}
      onClick={() => {
        if (state.phase === 'hot' && !window.confirm('现在刷新界面至 v' + state.version + '？请先保存未提交的内容。取消后下次启动自动应用。')) return;
        const action = phase === 'idle' && siteVersion && desktop.prepareUpdate
          ? desktop.prepareUpdate()
          : desktop.startUpdate!(release || { target: '', version: '', url: '' });
        void action.catch(() =>
          setState({ ...state, phase: 'failed', message: '更新服务暂不可用' }),
        );
      }}
    >
      {busy ? (
        <svg
          viewBox="0 0 20 20"
          width="18"
          height="18"
          className={'update-ring' + (percent === undefined ? ' spin' : '')}
          role="progressbar"
          aria-label={labels[phase]}
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <circle cx="10" cy="10" r="8" opacity=".18" />
          <circle
            cx="10"
            cy="10"
            r="8"
            pathLength="100"
            strokeDasharray={(percent ?? 32) + ' 100'}
            transform="rotate(-90 10 10)"
          />
        </svg>
      ) : phase === 'installed' ? (
        <CheckCircle2 size={18} />
      ) : phase === 'ready' ? (
        <FolderOpen size={18} />
      ) : phase === 'failed' ? (
        <RotateCw size={18} />
      ) : (
        <ArrowUpCircle size={18} />
      )}
      <span aria-live="polite">
        {waiting ? '任务结束后更新' : labels[phase]}
        {next && <span className="update-version">v{next}</span>}
      </span>
      {percent !== undefined && <small>{percent}%</small>}
      {next && <i aria-hidden="true" />}
    </button>
  );
}
