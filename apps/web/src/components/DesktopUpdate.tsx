import { useEffect, useState } from 'react';
import { ArrowUpCircle, CheckCircle2, FolderOpen, RotateCw } from 'lucide-react';
import { version } from '../../../../package.json';
import {
  newerVersion,
  validReleaseUrl,
  type Releases,
} from '../../../../packages/shared/publications';
import { usePublication } from '../usePublication';
import { useWorkspace } from '../context';
import type { UpdateState } from '../desktop';

export function DesktopUpdate() {
  const w = useWorkspace();
  const desktop = window.lightmaoDesktop;
  const [state, setState] = useState<UpdateState>({ phase: 'idle' });
  const { data } = usePublication<Releases>(
    '/api/desktop-releases',
    !!desktop?.target && !!w.cloud.features?.publications,
    5 * 60_000,
  );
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
  const release = data?.items.find((r) => r.target === desktop?.target);
  const available =
    release &&
    newerVersion(release.version, version) &&
    validReleaseUrl(release.url, release.version);
  const phase = state.phase;
  if (!desktop?.startUpdate || (!available && (phase === 'idle' || phase === 'failed')))
    return null;
  const labels = {
    idle: '发现新版本',
    check: '准备下载',
    download: '下载中',
    verify: '正在校验',
    install: '安装中',
    installed: '已安装，重启生效',
    ready: '已下载，打开目录',
    failed: '下载失败，重试',
  };
  const busy = ['check', 'download', 'verify', 'install'].includes(phase);
  const percent = state.phase === 'download' ? state.percent : undefined;
  return (
    <button
      type="button"
      className="nav-item desktop-update"
      title={
        state.phase === 'failed'
          ? state.message
          : phase === 'idle'
            ? '下载更新，支持时自动安装'
            : labels[phase]
      }
      disabled={busy || phase === 'installed'}
      onClick={() => {
        if (phase !== 'ready') setState({ phase: 'check' });
        void desktop.startUpdate!(release || { target: '', version: '', url: '' }).catch(() =>
          setState({ phase: 'failed', message: '更新服务暂不可用' }),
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
      <span aria-live="polite">{labels[phase]}</span>
      {percent !== undefined && <small>{percent}%</small>}
      {phase === 'idle' && <i aria-hidden="true" />}
    </button>
  );
}
