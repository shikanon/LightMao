import { useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { api, post } from '../../../../packages/ui/api';
import { useAdmin } from '../context';
import { Modal } from '../../../../packages/ui/UI';
import { boards } from '../../../../packages/shared/official-resources';
import {
  formats,
  maxResourceBytes,
  targets,
  type Catalog,
  type Releases,
} from '../../../../packages/shared/publications';
import { MusicPublications } from './MusicPublications';
import './publications.css';

const files = '/api/admin/official-resources';
const updates = '/api/admin/desktop-releases';

export function Publications({ version }: { version: number }) {
  const w = useAdmin();
  const [catalog, setCatalog] = useState<Catalog>();
  const [releases, setReleases] = useState<Releases>();
  const [error, setError] = useState('');
  const [form, setForm] = useState<'upload' | 'release'>();
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    setError('');
    void Promise.all([
      api<Catalog>(files, options),
      api<Releases>('/api/desktop-releases', options),
    ])
      .then(([catalog, releases]) => {
        if (!controller.signal.aborted) {
          setCatalog(catalog);
          setReleases(releases);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [version]);

  if (!catalog || !releases) return <p role="status">{error || '正在加载…'}</p>;
  const save = async (path: string, input: object | FormData, message: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      let data = input;
      if (input instanceof FormData) {
        if (path === files) {
          const file = input.get('file') as File;
          const format = file.name.split('.').pop()?.toLowerCase();
          if (!formats.some((f) => f === format) || file.size > maxResourceBytes)
            throw Error('请选择支持的文件格式，单个文件不超过 128 KB');
          const content = new TextDecoder('utf-8', { fatal: true })
            .decode(await file.arrayBuffer())
            .replace(/\r\n/g, '\n');
          data = {
            action: 'upload',
            resource: {
              title,
              board: input.get('board'),
              intro: input.get('intro'),
              format,
              content,
            },
          };
        } else data = { action: 'publish', ...Object.fromEntries(input) };
      }
      if (path === files)
        setCatalog(await post<Catalog>(path, { revision: catalog.revision, ...data }));
      else setReleases(await post<Releases>(path, { revision: releases.revision, ...data }));
      setForm(undefined);
      w.notify(message);
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请重试');
    } finally {
      setBusy(false);
    }
  };
  const alert = error && (
    <p className="inline-error" role="alert">
      {error}
    </p>
  );
  return (
    <div className="publication-panel">
      {!form && alert}
      {w.cloud.features?.officialMusic && <MusicPublications version={version} />}
      <section>
        <header>
          <h3>客户端更新</h3>
          <button
            className="button secondary"
            disabled={busy}
            onClick={() => {
              setError('');
              setForm('release');
            }}
          >
            <Plus size={15} />
            发布更新
          </button>
        </header>
        {!releases.items.length && <p>安装包发布后，在这里通知对应平台的旧版客户端。</p>}
        {releases.items.map((r) => (
          <article key={r.target}>
            <strong>{targets[r.target]}</strong>
            <span>v{r.version}</span>
            <button
              className="text-button"
              disabled={busy}
              onClick={() =>
                void save(updates, { action: 'withdraw', target: r.target }, '已撤回更新提示')
              }
            >
              撤回提示
            </button>
          </article>
        ))}
      </section>
      <section>
        <header>
          <h3>官方资源 · {catalog.items.filter((t) => t.published).length} 已发布</h3>
          <button
            className="button primary"
            disabled={busy}
            onClick={() => {
              setTitle('');
              setError('');
              setForm('upload');
            }}
          >
            <Plus size={15} />
            上传资源
          </button>
        </header>
        {catalog.items.map((t) => (
          <article key={t.id}>
            <strong>
              {t.title}
              <small>
                {boards[t.board].label} · {t.format.toUpperCase()}
              </small>
            </strong>
            <span>{t.published ? '已发布' : '未发布'}</span>
            <button
              className="text-button"
              disabled={busy}
              onClick={() =>
                void save(
                  files,
                  { action: t.published ? 'withdraw' : 'publish', id: t.id },
                  t.published ? '已下架' : '已发布',
                )
              }
            >
              {t.published ? '下架' : '发布'}
            </button>
            {!t.published && (
              <button
                className="icon-button"
                aria-label={'删除 ' + t.title}
                disabled={busy}
                onClick={() => {
                  if (window.confirm('确认永久删除「' + t.title + '」？'))
                    void save(files, { action: 'remove', id: t.id }, '已删除');
                }}
              >
                <Trash2 size={15} />
              </button>
            )}
          </article>
        ))}
      </section>
      {form && (
        <Modal
          title={form === 'upload' ? '上传官方资源' : '发布客户端更新'}
          onClose={() => {
            if (!busy) {
              setError('');
              setForm(undefined);
            }
          }}
        >
          <form
            className="publication-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save(
                form === 'upload' ? files : updates,
                new FormData(e.currentTarget),
                form === 'upload' ? '草稿已保存，发布后用户可见' : '已发布更新提示',
              );
            }}
          >
            {form === 'upload' ? (
              <>
                <label>
                  文件 · UTF-8 文本，最大 128 KB
                  <input
                    required
                    type="file"
                    name="file"
                    accept={formats.map((f) => '.' + f).join(',')}
                    onChange={(e) =>
                      setTitle(e.target.files?.[0]?.name.replace(/\.[^.]+$/, '') || '')
                    }
                  />
                </label>
                <label>
                  资源标题
                  <input
                    required
                    maxLength={80}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                </label>
                <label>
                  分类
                  <select name="board">
                    {Object.entries(boards).map(([id, b]) => (
                      <option key={id} value={id}>
                        {b.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  简介（选填）
                  <input name="intro" maxLength={160} />
                </label>
              </>
            ) : (
              <>
                <label>
                  目标平台
                  <select name="target">
                    {Object.entries(targets).map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  正式版本号
                  <input required placeholder="0.2.0" name="version" />
                </label>
                <label>
                  GitHub 发布页或安装包链接
                  <input
                    required
                    type="url"
                    name="url"
                    placeholder="https://github.com/shikanon/LightMao/releases/tag/v0.2.0"
                  />
                </label>
                <label>
                  更新说明（选填）
                  <textarea name="notes" maxLength={500} rows={3} />
                </label>
                <small>请先确认安装包可下载。发布后将替换该平台现有的更新提示。</small>
              </>
            )}
            {alert}
            <button className="button primary" disabled={busy}>
              {busy ? '正在保存…' : form === 'upload' ? '保存草稿' : '发布提示'}
            </button>
          </form>
        </Modal>
      )}
    </div>
  );
}
