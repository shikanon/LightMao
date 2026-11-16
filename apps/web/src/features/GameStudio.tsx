import { lazy, Suspense, useEffect, useState, useRef } from 'react';
import { Play, X, Gamepad2 } from 'lucide-react';
import { useWorkspace } from '../context';
import { api, downloadBrowserBuild, post, patch } from '../api';
import { PageHeading, Spinner } from '../components/UI';
import { GameAssetSlotsPanel } from './GameAssetSlots';
import { useBrowserPreview } from './useBrowserPreview';
import { useMediaUrl } from './useMediaUrl';
import type {
  BrowserGameVersion,
  BrowserGameShelfEntry,
  GamePreview,
  PlaytestJob,
  Project,
  SessionView,
} from '../../../../packages/shared/types';
const Engines = lazy(() => import('./Engines'));
function Screenshot({
  id,
  capture,
  label = '本次自动试玩的实际画面',
}: {
  id: string;
  capture?: string;
  label?: string;
}) {
  const query = capture ? '?capture=' + encodeURIComponent(capture) : '';
  const { url, error } = useMediaUrl(`/local/playtests/${id}/screenshot${query}`);
  return url ? (
    <img className="playtest-screenshot" src={url} alt={label} />
  ) : (
    <span role={error ? 'alert' : 'status'}>{error || '正在读取截图…'}</span>
  );
}

function BrowserGameShelf({
  busy,
  openVersion,
  latestPlaytestId,
}: {
  busy: boolean;
  openVersion: (version: BrowserGameVersion) => void;
  latestPlaytestId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [games, setGames] = useState<BrowserGameShelfEntry[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api<BrowserGameShelfEntry[]>('/local/browser-games', { signal: controller.signal }).then(
      (rows) => {
        if (!controller.signal.aborted) {
          setGames(rows);
          setError('');
        }
      },
      (failure) => {
        if (!controller.signal.aborted) setError(failure.message);
      },
    );
    return () => controller.abort();
  }, [open, latestPlaytestId]);
  return (
    <details
      className="asset-slot-panel studio-game-shelf"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>最近可回玩的作品</summary>
      {open && (
        <div className="studio-game-shelf-items">
          {error ? (
            <p className="inline-error" role="alert">
              {error}
            </p>
          ) : !games ? (
            <p role="status">正在读取作品…</p>
          ) : games.length === 0 ? (
            <p className="form-hint">完成浏览器自动试玩后，可以从这里回玩通过检查的构建。</p>
          ) : (
            games.map((game) => (
              <button
                key={game.projectId}
                type="button"
                className="studio-game-card"
                aria-label={`回玩 ${game.name}`}
                disabled={busy}
                onClick={() => openVersion(game)}
              >
                <span className="studio-game-cover">
                  {game.hasScreenshot ? (
                    <Screenshot
                      key={game.playtestId}
                      id={game.playtestId}
                      label="该构建的自动试玩封面"
                    />
                  ) : (
                    <Gamepad2 size={28} aria-hidden="true" />
                  )}
                </span>
                <strong>{game.name}</strong>
                <span className="form-hint">
                  自动试玩通过 ·{' '}
                  <code title={game.sourceSha256}>{game.sourceSha256.slice(0, 8)}</code>
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </details>
  );
}

type ReplayState = { previewId: string; baseline: PlaytestJob; job: PlaytestJob };
const replayStatus = {
  running: '正在按历史流程试玩…',
  passed: '自动检查通过',
  failed: '复验未通过',
  interrupted: '复验已中断',
} satisfies Record<PlaytestJob['status'], string>;

function ReplayEvidence({
  baseline,
  job,
  offline,
  stop,
}: {
  baseline: PlaytestJob;
  job: PlaytestJob;
  offline: boolean;
  stop: () => void;
}) {
  const [selected, setSelected] = useState('');
  const captures = (job.captureTargets ?? [])
    .filter(
      (target) =>
        target.evidence?.captureId &&
        baseline.captureTargets?.some(
          (before) => before.id === target.id && before.evidence?.captureId,
        ),
    )
    .map((target) => ({ value: 'target:' + target.id, label: target.id }));
  if (
    job.stopEvidence?.satisfied &&
    job.stopEvidence.match?.captureId &&
    baseline.stopEvidence?.satisfied &&
    baseline.stopEvidence.match?.captureId
  )
    captures.push({ value: 'stop', label: '同一试玩停点' });
  const capture = captures.find((item) => item.value === selected)?.value ?? captures[0]?.value;
  const asset = job.replay?.expectedAsset;
  const received =
    asset &&
    job.resourceLoads?.sourceSha256 === job.sourceSha256 &&
    job.resourceLoads.entries.some(
      (row) => row.path === asset.path && row.httpStatus === 200 && row.sha256 === asset.sha256,
    );
  return (
    <section className="media-job-card studio-replay" aria-label="构建复验结果">
      <header>
        <strong>构建复验</strong>
        <span role="status">{offline ? '正在重新读取进度…' : replayStatus[job.status]}</span>
      </header>
      {job.status === 'running' ? (
        <button type="button" className="text-button" onClick={stop}>
          停止复验
        </button>
      ) : (
        <>
          <p className="form-hint">
            {job.inputActions} 次真实输入 · {job.assertions.filter((a) => a.passed).length}/
            {job.assertions.length} 条断言 · 无模型决策
          </p>
          {job.replay?.change === 'asset-only' && <p>两个构建只差本次槽位的素材文件。</p>}
          {job.replay?.change === 'same-source' && <p>本次复验与基线使用同一构建。</p>}
          {job.replay?.change === 'source-changed' && (
            <p>构建有多处变化或缺少单一槽位凭证。请结合版本差异判断画面变化。</p>
          )}
          {asset && (
            <p className="asset-slot-path">
              <code>{asset.path}</code> ·{' '}
              {received ? '试玩浏览器已收到对应候选' : '本轮未观测到候选的完整文件响应'}
            </p>
          )}
          {job.error && (
            <p className="inline-error" role="alert">
              {job.error}
            </p>
          )}
          {capture ? (
            <>
              <label className="asset-slot-row">
                对照阶段
                <select value={capture} onChange={(event) => setSelected(event.target.value)}>
                  {captures.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="studio-replay-captures">
                {[baseline, job].map((record, i) => (
                  <figure key={record.id}>
                    <figcaption>
                      {i === 0 ? '基线构建' : '当前构建'}{' '}
                      <code title={record.sourceSha256}>{record.sourceSha256.slice(0, 8)}</code>
                    </figcaption>
                    <Screenshot
                      key={capture}
                      id={record.id}
                      capture={capture}
                      label={i === 0 ? '基线构建同阶段截图' : '当前构建同阶段截图'}
                    />
                  </figure>
                ))}
              </div>
            </>
          ) : (
            <p className="form-hint">本次缺少可配对的阶段截图。</p>
          )}
          <p className="form-hint">可根据截图检查实际位置、遮挡与观感，再决定是否撤回素材。</p>
        </>
      )}
    </section>
  );
}

function VersionHistory({
  projectId,
  preview,
  busy,
  replaying,
  latestPlaytestId,
  openVersion,
  copyVersion,
  exportVersion,
  replayVersion,
}: {
  projectId: string;
  preview?: GamePreview;
  busy: boolean;
  replaying: boolean;
  latestPlaytestId?: string;
  openVersion: (version: BrowserGameVersion) => void;
  copyVersion: (version: BrowserGameVersion) => void;
  exportVersion?: (version: BrowserGameVersion) => void;
  replayVersion: (version: BrowserGameVersion) => void;
}) {
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<BrowserGameVersion[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    void api<BrowserGameVersion[]>(`/local/projects/${projectId}/game-versions`, {
      signal: abort.signal,
    })
      .then((rows) => {
        if (!abort.signal.aborted) {
          setVersions(rows);
          setError('');
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [open, projectId, latestPlaytestId]);
  return (
    <details className="asset-slot-panel" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>构建历史与复验</summary>
      {open && (
        <div className="asset-slot-controls">
          {error ? (
            <p role="alert" className="inline-error">
              {error}
            </p>
          ) : !versions ? (
            <p role="status">正在读取历史构建…</p>
          ) : !versions.length ? (
            <p className="form-hint">通过浏览器自动试玩后，构建会出现在这里。</p>
          ) : (
            versions.map((version, index) => (
              <article key={version.playtestId} className="studio-version">
                {index === 0 && version.hasScreenshot && (
                  <button
                    type="button"
                    className="studio-version-cover"
                    aria-label="回玩最近通过的构建"
                    disabled={busy}
                    onClick={() => openVersion(version)}
                  >
                    <Screenshot id={version.playtestId} />
                  </button>
                )}
                <p>
                  <code title={version.sourceSha256}>{version.sourceSha256.slice(0, 8)}</code> ·{' '}
                  <time dateTime={version.endedAt}>
                    {new Date(version.endedAt).toLocaleString()}
                  </time>
                </p>
                <p className="asset-slot-path">{version.entry}</p>
                <div className="asset-slot-row">
                  <button
                    type="button"
                    className="button secondary small-button"
                    disabled={busy}
                    onClick={() => openVersion(version)}
                  >
                    {preview?.historicalPlaytestId === version.playtestId
                      ? '重开此构建'
                      : '回玩此构建'}
                  </button>
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => copyVersion(version)}
                  >
                    复制为新项目
                  </button>
                  {exportVersion && (
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => exportVersion(version)}
                      title="导出通过试玩时冻结的浏览器文件"
                    >
                      下载构建 ZIP
                    </button>
                  )}
                  {version.replayPlaytestId && (
                    <button
                      type="button"
                      className="button secondary small-button"
                      disabled={
                        busy ||
                        replaying ||
                        !preview?.active ||
                        !!preview.historicalPlaytestId ||
                        preview.entry !== version.entry
                      }
                      onClick={() => replayVersion(version)}
                    >
                      用此流程复验当前构建
                    </button>
                  )}
                </div>
              </article>
            ))
          )}
        </div>
      )}
    </details>
  );
}

export default function GameStudio() {
  const w = useWorkspace();
  const initialProject = w.session?.projectId || w.local.projects[0]?.id || '';
  const [tab, setTab] = useState<'preview' | 'tests' | 'engine'>('preview'),
    [selected, setSelected] = useState(initialProject),
    [entry, setEntry] = useState(
      () =>
        w.local.projects.find((p) => p.id === initialProject)?.restoredFrom?.entry || 'index.html',
    ),
    [jobs, setJobs] = useState<PlaytestJob[]>([]),
    [error, setError] = useState(''),
    [acting, setActing] = useState(false),
    [slotBusy, setSlotBusy] = useState(false),
    [shot, setShot] = useState(''),
    [replay, setReplay] = useState<ReplayState>(),
    [replayOffline, setReplayOffline] = useState(false);
  const supportsVersions = w.local.runtime.browserGameVersions === true;
  const supportsLibrary = w.local.runtime.browserGameLibrary === true;
  const { preview, open: openPreview, close: closePreview } = useBrowserPreview(supportsVersions);
  const working = useRef(false);
  const replayAttempt = useRef<{ key: string; requestId: string } | undefined>(undefined);
  const activeReplay = replay?.previewId === preview?.id ? replay : undefined;
  const pendingReplay = replay?.job.status === 'running' ? replay.job.id : undefined;
  const latestPlaytestId = replay?.job.status === 'passed' ? replay.job.id : undefined;
  const busy = acting || slotBusy;
  const supported = w.local.runtime.gamePlaytests === true;
  const project = w.local.projects.find((p) => p.id === selected),
    enabled = w.cloud.plugins.some((p) => p.id === 'playtest' && p.installed && p.enabled);
  useEffect(() => {
    if (!supported || !selected || tab !== 'tests') return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const data = await api<PlaytestJob[]>(`/local/projects/${selected}/playtests`, {
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        setJobs(data);
        if (data.some((v) => v.status === 'running'))
          timer = setTimeout(() => void refresh(), 1800);
      } catch (e) {
        if (!abort.signal.aborted) setError(e instanceof Error ? e.message : '试玩记录暂不可用');
      }
    }
    void refresh();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [selected, tab, supported]);
  useEffect(() => {
    if (!pendingReplay) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const job = await api<PlaytestJob>(`/local/playtests/${pendingReplay}`, {
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        setReplayOffline(false);
        setReplay((prev) => (prev?.job.id === job.id ? { ...prev, job } : prev));
        if (job.status !== 'running') return;
      } catch {
        if (abort.signal.aborted) return;
        setReplayOffline(true);
      }
      timer = setTimeout(() => void refresh(), 1500);
    }
    void refresh();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [pendingReplay]);
  const act = async (work: () => Promise<unknown>) => {
    if (busy || working.current) return;
    working.current = true;
    setActing(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作未完成');
    } finally {
      working.current = false;
      setActing(false);
    }
  };
  const startPreview = (targetEntry: string) =>
    act(() => openPreview(selected, { entry: targetEntry }));
  const openVersion = (version: BrowserGameVersion) =>
    act(async () => {
      await openPreview(version.projectId, { playtestId: version.playtestId });
      if (version.projectId !== selected) {
        setSelected(version.projectId);
        setEntry(version.entry);
        setJobs([]);
        setShot('');
      }
    });
  const replayVersion = (version: BrowserGameVersion) =>
    act(async () => {
      if (
        !preview?.active ||
        preview.historicalPlaytestId ||
        !version.replayPlaytestId ||
        pendingReplay
      )
        return;
      const key = preview.id + ':' + version.replayPlaytestId;
      if (replayAttempt.current?.key !== key)
        replayAttempt.current = { key, requestId: crypto.randomUUID() };
      const comparison = await post<{ baseline: PlaytestJob; job: PlaytestJob }>(
        `/local/projects/${selected}/game-versions/${version.replayPlaytestId}/replay`,
        { previewId: preview.id, requestId: replayAttempt.current.requestId },
      );
      replayAttempt.current = undefined;
      setReplayOffline(false);
      setReplay({ ...comparison, previewId: preview.id });
    });
  const selectProject = (id: string, savedEntry?: string) => {
    void closePreview().catch(() => {});
    setSelected(id);
    setEntry(
      savedEntry || w.local.projects.find((p) => p.id === id)?.restoredFrom?.entry || 'index.html',
    );
    setJobs([]);
    setShot('');
    setError('');
  };
  const copyVersion = (version: BrowserGameVersion) =>
    act(async () => {
      const copy = await post<Project>(
        `/local/projects/${selected}/game-versions/${version.playtestId}/copy`,
      );
      await w.refresh();
      selectProject(copy.id, version.entry);
      w.notify(`已复制到独立项目「${copy.name}」`);
    });
  const startGoal = () =>
    act(async () => {
      if (!supported || !w.local.runtime.workflowModes)
        throw Error('请升级本地 Agent 后使用自动试玩与 Goal。');
      const session = await post<SessionView>('/local/sessions', {
        projectId: selected,
        title: '自动试玩与修复',
      });
      w.openSession(session.id);
      await post(`/local/sessions/${session.id}/runs`, {
        prompt:
          '请检查当前项目，自动试玩核心玩法，验证开局、输入反馈、得分或胜负以及重开；修复发现的问题并实际复验，保存试玩证据。按项目类型选择浏览器或Godot原生链路，缺少能力时在界面请求启用。',
        mode: 'ark',
        workMode: 'goal',
        goalOptions: { evidencePolicy: 'playtest' },
      });
      await w.refresh();
      w.setPage('workspace');
    });
  return (
    <div className="game-studio">
      <PageHeading
        title="运行与验证"
        description="预览可玩作品、查看自动试玩证据，或管理本机引擎。"
      />
      <div className="studio-tabs tabs" role="tablist" aria-label="作品运行方式">
        {(
          [
            ['preview', '作品预览'],
            ['tests', '试玩记录'],
            ['engine', 'Godot 诊断'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            disabled={busy}
            className={tab === id ? 'selected' : ''}
            onClick={() => {
              setTab(id);
              setError('');
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === 'engine' ? (
        <Suspense fallback={<Spinner />}>
          <Engines />
        </Suspense>
      ) : !supported ? (
        <p role="status" className="form-hint">
          当前本地 Agent 需升级后才能预览和自动试玩；Godot 诊断仍可使用。
        </p>
      ) : (
        <div className="studio-body">
          <div className="studio-toolbar">
            <label>
              项目
              <select
                aria-label="作品项目"
                disabled={busy}
                value={selected}
                onChange={(e) => selectProject(e.target.value)}
              >
                {w.local.projects
                  .filter((p) => p.status !== 'archived' && p.access !== 'revoked')
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
            </label>
            <button
              className="button secondary"
              disabled={busy || !project || !w.cloud.arkConfigured}
              onClick={() => void startGoal()}
            >
              <Gamepad2 size={16} />让 Agent 自动试玩并修复
            </button>
            <span className="form-hint">使用已配置模型</span>
          </div>
          {error && (
            <p role="alert" className="workflow-error">
              {error}
            </p>
          )}
          {tab === 'preview' ? (
            <>
              <div className="studio-toolbar">
                <label>
                  浏览器入口
                  <input
                    aria-label="浏览器游戏入口"
                    value={entry}
                    onChange={(e) => setEntry(e.target.value)}
                    placeholder="index.html"
                  />
                </label>
                {!enabled ? (
                  <button
                    className="button secondary"
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        await patch('/api/plugins/playtest', { installed: true, enabled: true });
                        await w.refresh();
                      })
                    }
                  >
                    启用作品预览与自动试玩
                  </button>
                ) : (
                  <button
                    className="button primary"
                    disabled={busy || !project}
                    onClick={() => void startPreview(entry)}
                  >
                    <Play size={16} />
                    {acting
                      ? '正在准备…'
                      : preview?.historicalPlaytestId
                        ? '运行当前工程'
                        : '运行浏览器作品'}
                  </button>
                )}
                {preview?.active && (
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() => void act(closePreview)}
                  >
                    <X size={14} />
                    关闭预览
                  </button>
                )}
              </div>
              <p className="form-hint">
                浏览器预览在独立来源运行，不调用模型。Godot
                原生作品使用自动试玩与引擎诊断；自动检查通过不代表玩家体验已验收。
              </p>
              {enabled && supportsLibrary && (
                <BrowserGameShelf
                  busy={busy}
                  latestPlaytestId={latestPlaytestId}
                  openVersion={(version) => void openVersion(version)}
                />
              )}
              <div className="studio-playable">
                {preview?.active ? (
                  <div className="playable-frame">
                    <iframe
                      title="可玩游戏预览"
                      src={preview.url}
                      sandbox="allow-scripts allow-same-origin allow-pointer-lock"
                      referrerPolicy="no-referrer"
                    />
                    <span>
                      {preview.historicalPlaytestId ? '历史构建' : '当前工程构建'}{' '}
                      <code title={preview.sourceSha256}>{preview.sourceSha256.slice(0, 8)}</code>
                      {' · '}
                      {preview.entry} · 预览保留 15 分钟
                    </span>
                  </div>
                ) : (
                  <div className="studio-empty">
                    <Gamepad2 size={36} />
                    <h2>让作品真正跑起来</h2>
                    <p>在工作台用一句话创建游戏，再在这里运行和查看验证结果。</p>
                  </div>
                )}
                {project && enabled && (
                  <aside className="studio-tools" aria-label="试玩操作台">
                    {!preview?.historicalPlaytestId && (
                      <GameAssetSlotsPanel
                        key={`slots:${selected}`}
                        projectId={selected}
                        sourceSha256={preview?.sourceSha256}
                        disabled={acting}
                        onBusyChange={setSlotBusy}
                        onChanged={(asset) =>
                          openPreview(selected, {
                            entry: preview?.entry || entry,
                            expectedAsset: supportsVersions ? asset : undefined,
                          })
                        }
                      />
                    )}
                    {supportsVersions && (
                      <VersionHistory
                        key={`versions:${selected}`}
                        projectId={selected}
                        preview={preview}
                        busy={busy}
                        replaying={!!pendingReplay}
                        latestPlaytestId={latestPlaytestId}
                        openVersion={(version) => void openVersion(version)}
                        copyVersion={(version) => void copyVersion(version)}
                        exportVersion={
                          supportsLibrary
                            ? (version) => void act(() => downloadBrowserBuild(version))
                            : undefined
                        }
                        replayVersion={(version) => void replayVersion(version)}
                      />
                    )}
                  </aside>
                )}
              </div>
              {activeReplay && (
                <ReplayEvidence
                  key={activeReplay.job.id}
                  baseline={activeReplay.baseline}
                  job={activeReplay.job}
                  offline={replayOffline}
                  stop={() => void act(() => post(`/local/playtests/${activeReplay.job.id}/stop`))}
                />
              )}
            </>
          ) : (
            <div className="playtest-results">
              {!jobs.length && (
                <p className="form-hint">此项目尚无自动试玩记录。可让 Agent 实际试玩并保留证据。</p>
              )}
              {jobs.map((job) => (
                <article key={job.id} className="media-job-card">
                  <header>
                    <strong>
                      {job.replay
                        ? '浏览器构建复验'
                        : job.engineJobId
                          ? 'Godot 原生试玩'
                          : '浏览器试玩'}
                    </strong>
                    <span>
                      {job.status === 'passed'
                        ? '自动检查通过'
                        : job.status === 'running'
                          ? '试玩中'
                          : job.status === 'interrupted'
                            ? '结果未确认'
                            : '未通过'}
                    </span>
                  </header>
                  <p>{job.goal}</p>
                  <p className="form-hint">
                    {job.inputActions} 次实际输入 · {job.steps} 次决策 ·{' '}
                    {job.assertions.filter((a) => a.passed).length}/{job.assertions.length} 条断言
                  </p>
                  {job.error && <p className="workflow-error">{job.error}</p>}
                  {job.screenshotSha256 && (
                    <button
                      className="text-button"
                      onClick={() => setShot(shot === job.id ? '' : job.id)}
                    >
                      {shot === job.id ? '收起截图' : '查看实际截图'}
                    </button>
                  )}
                  {shot === job.id && <Screenshot id={job.id} />}
                  <details>
                    <summary>验收条件与记录</summary>
                    <ul>
                      {job.assertions.map((a, i) => (
                        <li key={i}>
                          {a.passed ? '✓' : '○'} {a.field} {a.op} {String(a.value ?? '')}
                        </li>
                      ))}
                    </ul>
                    <code>{job.id}</code>
                    <p className="form-hint">
                      工程版本：{job.sourceSha256.slice(0, 16)}
                      ；状态数据由游戏报告，实际输入和执行阶段另有记录。
                    </p>
                  </details>
                </article>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
