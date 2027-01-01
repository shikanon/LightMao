import { ResourceTitle, SoundFilters, StorageRate } from './ResourceNav';
import {
  isSoundFile,
  soundKinds,
  soundLabels,
  type SoundKind,
} from '../../../../packages/shared/music';
import { useState, useRef, useCallback, useEffect } from 'react';
import { signalDesktopPet } from '../desktop';
import {
  Upload,
  HardDrive,
  Play,
  Cloud,
  FileText,
  Image,
  File,
  Download,
  Trash2,
  Search,
  FolderPlus,
  Folder,
  ChevronRight,
  ArrowLeft,
  Pencil,
  RotateCcw,
  Music,
  Film,
} from 'lucide-react';
import { Markdown } from '../components/MarkdownContent';
import { useWorkspace } from '../context';
import { api, post, patch, downloadAsset, assetMediaUrl } from '../api';
import { SearchBox, Empty, Modal, Spinner, formatSize, formatTime } from '../components/UI';
import type { Asset, AssetFolder } from '../../../../packages/shared/types';

const category = (name: string) =>
  /\.(png|jpg|jpeg|webp|gif)$/i.test(name)
    ? '图片'
    : isSoundFile(name)
      ? '声音'
      : /\.(mp4|webm)$/i.test(name)
        ? '视频'
        : /\.(md|txt|pdf|docx|json|csv|ts|js|cs|gd|yaml|shader|godot)$/i.test(name)
          ? '文档'
          : '其他';
const icons = { 图片: Image, 文档: FileText, 声音: Music, 视频: Film, 其他: File };
function storageSize(bytes: number) {
  return bytes >= 1024 ** 3
    ? `${Number((bytes / 1024 ** 3).toFixed(2))} GB`
    : formatSize(bytes).replace(/\.0 ([KM]B)$/, ' $1');
}
function folderPath(folder: AssetFolder, folders: AssetFolder[]) {
  const names = [folder.name];
  let p = folder.parentId;
  for (let n = 0; p && n < 50; n++) {
    const parent = folders.find((f) => f.id === p);
    if (!parent) break;
    names.unshift(parent.name);
    p = parent.parentId;
  }
  return names.join(' / ');
}

export function AssetLibrary() {
  const [kind, setKind] = useState<SoundKind>();
  const w = useWorkspace();
  const [query, setQuery] = useState(''),
    [filter, setFilter] = useState('全部文件'),
    [folderId, setFolderId] = useState<string>(),
    [trash, setTrash] = useState(false),
    [deleted, setDeleted] = useState<Asset[]>([]),
    [busy, setBusy] = useState(false),
    [dragging, setDragging] = useState(false),
    [preview, setPreview] = useState<Asset>(),
    [edit, setEdit] = useState<Asset>(),
    [removing, setRemoving] = useState<Asset>(),
    [purging, setPurging] = useState<Asset>(),
    [folderEdit, setFolderEdit] = useState<AssetFolder | 'new'>(),
    [transfers, setTransfers] = useState<
      { id: string; name: string; status: string; size: number }[]
    >([]);
  const input = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLowerCase();
  const folders = w.cloud.folders || [],
    current = folders.find((f) => f.id === folderId);
  useEffect(() => {
    if (folderId && !current) setFolderId(undefined);
  }, [folderId, current]);
  const closePreview = useCallback(() => setPreview(undefined), []),
    closeEdit = useCallback(() => setEdit(undefined), []),
    closeRemove = useCallback(() => setRemoving(undefined), []),
    closePurge = useCallback(() => setPurging(undefined), []),
    closeFolder = useCallback(() => setFolderEdit(undefined), []);
  const loadTrash = async () => setDeleted(await api<Asset[]>('/api/assets/trash'));
  useEffect(() => {
    if (trash) void w.perform(loadTrash);
  }, [trash]);
  useEffect(() => {
    void api<typeof transfers>('/api/assets/transfers')
      .then(setTransfers)
      .catch(() => {});
  }, [w.cloud.assets.length, w.cloud.storage?.reservedBytes]);
  const refresh = async () => {
    await w.refresh();
    if (trash) await loadTrash();
    void api<typeof transfers>('/api/assets/transfers')
      .then(setTransfers)
      .catch(() => {});
  };
  const maxBytes = w.cloud.storage?.fileLimitBytes || 20 * 1024 ** 2;
  const limit = storageSize(maxBytes);
  const upload = async (file: globalThis.File | undefined) => {
    if (!file) return;
    if (file.size > maxBytes) {
      w.notify(`单个文件不能超过 ${limit}`);
      return;
    }
    signalDesktopPet('file');
    setBusy(true);
    await w.perform(async () => {
      const body = new FormData();
      if (folderId) body.append('folderId', folderId);
      if (filter === '声音' && kind && isSoundFile(file.name)) body.append('soundKind', kind);
      body.append('file', file);
      const saved = await api<Asset>('/api/assets', { method: 'POST', body });
      await refresh();
      if (filter !== '全部文件' && filter !== category(file.name)) setFilter('全部文件');
      if (needle && !file.name.toLowerCase().includes(needle)) setQuery('');
      w.notify(folderId && !saved.folderId ? '原文件夹已删除，资料已保存到根目录' : '资料已上传');
    });
    setBusy(false);
    if (input.current) input.current.value = '';
    void api<typeof transfers>('/api/assets/transfers')
      .then(setTransfers)
      .catch(() => {});
  };
  const files = trash ? deleted : w.cloud.assets;
  const visible = files.filter(
    (a) =>
      (trash || !!needle || a.folderId === folderId) &&
      (filter === '全部文件' || category(a.name) === filter) &&
      (filter !== '声音' || !kind || (a.soundKind ?? 'music') === kind) &&
      a.name.toLowerCase().includes(needle),
  );
  const children = !trash && !needle ? folders.filter((f) => f.parentId === folderId) : [];
  const filtered = filter !== '全部文件';
  const EmptyIcon = needle
    ? Search
    : trash
      ? Trash2
      : filtered
        ? icons[filter as keyof typeof icons]
        : Upload;
  const hasOtherFiles = filtered && files.some((f) => trash || f.folderId === folderId);
  const used = w.cloud.storage?.usedBytes ?? w.cloud.assets.reduce((n, a) => n + a.size, 0);
  const quota = w.cloud.storage?.quotaBytes ?? 1024 ** 3;
  const reserved = transfers.length
    ? transfers.reduce((sum, t) => sum + (t.status === 'failed' ? 0 : (t.size ?? 0)), 0)
    : (w.cloud.storage?.reservedBytes ?? 0);
  return (
    <div
      className={`page-scroll ${dragging ? 'dragging' : ''}`}
      onDragOver={(e) => {
        if (!trash) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (!trash) void upload(e.dataTransfer.files[0]);
      }}
    >
      <div className="page-content library-page user-library">
        <header className="page-heading">
          <ResourceTitle
            trash={trash}
            openUser={() => {
              setTrash(false);
              setFolderId(undefined);
              setQuery('');
              setFilter('全部文件');
              setKind(undefined);
            }}
          />
          <div className="library-actions">
            <button
              className="text-button"
              onClick={() => {
                setTrash(!trash);
                setQuery('');
                setFilter('全部文件');
              }}
            >
              {trash ? <ArrowLeft size={15} /> : <Trash2 size={15} />}
              {trash ? '返回资料' : '回收站'}
            </button>
            {!trash && (
              <>
                <button className="button secondary" onClick={() => setFolderEdit('new')}>
                  <FolderPlus size={16} />
                  新建文件夹
                </button>
                <button
                  className="button primary"
                  data-tooltip={`支持拖放，单文件最大 ${limit}`}
                  disabled={busy}
                  onClick={() => input.current?.click()}
                >
                  <Upload size={16} />
                  {busy ? '上传中…' : '上传资料'}
                </button>
              </>
            )}
          </div>
        </header>
        <div className="storage-overview">
          {w.cloud.storage?.driver === 'oss' ? (
            <>
              <Cloud size={16} />
              个人云空间
            </>
          ) : (
            <>
              <HardDrive size={16} />
              本地存储
            </>
          )}
          <progress aria-label="已用空间" max={quota} value={Math.min(quota, used + reserved)} />
          <span data-tooltip="含回收站占用">
            {storageSize(used)} / {storageSize(quota)}
          </span>
          {reserved > 0 && <span>上传预留 {storageSize(reserved)}</span>}
          {trash && <span>永久删除后释放空间</span>}
          <StorageRate />
        </div>
        <input
          type="file"
          ref={input}
          hidden
          aria-label="上传资料文件"
          onChange={(e) => void upload(e.target.files?.[0])}
        />
        {transfers.length > 0 && (
          <div className="library-transfer" role="status">
            <span>
              {transfers.filter((t) => t.status !== 'failed').length} 项上传结果待核对，
              {transfers.filter((t) => t.status === 'failed').length}{' '}
              项已确认未写入。核查不会重复上传。
            </span>
            <button
              className="text-button"
              onClick={() =>
                void w.perform(async () => {
                  const { recoveredToRoot } = await post<{ recoveredToRoot?: number }>(
                    '/api/assets/reconcile',
                  );
                  await refresh();
                  w.notify(
                    recoveredToRoot
                      ? `原文件夹已删除，${recoveredToRoot} 份资料已保存到根目录`
                      : '已核查上传记录',
                  );
                })
              }
            >
              核查结果
            </button>
            {transfers.some((t) => t.status === 'failed') && (
              <button
                className="text-button"
                onClick={() =>
                  void w.perform(async () => {
                    for (const transfer of transfers.filter((t) => t.status === 'failed'))
                      await api(`/api/assets/transfers/${transfer.id}`, { method: 'DELETE' });
                    await refresh();
                  }, '已清理失败记录，可重新选择文件上传')
                }
              >
                清理失败记录
              </button>
            )}
          </div>
        )}
        {current && !trash && (
          <div className="library-location">
            <button
              className="icon-button"
              data-tooltip="上一级"
              aria-label="上一级"
              onClick={() => setFolderId(current.parentId)}
            >
              <ArrowLeft size={16} />
            </button>
            <button
              onClick={() => {
                setTrash(false);
                setFolderId(undefined);
                setQuery('');
              }}
            >
              全部资料
            </button>
            <ChevronRight size={13} />
            <span>{folderPath(current, folders)}</span>
            <button
              className="icon-button"
              aria-label="编辑当前文件夹"
              onClick={() => setFolderEdit(current)}
            >
              <Pencil size={14} />
            </button>
          </div>
        )}
        {children.length > 0 && (
          <div className="library-folders">
            {children.map((f) => (
              <div key={f.id}>
                <button onClick={() => setFolderId(f.id)}>
                  <Folder size={24} />
                  <strong>{f.name}</strong>
                  <small>{w.cloud.assets.filter((a) => a.folderId === f.id).length} 份资料</small>
                </button>
                <button
                  className="icon-button"
                  aria-label={`编辑文件夹${f.name}`}
                  onClick={() => setFolderEdit(f)}
                >
                  <Pencil size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="collection-toolbar">
          <div className="tabs">
            {['全部文件', '文档', '图片', '声音', '视频', '其他'].map((t) => (
              <button
                key={t}
                className={filter === t ? 'selected' : ''}
                aria-pressed={filter === t}
                onClick={() => setFilter(t)}
              >
                {t}
              </button>
            ))}
          </div>
          <SearchBox
            inputRef={search}
            value={query}
            onChange={setQuery}
            placeholder={trash ? '搜索回收站…' : '搜索全部资料…'}
          />
        </div>
        {filter === '声音' && <SoundFilters value={kind} onChange={setKind} />}
        <span className="sr-only" role="status">
          {filter}，共 {visible.length} 份资料
        </span>
        {visible.length ? (
          <div className="table-wrap">
            <table className="asset-table">
              <thead>
                <tr>
                  <th>文件名称</th>
                  <th>类型</th>
                  <th>大小</th>
                  <th>{trash ? '删除时间' : '添加时间'}</th>
                  <th>
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {visible.map((a) => {
                  const Icon = icons[category(a.name)];
                  return (
                    <tr key={a.id}>
                      <td>
                        <button
                          className="file-name-cell"
                          disabled={trash}
                          onClick={() => setPreview(a)}
                        >
                          <span
                            className={`file-type-icon ${category(a.name) === '图片' ? 'green' : 'blue'}`}
                          >
                            {!trash && isSoundFile(a.name) ? (
                              <Play size={15} fill="currentColor" />
                            ) : (
                              <Icon size={20} />
                            )}
                          </span>
                          <strong>{a.name}</strong>
                        </button>
                      </td>
                      <td>
                        {isSoundFile(a.name)
                          ? soundLabels[a.soundKind ?? 'music']
                          : a.name.split('.').at(-1)?.toUpperCase()}
                      </td>
                      <td>{formatSize(a.size)}</td>
                      <td>{formatTime(trash ? a.deletedAt! : a.createdAt)}</td>
                      <td>
                        <div className="row-actions">
                          {trash ? (
                            <>
                              <button
                                className="icon-button"
                                aria-label={`恢复${a.name}`}
                                onClick={() =>
                                  void w.perform(async () => {
                                    await post(`/api/assets/${a.id}/restore`);
                                    await refresh();
                                  }, '资料已恢复')
                                }
                              >
                                <RotateCcw size={16} />
                              </button>
                              <button
                                className="icon-button"
                                aria-label={`永久删除${a.name}`}
                                onClick={() => setPurging(a)}
                              >
                                <Trash2 size={16} />
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                className="icon-button"
                                aria-label={`编辑${a.name}`}
                                onClick={() => setEdit(a)}
                              >
                                <Pencil size={16} />
                              </button>
                              <button
                                className="icon-button"
                                aria-label={`下载${a.name}`}
                                onClick={() =>
                                  void w.perform(() => downloadAsset(a.id, a.name), '已开始下载')
                                }
                              >
                                <Download size={16} />
                              </button>
                              <button
                                className="icon-button"
                                aria-label={`删除${a.name}`}
                                onClick={() => setRemoving(a)}
                              >
                                <Trash2 size={16} />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            icon={<EmptyIcon size={24} />}
            title={
              needle
                ? '没有匹配的资料'
                : filtered
                  ? (trash ? '回收站中没有' : '这里还没有') +
                    (filter === '其他' ? '其他文件' : filter)
                  : trash
                    ? '回收站为空'
                    : '拖放文件上传'
            }
            description={!trash && !needle && !filtered ? `单文件最大 ${limit}` : undefined}
            action={
              needle ? (
                <button
                  className="button secondary"
                  onClick={() => {
                    setQuery('');
                    search.current?.focus();
                  }}
                >
                  清空关键词
                </button>
              ) : hasOtherFiles ? (
                <button className="button secondary" onClick={() => setFilter('全部文件')}>
                  查看全部文件
                </button>
              ) : !trash ? (
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => input.current?.click()}
                >
                  选择文件上传
                </button>
              ) : undefined
            }
          />
        )}
      </div>
      {dragging && (
        <div className="drop-overlay">
          <Cloud size={48} />
          <h2>松开上传 · 最大 {limit}</h2>
        </div>
      )}
      {preview && <Preview asset={preview} onClose={closePreview} />}
      {edit && (
        <Modal title="整理资料" onClose={closeEdit}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const values = Object.fromEntries(new FormData(e.currentTarget));
              void w.perform(async () => {
                await patch(`/api/assets/${edit.id}`, {
                  name: values.name,
                  folderId: values.folderId || null,
                  soundKind: isSoundFile(String(values.name)) ? values.soundKind : undefined,
                });
                await refresh();
                closeEdit();
              }, '资料已更新');
            }}
          >
            <label>
              文件名称
              <input
                name="name"
                aria-label="文件名称"
                defaultValue={edit.name}
                required
                maxLength={180}
              />
            </label>
            {isSoundFile(edit.name) && (
              <label>
                声音分类
                <select name="soundKind" defaultValue={edit.soundKind ?? 'music'}>
                  {soundKinds.map((k) => (
                    <option key={k} value={k}>
                      {soundLabels[k]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              所在文件夹
              <select name="folderId" aria-label="所在文件夹" defaultValue={edit.folderId || ''}>
                <option value="">全部资料</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {folderPath(f, folders)}
                  </option>
                ))}
              </select>
            </label>
            <footer>
              <button type="button" className="button secondary" onClick={closeEdit}>
                取消
              </button>
              <button className="button primary">保存</button>
            </footer>
          </form>
        </Modal>
      )}
      {folderEdit && (
        <Modal title={folderEdit === 'new' ? '新建文件夹' : '编辑文件夹'} onClose={closeFolder}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const values = Object.fromEntries(new FormData(e.currentTarget));
              void w.perform(async () => {
                if (folderEdit === 'new')
                  await post('/api/asset-folders', { name: values.name, parentId: folderId });
                else await patch(`/api/asset-folders/${folderEdit.id}`, { name: values.name });
                await refresh();
                closeFolder();
              }, '文件夹已保存');
            }}
          >
            <label>
              文件夹名称
              <input
                name="name"
                aria-label="文件夹名称"
                defaultValue={folderEdit === 'new' ? '' : folderEdit.name}
                required
                maxLength={80}
              />
            </label>
            <footer>
              {folderEdit !== 'new' && (
                <button
                  type="button"
                  className="button danger-quiet"
                  onClick={() =>
                    void w.perform(async () => {
                      await api(`/api/asset-folders/${folderEdit.id}`, { method: 'DELETE' });
                      if (folderId === folderEdit.id) setFolderId(folderEdit.parentId);
                      await refresh();
                      closeFolder();
                    }, '空文件夹已删除')
                  }
                >
                  删除空文件夹
                </button>
              )}
              <button type="button" className="button secondary" onClick={closeFolder}>
                取消
              </button>
              <button className="button primary">保存</button>
            </footer>
          </form>
        </Modal>
      )}
      {removing && (
        <Modal
          title="移入回收站？"
          description={`「${removing.name}」可从回收站恢复。${w.cloud.storage?.billing?.metered ? '回收站仍占用计费空间。' : ''}`}
          onClose={closeRemove}
        >
          <footer>
            <button className="button secondary" onClick={closeRemove}>
              保留资料
            </button>
            <button
              className="button danger"
              onClick={() =>
                void w.perform(async () => {
                  await api(`/api/assets/${removing.id}`, { method: 'DELETE' });
                  await refresh();
                  closeRemove();
                }, '已移入回收站')
              }
            >
              移入回收站
            </button>
          </footer>
        </Modal>
      )}
      {purging && (
        <Modal
          title="永久删除这份资料？"
          description={`「${purging.name}」将从存储中移除，无法恢复。`}
          onClose={closePurge}
        >
          <footer>
            <button className="button secondary" onClick={closePurge}>
              保留
            </button>
            <button
              className="button danger"
              onClick={() =>
                void w.perform(async () => {
                  await api(`/api/assets/${purging.id}/purge`, { method: 'DELETE' });
                  await refresh();
                  closePurge();
                }, '已永久删除')
              }
            >
              永久删除
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}

function Preview({ asset, onClose }: { asset: Asset; onClose: () => void }) {
  const w = useWorkspace();
  const [content, setContent] = useState<{
      text: string | null;
      truncated?: boolean;
      previewMime?: string | null;
    }>(),
    [url, setUrl] = useState(''),
    [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    let media = '';
    void api<{ text: string | null; truncated?: boolean; previewMime?: string | null }>(
      `/api/assets/${asset.id}/preview`,
      { signal: abort.signal },
    )
      .then(async (data) => {
        if (abort.signal.aborted) return;
        setContent(data);
        if (data.previewMime) {
          media = await assetMediaUrl(asset.id, abort.signal);
          if (abort.signal.aborted) URL.revokeObjectURL(media);
          else setUrl(media);
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => {
      abort.abort();
      if (media) URL.revokeObjectURL(media);
    };
  }, [asset.id]);
  return (
    <Modal
      title={asset.name}
      description={`${formatSize(asset.size)} · 原文件已校验保存`}
      onClose={onClose}
      wide
    >
      <div className="asset-preview">
        {error ? (
          <p className="inline-error" role="alert">
            {error}
          </p>
        ) : !content ? (
          <div className="loading-screen">
            <Spinner />
          </div>
        ) : content.text !== null ? (
          <>
            {content.truncated && (
              <p className="form-hint">当前显示前 64 KB，下载可查看完整内容。</p>
            )}
            {/\.(md|markdown)$/i.test(asset.name) ? (
              <Markdown>{content.text}</Markdown>
            ) : (
              <pre className="asset-code">{content.text}</pre>
            )}
          </>
        ) : content.previewMime ? (
          url ? (
            <>
              {content.previewMime.startsWith('image/') ? (
                <img className="asset-media" src={url} alt={asset.name} />
              ) : content.previewMime.startsWith('audio/') ? (
                <audio className="asset-media" src={url} autoPlay controls />
              ) : (
                <video className="asset-media" src={url} controls preload="metadata" />
              )}
            </>
          ) : (
            <div className="loading-screen">
              <Spinner />
            </div>
          )
        ) : (
          <Empty
            icon={<File size={30} />}
            title="下载原文件查看"
            description="此格式保留原件，可在相应应用中打开。"
          />
        )}
      </div>
      <footer>
        <button
          className="button secondary"
          onClick={() => void w.perform(() => downloadAsset(asset.id, asset.name))}
        >
          <Download size={16} />
          下载原文件
        </button>
        <button className="button primary" onClick={onClose}>
          完成
        </button>
      </footer>
    </Modal>
  );
}
