import { Worker } from 'node:worker_threads';

export const textAttachment =
  /\.(md|txt|jsonl?|csv|tsv|[jt]sx?|cs|gd|ya?ml|shader|glsl|godot|html?|css|xml|py|rs|java|go|sql|log|toml|srt|vtt)$/i;
export const officeAttachment =
  /\.(doc[xm]?|dot[xm]?|ppt[xm]?|pps[xm]?|xls[xmb]?|xlt[xm]?|od[stp]|pdf)$/i;

// Keep heavy binary and XML readers off the agent event loop. Stop malformed inputs
// even if a third-party reader is stuck in a synchronous loop.
function parseDocument(name: string, bytes: Buffer, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const worker = new Worker(
      new URL(
        import.meta.url.endsWith('.ts') ? './document-worker.ts' : './document-worker.js',
        import.meta.url,
      ),
      {
        workerData: { name, bytes },
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 384 },
      },
    );
    const abort = () => finish(signal.reason);
    const timeout = setTimeout(() => finish(Error('文档解析超时')), 30000);
    let done = false;
    function finish(error: unknown, text?: string) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      void worker.terminate();
      if (text !== undefined) resolve(text);
      else reject(error);
    }
    signal.addEventListener('abort', abort, { once: true });
    worker.once('error', finish);
    worker.once('exit', () => finish(Error('本机文档解析器意外退出')));
    worker.once('message', ({ error, text, encrypted }) =>
      finish(
        Object.assign(Error(error), { name: encrypted ? 'PasswordException' : 'Error' }),
        text,
      ),
    );
  });
}

export async function attachmentText(name: string, bytes: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  if (
    officeAttachment.test(name) ||
    bytes.subarray(0, 5).toString() === '%PDF-' ||
    bytes.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1'
  )
    return parseDocument(name, bytes, signal);
  if (!textAttachment.test(name)) throw Error('此格式没有内置正文提取器');
  const bom = bytes.subarray(0, 2).toString('hex');
  let text: string;
  try {
    text = new TextDecoder(bom === 'fffe' ? 'utf-16le' : bom === 'feff' ? 'utf-16be' : 'utf8', {
      fatal: true,
    }).decode(bytes);
  } catch (error) {
    if (!/\.(txt|csv|tsv|log|srt)$/i.test(name) || bom === 'fffe' || bom === 'feff') throw error;
    text = new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
  if (text.includes('\0')) throw Error('附件不是有效纯文本');
  return text;
}
