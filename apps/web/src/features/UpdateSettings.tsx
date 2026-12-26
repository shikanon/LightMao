import { useEffect, useState } from 'react';
import { version } from '../../../../package.json';
import { newerVersion } from '../../../../packages/shared/publications';
import { useUpdateState } from '../components/DesktopUpdate';
import { useWorkspace } from '../context';
import { sessionRunning } from './session-notifications';

export function UpdateSettings() {
  const desktop = window.lightmaoDesktop!;
  const workspace = useWorkspace();
  const [state] = useUpdateState();
  const [info, setInfo] = useState({ current: version, installed: version, automatic: false });
  const [manualVersion, setManualVersion] = useState('');
  const latest = state.latest || manualVersion;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void desktop.updateInfo!()
      .then(setInfo)
      .catch(() => setError('无法读取客户端版本，请重试。'));
  }, [desktop]);

  const available = !!latest && newerVersion(latest, info.current);
  const canPrepare = available && (state.phase === 'idle' || state.phase === 'failed');
  const waiting = state.phase === 'hot' && workspace.local.sessions.some(sessionRunning);
  const active = ['check', 'download', 'verify', 'install'].includes(state.phase);
  const labels = {
    check: '正在准备更新…',
    download: state.phase === 'download' ? `正在下载 ${state.percent}%` : '',
    verify: '正在校验更新包…',
    install: '正在准备安装…',
    ready: '更新包已下载，请打开目录完成安装。',
    installed: '已准备好更新，请从文件菜单退出轻喵后重新打开。',
    hot: waiting ? '界面更新已就绪，请等待任务完成。' : '界面更新已就绪。',
    failed: state.phase === 'failed' ? state.message : '',
    idle: !latest
      ? ''
      : available
        ? '发现新版本'
        : info.current === latest
          ? '已是最新版本'
          : '当前版本高于官网版本',
  };
  const action =
    state.phase === 'hot'
      ? '应用界面更新'
      : state.phase === 'ready'
        ? '打开目录'
        : canPrepare
          ? info.automatic
            ? '下载更新'
            : '前往官网'
          : '检查更新';

  async function run() {
    setError('');
    setBusy(true);
    try {
      if (state.phase === 'hot' || state.phase === 'ready') {
        if (
          state.phase === 'hot' &&
          !window.confirm(`刷新界面至 v${state.version}？请先保存未提交的内容。`)
        )
          return;
        await desktop.startUpdate!({ target: '', version: '', url: '' });
      } else if (canPrepare) {
        setManualVersion('');
        await desktop.prepareUpdate!();
      } else {
        setManualVersion('');
        setInfo(await desktop.updateInfo!());
        setManualVersion(await desktop.checkForUpdates!());
      }
    } catch {
      setError('无法完成更新操作，请检查网络后重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="general-update" aria-label="版本与更新">
      <div>
        <span>当前版本 v{info.current}</span>
        {latest && <span> · 官网最新 v{latest}</span>}
        {info.current !== info.installed && <p>桌面程序 v{info.installed}</p>}
        {state.checkedAt && (
          <p>上次成功检查 {new Date(state.checkedAt).toLocaleString('zh-CN', {
            month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
          })}</p>
        )}
        <p role="status">
          {error ||
            (busy && !active
              ? '正在连接官网…'
              : state.phase === 'failed' && manualVersion && !state.checkedAt
                ? labels.idle
                : labels[state.phase])}
        </p>
      </div>
      {state.phase !== 'installed' && (
        <button
          className="button secondary small-button"
          disabled={busy || active || waiting}
          onClick={run}
        >
          {busy || active ? '请稍候…' : action}
        </button>
      )}
    </section>
  );
}
