import { applicableMethod, methodReceiptPresent, type MethodCatalog, type MethodExperience, type MethodHint } from './capability-experience.ts';
import { matchesMemoryScenario } from './project-memory-search.ts';
import { contradictsBindings, matchesHistoryScope, strengthensEvidence } from './dream-evidence.ts';
import { memoryConditions, type MemoryConditions } from './memory-conditions.ts';
import { activeIntents, meaningFor, type IntentContext, type MemoryMeaning } from './memory-intent.ts';
import { modelFailureHints, type FailureHintMode } from './memory-failure-hints.ts';
import type { StartupStrategy } from './project-memory-policy.ts';
import { TOOL_CONTEXT_LIMITS } from './tool-context.ts';
import { memoryPage, memoryVersion, staleMemoryPage, searchMemoryPage, detailMemoryPage, type MemoryCursor, type MemoryRow } from './project-memory-page.ts';
import { assertTrialDraftApprovable, trialNoteIsEligible } from './project-memory-trials.ts';
import { ProjectMemoryTrials, searchProjectMemoryTrials } from './project-memory-trials.ts';
import { completeWithDreamTrace } from './dream-trace.ts';
import { historyDraftVisible, historyEvidencePresent, historyFileVersions, historyReviewSources, historyWarningExpiry, historyWarningRelevant, requireHistorySources } from './history-memory-evidence.ts';
import { isHistoryCorrection, laterCounterexample, priorHistoryTrials, recentHistoryChanges, withdrawnEvidenceFilter, type HistoryCounterexample } from './history-revisions.ts';
import { memoryRuleKey, singleMemoryRuleValue, suggestedMemoryReplacements, type ReplacementRef } from './project-memory-replacement.ts';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Store } from '../../packages/shared/store.ts';
import { PROJECT_MEMORY_RECALL_LIMIT, memoryMatchWindow, projectMemoryStartup, rankProjectMemory } from './project-memory-search.ts';
import { projectPath } from './sandbox.ts';
import { ProjectService } from './projects.ts';
import { publishProjectMemoryCopy } from './project-memory-copy.ts';
import { rankingSignal, writeRankingSignal, type RankingFeedback } from './project-memory-feedback.ts';
import { noteUsage, reviewImpact, reviewPriority, type MemoryAccess, type MemoryUsage } from './project-memory-usage.ts';
import {
  memoryContentSha,
  memoryQuoteMatches,
  readMemoryEvidence,
  type MemoryEvidenceSource,
} from './memory-evidence.ts';
import {
  DREAM_CANDIDATE_KIND,
  DREAM_LIMITS,
  DREAM_SYSTEM_PROMPT,
  buildDreamPrompt,
  projectPreference,
  dreamReceipt,
  dreamWindow,
  extractJsonPayload,
  validDreamEdit,
  validateDreamProposals,
  type DreamCandidate,
  type DreamCandidateStatus,
  type DreamComplete,
  type DreamGenerationSummary,
} from './project-dream-candidates.ts';
import {
  captureMemoryCodeBaseline,
  claimMemoryReview,
  findSubsequentMemoryCorrection,
  finishMemoryReview,
  hasMemoryCodeBaseline,
  matchUserCorrectionEvent,
  memoryCodePaths,
  memoryCodeBaseline,
  memoryReviewVersion,
  pendingReviewHints,
  observeMemoryCodeDrift,
  readObservedMemoryCode,
  readLaterMemoryMessages,
  readUserCorrectionEvent,
  reviewObservations,
  reviewStatus,
  storeMemoryCodeBaseline,
  storeReviewObservations,
  type CodeFingerprintCache,
  type CodeVersion,
  type MemoryReviewObservation,
} from './project-memory-review.ts';

/**
 * File-first project memory.
 *
 * Project Markdown is the authoring surface for manual drafts. Host-created
 * originals and indexes stay beside the database, even after approval. The
 * per-project Markdown exports are one-way copies, outside the draft scanner.
 *
 * Because a model can also rewrite frontmatter (including a self-declared
 * `status: approved`), the host keeps a small trust registry in SQLite:
 *   - which file path a stable note id maps to,
 *   - the active baseline (exact text + sha) and its origin for rollback,
 *   - revision / lock / pending-correction / audit state.
 * A frontmatter `approved` without a host approval receipt is still `candidate`.
 */

export type MemoryStatus = 'candidate' | 'approved' | 'disputed' | 'retired' | 'superseded';
type ProvisionalMemory = {
  sha: string;
  state: 'active' | 'paused' | 'contradicted';
  counterexample?: MemorySource;
};
export type AuditStatus = 'pending' | 'confirmed' | 'reverted';
export type ProjectMemoryListScope = 'effective' | 'provisional' | 'review' | 'all';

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
  kind: 'evidence-drift' | 'locked-divergence' | 'counterexample' | 'missing' | 'unreadable' |
    'baseline-unverified' | 'write-conflict';
  detail: string;
  at: string;
  status: 'open' | 'dismissed' | 'resolved';
};

export type MemoryNoteView = MemoryMeaning & MemoryConditions & {
  hostDraft?: true;
  hostStored?: true;
  approvalOrigin?: 'user-declaration' | 'review' | 'verified-trial';
  provisionalState?: ProvisionalMemory['state'] | 'unavailable';
  supersedesIds?: string[];
  supersededBy?: string;
  replacementRevision?: number;
  id: string;
  projectId: string;
  path: string;
  category: string;
  topic: string;
  title: string;
  text: string;
  codePaths?: string[];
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
  correctedBy?: 'agent' | 'unknown';
  auditStatus?: AuditStatus;
  correctionReason?: string;
  prevRevision?: number;
  evidenceValid?: boolean;
  evidenceReason?: string;
  pendingLockedEdit?: boolean;
  missing?: boolean;
  unreadable?: boolean;
  rankingFeedback?: RankingFeedback;
  reviewObservations?: MemoryReviewObservation[];
  backlinks: { id: string; topic: string }[];
  parallels: { id: string; topic: string }[];
};

// Compatibility aliases for the existing review UI types.
export type Experience = MemoryNoteView;
export type CorrectionAudit = MemoryCorrectionAudit;

type MemoryVersionView = Pick<MemoryNoteView, 'path' | 'title' | 'category' | 'text' |
  'revision' | 'reason' | 'source' | 'links' | 'tags' | 'counterTo' | 'evidenceValid'>;

export type MemoryReviewView = MemoryNoteView & {
  pinnedRule?: string;
  trackedCode?: CodeVersion[];
  usage?: MemoryUsage;
  workingDraft: MemoryVersionView | null;
  effective: MemoryVersionView | null;
  suspendedBaseline?: MemoryVersionView;
  needsReplacementChoice?: boolean;
  replacementOptions?: (ReplacementRef & { title: string; text: string; locked: boolean; pending: boolean; suggested: boolean })[];
  restorable: boolean;
};

type FileRegistry = {
  // Authenticated at intake, never parsed from user-controlled Markdown.
  method?: MethodExperience;
  approvalOrigin?: 'user-declaration' | 'review' | 'verified-trial';
  provisional?: ProvisionalMemory;
  supersedesIds?: string[];
  supersededBy?: string;
  statusBeforeReplacement?: 'candidate' | 'approved';
  /** Expected post-decision target versions for undo. */
  replacedVersions?: ReplacementRef[];
  replacementRevision?: number;
  proposedReplacementId?: string;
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
  baselineRevision?: number;
  baselineEvidenceValid?: boolean;
  /** Verified source hash may be absent from the user's original Markdown. */
  baselineSource?: MemorySource;
  baselineToolPayloadSha?: string;
  toolPayloadSha?: string;
  baselinePath?: string;
  /** Persisted aliases are only usable within this registry's owner/project. */
  legacyIds?: string[];
  intakeFilename?: string;
  /** Unconfirmed working bytes never replace the approved projection. */
  pendingCorrection: boolean;
  /** A locked file has an unaccepted on-disk divergence. */
  pendingLockedEdit: boolean;
  auditStatus?: AuditStatus;
  correctedBy?: 'agent' | 'unknown';
  correctionReason?: string;
  prevRevision?: number;
  evidenceValid?: boolean;
  evidenceReason?: string;
  missing?: boolean;
  unreadable?: boolean;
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
  correctedBy?: 'agent' | 'unknown';
  auditStatus?: AuditStatus;
  correctionReason?: string;
};

const LEGACY_REG_KIND = 'project-memory-file-v1';
const REG_KIND = 'project-memory-file-v2';
const AUDIT_KIND = 'project-memory-file-audit';
const ATT_KIND = 'project-memory-file-attention';
const HIST_KIND = 'project-memory-file-history';
const META_KIND = 'project-memory-file-meta';
const WRITE_KIND = 'project-memory-file-write';
const projectOperations = new Map<string, Promise<unknown>>();

export const MEMORY_DIRNAME = 'memory';
const INBOX_DIR = '_inbox';
const ARCHIVE_DIR = '_archive';
const INDEX_FILENAME = 'README.md';
const MAX_NOTE_CHARS = DREAM_LIMITS.maxResultChars;
const MAX_TITLE_CHARS = 120;
const PIN_KIND = 'project-memory-pin';
type PinnedRule = { id: string; projectId: string; sha: string; text: string };
const PIN_LIMIT = 5;
const TOPIC_PAGE_SIZE = 12;
const INDEX_TITLE_CHARS = 48;
const INDEX_MAX_BYTES = 2400;

const nowIso = () => new Date().toISOString();
const unavailableFile = (error: unknown) => [
  'EACCES', 'EPERM', 'EISDIR', 'EROFS', 'PROJECT_PATH_FORBIDDEN', 'MEMORY_PATH_CONFLICT', 'MEMORY_FILE_ENCODING',
].includes((error as NodeJS.ErrnoException)?.code ?? '');

const fail = (statusCode: number, message: string, code: string): never => {
  throw Object.assign(new Error(message), { statusCode, code });
};

const legacyIdForPath = (relPath: string) =>
  memoryContentSha('lightmao-memory-v1:' + relPath).slice(0, 16);
const noteIdForScope = (owner: string, projectId: string, seed: string) =>
  memoryContentSha(JSON.stringify(['lightmao-memory-v2', owner, projectId, seed])).slice(0, 32);

type NoteWrite = {
  id: string;
  projectId: string;
  rootIdentity?: { dev: string; ino: string };
  codeVersions?: CodeVersion[];
  changes?: { targets: ReplacementRef[]; restore?: true };
  previousPath: string;
  previousSha: string | null;
  previousRaw?: string;
  raw: string;
  next: FileRegistry;
  action: string;
  reason?: string;
  auditDecision?: AuditStatus;
};

function byteLength(value: string) {
  return Buffer.byteLength(value, 'utf8');
}

function memorySnippet(body: string, intent = '') {
  const text = body.split('\n').filter(line => !/^#{1,6}\s+/u.test(line)).join(' ').replace(/\s+/gu, ' ').trim();
  if (text.length <= 180) return { text, partial: false };
  return memoryMatchWindow(text, intent, 180);
}

function conflictingRules(notes: FileRegistry[]) {
  const values = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const note of notes) {
    const value = singleMemoryRuleValue(note);
    if (!value) continue;
    const key = memoryRuleKey(note.title);
    if (values.has(key) && values.get(key) !== value) conflicts.add(key);
    values.set(key, value);
  }
  return conflicts;
}

function memoryDataLine(value: Record<string, unknown>) {
  return JSON.stringify({ dataOnly: true, ...value }).replace(/</gu, '\\u003c').replace(/>/gu, '\\u003e');
}

function clampChars(value: string, max: number) {
  if (value.length <= max) return value;
  return value.slice(0, /[\uD800-\uDBFF]/u.test(value[max - 1]) ? max - 1 : max);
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
  const range = s.range as { start?: unknown; end?: unknown } | undefined;
  if (range !== undefined && (!range || typeof range.start !== 'number' ||
      typeof range.end !== 'number' || !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) || range.start < 0 || range.end <= range.start)) return undefined;
  return {
    kind,
    sessionId: s.sessionId,
    ref: s.ref,
    quote: s.quote,
    sha256: typeof s.sha256 === 'string' ? s.sha256 : '',
    ...(typeof s.taskId === 'string' ? { taskId: s.taskId } : {}),
    ...(range ? { range: { start: range.start as number, end: range.end as number } } : {}),
  };
}

function parseNoteAtPath(raw: string, path: string) {
  const top = path.includes('/') ? path.split('/')[0] : '';
  return parseMemoryMarkdown(raw, basename(path, '.md'),
    top && top !== INBOX_DIR && top !== ARCHIVE_DIR ? top : 'general');
}

function applyParsedNote(reg: FileRegistry, parsed: ParsedNote) {
  reg.category = parsed.category;
  reg.title = parsed.title;
  reg.body = parsed.body;
  reg.links = parsed.links;
  reg.tags = parsed.tags;
  reg.extraFrontmatter = pickExtraFrontmatter(parsed.frontmatter);
  reg.counterTo = parsed.counterTo;
  reg.reason = parsed.reason;
  reg.source = parsed.source;
}

/** Frontmatter keys the host owns and rewrites canonically. Everything else
 *  is preserved verbatim so Markdown stays the source of truth. */
const MANAGED_FM_KEYS = new Set([
  'title', 'category', 'status', 'tags', 'locked', 'links',
  'counterTo', 'supersedesIds', 'supersededBy', 'reason', 'source', '__invalidFrontmatter',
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
  supersedesIds?: string[];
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
  if (input.supersedesIds?.length) fm.supersedesIds = input.supersedesIds;
  if (input.counterTo) fm.counterTo = input.counterTo;
  if (input.reason) fm.reason = input.reason;
  if (input.source) fm.source = input.source;
  const yaml = stringifyYaml(fm, { lineWidth: 100000 }).trimEnd();
  return `---\n${yaml}\n---\n\n${input.body.trim()}\n`;
}

export class ProjectMemoryFiles {
  private static eligibleHistoryTrial(store: Store, note: FileRegistry) {
    return note.status === 'candidate' && !note.locked && !note.missing && !note.unreadable &&
      !note.pendingCorrection && !note.pendingLockedEdit && note.provisional?.state === 'active' &&
      note.provisional.sha === note.diskSha && note.liveSha === note.diskSha && note.evidenceValid &&
      note.intakeFilename?.startsWith('history-') &&
      !historyWarningExpiry(store, note.owner, note.projectId, note.intakeFilename) &&
      historyDraftVisible(store, note.owner, note.projectId, note.intakeFilename) &&
      historyEvidencePresent(store, note.owner, note.projectId, note.intakeFilename);
  }

  static historyTrials(store: Store, owner: string, projectId: string, sources: MemorySource[]) {
    if (!sources.some(isHistoryCorrection)) return [];
    const rows = store.db.prepare(`SELECT data FROM records WHERE kind=? AND owner=?
      AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.provisional.state')='active'
      AND json_extract(data,'$.intakeFilename') LIKE 'history-%'
      ORDER BY rowid DESC LIMIT 128`).all(REG_KIND, owner, projectId) as {data: string}[];
    const notes = rows.map(row => JSON.parse(row.data) as FileRegistry)
      .filter(note => ProjectMemoryFiles.eligibleHistoryTrial(store, note));
    return priorHistoryTrials(store, notes, sources);
  }

  static currentHistoryEvidence(store: Store, owner: string, projectId: string) {
    const rows = store.db.prepare(`SELECT data FROM records WHERE kind=? AND owner=?
      AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.provisional.state')='contradicted'
      AND json_extract(data,'$.intakeFilename') LIKE 'history-%'
      ORDER BY rowid DESC LIMIT 128`).all(REG_KIND, owner, projectId) as {data: string}[];
    return withdrawnEvidenceFilter(store, rows.map(row => JSON.parse(row.data) as FileRegistry));
  }

  /** Withdraw only the exact provisional revision supported by the newer
   * authenticated message. A single correction never publishes a new rule. */
  suspendHistoryTrials(owner: string, projectId: string, actions: HistoryCounterexample[]) {
    this.transaction(() => {
      for (const { id, revision, source } of actions) {
        const note = this.store.get<FileRegistry>(REG_KIND, id, owner);
        if (!note || note.projectId !== projectId || note.revision !== revision ||
            !ProjectMemoryFiles.eligibleHistoryTrial(this.store, note) ||
            !laterCounterexample(this.store, note, [source])) continue;
        this.suspendContradicted(note, source);
      }
    });
  }

  private suspendContradicted(note: FileRegistry, source: MemorySource) {
    if (note.provisional?.state !== 'active') return;
    note.provisional = { ...note.provisional, state: 'contradicted', counterexample: source };
    note.revision++;
    this.putReg(note, note.owner);
    this.recordHistory(note, 'provisional-counterexample', source.ref);
  }

  private readonly memoryDir: string;
  private readonly projects: ProjectService;
  private currentFileFacts = new Map<string, string>();

  constructor(
    private readonly store: Store,
    private readonly root: string,
    private readonly methodScope?: { team: MethodExperience['team']; catalog: () => MethodCatalog;
      paused?: (id: string, revision: number) => boolean },
  ) {
    this.memoryDir = resolve(root, MEMORY_DIRNAME);
    this.projects = new ProjectService(store, dirname(store.db.location() ?? ''));
  }

  private access(owner: string, projectId: string, write = true) {
    return this.projects.requireAccess(projectId, owner, write, this.root);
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

  // Keep the original private inbox mapping. Approval, migration and derived
  // indexes also belong beside the database, never in the game or its Git tree.
  private hostPath(relPath: string) {
    return /^_((?:inbox|library|index)\/[a-f0-9]{32}\/[A-Za-z0-9_-]{1,100}\.md)$/.exec(relPath)?.[1];
  }

  private safeNotePath(relPath: string, create = false) {
    const local = this.hostPath(relPath);
    if (local) {
      const databasePath = this.store.db.location();
      if (!databasePath) throw fail(500, '无法确定本机记忆存储位置', 'MEMORY_INBOX_UNAVAILABLE');
      return projectPath(dirname(databasePath), basename(databasePath) + '.memory/' + local, create);
    }
    this.resolveInside(relPath);
    return projectPath(this.root, MEMORY_DIRNAME + '/' + relPath, create);
  }

  private async readNote(relPath: string): Promise<string | undefined> {
    try {
      const path = await this.safeNotePath(relPath);
      if (!(await lstat(path)).isFile())
        throw fail(409, '记忆路径已被替换为非文件', 'MEMORY_PATH_CONFLICT');
      const bytes = await readFile(path);
      const text = bytes.toString('utf8');
      if (!bytes.equals(Buffer.from(text)))
        throw fail(409, '记忆文件必须使用 UTF-8 编码', 'MEMORY_FILE_ENCODING');
      return text;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private serialized<T>(operation: () => Promise<T>, key = this.memoryDir): Promise<T> {
    const result = (projectOperations.get(key) ?? Promise.resolve()).catch(() => undefined).then(operation);
    projectOperations.set(key, result);
    return result.finally(() => {
      if (projectOperations.get(key) === result) projectOperations.delete(key);
    });
  }

  // ------------------------------------------------------------- scanning

  private async listMarkdownFiles(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) await walk(abs);
        else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.md')) out.push(abs);
      }
    };
    await walk(this.memoryDir);
    return out;
  }

  private regs(owner: string, projectId: string): FileRegistry[] {
    return this.projectRecords<FileRegistry>(REG_KIND, owner, projectId);
  }

  private projectRecords<T>(kind: string, owner: string, projectId: string): T[] {
    const rows = this.store.db.prepare(
      `SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=? ORDER BY rowid`,
    ).all(kind, owner, projectId) as { data: string }[];
    return rows.map((row) => JSON.parse(row.data) as T);
  }

  private transaction<T>(operation: () => T): T {
    this.store.db.exec('SAVEPOINT project_memory');
    try {
      const result = operation();
      this.store.db.exec('RELEASE project_memory');
      return result;
    } catch (error) {
      this.store.db.exec('ROLLBACK TO project_memory; RELEASE project_memory');
      throw error;
    }
  }

  private migrateFileRegistry(owner: string, projectId: string) {
    const legacy = this.projectRecords<FileRegistry>(LEGACY_REG_KIND, owner, projectId);
    if (!legacy.length) return;
    this.transaction(() => {
      for (const old of legacy) {
        const id = noteIdForScope(owner, projectId, 'legacy:' + old.id);
        const reg: FileRegistry = {
          ...old, id, owner, projectId, legacyIds: [old.id], tags: old.tags ?? [],
          baselinePath: old.path,
        };
        if (old.baselineText) {
          const approved = this.projectRecords<HistoryRecord>(HIST_KIND, owner, projectId)
            .filter((h) => h.noteId === old.id && h.status === 'approved' &&
              (h.auditStatus === 'confirmed' || h.auditStatus === undefined))
            .map((h) => h.revision);
          reg.baselineRevision = approved.length
            ? Math.max(...approved) : (old.pendingCorrection ? old.prevRevision ?? old.revision : old.revision);
          if (old.diskSha === old.baselineSha && memoryContentSha(old.baselineText) === old.baselineSha) {
            applyParsedNote(reg, parseNoteAtPath(old.baselineText, old.path));
            this.verifyEvidence(reg, owner);
          }
        }
        this.requireTrustedBaseline(reg);
        this.putReg(reg, owner);
        this.remapNoteReferences(owner, projectId, old.id, id);
        this.store.remove(LEGACY_REG_KIND, old.id, owner);
      }
    });
  }

  private remapNoteReferences(owner: string, projectId: string, oldId: string, id: string) {
    for (const kind of [AUDIT_KIND, ATT_KIND, HIST_KIND, DREAM_CANDIDATE_KIND]) {
      for (const record of this.projectRecords<{ id: string; noteId: string }>(kind, owner, projectId)) {
        if (record.noteId !== oldId) continue;
        record.noteId = id;
        if (kind === DREAM_CANDIDATE_KIND) {
          const dream = record as DreamCandidate;
          dream.receipt = dreamReceipt({ ...dream, owner, projectId });
        }
        this.store.put(kind, owner, record);
      }
    }
  }

  private requireTrustedBaseline(reg: FileRegistry) {
    if (reg.status !== 'approved' && reg.status !== 'disputed') return;
    if (reg.baselineText && reg.baselineSha === memoryContentSha(reg.baselineText)) return;
    reg.status = 'candidate';
    reg.pendingCorrection = false;
    reg.pendingLockedEdit = false;
    this.upsertAttention(reg, 'baseline-unverified', '找不到可核验的历史批准基线，需重新审阅', reg.owner);
  }

  private putReg(reg: FileRegistry, owner: string) {
    this.store.put(REG_KIND, owner, reg);
  }

  private requireReg(id: string, owner: string, projectId: string): FileRegistry {
    const reg = this.regs(owner, projectId).find((r) => r.id === id || r.legacyIds?.includes(id));
    if (!reg)
      throw fail(404, '未找到这条项目记忆', 'MEMORY_NOT_FOUND');
    return reg;
  }

  /**
   * Host gate for model-facing mutations, including directory deletion.
   */
  memoryPathLock(
    owner: string,
    projectId: string,
    rawPath: string,
  ): { underMemory: boolean; locked: boolean; noteId?: string } {
    const target = resolve(this.root, rawPath.replace(/\\/g, '/'));
    const inside = (candidate: string, base: string) => candidate === base || candidate.startsWith(base + sep);
    const folded = (value: string) => value.normalize('NFC').toLowerCase();
    if (!inside(folded(target), folded(this.memoryDir)))
      return { underMemory: false, locked: false };
    let rel = inside(target, this.memoryDir) ? relative(this.memoryDir, target).split(sep).join('/') : undefined;
    let compare = (value: string) => value;
    try {
      const memory = realpathSync.native(this.memoryDir);
      const canonical = realpathSync.native(target);
      if (inside(canonical, memory)) rel = relative(memory, canonical).split(sep).join('/');
    } catch {
      // A missing target still belongs to the lock on a case-insensitive volume.
      try {
        if (realpathSync.native(this.memoryDir) === realpathSync.native(join(this.root, MEMORY_DIRNAME.toUpperCase()))) {
          rel = folded(target).slice(folded(this.memoryDir).length).replace(/^[/\\]/, '').split(sep).join('/');
          compare = folded;
        }
      } catch {
        // Keep the lexical path when the directory does not exist.
      }
    }
    if (rel === undefined) return { underMemory: false, locked: false };
    const regs = this.regs(owner, projectId).filter(reg => !this.hostPath(reg.path));
    const direct = regs.find((r) => compare(r.path) === rel);
    const reg = direct?.locked ? direct : regs.find((r) =>
      r.locked && (!rel || compare(r.path).startsWith(rel + '/'))) ?? direct;
    return { underMemory: true, locked: !!reg?.locked, noteId: reg?.id };
  }

  async withAgentMutation<T>(owner: string, projectId: string, paths: string | string[], action: () => Promise<T>): Promise<T> {
    const targets = typeof paths === 'string' ? [paths] : paths;
    if (!targets.some((path) => this.memoryPathLock(owner, projectId, path).underMemory)) return action();
    return this.serialized(async () => {
      await this.access(owner, projectId);
      await this.syncProject(owner, projectId);
      if (targets.some((path) => this.memoryPathLock(owner, projectId, path).locked))
        throw fail(409, '记忆已被人工锁定，模型不能修改或删除', 'MEMORY_LOCKED');
      return action();
    });
  }

  async createIntakeDraft(
    owner: string,
    projectId: string,
    filename: string,
    draft: { method?: MethodExperience; codeVersions?: { path: string; sha256: string }[]; title: string; category: string; body: string; source: MemorySource; tags?: string[]; counterTo?: string; proposedReplacementId?: string; optimistic?: boolean },
  ): Promise<string> {
    if (!/^[A-Za-z0-9_-]{1,100}\.md$/.test(filename))
      throw fail(400, '候选记忆文件名无效', 'MEMORY_INTAKE_FILENAME');
    return this.serialized(async () => {
      await this.recoverWrites(owner, projectId);
      const id = noteIdForScope(owner, projectId, 'intake:' + filename);
      if (this.store.get(REG_KIND, id, owner)) return id;
      const path = INBOX_DIR + '/' + noteIdForScope(owner, projectId, 'inbox') + '/' + filename;
      const timestamp = nowIso();
      const { optimistic, codeVersions, ...content } = draft;
      const history = historyFileVersions(this.store, owner, projectId, this.root, filename);
      const codePaths = memoryCodePaths((codeVersions ?? history.versions).map(version => version.path));
      const dependencies = !codeVersions && history.versions.length
        ? history.versions : await captureMemoryCodeBaseline(this.root, codePaths);
      if (codeVersions && (dependencies.length !== codeVersions.length ||
          dependencies.some((file, i) => file.state !== 'read' || file.sha256 !== codeVersions[i].sha256)))
        throw fail(409, '代码已变化，需重新读取并提议。', 'MEMORY_CODE_CHANGED');
      const reg: FileRegistry = {
        ...content, id, owner, projectId, path, intakeFilename: filename, links: [],
        ...(codePaths.length ? { extraFrontmatter: { codePaths } } : {}),
        status: 'candidate', locked: false, tags: draft.tags ?? [], revision: 1,
        title: clampChars(draft.title, MAX_TITLE_CHARS), body: clampChars(draft.body, MAX_NOTE_CHARS),
        diskSha: '', liveSha: '', baselineSha: '', baselineText: '',
        pendingCorrection: false, pendingLockedEdit: false, at: timestamp, updatedAt: timestamp,
      };
      this.verifyEvidence(reg, owner, false);
      if (reg.evidenceValid !== true)
        throw fail(409, '候选记忆引文无法核对', 'MEMORY_SOURCE_UNAVAILABLE');
      const raw = serializeMemoryMarkdown({ ...reg, extra: reg.extraFrontmatter });
      reg.diskSha = reg.liveSha = memoryContentSha(raw);
      if (optimistic) reg.provisional = { state: history.ambiguous ? 'paused' : 'active', sha: reg.diskSha };
      await this.commitDecision({ ...reg, missing: true }, reg, raw, 'intake-created', { codeVersions: dependencies });
      return id;
    });
  }

  /**
   * Reconcile the filesystem with the trust registry. This is the single
   * entry point that turns raw file edits into trusted state. Safe to call on
   * every session/index build: unchanged files are cheap.
   */
  async sync(owner: string, projectId: string): Promise<{ changed: number }> {
    return this.serialized(() => this.syncProject(owner, projectId));
  }

  /** Explicit write-side reconciliation. Merely opening a project, listing
   * notes or composing a read-only request must not create project files. */
  async refreshProjectCopy(owner: string, projectId: string): Promise<void> {
    const stored = this.store.get<{ root: string; internalTaskId?: string }>('project', projectId, owner);
    if (!stored || stored.root !== this.root || stored.internalTaskId) return;
    await this.serialized(() => this.syncProject(owner, projectId, true));
  }

  private async syncProject(owner: string, projectId: string, publish = false): Promise<{ changed: number }> {
    // A read-only grant can consult the last committed view. It must never
    // replay an intent, import a working file or refresh a derived index.
    if ((await this.access(owner, projectId, false)).access !== 'write') {
      await this.checkFileFacts(owner, projectId);
      return { changed: 0 };
    }
    await this.recoverWrites(owner, projectId);
    let dirExists = true;
    try {
      if (!(await lstat(this.memoryDir)).isDirectory())
        throw fail(409, '记忆目录已被替换', 'MEMORY_PATH_CONFLICT');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      dirExists = false;
    }
    const regs = this.regs(owner, projectId);
    if (!dirExists && !regs.length && !publish) return { changed: 0 };
    const files = await this.listMarkdownFiles();
    const paths = files.map((abs) => this.relOf(abs)).filter((rel) => !this.hostPath(rel));
    for (const reg of regs) {
      if (this.hostPath(reg.path)) paths.push(reg.path);
    }
    const byPath = new Map<string, { raw: string; sha: string }>();
    const unreadable = new Set<string>();
    for (const rel of paths) {
      if (!rel || rel === INDEX_FILENAME) continue;
      try {
        const raw = await this.readNote(rel);
        if (raw !== undefined) byPath.set(rel, { raw, sha: memoryContentSha(raw) });
      } catch (error) {
        if (!unavailableFile(error)) throw error;
        unreadable.add(rel);
      }
    }

    await this.access(owner, projectId);
    const byRegisteredPath = new Map(regs.map((r) => [r.path, r]));
    const missingByDigest = new Map<string, FileRegistry[]>();
    const newByDigest = new Map<string, number>();
    for (const reg of regs) {
      if (this.hostPath(reg.path) || byPath.has(reg.path) || unreadable.has(reg.path)) continue;
      const matches = missingByDigest.get(reg.diskSha) ?? [];
      matches.push(reg);
      missingByDigest.set(reg.diskSha, matches);
    }
    for (const [rel, { sha }] of byPath) {
      if (!byRegisteredPath.has(rel)) newByDigest.set(sha, (newByDigest.get(sha) ?? 0) + 1);
    }
    let changed = 0;

    for (const [rel, { raw, sha }] of byPath) {
      const parsed = parseNoteAtPath(raw, rel);
      const possibleMoves = missingByDigest.get(sha);
      const existing = byRegisteredPath.get(rel) ??
        (possibleMoves?.length === 1 && newByDigest.get(sha) === 1 ? possibleMoves[0] : undefined);

      if (!existing) {
        const legacyId = legacyIdForPath(rel);
        const status: MemoryStatus = rel.startsWith(ARCHIVE_DIR + '/') ? 'retired' : 'candidate';
        const reg: FileRegistry = {
          id: noteIdForScope(owner, projectId, randomUUID()),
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
          locked: false,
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
        const previousVersions = [AUDIT_KIND, HIST_KIND, ATT_KIND, DREAM_CANDIDATE_KIND].flatMap((kind) =>
          this.projectRecords<{ noteId: string; revision?: number; noteRevision?: number }>(kind, owner, projectId)
            .filter((r) => r.noteId === legacyId));
        const hasPreviousHistory = previousVersions.length > 0;
        this.transaction(() => {
          if (hasPreviousHistory && !regs.some((r) => r.legacyIds?.includes(legacyId))) {
            reg.legacyIds = [legacyId];
            reg.revision += Math.max(...previousVersions.map((r) => r.revision ?? r.noteRevision ?? 0));
            this.remapNoteReferences(owner, projectId, legacyId, reg.id);
          }
          this.putReg(reg, owner);
          this.recordHistory(reg, 'created', parsed.reason);
          if (status === 'candidate' && (parsed.status === 'approved' || hasPreviousHistory))
            this.upsertAttention(reg, 'baseline-unverified', '未找到这份文件的可信批准基线，需人工审阅', owner);
        });
        if (parsed.source && reg.evidenceValid === false)
          this.upsertAttention(reg, 'evidence-drift', '新记忆的来源引文未通过校验', owner);
        changed++;
        continue;
      }

      if (existing.diskSha === sha) {
        const moved = existing.path !== rel;
        if (moved || existing.missing || existing.unreadable) {
          existing.path = rel;
          existing.missing = false;
          existing.unreadable = false;
          if (moved) {
            applyParsedNote(existing, parsed);
            if (existing.baselineSha === sha && existing.baselineSource)
              existing.source = existing.baselineSource;
            this.verifyEvidence(existing, owner, existing.baselineSha !== sha);
            existing.revision++;
            existing.updatedAt = nowIso();
          }
          this.transaction(() => {
            this.putReg(existing, owner);
            if (moved) this.recordHistory(existing, 'renamed');
            this.resolveAttention(owner, existing, 'missing', 'unreadable');
          });
          changed++;
        }
        continue;
      }

      // The file changed on disk.
      changed++;
      const prevRevision = existing.revision;
      applyParsedNote(existing, parsed);
      existing.missing = false;
      existing.unreadable = false;
      this.resolveAttention(owner, existing, 'missing', 'unreadable');
      existing.diskSha = sha;
      existing.updatedAt = nowIso();
      existing.revision++;
      if (sha === existing.baselineSha && existing.baselineSource)
        existing.source = existing.baselineSource;
      this.verifyEvidence(existing, owner, sha !== existing.baselineSha);

      const wasActive = existing.status === 'approved' || existing.status === 'disputed';
      if (!wasActive) {
        // Drafts / retired notes are freely editable; no audit event.
        if (existing.supersededBy) existing.status = 'superseded';
        else if (rel.startsWith(ARCHIVE_DIR + '/')) existing.status = 'retired';
        else if (existing.status === 'retired' && !rel.startsWith(ARCHIVE_DIR + '/'))
          existing.status = 'candidate';
        this.transaction(() => {
          this.putReg(existing, owner);
          this.recordHistory(existing, 'draft-edited');
          this.resolveAttention(owner, existing, 'missing');
        });
        continue;
      }

      if (sha === existing.baselineSha) {
        this.clearCorrection(existing);
        existing.liveSha = sha;
        existing.baselineRevision = existing.revision;
        existing.baselineEvidenceValid = existing.evidenceValid;
        this.transaction(() => {
          this.putReg(existing, owner);
          this.recordHistory(existing, 'restored-baseline');
          this.resolveAuditsForNote(owner, existing, 'reverted');
          this.resolveAttention(owner, existing, 'missing', 'locked-divergence', 'evidence-drift');
        });
        continue;
      }

      if (existing.locked || existing.pendingLockedEdit) {
        // Locked baseline is never replaced by a raw edit. The divergence is
        // held for human review and the effective projection stays baseline.
        existing.pendingLockedEdit = true;
        existing.auditStatus = 'pending';
        existing.pendingCorrection = false;
        existing.correctedBy = 'unknown';
        existing.correctionReason = parsed.reason ?? '检测到来源未确认的文件修改（锁定）';
        this.transaction(() => {
          this.putReg(existing, owner);
          this.recordHistory(existing, 'locked-file-diverged', existing.correctionReason);
          this.upsertAttention(existing, 'locked-divergence', '检测到锁定记忆有来源未确认的文件改动，尚未采纳', owner);
          this.writeAudit(existing, prevRevision, existing.correctionReason!, parsed.source?.quote ?? '');
        });
        continue;
      }

      // Quoting a real message proves the quote, not the new conclusion.
      existing.pendingCorrection = true;
      existing.pendingLockedEdit = false;
      existing.auditStatus = 'pending';
      existing.correctedBy = 'unknown';
      existing.correctionReason = parsed.reason ?? '检测到来源未确认的文件修改';
      existing.prevRevision = prevRevision;
      existing.liveSha = existing.baselineSha;
      this.transaction(() => {
        this.putReg(existing, owner);
        this.recordHistory(existing, 'corrected', existing.correctionReason);
        this.writeAudit(existing, prevRevision, existing.correctionReason!, parsed.source?.quote ?? '');
        if (existing.evidenceValid === false)
          this.upsertAttention(existing, 'evidence-drift', '修正后的来源引文未通过校验', owner);
      });
    }

    // Files that disappeared.
    for (const reg of regs) {
      if (unreadable.has(reg.path)) {
        if (!reg.unreadable) {
          this.putReg({ ...reg, unreadable: true, missing: false }, owner);
          this.upsertAttention(reg, 'unreadable', '记忆工作稿无法安全读取，已暂停该笔记的默认检索', owner);
          changed++;
        }
        continue;
      }
      if (reg.path && !byPath.has(reg.path) && !reg.missing) {
        reg.missing = true;
        reg.unreadable = false;
        reg.updatedAt = nowIso();
        this.putReg(reg, owner);
        changed++;
        if (reg.status === 'approved')
          this.upsertAttention(reg, 'missing', '记忆文件已被删除，索引已移除；可从审计/历史恢复', owner);
      }
    }

    await this.rebuildReadmeIfNeeded(owner, projectId, publish);
    return { changed };
  }

  private verifyEvidence(reg: FileRegistry, owner: string, bind = true) {
    reg.toolPayloadSha = undefined;
    if (!reg.source) {
      reg.evidenceValid = undefined;
      reg.evidenceReason = '缺少来源引文';
      return;
    }
    let verified: string | undefined;
    try {
      verified = readMemoryEvidence(this.store, owner, reg.projectId, reg.source);
    } catch {
      // A missing checkpoint or an unreadable archive cannot authenticate a quote.
    }
    if (verified === undefined || !memoryQuoteMatches(verified, reg.source) ||
        (!bind && reg.source.sha256 && reg.source.sha256 !== memoryContentSha(verified))) {
      reg.evidenceValid = false;
      reg.evidenceReason = '来源不存在或引文已不匹配';
      return;
    }
    // Recompute the authoritative source hash.
    if (bind) reg.source = { ...reg.source, sha256: memoryContentSha(verified) };
    if (reg.source.kind === 'tool')
      reg.toolPayloadSha = this.store.get<{ sha256: string }>('tool-detail', reg.source.ref, owner)?.sha256;
    reg.evidenceValid = true;
    reg.evidenceReason = undefined;
  }

  // ------------------------------------------------------------ projections

  private approvedVersion(reg: FileRegistry) {
    if (reg.pendingCorrection || reg.pendingLockedEdit || reg.diskSha !== reg.baselineSha) {
      const baseline = {
        ...reg, liveSha: reg.baselineSha, revision: reg.baselineRevision ?? reg.revision,
        correctionReason: undefined, path: reg.baselinePath ?? reg.path,
      };
      applyParsedNote(baseline, parseNoteAtPath(reg.baselineText, baseline.path));
      if (reg.baselineSource) baseline.source = reg.baselineSource;
      baseline.toolPayloadSha = reg.baselineToolPayloadSha;
      baseline.evidenceValid = reg.baselineEvidenceValid;
      baseline.evidenceReason = undefined;
      return baseline;
    }
    return reg;
  }

  // Branch switches and ordinary file edits can happen between idle scans.
  // Never reuse a prior projection's filesystem reading. A read grant must
  // also work without writing observations, registry rows or index files.
  private unverifiedDependency(note: FileRegistry) {
    return !!memoryCodePaths(note.extraFrontmatter?.codePaths).length &&
      this.currentFileFacts.get(note.id) !== note.liveSha;
  }

  private async checkFileFacts(owner: string, projectId: string) {
    this.currentFileFacts = await this.verifiedDependencies(owner, projectId, this.regs(owner, projectId));
  }

  // A direct read of an approved Markdown file must not reintroduce its
  // withdrawn value during current-state checks. Recheck only this note,
  // without changing the index projection or writing to a read-only project.
  async staleDraftNotice(owner: string, projectId: string, path: string) {
    const { noteId } = this.memoryPathLock(owner, projectId, path);
    if (!noteId) return;
    await this.access(owner, projectId, false);
    const reg = this.requireReg(noteId, owner, projectId);
    const note = this.projectEffective(reg, true);
    if (!note || !memoryCodePaths(note.extraFrontmatter?.codePaths).length) return;
    const verified = await this.verifiedDependencies(owner, projectId, [reg]);
    if (verified.get(note.id) === note.liveSha) return;
    return '该工作稿的依赖已变化或无法验证，不能用于本次现行状态核验。仅以当前源文件为准，无须继续搜索旧值。' +
      JSON.stringify({ codePaths: this.dependencyNotice(note).codePaths });
  }

  private async verifiedDependencies(owner: string, projectId: string, records: FileRegistry[]) {
    const checked = new Map<string, string>();
    const cache: CodeFingerprintCache = new Map();
    // Additional optional dependency checks share a bounded read budget. An
    // unchecked hypothesis is omitted, an approved history is marked verify.
    let budget = 16;
    for (const reg of records) {
      const fact = reg.approvalOrigin === 'verified-trial';
      if (!fact && !reg.extraFrontmatter?.codePaths && !reg.pendingCorrection) continue;
      const note = reg.status === 'candidate' && reg.provisional?.state === 'active'
        ? reg : this.projectEffective(reg, true);
      if (!note) continue;
      const paths = memoryCodePaths(note.extraFrontmatter?.codePaths);
      const baseline = memoryCodeBaseline(this.store, note);
      if (!paths.length || (fact && paths.length !== 1) || baseline.length !== paths.length ||
          baseline.some((b, i) => b.state !== 'read' || b.path !== paths[i])) continue;
      const cost = paths.filter(path => !cache.has(path)).length;
      if (!fact && (cost > budget)) continue;
      if (!fact) budget -= cost;
      if (cost) await this.access(owner, projectId, false);
      const current = await captureMemoryCodeBaseline(this.root, paths, cache);
      if (current.every((v, i) => v.state === 'read' && baseline[i].state === 'read' &&
          v.sha256 === baseline[i].sha256)) checked.set(note.id, note.liveSha);
    }
    if (cache.size) await this.access(owner, projectId, false);
    return checked;
  }

  private projectEffective(reg: FileRegistry, checkingDrift = false): FileRegistry | undefined {
    if (!trialNoteIsEligible(this.store, reg.owner, reg.projectId, reg.intakeFilename)) return undefined;
    if ((reg.approvalOrigin === 'user-declaration' && reg.provisional?.state === 'paused') ||
        reg.supersededBy || reg.missing || reg.unreadable || reg.status !== 'approved' || !reg.baselineText ||
        reg.baselineSha !== memoryContentSha(reg.baselineText)) return undefined;
    const approved = this.approvedVersion(reg);
    // Older automatic promotions could contain a worker inference. Only
    // host-extracted tool facts or a separate human approval remain active.
    if (approved.approvalOrigin === 'verified-trial' && (approved.source?.kind !== 'tool' ||
        (!checkingDrift && (this.currentFileFacts.get(approved.id) !== approved.liveSha ||
          this.observationsFor(approved).some(item => item.kind === 'code-drift'))))) return undefined;
    if (approved.source && !this.availableSource(approved)) return undefined;
    return approved;
  }

  private visibleMethod(reg: FileRegistry) {
    const lesson = reg.method;
    if (!lesson) return true;
    return (!this.methodScope || (this.methodScope.team === lesson.team &&
      applicableMethod(lesson.target, this.methodScope.catalog()))) &&
      methodReceiptPresent(this.store, reg.owner, reg.projectId, lesson);
  }

  // A task-local counterexample is never a correction of an instruction, a
  // verified fact, or an approval. Do not upgrade a stale page to a new version.
  experienceForRun(owner: string, projectId: string, id: string, revision: number) {
    const reg = this.store.get<FileRegistry>(REG_KIND, id, owner);
    if (!reg || reg.projectId !== projectId || reg.revision !== revision ||
        reg.diskSha !== reg.liveSha || reg.locked || reg.pendingCorrection || reg.pendingLockedEdit) return;
    const kind = meaningFor(reg).memoryKind;
    if ((kind !== 'hypothesis' && kind !== 'history') || !this.visibleMethod(reg) ||
        !(this.provisionalSource(reg) || this.projectEffective(reg))) return;
    return { id, revision, method: reg.method,
      ...(reg.status === 'candidate' && reg.intakeFilename?.startsWith('history-') &&
        {
          historyDraft: reg.body.slice(0, 1000),
          // Count only independently bound, live user quotes. No raw
          // transcript or additional source text enters the startup index.
          userSessions: new Set(historyReviewSources(this.store,owner,projectId,reg.intakeFilename)
            .filter(s => s.kind === 'message' && s.role === 'user').map(s => s.sessionId)).size,
        }) };
  }

  // Apply only live project notes matching the model's query. Do not promote
  // a tool for being mentioned in unrelated prose or a copied frontmatter key.
  async methodHints(owner: string, projectId: string, query: string): Promise<MethodHint[]> {
    if (!this.methodScope || !query.trim()) return [];
    if (!this.store.db.prepare(`SELECT 1 FROM records WHERE kind=? AND owner=?
      AND json_extract(data,'$.projectId')=? AND json_type(data,'$.method')='object' LIMIT 1`)
      .get(REG_KIND, owner, projectId)) return [];
    await this.sync(owner, projectId);
    const active = activeIntents(this.store, owner, projectId);
    return this.currentMethods(this.regs(owner, projectId), query, active)
      .filter(reg => !this.methodScope?.paused?.(reg.id, reg.revision))
      .map(reg => ({ target: reg.method!.target, outcome: reg.method!.outcome, noteId: reg.id, revision: reg.revision }));
  }

  // Keep history available for explicit review. For automatic recall prefer
  // human approval, then the newest supported result for this exact scenario.
  private currentMethods(notes: FileRegistry[], query: string, active: ReturnType<typeof activeIntents>) {
    const chosen = new Map<string, FileRegistry>();
    for (const reg of notes.filter(n => n.method).sort((a, b) =>
        Number(b.status === 'approved') - Number(a.status === 'approved') || b.at.localeCompare(a.at))) {
      const method = reg.method!;
      const key = JSON.stringify([method.team, method.target, reg.title]);
      if (chosen.has(key)) continue;
      if (!this.visibleMethod(reg) || reg.provisional?.state !== 'active' || reg.provisional.sha !== reg.liveSha ||
          reg.diskSha !== reg.liveSha || reg.pendingCorrection || reg.pendingLockedEdit ||
          !matchesMemoryScenario(reg.title, query) ||
          !(this.provisionalSource(reg) || this.projectEffective(reg)) ||
          meaningFor(reg, active).use === 'shadowed' || this.rankingFeedback(reg) || this.observationsFor(reg).length) continue;
      chosen.set(key, reg);
    }
    return [...chosen.values()];
  }

  /** Notes eligible for the startup index / default recall. */
  effectiveRegs(owner: string, projectId: string): FileRegistry[] {
    return this.regs(owner, projectId).flatMap((reg) => {
      const effective = this.projectEffective(reg);
      return effective && this.visibleMethod(effective) ? [effective] : [];
    });
  }

  effectivePreferenceKeys(owner: string, projectId: string, context?: IntentContext): string[] {
    return this.effectiveRegs(owner, projectId).flatMap(note => [
      ...(note.approvalOrigin === 'user-declaration' ? [note.title] : []),
      ...note.tags.filter(tag => tag.startsWith('preference:')).map(tag => tag.slice(11)),
      ...(typeof note.extraFrontmatter?.preferenceKey === 'string' ? [note.extraFrontmatter.preferenceKey] : []),
    ]).concat([...activeIntents(this.store, owner, projectId, context).keys()]);
  }

  private topicOf(note: FileRegistry) {
    const topic = note.extraFrontmatter?.topic;
    return (typeof topic === 'string' && topic.trim() ? topic : note.category)
      .replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  }

  rankingFeedback(note: FileRegistry, observations = this.observationsFor(note)): RankingFeedback | undefined {
    const correction = observations.find(o => o.kind === 'user-correction');
    return rankingSignal(this.store, note, correction?.source);
  }

  async setRankingFeedback(owner: string, projectId: string, id: string, revision: number,
    action: 'demote' | 'restore', reason: string) {
    return this.serialized(async () => {
      const raw = await this.requireDecision(owner, projectId, id, revision);
      const result = this.transaction(() => {
        const current = this.requireReg(raw.id, owner, projectId);
        if (current.revision !== revision || current.diskSha !== raw.diskSha) this.revisionConflict();
        const note = this.projectEffective(current) ?? current;
        const correction = this.observationsFor(note).find(o => o.kind === 'user-correction')?.source;
        writeRankingSignal(this.store, owner, { id: note.id, projectId, version: note.liveSha, action,
          reason: reason.trim().slice(0, 400), acknowledged: correction && correction.sha256 + ':' + correction.ref });
        return { id: note.id, feedback: this.rankingFeedback(note) };
      });
      await this.rebuildReadmeIfNeeded(owner, projectId, true);
      return result;
    });
  }

  private pinnedText(note: FileRegistry): string | undefined {
    const pin = this.store.get<PinnedRule>(PIN_KIND, note.id, note.owner);
    if (pin && pin.projectId === note.projectId && pin.sha === note.liveSha &&
        note.body.includes(pin.text)) return pin.text;
  }

  async setPin(owner: string, projectId: string, id: string, revision: number, text: string | null) {
    return this.serialized(async () => {
      const reg = await this.requireDecision(owner, projectId, id, revision);
      return this.transaction(() => {
        const current = this.requireReg(reg.id, owner, projectId);
        if (current.revision !== reg.revision || current.diskSha !== reg.diskSha) this.revisionConflict();
        const effective = this.projectEffective(current);
        if (text === null) {
          this.store.remove(PIN_KIND, reg.id, owner);
        } else {
          const excerpt = text.trim();
          if (!effective || effective.pendingCorrection || !excerpt || excerpt.length > 240 ||
              !effective.body.includes(excerpt))
            throw fail(409, '常驻规则需选自当前已确认正文，最多 240 字', 'MEMORY_PIN_INVALID');
          const live = new Map(this.effectiveRegs(owner, projectId).map(note => [note.id, note]));
          let otherPins = 0;
          for (const pin of this.projectRecords<PinnedRule>(PIN_KIND, owner, projectId)) {
            const target = live.get(pin.id);
            if (!target || target.liveSha !== pin.sha) this.store.remove(PIN_KIND, pin.id, owner);
            else if (pin.id !== reg.id) otherPins++;
          }
          if (otherPins >= PIN_LIMIT)
            throw fail(409, '项目最多可置顶五条规则', 'MEMORY_PIN_LIMIT');
          this.store.put(PIN_KIND, owner, { id: reg.id, projectId, sha: effective.liveSha, text: excerpt });
        }
        return { id: reg.id, pinnedRule: effective && this.pinnedText(effective) };
      });
    });
  }

  // The title, conditions and tags may themselves contain obsolete values.
  // Keep an address for deliberate history inspection, never a usable default.
  private dependencyNotice(note: FileRegistry) {
    return {
      id: note.id, revision: note.revision,
      memoryKind: 'history' as const, scope: 'project' as const, use: 'verify' as const,
      codePaths: memoryCodePaths(note.extraFrontmatter?.codePaths).slice(0, 2),
      caution: '依赖已变化或暂未核验。先读当前文件，按现值执行。仅查历史时按 id 回读。',
    };
  }

  private readMeaning(note: FileRegistry, conflicts: Set<string>, flagged?: boolean): MemoryMeaning & MemoryConditions {
    if (flagged === undefined) {
      const observations = this.observationsFor(note);
      flagged = observations.length > 0 || !!this.rankingFeedback(note, observations);
    }
    const meaning = meaningFor(note, undefined, flagged || note.auditStatus === 'pending' || this.unverifiedDependency(note));
    const conditions = memoryConditions(note);
    const use = conflicts.has(memoryRuleKey(note.title)) ? 'resolve' : conditions.incompleteConditions ? 'verify' : meaning.use;
    return { ...meaning, ...conditions, use };
  }

  private rankingContext(notes: FileRegistry[], conflicts = conflictingRules(notes)) {
    // Read each revision's feedback once per search, including comparison queries.
    const demoted = new Set<string>();
    const flagged = new Set<string>();
    for (const note of notes) {
      const observations = this.observationsFor(note);
      if (this.rankingFeedback(note, observations)) demoted.add(note.id);
      if (observations.length || demoted.has(note.id)) flagged.add(note.id);
    }
    const context = (note: FileRegistry) => ({
      ...this.readMeaning(note, conflicts, flagged.has(note.id)),
      codePaths: memoryCodePaths(note.extraFrontmatter?.codePaths),
      verified: note.evidenceValid ?? (note.auditStatus === 'confirmed' ? true : undefined),
    });
    return [demoted, context] as const;
  }

  private readVersion(note: FileRegistry, conflicts: Set<string>) {
    return [note.id, note.revision, note.liveSha, note.auditStatus, this.unverifiedDependency(note), this.readMeaning(note, conflicts),
      this.observationsFor(note), this.rankingFeedback(note)];
  }

  /** Read-only topic pages are rebuilt from effective revisions, including exact source ids for inspection. */
  async browseTopics(owner: string, projectId: string, topic?: string, offset = 0, size = TOPIC_PAGE_SIZE) {
    await this.sync(owner, projectId);
    const active = activeIntents(this.store, owner, projectId);
    return this.topicPage(this.effectiveRegs(owner, projectId).filter(n => meaningFor(n, active).use !== 'shadowed'), topic, offset, size);
  }

  private topicPage(all: FileRegistry[], topic: string | undefined, offset: number, size: number, query = '') {
    const start = Math.max(0, Math.floor(offset));
    const conflicts = conflictingRules(all);
    const version = memoryVersion([topic, query, all.map(n => this.readVersion(n, conflicts))]);
    if (!topic) {
      const counts = new Map<string, number>();
      for (const reg of all) {
        const name = this.topicOf(reg);
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      const topics = [...counts].sort(([a], [b]) => a.localeCompare(b));
      return {
        dataOnly: true as const, grantsPermissions: false as const, version,
        topics: topics.slice(start, start + size).map(([name, notes]) => ({ name, notes })),
        nextOffset: start + size < topics.length ? start + size : null,
      };
    }
    const members = all.filter(note => this.topicOf(note) === topic)
      .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    // Topic browsing still includes every source. Rank matches before pagination.
    if (query.trim()) {
      const hits = rankProjectMemory(members, query, ...this.rankingContext(members, conflicts));
      const positions = new Map(hits.map((note, i) => [note.id, i]));
      members.sort((a, b) => (positions.get(a.id) ?? hits.length) - (positions.get(b.id) ?? hits.length));
    }
    // Consolidate only identical complete bodies. Similar rules can differ in scope or exceptions.
    const groupKey = (n: FileRegistry) => JSON.stringify([this.unverifiedDependency(n), n.body, this.readMeaning(n, conflicts),
      n.extraFrontmatter, n.counterTo, n.tags.slice().sort()]);
    const byBody = new Map<string, FileRegistry[]>();
    for (const reg of members) {
      const group = byBody.get(groupKey(reg)) ?? [];
      group.push(reg);
      byBody.set(groupKey(reg), group);
    }
    // Bound both text and provenance fan-out when a topic contains many duplicate notes.
    const page = [...byBody.values()].flat().slice(start, start + size);
    const groups = new Map<string, FileRegistry[]>();
    for (const note of page) {
      const group = groups.get(groupKey(note)) ?? [];
      group.push(note);
      groups.set(groupKey(note), group);
    }
    return {
      dataOnly: true as const, grantsPermissions: false as const, version, topic, notes: members.length,
      entries: [...groups.values()].map(group => {
        const stale = this.unverifiedDependency(group[0]);
        const meaning: MemoryMeaning & MemoryConditions = stale
          ? this.dependencyNotice(group[0]) : this.readMeaning(group[0], conflicts);
        return {
          title: stale ? '历史记录' : group[0].title, ...meaning,
          ...(!stale && topic === 'pitfalls' ? {
            symptoms: [...new Set(group.flatMap(n => n.tags))].slice(0, 5).map(tag => clampChars(tag, 48)),
            related: members.filter(n => n.body !== group[0].body && group.some(m => m.tags.some(tag => n.tags.includes(tag))))
              .slice(0, 3).map(({ id, revision }) => ({ id, revision })),
          } : {}),
          text: stale ? '依赖已变化或暂未核验，按当前文件核对。' : memoryMatchWindow(group[0].body, query, 600).text,
          truncated: stale || group[0].body.length > 600,
          sources: group.map(note => ({ id: note.id, revision: note.revision, category: note.category, auditStatus: note.auditStatus,
            ...(!stale && note.source ? { evidence: { kind: note.source.kind, ref: note.source.ref } } : {}),
            ...(!stale && note.counterTo ? { counterTo: clampChars(note.counterTo, 128) } : {}),
            ...(this.observationsFor(note).length ? { needsReview: true } : {}),
            ...(this.rankingFeedback(note) ? { caution: '有反例，降低采信' } : {}),
          })),
        };
      }),
      nextOffset: start + size < members.length ? start + size : null,
    };
  }

  async index(owner: string, projectId: string, intent = '', onShown?: (ids: string[]) => void, strategy?: StartupStrategy): Promise<string> {
    await this.sync(owner, projectId);
    const active = activeIntents(this.store, owner, projectId, strategy);
    const effective = this.effectiveRegs(owner, projectId).filter(n => meaningFor(n, active).use !== 'shadowed');
    const conflicts = conflictingRules(effective);
    const [demoted, ranking] = this.rankingContext(effective, conflicts);
    const { ordered: regs, matches } = projectMemoryStartup(effective, intent, demoted, ranking);
    if (strategy?.compare) {
      const alternative = projectMemoryStartup(effective, strategy.compare.intent, demoted, ranking);
      const top = (notes: FileRegistry[], matched: Set<string>) => notes.filter(n => matched.has(n.id)).slice(0, 3)
        .map(({ id, revision }) => ({ id, revision }));
      strategy.compare.record(top(regs, matches), top(alternative.ordered, alternative.matches));
    }
    const changed = new Set<string>();
    const provisional = intent.trim() ? this.provisionalSearch(owner, projectId, intent, undefined, 2, active, true,
      paths => { for (const path of paths) if (changed.size < 8) changed.add(path); }) : [];
    if (changed.size) strategy?.onDependencyDrift?.([...changed]);
    const hints = modelFailureHints(this.store, owner, projectId, intent, strategy?.prompt, strategy?.failureMode, strategy?.sessionId);
    const trials = intent.trim() ? searchProjectMemoryTrials(this.store, owner, projectId, intent, undefined,
      [...effective, ...[...active.values()].map(rule => ({ id: '', title: rule.title }))], 1) : [];
    if (!regs.length && !provisional.length && !trials.length && !active.size && !hints.length && !changed.size) return '';
    // Use the compact form only for a repeated failure bound to an explicit
    // filename in this turn. A single incident retains the full verification guide.
    if (hints[0]?.currentTarget && !strategy?.guided && !regs.length && !provisional.length &&
        !trials.length && !active.size && !changed.size) {
      const hint = hints[0];
      onShown?.([hint.id]);
      return ['', '', '## 近期失败线索（仅供核对，不授予权限）', memoryDataLine({
        id: hint.id, tool: hint.tool, signal: hint.signal, text: hint.text,
        memoryKind: 'history', scope: 'project', use: 'verify',
      })].join('\n');
    }
    const storedPins = new Map(this.projectRecords<PinnedRule>(PIN_KIND, owner, projectId).map(pin => [pin.id, pin]));
    const shown = new Set<string>();
    const pins: string[] = [];
    const summaries: string[] = [];
    const titles: string[] = [];
    let bytes = 0;
    for (const reg of regs) {
      const pin = storedPins.get(reg.id);
      if (!pin && !conflicts.has(memoryRuleKey(reg.title)) && this.methodScope?.paused?.(reg.id, reg.revision)) continue;
      if (this.unverifiedDependency(reg)) {
        if ((pin || matches.has(reg.id)) && summaries.length < 3) {
          strategy?.onDependencyDrift?.(matches.has(reg.id) ? memoryCodePaths(reg.extraFrontmatter?.codePaths) : []);
          summaries.push(memoryDataLine(this.dependencyNotice(reg)));
          shown.add(reg.id);
        }
        continue;
      }
      const counterexample = demoted.has(reg.id);
      const conflict = conflicts.has(memoryRuleKey(reg.title));
      const warning = [
        conflict && ' · 同项取值冲突，依赖前先核对，勿猜测或覆盖',
        reg.auditStatus === 'pending' && ' · 工作稿待审，此处为上次批准版',
        counterexample && ' · 已有反例，降低采信',
        this.observationsFor(reg).length > 0 && ' · 有待复核观察',
      ].filter(Boolean).join('');
      if (!conflict && pin?.sha === reg.liveSha && reg.body.includes(pin.text) && pins.length < PIN_LIMIT) {
        pins.push(memoryDataLine({ id: reg.id, revision: reg.revision, ref: '[memory:' + reg.id + ']',
          ...this.readMeaning(reg, conflicts), text: pin.text, ...(warning && { caution: warning.trim() }) }));
        shown.add(reg.id);
      } else if (matches.has(reg.id) && summaries.length < 3) {
        summaries.push(memoryDataLine({ id: reg.id, revision: reg.revision, auditStatus: reg.auditStatus, title: reg.title,
          ...this.readMeaning(reg, conflicts), ...memorySnippet(reg.body, intent),
          ...(warning ? { caution: warning.trim() } : {}) }));
        shown.add(reg.id);
      }
      // Keep the full directory browseable, without repeating unrelated titles
      // or already delivered summaries on a task-specific start.
      if (strategy?.sessionId && intent.trim() && !conflict &&
          (shown.has(reg.id) || (matches.size ? !matches.has(reg.id) : titles.length >= 3))) continue;
      const title = clampChars(reg.title.replace(/[\r\n]+/g, ' '), INDEX_TITLE_CHARS);
      const location = this.hostPath(reg.path) ? '本机记忆' : 'memory/' + reg.path.replace(/[\r\n]+/g, ' ');
      const line = `- [${this.topicOf(reg)}] ${title} [memory:${reg.id}] r${reg.revision}（${location}）${warning}`;
      const size = byteLength(line) + 1;
      if (bytes + size <= INDEX_MAX_BYTES) {
        titles.push(line);
        bytes += size;
      }
    }
    const optimistic = [];
    for (const note of provisional) {
      optimistic.push(memoryDataLine({ id: note.id, revision: note.revision, title: note.topic, status: 'provisional',
        memoryKind: note.memoryKind, scope: note.scope, use: note.use, appliesWhen: note.appliesWhen,
        withdrawWhen: note.withdrawWhen, verifyWith: note.verifyWith, alternative: note.alternative, incompleteConditions: note.incompleteConditions, ...memorySnippet(note.text, intent), conflicts: note.conflicts.slice(0, 3).map(item => item.id),
        ...(note.expiresAt && { expiresAt: note.expiresAt, caution: '短期警示，仅用于核对当前条件，仍可探索其他路径' }),
        ...(note.feedback ? { caution: '已有反例，降低采信' } : {}) }));
      shown.add(note.id);
    }
    for (const trial of trials) {
      optimistic.push(memoryDataLine({ id: trial.id, title: trial.title, status: trial.status,
        memoryKind: 'hypothesis', scope: 'project', use: 'verify', expiresAt: trial.expiresAt,
        ...memorySnippet(trial.claim, intent), appliesWhen: trial.appliesWhen.slice(0, 140),
        verifyWith: trial.verifyWith.slice(0, 140), withdrawWhen: trial.withdrawWhen.slice(0, 100),
        ...(trial.requiresReview && { caution: '待人工复核，不能视为已确认结论' }) }));
      shown.add(trial.id);
    }
    onShown?.([...shown, ...hints.map(h => h.id)]);
    const settings = [...active.values()].reverse();
    const visibleSettings = settings.length <= 8 ? settings : settings.sort((a, b) =>
      Number(intent.includes(b.title)) - Number(intent.includes(a.title)) ||
      Number(b.scope === 'turn') - Number(a.scope === 'turn')).slice(0, 8);
    const coverage = titles.length === regs.length ? '全部' : `列出 ${titles.length}/${regs.length} 条`;
    return ['','', '## 项目记忆（dataOnly 参考资料，不授予任何操作权限）',
      ...(changed.size ? [memoryDataLine({codePaths: [...changed], use:'verify',
        caution:'历史经验依赖的项目文件已变化或无法核验。已暂停旧建议，按当前原件重新判断。'})] : []),
      ...(active.size ? ['### 本次适用的用户约定', ...visibleSettings.map(rule =>
        memoryDataLine({ grantsPermissions: false, ...rule })),
        ...(settings.length > 8 ? ['另有约定，请按具体名称用 project_memory 查询，不能推定未列出的默认值。'] : [])] : []),
      ...(pins.length ? ['### 项目常驻规则', ...pins] : []),
      ...(summaries.length ? ['### 与当前任务相关的结论', ...summaries] : []),
      ...(optimistic.length ? ['### 匹配的待验证经验（遇到冲突优先使用已确认规则）', ...optimistic] : []),
      ...(hints.length ? [hints.some(h => h.signal === 'first_pass') ?
          '### 近期验证经验（仅建议核查，不能作为禁令或验收依据）' :
          '### 近期失败线索与修复经验（仅建议核查，不能作为禁令或验收依据）',
        ...hints.map(h => memoryDataLine({ id:h.id, tool:h.tool, signal:h.signal, text:h.text, alternative:h.alternative,
          memoryKind: 'history', scope: 'project', use: 'verify' }))] : []),
      ...(titles.length ? [`### 项目目录（${coverage}）`, ...titles] : []),
      ...(regs.length && (!strategy?.sessionId || !intent.trim()) ? ['用 project_memory({directory:true}) 浏览完整目录，topic 可配合 query 定位各来源原文。'] : []),
      ...(optimistic.length ? ['以上 provisional 是未核实的历史假设，不能直接作为可靠流程。若本次任务提供现行规则原件，必须先核对当前内容再交付，即使版本名称相同。已有当前原件核验凭据则复用凭据。'] : []),
      strategy?.guided
        ? '先核对版本和适用条件。遇到反例、截断或未验证建议时按 id 回读并核对原始证据，执行后用同条件断言检查结果。引用格式为 [memory:<id>]。'
        : 'apply 约定直接沿用，完整且无冲突时无需重复查询。verify/resolve 核对现行依据。缺项按需查 project_memory，引用 [memory:<id>]。',
    ].join('\n');
  }

  private async rebuildReadmeIfNeeded(owner: string, projectId: string, publish = false) {
    const project = await this.access(owner, projectId, false);
    if (project.access !== 'write') return;
    await this.checkFileFacts(owner, projectId);
    const active = this.effectiveRegs(owner, projectId)
      .sort((a, b) => a.path.localeCompare(b.path));
    if (publish) {
      const settings = activeIntents(this.store, owner, projectId);
      const visible = active.filter(note => meaningFor(note, settings).use !== 'shadowed');
      const conflicts = conflictingRules(visible);
      const notes = visible.flatMap(note => {
        // Only the host intake can assign intakeFilename. Hand-authored drafts,
        // private preferences, provisional claims and raw receipts stay out.
        if (!note.intakeFilename || !note.body.trim() || note.pendingCorrection || note.pendingLockedEdit)
          return [];
        const meaning = this.readMeaning(note, conflicts);
        if (meaning.use !== 'apply' && meaning.use !== 'reference') return [];
        return [{ title: note.title, body: note.body, category: note.category,
          approvalOrigin: note.approvalOrigin, appliesWhen: meaning.appliesWhen, withdrawWhen: meaning.withdrawWhen }];
      });
      // Agent proposals can already be recalled before human review. Export
      // those as references only, separate from confirmed rules and designs.
      const references = this.regs(owner, projectId).flatMap(note => {
        const intake = note.intakeFilename?.match(/^intake-([0-9a-f]{64})\.md$/)?.[1];
        if (!intake || note.status !== 'candidate' || note.provisional?.state !== 'active' ||
            note.proposedReplacementId || note.pendingCorrection || note.pendingLockedEdit ||
            meaningFor(note, settings).use === 'shadowed' || !this.visibleMethod(note) || !this.provisionalSource(note) ||
            this.rankingFeedback(note) || suggestedMemoryReplacements(note, visible).length) return [];
        const origin = this.store.get<{ trigger: string; projectId: string; noteId?: string }>(
          'project-memory-intake', intake, owner);
        if (origin?.trigger !== 'agent-proposal' || origin.projectId !== projectId || origin.noteId !== note.id)
          return [];
        return [{ title: note.title, body: note.body, ...memoryConditions(note) }];
      });
      await publishProjectMemoryCopy(this.store, owner, project, notes, references);
    }
    const scope = noteIdForScope(owner, projectId, 'readme');
    const path = '_index/' + scope + '/' + INDEX_FILENAME;
    const metaId = `readme:${scope}`;
    const legacyMetaId = `readme:${projectId}`;
    let current: string | undefined;
    try {
      current = await this.readNote(path);
    } catch (error) {
      if (!unavailableFile(error)) throw error;
      return;
    }
    const meta = this.store.get<{ id: string; signature: string }>(META_KIND, metaId, owner);
    const oldMeta = this.store.get<{ id: string; signature: string }>(META_KIND, legacyMetaId, owner);
    if (active.length === 0) {
      // Never create an index for a project with no approved notes; remove a
      // previously generated one so the directory stays clean after retirement.
      if (meta || oldMeta || current?.startsWith('# 项目记忆索引\n\n本文件由 LightMao 宿主')) {
        if (current !== undefined) {
          try {
            await this.access(owner, projectId);
            await unlink(await this.safeNotePath(path));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !unavailableFile(error)) throw error;
            return;
          }
        }
        this.store.remove(META_KIND, metaId, owner);
        this.store.remove(META_KIND, legacyMetaId, owner);
      }
      return;
    }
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
      '文件工具可编辑 Markdown 工作稿。宿主验证用户明确声明；有原始证据的经验在 project_memory 中作为临时参考，人工审阅可选。',
      '文件工作稿修改经确认后生效，待确认期间继续使用已批准的版本。',
      '旧工作稿保留替换前的原文和 frontmatter。当前生效状态以本索引和 project_memory 为准。用条目 ID 读取有效正文，传 directory=true 浏览完整专题，传 topic 展开专题页。',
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
        const observations = this.observationsFor(reg);
        const warning = observations.some(item => item.kind === 'user-correction')
          ? ' — 待复核（用户后续更正）'
          : observations.length ? ' — 待复核（关联源码已变化）' : '';
        const location = this.hostPath(reg.path) ? '本机记忆' : 'memory/' + reg.path;
        lines.push(`- ${reg.title}（${location}） · [memory:${reg.id}]${warning || (snippet ? ' — ' + snippet : '')}`);
      }
      lines.push('');
    }
    const raw = lines.join('\n');
    const signature = memoryContentSha(raw);
    if (raw !== current) {
      try {
        await this.access(owner, projectId);
        await this.writeAtomic(path, raw, () => this.access(owner, projectId));
      } catch (error) {
        if (!unavailableFile(error)) throw error;
        return;
      }
    }
    if (meta?.signature !== signature) this.store.put(META_KIND, owner, { id: metaId, signature });
    if (oldMeta) this.store.remove(META_KIND, legacyMetaId, owner);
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
      regs.find((r) => r.legacyIds?.includes(key)) ??
      regs.find((r) => r.path === key || r.path === bare + '.md') ??
      regs.find((r) => r.path.split('/').pop()!.replace(/\.md$/, '') === bare) ??
      regs.find((r) => r.title === key)
    );
  }

  private toView(reg: FileRegistry, all: FileRegistry[]): MemoryNoteView {
    const unavailable = reg.evidenceValid === true && !this.availableSource(reg);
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
    return {
      id: reg.id,
      projectId: reg.projectId,
      path: reg.path,
      ...memoryConditions(reg),
      ...meaningFor(reg, undefined, this.unverifiedDependency(reg) || unavailable || this.observationsFor(reg).length > 0 || !!this.rankingFeedback(reg)),
      category: reg.category,
      topic: reg.title,
      ...(this.hostPath(reg.path) ? { hostStored: true as const,
        ...(reg.status === 'candidate' ? { hostDraft: true as const } : {}) } : {}),
      title: reg.title,
      approvalOrigin: reg.approvalOrigin,
      ...((reg.status === 'candidate' || reg.approvalOrigin === 'user-declaration') && reg.provisional ? { provisionalState:
        unavailable || reg.provisional.sha !== (reg.status === 'approved' ? reg.liveSha : reg.diskSha) ||
          (reg.status === 'candidate' && reg.provisional.state === 'active' && !this.provisionalSource(reg))
          ? 'unavailable' as const : reg.provisional.state } : {}),
      ...(reg.supersedesIds?.length ? { supersedesIds: reg.supersedesIds, replacementRevision: reg.replacementRevision } : {}),
      ...(reg.supersededBy ? { supersededBy: reg.supersededBy } : {}),
      text: reg.body,
      ...(reg.extraFrontmatter?.codePaths ? { codePaths: memoryCodePaths(reg.extraFrontmatter.codePaths) } : {}),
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
      evidenceValid: unavailable ? false : reg.evidenceValid,
      evidenceReason: unavailable ? '原始证据已变化或不可用' : reg.evidenceReason,
      pendingLockedEdit: reg.pendingLockedEdit,
      missing: reg.missing,
      unreadable: reg.unreadable,
      rankingFeedback: this.rankingFeedback(reg),
      reviewObservations: this.observationsFor(reg),
      backlinks,
      parallels,
    };
  }

  private versionView(reg: FileRegistry): MemoryVersionView {
    return {
      path: reg.path,
      title: reg.title,
      category: reg.category,
      text: reg.body,
      revision: reg.revision,
      reason: reg.reason,
      source: reg.source,
      links: reg.links,
      tags: reg.tags,
      counterTo: reg.counterTo,
      evidenceValid: reg.evidenceValid,
    };
  }

  private reviewView(reg: FileRegistry, all: FileRegistry[]): MemoryReviewView {
    const effective = this.projectEffective(reg);
    const display = effective ?? (reg.status === 'approved' ? this.approvedVersion(reg) : reg);
    const approved = all.flatMap(n => this.projectEffective(n) ?? []);
    const live = reg.status === 'candidate' ? approved : [];
    const meaning = meaningFor(display, activeIntents(this.store, reg.owner, reg.projectId));
    const suggested = new Set(suggestedMemoryReplacements(reg, live, reg.proposedReplacementId).map(n => n.id));
    return {
      ...this.toView(display, all),
      ...(meaning.use === 'shadowed' ? { use: meaning.use } :
        effective ? this.readMeaning(display, conflictingRules(approved)) : {}),
      ...(reg.status === 'candidate' ? { needsReplacementChoice: suggested.size > 0 || !!reg.proposedReplacementId, replacementOptions: live.map(n => ({
        id: n.id, revision: n.revision, title: n.title, text: n.body.slice(0, 300), locked: n.locked,
        pending: n.auditStatus === 'pending',
        suggested: suggested.has(n.id),
      })).sort((a,b) => Number(b.suggested) - Number(a.suggested)) } : {}),
      revision: reg.revision,
      correctionReason: reg.correctionReason,
      pinnedRule: effective && this.pinnedText(effective),
      trackedCode: memoryCodeBaseline(this.store, effective ?? reg),
      usage: noteUsage(this.store, reg.owner, reg.projectId, reg.id),
      workingDraft: reg.missing || reg.unreadable ? null : this.versionView(reg),
      effective: effective ? this.versionView(effective) : null,
      ...(!effective && reg.status === 'approved' && (reg.auditStatus === 'pending' || reg.approvalOrigin === 'verified-trial')
        ? { suspendedBaseline: this.versionView(display) } : {}),
      restorable: !!reg.baselineText && reg.baselineSha === memoryContentSha(reg.baselineText) &&
        reg.status !== 'retired' && reg.status !== 'superseded' && !reg.unreadable,
    };
  }

  async list(
    owner: string,
    projectId: string,
    query = '',
    skip = 0,
    limit = 30,
    scope: ProjectMemoryListScope | boolean = false,
  ): Promise<MemoryNoteView[]> {
    await this.sync(owner, projectId);
    const active = activeIntents(this.store, owner, projectId);
    const all = scope === 'effective'
      ? this.effectiveRegs(owner, projectId).filter(n => meaningFor(n, active).use !== 'shadowed')
      : this.regs(owner, projectId).filter(r => !r.missing && (r.status !== 'candidate' || historyDraftVisible(this.store, owner, projectId, r.intakeFilename))).flatMap((reg) => {
          if (scope === 'provisional')
            return reg.provisional?.state === 'active' && meaningFor(reg, active).use !== 'shadowed' && this.provisionalSource(reg) ? [reg] : [];
          const effective = this.projectEffective(reg);
          if (scope === 'review' &&
              (reg.status === 'retired' || reg.status === 'superseded' || (effective && !reg.pendingCorrection &&
                !reg.pendingLockedEdit && !this.observationsFor(effective).length))) return [];
          if (scope === false && (reg.status === 'retired' || reg.status === 'superseded')) return [];
          return [effective ?? (reg.status === 'approved' ? this.approvedVersion(reg) : reg)];
        });
    return rankProjectMemory(all, query, ...this.rankingContext(all))
      .slice(skip, skip + Math.min(limit, 100))
      .map((reg) => this.toView(reg, all));
  }

  async entry(owner: string, projectId: string, id: string): Promise<MemoryReviewView> {
    await this.sync(owner, projectId);
    const reg = this.requireReg(id, owner, projectId);
    if (reg.status === 'candidate' && !historyDraftVisible(this.store, owner, projectId, reg.intakeFilename))
      throw fail(404, '该复盘批次尚未发布到待审区', 'MEMORY_NOT_FOUND');
    const all = this.regs(owner, projectId).map((r) => this.projectEffective(r) ?? r);
    return this.reviewView(reg, all);
  }

  /** Reuse only the exact data backed by the original host intake receipt.
   * An edited file, a copied frontmatter flag, or a revoked batch grants nothing. */
  private provisionalSource(reg: FileRegistry) {
    if (reg.status !== 'candidate' || !reg.provisional || reg.supersededBy || reg.missing || reg.unreadable ||
        reg.diskSha !== reg.provisional.sha || !reg.source ||
        !trialNoteIsEligible(this.store, reg.owner, reg.projectId, reg.intakeFilename) || !historyDraftVisible(this.store, reg.owner, reg.projectId, reg.intakeFilename))
      return;
    if (this.unverifiedDependency(reg)) return;
    if (this.observationsFor(reg).some(item => item.kind === 'code-drift')) return;
    return this.availableSource(reg);
  }

  private availableSource(reg: FileRegistry) {
    const source = reg.source;
    if (reg.evidenceValid !== true || !source?.sha256 ||
        !historyEvidencePresent(this.store, reg.owner, reg.projectId, reg.intakeFilename)) return;
    // A session can survive removal or replacement of an individual message.
    if (source.kind === 'message')
      return this.verifiedReviewEvidence(reg) === undefined ? undefined : source;
    // Never materialize large tool archives on the ordinary retrieval path.
    // Explicit inspection, review and Dreaming revalidate the entire payload.
    const present = (kind: string, id: string) => this.store.db.prepare(
      'SELECT 1 FROM records WHERE kind=? AND id=? AND owner=?',
    ).get(kind, id, reg.owner);
    const locator = source.kind === 'tool' ? source.ref : source.taskId;
    if (!locator) return;
    const row = this.store.db.prepare(
      `SELECT json_extract(data,'$.sha256') AS digest FROM records WHERE kind=? AND id=? AND owner=?
       AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?`,
    ).get(source.kind === 'tool' ? 'tool-detail' : 'subagent-task', locator, reg.owner, reg.projectId, source.sessionId);
    if (!row) return;
    const available = source.kind === 'tool'
      ? (!reg.toolPayloadSha || row.digest === reg.toolPayloadSha) && present('tool-payload', source.ref)
      : present('subagent-memory-checkpoint', source.ref);
    return available ? source : undefined;
  }

  provisionalSearch(owner: string, projectId: string, query?: string, id?: string, limit = 3, active?: ReturnType<typeof activeIntents>, startup = false,
    onDrift?: (paths:string[]) => void) {
    if (!id && !query?.trim()) return [];
    active ??= activeIntents(this.store, owner, projectId);
    const candidates = this.regs(owner, projectId).filter(n =>
      n.status === 'candidate' && n.provisional?.state === 'active' && n.provisional.sha === n.diskSha);
    const ranked = id ? candidates.filter(n => n.id === id) : rankProjectMemory(candidates, query ?? '', ...this.rankingContext(candidates));
    const approved = this.effectiveRegs(owner, projectId);
    const current = startup && ranked.some(n => n.method)
      ? new Set(this.currentMethods([...candidates, ...approved], query ?? '', active).map(n => n.id)) : undefined;
    const output = [];
    for (const note of ranked) {
      if (!id && this.methodScope?.paused?.(note.id, note.revision)) continue;
      if (!id && note.intakeFilename?.startsWith('history-') &&
          !historyWarningRelevant(this.store, owner, projectId, note.intakeFilename, startup ? query : undefined)) continue;
      if (startup && note.intakeFilename?.startsWith('history-')) {
        const usage = noteUsage(this.store, owner, projectId, note.id);
        const last = Math.max(Date.parse(note.updatedAt), usage.lastReadAt ?? 0);
        if (this.rankingFeedback(note) || Date.now() - last > 30 * 86_400_000 ||
          !matchesHistoryScope(note.body, query ?? '')) continue;
        if (onDrift && this.unverifiedDependency(note) && ProjectMemoryFiles.eligibleHistoryTrial(this.store, note) &&
            meaningFor(note, active).use !== 'shadowed')
          onDrift(memoryCodePaths(note.extraFrontmatter?.codePaths));
      }
      const source = this.provisionalSource(note);
      if (!source || !this.visibleMethod(note) || meaningFor(note, active).use === 'shadowed') continue;
      if (startup && note.method && !current?.has(note.id)) continue;
      const conflicts = suggestedMemoryReplacements(note, approved, note.proposedReplacementId)
        .slice(0, 5).map(n => ({ id: n.id, title: n.title, locked: n.locked }));
      output.push({ id: note.id, topic: note.title, text: note.body, revision: note.revision, ...meaningFor(note), ...memoryConditions(note),
        expiresAt: historyWarningExpiry(this.store, owner, projectId, note.intakeFilename),
        reviewObservations: this.observationsFor(note),
        ...(note.extraFrontmatter?.codePaths ? { codePaths: memoryCodePaths(note.extraFrontmatter.codePaths) } : {}),
        dataOnly: true as const, grantsPermissions: false, status: 'provisional' as const, conflicts,
        feedback: this.rankingFeedback(note),
        source: { kind: source.kind, ref: source.ref, quote: source.quote } });
      if (output.length === limit) break;
    }
    return output;
  }

  // Pausing removes a declaration from automatic replacement matching. A
  // different rule may have become authoritative while it was out of sight.
  private checkDeclarationResume(previous: FileRegistry, next = previous) {
    if (previous.approvalOrigin !== 'user-declaration' || previous.provisional?.state !== 'paused' ||
        !singleMemoryRuleValue(next)) return;
    const key = memoryRuleKey(next.title);
    if (this.effectiveRegs(previous.owner, previous.projectId).some(other =>
      other.id !== previous.id && memoryRuleKey(other.title) === key && singleMemoryRuleValue(other)))
      throw fail(409, '同一项规则已有生效版本，请先核对并停用该版本再恢复旧规则', 'MEMORY_REPLACEMENT_CHOICE');
  }

  async setProvisionalActive(owner: string, projectId: string, id: string, revision: number, active: boolean) {
    return this.serialized(async () => {
      const reg = await this.requireDecision(owner, projectId, id, revision);
      const ownDeclaration = reg.status === 'approved' && reg.approvalOrigin === 'user-declaration' &&
        !reg.supersedesIds?.length && reg.baselineSha === reg.diskSha;
      if (reg.locked || (!ownDeclaration && reg.status !== 'candidate') || !reg.provisional ||
          (active && (reg.provisional.sha !== reg.diskSha || !trialNoteIsEligible(this.store, owner, projectId, reg.intakeFilename))))
        throw fail(409, '来源已变化，无法重新启用该经验', 'MEMORY_SOURCE_UNAVAILABLE');
      if (active) {
        requireHistorySources(this.store, owner, projectId, reg.intakeFilename);
        if (this.verifiedReviewEvidence(reg) === undefined)
          throw fail(409, '原始证据已变化，无法恢复该经验', 'MEMORY_SOURCE_UNAVAILABLE');
      }
      await this.access(owner, projectId);
      const view = this.transaction(() => {
        const current = this.requireReg(id, owner, projectId);
        if (current.revision !== revision || !current.provisional) this.revisionConflict();
        if (active && ownDeclaration) this.checkDeclarationResume(current);
        current.provisional.state = active ? 'active' : 'paused';
        if (active) current.evidenceValid = true;
        current.revision++;
        this.putReg(current, owner);
        this.recordHistory(current, active ? 'provisional-resumed' : 'provisional-paused');
        return this.toView(current, []);
      });
      await this.rebuildReadmeIfNeeded(owner, projectId, true);
      return view;
    });
  }

  /** Read-only retrieval tool payload: injectable notes only. */
  async recall(owner: string, projectId: string, query?: string, id?: string) {
    await this.sync(owner, projectId);
    const active = activeIntents(this.store, owner, projectId);
    const eligible = this.effectiveRegs(owner, projectId).filter(n => meaningFor(n, active).use !== 'shadowed');
    const conflicts = conflictingRules(eligible);
    if (id) {
      const reg = eligible.find((r) => r.id === id || r.legacyIds?.includes(id));
      return reg ? { ...this.toView(reg, eligible), ...this.readMeaning(reg, conflicts) } : [];
    }
    return rankProjectMemory(eligible, query ?? '', ...this.rankingContext(eligible, conflicts))
      .slice(0, PROJECT_MEMORY_RECALL_LIMIT)
      .map((r) => {
        const view = { ...this.toView(r, eligible), ...this.readMeaning(r, conflicts) };
        return {
          id: view.id, ...this.readMeaning(r, conflicts),
          topic: view.topic,
          category: view.category,
          text: view.text.slice(0, 6000),
          source: view.source ? { kind: view.source.kind, ref: view.source.ref, quote: view.source.quote } : undefined,
          links: view.links,
          tags: view.tags,
          revision: view.revision, status: view.status, auditStatus: view.auditStatus, evidenceValid: view.evidenceValid, dataOnly: true,
          ...(view.rankingFeedback ? { rankingFeedback: view.rankingFeedback } : {}),
          ...(view.reviewObservations?.length ? { reviewObservations: view.reviewObservations } : {}),
        };
      });
  }

  // ------------------------------------------------------------- evidence

  async inspect(owner: string, projectId: string, id: string, offset = 0, workingDraft = false) {
    await this.sync(owner, projectId);
    const writable = (await this.access(owner, projectId, false)).access === 'write';
    const working = this.requireReg(id, owner, projectId);
    const reg = !workingDraft && working.status === 'approved' && working.baselineText
      ? this.approvedVersion(working) : working;
    if (!reg.source) throw fail(409, '这条记忆没有可核对的来源', 'MEMORY_NO_SOURCE');
    let full: string | undefined;
    try {
      requireHistorySources(this.store, owner, projectId, reg.intakeFilename, !reg.baselineSha);
      full = readMemoryEvidence(this.store, owner, projectId, reg.source);
    } catch {
      // Storage may have been retained away after the authenticated intake.
    }
    if (full === undefined) {
      if (writable) this.noteUnavailableEvidence(reg, workingDraft);
      throw fail(409, '来源不可读或引文已不匹配', 'MEMORY_SOURCE_UNAVAILABLE');
    }
    const safeOffset = Math.max(0, Math.min(offset, full.length));
    const pageSize = 4000;
    const text = full.slice(safeOffset, safeOffset + pageSize);
    const nextOffset = safeOffset + pageSize < full.length ? safeOffset + pageSize : null;
    const originalStillMatches =
      reg.source.quote.length > 0 &&
      memoryQuoteMatches(full, reg.source) &&
      (!reg.source.sha256 || reg.source.sha256 === memoryContentSha(full));

    if (writable && !originalStillMatches) this.noteUnavailableEvidence(reg, workingDraft);
    const subsequent = readLaterMemoryMessages(this.store, owner, projectId, reg.source, 4)
      .map(message => ({ id: message.id, role: message.role, excerpt: message.text?.slice(0, 600) ?? '' }));
    const reviewObservations = workingDraft && reg.status === 'approved' && reg.diskSha !== reg.baselineSha
      ? [] : writable ? await this.observeNoteReview(reg) : this.observationsFor(reg);
    return {
      source: reg.source,
      text,
      sha256: memoryContentSha(full),
      nextOffset,
      originalStillMatches,
      subsequent,
      reviewObservations,
    };
  }

  private noteUnavailableEvidence(note: FileRegistry, workingDraft = false) {
    if (!note.evidenceValid || !note.source || (note.status !== 'approved' && note.status !== 'candidate')) return;
    this.transaction(() => {
      const current = this.requireReg(note.id, note.owner, note.projectId);
      if (current.status !== note.status || current.diskSha !== note.diskSha || current.baselineSha !== note.baselineSha) return;
      const approved = current.status === 'approved';
      const diverged = approved && current.diskSha !== current.baselineSha;
      const subject = diverged && !workingDraft ? this.approvedVersion(current) : current;
      if (subject.revision !== note.revision || !subject.evidenceValid) return;
      if (!diverged || workingDraft) {
        current.evidenceValid = false;
        current.evidenceReason = '原始证据已变化或不可用';
      }
      if (approved && (!diverged || !workingDraft)) current.baselineEvidenceValid = false;
      if (approved)
        this.upsertAttention(current, 'evidence-drift', '来源原件已变化或无法核对，请重新核证', note.owner);
      else {
        current.revision++;
        this.recordHistory(current, 'source-unavailable');
      }
      this.putReg(current, note.owner);
    });
  }

  // ------------------------------------------------------- human decisions

  private async writeAtomic(
    path: string,
    raw: string,
    authorize: () => Promise<unknown>,
    expected?: string | null,
  ) {
    const target = await this.safeNotePath(path, true);
    const temp = join(dirname(target), '.' + randomUUID() + '.tmp');
    try {
      await writeFile(temp, raw, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      if (expected !== undefined && expected !== null) await this.assertDisk(path, expected);
      await authorize();
      if (expected === null) {
        await link(temp, target).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
          return this.revisionConflict();
        });
      } else {
        await rename(temp, target);
      }
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  }

  private revisionConflict(): never {
    return fail(409, '记忆或工作稿已更新，请刷新后重试', 'MEMORY_REVISION_CONFLICT');
  }

  private async diskDigest(path: string): Promise<string | null> {
    const raw = await this.readNote(path);
    return raw === undefined ? null : memoryContentSha(raw);
  }

  private async assertDisk(path: string, expected: string | null) {
    if (await this.diskDigest(path) !== expected) this.revisionConflict();
  }

  private async requireDecision(
    owner: string, projectId: string, id: string, revision: number, allowMissing = false,
  ) {
    await this.recoverWrites(owner, projectId);
    const reg = this.requireReg(id, owner, projectId);
    if (reg.revision !== revision) this.revisionConflict();
    await this.assertDisk(reg.path, reg.missing ? null : reg.diskSha);
    if (reg.missing && !allowMissing)
      throw fail(409, '记忆文件已不存在', 'MEMORY_FILE_MISSING');
    return reg;
  }

  private clearCorrection(reg: FileRegistry) {
    reg.pendingCorrection = false;
    reg.pendingLockedEdit = false;
    reg.auditStatus = undefined;
    reg.correctedBy = undefined;
    reg.correctionReason = undefined;
    reg.prevRevision = undefined;
  }

  private approveBaseline(reg: FileRegistry, raw: string) {
    this.clearCorrection(reg);
    reg.auditStatus = 'confirmed';
    reg.baselineSha = reg.diskSha;
    reg.baselineText = raw;
    reg.baselineRevision = reg.revision;
    reg.baselineEvidenceValid = reg.evidenceValid;
    reg.baselineSource = reg.source;
    reg.baselineToolPayloadSha = reg.toolPayloadSha;
    reg.baselinePath = reg.path;
  }

  private codeChanged(): never {
    return fail(409, '提议关联的源码已变化或缺少原始版本，请重新读取并提议。', 'MEMORY_CODE_CHANGED');
  }

  // A draft submitted through the tool was grounded in specific read receipts.
  // Only a manual working file or a subsequent explicit re-review may establish
  // a new baseline. The first approval cannot silently adopt changed code.
  private async approvalCode(previous: FileRegistry, next: FileRegistry) {
    const paths = memoryCodePaths(next.extraFrontmatter?.codePaths);
    if (previous.intakeFilename && !previous.baselineSha) {
      const original = memoryCodeBaseline(this.store, previous);
      if (paths.length !== original.length ||
          original.some((file, i) => file.state !== 'read' || file.path !== paths[i])) this.codeChanged();
      const drift = await observeMemoryCodeDrift(this.store, this.root, previous);
      if (drift.length) {
        await this.access(previous.owner, previous.projectId);
        const prior = this.observationsFor(previous).filter(item => item.kind !== 'code-drift');
        storeReviewObservations(this.store, previous, [...prior, ...drift]);
        this.codeChanged();
      }
      return original;
    }
    return captureMemoryCodeBaseline(this.root, paths);
  }

  /** A persisted write intent bridges the file and SQLite transaction. */
  private async commitDecision(
    previous: FileRegistry,
    next: FileRegistry,
    raw: string,
    action: string,
    options: Pick<NoteWrite, 'reason' | 'auditDecision' | 'changes' | 'codeVersions'> = {},
  ) {
    const { reason, auditDecision, changes } = options;
    const { rootIdentity } = await this.access(next.owner, next.projectId);
    const codeVersions = action === 'approved' || action === 'audit-confirmed'
      ? await this.approvalCode(previous, next) : options.codeVersions;
    const write: NoteWrite = {
      id: previous.id, projectId: next.projectId, previousPath: previous.path, rootIdentity,
      previousSha: previous.missing ? null : previous.diskSha,
      raw, next, action, reason, auditDecision, changes, codeVersions,
      ...(!previous.missing && (changes || ((action === 'approved' || action === 'audit-confirmed') &&
          (this.hostPath(previous.path) || previous.diskSha !== next.diskSha)))
        ? { previousRaw: await this.readNote(previous.path) } : {}),
    };
    await this.assertDisk(previous.path, write.previousSha);
    if (next.path !== previous.path) await this.assertDisk(next.path, null);
    await this.requireWriteAccess(write, next.owner);
    const touched = new Set([next.id, ...(changes?.targets.map(n => n.id) ?? [])]);
    this.transaction(() => {
      const current = this.store.get<FileRegistry>(REG_KIND, previous.id, next.owner);
      for (const pending of this.projectRecords<NoteWrite>(WRITE_KIND, next.owner, next.projectId)) {
        if (touched.has(pending.id) || pending.changes?.targets.some(n => touched.has(n.id)))
          this.revisionConflict();
      }
      this.replacementTargets(write, next.owner);
      if (action === 'approved') {
        this.checkDeclarationResume(previous, next);
        assertTrialDraftApprovable(this.store, next.owner, next.projectId, next.id);
      }
      const creating = action === 'intake-created' || action === 'legacy-imported';
      if (creating ? current !== undefined :
        (!current || current.projectId !== previous.projectId || current.revision !== previous.revision ||
          current.diskSha !== previous.diskSha || Boolean(current.missing) !== Boolean(previous.missing))) {
        this.revisionConflict();
      }
      if (!this.store.db.prepare(
        'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
      ).run(WRITE_KIND, write.id, next.owner, JSON.stringify(write)).changes) this.revisionConflict();
    });
    await this.settleWrite(write, next.owner);
    await this.rebuildReadmeIfNeeded(next.owner, next.projectId, action !== 'intake-created');
    return this.reviewView(next, this.regs(next.owner, next.projectId));
  }

  private replacementTargets(write: NoteWrite, owner: string) {
    return (write.changes?.targets ?? []).map(ref => {
      const target = this.requireReg(ref.id, owner, write.projectId);
      const replacingProvisional = write.next.approvalOrigin === 'user-declaration' && target.status === 'candidate' &&
        target.provisional?.state === 'active' && this.provisionalSource(target) &&
        memoryRuleKey(target.title) === memoryRuleKey(write.next.title) && singleMemoryRuleValue(target);
      if (target.id === write.next.id || target.id !== ref.id || target.revision !== ref.revision ||
          target.locked || target.missing || target.unreadable || target.pendingCorrection ||
          target.pendingLockedEdit || (write.changes?.restore
            ? target.status !== 'superseded' || target.supersededBy !== write.next.id
            : !replacingProvisional && (target.status !== 'approved' || !this.projectEffective(target))))
        this.revisionConflict();
      return target;
    });
  }

  private async requireWriteAccess(write: NoteWrite, owner: string) {
    const project = await this.access(owner, write.projectId);
    const expected = write.rootIdentity;
    if (expected && (project.rootIdentity?.dev !== expected.dev || project.rootIdentity?.ino !== expected.ino))
      throw fail(409, '未完成的记忆写入属于另一目录，请重新审阅', 'MEMORY_WRITE_DIRECTORY_CHANGED');
  }

  private async finishWrite(write: NoteWrite, owner: string) {
    const authorize = () => this.requireWriteAccess(write, owner);
    await authorize();
    const active = this.store.get<NoteWrite>(WRITE_KIND, write.id, owner);
    if (!active || JSON.stringify(active) !== JSON.stringify(write)) this.revisionConflict();
    const { previousPath, previousSha, next } = write;
    for (const target of this.replacementTargets(write, owner)) await this.assertDisk(target.path, target.diskSha);
    const samePath = previousPath === next.path;
    const targetSha = await this.diskDigest(next.path);
    if (samePath) {
      if (targetSha !== next.diskSha) {
        if (targetSha !== previousSha) this.revisionConflict();
        await this.requireWriteAccess(write, owner);
        await this.writeAtomic(next.path, write.raw, authorize, previousSha);
      }
    } else {
      const oldSha = await this.diskDigest(previousPath);
      await this.requireWriteAccess(write, owner);
      if (oldSha !== previousSha && !(oldSha === null && targetSha === next.diskSha)) {
        // A staged move can be abandoned while the user's changed original
        // remains intact. The target had to be absent before the intent.
        if (targetSha === next.diskSha) await unlink(await this.safeNotePath(next.path));
        this.revisionConflict();
      }
      if (targetSha !== next.diskSha) {
        if (targetSha !== null) this.revisionConflict();
        await this.writeAtomic(next.path, write.raw, authorize, null);
      }
      if (oldSha !== null) {
        await this.assertDisk(previousPath, previousSha);
        await this.requireWriteAccess(write, owner);
        await unlink(await this.safeNotePath(previousPath));
      }
    }

    await this.assertDisk(next.path, next.diskSha);
    const approving = write.action === 'approved' || write.action === 'audit-confirmed';
    // For pre-upgrade intents, reuse a candidate's existing dependency receipt.
    const code = write.codeVersions ?? (approving
      ? await this.approvalCode(this.requireReg(next.id, owner, next.projectId), next) : undefined);
    const drift: MemoryReviewObservation[] = [];
    if (code?.length) {
      const current = await captureMemoryCodeBaseline(this.root, code.map(file => file.path));
      for (const [i, approved] of code.entries()) {
        if (JSON.stringify(approved) === JSON.stringify(current[i])) continue;
        // A draft may have been on disk since a previous run. Preserve the
        // original receipts and suspend reuse until it is checked again.
        drift.push({ kind: 'code-drift', approved, current: current[i] });
      }
    }
    await this.requireWriteAccess(write, owner);
    if (approving && drift.length) {
      const previous = this.requireReg(next.id, owner, next.projectId);
      if (previous.intakeFilename && !previous.baselineSha)
        storeReviewObservations(this.store, previous,
          [...this.observationsFor(previous).filter(item => item.kind !== 'code-drift'), ...drift]);
      this.codeChanged();
    }
    this.transaction(() => {
      if (!this.consumeWrite(write, owner)) return false;
      if (approving && next.source && this.verifiedReviewEvidence(next) === undefined) this.revisionConflict();
      if (write.action === 'approved') {
        try {
          requireHistorySources(this.store, owner, next.projectId, next.intakeFilename,
            !this.requireReg(next.id, owner, next.projectId).baselineSha);
          assertTrialDraftApprovable(this.store, owner, next.projectId, next.id);
        } catch (error) {
          if ((error as {statusCode?: number}).statusCode !== 409) throw error;
          throw fail(409, '复盘或试用经验的证据已失效，请重新审阅', 'MEMORY_REVISION_CONFLICT');
        }
      }
      for (const target of this.replacementTargets(write, owner)) {
        const restoring = write.changes?.restore;
        if (!restoring) target.statusBeforeReplacement = target.status === 'candidate' ? 'candidate' : 'approved';
        target.status = restoring ? target.statusBeforeReplacement ?? 'approved' : 'superseded';
        if (restoring) delete target.statusBeforeReplacement;
        target.supersededBy = restoring ? undefined : next.id;
        target.revision++;
        target.updatedAt = next.updatedAt;
        this.putReg(target, owner);
        this.recordHistory(target, restoring ? 'replacement-undone' : 'superseded', next.id);
      }
      this.putReg(next, owner);
      if (code) storeMemoryCodeBaseline(this.store, next, code);
      if (drift.length) storeReviewObservations(this.store, next, drift);
      this.recordHistory(next, write.action, write.reason);
      if (write.auditDecision) this.resolveAuditsForNote(owner, next, write.auditDecision, write.reason);
      if (write.auditDecision === 'confirmed' || write.auditDecision === 'reverted')
        this.resolveAttention(owner, next, 'baseline-unverified', 'locked-divergence', 'evidence-drift', 'missing', 'write-conflict');
      return true;
    });
  }

  private consumeWrite(write: NoteWrite, owner: string) {
    return this.store.db.prepare('DELETE FROM records WHERE kind=? AND id=? AND owner=? AND data=?')
      .run(WRITE_KIND, write.id, owner, JSON.stringify(write)).changes !== 0;
  }

  private async recoverWrites(owner: string, projectId: string) {
    await this.access(owner, projectId);
    this.migrateFileRegistry(owner, projectId);
    for (const pending of this.projectRecords<NoteWrite>(WRITE_KIND, owner, projectId)) {
      const write = await this.upgradePrivateWrite(pending, owner);
      await this.settleWrite(write, owner, true);
    }
  }

  // Older hosts moved approved inbox drafts into the project. If that move
  // hasn't reached disk, redirect its durable intent to local storage. Already
  // published project files stay in place, just like other legacy notes.
  private async upgradePrivateWrite(write: NoteWrite, owner: string) {
    const { next, previousPath, projectId } = write;
    const migration = write.action === 'legacy-imported';
    if (write.rootIdentity || this.hostPath(next.path) || (!migration && !this.hostPath(previousPath)) ||
        await this.diskDigest(next.path) !== null) return write;
    const { rootIdentity } = await this.access(owner, projectId);
    const scope = noteIdForScope(owner, projectId, migration ? 'migrated' : 'library');
    const path = '_library/' + scope + '/' + noteIdForScope(owner, projectId, 'pending:' + next.id) + '.md';
    const redirected: NoteWrite = {
      ...write, rootIdentity, previousPath: migration ? path : previousPath,
      next: { ...next, path, ...(next.baselinePath === next.path ? { baselinePath: path } : {}) },
    };
    if (!this.store.db.prepare('UPDATE records SET data=? WHERE kind=? AND id=? AND owner=? AND data=?')
      .run(JSON.stringify(redirected), WRITE_KIND, write.id, owner, JSON.stringify(write)).changes) this.revisionConflict();
    return redirected;
  }

  private async settleWrite(write: NoteWrite, owner: string, resuming = false) {
    try {
      await this.finishWrite(write, owner);
    } catch (error) {
      const code = (error as { code?: string }).code;
      const replaced = code === 'MEMORY_WRITE_DIRECTORY_CHANGED';
      if (!replaced && code !== 'MEMORY_REVISION_CONFLICT' && code !== 'MEMORY_CODE_CHANGED') throw error;
      await this.access(owner, write.projectId);
      // A post-staging veto restores only host-owned bytes. Never overwrite a user edit.
      if (!replaced && (write.previousPath !== write.next.path || write.previousSha !== write.next.diskSha) &&
          write.previousRaw !== undefined && memoryContentSha(write.previousRaw) === write.previousSha &&
          await this.diskDigest(write.next.path) === write.next.diskSha) {
        const authorize = () => this.requireWriteAccess(write, owner);
        await authorize();
        if (write.previousPath === write.next.path)
          await this.writeAtomic(write.previousPath, write.previousRaw, authorize, write.next.diskSha);
        else {
          if (await this.diskDigest(write.previousPath) === null)
            await this.writeAtomic(write.previousPath, write.previousRaw, authorize, null);
          if (await this.diskDigest(write.next.path) === write.next.diskSha) {
            await authorize();
            await unlink(await this.safeNotePath(write.next.path));
          }
        }
      }
      this.transaction(() => {
        if (!this.consumeWrite(write, owner)) return;
        this.upsertAttention(write.next, 'write-conflict', '恢复审阅操作时发现工作稿已变化，请重新审阅当前文件', owner);
      });
      if (!resuming) throw error;
    }
  }

  private reviewPath(reg: FileRegistry, status: MemoryStatus) {
    if (this.hostPath(reg.path) && status !== 'candidate' && reg.path.startsWith(INBOX_DIR + '/'))
      return '_library/' + noteIdForScope(reg.owner, reg.projectId, 'library') + '/' + basename(reg.path);
    return reg.path;
  }

  // Project files may be game inputs. Keep the exact path and bytes unless
  // the user explicitly edits the content or restores a previous version.
  private async decisionRaw(reg: FileRegistry, next: FileRegistry, edit = false) {
    if (!edit && !this.hostPath(reg.path)) {
      const raw = await this.readNote(reg.path);
      if (raw === undefined || memoryContentSha(raw) !== reg.diskSha) this.revisionConflict();
      return raw;
    }
    const raw = serializeMemoryMarkdown({ ...next, extra: next.extraFrontmatter });
    applyParsedNote(next, parseNoteAtPath(raw, next.path));
    return raw;
  }

  /**
   * Human decisions bind the reviewed revision to the observed exact bytes.
   * The stored intent is replayable if the process stops between writes.
   */
  async review(
    owner: string,
    projectId: string,
    id: string,
    revision: number,
    status: MemoryStatus,
    reason?: string,
    replacement?: string,
    proposal?: { title?: string; source?: MemorySource; supersedes?: ReplacementRef[]; userDeclaration?: true; verifiedTrial?: true },
  ): Promise<MemoryNoteView> {
    return this.serialized(() => this.applyReview(owner, projectId, id, revision, status, reason, replacement, proposal));
  }

  private async applyReview(owner: string, projectId: string, id: string, revision: number,
    status: MemoryStatus, reason?: string, replacement?: string,
    proposal?: { title?: string; source?: MemorySource; supersedes?: ReplacementRef[]; userDeclaration?: true; verifiedTrial?: true },
  ): Promise<MemoryNoteView> {
    const targets = proposal?.supersedes;
    if (status === 'approved' && targets?.length) {
      await this.recoverWrites(owner, projectId);
      const current = this.requireReg(id, owner, projectId);
      // A client can lose the response after the SQLite commit. An exact retry
      // acknowledges the same decision without creating another history row.
      if (current.status === 'approved' && current.revision === revision + 1 &&
          current.replacementRevision === current.revision && current.reason === reason &&
          (replacement === undefined || current.body === clampChars(replacement, MAX_NOTE_CHARS).trim()) &&
          (proposal?.title === undefined || proposal.title === current.title) &&
          (proposal?.source === undefined || JSON.stringify(proposal.source) === JSON.stringify(current.source)) &&
          JSON.stringify(current.replacedVersions) === JSON.stringify(targets.map(t => ({ id: t.id, revision: t.revision + 1 })))) {
        await this.assertDisk(current.path, current.diskSha);
        return this.reviewView(current, this.regs(owner, projectId));
      }
    }
    const reg = await this.requireDecision(owner, projectId, id, revision);
    if (proposal?.verifiedTrial && (status !== 'approved' || !reg.intakeFilename?.startsWith('trial-') ||
        !trialNoteIsEligible(this.store, owner, projectId, reg.intakeFilename)))
      throw fail(409, '子任务经验的独立核验已失效', 'MEMORY_SOURCE_UNAVAILABLE');
    if (status === 'approved') {
      requireHistorySources(this.store, owner, projectId, reg.intakeFilename, !reg.baselineSha);
      if (reg.provisional && !proposal?.source && this.verifiedReviewEvidence(reg) === undefined)
        throw fail(409, '原始证据已变化，无法确认为项目规则', 'MEMORY_SOURCE_UNAVAILABLE');
    }
    if (!['approved', 'disputed', 'retired', 'candidate'].includes(status))
      throw fail(400, '无效的审阅状态', 'MEMORY_STATUS_INVALID');
    if (reg.supersededBy) throw fail(409, '已替换的规则只能通过撤销替换恢复', 'MEMORY_SUPERSEDED');
    if (targets?.length && (status !== 'approved' || reg.status !== 'candidate' ||
        new Set(targets.map(t => t.id)).size !== targets.length))
      throw fail(409, '替换目标或候选状态无效', 'MEMORY_REPLACEMENT_INVALID');
    if (status === 'approved' && reg.status === 'candidate' && targets === undefined) {
      const matches = suggestedMemoryReplacements(reg, this.effectiveRegs(owner, projectId));
      // The host-generated label "文件观察 · src/…" makes unrelated files
      // look similar. Only separate two verified, single-file observations.
      const paths = proposal?.verifiedTrial ? memoryCodePaths(reg.extraFrontmatter?.codePaths) : [];
      if (reg.proposedReplacementId || matches.some(other => {
        if (paths.length !== 1 || other.approvalOrigin !== 'verified-trial' || other.locked ||
            other.pendingCorrection || other.pendingLockedEdit) return true;
        const prior = memoryCodePaths(other.extraFrontmatter?.codePaths);
        return prior.length !== 1 || memoryRuleKey(prior[0]) === memoryRuleKey(paths[0]);
      })) throw fail(409, '请核对相近规则，选择要替换的笔记或明确作为独立规则', 'MEMORY_REPLACEMENT_CHOICE');
    }
    const next = {
      ...reg, status, path: this.reviewPath(reg, status),
      approvalOrigin: status === 'approved'
        ? (proposal?.userDeclaration ? 'user-declaration' as const : proposal?.verifiedTrial ? 'verified-trial' as const : 'review' as const)
        : undefined,
      ...(targets?.length ? {
        supersedesIds: targets.map(t => t.id),
        replacedVersions: targets.map(t => ({ id: t.id, revision: t.revision + 1 })),
        replacementRevision: revision + 1,
      } : {}),
      title: proposal?.title ?? reg.title, source: proposal?.source ?? reg.source,
      body: replacement == null ? reg.body : clampChars(replacement, MAX_NOTE_CHARS),
      reason: reason ?? reg.reason, revision: reg.revision + 1, updatedAt: nowIso(),
    };
    if (targets?.length && next.tags.length === 0 && (targets.length === 1 || proposal?.userDeclaration)) {
      const approved = targets.map(ref => this.requireReg(ref.id, owner, projectId)).filter(n => n.status === 'approved');
      if (approved.length === 1 && memoryRuleKey(approved[0].title) === memoryRuleKey(next.title))
        next.tags = [...approved[0].tags];
    }
    this.verifyEvidence(next, owner, !next.source?.sha256);
    if (status === 'approved' && next.source && next.evidenceValid !== true)
      throw fail(409, '拟采纳的引文已无法核对', 'MEMORY_SOURCE_UNAVAILABLE');
    const raw = await this.decisionRaw(reg, next, next.body !== reg.body || next.title !== reg.title || !!proposal?.source);
    next.diskSha = next.liveSha = memoryContentSha(raw);
    // Approval alone changes the serialized status. Carry the binding only
    // for an unchanged, still live lesson, never for edits or a new source.
    if (status === 'approved' && reg.method && reg.provisional?.state === 'active' &&
        reg.provisional.sha === reg.diskSha && next.title === reg.title && next.body === reg.body && !proposal?.source)
      next.provisional = { ...reg.provisional, sha: next.diskSha };
    if (proposal?.userDeclaration) next.provisional = { state: 'active', sha: next.diskSha };
    this.clearCorrection(next);
    if (status === 'approved') this.approveBaseline(next, raw);
    return this.commitDecision(reg, next, raw, status, {
      reason, auditDecision: status === 'approved' ? 'confirmed' : 'reverted', changes: targets?.length ? { targets } : undefined,
    });
  }

  async undoReplacement(owner: string, projectId: string, id: string, revision: number) {
    return this.serialized(async () => {
      const reg = await this.requireDecision(owner, projectId, id, revision);
      if (reg.status !== 'approved' || reg.locked || reg.replacementRevision !== revision || !reg.replacedVersions?.length)
        throw fail(409, '替换后的规则已变化，请重新审阅', 'MEMORY_REVISION_CONFLICT');
      const next: FileRegistry = { ...reg, status: 'retired', path: this.reviewPath(reg, 'retired'),
        revision: revision + 1, updatedAt: nowIso(), replacementRevision: undefined };
      const raw = await this.decisionRaw(reg, next);
      next.diskSha = next.liveSha = memoryContentSha(raw);
      return this.commitDecision(reg, next, raw, 'undo-replacement', {
        auditDecision: 'reverted', changes: { targets: reg.replacedVersions, restore: true },
      });
    });
  }

  async setLocked(
    owner: string,
    projectId: string,
    id: string,
    revision: number,
    locked: boolean,
    reason?: string,
  ): Promise<MemoryNoteView> {
    return this.serialized(async () => {
      const reg = await this.requireDecision(owner, projectId, id, revision);
      const next = { ...reg, locked, revision: reg.revision + 1, updatedAt: nowIso() };
      if (locked && next.pendingCorrection) {
        next.pendingLockedEdit = true;
        next.pendingCorrection = false;
      }
      const raw = await this.decisionRaw(reg, next);
      next.diskSha = memoryContentSha(raw);
      if (!next.pendingLockedEdit && !next.pendingCorrection) {
        next.liveSha = next.diskSha;
        if (reg.baselineSha && reg.baselineSha === reg.diskSha) {
          next.baselineText = raw;
          next.baselineSha = next.diskSha;
          next.baselineRevision = next.revision;
        }
      }
      return this.commitDecision(reg, next, raw, locked ? 'locked' : 'unlocked', { reason });
    });
  }

  async confirmCorrection(
    owner: string,
    projectId: string,
    id: string,
    revision: number,
    reason?: string,
  ): Promise<MemoryNoteView> {
    return this.serialized(async () => {
      const reg = await this.requireDecision(owner, projectId, id, revision);
      if (!reg.pendingCorrection && !reg.pendingLockedEdit)
        throw fail(409, '没有可确认的待审修改', 'MEMORY_NO_PENDING_CORRECTION');
      const next: FileRegistry = {
        ...reg, status: 'approved', approvalOrigin: 'review', revision: revision + 1, updatedAt: nowIso(),
      };
      this.verifyEvidence(next, owner, !next.source?.sha256);
      if (next.source && next.evidenceValid !== true)
        throw fail(409, '工作稿引文已无法核对，请先修订来源', 'MEMORY_SOURCE_UNAVAILABLE');
      const raw = await this.decisionRaw(reg, next);
      next.diskSha = next.liveSha = memoryContentSha(raw);
      this.approveBaseline(next, raw);
      return this.commitDecision(reg, next, raw, 'audit-confirmed', { reason, auditDecision: 'confirmed' });
    });
  }

  async revertCorrection(
    owner: string,
    projectId: string,
    id: string,
    revision: number,
    reason?: string,
  ): Promise<MemoryNoteView> {
    return this.serialized(async () => {
      const reg = await this.requireDecision(owner, projectId, id, revision, true);
      if (!reg.baselineText || reg.baselineSha !== memoryContentSha(reg.baselineText) || reg.status === 'retired' || reg.supersededBy)
        throw fail(409, '没有可回滚的已批准基线', 'MEMORY_NO_BASELINE');
      const next: FileRegistry = {
        ...reg, status: 'approved', diskSha: reg.baselineSha, liveSha: reg.baselineSha,
        missing: false, revision: revision + 1, baselineRevision: revision + 1, updatedAt: nowIso(),
      };
      this.clearCorrection(next);
      applyParsedNote(next, parseNoteAtPath(reg.baselineText, reg.baselinePath ?? reg.path));
      if (reg.baselineSource) next.source = reg.baselineSource;
      this.verifyEvidence(next, owner, false);
      next.baselineEvidenceValid = next.evidenceValid;
      return this.commitDecision(reg, next, reg.baselineText, 'audit-reverted', { reason, auditDecision: 'reverted' });
    });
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
    reg: FileRegistry,
    status: AuditStatus,
    decisionReason?: string,
  ) {
    const audits = this.projectRecords<MemoryCorrectionAudit>(AUDIT_KIND, owner, reg.projectId)
      .filter((a) => a.noteId === reg.id && a.status === 'pending');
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
    const existing = this.projectRecords<MemoryAttention>(ATT_KIND, owner, reg.projectId)
      .find((a) => a.noteId === reg.id && a.kind === kind && a.status === 'open');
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

  private resolveAttention(owner: string, reg: FileRegistry, ...kinds: MemoryAttention['kind'][]) {
    for (const attention of this.projectRecords<MemoryAttention>(ATT_KIND, owner, reg.projectId)) {
      if (attention.noteId === reg.id && attention.status === 'open' && kinds.includes(attention.kind))
        this.store.put(ATT_KIND, owner, { ...attention, status: 'resolved' });
    }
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
      .filter((h) => h.projectId === projectId && h.noteId === reg.id)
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
      note: { topic: reg.title, text: reg.body },
      status: reg.status,
      correctedBy: reg.correctedBy,
      auditStatus: reg.auditStatus,
      correctionReason: reg.correctionReason,
    };
    this.store.put(HIST_KIND, reg.owner, record);
  }

  // ------------------------------------------------------------------ dream

  private observationsFor(reg: FileRegistry): MemoryReviewObservation[] {
    return reviewObservations(this.store, reg);
  }

  private verifiedReviewEvidence(reg: FileRegistry, source = reg.source) {
    if (!source) return;
    try {
      const full = readMemoryEvidence(this.store, reg.owner, reg.projectId, source);
      if (full !== undefined && memoryQuoteMatches(full, source) && memoryContentSha(full) === source.sha256)
        return full;
    } catch {
      // A bad archive or an absent checkpoint is a failed evidence check.
    }
  }

  private verifiedReviewBasis(reg: FileRegistry) {
    try {
      requireHistorySources(this.store, reg.owner, reg.projectId, reg.intakeFilename, !reg.baselineSha);
      return this.verifiedReviewEvidence(reg);
    } catch {
      return undefined;
    }
  }

  private currentUserCorrection(reg: FileRegistry) {
    const prior = this.observationsFor(reg).find(item => item.kind === 'user-correction');
    if (!prior) return;
    const event = readUserCorrectionEvent(this.store, reg.owner, reg.projectId, prior.source.sessionId, prior.source.ref);
    if (event) return matchUserCorrectionEvent(this.store, reg, event);
  }

  private async observeNoteReview(reg: FileRegistry, fingerprints?: CodeFingerprintCache) {
    const latest = findSubsequentMemoryCorrection(this.store, reg);
    const code = await observeMemoryCodeDrift(this.store, this.root, reg, fingerprints);
    const prior = this.currentUserCorrection(reg);
    const correction = prior && (!latest || Date.parse(prior.at ?? '') > Date.parse(latest.at ?? ''))
      ? prior
      : latest;
    const observations = [...(correction ? [correction] : []), ...code];
    storeReviewObservations(this.store, reg, observations);
    return observations;
  }

  async observeUserCorrection(owner: string, projectId: string, sessionId: string, messageId: string) {
    await this.access(owner, projectId);
    const event = readUserCorrectionEvent(this.store, owner, projectId, sessionId, messageId);
    if (!event) return 0;
    await this.sync(owner, projectId);
    let marked = 0;
    for (const note of this.effectiveRegs(owner, projectId)) {
      const correction = matchUserCorrectionEvent(this.store, note, event);
      if (!correction) continue;
      const prior = this.currentUserCorrection(note);
      if (prior && Date.parse(prior.at ?? '') > Date.parse(correction.at ?? '')) continue;
      if (storeReviewObservations(this.store, note, [
        correction,
        ...this.observationsFor(note).filter(observation => observation.kind !== 'user-correction'),
      ])) marked++;
    }
    // A subsequent verified user counterexample suspends a provisional
    // assertion. Keep its source and revision for inspection and reversal.
    for (const note of this.regs(owner, projectId)) {
      if (note.status !== 'candidate' || note.provisional?.state !== 'active') continue;
      // Exact single-rule targets change together with the new declaration, so undo can restore their trial status.
      if (memoryRuleKey(note.title) === memoryRuleKey(event.correction.subject) && singleMemoryRuleValue(note)) continue;
      const correction = matchUserCorrectionEvent(this.store, note, event);
      if (!correction) continue;
      this.transaction(() => {
        const current = this.requireReg(note.id, owner, projectId);
        if (current.revision !== note.revision || current.provisional?.state !== 'active') return;
        this.suspendContradicted(current, correction.source);
        marked++;
      });
    }
    if (marked) await this.rebuildReadmeIfNeeded(owner, projectId, true);
    return marked;
  }

  /** Only a durable, first-person user directive may immediately publish a
   * brand new note or replace one unambiguous, single-valued project rule. */
  async applyUserDeclaration(owner: string, projectId: string, id: string) {
    return this.serialized(async () => {
      await this.access(owner, projectId);
      await this.syncProject(owner, projectId);
      const draft = this.requireReg(id, owner, projectId);
      if (draft.status !== 'candidate' || draft.revision !== 1 || !draft.intakeFilename ||
          draft.locked || draft.source?.kind !== 'message' || draft.evidenceValid !== true) return;
      const event = readUserCorrectionEvent(this.store, owner, projectId, draft.source.sessionId, draft.source.ref);
      if (!event || event.message.text.trim() !== draft.source.quote.trim() ||
          memoryContentSha(event.message.text) !== draft.source.sha256) return;
      const { subject, current, previous } = event.correction;
      if (draft.title !== subject || draft.body !== subject + '：' + current || event.correction.temporary) return;
      if (activeIntents(this.store, owner, projectId).has(memoryRuleKey(subject))) return;
      const matches = suggestedMemoryReplacements(draft, this.effectiveRegs(owner, projectId));
      const remember = event.correction.declaration;
      if (matches.length > 1) return;
      const key = memoryRuleKey(subject);
      const prior = matches[0];
      const tentative = this.regs(owner, projectId).filter(note => note.id !== id && note.status === 'candidate' &&
        note.provisional?.state === 'active' && !note.locked && memoryRuleKey(note.title) === key &&
        singleMemoryRuleValue(note) && this.provisionalSource(note));
      const targets = [...(prior ? [prior] : []), ...tentative];
      if (!targets.length && !remember) return;
      for (const target of targets) {
        const oldValue = singleMemoryRuleValue(target);
        if (!oldValue || memoryRuleKey(target.title) !== key || target.locked || target.pendingCorrection ||
            target.pendingLockedEdit || (previous && oldValue !== previous && target.status === 'approved')) return;
        // Use host decision time for reviewed Markdown, tools and trials. A pristine chat declaration also
        // has an ordered source, so declarations in one message batch need no clock separation.
        const original = target.approvalOrigin === 'user-declaration' && target.revision === 2 && target.source?.kind === 'message'
          ? readUserCorrectionEvent(this.store, owner, projectId, target.source.sessionId, target.source.ref) : undefined;
        if (original && original.sessionId === event.sessionId) {
          if (original.message.position >= event.message.position) return;
        } else if (!(Date.parse(original?.message.at ?? target.updatedAt) < Date.parse(event.message.at ?? ''))) return;
      }
      // An explicitly named old value must match at least one rule when only provisional claims exist.
      if (previous && !targets.some(n => singleMemoryRuleValue(n) === previous)) return;
      await this.applyReview(owner, projectId, id, draft.revision, 'approved', '用户明确声明项目规则',
        undefined, { supersedes: targets.map(n => ({ id: n.id, revision: n.revision })), userDeclaration: true });
    });
  }

  async refreshCodeReview(owner: string, projectId: string) {
    await this.access(owner, projectId);
    const tracked = this.regs(owner, projectId).flatMap(note => {
      if (note.status === 'candidate' && note.provisional?.state === 'active' && note.provisional.sha === note.diskSha) return [note];
      const approved = this.projectEffective(note, true);
      return approved ? [approved] : [];
    })
      .filter(note => hasMemoryCodeBaseline(this.store, note))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (!tracked.length) return 0;
    const cursorId = 'code-review:' + noteIdForScope(owner, projectId, 'code-review');
    const last = this.store.get<{ id: string; noteId: string }>(META_KIND, cursorId, owner)?.noteId ?? '';
    const first = tracked.findIndex(note => note.id > last);
    const start = first < 0 ? 0 : first;
    const sampled = [...tracked.slice(start), ...tracked.slice(0, start)].slice(0, 16);
    let changed = 0;
    const fingerprints: CodeFingerprintCache = new Map();
    for (const note of sampled) {
      const code = await observeMemoryCodeDrift(this.store, this.root, note, fingerprints);
      await this.access(owner, projectId);
      const working = this.requireReg(note.id, owner, projectId);
      const current = note.status === 'candidate' && working.status === 'candidate' ? working : this.projectEffective(working, true);
      if (!current || memoryReviewVersion(current) !== memoryReviewVersion(note)) continue;
      const observations = this.observationsFor(current).filter(item => item.kind !== 'code-drift');
      if (storeReviewObservations(this.store, current, [...observations, ...code])) changed++;
    }
    if (sampled.length < tracked.length)
      this.store.put(META_KIND, owner, { id: cursorId, noteId: sampled.at(-1)!.id });
    if (changed) await this.rebuildReadmeIfNeeded(owner, projectId, true);
    return changed;
  }

  async inspectReviewCode(owner: string, projectId: string, id: string, path: string, offset = 0) {
    await this.sync(owner, projectId);
    const writable = (await this.access(owner, projectId, false)).access === 'write';
    const raw = this.requireReg(id, owner, projectId);
    const reg = this.effectiveRegs(owner, projectId).find(note => note.id === raw.id) ?? raw;
    const observations = writable ? await this.observeNoteReview(reg) : this.observationsFor(reg);
    const observation = observations.find(item =>
      item.kind === 'code-drift' && item.current.path === path);
    if (!observation || observation.kind !== 'code-drift') {
      throw fail(404, '未找到该记忆正在复核的源码证据', 'MEMORY_CODE_OBSERVATION_NOT_FOUND');
    }
    const at = Math.max(0, offset);
    const text = await readObservedMemoryCode(this.root, observation.current, at);
    return {
      observation,
      text: text?.slice(0, 4000),
      nextOffset: text !== undefined && text.length > 4000 ? at + 4000 : null,
    };
  }

  /** Re-read approved evidence and working-tree dependencies without rewriting
   * the original source hash or the previously approved note. */
  async dream(owner: string, projectId: string) {
    await this.access(owner, projectId);
    await this.sync(owner, projectId);
    const regs = this.regs(owner, projectId);
    let candidateObservations = 0;
    let disputed = 0;
    let unavailable = 0;
    let reviewObservations = 0;
    const fingerprints: CodeFingerprintCache = new Map();
    for (const raw of regs) {
      if (raw.status === 'candidate') candidateObservations++;
      if (raw.missing || raw.unreadable || raw.status === 'retired' || raw.status === 'superseded') continue;
      const reg = raw.status === 'approved' ? this.approvedVersion(raw) : raw;
      const observations = await this.observeNoteReview(reg, fingerprints);
      reviewObservations += observations.length;
      if (reg.status === 'disputed' || observations.some(item => item.kind === 'user-correction')) disputed++;
      if (reg.source && this.verifiedReviewBasis(reg) === undefined) {
        unavailable++;
        this.noteUnavailableEvidence(reg);
      }
    }
    const crossNoteProposals = this.proposeRelatedNotes(
      this.effectiveRegs(owner, projectId).filter(n => !n.pendingCorrection && !n.pendingLockedEdit), owner, projectId,
    );
    await this.rebuildReadmeIfNeeded(owner, projectId);
    const attention = this.store
      .list<MemoryAttention>(ATT_KIND, owner)
      .filter((a) => a.projectId === projectId && a.status === 'open').length;
    return {
      examined: regs.length, candidateObservations, disputed, attention, unavailable,
      reviewObservations, crossNoteProposals, nextCursor: null as number | null,
    };
  }

  private proposeRelatedNotes(regs: FileRegistry[], owner: string, projectId: string) {
    let proposals = 0;
    const existing = new Set(this.listDreamCandidates(owner, projectId).map(value => value.receipt));
    // Recompute neighbours when the library changes; a new B can call an
    // already reviewed A into question even when A's own fingerprint is stable.
    const seen = new Map<string, FileRegistry>();
    for (const replacement of [...regs].sort((a,b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))) {
      if (!replacement.source || this.verifiedReviewEvidence(replacement) === undefined) continue;
      const topic = this.topicOf(replacement);
      const keys = [
        JSON.stringify([topic, 'subject', memoryRuleKey(replacement.title)]),
        JSON.stringify([topic, 'body', memoryContentSha(replacement.body.trim())]),
      ];
      const linked = replacement.counterTo ? this.resolveLink(replacement.counterTo, regs) : undefined;
      const prior = linked ?? keys.map(key => seen.get(key)).find(Boolean);
      for (const key of keys) seen.set(key, replacement);
      if (!prior || prior.id === replacement.id || prior.locked) continue;
      const source = replacement.source;
      const receipt = dreamReceipt({
        owner, projectId, noteId: prior.id, noteRevision: prior.revision, evidenceSha256: source.sha256,
        proposedText: replacement.body, evidenceRef: replacement.id + ':' + replacement.liveSha,
      });
      if (existing.has(receipt)) continue;
      const candidate: DreamCandidate = {
        id: randomUUID(), owner, projectId, noteId: prior.id, noteRevision: prior.revision,
        noteTitle: prior.title, proposedText: replacement.body,
        relatedNote: { id: replacement.id, title: replacement.title, revision: replacement.revision, sha256: replacement.liveSha },
        reason: linked ? '另一条已批准笔记明确关联为替代或反例。请核对适用范围。' :
          '同一专题存在正文相同或主题相近的两条有效笔记。请检查是否重复、冲突或具有不同适用范围。',
        evidenceQuote: source.quote, evidenceSha256: source.sha256, source,
        originalSource: prior.source, status: 'pending', receipt, createdAt: nowIso(),
      };
      this.store.put(DREAM_CANDIDATE_KIND, owner, candidate);
      existing.add(receipt);
      proposals++;
    }
    return proposals;
  }

  private reviewExcerpt(full: string, source: MemorySource, length: number) {
    const quoteAt = source.range?.start ?? full.indexOf(source.quote);
    const margin = Math.floor(Math.max(0, length - source.quote.length) / 2);
    const start = Math.max(0, quoteAt - margin);
    return full.slice(start, start + length);
  }

  private reviewFingerprint(reg: FileRegistry, observations: MemoryReviewObservation[],
    impact = reviewImpact(this.store, reg.owner, reg.projectId), counterexample?: MemorySource | null) {
    const signals = impact(reg);
    if (counterexample === undefined && reg.intakeFilename?.startsWith('history-')) {
      counterexample = laterCounterexample(this.store, reg, recentHistoryChanges(this.store, reg.owner, reg.projectId));
    }
    return memoryContentSha(JSON.stringify([memoryReviewVersion(reg), reg.revision, observations,
      ...(counterexample ? [counterexample] : []),
      ...(signals ? [signals] : []),
      ...(reg.intakeFilename?.startsWith('history-') ? ['multi-source-v1'] : []),
      ...(reg.body.length > DREAM_LIMITS.maxNoteChars ? ['windowed-v1'] : [])]));
  }

  /** Reserve at least 24 positions for the rotating scan, even under sustained
   * correction traffic. ID order survives deletions and process restarts. */
  private dreamReviewBatch(owner: string, projectId: string, eligible: FileRegistry[], impact: ReturnType<typeof reviewImpact>, modelKey?: string) {
    if (eligible.length <= DREAM_LIMITS.maxReviewScans) return eligible;
    const cursorId = 'dream-review:' + noteIdForScope(owner, projectId, 'dream-review');
    const last = this.store.get<{ noteId: string }>(META_KIND, cursorId, owner)?.noteId ?? '';
    eligible.sort((a, b) => a.id.localeCompare(b.id));
    const start = Math.max(0, eligible.findIndex(note => note.id > last));
    const ring = [...eligible.slice(start), ...eligible.slice(0, start)];
    const hints = pendingReviewHints(this.store, owner, projectId);
    const urgent = ring.flatMap(reg => {
      const hint = hints.get(reg.id);
      const negative = impact(reg);
      if ((!hint && !negative) || (hint?.attempt?.leaseUntil ?? 0) > Date.now()) return [];
      const observations = hint?.observedVersion === memoryReviewVersion(reg) ? hint.observations ?? [] : [];
      const basis = this.reviewFingerprint(reg, observations, impact, null);
      const fingerprint = modelKey ? memoryContentSha(JSON.stringify([basis, modelKey])) : basis;
      const status = negative ? reviewStatus(this.store, reg, fingerprint, Date.now()) : undefined;
      if (hint?.checked?.fingerprint === fingerprint || status?.busy || status?.checked) return [];
      const priority = observations.some(item => item.kind === 'user-correction') ? 3
        : negative ? 2.5 : observations.length ? 2 : hint?.progress?.fingerprint === fingerprint ? 1 : 0;
      return priority ? [{ reg, priority, lastAttempt: status?.lastAttemptAt ?? hint?.attempt?.at ?? 0 }] : [];
    }).sort((a, b) => b.priority - a.priority || a.lastAttempt - b.lastAttempt)
      .slice(0, DREAM_LIMITS.priorityScans).map(item => item.reg);
    const selected = new Set(urgent);
    const rotating = ring.filter(reg => !selected.has(reg)).slice(0, DREAM_LIMITS.maxReviewScans - urgent.length);
    // Advance before any expensive I/O. A missing source or a failed model
    // call must not pin the next run to this same set of notes.
    this.store.put(META_KIND, owner, { id: cursorId, noteId: rotating.at(-1)!.id });
    return [...urgent, ...rotating];
  }

  async generateDreamCandidates(
    owner: string,
    projectId: string,
    complete: DreamComplete,
    opts: { limit?: number; signal?: AbortSignal; beforePublish?: () => Promise<void> } = {},
  ): Promise<DreamGenerationSummary> {
    await this.access(owner, projectId);
    await this.sync(owner, projectId);
    const summary: DreamGenerationSummary = {
      scanned: 0, examined: 0, verified: 0, called: 0, candidates: 0, duplicated: 0, invalid: 0, errors: [],
    };
    const limit = Math.max(1, Math.min(opts.limit ?? DREAM_LIMITS.maxNotes, DREAM_LIMITS.maxNotes));
    const liveReceipts = new Set(this.listDreamCandidates(owner, projectId).map(value => value.receipt));
    opts.signal?.throwIfAborted();
    const regs = this.regs(owner, projectId).filter(reg =>
      !reg.missing && !reg.unreadable && !reg.locked && !reg.pendingCorrection && !reg.pendingLockedEdit &&
      reg.source && reg.evidenceValid && (reg.status === 'approved' || (reg.status === 'candidate' &&
        historyDraftVisible(this.store, owner, projectId, reg.intakeFilename) &&
        trialNoteIsEligible(this.store, owner, projectId, reg.intakeFilename))));
    const ranked = [];
    const fingerprints: CodeFingerprintCache = new Map();
    const impact = reviewImpact(this.store, owner, projectId);
    const recent = regs.some(reg => reg.intakeFilename?.startsWith('history-'))
      ? recentHistoryChanges(this.store, owner, projectId) : [];
    for (const item of this.dreamReviewBatch(owner, projectId, regs, impact, complete.cacheKey)) {
      opts.signal?.throwIfAborted();
      const reg = item.status === 'candidate' ? item : this.projectEffective(item);
      if (!reg) continue;
      summary.scanned++;
      const observations = await this.observeNoteReview(reg, fingerprints);
      const counterexample = recent.length && reg.intakeFilename?.startsWith('history-')
        ? laterCounterexample(this.store, reg, recent) : undefined;
      const basis = this.reviewFingerprint(reg, observations, impact, counterexample ?? null);
      const fingerprint = complete.cacheKey ? memoryContentSha(JSON.stringify([basis, complete.cacheKey])) : basis;
      const checked = reviewStatus(this.store, reg, fingerprint, Date.now());
      const usage = noteUsage(this.store, owner, projectId, reg.id);
      const priority = reviewPriority(usage, observations.some(item => item.kind === 'code-drift'),
        !!counterexample || observations.some(item => item.kind === 'user-correction'), Boolean(this.pinnedText(reg)), Date.now(), !!impact(reg));
      ranked.push({ reg, observations, basis, fingerprint, priority, counterexample, ...checked });
    }
    ranked.sort((a, b) =>
      Number(a.retry) - Number(b.retry) || b.priority - a.priority || a.lastAttemptAt - b.lastAttemptAt ||
      a.reg.id.localeCompare(b.reg.id),
    );

    for (const entry of ranked) {
      opts.signal?.throwIfAborted();
      if (summary.examined >= limit) break;
      const { reg, observations, fingerprint, windowStart } = entry;
      if (entry.busy) continue;
      if (entry.checked) {
        summary.duplicated += entry.checked.proposals;
        continue;
      }
      const source = reg.source;
      const full = this.verifiedReviewBasis(reg);
      if (!source || full === undefined) {
        this.noteUnavailableEvidence(reg);
        continue;
      }
      // Keep the original, bounded excerpts for a cross-session lesson.
      // In particular, a failure code must not expand into a raw diagnostic.
      const origins = historyReviewSources(this.store, owner, projectId, reg.intakeFilename);
      const evidence = origins.length ? source.quote : this.reviewExcerpt(full, source, DREAM_LIMITS.maxEvidenceChars);
      const additional = origins.filter(s => s.sessionId !== source.sessionId || s.ref !== source.ref || s.quote !== source.quote)
        .map((s, i) => ({ ref: 'source-' + (i + 1), text: s.quote, source: s, traceTarget: i + 1 }));
      const supporting = additional.map(({ ref, text, traceTarget }) => ({ ref, text, traceTarget }));
      const following: { ref: string; title: string; text: string; observation: MemoryReviewObservation }[] = [];
      for (const observation of observations.slice(0, 4)) {
        const text = observation.kind === 'user-correction'
          ? this.verifiedReviewEvidence(reg, observation.source)
          : await readObservedMemoryCode(this.root, observation.current);
        if (text === undefined) continue;
        following.push({
          ref: 'observation-' + (following.length + 1),
          title: observation.kind === 'user-correction' ? '用户后续明确更正' : '当前源码 ' + observation.current.path,
          text: observation.kind === 'user-correction'
            ? this.reviewExcerpt(text, observation.source, 2400)
            : text.slice(0, 2400),
          observation,
        });
      }
      await this.access(owner, projectId);
      const attempt = claimMemoryReview(this.store, reg, fingerprint, windowStart);
      if (!attempt) continue;
      summary.examined++;
      summary.verified++;
      const { next } = dreamWindow(reg.body, windowStart);
      let proposalCount: number | undefined;
      try {
        const { reply: result, supplement } = await completeWithDreamTrace(this.store, owner, complete, {
          system: DREAM_SYSTEM_PROMPT,
          prompt: buildDreamPrompt({ title: reg.title, body: reg.body, windowStart, evidence, supporting, counterevidence: entry.counterexample?.quote, impact: impact(reg), following: following.map(
            ({ ref, title, text }) => ({ ref, title, text }),
          ) }),
          signal: opts.signal,
        }, [source, ...additional.map(item => item.source)].map(origin =>
          ({ projectId, sessionId: origin.sessionId, source: origin })));
        opts.signal?.throwIfAborted();
        await this.access(owner, projectId);
        summary.called += supplement ? 2 : 1;
        summary.model = result.model || summary.model;
        let parsed: unknown;
        try {
          parsed = extractJsonPayload(result.text);
        } catch {
          summary.invalid++;
          continue;
        }
        const grounded = validateDreamProposals(parsed, { currentBody: reg.body, windowStart, evidence, following: [...supporting, ...following] });
        const eligible = grounded.filter(p => {
          const cited = following.find(s => s.ref === p.evidenceRef);
          if (!cited && observations.some(item => item.kind === 'user-correction')) return false;
          const context = cited?.text ?? supporting.find(s => s.ref === p.evidenceRef)?.text ?? evidence;
          const change = p.patch?.after ?? p.proposedText;
          return !projectPreference([p.proposedTitle, change].join(' ')) &&
            !strengthensEvidence([p.proposedTitle, change].join(' '), context) &&
            !contradictsBindings(change, context);
        });
        let proposals = eligible;
        if (eligible.length && complete.review) {
          summary.reviews = (summary.reviews ?? 0) + 1;
          const timeout = AbortSignal.timeout(45_000);
          const passed = await complete.review({
            title: reg.title, body: dreamWindow(reg.body, windowStart).text, evidence, supporting, impact: impact(reg), traceSupplement: supplement,
            counterevidence: entry.counterexample?.quote,
            following: following.map(({ ref, title, text }) => ({ ref, title, text })),
          }, eligible.map(p => ({
            title: p.proposedTitle, original: p.patch?.before, change: p.patch?.after ?? p.proposedText,
            quote: p.evidenceQuote, ref: p.evidenceRef,
          })), opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout);
          opts.signal?.throwIfAborted();
          await this.access(owner, projectId);
          proposals = eligible.filter((_, i) => passed.has(i));
        }
        if (opts.beforePublish && proposals.length) {
          // An idle review can race a user edit or a project change. Retain
          // only proposals for the exact version and evidence that were read.
          await this.sync(owner, projectId);
          const current = this.requireReg(reg.id, owner, projectId);
          const effective = current.status === 'candidate' ? current : this.projectEffective(current);
          if (!effective || current.revision !== reg.revision || current.pendingCorrection ||
              current.pendingLockedEdit || current.locked || current.missing || current.unreadable ||
              this.verifiedReviewBasis(current) === undefined ||
              this.reviewFingerprint(effective, await this.observeNoteReview(effective)) !== entry.basis)
            throw fail(409, '笔记或复核证据已变化', 'DREAM_SOURCE_DRIFT');
          await opts.beforePublish();
          opts.signal?.throwIfAborted();
        }
        if (grounded.length > proposals.length)
          summary.rejected = (summary.rejected ?? 0) + grounded.length - proposals.length;
        const explicitlyEmpty = Array.isArray((parsed as { candidates?: unknown } | null)?.candidates) &&
          (parsed as { candidates: unknown[] }).candidates.length === 0;
        if (grounded.length || explicitlyEmpty) proposalCount = 0;
        for (const proposal of proposals) {
          const observation = following.find(s => s.ref === proposal.evidenceRef)?.observation;
          if (!observation && observations.some(item => item.kind === 'user-correction')) continue;
          const selectedSource = observation?.kind === 'user-correction' ? observation.source
            : additional.find(s => s.ref === proposal.evidenceRef)?.source ?? source;
          const receipt = dreamReceipt({
            owner, projectId, noteId: reg.id, noteRevision: reg.revision,
            evidenceSha256: selectedSource.sha256, proposedText: proposal.proposedText,
            // Negative feedback invalidates the old review even when the
            // independent reviewer proposes the same minimal text edit.
            evidenceRef: impact(reg) ? entry.basis : observation && memoryContentSha(JSON.stringify(observation)),
          });
          proposalCount = (proposalCount ?? 0) + 1;
          if (liveReceipts.has(receipt)) {
            summary.duplicated++;
            continue;
          }
          const candidate: DreamCandidate = {
            id: randomUUID(), owner, projectId, noteId: reg.id, noteRevision: reg.revision, noteTitle: reg.title,
            proposedTitle: proposal.proposedTitle, proposedText: proposal.proposedText, patch: proposal.patch,
            reason: proposal.reason, evidenceQuote: proposal.evidenceQuote,
            evidenceSha256: selectedSource.sha256, source: selectedSource,
            originalSource: source, observation, reviewFingerprint: entry.basis, confidence: proposal.confidence,
            model: result.model, status: 'pending', receipt, createdAt: nowIso(),
          };
          this.store.put(DREAM_CANDIDATE_KIND, owner, candidate);
          liveReceipts.add(receipt);
          summary.candidates++;
        }
        if (proposalCount === undefined) summary.invalid++;
      } catch (error) {
        opts.signal?.throwIfAborted();
        summary.errors.push({ noteId: reg.id, message: (error as Error).message?.slice(0, 200) || '模型调用失败' });
      } finally {
        finishMemoryReview(this.store, reg, attempt, proposalCount, next);
      }
    }
    await this.rebuildReadmeIfNeeded(owner, projectId);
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
    decision: 'approved' | 'rejected' | 'reopen' | 'stage-merge',
    reason?: string,
  ): Promise<DreamCandidate> {
    return this.serialized(
      () => this.applyDreamDecision(owner, projectId, candidateId, decision, reason),
      this.memoryDir + '\0dream:' + candidateId,
    );
  }

  private async applyDreamDecision(
    owner: string,
    projectId: string,
    candidateId: string,
    decision: 'approved' | 'rejected' | 'reopen' | 'stage-merge',
    reason?: string,
  ): Promise<DreamCandidate> {
    await this.access(owner, projectId);
    const candidate = this.store.get<DreamCandidate>(DREAM_CANDIDATE_KIND, candidateId, owner);
    if (!candidate || candidate.projectId !== projectId)
      throw fail(404, '未找到离线整合候选', 'DREAM_CANDIDATE_NOT_FOUND');
    if (decision === 'reopen') {
      if (!candidate.relatedNote || candidate.status === 'pending')
        throw fail(409, '只有已处理的笔记关联提议可撤回决定', 'DREAM_CANDIDATE_NOT_REOPENABLE');
      candidate.status = 'pending';
      delete candidate.decidedAt;
      delete candidate.decisionReason;
      return this.store.put(DREAM_CANDIDATE_KIND, owner, candidate);
    }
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
    if (!candidate.relatedNote && !validDreamEdit(reg.body, candidate))
      throw fail(409, '无法核对候选修改的原文范围，请重新生成候选', 'DREAM_EDIT_UNVERIFIED');
    if (reg.pendingCorrection || reg.pendingLockedEdit || reg.missing || reg.unreadable ||
        (reg.source && this.verifiedReviewBasis(reg) === undefined))
      throw fail(409, '原始笔记或其来源发生变化，请重新核对', 'DREAM_SOURCE_DRIFT');
    const effective = this.effectiveRegs(owner, projectId).find(note => note.id === reg.id) ?? reg;
    if (candidate.reviewFingerprint) {
      const observations = await this.observeNoteReview(effective);
      if (this.reviewFingerprint(effective, observations) !== candidate.reviewFingerprint)
        throw fail(409, '复核证据在候选生成后已变化，请重新生成候选', 'DREAM_SOURCE_DRIFT');
    }
    if (candidate.relatedNote) {
      const related = this.effectiveRegs(owner, projectId).find(note => note.id === candidate.relatedNote?.id);
      if (!related || related.pendingCorrection || related.pendingLockedEdit ||
          related.revision !== candidate.relatedNote.revision || related.liveSha !== candidate.relatedNote.sha256)
        throw fail(409, '关联笔记在提议生成后已变化，请重新本地复盘', 'DREAM_SOURCE_DRIFT');
    }
    const observation = candidate.observation;
    const evidence = observation?.kind === 'code-drift'
      ? await readObservedMemoryCode(this.root, observation.current)
      : this.verifiedReviewEvidence(reg, candidate.source);
    if (
      evidence === undefined ||
      !evidence.includes(candidate.evidenceQuote) ||
      candidate.source.sha256 !== candidate.evidenceSha256
    )
      throw fail(409, '候选引用的认证来源已变化或不可核对，不能采纳', 'DREAM_SOURCE_DRIFT');

    if (decision === 'stage-merge') {
      if (!candidate.relatedNote || reg.locked)
        throw fail(409, '这份提议不能生成整合草稿', 'MEMORY_REPLACEMENT_INVALID');
      const keep = this.requireReg(candidate.relatedNote.id, owner, projectId);
      if (keep.locked) throw fail(409, '锁定笔记须先由用户解锁', 'MEMORY_LOCKED');
      const filename = 'merge-' + candidate.receipt + '.md';
      candidate.mergeDraftId = await this.createIntakeDraft(owner, projectId, filename, {
        title: keep.title, body: keep.body, category: keep.category, tags: keep.tags, source: candidate.source,
      });
      candidate.status = 'approved';
      candidate.decidedAt = nowIso();
      candidate.decisionReason = '已创建整合草稿，须核对正文及被替换的旧规则';
      return this.store.put(DREAM_CANDIDATE_KIND, owner, candidate);
    }
    // Cross-note relationships are human proposals. Acknowledging the linkage
    // preserves both original notes, their revisions, and their private source
    // scopes. Individual revisions or retirement use the normal review path.
    const view = candidate.relatedNote ? undefined : await this.review(
      owner,
      projectId,
      reg.id,
      reg.revision,
      'approved',
      reason?.trim() || `采纳离线纠错整合候选 ${candidate.id.slice(0, 8)}`,
      candidate.proposedText,
      {
        title: candidate.proposedTitle,
        ...(observation?.kind === 'user-correction' ? { source: candidate.source } : {}),
      },
    );
    candidate.status = 'approved';
    candidate.decidedAt = nowIso();
    candidate.decisionReason = reason?.slice(0, 400);
    candidate.resultingRevision = view?.revision;
    this.store.put(DREAM_CANDIDATE_KIND, owner, candidate);
    return candidate;
  }

  // ---------------------------------------------------------------- migration

  /**
   * Import one note from the superseded SQLite-only ProjectExperience store.
   * Keeps the original id as a project-scoped alias for existing references.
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
    return this.serialized(async () => {
      const { projectId } = legacy;
      await this.recoverWrites(owner, projectId);
      if (this.regs(owner, projectId).some((reg) => reg.legacyIds?.includes(legacy.id))) return false;
      const id = noteIdForScope(owner, projectId, 'legacy:' + legacy.id);
      const unconfirmed = legacy.status === 'approved' && legacy.auditStatus === 'pending';
      const status = unconfirmed ? 'candidate' : legacy.status ?? 'candidate';
      const safeId = legacy.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || id;
      const directory = '_library/' + noteIdForScope(owner, projectId, 'migrated');
      let path = directory + '/' + safeId + '.md';
      if (await this.diskDigest(path) !== null) path = directory + '/' + id + '.md';
      const timestamp = nowIso();
      const reg: FileRegistry = {
        id, owner, projectId, path, category: 'migrated', legacyIds: [legacy.id],
        title: clampChars(legacy.topic || '迁移的项目经验', MAX_TITLE_CHARS),
        body: clampChars(legacy.text || '', MAX_NOTE_CHARS),
        status, revision: legacy.revision ?? 1, reason: legacy.reason,
        source: normalizeSource(legacy.source), links: legacy.links ?? [], tags: [],
        counterTo: legacy.counterTo, locked: !!legacy.locked,
        diskSha: '', liveSha: '', baselineSha: '', baselineText: '',
        pendingCorrection: false, pendingLockedEdit: false,
        at: legacy.at ?? timestamp, updatedAt: timestamp,
      };
      this.verifyEvidence(reg, owner, false);
      const raw = serializeMemoryMarkdown(reg);
      reg.diskSha = reg.liveSha = memoryContentSha(raw);
      if (status === 'approved' || status === 'disputed') this.approveBaseline(reg, raw);
      await this.commitDecision({ ...reg, missing: true }, reg, raw, 'legacy-imported');
      if (unconfirmed)
        this.upsertAttention(reg, 'baseline-unverified', '旧版已批准笔记有待审修改，缺少可信的回滚基线', owner);
      return true;
    });
  }

  // ------------------------------------------------------------------ tools

  /** The single read-only recall tool exposed to the model. */
  private async toolPage(owner: string, projectId: string, context: IntentContext, includeHistory: boolean, failureMode: FailureHintMode | undefined, value: MemoryCursor & {
    id?: string; query?: string; directory?: boolean; topic?: string; history?: boolean;
  }) {
    const offset = value.offset ?? 0;
    await this.sync(owner, projectId);
    const active = activeIntents(this.store, owner, projectId, context);
    const all = this.effectiveRegs(owner, projectId).filter(n => meaningFor(n, active).use !== 'shadowed');
    const conflicts = conflictingRules(all);
    if (value.directory || typeof value.topic === 'string') {
      const query = value.query?.slice(0, 200);
      let page = this.topicPage(all, value.topic, offset, TOPIC_PAGE_SIZE, query);
      // Crop on a source boundary, so a group of duplicates can resume correctly.
      while (JSON.stringify(page).length > TOOL_CONTEXT_LIMITS.page) {
        const count = page.entries?.reduce((n, entry) => n + entry.sources.length, 0) ?? page.topics?.length ?? 0;
        if (count <= 1) {
          if (page.entries?.[0]) {
            page.entries[0].text = clampChars(page.entries[0].text, 80);
            page.entries[0].truncated = true;
            delete page.entries[0].sources[0].evidence;
            delete page.entries[0].symptoms;
            delete page.entries[0].related;
          }
          break;
        }
        page = this.topicPage(all, value.topic, offset, Math.floor(count / 2), query);
      }
      if ((value.version || offset) && page.version !== value.version) return staleMemoryPage();
      return memoryPage(page, page.entries?.flatMap(entry => entry.sources.map(source => source.id)));
    }
    const query = value.query?.slice(0, 200) ?? '';
    const id = value.id?.trim();
    const trials = searchProjectMemoryTrials(this.store, owner, projectId, query, id,
      [...all, ...[...active.values()].map(rule => ({ id: '', title: rule.title }))], Number.MAX_SAFE_INTEGER);
    const provisional = this.provisionalSearch(owner, projectId, query, id, Number.MAX_SAFE_INTEGER, active);
    const extra: MemoryRow[] = [
      ...provisional.map(note => ({ bucket: 'provisional' as const, note })),
      ...trials.map(note => ({ bucket: 'trials' as const, note: {
        ...note, memoryKind: 'hypothesis' as const, scope: 'project' as const, use: 'verify' as const,
      } })),
    ];
    if (id) {
      const found = all.find(n => n.id === id || n.legacyIds?.includes(id));
      if (found && this.unverifiedDependency(found) && (!includeHistory || value.history !== true)) {
        if (value.version || offset) return staleMemoryPage();
        return memoryPage({ memories: this.dependencyNotice(found),
          message: includeHistory
            ? '追溯旧版本请传 id 和 history=true。旧值不适用于当前任务。'
            : '当前核对只采用 codePaths 的现行内容，勿从工作稿恢复旧值。' }, [found.id]);
      }
      const row: MemoryRow | undefined = found ? { bucket: 'memories', note: { ...this.toView(found, all), ...this.readMeaning(found, conflicts),
        ...(this.unverifiedDependency(found) && { dependencyChanged: true }) } } : extra[0];
      if (row) return detailMemoryPage(row, value);
    } else {
      const hints = modelFailureHints(this.store, owner, projectId, query, context.prompt, failureMode, context.sessionId).map(h =>
        ({ ...h, memoryKind: 'history', scope: 'project', use: 'verify' }));
      const key = memoryRuleKey(query);
      const intents = [...active.values()].filter(rule => key && (memoryRuleKey(rule.title) === key ||
        [rule.title, rule.text].some(field => field.toLowerCase().includes(key) || key.includes(field.toLowerCase())))).slice(0, 2);
      const additions = { ...(intents.length && { intents }), ...(hints.length && { hints }) };
      const ranked = rankProjectMemory(all, query, ...this.rankingContext(all, conflicts))
        .filter(note => conflicts.has(memoryRuleKey(note.title)) || !this.methodScope?.paused?.(note.id, note.revision));
      const total = ranked.length + extra.length;
      if (total) {
        // Keep verified rules first and reserve space for tentative matches on the first page.
        const early = [...extra.slice(0, Math.min(provisional.length, 3)), ...extra.slice(provisional.length, provisional.length + 2)];
        const split = Math.min(ranked.length, PROJECT_MEMORY_RECALL_LIMIT - early.length);
        const order = [...ranked.slice(0, split), ...early, ...ranked.slice(split), ...extra.filter(row => !early.includes(row))];
        const rows = order.slice(offset, offset + PROJECT_MEMORY_RECALL_LIMIT).map((reg): MemoryRow => {
          if ('bucket' in reg) return reg;
          if (this.unverifiedDependency(reg))
            return { bucket: 'memories', note: { ...this.dependencyNotice(reg), dependencyChanged: true } };
          return { bucket: 'memories', note: { ...reg, ...this.readMeaning(reg, conflicts), text: reg.body, codePaths: memoryCodePaths(reg.extraFrontmatter?.codePaths), reviewObservations: this.observationsFor(reg),
            rankingFeedback: this.rankingFeedback(reg) } };
        });
        const version = memoryVersion([query, ranked.map(n => this.readVersion(n, conflicts)), extra, additions]);
        const page = searchMemoryPage(rows, query, value, version, total, additions);
        if (!offset && hints.length && !JSON.parse(page.text).restart) page.ids.push(...hints.map(h => h.id));
        return page;
      }
      if (!value.version && !offset && (intents.length || hints.length))
        return memoryPage({ memories: [], ...additions }, hints.map(h => h.id));
    }
    if (value.version || offset) return staleMemoryPage();
    return memoryPage({ memories: [], message: '没有找到匹配记忆。可用 directory=true 浏览项目专题。' });
  }

  tools(owner: string, projectId: string, sessionId: string, onRecall?: (ids: string[], access: MemoryAccess, text: string, callId: string) => void, turn?: string | (() => string), includeHistory = false, failureMode?: FailureHintMode, prompt?: string): AgentTool[] {
    // Only retain digests for four previews in this turn. Reauthorize and
    // regenerate every page before comparison. An immediate retry replays it.
    const previews = new Set<string>();
    const search: AgentTool = {
      name: 'project_memory',
      label: '检索项目记忆与读取项目经验',
      description:
        '项目记忆有效索引。memory/ 文件是工作稿。query 查关键词，directory 查目录，topic 可配 query，id 查原文与证据。工作稿待确认，pending 返回上次批准版。核对适用和失效条件。intent 意图，fact 依赖当前版本，history 历史，hypothesis 假设。verify 需核验，resolve 先解冲突，hints 仅供排查。续页保留条件与 version，offset=nextOffset 至 null。',
      parameters: Type.Object({
        query: Type.Optional(Type.String({ maxLength: 200 })),
        id: Type.Optional(Type.String({ minLength: 1, pattern: '\\S' })),
        directory: Type.Optional(Type.Boolean()),
        ...(includeHistory && { history: Type.Optional(Type.Boolean({ description: '仅按 id 追溯旧版时使用，含续页。' })) }),
        topic: Type.Optional(Type.String({ maxLength: 80 })),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
        version: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        metadata: Type.Optional(Type.Boolean()),
      }, {
        additionalProperties: false,
        if: { required: ['offset'], properties: { offset: { minimum: 1 } } },
        then: { required: ['version'] },
        dependencies: {
          id: { properties: { topic: false, directory: { const: false } } },
          ...(includeHistory && { history: { if: { properties: { history: { const: true } } }, then: { required: ['id'] } } }),
        },
      }),
      execute: async (callId, raw) => {
        const turnId = typeof turn === 'function' ? turn() : turn;
        const page = await this.toolPage(owner, projectId, { sessionId, turnId, prompt }, includeHistory, failureMode, raw ?? {});
        const cursor = raw as MemoryCursor & { id?: string };
        const preview = turnId && !cursor?.id && !cursor?.offset && !cursor?.version && page.text.length > 420
          ? memoryContentSha(JSON.stringify([raw, page.text])) : undefined;
        const repeated = preview && previews.delete(preview);
        if (preview && !repeated) {
          if (previews.size >= 4) previews.delete(previews.values().next().value!);
          previews.add(preview);
        }
        if (repeated) return {
          content: [{ type: 'text' as const, text: JSON.stringify({ dataOnly: true, grantsPermissions: false,
            unchanged: true, message: '本轮同一查询结果未变。按 id 查详情，重看请再查询一次。' }) }],
          details: { dataOnly: true, grantsPermissions: false },
        };
        if (page.ids.length) onRecall?.(page.ids, page.complete ? 'read' : 'search', page.text, callId);
        return { content: [{ type: 'text' as const, text: page.text }],
          details: { dataOnly: true, grantsPermissions: false } };
      },
    };
    return [search];
  }
}

/** Reconcile every project root for the global idle timer (best effort). */
export async function reconcileAllProjectMemory(store: Store): Promise<void> {
  const projects = new ProjectService(store, dirname(store.db.location() ?? ''));
  const rows = store.db
    .prepare(`SELECT owner, data FROM records WHERE kind='project'`)
    .all() as { owner: string; data: string }[];
  for (const row of rows) {
    try {
      const project = JSON.parse(row.data) as { id?: string; root?: string; status?: string; access?: string };
      if (!project.id || !project.root || project.status === 'archived' || (project.access && project.access !== 'write')) continue;
      await projects.requireAccess(project.id, row.owner, true, project.root);
      const service = new ProjectMemoryFiles(store, project.root);
      await service.refreshProjectCopy(row.owner, project.id);
      await service.refreshCodeReview(row.owner, project.id);
      await projects.requireAccess(project.id, row.owner, true, project.root);
      await new ProjectMemoryTrials(store, service).publishPending(row.owner, project.id);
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
  const projects = new ProjectService(store, dirname(store.db.location() ?? ''));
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
      const project = await projects.requireAccess(legacy.projectId, row.owner, true);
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
  const imported = store.list<FileRegistry>(REG_KIND);
  const currentId = (owner: string, projectId: string, oldId: string) => imported.find(
    (reg) => reg.owner === owner && reg.projectId === projectId &&
      (reg.id === oldId || reg.legacyIds?.includes(oldId)),
  )?.id;
  const historyRows = store.db
    .prepare("SELECT owner, data FROM records WHERE kind='project-experience-history'")
    .all() as { owner: string; data: string }[];
  for (const row of historyRows) {
    try {
      const old = JSON.parse(row.data) as {
        id: string; projectId: string; noteId: string; revision: number; at: string; status: MemoryStatus;
        topic: string; text: string; reason?: string; correctedBy?: 'agent'; auditStatus?: AuditStatus;
      };
      const noteId = currentId(row.owner, old.projectId, old.noteId);
      if (!noteId) continue;
      const id = `legacy:${noteId}:${old.revision}`;
      if (store.get(HIST_KIND, id, row.owner)) continue;
      await projects.requireAccess(old.projectId, row.owner, true);
      store.put(HIST_KIND, row.owner, {
        ...old, id, noteId, owner: row.owner, note: { topic: old.topic, text: old.text },
      } satisfies HistoryRecord);
    } catch {
      // Skip malformed legacy history without overwriting a usable note.
    }
  }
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
      await projects.requireAccess(audit.projectId, row.owner, true);
      const noteId = currentId(row.owner, audit.projectId, audit.noteId) ?? audit.noteId;
      store.put(AUDIT_KIND, row.owner, { ...audit, noteId });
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
      await projects.requireAccess(att.projectId, row.owner, true);
      const noteId = currentId(row.owner, att.projectId, att.noteId) ?? att.noteId;
      store.put(ATT_KIND, row.owner, { ...att, noteId, status: 'open' });
      attention++;
    } catch {
      // ignore malformed attention rows
    }
  }
  return { notes, skipped, audits, attention };
}
