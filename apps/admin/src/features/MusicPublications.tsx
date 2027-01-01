import { useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { api, post } from '../../../../packages/ui/api';
import { Modal } from '../../../../packages/ui/UI';
import {
  soundKinds,
  soundLabels,
  trackKind,
  type MusicCatalog,
  type PublishedMusic,
} from '../../../../packages/shared/music';
import { useAdmin } from '../context';

type Catalog = MusicCatalog<PublishedMusic>;
const path = '/api/admin/official-music';
export function MusicPublications({ version }: { version: number }) {
  const w = useAdmin();
  const [catalog, setCatalog] = useState<Catalog>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [kind, setKind] = useState('music');
  const [open, setOpen] = useState(false);
  const [attempt, retry] = useState(0);
  const [query, setQuery] = useState('');
  useEffect(() => {
    const c = new AbortController();
    void api<Catalog>(path, { signal: c.signal })
      .then((data) => {
        if (!c.signal.aborted) {
          setCatalog(data);
          setError('');
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [version, attempt]);
  const change = async (input: FormData | { id: string; action: string }) => {
    if (!catalog || busy) return;
    setBusy(true);
    setError('');
    try {
      let next: Catalog;
      if (input instanceof FormData) {
        const file = input.get('file') as File;
        if (!file.size || file.size > 20 * 1024 * 1024)
          throw Error('请选择不超过 20 MB 的音频文件');
        input.delete('file');
        const form = new FormData();
        form.append(
          'metadata',
          JSON.stringify({
            ...Object.fromEntries(input),
            revision: catalog.revision,
            tags: Array.from(
              new Set(
                String(input.get('tags'))
                  .split(/[，、,\s]+/)
                  .filter(Boolean),
              ),
            ),
            confirmed: input.has('confirmed'),
          }),
        );
        form.append('file', file);
        next = await api<Catalog>(path + '/upload', { method: 'POST', body: form });
        setQuery('');
        setOpen(false);
        w.notify('声音草稿已保存，发布后用户可用');
      } else next = await post<Catalog>(path, { revision: catalog.revision, ...input });
      setCatalog(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : '曲库更新失败');
    } finally {
      setBusy(false);
    }
  };
  const alert = error && (
    <p role="alert" className="inline-error">
      {error}{' '}
      <button type="button" className="text-button" onClick={() => retry((n) => n + 1)}>
        刷新曲库
      </button>
    </p>
  );
  return (
    <section>
      <header>
        <h3>
          官方声音库 · {catalog?.items.filter((t) => t.published && t.available).length ?? 0} 条可用
        </h3>
        <button
          className="button primary"
          disabled={!catalog || busy}
          onClick={() => {
            setError('');
            setKind('music');
            setOpen(true);
          }}
        >
          <Plus size={14} />
          上传声音
        </button>
      </header>
      {!open && alert}
      <details>
        <summary>管理声音与使用范围（{catalog?.items.length ?? 0}）</summary>
        <input
          placeholder="按标题或作者筛选"
          aria-label="筛选声音"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {catalog?.items
          .filter((t) => (t.title + t.artist).toLowerCase().includes(query.trim().toLowerCase()))
          .map((t) => (
            <article key={t.id}>
              <strong>
                {t.title} · {t.artist}
                <small>
                  {soundLabels[trackKind(t)]} · {t.version} · {t.vocal} · {t.seconds} 秒
                </small>
                <small>{t.description}</small>
                <small>{t.usage}</small>
                <small>依据 · {t.evidence}</small>
              </strong>
              <span>{t.published ? (t.available ? '可用音频' : '仅供参考') : '未发布'}</span>
              <button
                className="text-button"
                disabled={busy}
                onClick={() =>
                  void change({ id: t.id, action: t.published ? 'withdraw' : 'publish' })
                }
              >
                {t.published ? '下架' : '发布'}
              </button>
              {!t.preset && !t.published && (
                <button
                  aria-label={'删除 ' + t.title}
                  className="icon-button"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm('删除声音草稿「' + t.title + '」？'))
                      void change({ id: t.id, action: 'remove' });
                  }}
                >
                  <Trash2 size={15} />
                </button>
              )}
            </article>
          ))}
      </details>
      {open && (
        <Modal
          title="上传官方声音"
          onClose={() => {
            if (!busy) setOpen(false);
          }}
        >
          <form
            className="publication-form"
            onSubmit={(e) => {
              e.preventDefault();
              void change(new FormData(e.currentTarget));
            }}
          >
            <label>
              音频 · MP3、M4A 或 WAV，最大 20 MB
              <input type="file" name="file" required accept=".mp3,.m4a,.wav" />
            </label>
            <label>
              声音分类
              <select
                name="soundKind"
                value={kind}
                onChange={(event) => setKind(event.target.value)}
              >
                {soundKinds.map((k) => (
                  <option key={k} value={k}>
                    {soundLabels[k]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              标题
              <input required name="title" maxLength={80} />
            </label>
            <label>
              歌手、演奏者或作者
              <input required name="artist" maxLength={120} />
            </label>
            <label>
              版本
              <input required name="version" maxLength={60} placeholder="例如钢琴演奏版" />
            </label>
            {kind === 'sfx' ? (
              <input type="hidden" name="vocal" value="非音乐" />
            ) : (
              <label>
                类型
                <select name="vocal">
                  <option>器乐</option>
                  <option>人声</option>
                </select>
              </label>
            )}
            <label>
              场景和氛围描述
              <textarea
                name="description"
                minLength={10}
                required
                maxLength={400}
                rows={3}
                placeholder="适合什么画面，情绪如何变化，哪里适合转场？"
              />
            </label>
            <label>
              检索标签
              <input required name="tags" placeholder="用空格或逗号分隔，如 旅行 海边 轻快" />
            </label>
            <label>
              用户可用范围
              <input
                required
                name="usage"
                maxLength={200}
                placeholder="写明允许的用途、署名和限制"
              />
            </label>
            <label>
              来源及授权依据（仅管理员可见）
              <input required name="evidence" maxLength={300} />
            </label>
            <div>
              <input type="checkbox" required name="confirmed" id="music-rights" />
              <label htmlFor="music-rights" style={{ display: 'inline' }}>
                {' '}
                确认有权提供该录音的试听、下载与上述用途
              </label>
            </div>
            {alert}
            <button className="button primary" disabled={busy}>
              {busy ? '正在上传…' : '保存声音草稿'}
            </button>
          </form>
        </Modal>
      )}
    </section>
  );
}
