import { createHash } from 'node:crypto';
import { perceptionAnyOriginalsSchema, perceptionNativeOriginalsProtocol } from '../../packages/shared/perception-originals.ts';
import { authenticatePerceptionNativeResponse } from './perception-native-response.ts';
import { perceptionInput, perceptionResult, type PerceptionJob } from '../../packages/shared/perception.ts';
import { audioFrameOrderGuidance } from '../../packages/shared/audio-frame-order-clock.ts';
import { inspectPcm16Wav } from '../../packages/shared/wav.ts';
import { inspectEvidenceMp4 } from '../../packages/shared/video-evidence.ts';

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const hash = (value: unknown) => digest(JSON.stringify(value));
function canonical(value: any): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value)
    .filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}';
  return JSON.stringify(value);
}
function must(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const bytes = (data: string) => {
  const raw = Buffer.from(data, 'base64');
  must(raw.toString('base64') === data, '原感知输入Base64不符');
  return raw;
};

/** Independently reconstruct the ordinary reference request from saved inputs,
 * then check its exact original wire hash. No API parser, current model config,
 * network, repair or inferred media is used here. Full HTTP response identity
 * cannot be recovered from the legacy metadata/content archive. */
export function authenticatePerceptionOriginalArchive(
  responseText: string, owner: string, reported: PerceptionJob,
) {
  must(Buffer.byteLength(responseText) <= 16_000_000, '原感知档案GET超过边界；未截断');
  const packet = perceptionAnyOriginalsSchema.parse(JSON.parse(responseText));
  const hasNative = packet.records.some(row => row.kind === 'perception-native-response');
  must(packet.jobId === reported.id && packet.records.length === (hasNative ? 7 : 6) &&
    new Set(packet.records.map(row => row.kind)).size === packet.records.length &&
    (packet.protocol !== perceptionNativeOriginalsProtocol ||
      (packet.responseEnvelope === 'native-record-present') === hasNative), '原感知档案缺行或重复');
  const original = new Map(packet.records.map(row => {
    must(row.bytes === Buffer.byteLength(row.text) && row.sha256 === digest(row.text),
      '原感知档案记录字节或SHA不符');
    const body = JSON.parse(row.text);
    must(body.id === row.id && (row.kind === 'usage' || row.id === reported.id), '原感知档案记录地址不符');
    return [row.kind, body];
  }));
  const job = original.get('perception-job');
  const { ownerId, key: _key, ...publicJob } = job;
  must(ownerId === owner && equal(publicJob, reported), '原感知档案任务与GET回执或owner不符');
  must(job.status === 'completed' && (job.purpose === 'vision' || job.purpose === 'audio') &&
    job.assetPromptReview === undefined && job.audioFidelityReview === undefined &&
    job.videoMotionReview === undefined && job.visualScore === undefined &&
    job.referenceVersion === undefined && job.rubricVersion === undefined, '原参考档案混入评审或未完成');
  const savedInput = original.get('perception-input');
  const input = perceptionInput.parse(savedInput.input);
  must(equal(input, savedInput.input) && hash({ ...input, requestId: undefined }) === job.inputSha256 &&
    ['projectId', 'sessionId', 'runId', 'requestId', 'purpose', 'sourceVersion', 'referenceVersion', 'traceId', 'spanId']
      .every(field => equal((input as any)[field], job[field])) &&
    !input.assetPromptReview && !input.audioFidelityReview && !input.videoMotionReview,
  '原感知输入或完整任务范围不符');
  const manifest: PerceptionJob['inputManifest'] = [];
  for (const frame of input.frames) {
    const raw = bytes(frame.data);
    must(frame.mime === 'image/png' ? raw.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      : raw[0] === 255 && raw[1] === 216, '原感知图片格式不符');
    manifest.push({ id: frame.id, kind: 'image', sha256: digest(raw), bytes: raw.length, seconds: frame.seconds });
  }
  for (const audio of input.audios) {
    const raw = bytes(audio.data);
    if (audio.format === 'wav') must(raw.toString('ascii', 0, 4) === 'RIFF' &&
      raw.toString('ascii', 8, 12) === 'WAVE', '原感知WAV格式不符');
    if (audio.clock) {
      const pcm = inspectPcm16Wav(raw, 1_800_000, 12.25, {
        sampleRate: 24000, channels: 1, mismatch: '原帧序音频格式不符',
      });
      must(pcm.frameCount === audio.clock.frameCount && pcm.durationSeconds === audio.durationSeconds,
        '原帧序音频实际计数不符');
    }
    manifest.push({ id: audio.id, kind: 'audio', sha256: digest(raw), bytes: raw.length,
      seconds: audio.offsetSeconds, durationSeconds: audio.durationSeconds, ...(audio.clock ? { clock: audio.clock } : {}) });
  }
  for (const video of input.videos || []) {
    const raw = bytes(video.data), measured = inspectEvidenceMp4(raw);
    must(Math.abs(measured.durationSeconds - video.durationSeconds) <= .00001, '原视频实际时间不符');
    manifest.push({ id: video.id, kind: 'video', sha256: digest(raw), bytes: raw.length,
      seconds: video.offsetSeconds, durationSeconds: measured.durationSeconds, video: {
        codec: measured.codec, width: measured.width, height: measured.height, frameCount: measured.frameCount,
        modelSamplingFps: video.fps, timelineSha256: hash(measured.frameSeconds), audioCaptured: false,
      } });
  }
  must(manifest.reduce((sum, row) => sum + row.bytes, 0) <= 4 * 1024 * 1024 &&
    new Set(manifest.map(row => row.id)).size === manifest.length && equal(manifest, job.inputManifest),
  '原感知完整输入字节清单不符');
  const request = original.get('perception-request'), response = original.get('perception-response');
  for (const archive of [request, response]) {
    const { sha256, ...body } = archive;
    must(hash(body) === sha256 && archive.archiveVersion === 'perception-http-trace-v1' &&
      archive.id === job.id && archive.jobId === job.id && archive.ownerId === owner &&
      archive.purpose === job.purpose && archive.rubricVersion === job.rubricVersion,
    '原感知请求或响应身份/SHA不符');
  }
  must(equal(request.scope, { projectId: job.projectId, sessionId: job.sessionId,
    runId: job.runId, requestId: job.requestId }) && request.inputSha256 === job.inputSha256 &&
    request.sourceVersion === job.sourceVersion && request.referenceVersion === job.referenceVersion &&
    equal(request.evidenceManifest, manifest) && digest(request.systemPrompt) === request.systemPromptSha256 &&
    digest(request.sanitizedUserText) === request.sanitizedUserTextSha256,
  '原感知请求范围、文字或输入清单不符');
  // Reference tasks never use the attachment-only shortened labels.
  must(request.evidenceLabels === undefined, '原参考任务含非参考证据别名');
  const content: Record<string, unknown>[] = [{ type: 'text', text: JSON.stringify({
    question: input.question, evidence: manifest.map(({ sha256: _, bytes: __, ...frame }) => frame),
  }) }];
  for (const frame of input.frames) content.push(
    { type: 'text', text: `证据 ${frame.id}，原始时间 ${frame.seconds} 秒` },
    { type: 'image_url', image_url: { url: `data:${frame.mime};base64,${frame.data}` } },
  );
  for (const audio of input.audios) content.push(
    { type: 'text', text: `证据 ${audio.id}，offsetSeconds=${audio.offsetSeconds}, durationSeconds=${audio.durationSeconds}` +
      (audio.clock ? `，clock=decoded-frame-order；${audioFrameOrderGuidance}` : '') },
    { type: 'input_audio', input_audio: { data: audio.data, format: audio.format } },
  );
  for (const video of input.videos || []) content.push(
    { type: 'text', text: `证据 ${video.id}，原始起点 ${video.offsetSeconds} 秒，片段时长 ${video.durationSeconds} 秒。仅视频画面，无声音。` },
    { type: 'video_url', video_url: { url: `data:${video.mime};base64,${video.data}`, fps: video.fps } },
  );
  const userText = content.filter(part => part.type === 'text').map(part => String(part.text)).join('\n');
  const parameters = { model: job.model, stream: false, temperature: 0, thinking: { type: 'disabled' },
    response_format: { type: 'json_object' }, max_tokens: 4096 };
  must(equal(request.parameters, { ...parameters, modelSha256: digest(job.model) }) &&
    digest(userText) === request.userTextSha256 && userText.length === request.userTextOriginalChars,
  '原感知请求参数或完整用户文字不符');
  const wire = JSON.stringify({ model: job.model,
    messages: [{ role: 'system', content: request.systemPrompt }, { role: 'user', content }],
    stream: false, temperature: 0, max_tokens: 4096, thinking: { type: 'disabled' },
    response_format: { type: 'json_object' },
  });
  must(digest(wire) === request.requestBodySha256 && Buffer.byteLength(wire) === request.requestBodyBytes,
    '从原输入重建的原感知HTTP请求不符');
  const usage = original.get('usage'), output = original.get('perception-output');
  must(usage.id === job.usageId && usage.userId === owner && usage.perceptionJobId === job.id &&
    usage.status === 'completed' && usage.model === job.model && usage.upstreamStatus === 200 &&
    usage.capability === (job.purpose === 'audio' ? 'audio' : 'vision') &&
    response.usageId === job.usageId && response.requestArchiveSha256 === request.sha256 &&
    response.requestBodySha256 === request.requestBodySha256 && response.transportOutcome === 'received' &&
    response.httpStatus === 200 && response.finishReason === 'stop' &&
    response.protocolVersion === request.protocolVersion &&
    response.rawOutput?.kind === 'perception-output' && response.rawOutput.id === job.id &&
    typeof output.text === 'string' && digest(output.text) === job.outputSha256 &&
    response.rawOutput.sha256 === job.outputSha256 && response.rawOutput.chars === output.text.length &&
    response.rawOutput.bytes === Buffer.byteLength(output.text),
  '原感知输出、完整结束或费用链不符');
  for (const [from, to] of [['prompt_tokens', 'promptTokens'], ['completion_tokens', 'completionTokens'],
    ['total_tokens', 'totalTokens'], ['audio_tokens', 'audioTokens']] as const)
    must(response.usage?.[from] === usage[to], '原感知费用计数不符');
  if (packet.protocol === perceptionNativeOriginalsProtocol && !hasNative)
    must(response.nativeResponseArchive === undefined, '原感知完整响应档案缺行，未回退历史认证');
  const nativeResponse = hasNative
    ? authenticatePerceptionNativeResponse(original.get('perception-native-response'), owner, request, response, usage, output)
    : undefined;
  // Independently check the existing ordinary envelope transformations.
  // Arbitrary fields, measurements and uncertainty text cannot be discarded.
  const parsed = JSON.parse(output.text.replace(/^\s*```(?:json)?\s*/, '').replace(/\s*```\s*$/, ''));
  const notes: string[] = [];
  if (typeof parsed?.unknowns === 'string' && parsed.unknowns.trim()) {
    parsed.unknowns = [parsed.unknowns];
    notes.push('unknowns: original string retained as one array item');
  }
  if (Array.isArray(parsed?.observations)) for (const [index, observation] of parsed.observations.entries()) {
    if (job.purpose === 'vision' && observation?.energy === '') {
      delete observation.energy; notes.push(`observations[${index}].energy: empty nonsemantic vision annotation`);
    }
    for (const field of ['startSeconds', 'endSeconds']) if (typeof observation?.[field] === 'number' &&
      observation[field + '_legacy'] === observation[field]) {
      delete observation[field + '_legacy'];
      notes.push(`observations[${index}].${field}_legacy: exact duplicate of ${field}`);
    }
  }
  const result = perceptionResult.parse(parsed);
  must(!result.scores && !result.assetPromptReview && !result.audioFidelityReview && !result.videoMotionReview,
    '原参考输出混入评审');
  for (const [index, observation] of result.observations.entries()) {
    const frame = manifest.find(row => row.id === observation.evidenceId);
    must(frame && (observation.transcript === undefined || job.purpose === 'audio' && frame.kind === 'audio') &&
      (!observation.timeBasis || frame.kind === 'video'), '原输出证据或模态不符');
    if (frame.kind === 'image') continue;
    if (observation.timeBasis === 'clip-relative') {
      if (observation.startSeconds !== undefined) observation.startSeconds += frame.seconds;
      if (observation.endSeconds !== undefined) observation.endSeconds += frame.seconds;
      observation.timeBasis = 'source-absolute';
      notes.push(`observations[${index}].timeBasis: explicit clip-relative + video offset ${frame.seconds} to source-absolute`);
    }
    must(frame.durationSeconds !== undefined && frame.durationSeconds > 0 &&
      !(observation.startSeconds !== undefined && observation.endSeconds !== undefined &&
        observation.endSeconds < observation.startSeconds), '原输出时间范围不符');
    for (const field of ['startSeconds', 'endSeconds'] as const) {
      const value = observation[field];
      if (value === undefined) continue;
      const start = frame.seconds, end = start + frame.durationSeconds;
      must(value >= start - .005 - 1e-9 && value <= end + .005 + 1e-9, '原输出超出实际时间范围');
      const bound = Math.min(end, Math.max(start, value));
      if (bound !== value) {
        observation[field] = bound;
        notes.push(`observations[${index}].${field}: ${value} snapped to ${frame.kind} boundary ${bound}`);
      }
    }
  }
  must(equal(result, job.result) && equal(notes.length ? notes : undefined, job.normalizationNotes),
    '原输出与报告结果或原规范化说明不符');
  return {
    status: 'recorded-archives-authenticated' as const,
    requestSha256: request.sha256 as string, responseSha256: response.sha256 as string,
    outputSha256: job.outputSha256 as string, inputRecordSha256: packet.records.find(row => row.kind === 'perception-input')!.sha256,
    requestWireValidation: 'reconstructed-exact-original-sha' as const,
    responseEnvelopeValidation: nativeResponse?.validation ?? 'not-archived' as const,
    ...(nativeResponse ? { nativeResponse } : {}),
    originalRecordIdentities: packet.records.map(({ text: _, ...row }) => row),
    request, response, output,
  };
}
