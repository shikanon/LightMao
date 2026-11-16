import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  browserInputReceiptSchema, browserInputCount,
  type BrowserInputCommand, type BrowserInputReceipt,
} from '../../packages/shared/browser-input-replay.ts';
import type { DecisionObservation, ObservedAction } from '../../packages/shared/system-one.ts';
import type { playtestInput } from './playtests.ts';

export const browserReplayDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type BrowserInputRecipe = {
  version: 'browser-input-recipe-v1'; playtestId: string; projectId: string; sessionId: string;
  runId?: string; sourceSha256: string; requestSha256: string; receiptsSha256: string;
  traceSha256: string; commandsSha256: string; commands: BrowserInputCommand[];
  request: z.infer<typeof playtestInput>;
  timing: 'host-command-durations-only';
};
export type BrowserReplayBuild = { recipe: BrowserInputRecipe; recipeSha256: string };
const identity = {
  playtestId: z.uuid(), projectId: z.uuid(), sessionId: z.string().min(1), runId: z.string().min(1).optional(),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
};
export const browserInputArchiveSchema = z.object({
  version: z.literal('browser-input-archive-v1'), ...identity,
  receipts: z.array(browserInputReceiptSchema),
}).strict();
export type BrowserInputArchive = z.infer<typeof browserInputArchiveSchema>;
function reject(reason: string): never {
  throw Object.assign(Error('浏览器原输入不可核验：' + reason), { statusCode: 409 });
}
const keys: Record<string, string> = {
  UP: 'Up', DOWN: 'Down', LEFT: 'Left', RIGHT: 'Right', SPACE: 'Space',
  ENTER: 'Return', ESCAPE: 'Escape', SHIFT: 'Shift',
};
/** Only the current observed action may authorize dispatch. Coordinates are
 * rechecked by prepare inside the worker, after the host picks this action. */
export function browserReplayAction(command: BrowserInputCommand, observation: DecisionObservation): ObservedAction {
  const action = observation.actions.find(a => a.id === command.actionId);
  if (!action || action.operation !== command.operation) reject('当前未观察到原动作');
  if ('target' in command && (command.target.node !== action.node || command.target.label !== action.label))
    reject('当前 DOM 目标身份或标签不符');
  if (command.operation === 'SELECT' && command.value !== action.value) reject('当前选项不符');
  if (command.operation === 'PRESS_KEY' && (
    command.key !== (keys[action.key!] || action.key) || command.holdMs !== action.holdMs))
    reject('当前物理按键或持续时间不符');
  return action;
}
/** Authenticate the source trace transitions against the separate receipt log.
 * Host dispatch times are retained, but replay does not reproduce wall-clock gaps. */
export function verifyBrowserInputTransitions(archive: BrowserInputArchive, trace: unknown[], inputActions: number) {
  const executed = trace.filter((row: any) => row?.executed) as any[];
  if (!archive.receipts.length || executed.length !== archive.receipts.length) reject('完成回执数量不符');
  const observations = new Map<string, DecisionObservation>();
  for (const row of trace as any[]) for (const key of [
    'observation', 'after', 'stopMatch', 'stopHoldObservation', 'finalObservation',
    'openingControlsResampled', 'observedState',
  ]) {
    const o = row?.[key];
    if (!o?.id) continue;
    const previous = observations.get(o.id);
    if (previous && !isDeepStrictEqual(previous.gameState, o.gameState)) reject('同观察身份有不同状态');
    observations.set(o.id, o);
  }
  let previous: BrowserInputReceipt | undefined;
  for (const [index, receipt] of archive.receipts.entries()) {
    const row = executed[index], before = observations.get(receipt.observationId);
    const after = observations.get(receipt.afterObservationId);
    if (!before || !after || !isDeepStrictEqual(row.receipt, receipt) ||
      row.executed !== receipt.command.operation || row.after?.id !== receipt.afterObservationId ||
      receipt.commandIndex !== index + 1 || (previous && (
        receipt.rpcCommandId <= previous.rpcCommandId ||
        receipt.sourceWebContentsId !== previous.sourceWebContentsId ||
        BigInt(receipt.startedMonotonicNs) < BigInt(previous.endedMonotonicNs))))
      reject('完成命令、浏览器身份、顺序或前后观察不符');
    browserReplayAction(receipt.command, before);
    const position = trace.indexOf(row);
    const decision = (trace.slice(0, position) as any[]).findLast(r => r?.decision);
    if (decision?.observation?.id !== receipt.observationId ||
      decision.decision.operation !== receipt.command.operation ||
      decision.decision.action?.id !== receipt.command.actionId) reject('原决策与实际派发不符');
    previous = receipt;
  }
  const commands = archive.receipts.map(r => r.command);
  if (browserInputCount(commands) !== inputActions) reject('真实输入计数不符');
  return { commands, observations };
}
/** Sampling can be broadened independently; input intent cannot be rewritten. */
export function browserReplayRequestCore(request: z.infer<typeof playtestInput>) {
  const { requestId: _, maxDurationSeconds: __, captureTargets: ___, audioSampleSeconds: ____,
    audioSampleWhen: _____, videoSample: ______, motionProbe: _______, ...core } = request;
  return core;
}
