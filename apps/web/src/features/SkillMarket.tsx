import { useEffect, useState } from 'react';
import { BookOpen, Check, Code2, Download, FlaskConical, Palette, Search } from 'lucide-react';
import type { SkillMarketEntry } from '../../../../packages/shared/types';
import { api, ApiError } from '../api';
import { Empty, SearchBox, Spinner } from '../components/UI';
import { skillSize } from './SkillResources';
import './skill-market.css';

const icons = { 策划: BookOpen, 程序: Code2, 美术: Palette, 测试: FlaskConical, 自定义: BookOpen };

export function SkillMarket({
  installed,
  busyId,
  onDownload,
  onShowInstalled,
}: {
  installed: ReadonlySet<string | undefined>;
  busyId: string;
  onDownload: (entry: SkillMarketEntry) => void;
  onShowInstalled: () => void;
}) {
  const [entries, setEntries] = useState<SkillMarketEntry[]>();
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api<SkillMarketEntry[]>('/api/skill-market', { signal: controller.signal })
      .then((value) => setEntries(value))
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setError(
          reason instanceof ApiError && reason.status === 404
            ? '当前服务未提供技能市场。'
            : '暂时无法载入技能市场，请检查连接后重试。',
        );
      });
    return () => controller.abort();
  }, [attempt]);

  const needle = query.trim().toLowerCase();
  const list = (entries ?? []).filter(({ name, description, category, publisher }) =>
    [name, description, category, publisher].some((text) => text.toLowerCase().includes(needle)),
  );

  return (
    <section className="skill-market" aria-labelledby="skill-market-heading">
      <div className="skill-market-toolbar">
        <div>
          <h2 id="skill-market-heading">技能市场</h2>
          <p>发现 LightMao 发布的技能包，下载到当前设备。</p>
        </div>
        <SearchBox value={query} onChange={setQuery} placeholder="搜索市场技能…" />
      </div>
      {error ? (
        <div className="skill-market-notice">
          <p role="alert">{error}</p>
          <button
            className="button secondary"
            onClick={() => {
              setError('');
              setEntries(undefined);
              retry((value) => value + 1);
            }}
          >
            重试
          </button>
        </div>
      ) : !entries ? (
        <div className="skill-market-notice" role="status">
          <Spinner /> 正在载入技能市场…
        </div>
      ) : !list.length ? (
        <Empty
          icon={<Search size={24} />}
          title={needle ? '没有匹配的市场技能' : '暂无可下载的技能'}
          description={needle ? '试试技能名称、用途或分类。' : '新发布的技能会显示在这里。'}
        />
      ) : (
        <div className="skill-market-list">
          {list.map((entry) => {
            const Icon = icons[entry.category] ?? BookOpen;
            const ready = installed.has(entry.sha256);
            return (
              <article className="skill-market-row" key={entry.id}>
                <span className="skill-market-icon" aria-hidden="true">
                  <Icon size={20} />
                </span>
                <div className="skill-market-body">
                  <div className="skill-market-entry-title">
                    <h3>{entry.name}</h3>
                    <span>{entry.category}</span>
                  </div>
                  <p>{entry.description}</p>
                  <small>
                    {entry.publisher} · v{entry.version} · {entry.fileCount} 个文件 ·{' '}
                    {skillSize(entry.totalBytes)}
                  </small>
                </div>
                <div className="skill-market-entry-actions">
                  {ready ? (
                    <>
                      <span className="skill-market-installed">
                        <Check size={14} /> 已安装
                      </span>
                      <button className="button secondary" onClick={onShowInstalled}>
                        查看本机
                      </button>
                    </>
                  ) : (
                    <button
                      className="button secondary"
                      disabled={!!busyId}
                      onClick={() => onDownload(entry)}
                    >
                      {busyId === entry.id ? <Spinner /> : <Download size={15} />}
                      {busyId === entry.id ? '正在下载…' : '下载安装'}
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
