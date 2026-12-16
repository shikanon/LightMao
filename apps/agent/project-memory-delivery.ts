import type { MemoryAccess } from './project-memory-usage.ts';

type Receipt = (
  ids: string[],
  access: MemoryAccess,
  phase: 'prepared' | 'delivered',
  text: string,
) => void;
type Projection = { ids: string[]; text: string; access: MemoryAccess; callId?: string };
type Message = {
  role: string;
  content: unknown;
  tool_call_id?: string;
  type?: string;
  call_id?: string;
  output?: unknown;
};

function includes(message: Message, text: string) {
  return typeof message.content === 'string'
    ? message.content.includes(text)
    : Array.isArray(message.content) &&
        message.content.some((p) => typeof p?.text === 'string' && p.text.includes(text));
}

/** Per-run only. Count final request content, never user echoes, model acknowledgement or implied adoption. */
export class MemoryDelivery {
  private pending: Projection[] = [];
  private ranges = new Map<string, Map<number, number>>();
  constructor(private record: Receipt) {}

  prepare(ids: string[], access: MemoryAccess, text: string, callId?: string) {
    if (!ids.length || !text) return;
    this.record(ids, access, 'prepared', text);
    this.pending.push({ ids, access, text, callId });
    if (this.pending.length > 64) this.pending.shift();
  }

  observe(payload: unknown) {
    if (!this.pending.length) return;
    const { messages } = payload as { messages?: Message[] };
    if (!Array.isArray(messages)) return;
    this.pending = this.pending.filter(({ ids, access, text, callId }) => {
      const found = messages.some((m) =>
        access === 'shown'
          ? ['system', 'developer'].includes(m.role) && includes(m, text)
          : !!callId &&
            ((m.role === 'tool' && m.tool_call_id === callId && includes(m, text)) ||
              (m.type === 'function_call_output' &&
                m.call_id === callId &&
                includes({ ...m, content: m.output }, text))),
      );
      if (!found) return true;
      if (access === 'search' && ids.length === 1) {
        const page = JSON.parse(text);
        if (page.metadata === false && page.version && Number.isSafeInteger(page.totalChars)) {
          const key = ids[0] + '/' + page.version;
          const ranges = this.ranges.get(key) ?? new Map<number, number>();
          const end = page.nextOffset ?? page.totalChars;
          if (end > page.offset && end <= page.totalChars) ranges.set(page.offset, end);
          this.ranges.set(key, ranges);
          let through = 0;
          for (const [start, stop] of [...ranges].sort(([a], [b]) => a - b)) {
            if (start > through) break;
            through = Math.max(through, stop);
          }
          if (through === page.totalChars) {
            access = 'read';
            this.ranges.delete(key);
          }
        }
      }
      this.record(ids, access, 'delivered', text);
      return false;
    });
  }
}
