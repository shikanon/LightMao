import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { restoreRequiredRuleReviewContext } from '../apps/agent/game-required-rule-review-context.ts';
import { restoreRequiredRuleReviewOutcome } from '../apps/agent/game-required-rule-review-outcome.ts';
import { restoreRequiredRuleDisplay } from '../apps/agent/game-required-rule-display.ts';
import { compactAuthoredRuleReply, type AuthoredRuleReplyRepresentation } from './required-rule-compact-reply.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
export type RulePipelineCall = { id?: string; name: string; args: any };
type Cursor = { full: string; page?: any; value?: any; done: boolean };
const cursor = (): Cursor => ({ full: '', done: false });
type ArchiveRecovery = {
  sourceCall: RulePipelineCall; discoveryWireIndex: number; query: string;
  ref?: string; lookupToolCallId?: string; lookupWireIndex?: number;
  offset: number; full: string; chunks: any[]; page?: any;
  freshToolCallId?: string; freshDetailRef?: string; freshWireIndex?: number;
  historicalOnly: true; refreshesSourceApplicability: false; grantsAcceptance: false;
};
function selection(call: RulePipelineCall) {
  const purpose = call.args.purpose, view = call.args.view;
  if (purpose === 'required-rules' || view === 'required_rules')
    return { view: 'required_rules', field: 'requiredRuleRef' };
  if (purpose === 'required-rule-mapping' || view === 'required_rule_mapping')
    return { view: 'required_rule_mapping', field: 'mappingRef' };
  assert(purpose === 'required-rule-review' || view === 'required_rule_review');
  return { view: 'required_rule_review', field: 'reviewRef' };
}

/** Free HTTP reply author and actual SDK receipt consumer. This helper never
 * invokes a tool, supplies a host packet, changes a record or adjusts a budget.
 * Contract/rule/review identities must first arrive in ordinary tool output. */
export class RequiredRuleSDKPipeline {
  inventory = cursor();
  mapping = cursor();
  review = cursor();
  pages: any[] = [];
  archiveRecoveries: ArchiveRecovery[] = [];
  pendingArchive?: ArchiveRecovery;
  originalContract?: { ref: string; sha256: string };
  playtestId?: string;
  constructor(readonly role: 'main' | 'child', readonly ruleCount = 2,
    readonly analyses: 'shared' | 'distinct' = 'shared',
    readonly representation: AuthoredRuleReplyRepresentation = 'dictionary') {}
  get done() { return this.review.done; }
  accepts(call: RulePipelineCall) {
    return call.name === 'analyze_reference' && [
      'required-rules', 'required-rule-mapping', 'required-rule-review',
    ].includes(call.args.purpose) ||
      call.name === 'list_references' && [
        'required_rules', 'required_rule_mapping', 'required_rule_review',
      ].includes(call.args.view);
  }
  bindContract(value: any) {
    const { ref, sha256 } = value;
    assert(/^[a-f0-9]{64}$/u.test(ref) && /^[a-f0-9]{64}$/u.test(sha256));
    if (this.originalContract) assert.deepEqual({ ref, sha256 }, this.originalContract);
    this.originalContract = { ref, sha256 };
  }
  deferArchived(call: RulePipelineCall, wireIndex: number) {
    assert(this.accepts(call) && !this.pendingArchive);
    // The lookup is authored from the earlier SDK call, never a hidden DB ref.
    // Result refs arrive through the actual read_tool_result lookup below.
    const { field } = selection(call);
    const query = call.name === 'analyze_reference'
      ? `"purpose": ${JSON.stringify(call.args.purpose)}`
      : `"${field}": ${JSON.stringify(call.args[field])},\n    "offset": ${call.args.offset}`;
    assert(query.length <= 200);
    this.pendingArchive = { sourceCall: call, discoveryWireIndex: wireIndex, query,
      offset: 0, full: '', chunks: [],
      historicalOnly: true, refreshesSourceApplicability: false, grantsAcceptance: false };
  }
  acceptsRecovery(call: RulePipelineCall) {
    const pending = this.pendingArchive;
    return !!pending && !pending.page && call.name === 'read_tool_result' &&
      (pending.ref ? call.args.ref === pending.ref : !call.args.ref && call.args.query === pending.query);
  }
  consumeRecovery(call: RulePipelineCall, received: string, original: string,
    inspection: any, detailRef: string, wireIndex: number) {
    assert(this.acceptsRecovery(call));
    assert(received.includes(original), 'Actual next SDK receipt contains the complete bounded original readback');
    const pending = this.pendingArchive!;
    if (!pending.ref) {
      const found = JSON.parse(original);
      assert(Array.isArray(found) && found.length > 0 && found.length <= 5);
      assert(found.every(row => row.name === pending.sourceCall.name && !row.isError && row.state === 'completed'));
      assert.equal(new Set(found.map(row => row.ref)).size, found.length);
      const newest = found[0];
      assert(/^[a-f0-9]{64}$/u.test(newest.ref));
      pending.ref = newest.ref; pending.lookupToolCallId = call.id; pending.lookupWireIndex = wireIndex;
      return;
    }
    assert.equal(call.args.view, 'result'); assert.equal(call.args.limit, 4000);
    assert.equal(inspection.origin, 'tool-archive');
    assert.equal(inspection.archiveRef, pending.ref);
    assert.equal(inspection.path, `archive/${pending.ref}/result`);
    assert.equal(inspection.offset, pending.offset);
    const length = inspection.end - inspection.offset;
    assert(length > 0 && length <= 4000 && inspection.end <= inspection.totalChars);
    if (pending.chunks.length) {
      assert.equal(inspection.fileSha256, pending.chunks[0].fileSha256);
      assert.equal(inspection.totalChars, pending.chunks[0].totalChars);
    }
    const chunk = original.slice(-length);
    pending.full += chunk; pending.offset = inspection.end;
    pending.chunks.push({ toolCallId: call.id, detailRef, wireIndex, ...inspection, text: chunk });
    if (inspection.end === inspection.totalChars) {
      assert.equal(sha(pending.full), inspection.fileSha256);
      pending.page = JSON.parse(pending.full);
      assert(/^lightmao-required-rule-(inventory|mapping|review)-page-v[12]$/u.test(pending.page.protocol));
      assert.equal(pending.page.wholeGameVerified, false);
      assert.equal(pending.page.grantsAcceptance, false);
      // Historical bytes establish only the ref/cursor for a fresh tool read.
      // No inventory, mapping or review cursor advances here.
    }
  }
  consume(call: RulePipelineCall, displayed: string, full: any, detailRef: string, wireIndex: number) {
    assert(this.accepts(call));
    const page = JSON.parse(displayed);
    assert.equal(page.protocol, full.protocol);
    assert.equal(page.ref, full.ref); assert.equal(page.snapshot, full.snapshot);
    assert.equal(page.text, full.text.slice(0, page.text.length)); assert(page.text.length > 0);
    assert.equal(page.nextOffset, page.offset + page.text.length < page.totalChars
      ? page.offset + page.text.length : null);
    assert.equal(page.complete, page.nextOffset === null);
    assert.equal(page.wholeGameVerified, false); assert.equal(page.grantsAcceptance, false);
    const selected = /^lightmao-required-rule-inventory-page-v[12]$/u.test(page.protocol) ? this.inventory
      : /^lightmao-required-rule-mapping-page-v[12]$/u.test(page.protocol) ? this.mapping
      : /^lightmao-required-rule-review-page-v[12]$/u.test(page.protocol) ? this.review : undefined;
    assert(selected, 'The actual ordinary tool delivered a known complete-page protocol');
    assert.equal(page.offset, selected.full.length);
    if (selected.page) assert.equal(page.snapshot, selected.page.snapshot);
    let delivery: any = { kind: 'direct' };
    if (this.pendingArchive?.page) {
      const pending = this.pendingArchive, fresh = this.next()!;
      assert.equal(call.name, fresh.name); assert.deepEqual(call.args, fresh.args);
      assert.deepEqual(full, pending.page, 'Fresh current-scope native result authenticates the recovered historical page');
      assert.equal(page.contextOmittedChars, full.text.length - page.text.length);
      pending.freshToolCallId = call.id; pending.freshDetailRef = detailRef; pending.freshWireIndex = wireIndex;
      delivery = { kind: 'direct', archiveRecoverySourceCallId: pending.sourceCall.id };
      this.archiveRecoveries.push(pending); this.pendingArchive = undefined;
    }
    this.pages.push({ role: this.role, toolCallId: call.id, name: call.name, args: call.args,
      detailRef, wireIndex, page, delivery, originalPageSha256: sha(JSON.stringify(full)) });
    selected.full += page.text; selected.page = page; selected.done = page.complete;
    if (!selected.done) return;
    assert.equal(selected.full.length, page.totalChars);
    selected.value = JSON.parse(selected.full);
    if (page.protocol.endsWith('-v2')) selected.value = restoreRequiredRuleDisplay(selected.value);
    if (selected === this.review) {
      if (page.protocol.endsWith('-v1')) selected.value = restoreRequiredRuleReviewOutcome(selected.value);
      assert.equal(selected.value.status, 'reviewed');
      assert.equal(selected.value.applicability, 'current');
      assert.equal(selected.value.coreLoop, 'unverified');
      assert.deepEqual(selected.value.decision.rules.map((row: any) => row.ruleId),
        this.inventory.value.inventory.rules.map((row: any) => row.id));
      assert(selected.value.decision.rules.every((row: any) => row.status === 'unknown'));
    } else if (selected === this.mapping) {
      assert.deepEqual(selected.value.originalContract, this.originalContract);
      assert.deepEqual(selected.value.rows.map((row: any) => row.rule.id),
        this.inventory.value.inventory.rules.map((row: any) => row.id));
      assert.equal(selected.value.structuralCoverage, 'mapped');
    } else {
      assert.equal(selected.value.status, 'partial');
      assert.equal(selected.value.applicability, 'current');
      assert.equal(selected.value.inventory.rules.length, this.ruleCount);
    }
    assert.equal(selected.value.requiredRuleCompleteness, 'not-certified');
    assert.equal(selected.value.wholeGameVerified, false);
    assert.equal(selected.value.grantsAcceptance, false);
  }
  next(): RulePipelineCall | undefined {
    if (this.done) return;
    if (this.pendingArchive) {
      const pending = this.pendingArchive;
      if (!pending.ref) return { name: 'read_tool_result', args: { query: pending.query } };
      if (!pending.page) return { name: 'read_tool_result',
        args: { ref: pending.ref, view: 'result', offset: pending.offset, limit: 4000 } };
      const { view, field } = selection(pending.sourceCall);
      return { name: 'list_references', args: { view, [field]: pending.page.ref,
        offset: pending.page.offset, snapshot: pending.page.snapshot } };
    }
    assert(this.originalContract && this.playtestId, 'Original dispatch and native playtest are observed before review');
    const continuation = (selected: Cursor, view: string, field: string) => ({
      name: 'list_references', args: { view, [field]: selected.page.ref,
        offset: selected.page.nextOffset, snapshot: selected.page.snapshot },
    });
    if (!this.inventory.done) return this.inventory.page
      ? continuation(this.inventory, 'required_rules', 'requiredRuleRef')
      : { name: 'analyze_reference', args: { purpose: 'required-rules' } };
    if (!this.mapping.done) return this.mapping.page
      ? continuation(this.mapping, 'required_rule_mapping', 'mappingRef')
      : { name: 'analyze_reference', args: { purpose: 'required-rule-mapping',
        requiredRuleRef: this.inventory.page.ref, originalContract: this.originalContract,
        mappings: this.inventory.value.inventory.rules.map((rule: any) => ({
          ruleId: rule.id, reason: 'Authored fixture structural correspondence; semantics remain unknown.',
          checks: ['hp', 'pixels', 'pcm'].map(checkId => ({ sliceId: 'attack', checkId })),
        })) } };
    return this.review.page ? continuation(this.review, 'required_rule_review', 'reviewRef')
      : { name: 'analyze_reference', args: { purpose: 'required-rule-review',
        mappingRef: this.mapping.page.ref, playtestIds: [this.playtestId] } };
  }
  nextBatch(): RulePipelineCall[] {
    const first = this.next();
    if (!first) return [];
    if (this.pendingArchive || first.name !== 'list_references') return [first];
    const selected = !this.inventory.done ? this.inventory : !this.mapping.done ? this.mapping : this.review;
    assert(selected.page && first.args.offset === selected.page.nextOffset);
    // Request only the known original representation's remaining range. Each
    // actual response must still arrive and authenticate the contiguous cursor.
    // The protocol's unchanged native page cap is 3000; at most three bounded
    // reads fit one ordinary SDK atomic group. No future page body is inspected.
    return Array.from({ length: Math.min(3, Math.ceil((selected.page.totalChars - first.args.offset) / 3000)) },
      (_, index) => ({ name: first.name, args: { ...first.args, offset: first.args.offset + index * 3000 } }));
  }
  extractionReply(packet: any) {
    assert.equal(packet.protocol, 'lightmao-required-rule-source-v1');
    assert.deepEqual(packet.selectedReferenceIds, []);
    assert(!Object.hasOwn(packet, 'contract') && !Object.hasOwn(packet, 'functionalSlices') &&
      !Object.hasOwn(packet, 'plan'));
    const units = packet.units.filter((unit: any) => unit.kind === 'user-requirement');
    assert(units.length && units.length <= 96);
    const rules = Array.from({ length: this.ruleCount }, (_, index) => ({
      unitIds: units.map((unit: any) => unit.id), classification: 'constraint',
      title: 'Authored fixture requirement ' + (index + 1),
      initialConditions: ['Preserve the complete original user requirement.'],
      inputIntent: 'Inspect actual declared fixture input.',
      expectedTransition: 'Original fixture transition ' + (index + 1),
      visibleEffects: ['Inspect actual original pixels.'],
      audio: { obligation: 'required-signal', expectation: 'Inspect the original recorded fixture WAV.' },
      lifecycle: ['entry', 'input'], uncertainties: [],
    }));
    return { status: 'partial', summary: 'Free transport fixture; reference recording and game semantics unverified.',
      rules, unitReview: packet.units.map((unit: any) => ({
        unitId: unit.id, disposition: units.includes(unit) ? 'rules' : 'unknown',
        ruleIndices: units.includes(unit) ? rules.map((_, index) => index) : [],
        reason: 'Preserve this complete original source unit.',
      })),
      openQuestions: packet.units.filter((unit: any) => !units.includes(unit)).map((unit: any) => ({
        unitIds: [unit.id], question: unit.text, nextObservation: 'Observe the missing original semantics.',
      })),
    };
  }
  reviewReply(content: any[]) {
    const snapshot = restoreRequiredRuleReviewContext(content);
    assert.equal(snapshot.protocol, 'lightmao-required-rule-review-v1');
    assert.equal(snapshot.runtimes.length, 1);
    assert.equal(snapshot.runtimes[0].playtestId, this.playtestId);
    assert.deepEqual(snapshot.mapping.originalContract, this.originalContract);
    assert.equal(snapshot.inventory.inventory!.rules.length, this.ruleCount);
    assert(snapshot.runtimes[0].inputs.transitions.length > 0);
    assert(snapshot.runtimes[0].captures.length > 0 && snapshot.runtimes[0].audio.length > 0);
    assert(content.some(part => part.type === 'image_url'));
    assert(content.some(part => part.type === 'input_audio'));
    const original = {
      summary: 'Free authored transport reply; actual reference meaning and event correspondence unverified.',
      rules: snapshot.inventory.inventory!.rules.map((rule, index) => ({
        ruleId: rule.id, status: 'unknown', initialConditions: 'Retained original fixture conditions.',
        input: 'Retained every actual native input occurrence.', transition: 'Fixture semantics unverified.',
        visible: 'Retained all saved native images.', audio: 'Retained all original WAV samples.',
        lifecycle: 'Bounded fixture input only.',
        evidenceIds: snapshot.evidenceRegistry.filter(row => row.kind !== 'state').map(row => row.key),
        uncertainty: ['Authored HTTP reply cannot validate semantic fidelity.'],
        ...(this.analyses === 'distinct' ? Object.fromEntries(
          ['initialConditions', 'input', 'transition', 'visible', 'audio', 'lifecycle'].map(field =>
            [field, `Rule ${index + 1} ${field}: preserve this original native observation; semantics remain unknown.`])) : {}),
      })),
      unknowns: snapshot.unknownRegistry.map(row => ({
        key: row.key, disposition: 'unresolved', reason: 'Preserve the complete original uncertainty.',
      })),
    };
    return { snapshot, reply: compactAuthoredRuleReply(snapshot, original, this.representation), original };
  }
}
