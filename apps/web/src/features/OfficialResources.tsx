import { ResourceTitle, StorageRate } from './ResourceNav';
import { MusicLibrary } from './MusicLibrary';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownToLine,
  Bookmark,
  Check,
  CodeXml,
  Copy,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderPlus,
  Search,
  Text,
} from 'lucide-react';
import { Markdown } from '../components/MarkdownContent';
import { api, patch } from '../api';
import { Empty, Modal, SearchBox, formatSize } from '../components/UI';
import { useWorkspace } from '../context';
import { usePublication } from '../usePublication';
import type { Catalog } from '../../../../packages/shared/publications';
import { boards, topicFile, type Topic } from './official-resources';

const fileIcons = { md: FileText, txt: Text, csv: FileSpreadsheet, ts: CodeXml, json: FileCode2 };

export function OfficialResources({ openUser }: { openUser: () => void }) {
  const features = useWorkspace().cloud.features;
  const [category, setCategory] = useState('声音');
  const sounds = features?.officialMusic && category === '声音';
  const [query, setQuery] = useState('');
  const remote = !sounds && features?.publications === true;
  const { data, failed, retry } = usePublication<Catalog>('/api/official-resources', remote, 60000);
  const topics = remote ? data?.items : [];
  return (
    <div className="page-scroll">
      <div className="page-content library-page">
        <header className="page-heading">
          <ResourceTitle official />
          <StorageRate official />
        </header>
        <div className="collection-toolbar">
          <div className="tabs" role="group" aria-label="官方资源类别">
            {(features?.officialMusic ? ['声音', '文档'] : ['文档']).map((k) => (
              <button
                key={k}
                aria-pressed={k === (sounds ? '声音' : '文档')}
                className={k === (sounds ? '声音' : '文档') ? 'selected' : ''}
                onClick={() => setCategory(k)}
              >
                {k}
              </button>
            ))}
          </div>
          {sounds && (
            <div className="music-search">
              <SearchBox
                value={query}
                onChange={setQuery}
                placeholder="搜索标题、艺人、场景或氛围…"
              />
            </div>
          )}
        </div>
        {sounds ? (
          <MusicLibrary query={query} setQuery={setQuery} />
        ) : (
          <>
            {failed && (
              <button className="text-button" onClick={retry}>
                资源同步失败，点击重试
              </button>
            )}
            {topics ? (
              topics.length ? (
                <BuiltinFiles topics={topics} openUser={openUser} />
              ) : (
                <Empty icon={<Folder />} title="暂无官方文档" />
              )
            ) : (
              !failed && <p role="status">正在加载资源…</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function BuiltinFiles({ topics, openUser }: { topics: Topic[]; openUser: () => void }) {
  const [query, setQuery] = useState('');
  const w = useWorkspace();
  const [favorites, setFavorites] = useState<string[]>([]);
  const [updating, setUpdating] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api<string[]>('/local/resource-bookmarks', { signal })
      .then((ids) => {
        if (!signal.aborted) setFavorites(ids);
      })
      .catch(() => {
        if (!signal.aborted) w.notify('暂时无法读取收藏');
      })
      .finally(() => {
        if (!signal.aborted) setUpdating(false);
      });
    return () => controller.abort();
  }, [w.notify]);
  const [onlySaved, setOnlySaved] = useState(false);
  const [topicId, setTopicId] = useState<string>();
  const topic = topics.find((t) => t.id === topicId);
  const [category, setCategory] = useState('');
  const close = useCallback(() => setTopicId(undefined), []);
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const visible = topics.filter((t) => {
    if (category && t.board !== category) return false;
    if (onlySaved && !favorites.includes(t.id)) return false;
    const text = [boards[t.board].label, t.title, t.intro, t.format, t.content]
      .join(' ')
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const toggle = async (id: string) => {
    setUpdating(true);
    const ids = await w.perform(() =>
      patch<string[]>('/local/resource-bookmarks', {
        topic: id,
        selected: !favorites.includes(id),
      }),
    );
    if (ids) setFavorites(ids);
    setUpdating(false);
  };
  return (
    <>
      <div className="builtin-toolbar">
        <SearchBox value={query} onChange={setQuery} placeholder="搜索资源…" />
        <select
          aria-label="资源分类"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        >
          <option value="">全部分类</option>
          {Object.entries(boards).map(([id, b]) => (
            <option key={id} value={id}>
              {b.label}
            </option>
          ))}
        </select>
        <button
          className="bookmarks-toggle"
          aria-pressed={onlySaved}
          disabled={updating}
          onClick={() => setOnlySaved(!onlySaved)}
        >
          <Bookmark size={15} fill={onlySaved ? 'currentColor' : 'none'} />
          只看收藏
        </button>
      </div>
      {visible.map((t) => {
        const Icon = fileIcons[t.format];
        const marked = favorites.includes(t.id);
        const action = marked ? '取消收藏' : '收藏';
        return (
          <div className="builtin-file" key={t.id}>
            <button
              className="builtin-open"
              onClick={() => setTopicId(t.id)}
              data-tooltip={t.intro}
            >
              <Icon size={17} />
              <span>{t.title}</span>
              <small>{t.format.toUpperCase()}</small>
            </button>
            <button
              className="icon-button"
              aria-pressed={marked}
              disabled={updating}
              onClick={() => void toggle(t.id)}
              data-tooltip={action}
              aria-label={action + t.title}
            >
              <Bookmark size={16} fill={marked ? 'currentColor' : 'none'} />
            </button>
          </div>
        );
      })}
      {!topics.length ? (
        <Empty icon={<Folder />} title="暂无已发布资源" />
      ) : (
        !visible.length && (
          <Empty
            icon={onlySaved ? <Bookmark /> : <Search />}
            title={onlySaved && !favorites.length ? '还没有收藏资源' : '没有匹配的资源'}
            action={
              <button
                className="text-button"
                onClick={() => {
                  setOnlySaved(false);
                  setCategory('');
                  setQuery('');
                }}
              >
                查看全部资源
              </button>
            }
          />
        )
      )}
      {topic && (
        <TopicDialog
          key={topic.id}
          topic={topic}
          onClose={close}
          openUser={() => {
            close();
            openUser();
          }}
        />
      )}
    </>
  );
}

function TopicDialog({
  topic,
  onClose,
  openUser,
}: {
  topic: Topic;
  onClose: () => void;
  openUser: () => void;
}) {
  const w = useWorkspace();
  const file = useMemo(() => topicFile(topic), [topic]);
  const [hash, setHash] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [intent] = useState(() => crypto.randomUUID());
  useEffect(() => {
    void file
      .arrayBuffer()
      .then((bytes) => crypto.subtle.digest('SHA-256', bytes))
      .then((digest) =>
        setHash(
          Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(''),
        ),
      )
      .catch(() => setHash(''));
  }, [file]);
  const exists = saved || (!!hash && w.cloud.assets.some((a) => a.sha256 === hash));
  const save = async () => {
    setError('');
    setSaving(true);
    try {
      const body = new FormData();
      body.append('file', file);
      await api('/api/assets', {
        method: 'POST',
        headers: { 'x-lightmao-upload-intent': intent },
        body,
      });
      setSaved(true);
      await w.refresh();
      w.notify('已转存到我的资源');
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败，请重试');
    } finally {
      setSaving(false);
    }
  };
  const download = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(topic.content);
      setCopied(true);
    } catch {
      setError('无法访问剪贴板，请选中正文复制。');
    }
  };
  return (
    <Modal
      title={topic.title}
      description={`轻喵官方 · ${boards[topic.board].label} · ${topic.format.toUpperCase()} · ${formatSize(file.size)}`}
      onClose={onClose}
      wide
    >
      <div className="asset-preview topic-preview">
        {topic.colors && (
          <div className="topic-swatches">
            {topic.colors.map((color) => (
              <span key={color}>
                <i style={{ background: color }} />
                {color}
              </span>
            ))}
          </div>
        )}
        {topic.format === 'md' ? (
          <Markdown disallowedElements={['img', 'a']} unwrapDisallowed>
            {topic.content}
          </Markdown>
        ) : (
          <pre className="asset-code">{topic.content}</pre>
        )}
      </div>
      {error && (
        <p role="alert" className="inline-error">
          {error}
        </p>
      )}
      <footer className="topic-actions">
        <button className="button secondary" onClick={() => void copy()}>
          {copied ? <Check size={16} /> : <Copy size={16} />}
          {copied ? '已复制' : '复制内容'}
        </button>
        <button className="button secondary" onClick={download}>
          <ArrowDownToLine size={16} />
          下载
        </button>
        {exists ? (
          <button className="button primary" onClick={openUser}>
            <Check size={16} />
            查看我的资源
          </button>
        ) : (
          <button
            className="button primary"
            disabled={saving || hash === undefined}
            onClick={() => void save()}
          >
            <FolderPlus size={16} />
            {saving ? '保存中…' : '转存到我的资源'}
          </button>
        )}
      </footer>
    </Modal>
  );
}
