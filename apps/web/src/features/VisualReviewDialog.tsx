import { useState } from 'react';
import { Columns2, Eye, GripVertical, Image, ScanSearch, Undo2 } from 'lucide-react';
import type {
  VisualChoice,
  VisualFrameView,
  VisualPreference,
  VisualPreferenceScope,
  VisualReviewList,
  VisualReviewView,
} from '../../../../packages/shared/visual-review';
import { api, post } from '../api';
import { formatTime, Modal, Spinner } from '../components/UI';
import { useWorkspace } from '../context';
import { useMediaUrl } from './useMediaUrl';

const roles = { baseline: '原版', candidate: '候选', reference: '参考' };
const scopes = { session: '仅本会话', project: '本项目', global: '所有项目' };
const decisions = {
  baseline: '建议保留原版',
  candidate: '建议采用候选',
  revise: '建议继续修改',
  uncertain: '证据不足',
  pass: '视觉检查通过',
};
const statuses = { met: '符合', gap: '有差距', unknown: '待核对' };

const frameName = (frame: VisualFrameView) => roles[frame.role] + ' · ' + frame.label;
const frameSize = (frame: VisualFrameView) => `${frame.width} × ${frame.height}`;
const frameInfo = (frame: VisualFrameView) =>
  `${frameName(frame)} · ${frameSize(frame)} · SHA-256 ${frame.sha256}`;

function Capture({ source, frame }: { source: string; frame: VisualFrameView }) {
  const { url, error } = useMediaUrl(source);
  const [broken, setBroken] = useState(false);
  if (error || broken) return <span role="alert">{error || '画面无法解码'}</span>;
  return url ? (
    <img src={url} alt={frameName(frame)} draggable={false} onError={() => setBroken(true)} />
  ) : (
    <Spinner />
  );
}

type Mode = 'swipe' | 'pair' | 'single';

function Evidence({ base, review }: { base: string; review: VisualReviewView }) {
  const { frames } = review;
  const baseline = frames.find((f) => f.role === 'baseline');
  const rightStart = frames.find((f) => f.role === 'candidate') ?? baseline;
  const leftStart =
    rightStart === baseline ? (frames.find((f) => f.role === 'reference') ?? baseline) : baseline;
  const [left, setLeft] = useState(leftStart ?? frames[0]);
  const [right, setRight] = useState(rightStart === leftStart ? undefined : rightStart);
  const [mode, setMode] = useState<Mode>(right ? 'swipe' : 'single');
  const [split, setSplit] = useState(50);
  const [retry, setRetry] = useState(0);
  const paired = right && mode !== 'single';
  // Images from different page sizes must never be stretched to fake alignment.
  const aligned = paired && left.width * right.height === right.width * left.height;
  const swipe = mode === 'swipe' && aligned;
  function choose(frame: VisualFrameView, side: 'left' | 'right') {
    if (side === 'left') {
      if (right?.id === frame.id) setRight(left);
      setLeft(frame);
    } else {
      if (left.id === frame.id && right) setLeft(right);
      setRight(frame);
    }
    setSplit(50);
  }
  function selector(frame: VisualFrameView, side: 'left' | 'right') {
    return (
      <select
        aria-label={side === 'left' ? '查看画面' : '对照画面'}
        value={frame.id}
        data-tooltip={frameInfo(frame)}
        onChange={(e) =>
          choose(
            frames.find((f) => f.id === e.target.value)!,
            side,
          )
        }
      >
        {frames.map((frame) => (
          <option key={frame.id} value={frame.id}>
            {frameName(frame)}
          </option>
        ))}
      </select>
    );
  }
  function capture(frame: VisualFrameView) {
    const source = base + '/frames/' + encodeURIComponent(frame.id);
    return <Capture key={source + ':' + retry} source={source} frame={frame} />;
  }
  const sources = new Map(frames.map((frame) => [frame.id, frame]));
  return (
    <div className="vr-grid">
      <div className="vr-artwork">
        <div className="vr-toolbar">
          <div className="vr-switch" role="group" aria-label="画面展示方式">
            <button
              type="button"
              aria-pressed={!!swipe}
              disabled={frames.length < 2}
              onClick={() => {
                if (!right) setRight(frames.find((f) => f.id !== left.id));
                setMode('swipe');
                setSplit(50);
              }}
            >
              <GripVertical size={14} />
              滑动对比
            </button>
            <button
              type="button"
              aria-pressed={!!paired && !swipe}
              disabled={frames.length < 2}
              onClick={() => {
                if (!right) setRight(frames.find((f) => f.id !== left.id));
                setMode('pair');
              }}
            >
              <Columns2 size={14} />
              并排
            </button>
            <button type="button" aria-pressed={!paired} onClick={() => setMode('single')}>
              <Image size={14} />
              单张
            </button>
          </div>
          <button type="button" className="text-button" onClick={() => setRetry((n) => n + 1)}>
            重新载入
          </button>
        </div>
        {left ? (
          <>
            <div className="vr-selectors">
              {selector(left, 'left')}
              {paired && selector(right, 'right')}
            </div>
            <div className={'vr-stage ' + (swipe ? 'vr-swipe' : paired ? 'vr-pair' : '')}>
              <div
                className="vr-frame"
                style={swipe ? { clipPath: `inset(0 ${100 - split}% 0 0)` } : undefined}
              >
                {capture(left)}
              </div>
              {paired && (
                <div
                  className="vr-frame"
                  style={swipe ? { clipPath: `inset(0 0 0 ${split}%)` } : undefined}
                >
                  {capture(right)}
                </div>
              )}
              {swipe && (
                <>
                  <span aria-hidden="true" className="vr-divider" style={{ left: split + '%' }}>
                    <GripVertical size={16} />
                  </span>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    value={split}
                    aria-label="调整画面对比分界"
                    aria-valuetext={`左图 ${split}%，右图 ${100 - split}%`}
                    onChange={(e) => setSplit(Number(e.target.value))}
                  />
                </>
              )}
            </div>
            <p className="vr-note">
              {swipe
                ? '拖动分界线或用方向键对照画面。'
                : paired && !aligned
                  ? '两张画面比例不同，按原比例并排显示。'
                  : paired
                    ? `左图 ${frameSize(left)} · 右图 ${frameSize(right)}`
                    : frameSize(left)}
            </p>
          </>
        ) : (
          <p role="alert">未取得可查看的画面</p>
        )}
      </div>
      <aside className="vr-evidence" aria-label="评审依据">
        <div className="vr-conclusion">
          <strong>
            <ScanSearch size={16} /> {decisions[review.decision]}
          </strong>
          {review.verdict && review.blindLabels && (
            <span>视觉判断 · {decisions[review.verdict]}</span>
          )}
          {review.promoted && <span>候选已应用</span>}
        </div>
        {review.blindLabels && frames.some((frame) => frame.role === 'candidate') && (
          <p className="vr-note">
            盲评中 A 是{roles[review.blindLabels.a]}，B 是{roles[review.blindLabels.b]}。
          </p>
        )}
        {review.basicChecks && (
          <details>
            <summary>本地测量与提示（供评审参考）</summary>
            {Object.entries(review.basicChecks).map(([role, check]) => (
              <div key={role}>
                <strong>
                  {role === 'baseline' ? '原版' : '候选'} ·{' '}
                  {check.passed ? '未发现明显异常' : check.problem}
                </strong>
                {check.frames.map((frame) => (
                  <p key={frame.id}>
                    {frame.viewport.width} × {frame.viewport.height} · {frame.errors} 项错误 · 亮度{' '}
                    {frame.metrics.mean} · 亮度标准差 {frame.metrics.contrast}
                    {frame.browser && ' · 本地加载 ' + frame.browser.loadMs + ' 毫秒'}
                  </p>
                ))}
              </div>
            ))}
          </details>
        )}
        <p>{review.summary}</p>
        {review.findings.map((item, index) => (
          <details key={index} open={index === 0 || item.status === 'gap'}>
            <summary>
              <span data-status={item.status}>{statuses[item.status]}</span>
              {item.criterion}
            </summary>
            <p>{item.observation}</p>
            {item.hypothesis && (
              <p>
                <b>推测</b>
                {item.hypothesis}
              </p>
            )}
            {item.experiment && (
              <p>
                <b>下一步</b>
                {item.experiment}
              </p>
            )}
            <div className="vr-sources">
              {item.evidenceIds.map((id) => {
                const frame = sources.get(id);
                return frame ? (
                  <button
                    type="button"
                    key={id}
                    data-tooltip={frameInfo(frame)}
                    onClick={() => {
                      choose(frame, 'left');
                      setMode('single');
                    }}
                  >
                    <Eye size={13} />
                    {frameName(frame)}
                  </button>
                ) : (
                  <span key={id}>画面缺失</span>
                );
              })}
            </div>
          </details>
        ))}
        {!!review.unknowns.length && (
          <div className="vr-unknown">
            <strong>尚未验证</strong>
            <ul>
              {review.unknowns.map((text, i) => (
                <li key={i}>{text}</li>
              ))}
            </ul>
          </div>
        )}
        <details className="vr-provenance">
          <summary>评审标准与版本</summary>
          <ol>
            {review.criteria.map((text, i) => (
              <li key={i}>{text}</li>
            ))}
          </ol>
          <p>评审模型　{review.modelId}</p>
          <p>原版 SHA-256　{review.sourceSha256}</p>
          {review.candidateSha256 && <p>候选 SHA-256　{review.candidateSha256}</p>}
          {frames.map((f) => (
            <p key={f.id}>{frameInfo(f)}</p>
          ))}
        </details>
      </aside>
    </div>
  );
}

function Feedback({
  review,
  saved,
  busy,
  submit,
  revoke,
}: {
  review: VisualReviewView;
  saved?: VisualPreference;
  busy: boolean;
  submit: (choice: VisualChoice, scope: VisualPreferenceScope, note: string) => void;
  revoke: (preference: VisualPreference) => void;
}) {
  const paired = review.frames.some((f) => f.role === 'candidate');
  const [choice, setChoice] = useState(saved?.choice);
  const [scope, setScope] = useState<VisualPreferenceScope>(saved?.scope ?? 'session');
  const [note, setNote] = useState(saved?.note ?? '');
  const reusable = scope !== 'session';
  const unchanged =
    saved && saved.choice === choice && saved.scope === scope && (saved.note ?? '') === note.trim();
  const valid = choice && !unchanged && (!reusable || note.trim());
  return (
    <form
      className="vr-feedback"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && valid && choice) submit(choice, scope, note.trim());
      }}
    >
      <div className="vr-row">
        <strong>{review.requestedPreference || '你更喜欢哪个方向？'}</strong>
        {saved && (
          <button
            type="button"
            disabled={busy}
            className="text-button"
            onClick={() => revoke(saved)}
          >
            <Undo2 size={14} />
            撤回偏好
          </button>
        )}
      </div>
      <div className="vr-row">
        <div role="group" aria-label="偏好选择" className="vr-options">
          <button
            type="button"
            disabled={busy}
            aria-pressed={choice === 'baseline'}
            onClick={() => setChoice('baseline')}
          >
            {paired ? '更喜欢原版' : '保留原版'}
          </button>
          {paired && (
            <button
              type="button"
              disabled={busy}
              aria-pressed={choice === 'candidate'}
              onClick={() => setChoice('candidate')}
            >
              更喜欢候选
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            aria-pressed={choice === 'neither'}
            onClick={() => setChoice('neither')}
          >
            {paired ? '都需调整' : '原版需调整'}
          </button>
        </div>
        <select
          aria-label="偏好生效范围"
          value={scope}
          disabled={busy}
          onChange={(e) => setScope(e.target.value as VisualPreferenceScope)}
        >
          {Object.entries(scopes).map(([value, title]) => (
            <option key={value} value={value}>
              {title}
            </option>
          ))}
        </select>
      </div>
      <div className="vr-row">
        <textarea
          aria-label="偏好说明"
          value={note}
          disabled={busy}
          required={reusable}
          onChange={(e) => setNote(e.target.value)}
          rows={1}
          maxLength={500}
          placeholder={
            reusable
              ? '请写明后续任务可复用的偏好（必填）'
              : '可补充偏好，例如保留层次，减少装饰（选填）'
          }
        />
        <button className="button primary" disabled={busy || !valid}>
          {busy && <Spinner />}
          {unchanged
            ? '已保存'
            : saved
              ? '更新偏好'
              : review.waitingForPreference
                ? '提交并继续'
                : '保存偏好'}
        </button>
      </div>
      <p className="vr-note">
        {reusable
          ? '偏好说明会用于' + scopes[scope] + '的后续任务，请勿填写敏感信息。'
          : '仅用于本次会话。'}
        提交偏好不会直接替换项目文件。
      </p>
    </form>
  );
}

export default function VisualReviewDialog({
  data,
  review,
  base,
  close,
  select,
  reload,
}: {
  data: VisualReviewList;
  review: VisualReviewView;
  base: string;
  close: () => void;
  select: (id: string) => void;
  reload: () => void;
}) {
  const w = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const saved = data.preferences.find((p) => p.reviewId === review.id);
  const other = data.preferences.filter((p) => p.reviewId !== review.id);
  const endpoint = base + '/visual-reviews/' + encodeURIComponent(review.id);
  async function act(request: () => Promise<unknown>, message: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await request();
      w.notify(message);
      void w.refresh().catch(() => {});
    } catch (e) {
      setError(e instanceof Error ? e.message : '提交失败，请核对当前结果');
    } finally {
      reload();
      setBusy(false);
    }
  }
  const revoke = (p: VisualPreference) =>
    act(
      () => api(base + '/visual-preferences/' + encodeURIComponent(p.id), { method: 'DELETE' }),
      '偏好已撤回',
    );
  return (
    <Modal title="视觉评审" onClose={close} wide>
      <div className="vr-dialog">
        <div className="vr-row vr-heading">
          <strong>{review.objective}</strong>
          <select
            aria-label="评审记录"
            value={review.id}
            disabled={busy}
            onChange={(e) => {
              select(e.target.value);
              setError('');
            }}
          >
            {data.reviews.map((r, i) => (
              <option key={r.id} value={r.id}>
                {r.waitingForPreference && !data.preferences.some((p) => p.reviewId === r.id)
                  ? '待确认 · '
                  : ''}
                {formatTime(r.createdAt)} · 第 {data.reviews.length - i} 条
              </option>
            ))}
          </select>
        </div>
        <Evidence key={review.id} review={review} base={endpoint} />
        {error && <p role="alert">{error}</p>}
        <Feedback
          key={review.id + '-' + (saved?.createdAt ?? '')}
          review={review}
          saved={saved}
          busy={busy}
          revoke={revoke}
          submit={(choice, scope, note) =>
            void act(
              () =>
                post<VisualPreference>(endpoint + '/preference', {
                  choice,
                  scope,
                  ...(note && { note }),
                }),
              '视觉偏好已保存',
            )
          }
        />
        {!!other.length && (
          <details className="vr-other">
            <summary>其他生效中的偏好（{other.length}）</summary>
            {other.map((p) => (
              <div className="vr-row" key={p.id}>
                <span>
                  {scopes[p.scope]} ·{' '}
                  {p.note ||
                    { baseline: '保留原版', candidate: '选择候选', neither: '需要调整' }[p.choice]}
                </span>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => void revoke(p)}
                >
                  撤回
                </button>
              </div>
            ))}
          </details>
        )}
      </div>
    </Modal>
  );
}
