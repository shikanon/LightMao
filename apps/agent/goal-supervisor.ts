import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { IsolatedExecutor, IsolatedProcess } from './isolation.ts';
import {
  GOAL_REVIEW_LIMITS,
  GOAL_REVIEW_PROTOCOL,
  boundedReviewText,
  assertGoalReviewCandidate,
  goalReviewResultSchema,
  parseGoalReviewInput,
  reviewHash,
  workerSecuritySchema,
  type GoalReviewInput,
  type GoalReviewResult,
  type GoalReviewSecurity,
} from './goal-supervisor-protocol.ts';
export type { GoalReviewInput, GoalReviewResult } from './goal-supervisor-protocol.ts';

export interface GoalReviewAttemptAudit {
  protocolVersion: typeof GOAL_REVIEW_PROTOCOL;
  workerPid?: number;
  sourceHash?: string;
  inputHash?: string;
  promptHash?: string;
  responseHash?: string;
  invokeStatus: 'not_started' | 'unknown' | 'completed';
  security?: GoalReviewSecurity;
}
export interface GoalReviewOutcome {
  result: GoalReviewResult;
  audit: Required<GoalReviewAttemptAudit> & { invokeStatus: 'completed' };
}
export class GoalReviewError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly audit: GoalReviewAttemptAudit,
  ) {
    super(message);
    this.name = code === 'GOAL_REVIEW_ABORTED' ? 'AbortError' : 'GoalReviewError';
  }
}

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const base = {
  protocol: z.literal(GOAL_REVIEW_PROTOCOL),
  nonce: z.string().regex(/^[a-f0-9]{32}$/),
  pid: z.number().int().positive(),
  sourceHash: hash,
  inputHash: hash,
};
const invokeSchema = z
  .object({
    ...base,
    type: z.literal('invoke'),
    prompt: z.string(),
    promptHash: hash,
    security: workerSecuritySchema,
  })
  .strict();
const resultSchema = z
  .object({
    ...base,
    type: z.literal('result'),
    responseHash: hash,
    result: goalReviewResultSchema,
  })
  .strict();
const workerErrorSchema = z
  .object({
    type: z.literal('error'),
    nonce: z.string(),
    code: z.string(),
    message: z.string().max(400),
  })
  .strict();

/** One isolated process and at most one parent-side model invocation. The caller
 * owns durable scheduling/deduplication by inputHash; this function never retries
 * a timed-out, malformed or unknown model submission. */
export async function runGoalReview(options: {
  executor: IsolatedExecutor;
  input: GoalReviewInput;
  signal?: AbortSignal;
  invoke: (reviewPrompt: string, signal: AbortSignal) => Promise<string>;
  timeoutMs?: number;
}): Promise<GoalReviewOutcome> {
  const audit: GoalReviewAttemptAudit = {
    protocolVersion: GOAL_REVIEW_PROTOCOL,
    invokeStatus: 'not_started',
  };
  const fail = (code: string, message: string) => new GoalReviewError(code, message, { ...audit });
  if (options.signal?.aborted) throw fail('GOAL_REVIEW_ABORTED', '目标监护已取消，未启动审阅');
  let input: GoalReviewInput;
  try {
    input = parseGoalReviewInput(options.input);
  } catch {
    throw fail(
      'GOAL_REVIEW_INPUT_INVALID',
      '目标监护只接受有界的契约、计划和主干user/assistant快照',
    );
  }
  audit.inputHash = reviewHash(JSON.stringify(input));
  const timeoutMs = options.timeoutMs ?? GOAL_REVIEW_LIMITS.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000)
    throw fail('GOAL_REVIEW_INPUT_INVALID', '目标监护超时预算须为1–120000ms');
  // An executor that itself allows remote domains is not the no-network review boundary.
  if (options.executor.broker?.domains.length)
    throw fail('GOAL_REVIEW_SANDBOX_REQUIRED', '目标监护需要独立的空网络隔离运行器');
  const state = await options.executor.ready();
  if (!state.available)
    throw fail('GOAL_REVIEW_SANDBOX_REQUIRED', state.error || '目标监护隔离运行器不可用');
  let source: Buffer;
  try {
    source = await readFile(
      resolve(import.meta.dirname, '../../dist/runtime/goal-supervisor-worker.cjs'),
    );
  } catch {
    throw fail('GOAL_REVIEW_WORKER_MISSING', '独立目标监护worker尚未构建');
  }
  audit.sourceHash = reviewHash(source);
  const nonce = randomBytes(16).toString('hex');
  let root: string | undefined, proc: IsolatedProcess | undefined;
  const abort = new AbortController();
  let timedOut = false;
  const cancel = () => abort.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, timeoutMs);
  timer.unref();
  try {
    await mkdir(options.executor.dataDir, { recursive: true, mode: 0o700 });
    root = await realpath(await mkdtemp(join(options.executor.dataDir, 'goal-review-')));
    const entry = join(root, 'review-worker.cjs');
    await writeFile(entry, source, { flag: 'wx', mode: 0o400 });
    if (options.signal?.aborted) abort.abort();
    if (abort.signal.aborted) throw fail('GOAL_REVIEW_ABORTED', '目标监护已取消，未调用模型');
    proc = await options.executor.spawn(
      options.executor.executable,
      ['--permission', '--allow-fs-read=' + entry, entry],
      { root, writable: false, domains: [], sensitive: true },
    );
    const process = proc;
    const pid = process.child.pid;
    if (!pid || pid === globalThis.process.pid)
      throw fail('GOAL_REVIEW_WORKER_FAILED', '目标监护未建立独立进程');
    audit.workerPid = pid;
    let phase: 'invoke' | 'model' | 'result' | 'finished' = 'invoke';
    let pending = Buffer.alloc(0),
      total = 0,
      stderrBytes = 0;
    let decision: GoalReviewResult | undefined;
    const outcome = await new Promise<GoalReviewResult>((resolveResult, reject) => {
      let settled = false;
      const rejectOnce = (error: unknown) => {
        if (settled) return;
        settled = true;
        process.terminate();
        reject(
          error instanceof GoalReviewError
            ? error
            : fail('GOAL_REVIEW_PROTOCOL_INVALID', '目标监护协议或输出未通过校验'),
        );
      };
      const send = (value: unknown) => {
        const line = JSON.stringify(value);
        boundedReviewText(line, GOAL_REVIEW_LIMITS.frameBytes, 'Goal review IPC frame');
        process.child.stdin.write(line + '\n');
      };
      const cancelled = () =>
        rejectOnce(
          fail(
            timedOut ? 'GOAL_REVIEW_TIMEOUT' : 'GOAL_REVIEW_ABORTED',
            timedOut ? '目标监护超时，原模型请求未自动重试' : '目标监护已取消',
          ),
        );
      abort.signal.addEventListener('abort', cancelled, { once: true });
      const validBase = (value: z.infer<typeof invokeSchema> | z.infer<typeof resultSchema>) => {
        if (
          value.pid !== pid ||
          value.nonce !== nonce ||
          value.sourceHash !== audit.sourceHash ||
          value.inputHash !== audit.inputHash
        )
          throw Error('Review worker identity or snapshot mismatch');
      };
      function frame(value: unknown) {
        if (settled) return;
        if (value && typeof value === 'object' && (value as { type?: string }).type === 'error') {
          const error = workerErrorSchema.parse(value);
          throw fail('GOAL_REVIEW_WORKER_REJECTED', error.message);
        }
        if (phase === 'invoke') {
          const request = invokeSchema.parse(value);
          validBase(request);
          boundedReviewText(request.prompt, GOAL_REVIEW_LIMITS.promptBytes, 'Goal review prompt');
          if (reviewHash(request.prompt) !== request.promptHash)
            throw Error('Review prompt hash mismatch');
          audit.promptHash = request.promptHash;
          audit.security = request.security;
          audit.invokeStatus = 'unknown';
          phase = 'model';
          // Mark the request before awaiting, so a second IPC invoke cannot submit again.
          void Promise.resolve()
            .then(() => {
              if (settled || abort.signal.aborted) return undefined;
              return options.invoke(request.prompt, abort.signal);
            })
            .then((response) => {
              if (settled || abort.signal.aborted) return;
              if (typeof response !== 'string') throw Error('Reviewer returned no text');
              boundedReviewText(response, GOAL_REVIEW_LIMITS.responseBytes, 'Goal review response');
              audit.responseHash = reviewHash(response);
              audit.invokeStatus = 'completed';
              phase = 'result';
              send({ type: 'model_response', nonce, text: response });
            })
            .catch(() =>
              rejectOnce(
                fail(
                  'GOAL_REVIEW_INVOKE_UNCONFIRMED',
                  '目标监护模型请求失败或结果无法确认；未自动重试',
                ),
              ),
            );
          return;
        }
        if (phase !== 'result') throw Error('Duplicate or out-of-order review frame');
        const result = resultSchema.parse(value);
        validBase(result);
        assertGoalReviewCandidate(result.result, input);
        if (result.responseHash !== audit.responseHash)
          throw Error('Review response hash mismatch');
        decision = result.result;
        phase = 'finished';
        process.child.stdin.end();
      }
      process.child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (
          total > GOAL_REVIEW_LIMITS.streamBytes ||
          pending.length + chunk.length > GOAL_REVIEW_LIMITS.frameBytes + 1
        ) {
          rejectOnce(fail('GOAL_REVIEW_OUTPUT_LIMIT', '目标监护输出超过有界协议限制'));
          return;
        }
        pending = Buffer.concat([pending, chunk]);
        while (pending.includes(10)) {
          const at = pending.indexOf(10),
            line = pending.subarray(0, at);
          pending = pending.subarray(at + 1);
          try {
            if (!line.length) throw Error('Empty review frame');
            frame(JSON.parse(line.toString('utf8')));
          } catch (error) {
            rejectOnce(error);
            return;
          }
        }
      });
      process.child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > 8192)
          rejectOnce(fail('GOAL_REVIEW_OUTPUT_LIMIT', '目标监护诊断输出超过上限'));
      });
      process.child.stdin.on('error', () =>
        rejectOnce(fail('GOAL_REVIEW_WORKER_FAILED', '目标监护进程输入已关闭')),
      );
      void process.done.then(
        (exit) => {
          abort.signal.removeEventListener('abort', cancelled);
          if (settled) return;
          if (exit.code !== 0 || phase !== 'finished' || !decision || pending.length)
            rejectOnce(fail('GOAL_REVIEW_WORKER_FAILED', '目标监护未正常提交完整结果'));
          else {
            settled = true;
            resolveResult(decision);
          }
        },
        () => rejectOnce(fail('GOAL_REVIEW_WORKER_FAILED', '目标监护进程启动失败')),
      );
      if (abort.signal.aborted) cancelled();
      else send({ type: 'start', nonce, input });
    });
    if (
      !audit.workerPid ||
      !audit.sourceHash ||
      !audit.inputHash ||
      !audit.promptHash ||
      !audit.responseHash ||
      !audit.security
    )
      throw fail('GOAL_REVIEW_PROTOCOL_INVALID', '目标监护缺少完整审计凭据');
    return {
      result: outcome,
      audit: {
        protocolVersion: GOAL_REVIEW_PROTOCOL,
        workerPid: audit.workerPid,
        sourceHash: audit.sourceHash,
        inputHash: audit.inputHash,
        promptHash: audit.promptHash,
        responseHash: audit.responseHash,
        invokeStatus: 'completed',
        security: audit.security,
      },
    };
  } catch (error) {
    if (error instanceof GoalReviewError) throw error;
    throw fail('GOAL_REVIEW_WORKER_FAILED', '独立目标监护未完成，未自动重试');
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    if (!abort.signal.aborted) abort.abort();
    await proc?.close();
    if (root) await rm(root, { recursive: true, force: true });
  }
}
