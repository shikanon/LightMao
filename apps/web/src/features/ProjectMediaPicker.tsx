import { useEffect, useId, useRef, useState } from 'react';
import { Folder, FolderOpen, Image } from 'lucide-react';
import { slotMediaTypes } from '../../../../packages/shared/game-asset-slots';
import { api } from '../api';

type FileEntry = { name: string; type: 'directory' | 'file' };

function MediaDirectory({
  projectId,
  initialDirectory,
  mime,
  selectedPath,
  onPick,
}: {
  projectId: string;
  initialDirectory: string;
  mime?: string;
  selectedPath: string;
  onPick: (path: string) => void;
}) {
  const [directory, setDirectory] = useState(initialDirectory);
  const [result, setResult] = useState<{
    directory: string;
    files?: FileEntry[];
    error?: string;
  }>();
  useEffect(() => {
    const abort = new AbortController();
    const endpoint = `/local/projects/${projectId}/files?path=${encodeURIComponent(directory)}`;
    void api<FileEntry[]>(endpoint, { signal: abort.signal }).then(
      (files) => {
        if (!abort.signal.aborted) setResult({ directory, files });
      },
      (error) => {
        if (!abort.signal.aborted) setResult({ directory, error: error.message });
      },
    );
    return () => abort.abort();
  }, [directory, projectId]);
  const joinPath = (name: string) => (directory === '.' ? name : `${directory}/${name}`);
  const listing = result?.directory === directory ? result : undefined;
  const files = listing?.files?.filter((item) => {
    if (item.type === 'directory') return true;
    const path = joinPath(item.name);
    const extension = /\.[^.]+$/.exec(item.name.toLowerCase())?.[0];
    const format = extension && slotMediaTypes[extension];
    return path !== selectedPath && !!format && (!mime || format === mime);
  });
  return (
    <div className="asset-file-browser">
      <div className="asset-slot-row">
        <button
          type="button"
          className="text-button"
          disabled={directory === '.'}
          onClick={() => setDirectory(directory.split('/').slice(0, -1).join('/') || '.')}
        >
          上一级
        </button>
        <code className="asset-slot-path">{directory === '.' ? '项目根目录' : directory}</code>
      </div>
      {listing?.error ? (
        <p role="alert">{listing.error}</p>
      ) : !files ? (
        <p role="status">正在读取项目目录…</p>
      ) : files.length === 0 ? (
        <p className="form-hint">当前目录没有可选的同格式素材。</p>
      ) : (
        <ul aria-label="项目目录内容">
          {files.map((item) => {
            const path = joinPath(item.name);
            const folder = item.type === 'directory';
            const Icon = folder ? Folder : Image;
            return (
              <li key={item.name}>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => (folder ? setDirectory(path) : onPick(path))}
                >
                  <Icon aria-hidden="true" size={14} /> {item.name}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function ProjectMediaPicker({
  projectId,
  label,
  value,
  placeholder,
  targetPath = '',
  mime,
  onChange,
}: {
  projectId: string;
  label: string;
  value: string;
  placeholder: string;
  targetPath?: string;
  mime?: string;
  onChange: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const pickerId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const directory = (value || targetPath).split('/').slice(0, -1).join('/') || '.';
  const finish = (path: string) => {
    onChange(path);
    setOpen(false);
    toggle.current?.focus();
  };
  return (
    <div className="asset-path-picker">
      <div className="asset-slot-row">
        <label>
          {label}
          <input
            value={value}
            placeholder={placeholder}
            maxLength={400}
            onChange={(event) => onChange(event.target.value)}
          />
        </label>
        <button
          ref={toggle}
          type="button"
          aria-label={`浏览${label}`}
          aria-expanded={open}
          aria-controls={pickerId}
          className="button secondary small-button"
          onClick={() => setOpen(!open)}
        >
          <FolderOpen aria-hidden="true" size={14} /> {open ? '收起' : '浏览'}
        </button>
      </div>
      <div id={pickerId}>
        {open && (
          <MediaDirectory
            projectId={projectId}
            initialDirectory={directory}
            mime={mime}
            selectedPath={targetPath}
            onPick={finish}
          />
        )}
      </div>
    </div>
  );
}
