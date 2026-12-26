import { Layers } from 'lucide-react';
import { useEffect, useState, useRef } from 'react';
import type {
  GameAssetSlot,
  GameAssetSlotAction,
  PreviewAssetCheck,
} from '../../../../packages/shared/game-asset-slots';
import { ApiError, api, post } from '../api';
import { useWorkspace } from '../context';
import { ProjectMediaPicker } from './ProjectMediaPicker';
import { useMediaUrl } from './useMediaUrl';

function CandidatePreview({ path, mime, name }: { path: string; mime: string; name: string }) {
  const { url, error } = useMediaUrl(path);
  if (error)
    return (
      <p role="alert" className="inline-error">
        {error}
      </p>
    );
  if (!url) return <p role="status">正在读取候选…</p>;
  return mime.startsWith('video/') ? (
    <video controls playsInline src={url} aria-label={name} />
  ) : (
    <img src={url} alt={name} />
  );
}

function SlotControls({
  projectId,
  writable,
  disabled,
  onChanged,
  onBusyChange,
}: {
  projectId: string;
  writable: boolean;
  disabled?: boolean;
  onChanged: (asset: PreviewAssetCheck) => Promise<unknown>;
  onBusyChange?: (busy: boolean) => void;
}) {
  const endpoint = `/local/projects/${projectId}/asset-slots`;
  const [slots, setSlots] = useState<GameAssetSlot[]>();
  const [selected, setSelected] = useState('');
  const [number, setNumber] = useState<number>();
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [sourcePath, setSourcePath] = useState('');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const changing = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    void api<GameAssetSlot[]>(endpoint, { signal: controller.signal })
      .then((next) => {
        if (!controller.signal.aborted) setSlots(next);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [endpoint, reload]);

  const slot = slots?.find((item) => item.id === selected) ?? slots?.[0];
  const candidate = slot?.candidates.find((item) => item.number === (number ?? slot.active));
  const update = async (action: GameAssetSlotAction) => {
    if (changing.current || disabled) return;
    changing.current = true;
    onBusyChange?.(true);
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const next = await post<GameAssetSlot>(endpoint, action);
      setSlots((previous) =>
        previous?.some((item) => item.id === next.id)
          ? previous.map((item) => (item.id === next.id ? next : item))
          : [...(previous ?? []), next],
      );
      setSelected(next.id);
      if (action.action === 'create') {
        setName('');
        setPath('');
        setNumber(undefined);
        setStatus('已创建槽位，当前游戏素材保存为 #1。');
      } else if (action.action === 'add') {
        setSourcePath('');
        if (next.revision !== action.revision) setNumber(next.candidates.at(-1)?.number);
        setStatus(next.revision === action.revision ? '相同素材已在槽位中。' : '已保存候选。');
      } else {
        setNumber(undefined);
        setStatus(`工程当前使用 #${next.active}。`);
        const active = next.candidates.find((item) => item.number === next.active);
        if (active && next.revision !== action.revision) {
          setStatus(`已切换到 #${next.active}，正在准备新预览…`);
          try {
            await onChanged({ path: next.path, sha256: active.sha256 });
            setStatus(`已打开新构建。请在游戏内核对 #${next.active} 的画面。`);
          } catch (e) {
            setStatus(`工程已切换到 #${next.active}。`);
            setError(`新预览未打开。${e instanceof Error ? e.message : '请重新运行作品。'}`);
          }
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '素材操作未完成');
      if (e instanceof ApiError && e.status === 409) setReload((n) => n + 1);
    } finally {
      changing.current = false;
      onBusyChange?.(false);
      setBusy(false);
    }
  };

  return (
    <div className="asset-slot-controls" aria-busy={busy}>
      <button
        type="button"
        className="text-button"
        disabled={busy || disabled}
        onClick={() => {
          setError('');
          setStatus('');
          setReload((value) => value + 1);
        }}
      >
        刷新槽位
      </button>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      {status && (
        <p className="form-hint" role="status">
          {status}
        </p>
      )}
      {!slots && !error && <p role="status">正在读取素材槽位…</p>}
      {slots?.length === 0 && (
        <p className="form-hint">为游戏实际读取的素材建立槽位，再保存可切换的候选。</p>
      )}
      <fieldset disabled={busy || disabled}>
        {slot && (
          <>
            <div className="asset-slot-row">
              <label>
                槽位
                <select
                  value={slot.id}
                  onChange={(e) => {
                    setSelected(e.target.value);
                    setNumber(undefined);
                    setSourcePath('');
                    setStatus('');
                  }}
                >
                  {slots?.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                候选素材
                <select
                  value={candidate?.number ?? slot.active}
                  onChange={(e) => setNumber(Number(e.target.value))}
                >
                  {slot.candidates.map((item) => (
                    <option key={item.number} value={item.number}>
                      #{item.number} {item.name}
                      {item.number === slot.active ? ' · 已选用' : ''}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="asset-slot-path" data-tooltip={slot.path}>
              槽位登记 #{slot.active} · <code>{slot.path}</code>
            </p>
            {candidate && (
              <div className="asset-slot-candidate">
                <CandidatePreview
                  key={`${slot.id}/${candidate.number}`}
                  path={`${endpoint}/${slot.id}/${candidate.number}`}
                  mime={slot.mime}
                  name={`候选 #${candidate.number} ${candidate.name}`}
                />
              </div>
            )}
            {slot.status === 'pending' && (
              <p role="alert" className="inline-error">
                切换结果待核对，请检查项目文件后重读槽位。
              </p>
            )}
            <div className="asset-slot-row">
              <button
                type="button"
                className="button primary small-button"
                disabled={
                  !writable ||
                  slot.status !== 'ready' ||
                  !candidate ||
                  candidate.number === slot.active
                }
                onClick={() =>
                  candidate &&
                  void update({
                    action: 'apply',
                    slotId: slot.id,
                    revision: slot.revision,
                    number: candidate.number,
                  })
                }
              >
                应用并预览
              </button>
              <button
                type="button"
                className="button secondary small-button"
                disabled={!writable || !slot.canUndo}
                onClick={() =>
                  void update({ action: 'undo', slotId: slot.id, revision: slot.revision })
                }
              >
                撤回素材
              </button>
            </div>
            {writable && (
              <form
                key={slot.id}
                className="asset-slot-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (sourcePath.trim())
                    void update({
                      action: 'add',
                      slotId: slot.id,
                      revision: slot.revision,
                      sourcePath: sourcePath.trim(),
                    });
                }}
              >
                <ProjectMediaPicker
                  projectId={projectId}
                  label="候选文件路径"
                  value={sourcePath}
                  placeholder="assets/hero-v2.png"
                  targetPath={slot.path}
                  mime={slot.mime}
                  onChange={setSourcePath}
                />
                <button
                  className="button secondary small-button"
                  disabled={!sourcePath.trim() || slot.status !== 'ready'}
                >
                  加入候选
                </button>
              </form>
            )}
          </>
        )}
        {writable && slots && (
          <details open={slots.length === 0 || undefined}>
            <summary>新建槽位</summary>
            <form
              className="asset-slot-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (name.trim() && path.trim())
                  void update({ action: 'create', name: name.trim(), path: path.trim() });
              }}
            >
              <div className="asset-slot-row">
                <label>
                  槽位名称
                  <input
                    placeholder="主角"
                    value={name}
                    maxLength={100}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
              </div>
              <ProjectMediaPicker
                projectId={projectId}
                label="游戏读取的素材路径"
                value={path}
                placeholder="assets/hero.png"
                onChange={setPath}
              />
              <button
                className="button secondary small-button"
                disabled={!name.trim() || !path.trim()}
              >
                创建槽位
              </button>
            </form>
          </details>
        )}
        {!writable && <p className="form-hint">切换候选需要项目写权限和文件创作插件。</p>}
        <button
          type="button"
          className="text-button"
          onClick={() => {
            setError('');
            setStatus('');
            setReload((n) => n + 1);
          }}
        >
          重读槽位
        </button>
      </fieldset>
    </div>
  );
}

export function GameAssetSlotsPanel({
  compact,
  projectId,
  sourceSha256,
  disabled,
  onChanged,
  onBusyChange,
}: {
  projectId: string;
  compact?: boolean;
  sourceSha256?: string;
  disabled?: boolean;
  onChanged: (asset: PreviewAssetCheck) => Promise<unknown>;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { cloud, local } = useWorkspace();
  const [open, setOpen] = useState(false);
  if (
    !local.runtime.gameAssetSlots ||
    !cloud.plugins.some((p) => p.id === 'playtest' && p.installed && p.enabled)
  )
    return null;
  const writable =
    local.projects.find((p) => p.id === projectId)?.access === 'write' &&
    cloud.plugins.some((p) => p.id === 'writer' && p.installed && p.enabled);
  return (
    <details className="asset-slot-panel" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary data-tooltip={compact ? '素材槽位' : undefined} aria-label={compact ? '素材槽位' : undefined}>
        {compact ? <Layers size={16} /> : '素材槽位'}
        {sourceSha256 && (
          <span data-tooltip={sourceSha256}>
            预览构建 <code>{sourceSha256.slice(0, 8)}</code>
          </span>
        )}
      </summary>
      {open && (
        <SlotControls
          key={projectId}
          projectId={projectId}
          writable={writable}
          disabled={disabled}
          onChanged={onChanged}
          onBusyChange={onBusyChange}
        />
      )}
    </details>
  );
}
