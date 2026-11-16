function requireWav(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}

function parsePcm16Wav(
  bytes: Buffer,
  maxBytes: number,
  maxSeconds: number,
  requiredFormat?: { channels: number; sampleRate: number; mismatch: string },
) {
  requireWav(bytes.length >= 46 && bytes.length <= maxBytes, '音轨尺寸超出采样预算');
  requireWav(
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WAVE' &&
      bytes.readUInt32LE(4) + 8 === bytes.length,
    '音轨不是完整RIFF/WAVE',
  );
  let format: { channels: number; sampleRate: number; block: number } | undefined;
  let data: Buffer | undefined;
  let offset = 12;
  for (; offset + 8 <= bytes.length;) {
    const kind = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    requireWav(start + size <= bytes.length, '音轨数据块被截断');
    if (kind === 'fmt ') {
      requireWav(
        !format && size >= 16 && bytes.readUInt16LE(start + 14) === 16,
        '需要真实PCM16采样',
      );
      const tag = bytes.readUInt16LE(start);
      requireWav(
        tag === 1 ||
          (tag === 0xfffe &&
            size >= 40 &&
            bytes.readUInt16LE(start + 16) >= 22 &&
            bytes.readUInt16LE(start + 18) === 16 &&
            bytes.subarray(start + 24, start + 40).toString('hex') ===
              '0100000000001000800000aa00389b71'),
        '需要真实PCM16采样',
      );
      const channels = bytes.readUInt16LE(start + 2);
      const sampleRate = bytes.readUInt32LE(start + 4);
      const block = bytes.readUInt16LE(start + 12);
      if (requiredFormat)
        requireWav(
          channels === requiredFormat.channels && sampleRate === requiredFormat.sampleRate,
          requiredFormat.mismatch,
        );
      requireWav(
        (channels === 1 || channels === 2) &&
          sampleRate >= 8000 &&
          sampleRate <= 48000 &&
          block === channels * 2 &&
          bytes.readUInt32LE(start + 8) === sampleRate * block,
        'PCM音轨声道、采样率或字节布局不符',
      );
      format = { channels, sampleRate, block };
    }
    if (kind === 'data') {
      requireWav(!data && size > 0 && size % 2 === 0, '音轨采样数据无效');
      data = bytes.subarray(start, start + size);
    }
    offset = start + size + (size % 2);
  }
  requireWav(offset === bytes.length, '音轨末尾包含不完整数据块');
  requireWav(format && data && data.length % format.block === 0, '音轨缺少完整PCM样本');
  const frameCount = data.length / format.block;
  const durationSeconds = frameCount / format.sampleRate;
  requireWav(durationSeconds <= maxSeconds, '采音窗口超过实际媒体预算');
  return { format, data, frameCount, durationSeconds };
}

/** Verify actual PCM bytes, frame count and duration before using WAV metadata. */
export function pcm16WavLayout(bytes: Buffer, maxBytes: number, maxSeconds: number) {
  const { format, data, frameCount } = parsePcm16Wav(bytes, maxBytes, maxSeconds);
  return {
    sampleRate: format.sampleRate, channels: format.channels, blockBytes: format.block,
    frameCount, data, dataOffset: data.byteOffset - bytes.byteOffset,
  };
}

/** Verify actual PCM bytes, frame count and duration before using WAV metadata. */
export function inspectPcm16Wav(
  bytes: Buffer,
  maxBytes: number,
  maxSeconds: number,
  requiredFormat?: { channels: number; sampleRate: number; mismatch: string },
) {
  const { format, data, frameCount, durationSeconds } = parsePcm16Wav(
    bytes, maxBytes, maxSeconds, requiredFormat,
  );
  let square = 0;
  let peak = 0;
  for (let i = 0; i < data.length; i += 2) {
    const value = data.readInt16LE(i) / 32768;
    square += value * value;
    peak = Math.max(peak, Math.abs(value));
  }
  return {
    sampleRate: format.sampleRate,
    channels: format.channels,
    frameCount,
    durationSeconds,
    rms: Math.sqrt(square / (frameCount * format.channels)),
    peak,
    silent: peak === 0,
  };
}

export function clipPcm16Wav(
  bytes: Buffer,
  limits: { bytes: number; seconds: number },
  window: { startMs: number; durationMs: number; fadeOutMs: number },
) {
  const { format, data, frameCount, durationSeconds } = parsePcm16Wav(
    bytes, limits.bytes, limits.seconds,
  );
  const { sampleRate, channels, block } = format;
  const { startMs, durationMs, fadeOutMs } = window;
  const start = Math.floor(startMs * sampleRate / 1000);
  const frames = Math.floor(durationMs * sampleRate / 1000);
  const fadeFrames = Math.floor(fadeOutMs * sampleRate / 1000);
  requireWav(
    [start, frames, fadeFrames].every(Number.isSafeInteger) &&
      start >= 0 && frames > 0 && start + frames <= frameCount &&
      fadeFrames >= 0 && fadeFrames <= frames,
    '音效裁剪窗口超出源采样范围',
  );
  const output = Buffer.alloc(44 + frames * block);
  output.write('RIFF', 0);
  output.writeUInt32LE(output.length - 8, 4);
  output.write('WAVEfmt ', 8);
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(channels, 22);
  output.writeUInt32LE(sampleRate, 24);
  output.writeUInt32LE(sampleRate * block, 28);
  output.writeUInt16LE(block, 32);
  output.writeUInt16LE(16, 34);
  output.write('data', 36);
  output.writeUInt32LE(frames * block, 40);
  data.copy(output, 44, start * block, (start + frames) * block);
  for (let frame = frames - fadeFrames; frame < frames; frame++) {
    const gain = (frames - 1 - frame) / Math.max(1, fadeFrames - 1);
    for (let channel = 0; channel < channels; channel++) {
      const at = 44 + frame * block + channel * 2;
      output.writeInt16LE(Math.round(output.readInt16LE(at) * gain), at);
    }
  }
  return { bytes: output, sourceDurationSeconds: durationSeconds };
}

/** Exact PCM selection for evidence. Never round indices, resample or fade. */
export function selectPcm16Wav(
  bytes: Buffer,
  limits: { bytes: number; seconds: number },
  window: { startSample: number; endSample: number },
) {
  const { format, data, frameCount } = parsePcm16Wav(bytes, limits.bytes, limits.seconds);
  const { startSample, endSample } = window;
  requireWav(Number.isSafeInteger(startSample) && Number.isSafeInteger(endSample) &&
    startSample >= 0 && endSample > startSample && endSample <= frameCount,
    '音轨窗口须为父采样内的非空整数区间');
  const { channels, sampleRate, block } = format;
  const count = endSample - startSample;
  const output = Buffer.alloc(44 + count * block);
  output.write('RIFF', 0);
  output.writeUInt32LE(output.length - 8, 4);
  output.write('WAVEfmt ', 8);
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(channels, 22);
  output.writeUInt32LE(sampleRate, 24);
  output.writeUInt32LE(sampleRate * block, 28);
  output.writeUInt16LE(block, 32);
  output.writeUInt16LE(16, 34);
  output.write('data', 36);
  output.writeUInt32LE(count * block, 40);
  data.copy(output, 44, startSample * block, endSample * block);
  return output;
}
