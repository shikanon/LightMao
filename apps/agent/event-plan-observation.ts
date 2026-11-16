import type { AgentGoal, AgentPlan, GoalEvidence, Run, ToolDetail } from '../../packages/shared/types.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { EventPlanPacket } from '../../packages/shared/event-plan.ts';
import { eventObservationReceiptSchema } from '../../packages/shared/event-plan.ts';
import { pairedEventEvidenceSchema, eventPacketPlanAddress, type PairedEventEvidence } from './paired-event-evidence.ts';
import { archivedToolPageText, type ToolContextArchive } from './tool-context.ts';
import { goalDigest } from './long-horizon.ts';
import { planStepDefinitionHash, structuredPlanInput, validPlanCompletion } from './structured-plan.ts';

type Scope = { ownerId: string; projectId: string; sessionId: string; goalId: string; sourceVersion: string };
export const eventReadClaimKey = (goal: AgentGoal, sourceVersion: string, inventorySha256: string) =>
  goalDigest([goal.id, goal.contractHash, sourceVersion, goal.runtime?.environmentVersion,
    'event-result-read', inventorySha256]);
type ArchiveStore = Pick<Store, 'get' | 'list'>;
type SavedCall = { arguments: Record<string, unknown>; isError: boolean;
  result: { content: { type: string; text?: string }[]; details: Record<string, unknown> } };
const textOf = (result: SavedCall['result']) =>
  result.content.filter(p => p.type === 'text').map(p => p.text || '').join('\n');
export const eventPacketReadArgs = (p: EventPlanPacket) => ({
  playtestId: p.playtestId, captureKind: 'audiovisual' as const,
  videoClipId: p.videoClipId, eventEvidence: p.eventEvidence,
});
const fail = (message: string): never => { throw Object.assign(Error(message), { statusCode: 409 }); };

/** Authenticate original scope and raw payload, never the stored summary. */
function savedCalls(store: ArchiveStore, scope: Scope) {
  const runs = new Set(store.list<Run>('run', scope.ownerId).filter(r => r.goalId === scope.goalId &&
    r.projectId === scope.projectId && r.sessionId === scope.sessionId).map(r => r.id));
  return store.list<ToolDetail>('tool-detail', scope.ownerId).flatMap(detail => {
    if (!runs.has(detail.runId) || detail.ownerId !== scope.ownerId ||
      detail.projectId !== scope.projectId || detail.sessionId !== scope.sessionId ||
      detail.id !== goalDigest(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`) ||
      detail.state !== 'completed' || detail.isError || !Number.isFinite(Date.parse(detail.at))) return [];
    const payload = store.get<{ text: string }>('tool-payload', detail.id, scope.ownerId);
    if (!payload || goalDigest(payload.text) !== detail.sha256) return [];
    try {
      const call = JSON.parse(payload.text) as SavedCall;
      return call.isError === false && call.result && Array.isArray(call.result.content)
        ? [{ detail, call }] : [];
    } catch { return []; }
  });
}

/** Same-goal authenticated packet archives. A mapped packet still has no
 * semantic match result; correspondence and onset are deliberately unknown. */
export function savedEventPackets(store: ArchiveStore, scope: Scope) {
  return savedCalls(store, scope).flatMap(({ detail, call }) => {
    if (detail.name !== 'inspect_playtest_capture') return [];
    try {
      const parsed = pairedEventEvidenceSchema.safeParse(JSON.parse(textOf(call.result)));
      if (!parsed.success || parsed.data.status !== 'mapped' ||
        parsed.data.parent.sourceSha256 !== scope.sourceVersion) return [];
      const packet = parsed.data, address = eventPacketPlanAddress(packet)!;
      if (goalDigest(call.arguments) !== goalDigest(eventPacketReadArgs(address.target.eventPacket))) return [];
      return [{ detail, packet, address }];
    } catch { return []; }
  });
}

/** Check native read result bytes against the original page. Range metadata
 * alone, summaries and a nested archive read cannot manufacture delivery. */
export function eventPacketDelivery(store: ArchiveStore, archive: Pick<ToolContextArchive, 'read'>,
  scope: Scope, inventorySha256: string) {
  const calls = savedCalls(store, scope);
  for (const original of savedEventPackets(store, scope).filter(p => p.packet.inventorySha256 === inventorySha256)) {
    const ranges: [number, number][] = [];
    const whole = archive.read(scope.ownerId, scope.projectId, original.detail.id, { view: 'result', limit: 1 });
    for (const { detail, call } of calls) {
      if (detail.name !== 'read_tool_result' || call.arguments.ref !== original.detail.id ||
        call.arguments.query !== undefined || !['result', 'archive', undefined].includes(call.arguments.view as any)) continue;
      try {
        const view = (call.arguments.view ?? 'result') as 'result' | 'archive';
        const page = archive.read(scope.ownerId, scope.projectId, original.detail.id, {
          view, offset: call.arguments.offset as number | undefined, limit: call.arguments.limit as number | undefined,
        });
        const inspection = call.result.details?.inspection as Record<string, unknown> | undefined;
        if (textOf(call.result) !== archivedToolPageText(page, call.arguments.limit) ||
          inspection?.origin !== 'tool-archive' || inspection.archiveRef !== original.detail.id ||
          inspection.path !== `archive/${original.detail.id}${view === 'result' ? '/result' : ''}` ||
          inspection.fileSha256 !== page.textSha256 || inspection.offset !== page.offset ||
          inspection.end !== page.offset + page.text.length || inspection.totalChars !== page.totalChars ||
          Date.parse(detail.at) < Date.parse(original.detail.at)) continue;
        // Full result text is the required original observation body. Raw
        // archive JSON escaping is not the same coordinate space.
        if (view === 'result') ranges.push([page.offset, page.offset + page.text.length]);
      } catch { /* Changed, malformed or foreign original pages stay unavailable. */ }
    }
    let end = 0;
    for (const [a, b] of ranges.sort((a, b) => a[0] - b[0])) {
      if (a > end) break;
      end = Math.max(end, b);
    }
    if (end === whole.totalChars && end > 0)
      return { ...original, resultSha256: whole.textSha256, deliveredChars: end };
  }
}

export async function verifyEventWorkflowEvidence(host: {
  store: ArchiveStore; archive: Pick<ToolContextArchive, 'read'>; scope: Scope;
  phaseOnly: boolean;
  /** Installed local reader must recheck current source, reference, both
   * original jobs and sealed parent bytes before/after GET. */
  readOriginal: (args: ReturnType<typeof eventPacketReadArgs>) => Promise<unknown>;
  assertCurrent: () => void;
  producedAfterAmendment: (at: string | undefined) => void;
}, ref: string): Promise<GoalEvidence> {
  if (!host.phaseOnly) fail('局部四侧原页仅用于观察交付校准，不能作为完整游戏、事件对应或同步完成证据');
  host.assertCurrent();
  const delivery = eventPacketDelivery(host.store, host.archive, host.scope, ref) ||
    fail('四侧原观察、未知和映射页尚未完整回读，摘要或包 SHA 不能替代原页');
  host.producedAfterAmendment(delivery.detail.at);
  const baseline = goalDigest(delivery);
  const original = pairedEventEvidenceSchema.parse(await host.readOriginal(eventPacketReadArgs(delivery.address.target.eventPacket)));
  if (original.status !== 'mapped' || original.inventorySha256 !== ref ||
    goalDigest(original) !== goalDigest(delivery.packet))
    fail('四侧原任务未知、坐标不可用或原包已变化，请保留未完成并回读原任务，不补提');
  host.assertCurrent();
  const after = eventPacketDelivery(host.store, host.archive, host.scope, ref);
  if (!after || goalDigest(after) !== baseline) fail('四侧校准期间原包或已交付页变化');
  const body = {
    scope: 'local-event-original-pages' as const, packet: delivery.address.target.eventPacket,
    referenceId: original.reference.id, referenceVersion: original.reference.sourceSha256,
    sourceVersion: original.parent.sourceSha256, archiveRef: delivery.detail.id,
    resultSha256: delivery.resultSha256, deliveredChars: delivery.deliveredChars,
    eventIdentity: 'unknown' as const, onsetAccuracy: 'unknown' as const,
    clockAlignment: 'unverified' as const, semanticSynchronization: 'unverified' as const,
    acceptance: false as const, progressGranted: false as const, wholeGameVerified: false as const,
  };
  return { kind: 'event-observation', ref, sha256: ref, sourceVersion: host.scope.sourceVersion,
    summary: '四侧原描述、未知、归一化及全部映射页已交付并重新核对；不证明对应、起点或同步',
    eventObservation: eventObservationReceiptSchema.parse({ ...body, receiptSha256: goalDigest(body) }) };
}

export function pendingEventPlanObservations(store: ArchiveStore, archive: Pick<ToolContextArchive, 'read'>,
  ownerId: string, goal: AgentGoal, plan: AgentPlan | undefined): ReadonlySet<string> {
  if (goal.status !== 'active' || !goal.runtime?.sourceVersion || !goal.currentRunId ||
    !plan?.steps.some(s => s.action === 'observe' && s.status === 'in_progress')) return new Set();
  const used = new Set(plan?.steps.filter(s => s.status === 'completed' && validPlanCompletion(s))
    .flatMap(s => s.completion?.evidence.filter(e => e.kind === 'event-observation').map(e => e.ref) || []) || []);
  const scope = { ownerId, projectId: goal.projectId, sessionId: goal.sessionId, goalId: goal.id,
    sourceVersion: goal.runtime.sourceVersion };
  return new Set(plan.steps.filter(s => s.action === 'observe' && s.status === 'in_progress' &&
    s.target?.sourceVersion === scope.sourceVersion).flatMap(s =>
    s.expectedEvidence?.filter(e => e.kind === 'event-observation' && !!e.ref &&
      !used.has(e.ref) && !!eventPacketDelivery(store, archive, scope, e.ref)).map(e => e.ref!) || []));
}

export function eventPlanCalibrationProposal(raw: unknown, previous: AgentPlan | undefined,
  goal: AgentGoal, observed: ReadonlySet<string>) {
  const input = structuredPlanInput.safeParse(raw && typeof raw === 'object'
    ? { objective: goal.objective, ...raw } : raw);
  if (!input.success || !previous || input.data.objective !== goal.objective ||
    input.data.steps.length !== previous.steps.length) return false;
  let changed = false;
  for (const step of input.data.steps) {
    const old = previous.steps.find(s => s.id === step.id);
    if (!old || planStepDefinitionHash(old) !== planStepDefinitionHash(step)) return false;
    if (old.status === step.status) continue;
    if (step.action !== 'observe' || step.status !== 'completed' || old.status !== 'in_progress' ||
      !step.expectedEvidence?.every(e => e.kind === 'event-observation' && !!e.ref && observed.has(e.ref))) return false;
    changed = true;
  }
  return changed;
}

/** Admit one fresh original observation into a stalled plan without changing
 * prior work. This is a read candidate, not loop reset, progress or acceptance.
 * Rewording an existing step and already-claimed originals remain blocked. */
export function eventPlanObservationProposal(store: ArchiveStore, ownerId: string, raw: unknown,
  previous: AgentPlan | undefined, goal: AgentGoal) {
  if (!previous || !goal.runtime?.sourceVersion) return false;
  const input = structuredPlanInput.safeParse(raw && typeof raw === 'object'
    ? { objective: goal.objective, ...raw } : raw);
  if (!input.success || input.data.objective !== goal.objective ||
    input.data.steps.length !== previous.steps.length + 1) return false;
  if (previous.steps.some(old => !input.data.steps.some(s => s.id === old.id &&
    s.status === old.status && planStepDefinitionHash(s) === planStepDefinitionHash(old)))) return false;
  const added = input.data.steps.filter(s => !previous.steps.some(old => old.id === s.id));
  if (added.length !== 1 || added[0].action !== 'observe' || added[0].status !== 'in_progress') return false;
  const sourceVersion = goal.runtime.sourceVersion;
  const originals = savedEventPackets(store, { ownerId, projectId: goal.projectId,
    sessionId: goal.sessionId, goalId: goal.id, sourceVersion });
  return originals.some(p => goalDigest(p.address.target) === goalDigest(added[0].target) &&
    !store.get('goal-execution-focus', eventReadClaimKey(goal, sourceVersion, p.packet.inventorySha256), ownerId));
}
