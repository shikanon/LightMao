import { setTimeout as wait } from 'node:timers/promises';
import { randomInt } from 'node:crypto';
import { perceptionInput, type PerceptionJob } from '../../packages/shared/perception.ts';
import {
  verifyVisualVerdict,
  visualVerdictSchema,
} from '../../packages/shared/visual-review-protocol.ts';
import type { VisualFrameView, VisualReviewView } from '../../packages/shared/visual-review.ts';
import { visualHash, type ReviewScope, type ReviewHistory } from './visual-review-history.ts';

export type Sample = VisualFrameView & { bytes: Buffer; mime: 'image/png' | 'image/jpeg' };
export interface ReviewRequest extends ReviewScope {
  apiUrl: string;
  token: string;
  runId: string;
  reviewKey: string;
  sourceSha256: string;
  criteria: string[];
  objective: string;
  frames: Sample[];
  basicChecks?: VisualReviewView['basicChecks'];
}
interface Dispatch {
  id: string;
  flipped: boolean;
  localObservations?: string;
  runId: string;
  inputSha256: string;
  jobId?: string;
  sentAt: string;
}
export class UnsettledReview extends Error {
  basicChecks?: VisualReviewView['basicChecks'];
}

// Construct a blind, bounded text brief from host measurements only. Do not
// disclose file names, artifact ids, raw page errors or experiment identity.
function describeChecks(checks: ReviewRequest['basicChecks'], flipped: boolean) {
  if (!checks) return;
  const sides = flipped ? [checks.candidate, checks.baseline] : [checks.baseline, checks.candidate];
  return sides
    .flatMap((check, side) => {
      if (!check) return [];
      const label = side === 0 ? 'a' : 'b';
      return [
        label + ' 本地提示 ' + (check.problem ?? '未发现明显异常'),
        ...check.frames.map((f, i) =>
          [
            label + '-' + (i + 1),
            f.viewport.width + '×' + f.viewport.height,
            '错误记录 ' + f.errors,
            '平均亮度 ' + f.metrics.mean,
            '亮度标准差 ' + f.metrics.contrast,
            '近黑 ' + f.metrics.nearBlackPercent + '%',
            '近白 ' + f.metrics.nearWhitePercent + '%',
            ...(f.browser
              ? [
                  '本地加载 ' + f.browser.loadMs + ' ms',
                  '操作数 ' + f.browser.actions,
                  '末次操作后画面变化 ' +
                    (f.browser.lastActionChanged === undefined
                      ? '未测'
                      : f.browser.lastActionChanged
                        ? '有'
                        : '无'),
                ]
              : []),
          ].join('，'),
        ),
      ];
    })
    .join('\n');
}

// Durable intent precedes network dispatch. Uncertain POSTs are resolved only
// through the exact owner/request route. Never resubmit because a wait expired.
export async function independentReview(
  history: ReviewHistory,
  r: ReviewRequest,
  signal: AbortSignal,
) {
  const requestId = 'work-review:' + r.reviewKey;
  const { ownerId, sessionId, projectId, sourceSha256, reviewKey: id } = r;
  const prior = history.store.get<Dispatch>('visual-work-dispatch', id, ownerId);
  const pair = r.frames.some((f) => f.role === 'candidate');
  const flipped = prior?.flipped ?? (pair && !!randomInt(2));
  const role = (f: Sample) =>
    f.role === 'reference' ? 'reference' : (f.role === 'candidate') === flipped ? 'a' : 'b';
  const frames = r.frames
    .map((f) => ({ f, id: role(f) + '-' + f.id.split('-').at(-1) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const runId = prior?.runId ?? r.runId;
  // Resume the exact payload of a pending transaction, including pre-upgrade jobs.
  const localObservations = prior
    ? prior.localObservations
    : describeChecks(r.basicChecks, flipped);
  const input = perceptionInput.parse({
    requestId,
    sessionId,
    projectId,
    runId,
    purpose: 'vision',
    question: r.objective,
    frames: frames.map(({ id, f }) => ({
      id,
      seconds: 0,
      mime: f.mime,
      data: f.bytes.toString('base64'),
    })),
    visualReview: {
      version: 'visual-review-v1',
      mode: pair ? 'pair' : 'single',
      criteria: r.criteria,
      ...(localObservations && { localObservations }),
    },
    sourceVersion: sourceSha256,
  });
  const inputSha256 = visualHash({ ...input, requestId: undefined });
  const intent: Dispatch = prior ?? {
    id,
    flipped,
    localObservations,
    runId,
    inputSha256,
    sentAt: new Date().toISOString(),
  };
  if (intent.inputSha256 !== inputSha256) throw Error('评审参数发生漂移，不重用原回执');
  const network = async (path: string, post = false) => {
    const res = await fetch(r.apiUrl.replace(/\/$/, '') + '/api/perception' + path, {
      headers: {
        authorization: 'Bearer ' + r.token,
        ...(post ? { 'content-type': 'application/json' } : {}),
      },
      method: post ? 'POST' : 'GET',
      redirect: 'error',
      body: post ? JSON.stringify(input) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });
    if (!res.ok) {
      const error = (await res.json().catch(() => ({}))) as {
        outcome?: string;
        requestId?: string;
        inputSha256?: string;
      };
      if (
        post &&
        error.outcome === 'not_started' &&
        error.requestId === requestId &&
        error.inputSha256 === inputSha256
      )
        history.store.remove('visual-work-dispatch', id, ownerId);
      throw Error('视觉服务请求失败 HTTP ' + res.status);
    }
    const job = (await res.json()) as PerceptionJob;
    if (
      !job.id ||
      (intent.jobId && intent.jobId !== job.id) ||
      job.runId !== runId ||
      job.projectId !== projectId ||
      job.sessionId !== sessionId ||
      job.requestId !== requestId ||
      job.inputSha256 !== inputSha256 ||
      job.purpose !== 'vision' ||
      job.sourceVersion !== sourceSha256 ||
      job.visualReview?.contextSha256 !== visualHash(input.visualReview) ||
      job.inputManifest.length !== frames.length ||
      job.inputManifest.some(
        (m, i) => m.kind !== 'image' || m.id !== frames[i].id || m.sha256 !== frames[i].f.sha256,
      )
    )
      throw Error('评审回执与发出的目标、版本或画面不符');
    return job;
  };
  let job: PerceptionJob;
  signal.throwIfAborted();
  if (!prior) history.store.put('visual-work-dispatch', ownerId, intent);
  try {
    job = prior
      ? await network(
          '/by-request?' + new URLSearchParams({ requestId, projectId, sessionId, runId }),
        )
      : await network('', true);
    if (!intent.jobId)
      history.store.put('visual-work-dispatch', ownerId, Object.assign(intent, { jobId: job.id }));
    const deadline = Date.now() + 90000;
    while (['queued', 'running'].includes(job.status) && Date.now() < deadline) {
      const started = Date.now();
      job = await network('/' + encodeURIComponent(job.id) + '?wait=15');
      if (Date.now() - started < 300 && ['queued', 'running'].includes(job.status))
        await wait(500, undefined, { signal });
    }
  } catch (e) {
    signal.throwIfAborted();
    if (!history.store.get('visual-work-dispatch', id, ownerId)) throw e;
    throw new UnsettledReview(
      (e as Error).message + '。原请求状态未确认，仅可用相同参数查询，不重新付费。',
    );
  }
  if (job.status === 'failed')
    throw Error('独立评审失败，未自动重试。' + (job.error ?? '').slice(0, 300));
  if (job.status !== 'completed' || !job.result)
    throw new UnsettledReview('独立评审尚未确认，沿用原参数查询，不能当作通过。');
  const verdict = visualVerdictSchema.parse(job.result.visualReview);
  verifyVisualVerdict(
    { count: r.criteria.length, mode: pair ? 'pair' : 'single' },
    verdict,
    frames.map((f) => f.id),
  );
  const bindings = new Map(frames.map(({ id, f }) => [id, f.id]));
  const winner =
    verdict.preferred === 'tie' || verdict.preferred === 'unknown'
      ? 'uncertain'
      : (verdict.preferred === 'a') !== flipped
        ? 'baseline'
        : 'candidate';
  const findings = verdict.findings.map(({ index, evidenceIds, ...finding }) => ({
    ...finding,
    criterion: r.criteria[index - 1],
    evidenceIds: evidenceIds.map((key) => bindings.get(key)!),
  }));
  return {
    jobId: job.id,
    modelId: job.model,
    summary: job.result.summary,
    unknowns: job.result.unknowns,
    winner,
    // Older jobs contain only the reviewer's per-criterion decisions.
    verdict:
      winner === 'uncertain'
        ? ('uncertain' as const)
        : (verdict.verdict ??
          (findings.every((f) => f.status === 'met')
            ? ('pass' as const)
            : findings.some((f) => f.status === 'unknown')
              ? ('uncertain' as const)
              : ('revise' as const))),
    findings,
    blindLabels: !pair
      ? undefined
      : flipped
        ? ({ a: 'candidate', b: 'baseline' } as const)
        : ({ a: 'baseline', b: 'candidate' } as const),
  };
}

// A source or preference can change while a remote request is outstanding.
// Reconcile that original request without needing to re-create or upload the old pixels.
export async function lookupReview(
  history: ReviewHistory,
  r: ReviewScope & { apiUrl: string; token: string },
  key: string,
  signal: AbortSignal,
) {
  const intent = history.store.get<Dispatch>('visual-work-dispatch', key, r.ownerId);
  if (!intent) return { status: 'not_dispatched' as const };
  const params = {
    requestId: 'work-review:' + key,
    projectId: r.projectId,
    sessionId: r.sessionId,
    runId: intent.runId,
  };
  const response = await fetch(
    r.apiUrl.replace(/\/$/, '') + '/api/perception/by-request?' + new URLSearchParams(params),
    {
      headers: { authorization: 'Bearer ' + r.token },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    },
  );
  if (!response.ok) throw new UnsettledReview('原请求尚未核实。请检查服务状态和访问权限，不重发。');
  const job = (await response.json()) as PerceptionJob;
  if (
    !job.id ||
    (intent.jobId && intent.jobId !== job.id) ||
    job.requestId !== params.requestId ||
    job.runId !== params.runId ||
    job.sessionId !== params.sessionId ||
    job.projectId !== params.projectId ||
    job.inputSha256 !== intent.inputSha256 ||
    job.purpose !== 'vision' ||
    !job.visualReview
  )
    throw new UnsettledReview('原始请求回执不匹配。');
  return { jobId: job.id, status: job.status, grantsAcceptance: false };
}
