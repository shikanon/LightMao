import { useCallback, useEffect, useRef, useState } from 'react';
import { Film } from 'lucide-react';
import { Modal } from '../components/UI';

type Phase = 'ready' | 'starting' | 'recording' | 'saving' | 'done';
type Layout = 'wide' | 'tall' | 'square';
const elapsed = (s: number) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
const message = (error: unknown) => error instanceof Error
  ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
  : '无法导出视频，请刷新预览后重试。';

export function PreviewVideoExport({ url, compact }: { url: string; compact?: boolean }) {
  const api = window.lightmaoDesktop?.previewVideo;
  const [visible, setVisible] = useState(false);
  const [info, setInfo] = useState<{ format: string; seconds?: number }>();
  const [phase, setPhase] = useState<Phase>('ready');
  const [seconds, setSeconds] = useState(30);
  const [layout, setLayout] = useState<Layout>('wide');
  const [audio, setAudio] = useState(true);
  const [time, setTime] = useState(0);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const job = useRef<string | undefined>(undefined);
  const busy = phase !== 'ready' && phase !== 'done';
  const close = useCallback(() => setVisible(false), []);
  useEffect(() => {
    if (!api) return;
    const unsubscribe = api.onProgress((id, state) => {
      if (id === job.current) setPhase(state);
    });
    return () => {
      unsubscribe();
      if (job.current) void api.control(job.current, 'cancel');
      job.current = undefined;
    };
  }, [api]);
  useEffect(() => {
    if (phase !== 'recording') return;
    const start = performance.now();
    const timer = setInterval(() => setTime(Math.min(seconds,
      Math.floor((performance.now() - start) / 1000))), 250);
    return () => clearInterval(timer);
  }, [phase, seconds]);
  if (!api) return null;

  async function show() {
    setVisible(true);
    if (busy || phase === 'done') return;
    setError('');
    setInfo(undefined);
    try {
      const result = await api!.info(url);
      setInfo(result);
      setSeconds(result.seconds ?? 30);
    } catch (e) { setError(message(e)); }
  }
  async function start() {
    if (job.current || !api) return;
    const id = crypto.randomUUID();
    job.current = id;
    setTime(0);
    setError('');
    setPhase('starting');
    try {
      const path = await api.save({ id, url, seconds, layout, audio });
      if (job.current !== id) return;
      if (path) {
        setSaved(path);
        setPhase('done');
        setVisible(true);
      } else setPhase('ready');
    } catch (e) {
      if (job.current !== id) return;
      setError(message(e));
      setPhase('ready');
      setVisible(true);
    } finally {
      if (job.current === id) job.current = undefined;
    }
  }
  const status = phase === 'recording' ? '录制中 ' + elapsed(time) + ' / ' + elapsed(seconds)
    : phase === 'saving' ? '正在保存视频…' : '准备录制…';
  return (
    <div className="preview-video">
      <button type="button" data-tooltip={busy ? status : '导出视频'} aria-label={busy ? status : '导出视频'}
        className={compact ? 'icon-button' : 'button secondary small-button'} onClick={() => void show()}>
        <Film size={15} /> {!compact && (busy ? status : phase === 'done' ? '视频已保存' : '导出视频')}
      </button>
      {visible && (
        <Modal title={phase === 'done' ? '视频已保存' : '导出视频'} onClose={close}>
          <div className="preview-video-form">
            {phase === 'done' ? <>
              <p>{saved}</p>
              <footer>
                <button className="button secondary" onClick={() => setPhase('ready')}>再次导出</button>
                <button className="button primary" onClick={() => { close(); setPhase('ready'); }}>完成</button>
              </footer>
            </> : busy ? <>
              <strong role="status">{status}</strong>
              <progress max={seconds} value={phase === 'recording' ? time : undefined} />
              <p>可以收起此窗口。请保持当前网页预览打开，刷新或关闭预览会取消导出。</p>
              <footer>
                <button className="button secondary" onClick={() => void api.control(job.current!, 'cancel')}>取消导出</button>
                {phase === 'recording' && <button className="button primary" disabled={time < 1}
                  onClick={() => void api.control(job.current!, 'finish')}>结束并保存</button>}
                <button className="button secondary" onClick={close}>收起</button>
              </footer>
            </> : <>
              <p>在独立窗口从头播放，只录制网页。导出耗时约等于播放时长，适合自动播放的作品。</p>
              {info && <>
                <label>画面比例
                  <select value={layout} onChange={e => setLayout(e.target.value as Layout)}>
                    <option value="wide">横屏 16∶9 · 1280 × 720</option>
                    <option value="tall">竖屏 9∶16 · 720 × 1280</option>
                    <option value="square">方形 1∶1 · 1080 × 1080</option>
                  </select>
                </label>
                <label>录制时长（秒，1–600）
                  <input type="number" min={1} max={600} step={1} value={seconds || ''}
                    onChange={e => setSeconds(Number(e.target.value))} />
                </label>
                {info.seconds && <small>识别到作品时长 {elapsed(info.seconds)}</small>}
                <label className="preview-audio"><input type="checkbox" checked={audio}
                  onChange={e => setAudio(e.target.checked)} />包含网页声音</label>
              </>}
              {error && <div className="inline-error" role="alert">{error}</div>}
              <footer>
                <button className="button secondary" onClick={close}>取消</button>
                <button className="button primary" disabled={!info || !Number.isInteger(seconds) || seconds < 1 || seconds > 600}
                  onClick={() => void start()}>{info ? '导出 ' + info.format : '读取预览'}</button>
              </footer>
            </>}
          </div>
        </Modal>
      )}
    </div>
  );
}
