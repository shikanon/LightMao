import { useEffect, useState } from 'react';
import type { SkillMarketEntry } from '../../../../packages/shared/types';
import {
  skillInScope,
  skillScope,
  type ExpertTeamId,
} from '../../../../packages/shared/expert-teams';
import { api, ApiError } from '../api';
import { Check } from 'lucide-react';
import { CatalogIcon, catalogSummary } from './CatalogIcon';
import { CapabilityGroups } from './CapabilityCard';
import { Empty, Spinner } from '../components/UI';
import { skillSize } from './SkillResources';
import './skill-market.css';

export function SkillMarket({
  query,
  clearQuery,
  teamId,
  installed,
  busyId,
  onDownload,
  onShowLibrary,
}: {
  query: string;
  clearQuery: () => void;
  teamId?: ExpertTeamId;
  installed: ReadonlySet<string | undefined>;
  busyId: string;
  onDownload: (entry: SkillMarketEntry) => void;
  onShowLibrary: (source: 'all' | 'local') => void;
}) {
  const [entries, setEntries] = useState<SkillMarketEntry[]>();
  const [error, setError] = useState('');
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
            : '暂时无法载入技能市场。',
        );
      });
    return () => controller.abort();
  }, [attempt]);

  const needle = query.trim().toLowerCase();
  const list = (entries ?? []).filter((entry) => {
    const specialized = skillScope(entry).kind === 'expert-team';
    if (teamId ? !specialized || !skillInScope(entry, '', teamId) : specialized) return false;
    return [entry.id, entry.name, entry.description, catalogSummary(entry.id) || '', entry.category, entry.publisher, entry.featured ? '精选 优质' : ''].some((text) =>
      text.toLowerCase().includes(needle),
    );
  });

  return (
    <section className="skill-market" aria-label="技能市场">
      {entries && <span className="sr-only" role="status">共 {list.length} 项技能</span>}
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
          <button type="button" className="text-button" onClick={() => onShowLibrary('all')}>
            查看我的技能
          </button>
        </div>
      ) : !entries ? (
        <div className="skill-market-notice" role="status">
          正在载入技能市场…
        </div>
      ) : !list.length ? (
        <Empty
          title={needle ? '没有匹配的市场技能' : '暂无可下载的技能'}
          action={needle
            ? <button className="button secondary" onClick={clearQuery}>清空关键词</button>
            : <button className="button secondary" onClick={() => onShowLibrary('all')}>查看我的技能</button>}
        />
      ) : (
        <CapabilityGroups key={needle} items={list} category={(entry) => entry.category} order={[]}>
          {(entry) => {
            const ready = installed.has(entry.sha256);
            const action = ready ? '查看本机' : busyId === entry.id ? '正在下载…' : '安装';
            const details = `${entry.publisher} · v${entry.version} · ${entry.fileCount} 个文件 · ${skillSize(entry.totalBytes)}`;
            return (
              <article className="skill-market-row" key={entry.id} aria-label={entry.name}>
                <CatalogIcon id={entry.id} />
                <div className="skill-market-body" data-tooltip={entry.description + '\n' + details}>
                  <div className="skill-market-title">
                    <h3 id={`market-title-${entry.id}`}>{entry.name}</h3>
                    {entry.featured && <span>精选</span>}
                  </div>
                  <p>{catalogSummary(entry.id, entry.description)}</p>
                  <small className="catalog-sr">{details}</small>
                </div>
                <button
                  type="button"
                  className={ready ? 'catalog-action' : 'catalog-action market-install'}
                  aria-label={action}
                  aria-describedby={`market-title-${entry.id}`}
                  data-tooltip={ready ? '已安装 · 查看本机' : undefined}
                  disabled={!!busyId}
                  onClick={() => (ready ? onShowLibrary('local') : onDownload(entry))}
                >
                  {ready ? (
                    <>
                      <Check size={17} aria-hidden="true" />
                      <span className="catalog-sr">已安装</span>
                    </>
                  ) : busyId === entry.id ? (
                    <Spinner />
                  ) : (
                    '安装'
                  )}
                </button>
              </article>
            );
          }}
        </CapabilityGroups>
      )}
    </section>
  );
}
