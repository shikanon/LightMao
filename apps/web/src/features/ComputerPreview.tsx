import { useCallback, useEffect, useRef, useState } from 'react';
import { Monitor, X } from 'lucide-react';
import { Modal } from '../components/UI';
import { useWorkspace } from '../context';
import type { ComputerPreviewFrame } from '../desktop';
import './computer-preview.css';

export function ComputerPreview({ run }: { run: string }) {
  const api = window.lightmaoDesktop?.computerPreview;
  const { notify } = useWorkspace();
  const [frame, setFrame] = useState<ComputerPreviewFrame>();
  const [expanded, expand] = useState('');
  const collapse = useCallback(() => expand(''), []);
  const dismissed = useRef('');
  useEffect(() => {
    if (!api) return;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      if (document.hidden) return;
      void api
        .read(run, dismissed.current)
        .then((next) => {
          if (current === revision && next?.token !== dismissed.current) setFrame(next);
        })
        .catch(() => {
          if (current === revision) setFrame(undefined);
        });
    };
    const unsubscribe = api.subscribe((id, token) => {
      if (id !== run) return;
      revision++;
      setFrame((previous) => (previous?.token === token ? previous : undefined));
      if (token && token !== dismissed.current) refresh();
    });
    document.addEventListener('visibilitychange', refresh);
    refresh();
    return () => {
      revision++;
      unsubscribe();
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [api, run]);
  if (!api || !frame || (!frame.native && !frame.data)) return null;
  const { name, token, native, data } = frame;
  const title = frame.permissionPending ? '网站请求设备权限，双击查看并选择' :
    native ? '双击切换到 ' + name : '双击查看独立网页 ' + name;
  const reveal = async () => {
    if (!native) return expand(token);
    if (!(await api.focus(run, token).catch(() => false)))
      notify('无法切换到原窗口，请检查窗口或标签页是否已变化。');
  };
  return (
    <div className="computer-preview-anchor">
      <div className="computer-preview">
        <button
          type="button"
          className="computer-preview-target"
          title={title}
          aria-label={title}
          onDoubleClick={() => void reveal()}
          onClick={(event) => {
            if (event.detail === 0) void reveal();
          }}
        >
          {frame.permissionPending ? (
            <span><Monitor size={16} />{title}</span>
          ) : data ? (
            <img src={'data:image/jpeg;base64,' + data} alt="" draggable={false} />
          ) : (
            <span>
              <Monitor size={16} />
              {name} · 双击切换窗口
            </span>
          )}
        </button>
        <button
          type="button"
          className="computer-preview-close"
          aria-label="关闭后台操作预览"
          title="关闭预览，继续后台操作"
          onClick={() => {
            dismissed.current = token;
            setFrame(undefined);
          }}
        >
          <X size={19} />
        </button>
      </div>
      {!native && expanded === token && (
        <Modal title={'独立网页预览 · ' + name} onClose={collapse} wide>
          <img
            className="computer-preview-page"
            src={'data:image/jpeg;base64,' + data}
            alt="独立网页当前画面"
            draggable={false}
          />
        </Modal>
      )}
    </div>
  );
}
