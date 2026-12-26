import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { GalleryHorizontalEnd, RefreshCw } from 'lucide-react';
import type { RunEvent } from '../../../../packages/shared/types';
import type { VisualReviewList } from '../../../../packages/shared/visual-review';
import { api } from '../api';
import { useWorkspace } from '../context';
import './visual-review.css';

const VisualReviewDialog = lazy(() => import('./VisualReviewDialog'));

const changedReviews = new Set([
  'review_visual_output',
  'compare_visual_candidates',
  'promote_visual_candidate',
  'request_visual_preference',
]);

// The open conversation only loads authorized metadata. The pixel requests
// belong to the dialog and are cancelled when the account or session changes.
export function useVisualReviews(events: RunEvent[], unavailable: boolean) {
  const w = useWorkspace();
  const s = w.session;
  const project = w.local.projects.find((p) => p.id === s?.projectId);
  const plugins = w.cloud.plugins.filter((p) => p.id === 'perception' || p.id === 'workspace');
  const sessionId = !unavailable && w.local.runtime.visualReviews && project && s?.id;
  const base = sessionId ? '/local/sessions/' + encodeURIComponent(sessionId) : '';
  const scope = JSON.stringify([
    base,
    w.local.runtime.deviceId,
    w.cloud.user.id,
    project?.id,
    project?.revision,
    project?.capabilityPauses,
    plugins.map((p) => [p.id, p.enabled, p.installed]),
  ]);
  const [state, setState] = useState<{
    scope: string;
    data?: VisualReviewList;
    failed?: boolean;
  }>();
  const [selected, setSelected] = useState('');
  const close = useCallback(() => setSelected(''), []);
  const [epoch, setEpoch] = useState(0);
  const reload = useCallback(() => setEpoch((n) => n + 1), []);
  const received = useRef('');
  const latest = events.findLast(
    (e) =>
      e.runId === s?.activeRunId &&
      (e.type === 'visual.preference_requested' ||
        (e.type === 'tool.started' && e.data.name === 'request_visual_preference') ||
        (e.type === 'tool.finished' && changedReviews.has(String(e.data.name)))),
  );
  useEffect(close, [close, scope]);
  useEffect(() => {
    if (!base) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const data = await api<VisualReviewList>(base + '/visual-reviews', {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setState({ scope, data });
        if (data.reviews.some((review) => review.waitingForPreference)) {
          received.current = latest?.id ?? '';
          return;
        }
      } catch {
        if (controller.signal.aborted) return;
        setState((previous) => ({
          scope,
          failed:
            !!latest ||
            (previous?.scope === scope && !!(previous.data?.reviews.length || previous.failed)),
        }));
      }
      // A tool start can reach the client before its human request is persisted.
      if (latest && latest.id !== received.current && latest.type !== 'tool.finished')
        timer = setTimeout(read, 1200);
    };
    void read();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    base,
    scope,
    latest,
    s?.activeRunId,
    s?.messages.length,
    epoch,
    w.cloud.agentModelRouting?.revision,
    w.cloud.model.modelId,
    w.local.personalModel?.revision,
  ]);

  const current = base && state?.scope === scope ? state : undefined;
  const data = current?.data;
  const reviews = data?.reviews ?? [];
  const pending = reviews.find(
    (review) =>
      review.waitingForPreference && !data?.preferences.some((p) => p.reviewId === review.id),
  );
  const review = reviews.find((r) => r.id === selected);
  const visionHint =
    data &&
    [
      data.directVision === undefined
        ? ''
        : data.directVision
          ? '主模型可直接读取图片'
          : '主模型未启用图片直读',
      data.available === undefined
        ? ''
        : data.available
          ? '独立视觉评审已启用，调用会消耗额度'
          : '独立视觉评审未启用',
    ]
      .filter(Boolean)
      .join(' · ');

  return {
    visionHint,
    entry: current?.failed ? (
      <button
        className="icon-button"
        data-tooltip="视觉评审加载失败，重试"
        aria-label="重新加载视觉评审"
        onClick={reload}
      >
        <RefreshCw size={16} />
      </button>
    ) : (
      reviews.length > 0 && (
        <button
          type="button"
          className="vr-entry"
          aria-haspopup="dialog"
          data-tooltip={`查看本会话的视觉评审（${reviews.length}）`}
          aria-label="查看视觉评审"
          onClick={() => {
            setSelected((pending ?? reviews[0]).id);
            reload();
          }}
        >
          <GalleryHorizontalEnd size={16} />
          <span>视觉评审</span>
        </button>
      )
    ),
    request: pending && (
      <div className="vr-request" role="status">
        <GalleryHorizontalEnd size={17} aria-hidden="true" />
        <span data-tooltip={pending.requestedPreference}>
          {pending.requestedPreference || '请确认视觉偏好'}
        </span>
        <button
          type="button"
          className="button primary small-button"
          aria-haspopup="dialog"
          onClick={() => {
            setSelected(pending.id);
            reload();
          }}
        >
          选择方案
        </button>
      </div>
    ),
    dialog: data && review && (
      <Suspense fallback={null}>
        <VisualReviewDialog
          key={scope}
          data={data}
          review={review}
          base={base}
          select={setSelected}
          close={close}
          reload={reload}
        />
      </Suspense>
    ),
  };
}
