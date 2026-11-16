import { createHash } from 'node:crypto';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type {
  SubagentDispositionArtifact,
  SubagentDispositionRead,
  SubagentDispositionScope,
} from '../../packages/shared/subagent-disposition.ts';
import { subagentDispositionAttemptId } from './subagent-disposition.ts';
import { SUBAGENT_INTAKE_LIMITS } from './subagent-intake.ts';
import {
  validSubagentReassessment,
  type SubagentDispositionReassessment,
} from './subagent-disposition-reassessment.ts';
import {
  validSubagentReadinessReassessment,
  type SubagentDispositionReadiness,
} from './subagent-disposition-readiness.ts';

export interface SubagentDispositionWorkScope {
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  goalId: string;
  contractHash: string;
  mainSourceSha256: string;
}

/** Host observations only. This selector does not authenticate tasks, Trace,
 * permissions, source contracts, locks or effects; the host must check them. */
export interface SubagentDispositionWorkCandidate extends SubagentDispositionArtifact {
  scope: SubagentDispositionWorkScope;
  /** Original durable source ledger, independent of the current Main request. */
  ledgerScope?: SubagentDispositionScope;
  status: SubAgentTask['status'];
  hostEligible: boolean;
  sourceOnlyObserved: boolean;
  active: boolean;
  locked: boolean;
  intakeText: string;
  intakeKey: string;
  intakePage: { view: 'diff' | 'after'; contentStatus: 'text'; text: string };
  expectedLatestDispositionReceiptRef: string | null;
  /** Only a fresh host comparison of the original changed paths may populate this. */
  reassessment?: SubagentDispositionReassessment;
  readinessReassessment?: Readonly<SubagentDispositionReadiness>;
}

export interface SelectedSubagentDispositionWork {
  version: 'subagent-disposition-work-v1';
  scope: Readonly<SubagentDispositionWorkScope>;
  candidate: Readonly<SubagentDispositionWorkCandidate>;
  attemptId: string;
  /** Current Main run + immutable ledger attempt. Main edits/intake refreshes
   * cannot grant a second forced decision within the same Main run. */
  attemptKey: string;
  /** Persistent evidence identity; unlike the first-decision key this excludes Run/time. */
  workKey?: string;
  grantsAcceptance: false;
  grantsPermissions: false;
}

export interface SubagentDispositionWorkInput {
  scope: SubagentDispositionWorkScope;
  candidates: readonly SubagentDispositionWorkCandidate[];
  /** Already authenticated with the durable ledger's read(), never model data.
   * Missing or ambiguous reads are unknown, not an empty attempt. */
  dispositions: readonly SubagentDispositionRead[];
  /** Updated by the host only after a real tool call, never by selection. */
  selectedAttemptKeys: ReadonlySet<string>;
}

export interface SubagentDispositionWorkRequestState {
  selected?: SelectedSubagentDispositionWork;
  scope: SubagentDispositionWorkScope;
  conversationMode: 'goal' | 'plan' | 'progressReport';
  needsPlanRefresh: boolean;
  progressReport?: boolean;
  selectedAttemptKeys?: ReadonlySet<string>;
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const hex = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const id = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 256 &&
  !/[\u0000-\u001f\u007f]/u.test(value);
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const scopeKeys = [
  'ownerId',
  'projectId',
  'sessionId',
  'runId',
  'goalId',
  'contractHash',
  'mainSourceSha256',
] as const;

function validScope(scope: unknown): scope is SubagentDispositionWorkScope {
  return (
    object(scope) &&
    ['ownerId', 'projectId', 'sessionId', 'runId', 'goalId'].every((key) => id(scope[key])) &&
    hex(scope.contractHash) &&
    hex(scope.mainSourceSha256)
  );
}

function sameScope(a: SubagentDispositionWorkScope, b: SubagentDispositionWorkScope) {
  return validScope(a) && validScope(b) && scopeKeys.every((key) => a[key] === b[key]);
}

function attempt(scope: SubagentDispositionWorkScope, artifact: SubagentDispositionArtifact) {
  const attemptId = subagentDispositionAttemptId(
    candidateLedgerScope(scope, artifact),
    {
      taskId: artifact.taskId,
      taskSha256: artifact.taskSha256,
      privateSourceSha256: artifact.privateSourceSha256,
    },
  );
  const candidate = artifact as SubagentDispositionWorkCandidate;
  const reassessment = candidate.reassessment ?? candidate.readinessReassessment;
  return {
    attemptId,
    ...(reassessment ? { workKey: reassessment.workKey } : {}),
    attemptKey:
      reassessment?.workKey ??
      sha(
        JSON.stringify({ version: 'subagent-disposition-work-v1', runId: scope.runId, attemptId }),
      ),
  };
}
function candidateLedgerScope(scope: SubagentDispositionWorkScope, artifact: SubagentDispositionArtifact) {
  return (artifact as SubagentDispositionWorkCandidate).ledgerScope ?? {
      ownerId: scope.ownerId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      goalId: scope.goalId,
      contractHash: scope.contractHash,
  };
}

function eligible(
  candidate: SubagentDispositionWorkCandidate,
  scope: SubagentDispositionWorkScope,
) {
  if (
    !object(candidate) ||
    !sameScope(candidate.scope, scope) ||
    candidate.ledgerScope && (!hex(candidate.ledgerScope.contractHash) ||
      ['ownerId', 'projectId', 'sessionId', 'goalId'].some(k =>
        candidate.ledgerScope![k as keyof SubagentDispositionScope] !== scope[k as keyof SubagentDispositionWorkScope])) ||
    !id(candidate.taskId) ||
    !hex(candidate.taskSha256) ||
    !hex(candidate.privateSourceSha256) ||
    !hex(candidate.intakeKey) ||
    !['reported', 'verified', 'interrupted'].includes(candidate.status) ||
    candidate.hostEligible !== true ||
    candidate.sourceOnlyObserved !== true ||
    candidate.active !== false ||
    candidate.locked !== false ||
    (candidate.reassessment && candidate.readinessReassessment) ||
    (candidate.reassessment || candidate.readinessReassessment
      ? candidate.expectedLatestDispositionReceiptRef !==
        (candidate.reassessment ?? candidate.readinessReassessment)!.priorReceiptRef
      : candidate.expectedLatestDispositionReceiptRef !== null) ||
    typeof candidate.intakeText !== 'string' ||
    Buffer.byteLength(candidate.intakeText, 'utf8') > SUBAGENT_INTAKE_LIMITS.textBytes ||
    !object(candidate.intakePage) ||
    !['diff', 'after'].includes(candidate.intakePage.view) ||
    candidate.intakePage.contentStatus !== 'text' ||
    typeof candidate.intakePage.text !== 'string' ||
    !candidate.intakePage.text.trim()
  )
    return false;

  const intake: unknown = JSON.parse(candidate.intakeText);
  if (
    !object(intake) ||
    intake.version !== 'subagent-intake-v1' ||
    intake.currentMainSha256 !== scope.mainSourceSha256 ||
    !Array.isArray(intake.tasks)
  )
    return false;
  const tasks = intake.tasks.filter((task) => object(task) && task.taskId === candidate.taskId);
  if (tasks.length !== 1) return false;
  const task = tasks[0] as Record<string, unknown>;
  const page = task.page;
  return (
    task.key === candidate.intakeKey &&
    task.privateSha256 === candidate.privateSourceSha256 &&
    task.taskStatus === candidate.status &&
    Number.isSafeInteger(task.totalFiles) &&
    (task.totalFiles as number) > 0 &&
    hex(task.manifestRef) &&
    object(page) &&
    page.view === candidate.intakePage.view &&
    page.contentStatus === 'text' &&
    page.text === candidate.intakePage.text &&
    hex(page.ref) &&
    hex(page.sha256) &&
    page.textSha256 === sha(candidate.intakePage.text) &&
    Number.isSafeInteger(page.offset) &&
    (page.offset as number) >= 0 &&
    Number.isSafeInteger(page.end) &&
    page.end === (page.offset as number) + candidate.intakePage.text.length &&
    Number.isSafeInteger(page.totalChars) &&
    (page.end as number) <= (page.totalChars as number)
  );
}

/** Select at most one existing source attempt. No calls, state writes, attempt
 * marking, worker actions, progress counters or acceptance take place here. */
export function selectSubagentDispositionWork(
  input: SubagentDispositionWorkInput,
): SelectedSubagentDispositionWork | undefined {
  try {
    if (
      !input ||
      !validScope(input.scope) ||
      !Array.isArray(input.candidates) ||
      !Array.isArray(input.dispositions) ||
      typeof input.selectedAttemptKeys?.has !== 'function'
    )
      return undefined;
    for (const candidate of input.candidates) {
      if (!eligible(candidate, input.scope)) continue;
      const identity = attempt(input.scope, candidate);
      if (input.selectedAttemptKeys.has(identity.attemptKey)) continue;
      const states = input.dispositions.filter((state) => state?.attemptId === identity.attemptId);
      if (states.length !== 1) continue;
      const state = states[0];
      const artifact = {
        taskId: candidate.taskId,
        taskSha256: candidate.taskSha256,
        privateSourceSha256: candidate.privateSourceSha256,
      };
      const evidenceValid = candidate.readinessReassessment
        ? validSubagentReadinessReassessment(
            candidate.readinessReassessment,
            state,
            { ...candidateLedgerScope(input.scope, candidate), runId: input.scope.runId },
            artifact,
          )
        : candidate.reassessment
          ? validSubagentReassessment(candidate.reassessment, state, candidateLedgerScope(input.scope, candidate), artifact)
          : state.head === null && state.receipt === null;
      if (
        !evidenceValid ||
        state.closed !== false ||
        state.coverage !== 'source-delivery-decision-only' ||
        state.cloudArtifacts !== 'not-assessed' ||
        state.runtimeAcceptance !== 'not-assessed' ||
        state.grantsAcceptance !== false ||
        state.grantsPermissions !== false
      )
        continue;
      const scope = Object.freeze({ ...input.scope });
      return Object.freeze({
        version: 'subagent-disposition-work-v1',
        scope,
        candidate: Object.freeze({
          ...candidate,
          scope,
          ...(candidate.ledgerScope ? { ledgerScope: Object.freeze({ ...candidate.ledgerScope }) } : {}),
          intakePage: Object.freeze({ ...candidate.intakePage }),
        }),
        ...identity,
        grantsAcceptance: false,
        grantsPermissions: false,
      });
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function intakeOnWire(messages: unknown, text: string) {
  // System sections may encode the complete intake as one JSON string value.
  // Match that exact whole value as well as literal text, never just its page.
  const quoted = JSON.stringify(text);
  const contains = (value: string) => value.includes(text) || value.includes(quoted);
  return (
    Array.isArray(messages) &&
    messages.some((message) => {
      if (!object(message) || !['system', 'developer'].includes(String(message.role))) return false;
      if (typeof message.content === 'string') return contains(message.content);
      return (
        Array.isArray(message.content) &&
        message.content.some(
          (part) =>
            object(part) &&
            part.type === 'text' &&
            typeof part.text === 'string' &&
            contains(part.text),
        )
      );
    })
  );
}

/** Wire projection for an explicitly selected host work unit. Only an already
 * declared tool is selected. Its schema, four decisions and all message bytes
 * remain unchanged; this helper never executes or grants the tool. */
export function dispositionWorkRequestPayload(
  payload: unknown,
  state: SubagentDispositionWorkRequestState,
): Record<string, unknown> | undefined {
  try {
    const selected = state?.selected;
    if (
      !selected ||
      selected.version !== 'subagent-disposition-work-v1' ||
      selected.grantsAcceptance !== false ||
      selected.grantsPermissions !== false ||
      state.conversationMode !== 'goal' ||
      state.needsPlanRefresh !== false ||
      state.progressReport === true ||
      !sameScope(selected.scope, state.scope) ||
      !eligible(selected.candidate, state.scope) ||
      !object(payload)
    )
      return undefined;
    const identity = attempt(state.scope, selected.candidate);
    if (
      identity.attemptId !== selected.attemptId ||
      identity.attemptKey !== selected.attemptKey ||
      state.selectedAttemptKeys?.has(identity.attemptKey)
    )
      return undefined;
    const tools = payload.tools;
    if (!Array.isArray(tools)) return undefined;
    const declarations = tools.filter(
      (tool) =>
        object(tool) &&
        tool.type === 'function' &&
        object(tool.function) &&
        tool.function.name === 'record_subagent_disposition',
    );
    if (declarations.length !== 1) return undefined;
    const tool = declarations[0] as Record<string, unknown>;
    const fn = tool.function as Record<string, unknown>;
    if (
      tool.enabled === false ||
      tool.disabled === true ||
      fn.enabled === false ||
      fn.disabled === true ||
      !intakeOnWire(payload.messages, selected.candidate.intakeText)
    )
      return undefined;
    const choice = payload.tool_choice;
    if (
      choice !== undefined &&
      choice !== 'auto' &&
      choice !== 'required' &&
      !(
        object(choice) &&
        choice.type === 'function' &&
        object(choice.function) &&
        choice.function.name === 'record_subagent_disposition'
      )
    )
      return undefined;
    const { max_completion_tokens: _alternativeLimit, ...rest } = payload;
    return {
      ...rest,
      tool_choice: { type: 'function', function: { name: 'record_subagent_disposition' } },
      reasoning_effort: 'none',
      thinking: { type: 'disabled' },
      parallel_tool_calls: false,
      max_tokens: 8192,
    };
  } catch {
    return undefined;
  }
}
