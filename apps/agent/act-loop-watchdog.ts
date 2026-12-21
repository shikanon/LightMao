import { createHash } from 'node:crypto';

const repeatedReadTools = new Set([
  'read_file',
  'list_files',
  'search_project',
  'inspect_project',
  'inspect_godot_integration',
  'inspect_module_links',
  'read_tool_result',
  'search_tool_result',
  'search_archive',
  'project_memory',
  'read_session_history',
  'read_skill_resource',
]);

const sha256 = /^[0-9a-f]{64}$/u;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function actLoopCheckInterval(value?: string | number) {
  const interval = value === undefined || value === '' ? 30 : Number(value);
  if (!Number.isInteger(interval) || interval < 6 || interval > 300)
    throw Error('LIGHTMAO_ACT_LOOP_CHECK_INTERVAL must be an integer from 6 to 300');
  return interval;
}

export interface ActLoopStamp {
  tool: string;
  sha256: string;
}

export interface ActLoopCheckpoint {
  turn: number;
  interval: number;
  decision: 'continue' | 'stop';
  consecutiveRepeatedTurns: number;
  requiredRepeatedTurns: number;
  repeatedTools: string[];
}

function digest(value: unknown) {
  const json = JSON.stringify(value, (_key, item: unknown) => {
    const record = object(item);
    return record
      ? Object.fromEntries(
          Object.keys(record)
            .sort()
            .map((key) => [key, record[key]]),
        )
      : item;
  });
  return createHash('sha256').update(json).digest('hex');
}

/** A known, read-only observation. Unknown effects, polling, writes and MCP
 * tools cannot be evidence of a stall. No source text is kept by the watchdog. */
export function actLoopObservation(
  tool: string,
  args: unknown,
  result: { content: readonly { type: string; text?: string }[]; details?: unknown },
  isError: boolean,
): ActLoopStamp | undefined {
  if (!repeatedReadTools.has(tool)) return;
  const parameters = object(args);
  const inspection = object(object(result.details)?.inspection);
  if (
    !isError &&
    inspection &&
    typeof inspection.fileSha256 === 'string' &&
    sha256.test(inspection.fileSha256) &&
    Number.isSafeInteger(inspection.offset) &&
    Number.isSafeInteger(inspection.end) &&
    (inspection.offset as number) >= 0 &&
    (inspection.end as number) >= (inspection.offset as number)
  ) {
    const page = [inspection.fileSha256, inspection.offset, inspection.end];
    if (tool === 'read_file' && typeof inspection.path === 'string')
      return { tool, sha256: digest([tool, inspection.path, parameters?.jsonPointer, page]) };
    if (tool === 'read_tool_result' && inspection.origin === 'tool-archive')
      return { tool, sha256: digest([tool, parameters?.view ?? 'archive', page]) };
  }
  if (!result.content.length || result.content.some((part) => part.type !== 'text')) return;
  const texts = result.content.map((part) => part.text ?? '');
  if (tool === 'search_archive' && !isError && texts.length === 1) {
    try {
      const page = JSON.parse(texts[0]);
      if (Array.isArray(page.matches)) {
        // Repeating a read creates a new archive ID for the same visible
        // snippet. Distinct offsets/cursors and new snippets remain novel.
        const matches = page.matches.map((m: Record<string, unknown>) =>
          typeof m.name === 'string' && repeatedReadTools.has(m.name)
            ? digest([m.runId, m.name, m.snippet])
            : digest(m));
        return {
          tool,
          sha256: digest([tool, args, page.hasMore, page.coverage?.complete, [...new Set(matches)].sort()]),
        };
      }
    } catch {
      // Unknown formats must retain their exact result identity.
    }
  }
  return { tool, sha256: digest([tool, args, isError, texts]) };
}

/** Independent, per-run monitor. Multiple calls within one model response
 * cannot make a turn repetitive; every result in it must match an older turn. */
export class ActLoopWatchdog {
  private readonly seen = new Map<string, number>();
  private readonly repeated = new Set<string>();
  private turn = 0;
  private streak = 0;
  private readonly interval: number;

  constructor(interval = 30) {
    this.interval = actLoopCheckInterval(interval);
  }

  get advice() {
    return this.streak >= 2
      ? '连续多轮得到相同的工具结果。定位尚未解决的条件，复用已有回执，改用能提供新证据的验证方法。'
      : '';
  }

  finishTurn(stamps: readonly (ActLoopStamp | undefined)[]): ActLoopCheckpoint | undefined {
    const turn = ++this.turn;
    // A write, poll or unknown outcome may invalidate every observation.
    // A mixed batch has no guaranteed ordering relative to the effect.
    const uncertain = stamps.includes(undefined);
    if (uncertain) this.seen.clear();
    const repeated =
      stamps.length > 0 &&
      stamps.every((stamp) => {
        const last = stamp && this.seen.get(stamp.sha256);
        return last !== undefined && turn - last <= 2 * this.interval;
      });
    if (repeated) {
      this.streak++;
      for (const stamp of stamps) if (stamp) this.repeated.add(stamp.tool);
    } else {
      this.streak = 0;
      this.repeated.clear();
    }
    for (const stamp of uncertain ? [] : stamps) {
      if (!stamp) continue;
      this.seen.delete(stamp.sha256);
      this.seen.set(stamp.sha256, turn);
    }
    while (this.seen.size > 4096) this.seen.delete(this.seen.keys().next().value!);
    if (turn % this.interval !== 0) return;
    const requiredRepeatedTurns = Math.max(3, Math.ceil(this.interval / 3));
    return {
      turn,
      interval: this.interval,
      decision: this.streak >= requiredRepeatedTurns ? 'stop' : 'continue',
      consecutiveRepeatedTurns: this.streak,
      requiredRepeatedTurns,
      repeatedTools: [...this.repeated].sort(),
    };
  }
}
