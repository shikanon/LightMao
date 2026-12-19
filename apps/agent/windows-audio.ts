import { Worker } from 'node:worker_threads';

export interface AudioPreview {
  duration: number;
  preview: Uint8Array;
  samples: { offset: number; bytes: Uint8Array }[];
}

// One short-lived worker per upload. The caller supplies an owned file buffer
// that is no longer needed once it has been transferred to the worker.
export async function transcodeAudio(source: Buffer, signal: AbortSignal): Promise<AudioPreview> {
  signal.throwIfAborted();
  if (!source.length || source.length > 256 * 1024 * 1024) throw Error('音频文件大小无效');
  const bytes =
    source.byteLength === source.buffer.byteLength && source.buffer instanceof ArrayBuffer
      ? source.buffer
      : Uint8Array.from(source).buffer;
  const worker = new Worker(
    new URL('../../dist/runtime/windows-audio/worker.cjs', import.meta.url),
    {
      workerData: new Uint8Array(bytes),
      transferList: [bytes],
      env: {},
      execArgv: [],
    },
  );
  const timeout = AbortSignal.timeout(120000);
  const stop = AbortSignal.any([signal, timeout]);
  let cancel: () => void;
  try {
    return await new Promise<AudioPreview>((resolve, reject) => {
      cancel = () =>
        reject(signal.aborted ? signal.reason : Error('音频处理超时，请缩短音频后重试。'));
      worker.once('error', () => reject(Error('内置音频解码器加载失败，请更新轻喵后重试。')));
      worker.once('exit', () => reject(Error('音频转码意外中断。')));
      worker.once('message', (result: AudioPreview | { error: string }) => {
        if ('error' in result) reject(Error(result.error));
        else resolve(result);
      });
      stop.addEventListener('abort', cancel, { once: true });
      if (stop.aborted) cancel();
    });
  } finally {
    stop.removeEventListener('abort', cancel!);
    await worker.terminate();
  }
}
