import { createHash } from 'node:crypto';
import { projectSearchContext } from './project-search-context.ts';
import type { ProjectSearchResult } from './project-search.ts';
import { invalidPageLimit } from './read-page-limit.ts';
import { webObservation } from './working-memory-web.ts';
import { mediaObservation } from './working-memory-media.ts';
import { notDelivered } from './tool-feedback.ts';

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
  'read_skill_resource', 'search_capabilities',
  'read_progress',
  'read_game_version',
  'read_subagent_memory',
  'discover_capabilities',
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

type Range = { identity: string; start: number; end: number };

export interface ActLoopStamp {
  tool: string;
  sha256: string;
  invalidArguments?: true;
  /** A live read can corroborate a mixed loop, never stop a poll on its own. */
  live?: true;
  page?: Range;
  search?: { scope: string; hits: Range[]; preview?: string; blocked?: true };
}

export interface ActLoopCheckpoint {
  turn: number;
  interval: number;
  decision: 'continue' | 'stop';
  consecutiveRepeatedTurns: number;
  requiredRepeatedTurns: number;
  repeatedTools: string[];
  cause?: 'invalid-arguments';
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

/** Only for SDK failures which skipped dispatch. Never infer nonexecution
 * from the text of an executed tool, especially an external tool. */
export function invalidArgumentStamp(
  tool: string, args: unknown, content: readonly { type: string; text?: string }[],
): ActLoopStamp | undefined {
  if (content.length !== 1 || content[0].type !== 'text') return;
  const text = content[0].text;
  if (text === invalidPageLimit)
    return { tool, invalidArguments: true, sha256: digest([tool, args, text]) };
  if (!text?.startsWith(`Validation failed for tool "${tool}":`)) return;
  const end = text.indexOf('\nReceived arguments:');
  if (end < 0) return;
  return { tool, invalidArguments: true, sha256: digest([tool, args, text.slice(0, end)]) };
}

/** Compare declared reads or definite pre-dispatch failures. Never hash an
 * entire private view, credentials or tool bodies into the checkpoint. */
export function mixedReadStamp(
  tool: string, args: unknown,
  result: { content: readonly unknown[]; details?: unknown }, isError: boolean,
  context: { readOnlyMcp?: boolean; viewDigest?: string } = {},
): ActLoopStamp | undefined {
  if (isError && notDelivered(object(result.details) || {}))
    return { tool, sha256: digest([tool, args, result.content, 'not-dispatched']) };
  if (context.readOnlyMcp)
    return { tool, live: true, sha256: digest([tool, args, isError, result.content]) };
  if (context.viewDigest && (tool === 'browser_observe' || tool === 'computer_observe'))
    return { tool, live: true, sha256: digest([tool, args, context.viewDigest]) };
}

/** A known, read-only observation. Unknown effects, polling and writes
 * cannot be evidence of a stall. No source text is kept by the watchdog. */
export function actLoopObservation(
  tool: string,
  args: unknown,
  result: { content: readonly { type: string; text?: string }[]; details?: unknown },
  isError: boolean,
): ActLoopStamp | undefined {
  if (tool==='analyze_attachment' && isError && object(result.details)?.unsupported===true &&
      object(result.details)?.attachment===true && !object(result.details)?.savedJobId)
    return {tool,sha256:digest([tool,object(args)?.assetId,'unsupported'])};
  // Only immutable, read-only pages participate in the hard loop stop. A
  // live view, job poll or paid submission can never acquire a read stamp.
  if (!isError && (tool === 'read_web_guidance' || tool === 'search_web_guidance' ||
      (tool === 'analyze_attachment' && object(result.details)?.attachment === true &&
        !object(result.details)?.savedJobId && object(args)?.view === undefined))) {
    const input = { name: tool, args: object(args) || {}, result };
    const observation = tool === 'analyze_attachment' ? mediaObservation(input) : webObservation(input);
    if (!observation || (tool === 'analyze_attachment' && !observation.range)) return;
    const { key, version, range } = observation;
    return {
      tool,
      sha256: digest([tool, key, version, range]),
      ...(range && range[1] > range[0] ? { page: {
        identity: digest([tool, key, version, range[2]]), start: range[0], end: range[1],
      } } : {}),
    };
  }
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
      return {
        tool,
        sha256: digest([tool, inspection.path, parameters?.jsonPointer, parameters?.check, parameters?.derive, page]),
        ...(parameters?.jsonPointer === undefined && parameters?.check === undefined &&
            parameters?.derive === undefined && Number(inspection.end) > Number(inspection.offset)
          ? { page: { identity: digest([inspection.path, inspection.fileSha256]),
              start: Number(inspection.offset), end: Number(inspection.end) } }
          : {}),
      };
    if (tool === 'read_tool_result' && inspection.origin === 'tool-archive')
      return { tool, sha256: digest([tool, parameters?.view ?? 'archive', page]) };
  }
  if (!result.content.length || result.content.some((part) => part.type !== 'text')) return;
  const texts = result.content.map((part) => part.text ?? '');
  // Never treat arbitrary tool text as project evidence. Preserve exact fingerprints
  // for errors, incomplete empty scans and cursor continuations.
  if (tool === 'search_project' && !isError && object(result.details)?.projectSearch === true &&
      texts.length === 1 && !parameters?.cursor) {
    try {
      const page: ProjectSearchResult = JSON.parse(texts[0]);
      if (!projectSearchContext(page, 4000) || page.scope.resumed || !page.scope.enumerationComplete)
        return { tool, sha256: digest([tool, args, isError, texts]) };
      // Only compare different keywords on a verified, stable obstacle.
      // Research mode still compares exact calls, as it does for normal hits.
      if (!page.complete && !page.next && !page.matches.length && page.blockedVersion &&
          ['file_too_large', 'binary', 'invalid_utf8', 'non_text_target'].includes(page.stoppedBy || '')) {
        return {
          tool, sha256: digest([tool, args, isError, texts]),
          search: {
            blocked: true, hits: [],
            scope: digest([page.scope.path, page.scope.glob, page.stoppedBy, page.blockedVersion, !!page.scope.flags]),
          },
        };
      }
      if (!page.issues.length && ((page.complete && !page.truncated && !page.next) ||
          (page.stoppedBy === 'match_limit' && page.next && page.matches.length))) {
        return {
          tool, sha256: digest([tool, args, isError, texts]),
          search: {
            scope: digest([page.scope.path, page.scope.glob, page.scanned, page.skipped, page.scanVersion]),
            ...(page.alsoFoundIn?.length && { preview: digest(page.alsoFoundIn) }),
            hits: page.matches.map(m => ({
              identity: digest([m.path, m.fileSha256]), start: m.charOffset, end: m.charOffset + m.matchLength,
            })),
          },
        };
      }
    } catch {
      // Unknown protocol: only an exact repeat can count.
    }
  }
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
  private readonly seen = new Map<string, { turn: number; source?: boolean; page?: Range }>();
  private readonly repeated = new Set<string>();
  private previousInvalidBatch?: string;
  private mixedBatch?: string;
  private mixedRepeats = 0;
  private invalidTurns = 0;
  private turn = 0;
  private streak = 0;
  private readonly interval: number;

  constructor(interval = 30, private readonly trackSearchProgress = true) {
    this.interval = actLoopCheckInterval(interval);
  }

  resetEvidence() {
    this.seen.clear();
    this.repeated.clear();
    this.previousInvalidBatch = undefined;
    this.mixedBatch = undefined;
    this.mixedRepeats = 0;
    this.invalidTurns = this.streak = 0;
  }

  get advice() {
    if (this.mixedRepeats >= 2)
      return '混合工具调用中的读取反复得到相同结果。先复用已有材料，核对其他操作的实际进度，等待异步任务时只查询原任务，不重复提交。';
    if (this.invalidTurns)
      return '上一轮工具参数校验失败，调用未执行。按当前工具声明核对报错字段、范围和可选值，勿原样重试。缺少能力时改用可用工具或说明阻碍。';
    if (this.streak >= 2 && this.repeated.has('search_project'))
      return '连续读搜没有新增命中位置或未读内容。停止换词重搜，先看 skipped、guidance 和 next，复用已有结果，按用户目标交付或验证。确实缺少能力时说明具体阻碍，不要为打破循环而修改文件。';
    if (this.streak && this.repeated.has('read_file'))
      return '本轮读取未得到新范围。先复用上下文里的同版本源码。确需补读时按未读区间或具体符号定位，不要更换偏移量反复扫描。已有足够信息时执行下一步。';
    if (this.streak && ['read_web_guidance','search_web_guidance','analyze_attachment'].some(t => this.repeated.has(t)))
      return '本轮没有新增资料。先复用工作记忆中的结果，按 nextGap 补读缺失区间。若内容已足够，请推进任务。';
    return this.streak >= 2
      ? '连续多轮得到相同的工具结果。定位尚未解决的条件，复用已有回执，改用能提供新证据的验证方法。'
      : '';
  }

  finishTurn(stamps: readonly (ActLoopStamp | undefined)[]): ActLoopCheckpoint | undefined {
    const turn = ++this.turn;
    // Count model decisions, never parallel calls in a single reply. Two
    // opportunities to correct the exact same rejected batch are enough.
    const invalid = stamps.length && stamps.every(s => s?.invalidArguments)
      ? digest(stamps.map(s => s!.sha256).sort()) : undefined;
    this.invalidTurns = invalid ? (invalid === this.previousInvalidBatch ? this.invalidTurns + 1 : 1) : 0;
    this.previousInvalidBatch = invalid;
    if (this.invalidTurns >= 3) return {
      turn, interval: this.interval, decision: 'stop', cause: 'invalid-arguments',
      consecutiveRepeatedTurns: this.invalidTurns, requiredRepeatedTurns: 3,
      repeatedTools: [...new Set(stamps.map(s => s!.tool))].sort(),
    };
    // A write, poll or unknown outcome may invalidate every observation.
    // A mixed batch has no guaranteed ordering relative to the effect.
    const uncertain = stamps.includes(undefined) || (stamps.length > 0 && stamps.every(stamp => stamp?.live));
    // Unknown side effects invalidate hard evidence, but need not suppress
    // guidance about a repeating subset. Never stop a run on this alone.
    const known = uncertain ? stamps.flatMap(s => s ? [s.sha256] : []).sort() : [];
    const mixed = known.length ? digest([stamps.length, known]) : undefined;
    this.mixedRepeats = mixed && mixed === this.mixedBatch ? this.mixedRepeats + 1 : 0;
    this.mixedBatch = mixed;
    if (uncertain) this.seen.clear();
    // Test the union of previous turns, never other reads in this batch.
    // Sliding a page by one character is progress if it exposes a single new character.
    const recent = turn - 2 * this.interval;
    const covered = (page: Range) => {
      let cursor = page.start;
      const ranges: Range[] = [];
      for (const item of this.seen.values()) {
        if ((item.turn >= recent || item.source) && item.page?.identity === page.identity &&
            item.page.end > page.start && item.page.start < page.end) ranges.push(item.page);
      }
      for (const range of ranges.sort((a, b) => a.start - b.start)) {
        if (range.start > cursor) break;
        cursor = Math.max(cursor, range.end);
        if (cursor >= page.end) return true;
      }
      return false;
    };
    // Searches never grant file-read coverage. A new hit outside all read ranges
    // counts once. A completed empty scan of the same scope adds no new location.
    const searchKeys = (search: NonNullable<ActLoopStamp['search']>) =>
      search.blocked ? ['blocked:' + search.scope] : search.hits.length
        ? [...search.hits.map(hit => digest(['hit', hit])), ...(search.preview ? ['preview:' + search.preview] : [])]
        : ['empty:' + search.scope];
    const repeated =
      stamps.length > 0 &&
      stamps.every((stamp) => {
        if (this.trackSearchProgress && stamp?.search) {
          const { hits } = stamp.search;
          return searchKeys(stamp.search).every((key, i) =>
            this.seen.has(key) || (i < hits.length && covered(hits[i])));
        }
        const last = stamp && this.seen.get(stamp.sha256);
        return !!last && last.turn >= recent || !!stamp?.page && covered(stamp.page);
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
      this.seen.set(stamp.sha256, { turn, page: stamp.page, source: stamp.tool === 'read_file' });
      if (this.trackSearchProgress && stamp.search) {
        for (const key of searchKeys(stamp.search)) {
          this.seen.delete(key);
          this.seen.set(key, { turn });
        }
      }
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
