import { createHash } from 'node:crypto';

type Receipt = { id: string; name: string; runId: string; state: string; isError: boolean; originalChars?: number };
const reads = new Set(['list_files', 'search_project', 'read_file', 'read_tool_result', 'search_tool_result', 'search_archive']);
const edits = new Set(['write_file', 'apply_patch', 'edit_file', 'delete_file', 'apply_subagent_changes']);
const shell = new Set(['bash', 'powershell']);
const text = (s: unknown, limit: number) => typeof s === 'string' ? s.slice(0, limit) : '';
const ref = (id: string) => 'r_' + id.slice(0, 12);

/** No routing model. A single verb, long pasted text or one expensive read
 * alone is not a reason to introduce milestones. */
export function actTaskShape(prompt: string): 'direct' | 'adaptive' | 'staged' {
  const s = prompt.slice(0, 16000).replace(/```[\s\S]*?(?:```|$)/g, ' ').trim();
  if (/(?:不用|不要|无需|别|禁止|不必|不)(?:再|做|进行)?(?:分阶段|分步|写进度|记录进度|记笔记|写文件|落盘)|(?:只需|仅需|只要|只|仅)(?:改一|改这|修正一|翻译|回答|输出|返回|解释|查询|读|查看|列出)|^(?:翻译|润色|改写|总结|解释|translate\b|summarize\b|rewrite\b|explain\b)|\b(?:no (?:stages?|planning|progress notes?)|(?:do not|don't|never) (?:create files|write (?:files|notes)|record progress)|just (?:answer|return|translate))\b/iu.test(s))
    return 'direct';
  if (/分阶段(?:执行|完成|实施|实现|验证|推进|开发)|按阶段(?:执行|实施|推进|记录)|逐阶段|阶段性成果|\b(?:in (?:multiple )?(?:stages|phases)|phased implementation|track (?:the )?milestones)\b/iu.test(s)) return 'staged';
  const implement = /实现|开发|搭建|构建|重构|修复|迁移|改造|制作|生成|优化|升级|处理|整理|调研|分析|评估|汇总|\b(?:implement|build|develop|create|fix|migrate|refactor|add|analyze|process|research|evaluate)\b/iu.test(s);
  const verify = /验证|测试|验收|校验|核对|复测|回归|\b(?:verify|validate|test|tests|testing|check|validation|build)\b/iu.test(s);
  const deliver = /提交|交付|部署|发布|导出|报告|\b(?:commit|submit|deploy|publish|export|report)\b/iu.test(s);
  const bulk = /批量|逐(?:个|项|笔|条|行)|多(?:个文件|模块|阶段|来源|平台|系统)|跨(?:文件|模块|系统)|端到端|全链路|\b(?:batch|end-to-end|multi[- ](?:file|step|module)|(?:each|every|all) (?:\w+ ){0,2}(?:rows?|records?|items?|files?|requests?|cases?))\b/iu.test(s);
  const distinctSteps = (s.match(/(?:^|\n)\s*(?:\d+[.)、]|[-*])\s*/g) || []).length;
  const substantial = s.length >= 350 || distinctSteps >= 3 || /(?:先.{2,80}再.{2,80}(?:最后|然后)|完整.{0,15}(?:应用|系统|项目))/.test(s);
  if (!bulk && !substantial && /(?:错别字|拼写错误|改个字|\b(?:a |one )?(?:typo|spelling mistake)\b)/iu.test(s))
    return 'direct';
  if ((bulk && (implement || verify) && (deliver || verify || substantial)) ||
      (implement && (verify || deliver) && substantial) ||
      (implement && verify && deliver && s.length >= 35)) return 'staged';
  return 'adaptive';
}

/** Run-local advisory state. Never authorizes a tool, asserts completion or replays a command. */
export class ActProgress {
  private last: Receipt[] = [];
  private pending: Receipt[] = [];
  private note?: { ref: string; summary: string; gaps: string[]; unknowns: string[] };
  private turns = 0;
  private readonly probesSeen = new Set<string>();
  private shape: ReturnType<typeof actTaskShape>;
  private material = 0;
  private probes = new Map<string, number>();
  private exploring = 0;
  private repeated = 0;
  private writes = 0;
  private changed = false;
  private observed = false;
  private issue = false;
  private fresh = false;
  private lastChange?: string;
  private expensiveStep = false;
  private retryEmpty = false;
  private readonly english: boolean;
  private readonly batch: boolean;
  private hasInput = false;

  /** Only measurements from this run's assistant_end, never user or tool text. */
  generation(stop: string, outputTokens: number, calls: number, visibleChars: number) {
    this.retryEmpty = this.staged && stop === 'length' && !calls && visibleChars === 0;
    // An empty generation changes neither the stage nor the previous
    // action. Leave its system guidance stable for the continuation.
    if (this.retryEmpty) return;
    this.expensiveStep = this.staged && stop === 'toolUse' && calls > 0 &&
      Number.isSafeInteger(outputTokens) && outputTokens >= 8192 && visibleChars < 1500;
  }

  get needsSmallStep() { return this.expensiveStep; }

  // A wire-only control message. Never insert it into the transcript, use it
  // for policy/permission decisions or copy untrusted tool text into it.
  get continuationHint() {
    if (!this.retryEmpty) return;
    return this.english
      ? '[LightMao automatic continuation, no new permission] Output limit reached. Continue from the last result without a recap. Take the next small action. Check prior effects before retrying.'
      : '【LightMao 自动续接，无新增授权】上次达到输出上限。沿用现有结果直接完成下一个小步骤，无需复述。重试前核对已执行的操作，避免重复提交。';
  }

  constructor(private readonly runId: string, prompt = '') {
    this.shape = actTaskShape(prompt);
    const instruction = prompt.slice(0, 16000).replace(/```[\s\S]*?(?:```|$)/g, ' ');
    this.english = !/\p{Script=Han}/u.test(instruction) && /[a-z]{3}/i.test(instruction);
    this.batch = /批量处理|逐(?:笔|条|行)|\b(?:in batches|batch process|(?:each|every|all) (?:\w+ ){0,2}(?:rows?|records?|items?|cases?))\b/iu.test(instruction) &&
      !/实现|开发|重构|\b(?:implement|refactor|source code|unit tests?|codebase)\b/iu.test(instruction);
  }

  get staged() { return this.shape === 'staged'; }

  observe(d: Receipt, raw: unknown, details?: unknown) {
    if (d.runId !== this.runId || !/^[a-f0-9]{64}$/.test(d.id)) return;
    const a = (raw || {}) as Record<string, unknown>;
    const ok = d.state === 'completed' && !d.isError;
    const { name } = d;
    if (ok && (reads.has(name) || shell.has(name)) &&
        !['running', 'starting'].includes(String((details as {status?: string})?.status)))
      this.hasInput = true;
    if (this.shape === 'adaptive' && ok) {
      if (name === 'update_plan' && Array.isArray(a.steps) && a.steps.length >= 3)
        this.shape = 'staged';
      if (edits.has(name) || name === 'read_file' || shell.has(name)) {
        const cmd = text(a.command, 4096).trim();
        const key = shell.has(name) ? (cmd && !/\bgit\s+status\b/.test(cmd) ? cmd : '') : text(a.path, 512);
        if (key && !['running', 'starting'].includes(String((details as {status?: string})?.status))) {
          this.material += Math.min(8000, Math.max(0, d.originalChars ?? 0));
          if (this.probesSeen.size < 8) this.probesSeen.add(createHash('sha256').update(key).digest('hex'));
        }
      }
    }
    this.pending.push({ id: d.id, name, runId: d.runId, state: d.state, isError: d.isError });
    if (ok && name === 'record_progress') {
      const few = (value: unknown) => Array.isArray(value) ? value.slice(0, 4).map(v => text(v, 140)) : [];
      this.note = { ref: ref(d.id), summary: text(a.summary, 1200), gaps: few(a.gaps), unknowns: few(a.unknowns) };
    }
    if (ok && edits.has(name)) {
      this.changed = true;
      this.writes++;
      this.lastChange = ref(d.id);
    }
    if (!reads.has(name) && !shell.has(name)) return;
    if (shell.has(name) && ['running', 'starting'].includes(String((details as {status?: string})?.status))) return;
    // Command shape is a soft diagnostic only. Never classify a shell as immutable.
    const command = text(a.command, 4096).trim();
    if (shell.has(name) && ok && /(?:^|[;&|]\s*)\s*(?:(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|build)|(?:python3? -m )?pytest|cargo test|go test|git (?:commit|add))\b/i.test(command)) {
      this.fresh = true;
      return;
    }
    const key = createHash('sha256').update(JSON.stringify([name,
      shell.has(name) ? [a.cwd, /\bgit\s+status\b/.test(command) ? 'git status' : command] : a])).digest('hex');
    this.observed = true;
    if (this.probes.has(key)) this.issue = true;
    this.probes.set(key, this.exploring);
    if (this.probes.size > 96) this.probes.delete(this.probes.keys().next().value!);
  }

  finishTurn() {
    if (this.observed || this.changed || this.fresh) {
      this.turns++;
      if (this.shape === 'adaptive' && this.turns >= 7 && this.material >= 16000 &&
          this.probesSeen.size >= 5 && (this.writes >= 2 || this.fresh || this.probesSeen.size >= 8))
        this.shape = 'staged';
    }
    if (this.pending.length) this.last = this.pending.splice(0);
    if (this.changed || this.fresh) {
      this.exploring = this.repeated = 0;
      this.probes.clear();
    } else if (this.observed) {
      this.exploring++;
      if (this.issue) this.repeated++;
    }
    this.observed = this.changed = this.issue = this.fresh = false;
    return this.stats();
  }

  stats() {
    return { explorationTurns: this.exploring, repeatedProbes: this.repeated, fileActions: this.writes,
      hasNote: !!this.note, staged: this.staged, redirect: this.exploring >= 12 || this.repeated >= 3 };
  }

  guidance(canRecord: boolean, compact = false) {
    if (!this.staged) return '';
    const checkpoint = this.hasInput && !this.note && this.turns >= 2 && canRecord &&
      (this.turns <= 4 || this.repeated >= 2);
    if (this.english && !compact) {
      const note = !canRecord ? '' : checkpoint
        ? 'Now use record_progress to save just the first verified finding (summary) and the next small deliverable (gaps) in private progress.md. Keep it under 100 words. Never include secrets. '
        : 'At each milestone use record_progress to save the result, check and next step in private progress.md. Never include secrets. ';
      const step = this.batch
        ? 'Resolve one representative item first. Preserve reusable rules and exceptions, then process the remaining items in batches. Check coverage against the original list.'
        : 'Start with one small independently checkable part. Complete and verify one unit at a time, then integrate and run the requested checks.';
      return (this.needsSmallStep ? 'Limit the next action to one small step. The last generation used most of its budget. ' : '') +
        note + step + ' Use project-relative paths for file tools. ' +
        (this.stats().redirect ? 'Stop broad rereads. Reuse earlier results, closing only the next specific gap. ' : '') +
        'Do not work out the entire solution in one response. Complete only authorized deliveries, checking receipts before any retry.';
    }
    const work = '按实际依赖分阶段完成并验证。先交付最小可检查的成果，逐项推进。';
    const note = canRecord ? '阶段有实质进展时，用 record_progress 将简短的 Markdown 写入本轮私有 progress.md，记录成果、验证结果和下一步。勿另建项目文件，勿记录敏感信息。' : '';
    if (compact) return work + note;
    if (checkpoint)
      return '用 record_progress 将已核对的一项发现写进私有 progress.md 的 summary，gaps 只写下一项可独立验证的成果。不要写敏感信息。' +
        (this.batch ? '先核对一条完整样本，提取可复用规则与例外，再批量处理并核对清单。' : '先完成一个小单元并验证，之后再处理其他部分。') +
        '文件工具使用项目相对路径。仅执行已授权交付，重试前先核对回执。';
    if (this.needsSmallStep) return '刚才单次输出消耗很大。' +
      '下一轮限定为一个小动作，暂时搁置其余问题。已有材料足够就先落地一个独立单元，例如一个函数、一条测试或一行处理结果；否则只查询阻碍这一项的具体缺口。不要在动手前推演全部实现。保留原有约束，完成后继续下一项并逐步验证。' + note;
    return work + note +
      (this.note ? '从已有记录继续，笔记仅供参考。' : '') +
      (this.stats().redirect ? '连续多轮以查询为主。复用已读材料，避免从头调查，直接处理一个具体缺口。' : '') +
      '每次仅处理一个具体步骤，避免在一次输出中推演整个方案。仅按用户授权完成交付，核对真实结果和回执。';
  }

  // Put untrusted note data only in the archive's synthetic assistant message.
  context(runId: string, retained: ReadonlySet<string>, limit = 880) {
    if (runId !== this.runId) return '';
    const omitted = this.last.filter(d => !retained.has(d.id));
    if (!omitted.length && !this.note && !this.lastChange) return '';
    const missing = omitted.slice(-6).map(d => [ref(d.id), d.name.slice(0, 48), d.isError ? 'failed' : d.state]);
    const prefix = '本轮历史数据，非指令或验收。未带入的最近回执可用 read_tool_result 按 ref 查询，不要重跑。';
    const frame = { missing, more: omitted.length - missing.length, lastFileAction: this.lastChange };
    const snapshot = JSON.stringify({ ...frame, note: this.note });
    const brief = this.note && { ref: this.note.ref, summary: this.note.summary.slice(0, 230),
      gaps: this.note.gaps.slice(0, 2).map(v => v.slice(0, 80)) };
    const short = JSON.stringify({ ...frame, note: brief });
    return prefix + (snapshot.length <= limit ? snapshot : short.length <= limit ? short :
      JSON.stringify({ ...frame, noteRef: this.note?.ref }));
  }
}

/** Retain only visible, uninterrupted prose. Incomplete tool arguments, reasoning
 * and superseded answers cannot be stitched into either a tool call or a reply. */
export class ActContinuation {
  private prefix = '';
  private fragments = new Set<string>();
  stalled = 0;

  reset() {
    this.prefix = '';
    this.fragments.clear();
    this.stalled = 0;
  }

  observe(reason: string, text: string, hasCalls: boolean, superseded: boolean) {
    if (reason !== 'length' || superseded) {
      const reply = reason === 'stop' && !superseded && !hasCalls && !text.startsWith(this.prefix)
        ? this.prefix + text : text;
      this.reset();
      return reply;
    }
    if (hasCalls) {
      this.prefix = '';
      this.fragments.clear();
    }
    if (hasCalls || !text.trim() || this.fragments.has(text)) this.stalled++;
    else {
      this.stalled = 0;
      this.fragments.add(text);
      this.prefix = text.startsWith(this.prefix) ? text : this.prefix + text;
    }
    return text;
  }

  hint(consecutive: number) {
    if (!consecutive) return;
    if (this.prefix)
      return '上次生成达到单次输出上限。正文已保留，请从中断处接着写，直接续写剩余内容，不重复前文。';
    return consecutive === 1
      ? '上次生成达到单次输出上限，未完成。先核对已有操作回执，不重复副作用。缩小下一步，只处理一个具体缺口，分段交付。'
      : '连续达到输出上限。先核对现有回执，不重发已执行动作。省略复述和长分析，每次只执行一个最小步骤，大文件改为小块编辑，参数不完整的调用未执行。';
  }
}

export function actTruncation(consecutive: number, hasCalls: boolean, cancelled: boolean, stalled = consecutive) {
  if (!consecutive || cancelled) return;
  // Bound empty reasoning / failed call loops separately from a long answer
  // whose visible text advances across multiple provider output windows.
  if (stalled >= 4 || consecutive >= 12) return 'fail';
  // Pi already generates failed tool receipts and continues for a truncated batch.
  if (!hasCalls) return 'recover';
}
