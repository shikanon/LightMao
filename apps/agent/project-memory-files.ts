import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Store } from '../../packages/shared/store.ts';
import {
  memoryContentSha,
  readMemoryEvidence,
  type MemoryEvidenceSource,
} from './memory-evidence.ts';
import {
  DREAM_CANDIDATE_KIND,
  DREAM_LIMITS,
  DREAM_SYSTEM_PROMPT,
  buildDreamPrompt,
  dreamReceipt,
  extractJsonPayload,
  validateDreamProposals,
  type DreamCandidate,
  type DreamCandidateStatus,
  type DreamComplete,
  type DreamGenerationSummary,
} from './project-dream-candidates.ts';

/**
 * File-first project memory.
 *
 * The markdown files under `<project.root>/memory/` are the authoring surface
 * and the human-readable source of truth for note content. The agent is
 * expected to create/edit/delete them with the ordinary file tools; there are
 * no bespoke memory write tools.
 *
 * Because a model can also rewrite frontmatter (including a self-declared
 * `status: approved`), the host keeps a small trust registry in SQLite:
 *   - which file path a stable note id maps to,
 *   - the last human-approved baseline (exact text + sha) used for rollback,
 *   - revision / lock / pending-correction / audit state.
 * A frontmatter `approved` without a host approval receipt is still `candidate`.
 */

export type MemoryStatus = 'candidate' | 'approved' | 'disputed' | 'retired';
export type AuditStatus = 'pending' | 'confirmed' | 'reverted';

export type MemorySource = MemoryEvidenceSource;

export type MemoryCorrectionAudit = {
  id: string;
  noteId: string;
  projectId: string;
  revision: number;
  fromRevision: number;
  reason: string;
  quote: string;
  status: AuditStatus;
  at: string;
  decidedAt?: string;
  decisionReason?: string;
};

export type MemoryAttention = {
  id: string;
  noteId: string;
  projectId: string;
  kind: 'evidence-drift' | 'locked-divergence' | 'counterexample' | 'missing';
  detail: string;
  at: string;
  status: 'open' | 'dismissed' | 'resolved';
};

export type MemoryNoteView = {
  id: string;
  projectId: string;
  path: string;
  category: string;
  topic: string;
  title: string;
  text: string;
  status: MemoryStatus;
  revision: number;
  reason?: string;
  source?: MemorySource;
  links: string[];
  tags: string[];
  counterTo?: string;
  at: string;
  updatedAt: string;
  locked: boolean;
  correctedBy?: 'agent';
  auditStatus?: AuditStatus;
  correctionReason?: string;
  prevRevision?: number;
  evidenceValid?: boolean;
  evidenceReason?: string;
  pendingLockedEdit?: boolean;
  missing?: boolean;
  backlinks: { id: string; topic: string }[];
  parallels: { id: string; topic: string }[];
};

// Compatibility aliases for the existing review UI types.
export type Experience = MemoryNoteView;
export type CorrectionAudit = MemoryCorrectionAudit;

type FileRegistry = {
  id: string;
  owner: string;
  projectId: string;
  path: string;
  category: string;
  title: string;
  body: string;
  status: MemoryStatus;
  revision: number;
  reason?: string;
  source?: MemorySource;
  links: string[];
  tags: string[];
  /** Unknown frontmatter keys preserved verbatim (as parsed YAML values). */
  extraFrontmatter?: Record<string, unknown>;
  counterTo?: string;
  locked: boolean;
  /** sha256 of the last raw file bytes observed by the host. */
  diskSha: string;
  /** sha256 of the content currently projected as effective/live. */
  liveSha: string;
  /** Last human-confirmed baseline raw text and hash (rollback anchor). */
  baselineSha: string;
  baselineText: string;
  /** An unlocked agent edit is live but awaiting audit. */
  pendingCorrection: boolean;
  /** A locked file has an unaccepted on-disk divergence. */
  pendingLockedEdit: boolean;
  auditStatus?: AuditStatus;
  correctedBy?: 'agent';
  correctionReason?: string;
  prevRevision?: number;
  evidenceValid?: boolean;
  evidenceReason?: string;
  missing?: boolean;
  at: string;
  updatedAt: string;
};

type HistoryRecord = {
  id: string;
  owner: string;
  projectId: string;
  noteId: string;
  revision: number;
  at: string;
  reason?: string;
  note: { topic: string; text: string };
  status: MemoryStatus;
  correctedBy?: 'agent';
  auditStatus?: AuditStatus;
  correctionReason?: string;
};

const REG_KIND = 'project-memory-file-v1';
const AUDIT_KIND = 'project-memory-file-audit';
const ATT_KIND = 'project-memory-file-attention';
const HIST_KIND = 'project-memory-file-history';
const META_KIND = 'project-memory-file-meta';

export const MEMORY_DIRNAME = 'memory';
const INBOX_DIR = '_inbox';
const ARCHIVE_DIR = '_archive';
const INDEX_FILENAME = 'README.md';
const MAX_NOTE_CHARS = 20_000;
const MAX_TITLE_CHARS = 120;
const INDEX_MAX_ITEMS = 4;
const INDEX_TITLE_CHARS = 48;
const INDEX_MAX_BYTES = 640;

const nowIso = () => new Date().toISOString();

const fail = (statusCode: number, message: string, code: string): never => {
  throw Object.assign(new Error(message), { statusCode, code });
};

const noteIdForPath = (relPath: string) =>
  memoryContentSha('lightmao-memory-v1:' + relPath).slice(0, 16);

function byteLength(value: string) {
  return Buffer.byteLength(value, 'utf8');
}

function clampChars(value: string, max: number) {
  return value.length > max ? value.slice(0, max) : value;
}

function normalizeStatus(value: unknown): MemoryStatus {
  if (value === 'approved' || value === 'disputed' || value === 'retired') return value;
  // Agent-friendly `draft` is the same trust state as `candidate`.
  return 'candidate';
}

type ParsedNote = {
  title: string;
  category: string;
  status: MemoryStatus;
  tags: string[];
  links: string[];
  counterTo?: string;
  reason?: string;
  locked: boolean;
  source?: MemorySource;
  body: string;
  frontmatter: Record<string, unknown>;
};

/** Split a markdown file into YAML frontmatter + body. */
export function parseMemoryMarkdown(raw: string, fallbackTitle: string, fallbackCategory: string): ParsedNote {
  const text = raw.replace(/^\uFEFF/, '');
  let fm: Record<string, unknown> = {};
  let body = text;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (match) {
    try {
      const parsed = parseYaml(match[1]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        fm = parsed as Record<string, unknown>;
    } catch {
      // Malformed frontmatter: treat the whole file as body and let the host
      // flag the note for human repair rather than crashing the scan.
      fm = { __invalidFrontmatter: true };
    }
    body = text.slice(match[0].length).replace(/^\r?\n/, '');
  }
  const heading = /^#\s+(.+?)\s*$/m.exec(body)?.[1]?.trim();
  const title = clampChars(
    (typeof fm.title === 'string' && fm.title.trim()) || heading || fallbackTitle,
    MAX_TITLE_CHARS,
  );
  const category = clampChars(
    (typeof fm.category === 'string' && fm.category.trim()) || fallbackCategory,
    60,
  ).replace(/^[./]+/, '');
  const asStringArray = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string' && !!item.trim()).map((x) => x.trim())
      : [];
  const source = normalizeSource(fm.source);
  return {
    title,
    category: category || 'general',
    status: normalizeStatus(fm.status),
    tags: asStringArray(fm.tags),
    links: asStringArray(fm.links),
    counterTo: typeof fm.counterTo === 'string' ? fm.counterTo.trim() : undefined,
    reason: typeof fm.reason === 'string' ? fm.reason.trim() : undefined,
    locked: fm.locked === true,
    source,
    body: body.trim(),
    frontmatter: fm,
  };
}

function normalizeSource(value: unknown): MemorySource | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const s = value as Record<string, unknown>;
  const kind = s.kind;
  if (kind !== 'message' && kind !== 'tool' && kind !== 'child') return undefined;
  if (typeof s.sessionId !== 'string' || typeof s.ref !== 'string' || typeof s.quote !== 'string')
    return undefined;
  if (s.quote.length < 8 || s.quote.length > 12000) return undefined;
  return {
    kind,
    sessionId: s.sessionId,
    ref: s.ref,
    quote: s.quote,
    sha256: typeof s.sha256 === 'string' ? s.sha256 : '',
    ...(typeof s.taskId === 'string' ? { taskId: s.taskId } : {}),
  };
}

/** Frontmatter keys the host owns and rewrites canonically. Everything else
 *  is preserved verbatim so Markdown stays the source of truth. */
const MANAGED_FM_KEYS = new Set([
  'title', 'category', 'status', 'tags', 'locked', 'links',
  'counterTo', 'reason', 'source', '__invalidFrontmatter',
]);

function pickExtraFrontmatter(fm: Record<string, unknown>): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fm)) {
    if (!MANAGED_FM_KEYS.has(key)) extra[key] = value;
  }
  return extra;
}

/** Serialize a note view back to canonical markdown with YAML frontmatter. */
function serializeMemoryMarkdown(input: {
  title: string;
  category: string;
  status: MemoryStatus;
  links: string[];
  tags?: string[];
  extra?: Record<string, unknown>;
  counterTo?: string;
  reason?: string;
  locked: boolean;
  source?: MemorySource;
  body: string;
}): string {
  // Preserve unknown author fields first; canonical keys below always win.
  const fm: Record<string, unknown> = { ...(input.extra ?? {}) };
  fm.title = input.title;
  fm.category = input.category;
  fm.status = input.status === 'candidate' ? 'draft' : input.status;
  if (input.locked) fm.locked = true;
  if (input.tags && input.tags.length) fm.tags = input.tags;
  if (input.links.length) fm.links = input.links;
  if (input.counterTo) fm.counterTo = input.counterTo;
  if (input.reason) fm.reason = input.reason;
  if (input.source) fm.source = input.source;
  const yaml = stringifyYaml(fm, { lineWidth: 100000 }).trimEnd();
  return `---\n${yaml}\n---\n\n${input.body.trim()}\n`;
}

export class ProjectMemoryFiles {
  private readonly memoryDir: string;

  constructor(
    private readonly store: Store,
    private readonly root: string,
  ) {
    this.memoryDir = join(root, MEMORY_DIRNAME);
  }

  // ---------------------------------------------------------------- paths

  /** Resolve a memory-relative posix path safely inside memory/. */
  private resolveInside(relPath: string): string {
    const normalized = relPath.split('\\').join('/').replace(/^\/+/, '');
    const target = resolve(this.memoryDir, normalized);
    if (target !== this.memoryDir && !target.startsWith(this.memoryDir + sep))
      throw fail(400, '记忆文件路径越界', 'MEMORY_PATH_ESCAPE');
    return target;
  }

  private relOf(absPath: string): string {
    return absPath.startsWith(this.memoryDir + sep)
      ? absPath.slice(this.memoryDir.length + 1).split(sep).join('/')
      : '';
  }

  private async ensureDir() {
    await mkdir(this.memoryDir, { recursive: true, mode: 0o700 });
  }

  // ------------------------------------------------------------- scanning

  private async listMarkdownFiles(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) await walk(abs);
        else if (entry.isFile() && entry.name.endsWith('.md')) out.push(abs);
      }
    };
    await walk(this.memoryDir);
    return out;
  }

  private regs(owner: string, projectId: string): FileRegistry[] {
    return this.store
      .list<FileRegistry>(REG_KIND, owner)
      .filter((r) => r.projectId === projectId);
  }

  private putReg(reg: FileRegistry, owner: string) {
    this.store.put(REG_KIND, owner, reg);
  }

  private requireReg(id: string, owner: string, projectId: string): FileRegistry {
    const reg = this.store.get<FileRegistry>(REG_KIND, id, owner);
    if (!reg || reg.projectId !== projectId)
      throw fail(404, '未找到这条项目记忆', 'MEMORY_NOT_FOUND');
    return reg;
  }

  /**
   * Host gate for the model-facing delete_file tool. Returns whether the target
   * is a memory/ Markdown note and whether its trust anchor is locked. Locked
   * notes must not be removed by the model even though the raw file tool exists.
   */
  memoryPathLock(
    owner: string,
    projectId: string,
    rawPath: string,
  ): { underMemory: boolean; locked: boolean; noteId?: string } {
    const normalized = String(rawPath ?? '')
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/^\/+/, '');
    const prefix = MEMORY_DIRNAME + '/';
    if (normalized !== MEMORY_DIRNAME && !normalized.startsWith(prefix))
      return { underMemory: false, locked: false };
    const rel = normalized.slice(prefix.length);
    const reg = this.regs(owner, projectId).find((r) => r.path === rel);
    return { underMemory: true, locked: !!reg?.locked, noteId: reg?.id };
  }

  /**
   * Reconcile the filesystem with the trust registry. This is the single
   * entry point that turns raw file edits into trusted state. Safe to call on
   * every session/index build: unchanged files are cheap.
   */
  async sync(owner: string, projectId: string): Promise<{ changed: number }> {
    // Read/index paths must not materialize a memory/ directory in projects
    // that have never used memory. Only host writes (approve/migrate) create it.
    let dirExists = true;
    try {
      await stat(this.memoryDir);
    } catch {
      dirExists = false;
    }
    if (!dirExists && this.regs(owner, projectId).length === 0) return { changed: 0 };
    const files = await this.listMarkdownFiles();
    const byPath = new Map<string, string>(); // relPath -> abs
    for (const abs of files) {
      const rel = this.relOf(abs);
      if (!rel || rel === INDEX_FILENAME) continue;
      byPath.set(rel, abs);
    }

    const regs = this.regs(owner, projectId);
    const byId = new Map(regs.map((r) => [r.id, r]));
    const seenPaths = new Set<string>();
    let changed = 0;

    for (const [rel, abs] of byPath) {
      seenPaths.add(rel);
      const raw = await readFile(abs, 'utf8');
      const sha = memoryContentSha(raw);
      const id = noteIdForPath(rel);
      const topDir = rel.includes('/') ? rel.split('/')[0] : '';
      const fallbackCategory =
        topDir && topDir !== INBOX_DIR && topDir !== ARCHIVE_DIR ? topDir : 'general';
      const fallbackTitle = rel.split('/').pop()!.replace(/\.md$/, '');
      const parsed = parseMemoryMarkdown(raw, fallbackTitle, fallbackCategory);
      const existing =
        regs.find((r) => r.path === rel) ?? (byId.has(id) ? byId.get(id) : undefined);

      if (!existing) {
        const status: MemoryStatus = rel.startsWith(ARCHIVE_DIR + '/') ? 'retired' : 'candidate';
        const reg: FileRegistry = {
          id,
          owner,
          projectId,
          path: rel,
          category: parsed.category,
          title: parsed.title,
          body: parsed.body,
          status,
          revision: 1,
          reason: parsed.reason,
          source: parsed.source,
          links: parsed.links,
          tags: parsed.tags,
          extraFrontmatter: pickExtraFrontmatter(parsed.frontmatter),
          counterTo: parsed.counterTo,
          locked: parsed.locked,
          diskSha: sha,
          liveSha: sha,
          baselineSha: '',
          baselineText: '',
          pendingCorrection: false,
          pendingLockedEdit: false,
          evidenceValid: undefined,
          missing: false,
          at: nowIso(),
          updatedAt: nowIso(),
        };
        this.verifyEvidence(reg, owner);
        this.putReg(reg, owner);
        this.recordHistory(reg, 'created', parsed.reason);
        if (parsed.source && reg.evidenceValid === false)
          this.upsertAttention(reg, 'evidence-drift', '新记忆的来源引文未通过校验', owner);
        changed++;
        continue;
      }

      if (existing.missing) existing.missing = false;
      if (existing.diskSha === sha && existing.path === rel) {
        // File unchanged since last reconciliation (but refresh parsed titles
        // in case only registry projection is stale).
        continue;
      }

      // The file changed on disk.
      changed++;
      const prevRevision = existing.revision;
      existing.category = parsed.category;
      existing.title = parsed.title;
      existing.body = parsed.body;
      existing.links = parsed.links;
      existing.tags = parsed.tags;
      existing.extraFrontmatter = pickExtraFrontmatter(parsed.frontmatter);
      existing.counterTo = parsed.counterTo;
      existing.reason = parsed.reason ?? existing.reason;
      existing.source = parsed.source ?? existing.source;
      existing.diskSha = sha;
      existing.updatedAt = nowIso();
      this.verifyEvidence(existing, owner);

      const wasActive = existing.status === 'approved' || existing.status === 'disputed';
      if (!wasActive) {
        // Drafts / retired notes are freely editable; no audit event.
        if (rel.startsWith(ARCHIVE_DIR + '/')) existing.status = 'retired';
        else if (existing.status === 'retired' && !rel.startsWith(ARCHIVE_DIR + '/'))
          existing.status = 'candidate';
        this.putReg(existing, owner);
        continue;
      }

      if (existing.locked) {
        // Locked baseline is never replaced by a raw edit. The divergence is
        // held for human review and the effective projection stays baseline.
        existing.pendingLockedEdit = true;
        existing.auditStatus = 'pending';
        this.putReg(existing, owner);
        this.upsertAttention(
          existing,
          'locked-divergence',
          '锁定记忆被直接修改，尚未采纳；可确认或回滚',
          owner,
        );
        this.writeAudit(existing, prevRevision, parsed.reason ?? '文件直接修改（锁定）', parsed.source?.quote ?? '');
        continue;
      }

      // Unlocked active note: the edit is an immediate correction, live but
      // audited and rollback-able. The previous approved text is the baseline.
      existing.status = 'approved';
      existing.pendingCorrection = true;
      existing.pendingLockedEdit = false;
      existing.auditStatus = 'pending';
      existing.correctedBy = 'agent';
      existing.correctionReason = parsed.reason ?? '通过文件工具直接修正记忆';
      existing.prevRevision = prevRevision;
      existing.revision = prevRevision + 1;
      existing.liveSha = sha;
      this.putReg(existing, owner);
      this.recordHistory(existing, 'corrected', existing.correctionReason);
      this.writeAudit(existing, prevRevision, existing.correctionReason, parsed.source?.quote ?? '');
      if (existing.evidenceValid === false)
        this.upsertAttention(existing, 'evidence-drift', '修正后的来源引文未通过校验', owner);
    }

    // Files that disappeared.
    for (const reg of regs) {
      if (reg.path && !seenPaths.has(reg.path) && !reg.missing) {
        reg.missing = true;
        reg.updatedAt = nowIso();
        this.putReg(reg, owner);
        if (reg.status === 'approved')
          this.upsertAttention(reg, 'missing', '记忆文件已被删除，索引已移除；可从审计/历史恢复', owner);
      }
    }

    await this.rebuildReadmeIfNeeded(owner, projectId, regs);
    return { changed };
  }

  private verifyEvidence(reg: FileRegistry, owner: string) {
    if (!reg.source) {
      reg.evidenceValid = undefined;
      reg.evidenceReason = '缺少来源引文';
      return;
    }
    const verified = readMemoryEvidence(this.store, owner, reg.projectId, reg.source);
    if (verified === undefined || !verified.includes(reg.source.quote)) {
      reg.evidenceValid = false;
      reg.evidenceReason = '来源不存在或引文已不匹配';
      return;
    }
    // Recompute the authoritative source hash.
    reg.source = { ...reg.source, sha256: memoryContentSha(verified) };
    reg.evidenceValid = true;
    reg.evidenceReason = undefined;
  }

  // ------------------------------------------------------------ projections

  /** Notes eligible for the startup index / default recall. */
  effectiveRegs(owner: string, projectId: string): FileRegistry[] {
    return this.regs(owner, projectId).filter((r) => {
      if (r.missing) return false;
      if (r.status !== 'approved') return false;
      if (r.pendingLockedEdit) return true; // serve the locked baseline
      if (r.pendingCorrection) return r.evidenceValid === true; // new evidence required
      return true; // human-approved baseline
    });
  }

  async index(owner: string, projectId: string): Promise<string> {
    await this.sync(owner, projectId);
    const regs = this.effectiveRegs(owner, projectId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const titles: string[] = [];
    let bytes = 0;
    for (const reg of regs) {
      const title = clampChars(reg.title, INDEX_TITLE_CHARS);
      const line = `- ${title}（memory/${reg.path}）`;
      const size = byteLength(line) + 1;
      if (titles.length >= INDEX_MAX_ITEMS || bytes + size > INDEX_MAX_BYTES) break;
      titles.push(line);
      bytes += size;
    }
    if (!titles.length) return '';
    return `\n\n## 项目记忆（memory/ 目录，已人工确认；只读检索）\n${titles.join('\n')}\n` +
      `完整内容用 project_memory 按标题/关键词读取；新增或修正记忆请直接用文件工具编辑 memory/ 下的 Markdown，新笔记需人工批准，修正进入审计可回滚。`;
  }

  private async rebuildReadmeIfNeeded(owner: string, projectId: string, regs: FileRegistry[]) {
    const active = regs
      .filter((r) => !r.missing && r.status === 'approved')
      .sort((a, b) => a.path.localeCompare(b.path));
    const metaId = `readme:${projectId}`;
    const signature = active.map((r) => `${r.path}:${r.liveSha}`).join('|');
    const meta = this.store.get<{ id: string; signature: string }>(META_KIND, metaId, owner);
    if (active.length === 0) {
      // Never create an index for a project with no approved notes; remove a
      // previously generated one so the directory stays clean after retirement.
      if (meta) {
        await unlink(this.resolveInside(INDEX_FILENAME)).catch(() => undefined);
        this.store.remove(META_KIND, metaId, owner);
      }
      return;
    }
    if (meta?.signature === signature) return;

    const groups = new Map<string, FileRegistry[]>();
    for (const reg of active) {
      const list = groups.get(reg.category) ?? [];
      list.push(reg);
      groups.set(reg.category, list);
    }
    const lines: string[] = [
      '# 项目记忆索引',
      '',
      '本文件由 LightMao 宿主根据已批准的记忆自动生成，请勿手工维护本索引。',
      '记忆正文是本目录下的 Markdown 文件：用文件工具直接增删改查；新建笔记默认待人工批准，',
      '修改已批准笔记会即时生效并进入审计（可回滚），锁定笔记的修改不会被自动采纳。',
      '',
    ];
    for (const [category, list] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`## ${category}`, '');
      for (const reg of list) {
        const summary = reg.body
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l && !l.startsWith('#') && !l.startsWith('-')) ?? '';
        const snippet = clampChars(summary.replace(/[*_`]/g, ''), 100);
        lines.push(`- [${reg.title}](${reg.path})${snippet ? ' — ' + snippet : ''}`);
      }
      lines.push('');
    }
    await this.ensureDir();
    await writeFile(this.resolveInside(INDEX_FILENAME), lines.join('\n'), 'utf8');
    this.store.put(META_KIND, owner, { id: metaId, signature });
  }

  // ---------------------------------------------------------------- views

  private resolveLink(
    ref: string,
    regs: FileRegistry[],
  ): FileRegistry | undefined {
    const key = ref.trim();
    const bare = key.replace(/\.md$/, '');
    return (
      regs.find((r) => r.id === key) ??
      regs.find((r) => r.path === key || r.path === bare + '.md') ??
      regs.find((r) => r.path.split('/').pop()!.replace(/\.md$/, '') === bare) ??
      regs.find((r) => r.title === key)
    );
  }

  private toView(reg: FileRegistry, all: FileRegistry[]): MemoryNoteView {
    const backlinks: { id: string; topic: string }[] = [];
    const parallels: { id: string; topic: string }[] = [];
    for (const other of all) {
      if (other.id === reg.id) continue;
      const targets = [...other.links, ...(other.counterTo ? [other.counterTo] : [])];
      if (targets.some((t) => this.resolveLink(t, [reg])?.id === reg.id))
        backlinks.push({ id: other.id, topic: other.title });
    }
    const myLinks = new Set(
      reg.links
        .map((l) => this.resolveLink(l, all)?.id)
        .filter((x): x is string => !!x),
    );
    for (const other of all) {
      if (other.id === reg.id) continue;
      const otherLinks = new Set(
        other.links.map((l) => this.resolveLink(l, all)?.id).filter((x): x is string => !!x),
      );
      if ([...myLinks].some((id) => otherLinks.has(id)))
        parallels.push({ id: other.id, topic: other.title });
    }
    // For locked-divergence the effective text is the approved baseline.
    const effectiveBody =
      reg.pendingLockedEdit && reg.baselineText
        ? this.extractBody(reg.baselineText)
        : reg.body;
    return {
      id: reg.id,
      projectId: reg.projectId,
      path: reg.path,
      category: reg.category,
      topic: reg.title,
      title: reg.title,
      text: effectiveBody,
      status: reg.status,
      revision: reg.revision,
      reason: reg.reason,
      source: reg.source,
      links: reg.links,
      tags: reg.tags ?? [],
      counterTo: reg.counterTo,
      at: reg.at,
      updatedAt: reg.updatedAt,
      locked: reg.locked,
      correctedBy: reg.correctedBy,
      auditStatus: reg.auditStatus,
      correctionReason: reg.correctionReason,
      prevRevision: reg.prevRevision,
      evidenceValid: reg.evidenceValid,
      evidenceReason: reg.evidenceReason,
      pendingLockedEdit: reg.pendingLockedEdit,
      missing: reg.missing,
      backlinks,
      parallels,
    };
  }

  private extractBody(raw: string): string {
    return parseMemoryMarkdown(raw, '', 'general').body;
  }

  async list(
    owner: string,
    projectId: string,
    query = '',
    skip = 0,
    limit = 30,
    includeRetired = false,
  ): Promise<MemoryNoteView[]> {
    await this.sync(owner, projectId);
    const all = this.regs(owner, projectId).filter((r) => !r.missing);
    const q = query.trim().toLocaleLowerCase();
    const matched = all.filter((r) => {
      if (!includeRetired && r.status === 'retired') return false;
      if (!q) return true;
      const hay = `${r.title}\n${r.body}\n${r.links.join(' ')}`.toLocaleLowerCase();
      return q.split(/\s+/).every((term) => hay.includes(term));
    });
    matched.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return matched.slice(skip, skip + Math.min(limit, 100)).map((r) => this.toView(r, all));
  }

  async entry(owner: string, projectId: string, id: string): Promise<MemoryNoteView> {
    await this.sync(owner, projectId);
    const reg = this.requireReg(id, owner, projectId);
    return this.toView(reg, this.regs(owner, projectId));
  }

  /** Read-only retrieval tool payload: injectable notes only. */
  async recall(owner: string, projectId: string, query?: string, id?: string) {
    await this.sync(owner, projectId);
    const all = this.regs(owner, projectId);
    if (id) {
      const reg = this.requireReg(id, owner, projectId);
      return this.toView(reg, all);
    }
    const eligible = this.effectiveRegs(owner, projectId);
    const q = query?.trim().toLocaleLowerCase() ?? '';
    const matched = q
      ? eligible.filter((r) => `${r.title}\n${r.body}`.toLocaleLowerCase().includes(q))
      : eligible;
    return matched
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 8)
      .map((r) => {
        const view = this.toView(r, all);
        return {
          id: view.id,
          topic: view.topic,
          category: view.category,
          text: view.text.slice(0, 6000),
          source: view.source ? { kind: view.source.kind, ref: view.source.ref, quote: view.source.quote } : undefined,
          links: view.links,
          revision: view.revision,
        };
      });
  }

  // ------------------------------------------------------------- evidence

  async inspect(owner: string, projectId: string, id: string, offset = 0) {
    const reg = this.requireReg(id, owner, projectId);
    if (!reg.source) throw fail(409, '这条记忆没有可核对的来源', 'MEMORY_NO_SOURCE');
    const full = readMemoryEvidence(this.store, owner, projectId, reg.source);
    if (full === undefined) throw fail(409, '来源不可读或引文已不匹配', 'MEMORY_SOURCE_UNAVAILABLE');
    const safeOffset = Math.max(0, Math.min(offset, full.length));
    const pageSize = 4000;
    const text = full.slice(safeOffset, safeOffset + pageSize);
    const nextOffset = safeOffset + pageSize < full.length ? safeOffset + pageSize : null;
    const originalStillMatches =
      reg.source.quote.length > 0 &&
      full.includes(reg.source.quote) &&
      (!reg.source.sha256 || reg.source.sha256 === memoryContentSha(full));

    // A handful of later messages for context (message-kind sources).
    // Messages live in the session record's data.messages JSON array, not a
    // session_event table; order by the json_each array key.
    const subsequent: { id: string; role: string; excerpt: string }[] = [];
    if (reg.source.kind === 'message') {
      const rows = this.store.db
        .prepare(
          `SELECT json_extract(m.value,'$.id') AS id,
                  json_extract(m.value,'$.role') AS role,
                  substr(json_extract(m.value,'$.text'),1,600) AS excerpt
           FROM records r, json_each(r.data,'$.messages') m
           WHERE r.kind='session' AND r.owner=? AND r.id=?
             AND json_extract(r.data,'$.projectId')=?
             AND cast(m.key AS integer) > (
               SELECT cast(orig.key AS integer)
               FROM json_each(r.data,'$.messages') orig
               WHERE json_extract(orig.value,'$.id')=? LIMIT 1
             )
           ORDER BY cast(m.key AS integer) ASC LIMIT 4`,
        )
        .all(owner, reg.source.sessionId, projectId, reg.source.ref) as {
        id: string | null;
        role: string | null;
        excerpt: string | null;
      }[];
      for (const row of rows) {
        subsequent.push({
          id: row.id ?? '',
          role: row.role ?? 'unknown',
          excerpt: row.excerpt ?? '',
        });
      }
    }
    return {
      source: reg.source,
      text,
      sha256: memoryContentSha(full),
      nextOffset,
      originalStillMatches,
      subsequent,
    };
  }

  // ------------------------------------------------------- human decisions

  private async writeNoteFile(reg: FileRegistry, patch: {
    title?: string;
    category?: string;
    status?: MemoryStatus;
    body?: string;
    links?: string[];
    counterTo?: string;
    reason?: string;
    locked?: boolean;
    source?: MemorySource;
  }): Promise<{ path: string; raw: string; sha: string }> {
    const body = patch.body !== undefined ? clampChars(patch.body, MAX_NOTE_CHARS) : reg.body;
    const title = patch.title ?? reg.title;
    const category = patch.category ?? reg.category;
    const status = patch.status ?? reg.status;
    const raw = serializeMemoryMarkdown({
      title,
      category,
      status,
      links: patch.links ?? reg.links,
      tags: reg.tags,
      extra: reg.extraFrontmatter,
      counterTo: patch.counterTo ?? reg.counterTo,
      reason: patch.reason ?? reg.reason,
      locked: patch.locked ?? reg.locked,
      source: patch.source ?? reg.source,
      body,
    });
    const target = this.resolveInside(reg.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, raw, 'utf8');
    return { path: reg.path, raw, sha: memoryContentSha(raw) };
  }

  /**
   * Human review. `status='approved'` is the trust receipt: it records the
   * current file text as the rollback baseline and (optionally) moves an
   * inbox note into its category directory.
   */
  async review(
    owner: string,
    projectId: string,
    id: string,
    revision: number,
    status: MemoryStatus,
    reason?: string,
    replacement?: string,
  ): Promise<MemoryNoteView> {
    const reg = this.requireReg(id, owner, projectId);
    if (reg.revision !== revision)
      throw fail(409, '记忆已被更新，请刷新后重试', 'MEMORY_REVISION_CONFLICT');
    if (!['approved', 'disputed', 'retired', 'candidate'].includes(status))
      throw fail(400, '无效的审阅状态', 'MEMORY_STATUS_INVALID');

    let body = reg.body;
    if (replacement !== undefined && replacement !== null) body = clampChars(replacement, MAX_NOTE_CHARS);

    if (status === 'approved') {
      // Approve in place; if it is still in _inbox, file it under category.
      let relPath = reg.path;
      if (relPath.startsWith(INBOX_DIR + '/')) {
        const category = reg.category || 'general';
        const base = relPath.split('/').pop()!;
        relPath = `${category}/${base}`;
        const target = this.resolveInside(relPath);
        await mkdir(dirname(target), { recursive: true });
        try {
          await rename(this.resolveInside(reg.path), target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        reg.path = relPath;
      }
      const written = await this.writeNoteFile(reg, { status: 'approved', body, reason });
      reg.body = this.extractBody(written.raw);
      reg.title = parseMemoryMarkdown(written.raw, reg.title, reg.category).title;
      reg.status = 'approved';
      reg.pendingCorrection = false;
      reg.pendingLockedEdit = false;
      reg.auditStatus = 'confirmed';
      reg.baselineText = written.raw;
      reg.baselineSha = written.sha;
      reg.liveSha = written.sha;
      reg.diskSha = written.sha;
      reg.missing = false;
      reg.revision += 1;
      reg.updatedAt = nowIso();
      this.putReg(reg, owner);
      this.recordHistory(reg, 'approved', reason);
      this.resolveAuditsForNote(owner, reg.id, 'confirmed', reason);
      await this.rebuildReadmeIfNeeded(owner, projectId, this.regs(owner, projectId));
      return this.toView(reg, this.regs(owner, projectId));
    }

    if (status === 'retired') {
      let relPath = reg.path;
      if (!relPath.startsWith(ARCHIVE_DIR + '/')) {
        const base = relPath.split('/').pop()!;
        relPath = `${ARCHIVE_DIR}/${Date.now()}-${base}`;
        const target = this.resolveInside(relPath);
        await mkdir(dirname(target), { recursive: true });
        try {
          await rename(this.resolveInside(reg.path), target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        reg.path = relPath;
      }
      const written = await this.writeNoteFile(reg, { status: 'retired', body, reason });
      reg.status = 'retired';
      reg.body = this.extractBody(written.raw);
      reg.diskSha = written.sha;
      reg.liveSha = written.sha;
      reg.pendingCorrection = false;
      reg.pendingLockedEdit = false;
      reg.revision += 1;
      reg.updatedAt = nowIso();
      this.putReg(reg, owner);
      this.recordHistory(reg, 'retired', reason);
      await this.rebuildReadmeIfNeeded(owner, projectId, this.regs(owner, projectId));
      return this.toView(reg, this.regs(owner, projectId));
    }

    const written = await this.writeNoteFile(reg, { status, body, reason });
    reg.status = status;
    reg.body = this.extractBody(written.raw);
    reg.diskSha = written.sha;
    reg.liveSha = written.sha;
    reg.revision += 1;
    reg.updatedAt = nowIso();
    this.putReg(reg, owner);
    this.recordHistory(reg, status, reason);
    return this.toView(reg, this.regs(owner, projectId));
  }

  async setLocked(
    owner: string,
    projectId: string,
    id: string,
    revision: number,
    locked: boolean,
    reason?: string,
  ): Promise<MemoryNoteView> {
    const reg = this.requireReg(id, owner, projectId);
    if (reg.revision !== revision)
      throw fail(409, '记忆已被更新，请刷新后重试', 'MEMORY_REVISION_CONFLICT');
    reg.locked = locked;
    const written = await this.writeNoteFile(reg, { locked });
    reg.diskSha = written.sha;
    reg.revision += 1;
    reg.updatedAt = nowIso();
    this.putReg(reg, owner);
    this.recordHistory(reg, locked ? 'locked' : 'unlocked', reason);
    return this.toView(reg, this.regs(owner, projectId));
  }

  async confirmCorrection(
    owner: string,
    projectId: string,
    id: string,
    revision: number,
    reason?: string,
  ): Promise<MemoryNoteView> {
    const reg = this.requireReg(id, owner, projectId);
    if (reg.revision !== revision)
      throw fail(409, '纠错已被更新，请刷新后重试', 'MEMORY_REVISION_CONFLICT');
    const raw = await readFile(this.resolveInside(reg.path), 'utf8').catch(() => undefined);
    if (raw === undefined) throw fail(409, '记忆文件已不存在，无法确认', 'MEMORY_FILE_MISSING');
    const sha = memoryContentSha(raw);
    reg.baselineText = raw;
    reg.baselineSha = sha;
    reg.liveSha = sha;
    reg.diskSha = sha;
    reg.pendingCorrection = false;
    reg.pendingLockedEdit = false;
    reg.auditStatus = 'confirmed';
    reg.status = 'approved';
    reg.revision += 1;
    reg.updatedAt = nowIso();
    this.verifyEvidence(reg, owner);
    this.putReg(reg, owner);
    this.recordHistory(reg, 'audit-confirmed', reason);
    this.resolveAuditsForNote(owner, id, 'confirmed', reason);
    await this.rebuildReadmeIfNeeded(owner, projectId, this.regs(owner, projectId));
    return this.toView(reg, this.regs(owner, projectId));
  }

  async revertCorrection(
    owner: string,
    projectId: string,
    id: string,
    revision: number,
    reason?: string,
  ): Promise<MemoryNoteView> {
    const reg = this.requireReg(id, owner, projectId);
    if (reg.revision !== revision)
      throw fail(409, '纠错已被更新，请刷新后重试', 'MEMORY_REVISION_CONFLICT');
    if (!reg.baselineText)
      throw fail(409, '没有可回滚的已批准基线', 'MEMORY_NO_BASELINE');
    const target = this.resolveInside(reg.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, reg.baselineText, 'utf8');
    const sha = memoryContentSha(reg.baselineText);
    reg.body = this.extractBody(reg.baselineText);
    reg.title = parseMemoryMarkdown(reg.baselineText, reg.title, reg.category).title;
    reg.diskSha = sha;
    reg.liveSha = reg.baselineSha || sha;
    reg.pendingCorrection = false;
    reg.pendingLockedEdit = false;
    reg.missing = false;
    reg.auditStatus = undefined;
    reg.status = 'approved';
    reg.revision += 1;
    reg.updatedAt = nowIso();
    this.putReg(reg, owner);
    this.recordHistory(reg, 'audit-reverted', reason);
    this.resolveAuditsForNote(owner, id, 'reverted', reason);
    await this.rebuildReadmeIfNeeded(owner, projectId, this.regs(owner, projectId));
    return this.toView(reg, this.regs(owner, projectId));
  }

  // ------------------------------------------------------------- audit/queue

  private writeAudit(
    reg: FileRegistry,
    fromRevision: number,
    reason: string,
    quote: string,
  ): MemoryCorrectionAudit {
    const audit: MemoryCorrectionAudit = {
      id: randomUUID(),
      noteId: reg.id,
      projectId: reg.projectId,
      revision: reg.revision,
      fromRevision,
      reason: reason || '模型直接修正记忆文件',
      quote: quote.slice(0, 500),
      status: 'pending',
      at: nowIso(),
    };
    this.store.put(AUDIT_KIND, reg.owner, audit);
    return audit;
  }

  private resolveAuditsForNote(
    owner: string,
    noteId: string,
    status: AuditStatus,
    decisionReason?: string,
  ) {
    const audits = this.store
      .list<MemoryCorrectionAudit>(AUDIT_KIND, owner)
      .filter((a) => a.noteId === noteId && a.status === 'pending');
    for (const audit of audits) {
      audit.status = status;
      audit.decidedAt = nowIso();
      if (decisionReason) audit.decisionReason = decisionReason;
      this.store.put(AUDIT_KIND, owner, audit);
    }
  }

  private upsertAttention(
    reg: FileRegistry,
    kind: MemoryAttention['kind'],
    detail: string,
    owner: string,
  ) {
    const id = `${reg.id}:${kind}`;
    const existing = this.store.get<MemoryAttention>(ATT_KIND, id, owner);
    if (existing && existing.status === 'open') {
      existing.detail = detail;
      existing.at = nowIso();
      this.store.put(ATT_KIND, owner, existing);
      return;
    }
    const attention: MemoryAttention = {
      id,
      noteId: reg.id,
      projectId: reg.projectId,
      kind,
      detail,
      at: nowIso(),
      status: 'open',
    };
    this.store.put(ATT_KIND, owner, attention);
  }

  dismissAttention(owner: string, projectId: string, attentionId: string) {
    const att = this.store.get<MemoryAttention>(ATT_KIND, attentionId, owner);
    if (!att || att.projectId !== projectId)
      throw fail(404, '待办不存在', 'MEMORY_ATTENTION_NOT_FOUND');
    att.status = 'dismissed';
    this.store.put(ATT_KIND, owner, att);
    return att;
  }

  async queue(owner: string, projectId: string) {
    await this.sync(owner, projectId);
    const regs = this.regs(owner, projectId);
    const byId = new Map(regs.map((r) => [r.id, r]));
    const corrections = this.store
      .list<MemoryCorrectionAudit>(AUDIT_KIND, owner)
      .filter((a) => a.projectId === projectId && a.status === 'pending')
      .map((a) => {
        const reg = byId.get(a.noteId);
        return {
          ...a,
          topic: reg?.title ?? '（文件已删除）',
          noteRevision: reg?.revision ?? a.revision,
          locked: reg?.locked ?? false,
          liveAuditStatus: reg?.auditStatus ?? null,
        };
      });
    const attention = this.store
      .list<MemoryAttention>(ATT_KIND, owner)
      .filter((a) => a.projectId === projectId && a.status === 'open');
    return { corrections, attention };
  }

  history(owner: string, projectId: string, id: string) {
    const reg = this.requireReg(id, owner, projectId);
    return this.store
      .list<HistoryRecord>(HIST_KIND, owner)
      .filter((h) => h.projectId === projectId && h.noteId === id)
      .sort((a, b) => b.revision - a.revision || b.at.localeCompare(a.at))
      .slice(0, 100)
      .map((h) => ({
        revision: h.revision,
        status: h.status,
        topic: h.note.topic,
        text: h.note.text,
        reason: h.reason ?? '',
        at: h.at,
        locked: reg.locked,
        correctedBy: h.correctedBy ?? null,
        auditStatus: h.auditStatus,
      }));
  }

  private recordHistory(reg: FileRegistry, action: string, reason?: string) {
    const revision = reg.revision;
    const record: HistoryRecord = {
      id: randomUUID(),
      owner: reg.owner,
      projectId: reg.projectId,
      noteId: reg.id,
      revision,
      at: nowIso(),
      reason: reason ?? action,
      note: { topic: reg.title, text: clampChars(reg.body, 4000) },
      status: reg.status,
      correctedBy: reg.correctedBy,
      auditStatus: reg.auditStatus,
      correctionReason: reg.correctionReason,
    };
    this.store.put(HIST_KIND, reg.owner, record);
  }

  // ------------------------------------------------------------------ dream

  /**
   * Host-side evidence drift review. Reconciles files and re-checks every
   * citation. Real LLM dreaming is a separate scheduled step; this keeps the
   * deterministic trust loop honest.
   */
  async dream(owner: string, projectId: string) {
    await this.sync(owner, projectId);
    const regs = this.regs(owner, projectId);
    let candidateObservations = 0;
    let disputed = 0;
    let unavailable = 0;
    let attention = 0;
    for (const reg of regs) {
      if (reg.status === 'candidate') candidateObservations++;
      if (reg.status === 'disputed') disputed++;
      if (reg.source) {
        this.verifyEvidence(reg, owner);
        this.putReg(reg, owner);
        if (reg.evidenceValid === false) {
          unavailable++;
          if (reg.status === 'approved')
            this.upsertAttention(reg, 'evidence-drift', '已批准记忆的来源引文现在无法核对', owner);
        }
      }
    }
    attention = this.store
      .list<MemoryAttention>(ATT_KIND, owner)
      .filter((a) => a.projectId === projectId && a.status === 'open').length;
    return {
      examined: regs.length,
      candidateObservations,
      disputed,
      attention,
      unavailable,
      nextCursor: null as number | null,
    };
  }

  // ------------------------------------------------- model-driven dream

  /**
   * Model-driven offline integration. For each eligible note it re-reads the
   * authenticated source (quote inclusion + sha), asks the injected model for
   * correction candidates, re-validates every quote against that source, and
   * persists PENDING candidates. Nothing here mutates a note: a human decides
   * through {@link decideDreamCandidate}.
   */
  async generateDreamCandidates(
    owner: string,
    projectId: string,
    complete: DreamComplete,
    opts: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<DreamGenerationSummary> {
    await this.sync(owner, projectId);
    const summary: DreamGenerationSummary = {
      examined: 0,
      verified: 0,
      called: 0,
      candidates: 0,
      duplicated: 0,
      invalid: 0,
      errors: [],
    };
    const limit = Math.min(opts.limit ?? DREAM_LIMITS.maxNotes, DREAM_LIMITS.maxNotes);
    const existing = this.store
      .list<DreamCandidate>(DREAM_CANDIDATE_KIND, owner)
      .filter((c) => c.projectId === projectId);
    const liveReceipts = new Set(
      existing.filter((c) => c.status === 'pending' || c.status === 'approved').map((c) => c.receipt),
    );

    const regs = this.regs(owner, projectId)
      .filter((r) => (r.status === 'approved' || r.status === 'candidate') && !!r.source && !r.locked)
      .slice(0, limit);

    for (const reg of regs) {
      opts.signal?.throwIfAborted();
      summary.examined++;
      let evidence: string | undefined;
      try {
        evidence = reg.source ? readMemoryEvidence(this.store, owner, projectId, reg.source) : undefined;
      } catch {
        evidence = undefined;
      }
      if (!reg.source || evidence === undefined || !evidence.includes(reg.source.quote) ||
          memoryContentSha(evidence) !== reg.source.sha256) {
        // Only authenticated sources may feed the model.
        continue;
      }
      summary.verified++;
      let responseText = '';
      let model: string | undefined;
      try {
        const result = await complete({
          system: DREAM_SYSTEM_PROMPT,
          prompt: buildDreamPrompt({ title: reg.title, body: reg.body, evidence }),
          signal: opts.signal,
        });
        responseText = result.text;
        model = result.model;
      } catch (error) {
        summary.errors.push({ noteId: reg.id, message: (error as Error).message?.slice(0, 200) || '模型调用失败' });
        continue;
      }
      summary.called++;
      summary.model = model || summary.model;
      let parsed: unknown;
      try {
        parsed = extractJsonPayload(responseText);
      } catch {
        summary.invalid++;
        continue;
      }
      const proposals = validateDreamProposals(parsed, { currentBody: reg.body, evidence });
      for (const p of proposals) {
        const receipt = dreamReceipt({
          owner, projectId, noteId: reg.id, noteRevision: reg.revision,
          evidenceSha256: reg.source.sha256, proposedText: p.proposedText,
        });
        if (liveReceipts.has(receipt)) {
          summary.duplicated++;
          continue;
        }
        const candidate: DreamCandidate = {
          id: randomUUID(),
          owner,
          projectId,
          noteId: reg.id,
          noteRevision: reg.revision,
          noteTitle: reg.title,
          ...(p.proposedTitle ? { proposedTitle: p.proposedTitle } : {}),
          proposedText: p.proposedText,
          reason: p.reason,
          evidenceQuote: p.evidenceQuote,
          evidenceSha256: reg.source.sha256,
          source: reg.source,
          ...(p.confidence !== undefined ? { confidence: p.confidence } : {}),
          ...(model ? { model } : {}),
          status: 'pending',
          receipt,
          createdAt: nowIso(),
        };
        this.store.put(DREAM_CANDIDATE_KIND, owner, candidate);
        liveReceipts.add(receipt);
        summary.candidates++;
      }
    }
    return summary;
  }

  listDreamCandidates(
    owner: string,
    projectId: string,
    status?: DreamCandidateStatus,
  ): DreamCandidate[] {
    return this.store
      .list<DreamCandidate>(DREAM_CANDIDATE_KIND, owner)
      .filter((c) => c.projectId === projectId && (!status || c.status === status))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /**
   * Human decision on an offline dream candidate. Approval re-verifies the
   * citation and revision, then applies the proposed body through the normal
   * revision-checked approval path (which writes the file + baseline).
   */
  async decideDreamCandidate(
    owner: string,
    projectId: string,
    candidateId: string,
    decision: 'approved' | 'rejected',
    reason?: string,
  ): Promise<DreamCandidate> {
    const candidate = this.store.get<DreamCandidate>(DREAM_CANDIDATE_KIND, candidateId, owner);
    if (!candidate || candidate.projectId !== projectId)
      throw fail(404, '未找到离线整合候选', 'DREAM_CANDIDATE_NOT_FOUND');
    if (candidate.status !== 'pending')
      throw fail(409, '该候选已处理', 'DREAM_CANDIDATE_DECIDED');

    if (decision === 'rejected') {
      candidate.status = 'rejected';
      candidate.decidedAt = nowIso();
      candidate.decisionReason = reason?.slice(0, 400);
      this.store.put(DREAM_CANDIDATE_KIND, owner, candidate);
      return candidate;
    }

    await this.sync(owner, projectId);
    const reg = this.requireReg(candidate.noteId, owner, projectId);
    if (reg.revision !== candidate.noteRevision)
      throw fail(409, '笔记在候选生成后已更新，请重新生成候选', 'MEMORY_REVISION_CONFLICT');
    // Re-verify the grounding source at decision time.
    const evidence = readMemoryEvidence(this.store, owner, projectId, candidate.source);
    if (
      evidence === undefined ||
      !evidence.includes(candidate.evidenceQuote) ||
      memoryContentSha(evidence) !== candidate.evidenceSha256
    )
      throw fail(409, '候选引用的认证来源已变化或不可核对，不能采纳', 'DREAM_SOURCE_DRIFT');

    const view = await this.review(
      owner,
      projectId,
      reg.id,
      reg.revision,
      'approved',
      reason?.trim() || `采纳离线纠错整合候选 ${candidate.id.slice(0, 8)}`,
      candidate.proposedText,
    );
    candidate.status = 'approved';
    candidate.decidedAt = nowIso();
    candidate.decisionReason = reason?.slice(0, 400);
    candidate.resultingRevision = view.revision;
    this.store.put(DREAM_CANDIDATE_KIND, owner, candidate);
    return candidate;
  }

  // ---------------------------------------------------------------- migration

  /**
   * Import one note from the superseded SQLite-only ProjectExperience store.
   * Preserves the original id so old links / audit records keep resolving.
   * Idempotent: an existing registry id is left untouched.
   */
  async importLegacyExperience(owner: string, legacy: {
    id: string;
    projectId: string;
    topic?: string;
    text?: string;
    status?: MemoryStatus;
    revision?: number;
    reason?: string;
    at?: string;
    source?: MemorySource;
    links?: string[];
    counterTo?: string;
    locked?: boolean;
    correctedBy?: 'agent';
    auditStatus?: AuditStatus;
    correctionReason?: string;
    prevRevision?: number;
  }): Promise<boolean> {
    if (this.store.get(REG_KIND, legacy.id, owner)) return false;
    const status: MemoryStatus =
      legacy.status === 'approved' ||
      legacy.status === 'disputed' ||
      legacy.status === 'retired'
        ? legacy.status
        : 'candidate';
    const safeId = legacy.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) ||
      memoryContentSha(legacy.id).slice(0, 16);
    const relPath = `${status === 'retired' ? ARCHIVE_DIR : 'migrated'}/${safeId}.md`;
    const title = clampChars(legacy.topic || '迁移的项目经验', MAX_TITLE_CHARS);
    const body = clampChars(legacy.text || '', MAX_NOTE_CHARS);
    const source = legacy.source ? normalizeSource(legacy.source) : undefined;
    const raw = serializeMemoryMarkdown({
      title,
      category: 'migrated',
      status,
      links: legacy.links ?? [],
      counterTo: legacy.counterTo,
      reason: legacy.reason,
      locked: !!legacy.locked,
      source,
      body,
    });
    const target = this.resolveInside(relPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, raw, 'utf8');
    const sha = memoryContentSha(raw);
    const revision = legacy.revision ?? 1;
    const reg: FileRegistry = {
      id: legacy.id,
      owner,
      projectId: legacy.projectId,
      path: relPath,
      category: 'migrated',
      title,
      body,
      status,
      revision,
      reason: legacy.reason,
      source,
      links: legacy.links ?? [],
      tags: [],
      counterTo: legacy.counterTo,
      locked: !!legacy.locked,
      diskSha: sha,
      liveSha: status === 'approved' ? sha : '',
      baselineSha: status === 'approved' ? sha : '',
      baselineText: status === 'approved' ? raw : '',
      pendingCorrection:
        status === 'approved' && legacy.correctedBy === 'agent' && legacy.auditStatus === 'pending',
      pendingLockedEdit: false,
      auditStatus: legacy.auditStatus,
      correctedBy: legacy.correctedBy,
      correctionReason: legacy.correctionReason,
      prevRevision: legacy.prevRevision,
      at: legacy.at ?? nowIso(),
      updatedAt: nowIso(),
    };
    this.verifyEvidence(reg, owner);
    this.putReg(reg, owner);
    return true;
  }

  // ------------------------------------------------------------------ tools

  /** The single read-only recall tool exposed to the model. */
  tools(owner: string, projectId: string, _sessionId: string): AgentTool[] {
    const service = this;
    const ret = (data: unknown) => ({
      content: [{ type: 'text' as const, text: JSON.stringify(data) }],
      details: {},
    });
    const search: AgentTool = {
      name: 'project_memory',
      label: '检索项目记忆',
      description:
        '检索本项目 memory/ 目录下已经人工确认或通过证据校验的 Markdown 项目经验（架构约束、决策、坑、工作流、偏好）。' +
        '可按关键词 query 或记忆 id 读取完整正文与来源。记忆以项目内 memory/ 目录的 Markdown 文件为准：' +
        '新增记忆请直接用 write_file 在 memory/<分类>/ 下创建 .md（可放 memory/_inbox/），' +
        '修正已有记忆用 edit_file/write_file 修改对应文件并在 frontmatter.source 给出可验证新证据；' +
        '新笔记需人工批准才进入启动索引，修改已批准笔记会即时生效但进入审计可回滚，锁定笔记不可被模型直接改。' +
        '不要把临时过程或未经验证的猜测写成记忆。',
      parameters: Type.Object({
        query: Type.Optional(Type.String({ maxLength: 200 })),
        id: Type.Optional(Type.String()),
      }),
      execute: async (_args, raw) => {
        const value = (raw ?? {}) as { query?: unknown; id?: unknown };
        const query = typeof value.query === 'string' ? value.query.slice(0, 200) : undefined;
        const id = typeof value.id === 'string' ? value.id.trim() : undefined;
        if (query !== undefined && query.length < 2)
          return ret({ error: 'query 至少需要 2 个字符；或提供 id 读取指定记忆' });
        const result = await service.recall(owner, projectId, query, id);
        if (Array.isArray(result) && result.length === 0)
          return ret({
            memories: [],
            message:
              '没有匹配的已生效记忆。可直接用文件工具查看/编辑 memory/ 目录；新笔记写入后需人工批准。',
          });
        return ret({ memories: result });
      },
    };
    return [search];
  }
}

/** Reconcile every project root for the global idle timer (best effort). */
export async function reconcileAllProjectMemory(store: Store): Promise<void> {
  const rows = store.db
    .prepare(`SELECT owner, data FROM records WHERE kind='project'`)
    .all() as { owner: string; data: string }[];
  for (const row of rows) {
    try {
      const project = JSON.parse(row.data) as { id?: string; root?: string; status?: string };
      if (!project.id || !project.root || project.status === 'archived') continue;
      const service = new ProjectMemoryFiles(store, project.root);
      await service.sync(row.owner, project.id);
    } catch {
      // A single unavailable project must not break the global timer.
    }
  }
}

/**
 * One-way, idempotent migration from the superseded SQLite-only experience
 * table (`project-experience-v1`) into Markdown files plus the file trust
 * registry. Safe to run repeatedly; existing registry ids are skipped.
 */
export async function migrateLegacyProjectExperience(
  store: Store,
): Promise<{ notes: number; skipped: number; audits: number; attention: number }> {
  const rows = store.db
    .prepare(`SELECT owner, data FROM records WHERE kind='project-experience-v1'`)
    .all() as { owner: string; data: string }[];
  let notes = 0;
  let skipped = 0;
  for (const row of rows) {
    try {
      const legacy = JSON.parse(row.data) as {
        id?: string;
        projectId?: string;
      } & Parameters<ProjectMemoryFiles['importLegacyExperience']>[1];
      if (!legacy.id || !legacy.projectId) continue;
      const project = store.get<{ root?: string }>('project', legacy.projectId, row.owner);
      if (!project?.root) {
        skipped++;
        continue;
      }
      const service = new ProjectMemoryFiles(store, project.root);
      const imported = await service.importLegacyExperience(row.owner, legacy);
      if (imported) notes++;
      else skipped++;
    } catch {
      skipped++;
    }
  }

  // Carry over still-open correction audits and attention items so the human
  // review queue is not lost in the storage cutover.
  let audits = 0;
  let attention = 0;
  const auditRows = store.db
    .prepare(`SELECT owner, data FROM records WHERE kind='project-memory-correction-audit'`)
    .all() as { owner: string; data: string }[];
  for (const row of auditRows) {
    try {
      const audit = JSON.parse(row.data) as MemoryCorrectionAudit;
      if (audit.status !== 'pending') continue;
      if (store.get(AUDIT_KIND, audit.id, row.owner)) continue;
      store.put(AUDIT_KIND, row.owner, audit);
      audits++;
    } catch {
      // ignore malformed audit rows
    }
  }
  const attentionRows = store.db
    .prepare(`SELECT owner, data FROM records WHERE kind='project-memory-attention'`)
    .all() as { owner: string; data: string }[];
  for (const row of attentionRows) {
    try {
      const att = JSON.parse(row.data) as Omit<MemoryAttention, 'status'> & { status?: string };
      if (!att.id || att.status === 'dismissed') continue;
      if (store.get(ATT_KIND, att.id, row.owner)) continue;
      store.put(ATT_KIND, row.owner, { ...att, status: 'open' });
      attention++;
    } catch {
      // ignore malformed attention rows
    }
  }
  return { notes, skipped, audits, attention };
}
