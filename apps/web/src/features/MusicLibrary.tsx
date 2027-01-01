import { useEffect, useRef, useState } from 'react';
import {
  Check,
  CloudDownload,
  Download,
  FolderSearch,
  Music2,
  Pause,
  Play,
  Search,
  X,
} from 'lucide-react';
import { SoundFilters } from './ResourceNav';
import {
  soundLabels,
  trackKind,
  type SoundKind,
  musicPath,
  musicFileName,
  searchMusic,
  verifiedMusicFile,
  type MusicCatalog,
  type MusicTrack,
} from '../../../../packages/shared/music';
import { authenticatedFetch, post, responseError } from '../api';
import { usePublication } from '../usePublication';
import { useWorkspace } from '../context';
import { currentCapabilities, skillState } from './capability-state';

import './music-library.css';

const seconds = (s: number) =>
  s < 10
    ? Number(s.toFixed(2)) + ' 秒'
    : Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
export function MusicLibrary({
  query,
  setQuery,
}: {
  query: string;
  setQuery: (query: string) => void;
}) {
  const player = useRef<HTMLAudioElement>(null);
  const [paused, setPaused] = useState(true);
  const w = useWorkspace();
  const { data, failed, retry } = usePublication<MusicCatalog>(musicPath, true, 60000);
  const [filter, setFilter] = useState<SoundKind>();
  const [playableOnly, setPlayableOnly] = useState(false);
  const [local, setLocal] = useState(new Map<string, File>());
  const [busy, setBusy] = useState('');
  const [playing, setPlaying] = useState<{ track: MusicTrack; url: string }>();
  const picker = useRef<HTMLInputElement>(null);
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    const c = (lifetime.current = new AbortController());
    return () => c.abort();
  }, []);
  useEffect(
    () => () => {
      if (playing) URL.revokeObjectURL(playing.url);
    },
    [playing],
  );
  const items = data?.items ?? [];
  useEffect(() => {
    if (
      playing &&
      !data?.items.some((t) => t.id === playing.track.id && t.sha256 === playing.track.sha256)
    )
      setPlaying(undefined);
  }, [data, playing]);
  const matches = searchMusic(
    items.filter((t) => !filter || trackKind(t) === filter),
    query,
  );
  const playable = (t: MusicTrack) => t.available || local.has(t.sha256);
  const recordings = matches.filter(playable);
  const references = matches.filter((t) => !playable(t));
  const visible = playableOnly ? recordings : [...recordings, ...references];
  const context = currentCapabilities(w);
  const skill = w.skills.find(
    (t) => t.origin === 'local' && t.slug === 'music-search' && skillState(t, context).active,
  );
  const fallback = () => {
    if (!skill) return w.setPage('skills');
    const task =
      '官方声音库没有合适的版本，请使用 Music Search 在音乐平台查找与以下需求匹配的曲目，只查曲目资料，列出歌手、版本、来源和推荐理由。\n' +
      (filter ? soundLabels[filter] + ' ' : '') +
      query.trim();
    void w.newSession(undefined, undefined, undefined, { skillId: skill.id, task });
  };
  const match = async (files: File[]) => {
    setBusy('local');
    await w.perform(async () => {
      const next = new Map(local);
      let hits = 0;
      for (const file of files) {
        if (lifetime.current.signal.aborted) return;
        const candidates = items.filter((t) => !t.available && t.size === file.size);
        for (const t of candidates)
          if (await verifiedMusicFile(file, t)) {
            next.set(t.sha256, file);
            hits++;
            break;
          }
      }
      setLocal(next);
      w.notify(
        hits ? '匹配到 ' + hits + ' 个本机版本，未上传音频' : '没有找到与参考版本完全相同的文件',
      );
    });
    setBusy('');
  };
  const action = async (track: MusicTrack, mode: 'play' | 'download' | 'save') => {
    if (mode === 'play' && playing?.track.id === track.id && player.current) {
      if (player.current.paused)
        await player.current.play().catch(() => w.notify('当前设备无法播放此音频'));
      else player.current.pause();
      return;
    }
    const url = musicPath + '/' + track.id;
    const signal = lifetime.current.signal;
    setBusy(track.id);
    await w.perform(async () => {
      if (mode === 'save') {
        await post(url + '/save', {});
        await w.refresh();
        w.notify('已转存至我的资源');
        return;
      }
      let file: Blob | undefined = local.get(track.sha256);
      if (!file && track.available) {
        const response = await authenticatedFetch(url + '/audio', { signal });
        if (!response.ok) throw await responseError(response);
        file = await response.blob();
      }
      if (!file || !(await verifiedMusicFile(file, track)))
        throw Error('音乐文件与目录记录不一致，请刷新重试');
      if (signal.aborted) return;
      const src = URL.createObjectURL(file);
      if (mode === 'play') setPlaying({ track, url: src });
      else {
        const link = document.createElement('a');
        link.href = src;
        link.download = musicFileName(track);
        link.click();
        setTimeout(() => URL.revokeObjectURL(src), 30000);
      }
    });
    setBusy('');
  };
  return (
    <div className="lm-music">
      <SoundFilters value={filter} onChange={setFilter}>
        <label>
          <input
            type="checkbox"
            checked={playableOnly}
            onChange={(e) => setPlayableOnly(e.target.checked)}
          />
          仅可试听
        </label>
      </SoundFilters>
      <input
        ref={picker}
        type="file"
        hidden
        multiple
        accept=".mp3,.wav,.m4a"
        aria-label="选择本机音乐"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) void match(files);
        }}
      />
      {failed ? (
        <button className="text-button" onClick={retry}>
          同步声音库失败，点击重试
        </button>
      ) : !data ? (
        <p role="status">正在加载声音库…</p>
      ) : null}
      {visible.map((t, index) => {
        const saved = w.cloud.assets.some((a) => a.sha256 === t.sha256);
        const active = playing?.track.id === t.id;
        const ready = playable(t);
        return (
          <div key={t.id}>
            {index === recordings.length && (
              <div className="reference-heading">
                <span>选曲参考 · {references.length} 首</span>
                <button
                  className="text-button"
                  disabled={!!busy}
                  onClick={() => picker.current?.click()}
                  data-tooltip="选择已获授权的文件，在本机匹配后试听，不上传音频"
                >
                  <FolderSearch size={14} />
                  {busy === 'local' ? '匹配中…' : '匹配本机音乐'}
                </button>
              </div>
            )}
            <article className="music-row" data-active={active}>
              {ready ? (
                <button
                  className="music-play"
                  aria-label={(active && !paused ? '暂停 ' : '试听 ') + t.title}
                  disabled={!!busy}
                  onClick={() => void action(t, 'play')}
                >
                  {active && !paused ? (
                    <Pause size={15} fill="currentColor" />
                  ) : (
                    <Play size={15} fill="currentColor" />
                  )}
                </button>
              ) : (
                <span className="music-note">
                  <Music2 size={17} />
                </span>
              )}
              <div className="music-info">
                <h3 data-tooltip={t.title + ' · ' + t.version + ' · ' + t.usage}>{t.title}</h3>
                <div>
                  {t.artist}
                  {!t.available && (ready ? ' · 已匹配本机音频' : ' · ' + t.version)}
                </div>
              </div>
              <div className="music-tags">
                {!filter && (
                  <button className="music-kind" onClick={() => setFilter(trackKind(t))}>
                    {soundLabels[trackKind(t)]}
                  </button>
                )}
                {t.tags.slice(0, filter ? 3 : 2).map((tag) => (
                  <button key={tag} onClick={() => setQuery(tag)}>
                    {tag}
                  </button>
                ))}
              </div>
              <time>{seconds(t.seconds)}</time>
              <div className="music-actions">
                {t.available && (
                  <button
                    className="text-button"
                    disabled={!!busy || saved}
                    onClick={() => void action(t, 'save')}
                    data-tooltip={saved ? '已在我的资源中' : '转存到我的资源'}
                  >
                    {saved ? <Check size={15} /> : <CloudDownload size={16} />}
                    {saved ? '已转存' : '转存'}
                  </button>
                )}
                {ready ? (
                  <button
                    className="text-button"
                    disabled={!!busy}
                    onClick={() => void action(t, 'download')}
                  >
                    <Download size={15} />
                    下载
                  </button>
                ) : (
                  <span>仅供参考</span>
                )}
              </div>
            </article>
          </div>
        );
      })}
      {data && !visible.length && (
        <p className="music-empty" role="status">
          {query.trim()
            ? '未找到匹配的曲目。'
            : playableOnly
              ? '暂无可试听的声音'
              : '该分类暂无声音'}
          {playableOnly && references.length > 0 && (
            <button className="text-button" onClick={() => setPlayableOnly(false)}>
              查看选曲参考
            </button>
          )}
        </p>
      )}
      {data && !!query.trim() && filter !== 'sfx' && (
        <div className="music-fallback">
          {visible.length ? '没有合适的版本？' : null}
          {!skill && '启用 Music Search 后可跨平台查找。'}
          <button className="text-button" disabled={w.creatingSession} onClick={fallback}>
            <Search size={14} />
            {skill ? '用 Music Search 继续找' : '管理技能'}
          </button>
        </div>
      )}
      {playing && (
        <div className="music-player">
          <strong>{playing.track.title}</strong>
          <audio
            ref={player}
            key={playing.url}
            controls
            autoPlay
            src={playing.url}
            onPlay={() => setPaused(false)}
            onPause={() => setPaused(true)}
            onEnded={() => setPaused(true)}
            onError={() => w.notify('当前设备无法播放此音频')}
          />
          <button
            aria-label="关闭试听"
            className="icon-button"
            onClick={() => setPlaying(undefined)}
          >
            <X size={15} />
          </button>
        </div>
      )}
    </div>
  );
}
