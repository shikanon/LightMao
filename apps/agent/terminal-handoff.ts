import { randomUUID } from 'node:crypto';
import { ShellRequestError } from './shell-log.ts';

export interface TerminalHost {
  emit: (type: string, event: Record<string, unknown>) => void;
  authorize: () => Promise<void>;
}
export type TerminalAction = {
  id: string;
  cursor?: number;
  input?: string;
  finish?: boolean;
};

// Ephemeral, local-only channel. Nothing typed or echoed during takeover
// enters the run event stream, process log, tool archive or model history.
export class TerminalHandoff {
  readonly id = randomUUID();
  private text = '';
  private start = 0;
  private resolve!: () => void;
  readonly done = new Promise<void>(resolve => { this.resolve = resolve; });
  private closed = false;
  constructor(readonly owner: string, readonly run: string, private host: TerminalHost,
    private write: (input: string) => void) {}
  append(chunk: string) {
    this.text += chunk;
    if (this.text.length > 65536) {
      const kept = this.text.slice(-65536).replace(/^[\udc00-\udfff]/, '');
      this.start += this.text.length - kept.length;
      this.text = kept;
    }
  }
  close() {
    this.closed = true;
    this.text = '';
    this.resolve();
  }
  async exchange(owner: string, run: string, action: TerminalAction) {
    if (this.closed || owner !== this.owner || run !== this.run || action.id !== this.id)
      throw Object.assign(Error('终端接管已结束'), { statusCode: 409 });
    if (action.finish) { this.close(); return { finished: true }; }
    if (action.input) {
      await this.host.authorize();
      if (this.closed) throw Object.assign(Error('终端接管已结束'), { statusCode: 409 });
      if (Buffer.byteLength(action.input) > 65536)
        throw new ShellRequestError('PROCESS_INPUT_LIMIT', '单次输入超过 64 KiB');
      this.write(action.input);
      return { written: true };
    }
    const cursor = action.cursor ?? 0;
    return {
      output: this.text.slice(Math.max(0, cursor - this.start)),
      cursor: this.start + this.text.length,
      gap: cursor < this.start,
    };
  }
}
