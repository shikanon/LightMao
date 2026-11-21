import type { IsolatedExecutor } from './isolation.ts';
import { createHash } from 'node:crypto';
import type { PlaytestJob } from '../../packages/shared/types.ts';
import type { PlaytestService } from './playtests.ts';
import type { PlaytestExecutionContext } from './playtest-execution-boundary.ts';
import type { GamePlaytestHostContext } from './game-playtest-execution-context.ts';
import type { OriginalPlaytestStateSelection } from './playtest-original-state.ts';
import { withStableFunctionalSliceSource } from './game-functional-slice-source.ts';
import { collectRequiredRuleRuntimeSource } from './game-required-rule-runtime-source.ts';
import { requiredRuleHash, requiredRuleDigest } from './game-required-rule-source.ts';
import { playtestConditionMatches } from './playtest-conditions.ts';
import { pcm16WavLayout } from '../../packages/shared/wav.ts';

export const REQUIRED_RULE_RUNTIME_PROTOCOL = 'lightmao-required-rule-runtime-v1';
type Readers = Pick<PlaytestService, 'get' | 'executionRecords' | 'originalRuntimeArtifacts' |
  'originalInputTransitions' | 'originalState' | 'capture' | 'screenshot' | 'capturedAudioSample'>;
function must(value: unknown, message: string): asserts value {
  if (!value) throw Object.assign(Error(message), { code: 'GAME_REQUIRED_RULE_RUNTIME_INVALID', statusCode: 409 });
}
const byteHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const encoded = (bytes: Buffer) => ({ encoding: 'base64' as const, data: bytes.toString('base64'),
  sha256: byteHash(bytes), bytes: bytes.length });

/** Whole original playtest evidence, never a caller-selected check or event.
 * It keeps every source file, command occurrence, complete declared state,
 * retained image and saved audio sample. Availability/authentication is not
 * an independent semantic judgment. Failed/unstable runs remain unknown. */
export async function readRequiredRuleRuntime(input: {
  executor: IsolatedExecutor; readers: Readers; owner: string; root: string;
  job: PlaytestJob; context?: PlaytestExecutionContext; signal?: AbortSignal;
}) {
  const { readers, owner, job, signal } = input;
  signal?.throwIfAborted();
  const base = { protocol: REQUIRED_RULE_RUNTIME_PROTOCOL, playtestId: job.id,
    projectId: job.projectId, sessionId: job.sessionId, runId: job.runId,
    sourceSha256: job.sourceSha256, stateProvenance: 'game-declared-untrusted' as const,
    semanticCoverage: 'unknown' as const, eventIdentity: 'unknown' as const,
    semanticSynchronization: 'unverified' as const, wholeGameVerified: false as const,
    grantsAcceptance: false as const, grantsPermissions: false as const };
  const pinned = requiredRuleHash(job);
  const assertCurrent = () => {
    signal?.throwIfAborted();
    must(requiredRuleHash(readers.get(owner, job.id)) === pinned, '完整运行证据读取期间原试玩记录变化');
  };
  assertCurrent();
  const execution = await readers.executionRecords(owner, job.id);
  if (!input.context || !execution.start || !execution.finish || execution.status !== 'stable')
    return { ...base, status: 'unknown' as const, job, originalExecution: execution,
      reason: !input.context ? 'authenticated-host-context-unavailable' : 'original-execution-not-stable' };
  must(job.sourceSha256, '完整运行证据缺少原源码版本');
  const context = input.context.forOriginalExecution?.(job) ?? input.context;
  const result = await withStableFunctionalSliceSource({
    executor: input.executor, root: input.root, expectedSourceSha256: job.sourceSha256,
    signal, assertRecordsCurrent: assertCurrent,
    read: async source => {
      const current = await context.read(source) as GamePlaytestHostContext;
      must(requiredRuleHash(current) === requiredRuleHash(execution.start!.capture.context) &&
        current.protocol === 'game-playtest-host-context-v1' &&
        current.execution.ownerId === owner && current.execution.projectId === job.projectId &&
        current.execution.sessionId === job.sessionId && current.execution.runId === job.runId,
      '完整运行证据的当前Goal、任务、合同、依赖或环境不属于原执行');
      const files = await collectRequiredRuleRuntimeSource(input.executor, input.root, source, signal);
      const artifacts = await readers.originalRuntimeArtifacts(owner, job.id, signal);
      const inputs = await readers.originalInputTransitions(owner, job.id, signal);
      const states = [];
      const selections: OriginalPlaytestStateSelection[] = [
        ...(job.stopWhen ? [{ kind: 'stop' as const }] : []),
        ...(job.stopWhen?.after ? [{ kind: 'prerequisite' as const }] : []),
        ...job.assertions.map((_, index) => ({ kind: 'assertion' as const, index })),
        ...(job.captureTargets ?? []).map(value => ({ kind: 'capture-target' as const, id: value.id })),
      ];
      for (const selection of selections) {
        let offset = 0, snapshot: string | undefined, full = '';
        const originals = [];
        for (;;) {
          signal?.throwIfAborted(); assertCurrent();
          const page = await readers.originalState(owner, job.id, selection, offset, snapshot, signal);
          if (page.status !== 'observed') {
            states.push({ selection, status: 'unknown' as const, originalResult: page }); break;
          }
          must(page.offset === offset && (snapshot === undefined || page.snapshot === snapshot) &&
            page.text.length <= 3000 && page.totalChars >= offset + page.text.length &&
            page.nextOffset === (offset + page.text.length < page.totalChars ? offset + page.text.length : null),
          '完整原状态页缺失、截断或混用');
          originals.push({ offset, snapshot: page.snapshot, original: page.original, parent: page.parent });
          full += page.text; snapshot = page.snapshot;
          if (page.nextOffset === null) {
            must(full.length === page.totalChars && requiredRuleDigest(full) === snapshot,
              '完整原状态文字与原档SHA不符');
            states.push({ selection, status: 'observed' as const, originals,
              text: full, archive: JSON.parse(full) }); break;
          }
          must(page.nextOffset > offset, '完整原状态游标没有推进');
          offset = page.nextOffset;
        }
      }
      const captures = [];
      for (const saved of job.captures ?? []) {
        signal?.throwIfAborted();
        const capture = await readers.capture(owner, job.id, saved.id);
        must(requiredRuleHash(capture.metadata) === requiredRuleHash(saved) &&
          byteHash(capture.bytes) === saved.sha256 && capture.bytes.length === saved.bytes,
        '运行画面字节或完整原采集身份变化');
        captures.push({ metadata: capture.metadata, mime: 'image/jpeg' as const, content: encoded(capture.bytes) });
      }
      const finalPixels = job.screenshotSha256 ? {
        mime: 'image/png' as const, content: encoded(await readers.screenshot(owner, job.id)),
        seconds: job.finalCaptureSeconds, observation: job.lastObservation,
      } : undefined;
      must(!finalPixels || finalPixels.content.sha256 === job.screenshotSha256, '完整结尾画面原SHA变化');
      const audio = [];
      for (const sample of (job.engineJobId ? job.nativeMedia?.audioSamples : job.audioCapture?.samples) ?? []) {
        signal?.throwIfAborted();
        const actual = await readers.capturedAudioSample(owner, job.id, sample.id);
        const pcm = pcm16WavLayout(actual.bytes, 64 * 1024 * 1024, 60);
        audio.push({ sample, metadata: actual.metadata, mime: 'audio/wav' as const,
          content: encoded(actual.bytes), pcm: {
            format: 'pcm-s16le' as const, sampleRate: pcm.sampleRate, channels: pcm.channels,
            blockBytes: pcm.blockBytes, frameCount: pcm.frameCount, dataOffset: pcm.dataOffset,
            content: encoded(pcm.data),
          } });
      }
      const slices = current.slices.map(binding => ({
        contract: { ref: binding.record.id, sha256: binding.record.sha256 },
        definitions: binding.record.definitions,
        lineage: binding.lineage, dependencies: binding.dependencies,
        inputs: binding.record.definitions.slices.map(slice => ({
          sliceId: slice.declaration.id, initialConditions: slice.declaration.initialConditions,
          initialObservation: inputs.transitions[0]?.before,
          initialConditionsObserved: !!inputs.transitions[0]?.before &&
            slice.declaration.initialConditions.every(condition => playtestConditionMatches(
              condition, inputs.transitions[0].before.state ?? undefined)),
          declaredInputs: slice.declaration.playerInputs.map(declaration => ({
            declaration, matchingOriginalOccurrences: inputs.transitions.filter(value =>
              'actionId' in value.command && value.command.actionId === declaration.actionId &&
              value.command.operation === declaration.operation &&
              declaration.when.every(condition =>
                playtestConditionMatches(condition, value.before.state ?? undefined))),
            eventIdentity: 'unknown' as const,
          })),
        })),
      }));
      const afterArtifacts = await readers.originalRuntimeArtifacts(owner, job.id, signal);
      for (const capture of captures) {
        signal?.throwIfAborted();
        const after = await readers.capture(owner, job.id, capture.metadata.id);
        must(requiredRuleHash(after.metadata) === requiredRuleHash(capture.metadata) &&
          byteHash(after.bytes) === capture.content.sha256 && after.bytes.length === capture.content.bytes,
        '运行证据读取期间原画面变化');
      }
      if (finalPixels) must(byteHash(await readers.screenshot(owner, job.id)) === finalPixels.content.sha256,
        '运行证据读取期间原结尾画面变化');
      for (const sample of audio) {
        signal?.throwIfAborted();
        const after = await readers.capturedAudioSample(owner, job.id, sample.sample.id);
        must(requiredRuleHash(after.metadata) === requiredRuleHash(sample.metadata) &&
          byteHash(after.bytes) === sample.content.sha256 && after.bytes.length === sample.content.bytes,
        '运行证据读取期间原声音变化');
      }
      must(requiredRuleHash(afterArtifacts) === requiredRuleHash(artifacts) &&
        requiredRuleHash(await readers.originalInputTransitions(owner, job.id, signal)) === requiredRuleHash(inputs) &&
        requiredRuleHash(await readers.executionRecords(owner, job.id)) === requiredRuleHash(execution) &&
        requiredRuleHash(await context.read(source)) === requiredRuleHash(current),
      '运行证据读取期间原执行、输入、原规范、依赖或环境变化');
      return { ...base, status: 'collected' as const, job, hostContext: current,
        originalExecution: execution, source: files, artifacts, inputs, states, slices,
        captures, ...(finalPixels ? { finalPixels } : {}), audio,
        coverage: {
          source: 'all-indexed-original-files' as const, input: 'all-original-command-occurrences' as const,
          state: 'all-sealed-selections-and-all-input-observations' as const,
          images: 'all-retained-captures-and-original-final-image' as const,
          audio: 'all-saved-samples-and-all-their-pcm' as const,
          continuousRendering: 'unverified' as const, continuousAudio: 'unverified' as const,
        },
        unknowns: ['game-declared-state-is-not-independent-semantic-evidence',
          'captures-do-not-cover-every-runtime-frame-or-input-instant',
          'saved-audio-samples-do-not-prove-continuous-audio-or-event-identity',
          'input-event-identity-and-audiovisual-synchronization-unverified',
          ...(!captures.length && !finalPixels ? ['original-visible-pixels-unavailable'] : []),
          ...(!audio.length ? ['original-pcm-unavailable'] : []),
          ...(states.some(value => value.status === 'unknown') ? ['some-declared-state-archives-unavailable'] : []),
          ...current.slices.flatMap(value => value.record.definitions.slices.flatMap(slice => slice.declaration.unknowns)),
        ] };
    },
  });
  return { ...result.value, sourceBoundary: result.source };
}

export async function requiredRuleRuntimePage(input: Parameters<typeof readRequiredRuleRuntime>[0] & {
  offset?: number; snapshot?: string;
}) {
  const offset = input.offset ?? 0;
  must(Number.isSafeInteger(offset) && offset >= 0 &&
    (input.snapshot === undefined || /^[a-f0-9]{64}$/u.test(input.snapshot)) &&
    (offset === 0 || input.snapshot !== undefined), '完整运行证据续页需要原snapshot和有效游标');
  const packet = await readRequiredRuleRuntime(input), text = JSON.stringify(packet);
  const snapshot = requiredRuleDigest(text);
  must(offset <= text.length && (input.snapshot === undefined || input.snapshot === snapshot),
    '完整运行证据版本变化或游标越界');
  const end = Math.min(offset + 3000, text.length);
  return { protocol: 'lightmao-required-rule-runtime-page-v1' as const,
    playtestId: input.job.id, sourceSha256: input.job.sourceSha256, status: packet.status,
    snapshot, offset, totalChars: text.length, text: text.slice(offset, end),
    nextOffset: end < text.length ? end : null, complete: end === text.length,
    semanticCoverage: 'unknown' as const, wholeGameVerified: false as const,
    grantsAcceptance: false as const, grantsPermissions: false as const };
}
export type RequiredRuleRuntimePacket = Awaited<ReturnType<typeof readRequiredRuleRuntime>>;
