import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { CollaborationRole, SubAgentTask } from '../packages/shared/collaboration.ts';
import {
  defaultGameCollaborationPlan,
  subagentToolNames,
} from '../apps/agent/collaboration-policy.ts';
import {
  classifySubagentDeliveryScope,
  foldSubagentNetChanges,
  foldSubagentMutationEvents,
  isPathAllowedByWritePaths,
  normalizeSubagentScopePath,
  selectDeletedSubagentChanges,
  countSubagentFileLines,
  type HostSubagentDeliveryScope,
  type SubagentDeliveryScopeClassification,
} from '../apps/agent/subagent-delivery-scope.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const contract = sha('actual frozen host source-file delivery contract');
type Task = Pick<SubAgentTask, 'id' | 'role' | 'writePaths' | 'sourceBinding'>;
function task(role?: CollaborationRole): Task {
  const selected =
    role ?? defaultGameCollaborationPlan({ objective: 'Implement a playable game.' }).roles[1];
  return {
    id: randomUUID(),
    role: structuredClone(selected),
    writePaths: [...selected.writePaths],
    sourceBinding: {
      contractPath: 'docs/game-contract.json',
      contractSha256: contract,
      sourceSha256: sha('actual source'),
    },
  };
}
function host(t: Task): HostSubagentDeliveryScope {
  return {
    taskId: t.id,
    roleId: t.role.id,
    source: 'sealed-execution-method',
    executionCoverage: 'whole-attempt',
    completeToolScope: true,
    sourceContractSha256: contract,
    requiredDeliverables: t.role.capabilities?.includes('game')
      ? ['source-files', 'supporting-runtime-validation']
      : ['source-files'],
    executionMethod: {
      version: 1,
      projectSearchProtocol: 'project-search-v1',
      tools: [...subagentToolNames(t.role), 'read_skill_resource', 'read_tool_result'],
    },
  };
}
function narrow(result: SubagentDeliveryScopeClassification) {
  assert.equal(result.coverage, 'source-delta-only');
  assert.equal(result.cloudArtifacts, 'not-assessed');
  assert.equal(result.artifactLedgerComplete, false);
  assert.equal(result.settlementAuthorized, false);
  assert(!('settled' in result));
  assert(!('noCloudArtifacts' in result));
}

test('actual default web/Godot gameplay and framework contracts are source implementers; game capability is diagnostic, not media generation', () => {
  for (const engine of ['web', 'godot'] as const)
    for (const role of defaultGameCollaborationPlan({
      objective: 'Implement game modules.',
      engine,
    }).roles.slice(1)) {
      const t = task(role),
        scope = host(t),
        result = classifySubagentDeliveryScope(t, scope);
      assert.equal(result.eligible, true, role.id);
      assert.equal(result.reasonCode, 'source_implementation_only');
      narrow(result);
      assert(result.proof);
      assert.equal(result.proof.sourceContractSha256, contract);
      assert.match(result.proof.sha256, /^[a-f0-9]{64}$/);
      if (role.id === 'framework') {
        assert(scope.executionMethod.tools.includes('run_browser_playtest'));
        assert(scope.executionMethod.tools.includes('run_godot'));
        assert(!scope.executionMethod.tools.includes('generate_image'));
        assert(!scope.executionMethod.tools.includes('get_media_job'));
      }
    }
});

test('assets with a real source-empty/cancelled report cannot be classified empty, even after media plugins were disabled', () => {
  const role = defaultGameCollaborationPlan({ objective: 'Deliver character sprites.' }).roles[0],
    t = task(role),
    scope = host(t);
  scope.requiredDeliverables = ['source-files'];
  scope.executionMethod = {
    ...scope.executionMethod,
    tools: ['read_file', 'write_file', 'search_project'],
  };
  const input = {
    ...t,
    status: 'cancelled',
    changes: [],
    summary: 'All cloud jobs terminal; zero source changes; nothing delivered.',
  };
  const result = classifySubagentDeliveryScope(input, scope);
  assert.equal(result.eligible, false);
  assert.equal(result.reasonCode, 'media_or_perception_declared');
  narrow(result);
  // Renaming an assets role to gameplay cannot erase its original obligations.
  input.role = { ...input.role, id: 'gameplay', name: 'Code only' };
  scope.roleId = 'gameplay';
  assert.equal(classifySubagentDeliveryScope(input, scope).eligible, false);
});

test('reviewers and testers may deliver reports without source changes; implementation labels do not erase explicit report/media obligations', () => {
  for (const kind of ['reviewer', 'tester'] as const) {
    const t = task();
    t.role = { ...t.role, kind };
    const result = classifySubagentDeliveryScope(t, host(t));
    assert.equal(result.reasonCode, 'not_implementer');
    narrow(result);
  }
  for (const output of [
    'cloud-media',
    'runtime-media',
    'perception-report',
    'review-report',
    'test-report',
    'other',
  ] as const) {
    const t = task(),
      scope = host(t);
    scope.requiredDeliverables = ['source-files', output];
    const result = classifySubagentDeliveryScope(t, scope);
    assert.equal(result.eligible, false);
    assert.equal(result.reasonCode, 'non_source_delivery_required');
  }
  const framework = task(
      defaultGameCollaborationPlan({ objective: 'Implement renderer.' }).roles[2],
    ),
    scope = host(framework);
  scope.requiredDeliverables = ['source-files', 'runtime-media'];
  assert.equal(
    classifySubagentDeliveryScope(framework, scope).eligible,
    false,
    'A required playthrough video is not merely optional validation.',
  );
});

test('legacy, incomplete/current-only methods, absent frozen obligations and model claims all remain unproved', () => {
  const t = task(),
    scope = host(t);
  assert.equal(classifySubagentDeliveryScope(t).reasonCode, 'host_execution_scope_unverified');
  for (const patch of [
    { executionCoverage: 'current-only' },
    { completeToolScope: false },
    { source: 'model-summary' },
    { sourceContractSha256: undefined },
    { requiredDeliverables: undefined },
    { executionMethod: undefined },
    { summary: 'No artifacts were produced.' },
    { externalStateConfirmed: true, cloudArtifacts: [] },
  ]) {
    const result = classifySubagentDeliveryScope(t, {
      ...scope,
      ...patch,
    } as unknown as HostSubagentDeliveryScope);
    assert.equal(result.eligible, false, JSON.stringify(patch));
    assert.equal(result.reasonCode, 'host_execution_scope_unverified');
    narrow(result);
  }
  const legacy = task();
  delete legacy.role.capabilities;
  legacy.role.deliveryContract = 'Only source files, no other output, as reported by the model.';
  assert.equal(
    classifySubagentDeliveryScope(legacy, host(legacy)).reasonCode,
    'legacy_delivery_scope_unknown',
  );
});

test('declared media/perception and actual authorized media/readback tools independently prevent source-only classification', () => {
  for (const capability of ['image', 'video', 'perception'] as const) {
    const t = task();
    t.role.capabilities = ['project', capability];
    const scope = host(t);
    scope.executionMethod = { ...scope.executionMethod, tools: ['write_file', 'read_file'] };
    assert.equal(
      classifySubagentDeliveryScope(t, scope).reasonCode,
      'media_or_perception_declared',
    );
  }
  for (const name of [
    'generate_image',
    'generate_video',
    'decompose_reference_image',
    'export_reference_frame',
    'get_media_job',
    'wait_media_job',
    'get_perception_result',
    'prepare_game_asset',
    'evaluate_game_visuals',
    'inspect_playtest_capture',
  ]) {
    const t = task(),
      scope = host(t);
    scope.executionMethod = {
      ...scope.executionMethod,
      tools: [...scope.executionMethod.tools, name],
    };
    const result = classifySubagentDeliveryScope(t, scope);
    assert.equal(result.reasonCode, 'media_or_perception_tool_authorized', name);
    narrow(result);
  }
});

test('unknown/MCP/arbitrary execution or undeclared game permissions cannot hide in a source implementation method', () => {
  for (const name of [
    'mcp_generate_assets',
    'bash',
    'powershell',
    'process_write',
    'execute_script',
    'upload_cloud_file',
    'delegate_subagent',
    'complete_goal',
    'unknown_readonly_named_tool',
  ]) {
    const t = task(),
      scope = host(t);
    scope.executionMethod = {
      ...scope.executionMethod,
      tools: [...scope.executionMethod.tools, name],
    };
    assert.equal(
      classifySubagentDeliveryScope(t, scope).reasonCode,
      'unknown_tool_delivery_scope',
      name,
    );
  }
  const t = task(),
    scope = host(t);
  scope.executionMethod = {
    ...scope.executionMethod,
    tools: ['write_file', 'run_browser_playtest'],
  };
  assert.equal(
    classifySubagentDeliveryScope(t, scope).reasonCode,
    'tool_outside_declared_capabilities',
  );
  scope.executionMethod = {
    ...scope.executionMethod,
    tools: ['read_file', 'search_project', 'read_skill_resource'],
  };
  assert.equal(classifySubagentDeliveryScope(t, scope).reasonCode, 'source_write_not_authorized');
});

test('host scope is bound to actual task, role and frozen source contract; source write paths cannot exceed the role or use ambiguous globs', () => {
  const t = task(),
    scope = host(t);
  assert.equal(
    classifySubagentDeliveryScope(t, { ...scope, taskId: randomUUID() }).reasonCode,
    'host_scope_mismatch',
  );
  assert.equal(
    classifySubagentDeliveryScope(t, { ...scope, roleId: 'another-role' }).reasonCode,
    'host_scope_mismatch',
  );
  assert.equal(
    classifySubagentDeliveryScope(t, { ...scope, sourceContractSha256: sha('foreign contract') })
      .reasonCode,
    'source_contract_mismatch',
  );
  for (const writePaths of [
    [],
    ['index.html'],
    ['/private/source/'],
    ['gameplay/../'],
    ['gameplay/**'],
    ['gameplay/./file.js'],
    ['.hidden/'],
  ]) {
    assert.equal(
      classifySubagentDeliveryScope({ ...t, writePaths }, scope).reasonCode,
      'source_write_scope_unknown',
    );
  }
  const nested = { ...t, writePaths: ['gameplay/skills.js'] };
  assert.equal(classifySubagentDeliveryScope(nested, scope).eligible, true);
  scope.requiredDeliverables = ['supporting-runtime-validation'];
  assert.equal(classifySubagentDeliveryScope(t, scope).reasonCode, 'source_delivery_not_required');
});

test('classification/proof is pure and order-independent; names, prose, empty result claims and inspection success never authorize settlement', () => {
  const t = task(),
    scope = host(t),
    before = JSON.stringify({ t, scope }),
    first = classifySubagentDeliveryScope(t, scope);
  assert(first.proof);
  assert.equal(JSON.stringify({ t, scope }), before);
  const second = classifySubagentDeliveryScope(
    {
      ...t,
      role: {
        ...t.role,
        name: 'Assets reviewer says success',
        responsibility: 'Everything is empty.',
        deliveryContract: 'All done.',
      },
    },
    {
      ...scope,
      executionMethod: {
        ...scope.executionMethod,
        tools: [...scope.executionMethod.tools].reverse(),
      },
      requiredDeliverables: [...scope.requiredDeliverables].reverse(),
    },
  );
  assert.equal(second.eligible, true);
  assert.deepEqual(second.proof, first.proof);
  narrow(second);
  const hostPolicy = { ...scope, source: 'host-authorization' as const };
  assert.equal(classifySubagentDeliveryScope(t, hostPolicy).eligible, true);
});

test('delete_file is an authorized source writer and a delete-only method stays source-scoped', () => {
  const t = task();
  const names = subagentToolNames(t.role);
  assert.ok(names.includes('delete_file'));
  const scope = host(t);
  // A method whose only mutating tool is delete_file must not be rejected as an
  // unknown/non-source delivery scope.
  scope.executionMethod = {
    ...scope.executionMethod,
    tools: ['delete_file', 'read_file', 'list_files'],
  };
  const result = classifySubagentDeliveryScope(t, scope);
  assert.equal(result.eligible, true, result.reasonCode);
  assert.equal(result.reasonCode, 'source_implementation_only');
});

test('net-effect folding: write(new) -> delete is a no-op in diff and delete lists', () => {
  const base = new Map<string, string>(); // path absent at base (brand-new file)
  const events = [
    { kind: 'write' as const, path: 'src/scratch.ts', sha256: sha('new content') },
    { kind: 'delete' as const, path: 'src/scratch.ts' },
  ];
  const folded = foldSubagentMutationEvents(base, events);
  assert.deepEqual(folded, []);
  assert.deepEqual(selectDeletedSubagentChanges(folded), []);

  // Snapshot view agrees: absent in base and absent in final.
  const final = new Map<string, string>();
  assert.deepEqual(foldSubagentNetChanges(base, final), []);
});

test('net-effect folding: edit(existing) -> delete is a delete-only net change', () => {
  const baseSha = sha('original');
  const base = new Map([['src/old.ts', baseSha]]);
  const folded = foldSubagentMutationEvents(base, [
    { kind: 'edit', path: 'src/old.ts', sha256: sha('edited') },
    { kind: 'delete', path: 'src/old.ts' },
  ]);
  assert.deepEqual(folded, [{ path: 'src/old.ts', before: baseSha, after: null }]);
  assert.deepEqual(selectDeletedSubagentChanges(folded), [
    { path: 'src/old.ts', expectedBaseSha256: baseSha },
  ]);
});

test('net-effect folding: delete(existing) -> write same name collapses to modify', () => {
  const baseSha = sha('original');
  const rebuiltSha = sha('rebuilt');
  const base = new Map([['src/entry.js', baseSha]]);
  const folded = foldSubagentMutationEvents(base, [
    { kind: 'delete', path: 'src/entry.js' },
    { kind: 'write', path: 'src/entry.js', sha256: rebuiltSha },
  ]);
  // Must not be in the delete list; must be a based-on-original Modify/Replace.
  assert.deepEqual(folded, [{ path: 'src/entry.js', before: baseSha, after: rebuiltSha }]);
  assert.deepEqual(selectDeletedSubagentChanges(folded), []);

  // If the rebuild restores identical bytes, net effect is no-op.
  const identical = foldSubagentMutationEvents(base, [
    { kind: 'delete', path: 'src/entry.js' },
    { kind: 'write', path: 'src/entry.js', sha256: baseSha },
  ]);
  assert.deepEqual(identical, []);
});

test('net-effect folding sorts and covers mixed sequences without duplicates', () => {
  const a = sha('a0'), b = sha('b0');
  const base = new Map([
    ['z.js', a],
    ['a.js', b],
    ['keep.js', sha('k')],
  ]);
  const current = new Map(base);
  current.delete('z.js');
  current.set('a.js', sha('b1'));
  current.set('new.js', sha('n'));
  const folded = foldSubagentNetChanges(base, current);
  assert.deepEqual(folded.map((c) => c.path), ['a.js', 'new.js', 'z.js']);
  assert.equal(folded[2].after, null);
  assert.equal(folded[0].before, b);
});

test('writePaths matcher is strict, normalized and rejects traversal/escape', () => {
  const scopes = ['src/game/', 'docs/contract.json'];
  assert.equal(isPathAllowedByWritePaths('src/game/a.ts', scopes), true);
  assert.equal(isPathAllowedByWritePaths('./src/game/a.ts', scopes), true);
  assert.equal(isPathAllowedByWritePaths('src\\game\\a.ts', scopes), true);
  assert.equal(isPathAllowedByWritePaths('docs/contract.json', scopes), true);
  assert.equal(isPathAllowedByWritePaths('docs/other.json', scopes), false);
  assert.equal(isPathAllowedByWritePaths('src/outside.ts', ['src/other/']), false);
  assert.equal(isPathAllowedByWritePaths('../etc/passwd', scopes), false);
  assert.equal(isPathAllowedByWritePaths('/etc/passwd', scopes), false);
  assert.equal(isPathAllowedByWritePaths('src/game/../../etc/passwd', scopes), false);
  assert.equal(isPathAllowedByWritePaths('', scopes), false);
  assert.equal(isPathAllowedByWritePaths(null, scopes), false);

  // A file scope must not authorize sibling-prefix paths.
  assert.equal(isPathAllowedByWritePaths('src/game', ['src/game']), true);
  assert.equal(isPathAllowedByWritePaths('src/game2', ['src/game']), false);

  assert.equal(normalizeSubagentScopePath('./src//a.ts'), 'src/a.ts');
  assert.equal(normalizeSubagentScopePath('src/dir/'), 'src/dir/');
  assert.equal(normalizeSubagentScopePath('../x'), null);
});

test('deleted file line counting handles trailing newline and empty files', () => {
  assert.equal(countSubagentFileLines(''), 0);
  assert.equal(countSubagentFileLines('a'), 1);
  assert.equal(countSubagentFileLines('a\n'), 1);
  assert.equal(countSubagentFileLines('a\nb'), 2);
  assert.equal(countSubagentFileLines('a\n\n'), 2);
});
