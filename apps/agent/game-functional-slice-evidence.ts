import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { PlaytestJob } from '../../packages/shared/types.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { PlaytestExecutionContext } from './playtest-execution-boundary.ts';
import type { GamePlaytestHostContext } from './game-playtest-execution-context.ts';
import type { PlaytestService } from './playtests.ts';
import { readGameFunctionalSliceContract } from './game-functional-slice-contract.ts';
import { withStableFunctionalSliceSource } from './game-functional-slice-source.ts';
import { playtestConditionMatches } from './playtest-conditions.ts';
import { inspectCapturedWav } from './playtest-audio.ts';
import type { OriginalPlaytestStateSelection } from './playtest-original-state.ts';

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const byteHash = (v: Buffer) => createHash('sha256').update(v).digest('hex');
const conditionsHash = (conditions: readonly { field: string; op: string; value?: unknown }[]) =>
  hash(conditions.map(({ field, op, value }) => ({ field, op, ...(value === undefined ? {} : { value }) })));
const id = z.string().regex(/^[A-Za-z][\w:-]{0,119}$(?![\s\S])/u);
export const functionalSliceCheckSelection = z.object({ sliceId: id, checkId: id }).strict();
export type FunctionalSliceCheckSelection = z.infer<typeof functionalSliceCheckSelection>;
function must(v: unknown, reason: string): asserts v {
  if (!v) throw Object.assign(Error(reason), { code: 'GAME_FUNCTIONAL_SLICE_EVIDENCE_INVALID', statusCode: 409 });
}
type Readers = Pick<PlaytestService, 'executionRecords' | 'originalInputTransitions' |
  'originalState' | 'targetCapture' | 'capturedAudioSample' | 'get'>;

/** One declared check, never an acceptance receipt. Every page reauthenticates
 * the original dispatch, actual execution artifacts and current full source.
 * Parent recipe readers still parse complete input archives internally; only
 * the delivered check page is bounded, not all parent memory/latency. */
export async function readFunctionalSliceCheck(input: {
  store: Pick<Store, 'get' | 'list'>; executor: IsolatedExecutor; readers: Readers;
  owner: string; root: string; job: PlaytestJob; context?: PlaytestExecutionContext;
  selection: FunctionalSliceCheckSelection; offset?: number; snapshot?: string; signal?: AbortSignal;
}) {
  const { job, owner, readers, signal } = input;
  const selection = functionalSliceCheckSelection.parse(input.selection);
  const offset = input.offset ?? 0;
  must(Number.isSafeInteger(offset) && offset >= 0 &&
    (input.snapshot === undefined || /^[a-f0-9]{64}$/u.test(input.snapshot)) &&
    (offset === 0 || input.snapshot !== undefined), '切片检查续页需要原snapshot和有效字符游标');
  const base = {
    protocol: 'game-functional-slice-check-page-v1', playtestId: job.id,
    projectId: job.projectId, sessionId: job.sessionId, runId: job.runId, sourceSha256: job.sourceSha256,
    selection, status: 'unknown', wholeGameVerified: false, grantsPermissions: false,
    grantsAcceptance: false, semanticSynchronization: 'unverified',
  } as const;
  if (!input.context) return { ...base, reason: 'authenticated-host-context-unavailable' };
  const executionContext = input.context.forOriginalExecution?.(job) ?? input.context;
  const original = await readers.executionRecords(owner, job.id);
  if (!original.start || !original.finish || original.status !== 'stable')
    return { ...base, reason: 'original-execution-boundary-not-stable' };
  const pinned = hash(readers.get(owner, job.id));
  const originalContext = original.start.capture.context;
  const assertRecordsCurrent = () =>
    must(hash(readers.get(owner, job.id)) === pinned, '切片检查期间原试玩记录发生变化');
  const result = await withStableFunctionalSliceSource({
    executor: input.executor, root: input.root, signal,
    expectedSourceSha256: job.sourceSha256, assertRecordsCurrent,
    read: async source => {
      const current = await executionContext.read(source);
      must(hash(current) === hash(originalContext),
        '当前Goal、任务、完整合同、依赖或宿主环境不属于该次原执行');
      const context = current as GamePlaytestHostContext;
      must(context?.protocol === 'game-playtest-host-context-v1' &&
        context.execution.ownerId === owner && context.execution.projectId === job.projectId &&
        context.execution.sessionId === job.sessionId && context.execution.runId === job.runId,
      '切片检查缺少相同实际宿主执行身份');
      const candidates = context.slices.filter(value =>
        value.record.definitions.slices.some(slice => slice.declaration.id === selection.sliceId));
      must(candidates.length === 1, '切片ID缺少唯一原派工规范');
      const binding = candidates[0], saved = binding.record;
      const record = readGameFunctionalSliceContract(input.store, owner,
        { ref: saved.id, sha256: saved.sha256 }, context.contractText, saved);
      must(hash(record) === hash(saved), '切片检查的原规范与实际执行绑定不符');
      const slice = record.definitions.slices.find(slice => slice.declaration.id === selection.sliceId)!;
      const declaration = slice.declaration;
      const check = declaration.checks.find(check => check.id === selection.checkId);
      must(check, '检查ID不属于原切片声明');
      must(slice.modules.every(module => module.paths.every(path => source.files.some(file => file.path === path))),
        '完整执行源码缺少原切片具体模块');
      const originalInputs = await readers.originalInputTransitions(owner, job.id, signal);
      const initial = originalInputs.transitions[0]?.before;
      const initialConditionsObserved = !!initial &&
        declaration.initialConditions.every(condition => playtestConditionMatches(condition, initial.state ?? undefined));
      const inputs = check.inputIds.map(inputId => {
        const declared = declaration.playerInputs.find(value => value.id === inputId)!;
        const matches = originalInputs.transitions.filter(value =>
          'actionId' in value.command && value.command.actionId === declared.actionId &&
          value.command.operation === declared.operation &&
          declared.when.every(condition => playtestConditionMatches(condition, value.before.state ?? undefined)));
        return { declaration: declared, matchingCommandCount: matches.length,
          // Retain a genuine occurrence and provide navigation to all commands.
          // More than one match is not collapsed into one event identity.
          ...(matches.length ? { firstOriginalOccurrence: matches[0] } : {}) };
      });
      const unresolved: string[] = [];
      if (!initialConditionsObserved) unresolved.push('initial-conditions-not-observed');
      if (inputs.some(value => !value.matchingCommandCount)) unresolved.push('declared-input-not-confirmed');
      if (inputs.some(value => value.matchingCommandCount > 1)) unresolved.push('multiple-input-occurrences-event-identity-unverified');
      const readState = async (selection: OriginalPlaytestStateSelection) => {
        const pages = [];
        let cursor = 0, snapshot: string | undefined, text = '';
        do {
          const page = await readers.originalState(owner, job.id, selection, cursor, snapshot, signal);
          if (page.status !== 'observed') return { status: 'unknown', reason: page.reason, selection };
          must(page.offset === cursor && (snapshot === undefined || snapshot === page.snapshot) &&
            page.text.length <= 3000 && text.length + page.text.length <= 32768,
          '切片原状态页缺失、混用或超出原档上限');
          pages.push({ offset: page.offset, snapshot: page.snapshot, original: page.original, parent: page.parent });
          text += page.text; snapshot = page.snapshot;
          if (page.nextOffset === null) break;
          must(page.nextOffset > cursor, '切片原状态页没有推进');
          cursor = page.nextOffset;
        } while (true);
        return { status: 'observed', selection, pages, archive: JSON.parse(text) };
      };
      let evidence: unknown;
      if (check.kind === 'behavior') {
        const { timing = 'final', ...condition } = check.assertion;
        const index = job.assertions.findIndex(assertion => {
          const { timing: actualTiming = 'final', field, op, value } = assertion;
          return timing === actualTiming && conditionsHash([condition]) === conditionsHash([{ field, op, value }]);
        });
        if (index < 0) {
          unresolved.push('original-request-did-not-assert-declared-check');
        } else {
          // Final assertions do not necessarily have separate archives. Only
          // the authentic stop archive at the actual final observation can
          // supply the same final state; an arbitrary earlier match cannot.
          const selected: OriginalPlaytestStateSelection = timing === 'final' && !job.assertions[index].evidence
            ? { kind: 'stop' } : { kind: 'assertion', index };
          const state = await readState(selected);
          if (!('archive' in state) ||
            timing === 'final' && state.archive.observationId !== job.lastObservation?.id ||
            !playtestConditionMatches(condition, state.archive.state ?? undefined))
            unresolved.push('declared-behavior-lacks-original-matching-state');
          evidence = state;
        }
      } else if (check.kind === 'render') {
        const target = job.captureTargets?.find(value => value.id === check.captureTargetId);
        if (!target?.evidence || conditionsHash(target.all) !== conditionsHash(check.when)) {
          unresolved.push('original-request-lacks-exact-render-target');
        } else {
          const state = await readState({ kind: 'capture-target', id: target.id });
          if (!('archive' in state)) unresolved.push('render-target-original-state-unavailable');
          const capture = await readers.targetCapture(owner, job.id, target.id);
          evidence = { state, pixels: { captureId: capture.captureId, mime: capture.mimeType,
            sha256: byteHash(capture.bytes), bytes: capture.bytes.length, observation: capture.evidence,
            inspect: { jobId: job.id, captureId: capture.captureId } },
          limitation: '原JPEG采集晚于状态观察；尚未核验主体、动作身份或声明的视觉语义。' };
        }
      } else {
        const samples = job.engineJobId ? job.nativeMedia?.audioSamples ?? [] : job.audioCapture?.samples ?? [];
        const candidates = [];
        for (const sample of samples) {
          signal?.throwIfAborted();
          const audio = await readers.capturedAudioSample(owner, job.id, sample.id);
          const pcm = inspectCapturedWav(audio.bytes);
          const marker = 'startObservation' in sample ? sample.startObservation : undefined;
          const observation = marker && originalInputs.observations.find(value => value.id === marker.observationId);
          const boundaryConditionObserved = !!observation &&
            check.when.every(condition => playtestConditionMatches(condition, observation.state ?? undefined));
          candidates.push({ metadata: audio.metadata, pcm, boundaryConditionObserved,
            ...(observation ? { startObservation: observation } : {}),
            inspect: { jobId: job.id, captureKind: 'audio', clipId: sample.id } });
        }
        if (!candidates.length) unresolved.push('original-pcm-unavailable');
        if (!candidates.some(value => value.boundaryConditionObserved))
          unresolved.push('audio-state-window-not-bound-to-original-observation');
        evidence = { candidates, expectedSignal: check.expectedSignal,
          windowCoverage: 'boundary-observation-only',
          limitation: 'PCM计量和边界状态不能证明整段条件、游戏事件同一性、声音质量、静音语义或音画同步。' };
      }
      const after = await readers.executionRecords(owner, job.id);
      must('start' in after && hash(after) === hash(original) &&
        hash(await executionContext.read(source)) === hash(current),
      '切片读取期间原执行、规范、任务、依赖或环境发生变化');
      return {
        originalExecution: { start: job.executionBoundary!.start, finish: job.executionBoundary!.finish },
        originalContract: { ref: record.id, sha256: record.sha256 },
        declarationSha256: slice.sha256, declaration, check,
        modules: slice.modules, events: slice.events,
        lineage: binding.lineage, dependencies: binding.dependencies,
        initialObservation: initial, initialConditionsObserved,
        inputs, inputArchive: originalInputs.parent,
        inputRead: { jobId: job.id, view: 'actions', offset: 0 },
        evidence, unresolved, evidenceStatus: unresolved.length ? 'partial' : 'available',
        stateProvenance: 'game-declared-untrusted',
        eventIdentity: 'unknown', semanticSynchronization: 'unverified',
        wholeGameVerified: false, grantsAcceptance: false, grantsPermissions: false,
      };
    },
  });
  const text = JSON.stringify(result.value), snapshot = hash(result.value);
  must(offset <= text.length && (input.snapshot === undefined || input.snapshot === snapshot),
    '切片检查页版本已变化或游标越界');
  const end = Math.min(offset + 3000, text.length);
  return { ...base, evidenceStatus: result.value.evidenceStatus, snapshot, offset,
    totalChars: text.length, text: text.slice(offset, end),
    nextOffset: end < text.length ? end : null, complete: end === text.length };
}
