import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type {
  GameContractReviewContext, GameContractReviewOutcome, snapshotGameContractReviewEvidence,
} from './game-contract-review.ts';
import {
  gameContractSourceRegistry, parseGameContractReviewReply, type GameContractDecision,
} from './game-contract-review-protocol.ts';

const protocol = 'lightmao-game-contract-review-v1';
const requestKind = 'game-contract-review-request';
const responseKind = 'game-contract-review-response';
const resultKind = 'game-contract-review-result';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return '{' + Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  return JSON.stringify(value);
}
const hash = (value: unknown) => digest(canonical(value));
type Snapshot = ReturnType<typeof snapshotGameContractReviewEvidence>;
type Row = Record<string, any> & { id: string; sha256: string };
type Context = Pick<GameContractReviewContext,
  'owner' | 'projectId' | 'sessionId' | 'engine' | 'goal' | 'contract' | 'selectedReferenceIds'>;

export interface GameContractCorrectionReceipt {
  protocol: 'game-contract-correction-v1';
  currentReviewId: string;
  currentRequestSha256: string;
  currentInputSha256: string;
  priorReviewId: string;
  priorRequestSha256: string;
  priorResponseSha256: string;
  priorResultSha256: string;
  priorInputSha256: string;
  contractSha256: string;
  decision: GameContractDecision;
  coverage: 'unchanged-prior-rejection-only';
  /** This later host-recorded initial model plan has not been domain-reviewed. */
  unreviewedAdvisoryPlan?: {
    outlineSha256: string;
    priorAnchorsSha256: string;
    currentAnchorsSha256: string;
  };
  grantsImplementation: false;
  grantsAcceptance: false;
}

function same(left: unknown, right: unknown) {
  if (canonical(left) !== canonical(right)) throw Error('correction binding differs');
}
function includesUnchanged(old: readonly unknown[], current: readonly unknown[]) {
  if (!old.every(row => current.some(now => canonical(now) === canonical(row))))
    throw Error('previous observation changed or disappeared');
}

/** A failed new review cannot erase an unchanged, authenticated correction
 * obligation. This reads existing records only and never upgrades a failed
 * review, buys a retry, grants dispatch or attests the new evidence. */
export function findPreviousGameContractCorrection(
  store: Pick<Store, 'get' | 'db'>, context: Context, current: GameContractReviewOutcome,
): GameContractCorrectionReceipt | undefined {
  try {
    if (!['invalid', 'unknown'].includes(current.status) ||
      !['protocol', 'transport'].includes(current.failureType ?? '') ||
      current.decision !== undefined || current.parentReviewId || current.derivationId ||
      current.goalId !== context.goal.id ||
      current.goalContractHash !== context.goal.contractHash ||
      current.contractSha256 !== context.contract.sha256 ||
      digest(context.contract.text) !== context.contract.sha256) return;
    const read = (kind: string, id: unknown): Row => {
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/u.test(id)) throw Error('record id');
      const row = store.get<Row>(kind, id, context.owner);
      if (!row || row.id !== id) throw Error('missing owner-scoped record');
      const { sha256, ...body } = row;
      if (sha256 !== hash(body)) throw Error('record hash');
      return row;
    };
    const currentAnchors = (context.goal.acceptanceAnchors || [])
      .map(({ text, acceptance }) => ({ text, acceptance }));
    const checkRequest = (request: Row, checkAnchors = true): Snapshot => {
      const view = request.snapshot as Snapshot;
      if (!view || view.protocol !== protocol || view.missing.length ||
        request.parentReviewId || request.inputSha256 !== hash(view) ||
        request.evidenceSha256 !== hash(view.references) ||
        request.writeRunId !== context.contract.writeRunId ||
        view.engine !== context.engine) throw Error('request scope');
      const id = hash({
        protocol, owner: context.owner, project: context.projectId, session: context.sessionId,
        goal: context.goal.id, goalContractHash: context.goal.contractHash,
        contractSha256: context.contract.sha256, evidenceSha256: request.evidenceSha256,
      });
      if (id !== request.id) throw Error('request identity');
      const { acceptanceAnchors, ...userGoal } = view.goal;
      same(userGoal, {
        id: context.goal.id, objective: context.goal.objective,
        contractHash: context.goal.contractHash,
        userConstraints: (context.goal.userConstraints || []).map((c, n) => ({
          text: c.text, sourceRef: {
            kind: 'constraint', id: `${context.goal.id}/constraint/${n}`, sha256: digest(c.text),
          },
        })),
      });
      if (checkAnchors) same(acceptanceAnchors, currentAnchors);
      same(view.contract, {
        path: context.contract.path, sha256: context.contract.sha256,
        json: JSON.parse(context.contract.text),
      });
      same(view.references.map(r => r.sourceRef.id).sort(),
        [...new Set(context.selectedReferenceIds)].sort());
      const wire = request.request;
      if (!wire || wire.model !== 'doubao' || wire.stream !== false ||
        wire.tool_choice !== 'none' || !Array.isArray(wire.tools) || wire.tools.length ||
        !Array.isArray(wire.messages) || wire.messages.length !== 2 ||
        wire.messages[0].role !== 'system' || wire.messages[1].role !== 'user')
        throw Error('original no-tool wire');
      const { sourceRegistry, ...payload } = JSON.parse(wire.messages[1].content);
      if (sourceRegistry !== undefined)
        same(sourceRegistry, gameContractSourceRegistry(view.availableSources));
      same(payload, view);
      return view;
    };
    const checkResult = (request: Row) => {
      const result = read(resultKind, request.id);
      const outcome = result.outcome;
      if (result.requestSha256 !== request.sha256 ||
        outcome.reviewId !== request.id || outcome.requestSha256 !== request.sha256 ||
        outcome.goalId !== context.goal.id || outcome.goalContractHash !== context.goal.contractHash ||
        outcome.contractSha256 !== context.contract.sha256 ||
        outcome.evidenceSha256 !== request.evidenceSha256 || outcome.parentReviewId)
        throw Error('result binding');
      return result;
    };
    const request = read(requestKind, current.reviewId);
    const view = checkRequest(request);
    if (request.sha256 !== current.requestSha256 ||
      request.evidenceSha256 !== current.evidenceSha256) return;
    const result = checkResult(request);
    same(result.outcome, current);
    if (!Number.isFinite(Date.parse(request.createdAt))) return;
    if (current.status === 'invalid') {
      const response = read(responseKind, request.id);
      if (response.requestSha256 !== request.sha256 ||
        response.responseSha256 !== digest(response.responseText) ||
        current.responseSha256 !== response.responseSha256) return;
      // A fabricated "invalid" result must not convert a valid verdict into a
      // correction-only path. Re-run the current strict parser, without writes.
      let stillInvalid = false;
      try { parseGameContractReviewReply(response as any, view); }
      catch { stillInvalid = true; }
      if (!stillInvalid) return;
    }
    const candidates = store.db.prepare(
      `SELECT id FROM records WHERE kind=? AND owner=?
       AND json_extract(data,'$.snapshot.goal.id')=?
       AND json_extract(data,'$.snapshot.contract.sha256')=?
       ORDER BY rowid DESC LIMIT 128`,
    ).all(requestKind, context.owner, context.goal.id, context.contract.sha256);
    for (const candidate of candidates) {
      if (candidate.id === request.id) continue;
      const previous = read(requestKind, candidate.id);
      if (!Number.isFinite(Date.parse(previous.createdAt)) ||
        Date.parse(previous.createdAt) > Date.parse(request.createdAt)) continue;
      const previousResult = checkResult(previous);
      if (previousResult.outcome.status !== 'rejected' ||
        previousResult.outcome.contractRevisionRequired !== true) continue;
      const old = checkRequest(previous, false);
      let unreviewedAdvisoryPlan: GameContractCorrectionReceipt['unreviewedAdvisoryPlan'];
      if (canonical(old.goal.acceptanceAnchors) !== canonical(currentAnchors)) {
        const outline = store.get<Row>('goal-outline', context.goal.id, context.owner);
        if (!outline || outline.id !== context.goal.id ||
          outline.goalId !== context.goal.id || outline.objective !== context.goal.objective ||
          context.goal.acceptanceAnchorProvenance !== 'initial-model-plan' ||
          outline.provenance !== 'initial-model-plan' ||
          context.goal.outlineHash !== outline.sha256 ||
          !Number.isFinite(Date.parse(outline.at)) ||
          Date.parse(outline.at) < Date.parse(previous.createdAt) ||
          Date.parse(outline.at) > Date.parse(request.createdAt)) return;
        const { sha256, ...body } = outline;
        if (sha256 !== digest(JSON.stringify(body))) return;
        same(outline.anchors, context.goal.acceptanceAnchors);
        unreviewedAdvisoryPlan = {
          outlineSha256: sha256, priorAnchorsSha256: hash(old.goal.acceptanceAnchors),
          currentAnchorsSha256: hash(currentAnchors),
        };
      }
      same(old.references.map(r => r.sourceRef), view.references.map(r => r.sourceRef));
      includesUnchanged(old.availableSources, view.availableSources);
      includesUnchanged(old.referenceMediaMetadata || [], view.referenceMediaMetadata || []);
      for (const ref of old.references) {
        const now = view.references.find(r => r.sourceRef.id === ref.sourceRef.id)!;
        includesUnchanged(ref.analyses, now.analyses);
        includesUnchanged(ref.videoAnalyses || [], now.videoAnalyses || []);
        includesUnchanged(ref.audioAnalyses || [], now.audioAnalyses || []);
      }
      const response = read(responseKind, previous.id);
      if (response.httpStatus !== 200 || response.requestSha256 !== previous.sha256 ||
        response.responseSha256 !== digest(response.responseText) ||
        previousResult.outcome.responseSha256 !== response.responseSha256)
        throw Error('prior complete reply binding');
      const parsed = parseGameContractReviewReply(response as any, old);
      same(parsed.decision, previousResult.outcome.decision);
      if (parsed.decision.decision !== 'reject' || !parsed.decision.contradictions.length) continue;
      return {
        protocol: 'game-contract-correction-v1',
        currentReviewId: request.id, currentRequestSha256: request.sha256,
        currentInputSha256: request.inputSha256,
        priorReviewId: previous.id, priorRequestSha256: previous.sha256,
        priorResponseSha256: response.responseSha256,
        priorResultSha256: previousResult.sha256, priorInputSha256: previous.inputSha256,
        contractSha256: context.contract.sha256, decision: parsed.decision,
        coverage: 'unchanged-prior-rejection-only',
        ...(unreviewedAdvisoryPlan ? { unreviewedAdvisoryPlan } : {}),
        grantsImplementation: false, grantsAcceptance: false,
      };
    }
  } catch { /* Missing, changed or corrupt proof never grants correction scope. */ }
  return undefined;
}
