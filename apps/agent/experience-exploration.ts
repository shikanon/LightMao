import { isDeepStrictEqual } from 'node:util';
import type { Store } from '../../packages/shared/store.ts';
import type { ToolDetail } from '../../packages/shared/types.ts';
import {
  bindMethod,
  executionFailure,
  type ExperienceContext,
  type MethodExperience,
} from './capability-experience.ts';
import { memoryContentSha } from './memory-evidence.ts';
import { MemoryDelivery } from './project-memory-delivery.ts';

type Reference = { id: string; revision: number };
type Handoff = Reference & { path: string; sha256: string };
export type ExperienceReport = Reference & { useRef: string; checkRef: string };
type Signal = ExperienceReport & {
  scope: 'project' | 'personal';
  runId: string;
  signal: 'method-repeat' | 'reported';
  method: MethodExperience['target'];
  useSha: string;
  checkSha: string;
};
type Context = {
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  // A new contract, work revision or unrelated Act request starts clean.
  objective: () => readonly unknown[];
  method: () => ExperienceContext;
  experience: (
    id: string,
    revision: number,
  ) => (Reference & { method?: MethodExperience; historyDraft?: string }) | undefined;
  history?: { delivered: (draft: Reference & { historyDraft?: string }) => void; paused:(id:string,revision:number)=>boolean };
  personal?: () => readonly Handoff[];
  external: (name: string, args: unknown) => boolean;
  trace: (signal: Signal) => void;
  warn: (error: unknown) => void;
};
type Exposure = Reference & { scope: Signal['scope']; tool?: string; after: number };
type State = { id: string; sessionId: string; projectId: string; signals: Signal[] };
const key = (id: string, revision: number) => id + ':' + revision;
const kind = 'experience-exploration';
const short = (id: string) => 'r_' + id.slice(0, 12);
const housekeeping = new Set([
  'record_progress',
  'read_progress',
  'update_plan',
  'resolve_operation',
]);
const assessments = new Set([
  'verify_project',
  'review_visual_output',
  'run_browser_playtest',
  'run_godot_playtest',
]);
const pending = new Set([
  'unknown',
  'pending',
  'queued',
  'running',
  'in_progress',
  'submitted',
  'processing',
]);

/** Exposure is never adoption. A repeated identical failure of the actual
 * recommended tool is a reason to remove a nudge, not a causal attribution.
 * For general lessons require the agent's explicit attribution plus separate,
 * host-validated, ordered receipts. No attempt, permission or global memory is
 * created by this observer. No extra model request is scheduled. */
export class ExperienceExploration {
  private state?: State;
  private objective = '';
  private sequence = 0;
  private delivered = new Map<string, Exposure>();
  private observed = new Map<string, number>();
  private failures = new Map<string, { operation: string; ref: string }>();
  private handoffs?: readonly Handoff[];
  private pending = false;
  private wire = this.delivery();

  constructor(
    private store: Store,
    private context: Context,
  ) {}

  private delivery() {
    return new MemoryDelivery((ids, _, phase) => {
      if (phase !== 'delivered') return;
      for (const value of ids) {
        const { id, revision, scope } = JSON.parse(value) as Exposure;
        this.expose(id, revision, scope);
      }
    });
  }

  private current() {
    const { ownerId, projectId, sessionId } = this.context;
    const objective = JSON.stringify(this.context.objective());
    if (!this.state || this.objective !== objective) {
      const id = memoryContentSha(JSON.stringify([ownerId, projectId, sessionId, objective]));
      if (this.state) this.wire = this.delivery();
      this.objective = objective;
      this.delivered.clear();
      this.observed.clear();
      this.failures.clear();
      this.handoffs = undefined;
      const saved = this.store.get<State>(kind, id, ownerId);
      this.state = { id, projectId, sessionId, signals: saved?.signals ?? [] };
      this.pending = !!this.state.signals.length;
    }
    return this.state;
  }

  paused = (id: string, revision: number) =>
    this.context.history?.paused(id,revision) || this.current().signals.some((s) => s.id === id && s.revision === revision);

  // A system section survives compaction. Withdraw just the old automatic
  // suggestion on the next request, leaving direct reads and evidence intact.
  startup(text: string) {
    if (!this.context.history && !this.current().signals.length) return text;
    return text
      .split('\n')
      .filter((line) => {
        if (!line.startsWith('{"dataOnly":true,')) return true;
        const row = JSON.parse(line);
        return (
          row.ref ||
          row.use === 'resolve' ||
          !['hypothesis', 'history'].includes(row.memoryKind) ||
          !this.paused(row.id, row.revision)
        );
      })
      .join('\n');
  }

  private expose(id: string, revision: number, scope: Exposure['scope']) {
    if (!Number.isSafeInteger(revision) || revision < 1 || this.paused(id, revision)) return;
    const k = key(id, revision);
    if (this.delivered.has(k)) return;
    const note = scope === 'project' ? this.context.experience(id, revision) : undefined;
    if (scope === 'project' && (!note || note.method?.outcome === 'avoid')) return;
    if (note?.historyDraft) this.context.history?.delivered(note);
    const target = note?.method?.target;
    this.delivered.set(k, {
      id,
      revision,
      scope,
      after: this.sequence,
      tool: target && 'tool' in target ? target.tool : undefined,
    });
  }

  // Only top-level host fields from a matched wire projection. Never parse
  // embedded Markdown, a user quote, a directory listing or a title as a use.
  projected(ids: readonly string[], text: string) {
    for (const line of text.split('\n')) {
      if (!line.startsWith('{')) continue;
      const page = JSON.parse(line);
      if (!page.dataOnly || page.metadata) continue;
      for (const item of [page, page.memories, page.provisional].flat()) {
        if (
          item?.id &&
          ids.includes(item.id) &&
          item.use !== 'resolve' &&
          (item.memoryKind === 'hypothesis' || item.memoryKind === 'history')
        )
          this.expose(item.id, item.revision, 'project');
      }
    }
  }

  onPayload(payload: unknown) {
    this.current();
    this.wire.observe(payload);
  }

  observe(
    detail: ToolDetail,
    args: unknown,
    result: readonly { type: string; text?: string }[],
    metadata?: unknown,
  ) {
    this.current();
    if (detail.name === 'search_capabilities' && !detail.isError) {
      const text = result.find((p) => p.type === 'text')?.text;
      if (!text) return;
      const page = JSON.parse(text);
      if (!page.metadataOnly) return;
      for (const { experience: hit } of page.matches ?? []) {
        if (hit?.outcome !== 'prefer' || !hit.revision) continue;
        const ref = { id: hit.noteId, revision: hit.revision, scope: 'project' };
        this.wire.prepare([JSON.stringify(ref)], 'read', JSON.stringify(hit), detail.toolCallId);
      }
      return;
    }
    if (
      detail.name === 'read_file' &&
      this.context.personal &&
      detail.state === 'completed' &&
      !detail.isError
    ) {
      const path = (args as { path?: string })?.path;
      const ref =
        typeof path === 'string' &&
        path.endsWith('.json') &&
        (this.handoffs ??= this.context.personal()).find((r) => r.path === path);
      if (ref) {
        const text = result.find((p) => p.type === 'text')?.text;
        if (!text || text.length > 8192 || !text.startsWith('{')) return;
        // read_file returns a host header and a framed, untrusted body. Require
        // an exact complete page of this handoff, not a partial/cached path hit.
        const header = JSON.parse(text.split('\n', 1)[0]);
        if (
          header.path === path &&
          header.sha256 === ref.sha256 &&
          header.offset === 0 &&
          header.nextOffset === null &&
          !header.jsonSelection
        )
          this.wire.prepare(
            [JSON.stringify({ id: ref.id, revision: ref.revision, scope: 'personal' })],
            'read',
            text,
            detail.toolCallId,
          );
        return;
      }
    }
    if (!this.delivered.size || housekeeping.has(detail.name)) return;
    const meta = metadata as
      { status?: string; outcome?: string; dispatched?: boolean } | undefined;
    const diagnostic = detail.diagnostic;
    if (
      !['completed', 'failed'].includes(detail.state) ||
      detail.systemPermission ||
      detail.outputGuard ||
      detail.feedback?.task === 'unknown' ||
      meta?.dispatched ||
      pending.has(meta?.status ?? '') ||
      pending.has(meta?.outcome ?? '') ||
      (diagnostic &&
        (diagnostic.delivery !== 'failed' || diagnostic.recovery === 'verify_first')) ||
      this.context.external(detail.name, args)
    ) {
      this.failures.delete(detail.name);
      return;
    }
    this.observed.set(detail.id, ++this.sequence);
    if (!executionFailure(detail)) {
      this.failures.delete(detail.name);
      return;
    }
    const matches = [...this.delivered.values()].filter(
      (r) => r.tool === detail.name && !this.paused(r.id, r.revision),
    );
    if (matches.length !== 1) return;
    const operation = memoryContentSha(JSON.stringify([diagnostic?.code, args]));
    const prior = this.failures.get(detail.name);
    this.failures.set(detail.name, { operation, ref: detail.id });
    if (prior?.operation === operation && prior.ref !== detail.id)
      this.pause(
        {
          id: matches[0].id,
          revision: matches[0].revision,
          useRef: prior.ref,
          checkRef: detail.id,
        },
        'method-repeat',
      );
  }

  report = (raw: ExperienceReport) => {
    try {
      const { id, revision, useRef, checkRef } = raw;
      const { resolve } = this.context.method();
      if (
        this.pause(
          { id, revision, useRef: resolve(useRef), checkRef: resolve(checkRef) },
          'reported',
        )
      )
        return { paused: true, currentObjectiveOnly: true };
    } catch (error) {
      this.context.warn(error);
    }
    return {
      paused: false,
      message: '无法核实本轮采用和独立失败依据。照常根据现状调整，不必为记录而重试。',
    };
  };

  private pause(report: ExperienceReport, signal: Signal['signal']) {
    const { id, revision, useRef, checkRef } = report;
    const state = this.current();
    const ref = this.delivered.get(key(id, revision));
    const used = this.observed.get(useRef),
      checked = this.observed.get(checkRef);
    if (
      !ref ||
      !used ||
      !checked ||
      used <= ref.after ||
      checked <= used ||
      this.paused(id, revision)
    )
      return;
    const { ownerId, projectId, sessionId, runId } = this.context;
    const note = ref.scope === 'project' ? this.context.experience(id, revision) : undefined;
    if (
      ref.scope === 'project'
        ? !note
        : !this.context.personal?.().some((r) => r.id === id && r.revision === revision)
    )
      return;
    const effect = this.store.get<ToolDetail>('tool-detail', checkRef, ownerId);
    if (!effect) return;
    const bound = bindMethod(
      this.store,
      ownerId,
      projectId,
      sessionId,
      new Set([runId]),
      this.context.method(),
      { useRef, outcome: 'avoid' },
      { kind: 'tool', ref: checkRef },
    );
    if (
      ('tool' in bound.target && assessments.has(bound.target.tool)) ||
      (note?.method && !isDeepStrictEqual(note.method.target, bound.target))
    )
      return;
    const entry: Signal = {
      id,
      revision,
      useRef,
      checkRef,
      scope: ref.scope,
      runId,
      signal,
      method: bound.target,
      useSha: bound.useSha,
      checkSha: effect.sha256,
    };
    const next = { ...state, signals: [...state.signals, entry].slice(-24) };
    this.store.put(kind, ownerId, next);
    this.state = next;
    this.pending = true;
    try {
      this.context.trace(entry);
    } catch (error) {
      this.context.warn(error);
    }
    return true;
  }

  hint() {
    const { signals } = this.current();
    if (!this.pending) return '';
    this.pending = false;
    const refs = signals.slice(-3).map((s) => ({
      id: s.id,
      revision: s.revision,
      signal: s.signal,
      use: short(s.useRef),
      check: short(s.checkRef),
    }));
    return (
      '当前目标已暂停以下版本的经验推荐，先前建议仅供回溯。' +
      JSON.stringify(refs) +
      '同一操作重复失败或实际采用后复验存在差距，因果待核。保留有效成果，说明新假设和区分成败的最小验证，再按原标准复验。遵守用户指定方法与停止条件，未知或在途先查单，禁止重复提交。'
    );
  }
}
