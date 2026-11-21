import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { RequiredRuleInventoryService } from '../apps/agent/game-required-rule-inventory.ts';
import { createRequiredRuleImplementationAccess } from '../apps/agent/game-required-rule-implementation-access.ts';
import { requiredRuleHash, requiredRuleDigest, snapshotRequiredRuleSources } from '../apps/agent/game-required-rule-source.ts';
import { restoreRequiredRuleReviewContext } from '../apps/agent/game-required-rule-review-context.ts';
import { packRequiredRuleReviewOutcome, restoreRequiredRuleReviewOutcome } from '../apps/agent/game-required-rule-review-outcome.ts';
import { restoreRequiredRuleDisplay } from '../apps/agent/game-required-rule-display.ts';
import type { RequiredRuleReviewSources } from '../apps/agent/game-required-rule-review.ts';
import type { AgentGoal } from '../packages/shared/types.ts';
import { bindRequiredRuleToolResult, requiredRuleInvestigation, requiredRuleReadCurrent,
  mergeRequiredRuleReads } from '../apps/agent/game-required-rule-read.ts';
import { reviewCheckpoint } from '../apps/agent/long-horizon.ts';

const originalRoot = process.env.LIGHTMAO_REQUIRED_RULE_RUNTIME_ORIGINAL;
const signal = () => new AbortController().signal;
const wrapped = (content: unknown) => ({ httpStatus: 200, responseText: JSON.stringify({
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(content) } }],
}) });
const files = [
  'apps/agent/server.ts', 'apps/agent/perception-tools.ts', 'apps/agent/playtests.ts', 'apps/agent/tool-context.ts',
  'apps/agent/game-required-rule-implementation-access.ts', 'apps/agent/game-required-rule-implementation-page.ts',
  'apps/agent/game-required-rule-review.ts', 'apps/agent/game-required-rule-review-outcome.ts',
  'apps/agent/game-required-rule-display.ts', 'scripts/required-rule-display-audit.mts',
  'apps/agent/game-required-rule-mapping.ts', 'apps/agent/game-required-rule-inventory.ts',
  'apps/agent/game-required-rule-read.ts', 'apps/agent/long-horizon.ts', 'packages/shared/long-horizon.ts',
  'apps/agent/game-required-rule-review-context.ts', 'apps/agent/game-required-rule-review-protocol.ts',
  'tests/game-required-rule-implementation-access.test.ts', 'scripts/audit-required-rule-implementation-access.mts',
];
const identities = () => Promise.all(files.map(async path => {
  const bytes = await readFile(resolve(path));
  return { path, bytes: bytes.length, sha256: requiredRuleDigest(bytes.toString('utf8')) };
}));

// Ordinary tool/archiver adapter controls with independently audited native
// originals. Host seams and inference are authored substitutes. The real
// server Main/Child authorization and SDK wire still require their own tests.
for (const scenario of ['full-pages', 'all-128-pages', 'authority-revoked', 'unknown-no-retry',
  'mixed-arguments', 'foreign-contract', 'changed-snapshot', 'foreign-review-scope',
  'legacy-display-cursors', 'stale-review-page'] as const) {
  test('whole-rule ordinary tool adapter: ' + scenario, {
    skip: !originalRoot ? 'Requires explicitly selected independently audited native originals' : false,
    timeout: 20000,
  }, async t => {
    const root = await realpath(await mkdtemp('/tmp/lm-required-rule-implementation-')), before = await identities();
    const parent = JSON.parse(await readFile(join(originalRoot!, 'evidence.private.json'), 'utf8'));
    assert.equal(parent.scenario, 'child-complete'); assert.equal(parent.passed, true); assert.equal(parent.paidCalls, 0);
    const runtime = structuredClone(parent.packet), contract = runtime.hostContext.slices[0].record;
    const normative = runtime.hostContext.lineage.current;
    const goal = { ...normative, id: normative.goalId, contractHash: normative.sha256, status: 'active',
      projectId: contract.projectId, sessionId: contract.sessionId } as unknown as AgentGoal;
    const input = { owner: parent.owner, goal, projectId: contract.projectId, sessionId: contract.sessionId,
      selectedReferenceIds: [], references: [], perceptions: [] };
    const store = new Store(join(root, 'local.sqlite'));
    store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
      .run(contract.protocol, contract.id, parent.owner, JSON.stringify(contract));
    const sources = snapshotRequiredRuleSources(input, store), count = scenario === 'all-128-pages' ? 128 : 2;
    const inventoryService = new RequiredRuleInventoryService({
      store, assertAuthority: async () => {}, loadSources: async () => structuredClone(input),
      invoke: async () => wrapped({ status: 'partial', summary: 'Authored free adapter control; reference absent.',
        rules: Array.from({ length: count }, (_, index) => ({
          unitIds: [sources.units[0].id], classification: 'constraint', title: 'Original protocol rule ' + index,
          initialConditions: ['Original initial state'], inputIntent: 'Retain actual inputs',
          expectedTransition: 'Retain full original transition ' + index, visibleEffects: ['Original retained pixels'],
          audio: { obligation: 'required-signal', expectation: 'Original WAV and PCM' },
          lifecycle: ['input'], uncertainties: [],
        })),
        unitReview: [{ unitId: sources.units[0].id, disposition: 'rules',
          ruleIndices: Array.from({ length: count }, (_, index) => index), reason: 'Authored control only.' }],
        openQuestions: [],
      }),
    });
    const inventory = await inventoryService.extract(signal());
    assert.equal(inventory.applicability, 'current');
    let allowed = true, reviewScope = true, invokes = 0, drift = false, passed = false, reviewRef: string | undefined;
    const pages: any[] = [], requests: any[] = [], operations: any[] = [], refused: any[] = [];
    const investigationSteps: any[] = [], readControls: any[] = [];
    const scope = { ownerId: parent.owner, projectId: contract.projectId, sessionId: contract.sessionId,
      goalId: goal.id, goalContractHash: goal.contractHash! };
    const checkpointOptions = { checkpointId: 'adapter-read-control', at: '2026-11-19T00:00:00Z',
      planRevision: 1, evidencePolicy: 'playtest' as const };
    let investigationRuntime = reviewCheckpoint(undefined, { phase: 'start', sourceVersion: 'a'.repeat(64),
      environmentVersion: 'b'.repeat(64) }, checkpointOptions);
    investigationRuntime = { ...investigationRuntime, noProgressCheckpoints: 20,
      staleInvestigationCheckpoints: 7, validationDebt: 7, repeatedFailure: 3,
      failureSignature: 'f'.repeat(64),
      activity: { ...investigationRuntime.activity!, checkpointsWithoutPlaytestValidation: 20 } };
    let mapping: any, reviewOutcome: any, fullReviewText: string | undefined;
    const executionSignal = signal();
    const access = createRequiredRuleImplementationAccess({
      store, owner: parent.owner, signal: executionSignal, inventory: () => inventoryService,
      assertAuthority: async (operation, s) => {
        s.throwIfAborted(); operations.push(structuredClone(operation));
        assert(allowed, 'ordinary host authority revoked');
      },
      assertReviewScope: async (selection, s) => {
        s.throwIfAborted(); assert(reviewScope, 'original review scope revoked');
        assert.equal(selection.mappingRef, mapping.id);
        assert.deepEqual(selection.playtestIds, [runtime.playtestId]);
      },
      loadContract: async pointer => {
        assert.equal(pointer.ref, contract.id, 'foreign original contract');
        assert.equal(pointer.sha256, contract.sha256, 'changed original contract');
        return { owner: parent.owner, pointer, contractText: runtime.hostContext.contractText, binding: contract };
      },
      loadSources: async () => {
        const current = { sources, inventory, mapping, runtimes: [runtime] } as RequiredRuleReviewSources;
        if (drift) return { ...current, sources: { ...sources, goal: { ...sources.goal, objective: 'changed' } } };
        return current;
      },
      invoke: async request => {
        invokes++; requests.push(structuredClone(request));
        if (scenario === 'unknown-no-retry') throw Error('authored original transport unknown');
        const snapshot = restoreRequiredRuleReviewContext(request.messages[1].content);
        return wrapped({
          summary: 'Free authored adapter response; no actual semantic reasoning or fidelity measured.',
          rules: snapshot.inventory.inventory!.rules.map(rule => ({
            ruleId: rule.id, status: 'supported', initialConditions: 'Original state and image',
            input: 'Every original input', transition: 'Authored protocol observation', visible: 'Native original pixels',
            audio: 'Native original WAV', lifecycle: 'Bounded input only',
            evidenceIds: snapshot.evidenceRegistry.filter(row => row.kind !== 'state').map(row => row.key), uncertainty: [],
          })),
          unknowns: snapshot.unknownRegistry.map(row => ({ key: row.key, disposition: 'unresolved',
            reason: 'Original unknown retained; no acceptance claimed.' })),
        });
      },
    });
    const tools = createPerceptionTools({
      references: {} as any, playtests: {} as any, owner: parent.owner,
      project: runtime.projectId, session: runtime.sessionId, run: runtime.runId, token: 'explicit-free-adapter',
      allowed: ['list_references', 'analyze_reference'], runs: new Set([runtime.runId]),
      requiredRuleInventory: { extract: async () => { throw Error('No duplicate extraction'); },
        page: (ref, offset, snapshot, s) => inventoryService.page(parent.owner, ref, s ?? executionSignal, offset, snapshot),
        implementation: access },
    });
    const archive = new ToolContextArchive(store);
    const execute = async (name: string, args: any) => {
      const id = 'adapter-' + (pages.length + refused.length + 1);
      const result = await tools.find(tool => tool.name === name)!.execute(id, args, executionSignal);
      if ((result.details as any)?.failed) {
        refused.push({ name, args, result }); return { result, failed: true };
      }
      const detail = archive.save({ ownerId: parent.owner, projectId: runtime.projectId,
        sessionId: runtime.sessionId, runId: runtime.runId },
      { id, name, arguments: args }, result, false, new Date().toISOString());
      assert(detail.exactPage); const displayed = JSON.parse(detail.summary);
      const original = JSON.parse(result.content.filter(part => part.type === 'text').map(part => part.text).join(''));
      assert.equal(displayed.text, original.text.slice(0, displayed.text.length)); assert(displayed.text.length);
      assert.equal(displayed.nextOffset, displayed.offset + displayed.text.length < displayed.totalChars
        ? displayed.offset + displayed.text.length : null);
      pages.push({ name, args, detailId: detail.id, original, displayed });
      const read = requiredRuleInvestigation(name, args, result, scope, detail.summary);
      assert.equal(!!read, original.applicability === 'current');
      if (read) {
        assert(requiredRuleReadCurrent(read, parent.owner, goal));
        const previous = structuredClone(investigationRuntime);
        investigationRuntime = reviewCheckpoint(investigationRuntime, {
          phase: 'tool', sourceVersion: 'a'.repeat(64), environmentVersion: 'b'.repeat(64),
          operation: { name, argsSha256: requiredRuleDigest(JSON.stringify(args)), succeeded: true },
          requiredRuleRead: read,
        }, checkpointOptions);
        investigationSteps.push({ detailId: detail.id, read, previous, runtime: structuredClone(investigationRuntime) });
        if (!readControls.some(row => row.protocol === original.protocol)) {
          const reject = (n: string, a: unknown, r: unknown, s = scope, summary = detail.summary) =>
            requiredRuleInvestigation(n, a, r, s, summary) === undefined;
          const counterfeit = structuredClone(result);
          bindRequiredRuleToolResult(structuredClone(original), counterfeit);
          const invalid = {
            serializedResult: reject(name, args, structuredClone(result)),
            serializedPage: reject(name, args, counterfeit),
            copiedContent: reject(name, args, { ...result, content: [...result.content] }),
            archiveWrapper: reject(name, args, archive.result(detail)),
            archiveTool: reject('read_tool_result', args, result),
            mixedArguments: reject(name, { ...args, goalId: goal.id }, result),
            wrongRef: reject('list_references', { view: original.protocol.includes('-mapping-')
              ? 'required_rule_mapping' : 'required_rule_review',
            [original.protocol.includes('-mapping-') ? 'mappingRef' : 'reviewRef']: 'f'.repeat(64),
            offset: original.offset, snapshot: original.snapshot }, result),
            staleSnapshot: reject('list_references', { view: original.protocol.includes('-mapping-')
              ? 'required_rule_mapping' : 'required_rule_review',
            [original.protocol.includes('-mapping-') ? 'mappingRef' : 'reviewRef']: original.ref,
            offset: original.offset, snapshot: 'f'.repeat(64) }, result),
            wrongScope: reject(name, args, result, { ...scope, sessionId: 'foreign' }),
            unknownHeader: reject(name, args, result, scope, JSON.stringify({ ...displayed, applicability: 'unknown' })),
            inventedText: reject(name, args, result, scope, JSON.stringify({ ...displayed, text: 'invented' })),
            changedSemantics: reject(name, args, result, scope, JSON.stringify({ ...displayed, grantsAcceptance: true })),
            serializedRead: !requiredRuleReadCurrent(structuredClone(read), parent.owner, goal),
            pausedGoal: !requiredRuleReadCurrent(read, parent.owner, { ...goal, status: 'paused' }),
            changedGoal: !requiredRuleReadCurrent(read, parent.owner, { ...goal, contractHash: 'e'.repeat(64) }),
          };
          assert(Object.values(invalid).every(Boolean));
          const first = mergeRequiredRuleReads([], read);
          const repeat = mergeRequiredRuleReads(first.coverage, read);
          assert.equal(repeat.newChars, 0);
          const repeatRuntime = reviewCheckpoint(investigationRuntime, {
            phase: 'tool', sourceVersion: 'a'.repeat(64), environmentVersion: 'b'.repeat(64),
            operation: { name, argsSha256: requiredRuleDigest(JSON.stringify(args)), succeeded: true },
            requiredRuleRead: read,
          }, checkpointOptions);
          assert.equal(repeatRuntime.staleInvestigationCheckpoints, 1);
          assert.equal(repeatRuntime.noProgressCheckpoints, investigationRuntime.noProgressCheckpoints + 1);
          const shortened = { ...displayed, text: displayed.text.slice(0, 17),
            nextOffset: displayed.offset + 17, complete: false, contextOmittedChars: original.text.length - 17 };
          const partial = requiredRuleInvestigation(name, args, result, scope, JSON.stringify(shortened))!;
          assert(partial); assert.equal(partial.end, original.offset + 17);
          assert.equal(mergeRequiredRuleReads(first.coverage, partial).newChars, 0);
          const savedRead = structuredClone(read);
          read.textSha256 = 'f'.repeat(64);
          assert(!requiredRuleReadCurrent(read, parent.owner, goal));
          read.textSha256 = savedRead.textSha256;
          assert(requiredRuleReadCurrent(read, parent.owner, goal));
          readControls.push({ protocol: original.protocol, detailId: detail.id, invalid, partial,
            repeatNewChars: repeat.newChars, repeatRuntime, currentRuntime: structuredClone(investigationRuntime) });
        }
      }
      return { result, displayed, original, failed: false };
    };
    const readAll = async (first: any, view: string, field: string) => {
      let p = first, full = p.text;
      while (p.nextOffset !== null) {
        const next = await execute('list_references', { view, [field]: p.ref,
          offset: p.nextOffset, snapshot: p.snapshot });
        assert(!next.failed); assert.equal(next.displayed.offset, full.length);
        assert.equal(next.displayed.snapshot, p.snapshot);
        p = next.displayed; full += p.text;
      }
      assert.equal(full.length, p.totalChars); return full;
    };
    t.after(async () => {
      const rows = store.db.prepare("SELECT kind,id,owner,data FROM records WHERE kind LIKE 'required-rule-%' OR kind IN ('tool-detail','tool-payload') ORDER BY kind,id").all();
      const evidence = { protocol: 'required-rule-implementation-adapter-control-v1', root, originalRoot,
        scenario, passed, owner: parent.owner, inventory, mapping, reviewOutcome, fullReviewText,
        pages, refused, requests, operations, invokes, rows, identities: before, finalIdentities: await identities(),
        investigationSteps, readControls, investigationRuntime,
        paidCalls: 0, sdkValidated: false, serverAuthorityValidated: false, realModelDecisions: 'unverified',
        grantsAcceptance: false, wholeGameVerified: false };
      store.close();
      await writeFile(join(root, 'evidence.private.json'), JSON.stringify(evidence), { flag: 'wx', mode: 0o600 });
      t.diagnostic('Required-rule implementation originals: ' + root);
    });
    const args = { purpose: 'required-rule-mapping', requiredRuleRef: inventory.ref,
      originalContract: { ref: contract.id, sha256: contract.sha256 },
      mappings: inventory.inventory!.rules.map(rule => ({ ruleId: rule.id, reason: 'Original full mapping',
        checks: contract.definitions.slices[0].declaration.checks.map((check: any) => ({ sliceId: 'two-attacks', checkId: check.id })) })),
    };
    if (scenario === 'mixed-arguments') {
      assert((await execute('analyze_reference', { ...args, referenceId: runtime.projectId })).failed);
      assert((await execute('analyze_reference', { purpose: 'required-rule-review',
        mappingRef: 'a'.repeat(64), playtestIds: [runtime.playtestId], runtime })).failed);
      assert.equal(invokes, 0); assert.equal(store.list('required-rule-mapping-v1', parent.owner).length, 0);
      passed = true; return;
    }
    if (scenario === 'foreign-contract') {
      assert((await execute('analyze_reference', { ...args,
        originalContract: { ref: 'b'.repeat(64), sha256: contract.sha256 } })).failed);
      assert.equal(store.list('required-rule-mapping-v1', parent.owner).length, 0);
      assert.equal(invokes, 0); passed = true; return;
    }
    const head = await execute('analyze_reference', args); assert(!head.failed);
    mapping = restoreRequiredRuleDisplay(JSON.parse(await readAll(head.displayed, 'required_rule_mapping', 'mappingRef')));
    assert.equal(mapping.rows.length, count); assert.equal(mapping.semanticCoverage, 'unknown');
    if (scenario === 'legacy-display-cursors') {
      const denied = await execute('list_references', { view: 'required_rule_mapping', mappingRef: mapping.id,
        offset: head.displayed.text.length, snapshot: mapping.sha256 });
      assert(denied.failed);
    }
    const selection = { mappingRef: mapping.id, playtestIds: [runtime.playtestId] };
    if (scenario === 'authority-revoked') {
      allowed = false;
      assert((await execute('analyze_reference', { purpose: 'required-rule-review', ...selection })).failed);
      const denied = await execute('list_references', { view: 'required_rule_mapping', mappingRef: mapping.id });
      assert(denied.failed); assert.equal(invokes, 0);
      assert.equal(store.list('required-rule-review-request-v1', parent.owner).length, 0);
      passed = true; return;
    }
    const reviewHead = await execute('analyze_reference', { purpose: 'required-rule-review', ...selection });
    assert(!reviewHead.failed); reviewRef = reviewHead.displayed.ref;
    const reviewText = await readAll(reviewHead.displayed, 'required_rule_review', 'reviewRef');
    fullReviewText = reviewText;
    reviewOutcome = restoreRequiredRuleDisplay(JSON.parse(reviewText));
    assert.equal(reviewOutcome.status, scenario === 'unknown-no-retry' ? 'unknown' : 'reviewed');
    assert.equal(reviewOutcome.coreLoop, 'unverified'); assert.equal(reviewOutcome.grantsAcceptance, false);
    assert.equal(reviewOutcome.wholeGameVerified, false); assert.equal(reviewOutcome.applicability, 'current');
    assert(reviewText.length <= 1_000_000);
    if (scenario === 'legacy-display-cursors') {
      const denied = await execute('list_references', { view: 'required_rule_review', reviewRef,
        offset: reviewHead.displayed.text.length, snapshot: requiredRuleHash(reviewOutcome) });
      assert(denied.failed); assert.equal(invokes, 1);
    }
    if (scenario !== 'unknown-no-retry') {
      assert.equal(reviewOutcome.decision.rules.length, count);
      assert(reviewOutcome.decision.unknowns.length); assert(reviewText.length < JSON.stringify(reviewOutcome).length);
    }
    if (scenario === 'all-128-pages') assert(JSON.stringify(reviewOutcome).length > 1_000_000);
    if (scenario === 'foreign-review-scope') {
      reviewScope = false;
      const denied = await execute('list_references', { view: 'required_rule_review', reviewRef, offset: 0 });
      assert(denied.failed); assert.equal(invokes, 1);
    } else if (scenario === 'changed-snapshot' || scenario === 'stale-review-page') {
      drift = true;
      const refusedPage = await execute('list_references', { view: 'required_rule_review', reviewRef,
        offset: reviewHead.displayed.text.length, snapshot: reviewHead.displayed.snapshot });
      assert(refusedPage.failed); assert.equal(invokes, 1);
      if (scenario === 'stale-review-page') {
        const stale = await execute('list_references', { view: 'required_rule_review', reviewRef, offset: 0 });
        assert(!stale.failed && stale.original.applicability === 'unknown');
        assert.notEqual(stale.original.snapshot, reviewHead.original.snapshot);
      }
    } else {
      await execute('analyze_reference', { purpose: 'required-rule-review', ...selection });
      assert.equal(invokes, 1, 'Repeated original request never resubmits, including unknown transport');
    }
    assert.equal(store.list('required-rule-review-request-v1', parent.owner).length, 1);
    passed = true;
  });
}

test('review outcome references preserve literal keys, order and every original unknown', () => {
  const original = JSON.parse('{"__proto__":{"literal":true},"object":[["literal",7]],"ref":"v1","array":[],"n":null}');
  const repeated = { text: 'Exact original unknown 🦊'.repeat(40), original };
  const value = { rules: [repeated, repeated], unknowns: [original, repeated], ending: true };
  const packed = packRequiredRuleReviewOutcome(value);
  assert.equal(JSON.stringify(restoreRequiredRuleReviewOutcome(packed)), JSON.stringify(value));
  const changed = structuredClone(packed); changed.dictionary.pop();
  assert.throws(() => restoreRequiredRuleReviewOutcome(changed));
  const duplicated = structuredClone(packed); duplicated.dictionary.push(duplicated.dictionary[0]);
  assert.throws(() => restoreRequiredRuleReviewOutcome(duplicated));
});
