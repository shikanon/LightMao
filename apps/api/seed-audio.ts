import { z } from 'zod';
import { inspectPcm16Wav } from '../../packages/shared/wav.ts';
import {
  providerFailureSummary,
  safeDiagnosticText,
} from '../../packages/shared/provider-error.ts';
import { boundedJson } from './decisions.ts';

export const seedAudioModel = 'seed-audio-1.0';
export const seedAudioEndpoint = 'https://openspeech.bytedance.com/api/v3/tts/create';
export const seedAudioMaxBytes = 120 * 24000 * 4 + 65536;
export const seedAudioReferenceLimit = 10_000_000;
const receipt = z.object({
  audio: z
    .string()
    .min(8)
    .max(Math.ceil((seedAudioMaxBytes * 4) / 3) + 4),
  duration: z.number().positive().max(120.25),
  original_duration: z.number().positive().max(120),
});

export async function submitSeedAudio(options: {
  key: string;
  endpoint?: string;
  requestId: string;
  prompt: string;
  referenceBase64?: string;
  signal: AbortSignal;
}) {
  const { key, endpoint, requestId, prompt, referenceBase64, signal } = options;
  const response = await fetch(endpoint || seedAudioEndpoint, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
      'x-api-request-id': requestId,
    },
    body: JSON.stringify({
      model: seedAudioModel,
      text_prompt: prompt,
      audio_config: { format: 'wav', sample_rate: 24000, enable_subtitle: false },
      ...(referenceBase64 ? { references: [{ audio_data: referenceBase64 }] } : {}),
    }),
  });
  if (!response.ok) {
    let payload: unknown;
    try {
      payload = await boundedJson(response, 16384);
    } catch {
      /* A bounded diagnostic can still record the upstream status. */
    }
    const providerError = providerFailureSummary(
      response.status,
      payload,
      response.headers,
      [key],
      payload === undefined,
    );
    // A timeout or server error can occur after provider acceptance.
    throw Object.assign(Error('音频生成请求未完成'), {
      providerError,
      ...(response.status >= 400 && response.status < 500 && response.status !== 408
        ? { upstreamStatus: response.status }
        : {}),
    });
  }
  const body = receipt.parse(await boundedJson(response, 17 * 1024 * 1024));
  const bytes = Buffer.from(body.audio, 'base64');
  if (bytes.toString('base64') !== body.audio) throw Error('音频响应不是规范Base64');
  const audio = inspectPcm16Wav(bytes, seedAudioMaxBytes, 120.25);
  if (audio.sampleRate !== 24000 || Math.abs(audio.durationSeconds - body.duration) > 0.25)
    throw Error('生成音轨的真实采样与提供方回执不一致');
  return {
    bytes,
    upstreamStatus: response.status,
    metadata: {
      durationSeconds: audio.durationSeconds,
      originalDurationSeconds: body.original_duration,
      sampleRate: audio.sampleRate,
      channels: audio.channels,
      rms: audio.rms,
      peak: audio.peak,
      providerLogId: safeDiagnosticText(response.headers.get('x-tt-logid'), 160, [key]),
    },
  };
}
