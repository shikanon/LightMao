import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Accessibility,
  AppWindow,
  ArrowUpRight,
  Folder,
  Mic,
  Monitor,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import type { PrivacyPane, SystemPermissions } from '../desktop';
import type { RunActivity, RunEvent } from '../../../../packages/shared/types';
import { taskPermissionIssue, type PermissionIssue } from './task-permission';
import './system-permissions.css';

const labels = {
  granted: '已允许',
  denied: '未允许',
  restricted: '系统限制',
  'not-determined': '尚未请求',
  unknown: '无法确认',
  high: '管理员权限',
  mismatch: '权限不一致',
  medium: '普通权限',
  low: '权限受限',
  untrusted: '权限受限',
  manual: '按需授权',
};

export function TaskPermissionHelp({ activity, events }: { activity: RunActivity; events: RunEvent[] }) {
  const [open, setOpen] = useState(false);
  const desktop = window.lightmaoDesktop;
  if (!desktop?.systemPermissions) return null;
  const issue = taskPermissionIssue(activity, events, desktop.target);
  if (!issue) return null;
  return (
    <>
      <button type="button" className="button secondary small-button" onClick={() => setOpen(true)}>
        <ShieldCheck size={15} />
        {issue === 'files' ? '查看文件访问指引' : '查看运行权限指引'}
      </button>
      {open && <PermissionDialog close={() => setOpen(false)} issue={issue} />}
    </>
  );
}

function PermissionList({
  result,
  settings,
  quit,
  issue,
}: {
  result: SystemPermissions;
  settings: (pane: PrivacyPane) => void;
  quit: () => void;
  issue?: PermissionIssue;
}) {
  if (result.platform === 'win32') {
    const { main, agent } = result;
    const state =
      main === 'unknown' || agent === 'unknown' ? 'unknown' : main === agent ? main : 'mismatch';
    const inconsistent = state === 'mismatch' || state === 'unknown';
    return (
      <>
        <div className="os-list">
          <div className="os-item">
            <AppWindow size={18} />
            <div>
              <strong>LightMao 运行权限</strong>
            </div>
            <span className="os-state" data-state={state}>
              {labels[state]}
            </span>
          </div>
        </div>
        {inconsistent ? (
          <div role="alert">
            主进程为「{labels[main]}」，本地 Agent 为「{labels[agent]}」。
            {state === 'unknown'
              ? '请等待本地服务启动后重新检查。'
              : '请保存工作，完全退出轻喵后重新启动。若问题持续，请反馈此检查结果。'}
          </div>
        ) : state === 'high' ? (
          <p>本次启动已获得管理员权限。完成管理任务后，建议退出并以普通权限重新启动。</p>
        ) : (
          <details className="os-steps" open={issue === 'elevation'}>
            <summary>如何以管理员身份运行？</summary>
            <ol>
              <li>保存工作并完全退出轻喵，等待托盘图标消失。</li>
              <li>右键点击 LightMao，选择「以管理员身份运行」，确认 Windows 提示即可。</li>
            </ol>
            {result.installed && (
              <button className="button secondary small-button" onClick={quit}>
                定位应用并退出…
              </button>
            )}
          </details>
        )}
      </>
    );
  }
  if (issue && issue !== 'files') return null;
  const rows = (
    [
      ['accessibility', Accessibility, '辅助功能', '读取窗口、点击控件和输入文字'],
      ['screen', Monitor, '录屏与系统录音', '让 Agent 查看其他应用的窗口画面'],
      ['microphone', Mic, '麦克风', '使用语音输入'],
      ['files', Folder, '文件与文件夹', '按目录分别授权。具体目录的授权状态请在系统设置中查看。'],
    ] as const
  )
    .filter(([key]) => !issue || key === 'files')
    .map(([key, Icon, name, desc]) => ({
      key,
      Icon,
      name,
      desc,
      state: key === 'files' ? ('manual' as const) : result[key],
    }));
  const granted = rows.filter(({ state }) => state === 'granted');
  const renderRow = ({ key, Icon, name, desc, state }: (typeof rows)[number]) => {
    const label = '打开' + name + '设置';
    return (
      <div className="os-item" key={key}>
        <Icon size={18} aria-hidden="true" />
        <div>
          <strong>{name}</strong>
          <span className="os-state" data-state={state}>
            {labels[state]}
          </span>
          {state !== 'granted' && <p>{desc}</p>}
        </div>
        <button
          className="button small-button secondary"
          aria-label={label}
          title={label}
          onClick={() => settings(key)}
        >
          {(issue || (state !== 'granted' && key !== 'files')) && '去设置'}
          <ArrowUpRight size={14} aria-hidden="true" />
        </button>
      </div>
    );
  };
  return (
    <>
      <div className="os-list" aria-live="polite">
        {rows.filter(({ state }) => state !== 'granted').map(renderRow)}
      </div>
      {granted.length > 0 && (
        <details>
          <summary>
            已允许 {granted.length} 项 · {granted.map(({ name }) => name).join('、')}
          </summary>
          <div className="os-list">{granted.map(renderRow)}</div>
        </details>
      )}
      <details>
        <summary>系统设置中找不到 LightMao？</summary>
        <p>
          先使用对应功能，再到「隐私与安全性」查找
          LightMao。必要时按系统提示重启。
        </p>
      </details>
    </>
  );
}

export function PermissionDialog({ close, issue }: { close: () => void; issue?: PermissionIssue }) {
  const api = window.lightmaoDesktop!.systemPermissions!;
  const dialog = useRef<HTMLDialogElement>(null);
  const [result, setResult] = useState<SystemPermissions>();
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const [quitting, setQuitting] = useState(false);
  const check = useCallback(async () => {
    setChecking(true);
    setError('');
    try {
      setResult(await api.check());
    } catch {
      setResult(undefined);
      setError('暂时无法读取权限，请稍后重新检查。');
    } finally {
      setChecking(false);
    }
  }, [api]);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    void check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, [check]);
  async function quit() {
    setQuitting(true);
    setError('');
    try {
      const status = await api.locateAndQuit();
      if (status === 'quitting') return;
      if (status === 'busy') setError('当前有任务或应用正在切换，请稍后再退出。');
    } catch {
      setError('无法退出，请先保存工作，再从系统托盘退出轻喵。');
    }
    setQuitting(false);
  }
  return (
    <dialog
      className="os-permissions"
      ref={dialog}
      aria-labelledby="os-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!quitting) close();
      }}
    >
      <header>
        <ShieldCheck size={23} />
        <h2 id="os-title">系统权限检查</h2>
      </header>
      {issue === 'elevation' ? (
        <p>命令报告需要提升权限。请先确认任务确实需要修改系统设置，能用当前用户权限完成时可直接返回对话。</p>
      ) : issue === 'command' ? (
        <p>本地命令报告访问受限。请先查看执行详情中的具体错误，再核对运行权限。</p>
      ) : issue === 'files' && (
        <p>任务访问文件或文件夹时被拒绝。请核对执行详情中的路径和读写权限，或改用可访问的目录。</p>
      )}
      {result && (
        <PermissionList
          result={result}
          issue={issue}
          quit={quit}
          settings={(pane) => {
            setError('');
            void api
              .settings(pane)
              .catch(() => setError('无法打开设置，请手动前往「隐私与安全性」。'));
          }}
        />
      )}
      {error && <p role="alert">{error}</p>}
      <footer>
        {!(issue === 'files' && result?.platform === 'darwin') && (
          <button className="text-button" onClick={check} disabled={checking || quitting}>
            <RefreshCw size={14} /> {checking ? '正在检查' : '重新检查'}
          </button>
        )}
        <button className="button primary" disabled={quitting} onClick={close}>
          {issue ? '返回对话' : '完成'}
        </button>
      </footer>
    </dialog>
  );
}

export function SystemPermissionCheck() {
  const api = window.lightmaoDesktop?.systemPermissions;
  const [open, setOpen] = useState(false);
  if (!api) return null;
  return (
    <>
      <section className="settings-section" aria-label="系统权限">
        <div className="setting-row">
          <ShieldCheck size={18} />
          <div>
            <strong>系统权限</strong>
          </div>
          <button className="button small-button secondary" onClick={() => setOpen(true)}>
            检查系统权限
          </button>
        </div>
      </section>
      {open && <PermissionDialog close={() => setOpen(false)} />}
    </>
  );
}
