import { useLayoutEffect, useState } from 'react';
import { CircleDot, Pause, Play, Square, Trash2 } from 'lucide-react';
import { recordingLimits } from '../../../../packages/shared/skill-recording';
import type { BrowserPanelEvent, BrowserProfile } from '../desktop';
import { SkillRecorder } from './SkillRecorder';

type Snapshot = Extract<BrowserPanelEvent, { type: 'recording' }>;
type Command = 'record-start' | 'record-pause' | 'record-resume' | 'record-stop' | 'record-discard';

// This component is keyed to one manual tab. The native view owns the recording
// and stops it on layout(null), even if the renderer has already unmounted.
export function BrowserSkillRecording({
  token,
  profile,
  active,
  available,
}: {
  token: string;
  profile: BrowserProfile;
  active: boolean;
  available: boolean;
}) {
  const api = window.lightmaoDesktop!.browserPanel!;
  const [confirming, confirm] = useState(false);
  const [snapshot, update] = useState<Snapshot>();
  const [review, showReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const stopped = snapshot?.state === 'stopped';
  const paused = snapshot?.state === 'paused';

  useLayoutEffect(
    () =>
      api.subscribe((event) => {
        if (event.token !== token || event.type !== 'recording') return;
        confirm(false);
        if (event.state === 'stopped' && !event.steps.length) {
          update(undefined);
          if (event.reason) setError(event.reason);
          return;
        }
        update(event);
        // A hidden tab's automatic stop must never open a modal over a different tab.
        if (event.state === 'stopped' && !event.reason) showReview(true);
      }),
    [api, token],
  );
  useLayoutEffect(() => {
    if (!active) confirm(false);
  }, [active]);

  const clear = () => {
    showReview(false);
    update(undefined);
    confirm(false);
    setError('');
  };
  const command = async (op: Command) => {
    setBusy(true);
    setError('');
    try {
      await api.command(op, token);
    } catch {
      setError('无法切换录制状态，请确认当前网页可见后重试。');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {!snapshot && (
        <button
          type="button"
          className="browser-record-trigger"
          aria-label="录制技能"
          aria-expanded={confirming}
          disabled={busy || !available}
          data-tooltip="录制当前网页的操作"
          onClick={() => {
            setError('');
            confirm(!confirming);
          }}
        >
          <CircleDot size={16} />
          <span>录制技能</span>
        </button>
      )}
      {(confirming || snapshot || error) && (
        <div className="browser-record-bar" role="group" aria-label="网页技能录制">
          {error && <span role="alert">{error}</span>}
          {error && !snapshot && !confirming && (
            <button type="button" onClick={clear}>
              关闭提示
            </button>
          )}
          {confirming && (
            <>
              <span>
                仅记录当前标签页的操作和控件名称，不记录输入值。切换标签页或收起面板时自动结束。最多录制{' '}
                {recordingLimits.actions} 步或 {recordingLimits.durationMs / 60000} 分钟。
              </span>
              <button type="button" disabled={busy} onClick={clear}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || !available}
                onClick={() => void command('record-start')}
              >
                开始录制
              </button>
            </>
          )}
          {snapshot && (
            <>
              <span role="status">
                <CircleDot
                  size={15}
                  className={snapshot.state === 'recording' ? 'recording-live' : undefined}
                />
                {stopped ? snapshot.reason || '已结束' : paused ? '已暂停' : '录制中'}
                {!stopped && <> · {snapshot.steps.length} 步</>}
                {!stopped && !!snapshot.steps.length && (
                  <span className="browser-record-last">{snapshot.steps.at(-1)?.note}</span>
                )}
              </span>
              <button
                type="button"
                disabled={busy}
                aria-label="丢弃录制"
                data-tooltip="丢弃录制"
                onClick={() => (stopped ? clear() : void command('record-discard'))}
              >
                <Trash2 size={15} />
              </button>
              {stopped ? (
                <button type="button" className="primary" onClick={() => showReview(true)}>
                  检查步骤
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void command(paused ? 'record-resume' : 'record-pause')}
                  >
                    {paused ? <Play size={14} /> : <Pause size={14} />}
                    {paused ? '继续' : '暂停'}
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => void command('record-stop')}
                  >
                    <Square size={13} />
                    结束录制
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}
      {/* This is a portal. An Agent selecting another tab must not reset reviewed steps. */}
      {review && stopped && (
        <SkillRecorder
          initialActions={snapshot.steps}
          browserProfile={profile}
          onSaved={clear}
          onClose={clear}
        />
      )}
    </>
  );
}
