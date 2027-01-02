import { test } from 'node:test';
import type { UUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { Run } from '../packages/shared/types.ts';
import { ReportDraft } from '../apps/agent/report-draft.ts';
import { deleteArchivedSession } from '../apps/agent/archive-retention.ts';
import { SessionWorkspace, checkpointWorkspace, forkWorkspace } from '../apps/agent/session-workspace.ts';
import { ActProcessRecovery } from '../apps/agent/act-process-recovery.ts';
import assert from 'node:assert/strict';
import { isProjectAvailable } from '../packages/shared/project-state.ts';
import { mcpInstallCount, type CapabilityScope } from '../packages/shared/expert-teams.ts';
import { explore, uploadGraph } from './helpers/lifecycle.ts';

// Keep policy oracles independent of the production code. Each model has a
// positive progress witness as well as a deliberately broken policy (mutant).
// The service and browser tests exercise the same contracts at the API boundary.
const deep = process.env.LIGHTMAO_LIFECYCLE_DEEP === '1';

test('upload: all interruptions, lost receipts, deletion interleavings and identical retries', (t) => {
  const { states, edges } = uploadGraph();
  assert.equal(states, 12);
  assert.equal(edges.length, 20);
  t.diagnostic(states + ' reachable upload states, ' + edges.length + ' transitions');
  assert.throws(() => uploadGraph('orphan'), /begin → deleteFolder → receipt/);
  assert.throws(() => uploadGraph('duplicate'), /lostReceipt → retry/);
  assert.throws(() => uploadGraph('denyRetry'), /noWrite → reconcile → retry/);
  assert.throws(
    () =>
      explore(
        0,
        (s) => [['add', s + 1]],
        () => {},
        2,
      ),
    /Incomplete exploration/,
  );
});

test('binding: stale edits and select fallback cannot change the destination', (t) => {
  type State = {
    bound: 'A' | 'B';
    original: 'active' | 'archived' | 'revoked';
    draft: 'closed' | 'unchanged' | 'selected' | 'stale';
  };
  const graph = (fault?: 'fallback' | 'stale') =>
    explore<State>(
      { bound: 'A', original: 'active', draft: 'closed' },
      function* (s) {
        for (const original of ['active', 'archived', 'revoked'] as const)
          yield [original, { ...s, original }];
        yield ['open', { ...s, draft: 'unchanged' }];
        if (s.draft === 'closed') return;
        if (s.draft !== 'stale') yield ['select B', { ...s, draft: 'selected' }];
        yield ['other editor saves', { ...s, draft: 'stale' }];
        const change =
          s.draft === 'selected' ||
          (fault === 'fallback' && s.original !== 'active') ||
          (fault === 'stale' && s.draft === 'stale');
        yield ['save', { ...s, bound: change ? 'B' : s.bound, draft: 'closed' }];
      },
      ({ before, event, after }) => {
        if (event === 'save' && before.draft !== 'selected')
          assert.equal(after.bound, before.bound, 'implicit move');
        const available = isProjectAvailable({
          status: after.original === 'archived' ? 'archived' : 'active',
          access: after.original === 'revoked' ? 'revoked' : 'write',
        });
        assert.equal(available, after.original === 'active');
      },
    );
  const { states, edges } = graph();
  t.diagnostic(states + ' reachable binding states, ' + edges.length + ' transitions');
  assert.ok(
    edges.some((e) => e.event === 'save' && e.before.bound === 'A' && e.after.bound === 'B'),
  );
  for (const mutant of ['fallback', 'stale'] as const)
    assert.throws(() => graph(mutant), /implicit move/);
});

test('board: an archived or paused lane cannot claim work; recovery never replays a started task', (t) => {
  // Under sustained capacity and fair dispatch, each eligible tick must
  // decrease the number of pending items. A stop with an uncertain outcome
  // explicitly requires a decision and is outside this progress condition.
  type State = {
    archived: boolean;
    paused: boolean;
    capacity: boolean;
    accepted: number;
    started: number;
    uncertain: boolean;
  };
  const depth = deep ? 8 : 2;
  const graph = (fault?: 'append' | 'replay' | 'stall') =>
    explore<State>(
      { archived: false, paused: false, capacity: true, accepted: 0, started: 0, uncertain: false },
      function* (s) {
        yield ['archive/restore', { ...s, archived: !s.archived }];
        yield ['toggle pause', { ...s, paused: !s.paused }];
        yield ['toggle capacity', { ...s, capacity: !s.capacity }];
        if (s.accepted < depth && (!s.archived || fault === 'append'))
          yield ['enqueue', { ...s, accepted: s.accepted + 1 }];
        if (
          s.started < s.accepted &&
          !s.paused &&
          !s.archived &&
          s.capacity &&
          !s.uncertain &&
          fault !== 'stall'
        ) {
          yield ['tick', { ...s, started: s.started + 1 }];
          yield ['disconnect after claim', { ...s, started: s.started + 1, uncertain: true }];
        } else yield ['tick', s];
        if (s.uncertain)
          yield [
            'restart',
            fault === 'replay' ? { ...s, started: s.started - 1, uncertain: false } : s,
          ];
      },
      ({ before: b, after: a, event }) => {
        if (b.archived) assert.equal(a.accepted, b.accepted, 'archived append');
        assert.ok(a.started >= b.started && a.started <= a.accepted, 'claim lost');
        if (b.paused || b.archived || b.uncertain || !b.capacity)
          assert.equal(a.started, b.started);
        else if (event === 'tick' && b.accepted > b.started)
          assert.equal(a.started, b.started + 1, 'no progress');
      },
    );
  const { states, edges } = graph();
  t.diagnostic(states + ' reachable queue states, ' + edges.length + ' transitions');
  assert.ok(edges.some((e) => e.after.started === depth));
  assert.throws(() => graph('append'), /archived append/);
  assert.throws(() => graph('replay'), /claim lost/);
  assert.throws(() => graph('stall'), /no progress/);
});

test('media: distinguish missing original, decoder failure, cloud deletion and pending receipts', (t) => {
  type Media = {
    phase: 'empty' | 'receiving' | 'decode' | 'failed' | 'ready';
    original: boolean;
    slots: number;
    cloud: 'absent' | 'confirmed' | 'trash';
    cached: boolean;
  };
  const graph = (fault?: 'leak' | 'stale' | 'retry') =>
    explore<Media>(
      { phase: 'empty', original: false, slots: 0, cloud: 'absent', cached: false },
      function* (s) {
        if (s.phase === 'empty') yield ['attach', { ...s, phase: 'receiving', slots: 1 }];
        if (s.phase === 'receiving') {
          yield ['abort', { ...s, phase: 'failed', slots: fault === 'leak' ? 1 : 0 }];
          yield ['receive', { ...s, phase: 'decode', original: true }];
        }
        if (s.phase === 'decode') {
          yield ['decoder error', { ...s, phase: 'failed' }];
          yield ['finish', { ...s, phase: 'ready' }];
        }
        if (s.phase === 'failed')
          yield [
            'retry',
            fault === 'retry' ? s : { ...s, phase: s.original ? 'decode' : 'receiving', slots: 1 },
          ];
        if (s.phase === 'ready' && s.cloud === 'absent')
          yield ['transfer', { ...s, cloud: 'confirmed', cached: true }];
        if (s.cloud === 'confirmed') yield ['trash', { ...s, cloud: 'trash' }];
        if (s.cached)
          yield ['validate', { ...s, cached: fault === 'stale' || s.cloud === 'confirmed' }];
      },
      ({ before, after, event }) => {
        assert.equal(
          after.slots,
          Number(after.original || after.phase === 'receiving'),
          'phantom slot',
        );
        if (event === 'retry')
          assert.equal(after.phase, before.original ? 'decode' : 'receiving', 'stuck retry');
        if (event === 'validate')
          assert.equal(after.cached, after.cloud === 'confirmed', 'stale receipt');
      },
    );
  const { states, edges } = graph();
  t.diagnostic(states + ' reachable media states, ' + edges.length + ' transitions');
  assert.ok(edges.some((e) => e.event === 'validate' && !e.after.cached));
  assert.throws(() => graph('leak'), /phantom slot/);
  assert.throws(() => graph('retry'), /stuck retry/);
  assert.throws(() => graph('stale'), /stale receipt/);
});

test('quotas: time, scope changes and permanent uninstalls release only their own slots', (t) => {
  const scopes: CapabilityScope[] = [
    { kind: 'global' },
    { kind: 'project', projectId: 'A' },
    { kind: 'project', projectId: 'B' },
    { kind: 'expert-team', expertTeamId: 'game-godot' },
  ];
  type Slot = { scope: number; paused: boolean };
  type State = { devices: number[]; quota: number; plugins: Slot[] };
  const count = deep ? 3 : 2;
  const graph = (fault?: 'expiry' | 'scope' | 'pause') =>
    explore<State>(
      {
        devices: [0, 0],
        quota: 0,
        plugins: Array.from({ length: count }, () => ({ scope: -1, paused: false })),
      },
      function* (s) {
        for (let i = 0; i < s.devices.length; i++) {
          if (s.devices[i])
            yield ['revoke', { ...s, devices: s.devices.with(i, 0), quota: s.quota - 1 }];
          yield [
            'grant',
            { ...s, devices: s.devices.with(i, 2), quota: s.quota + Number(!s.devices[i]) },
          ];
        }
        yield [
          'tick',
          {
            ...s,
            devices: s.devices.map((v) => Math.max(0, v - 1)),
            quota: s.quota - (fault === 'expiry' ? 0 : s.devices.filter((v) => v === 1).length),
          },
        ];
        for (const [i, p] of s.plugins.entries()) {
          for (const scope of scopes.keys())
            yield ['install/move', { ...s, plugins: s.plugins.with(i, { ...p, scope }) }];
          if (p.scope >= 0) {
            yield ['toggle', { ...s, plugins: s.plugins.with(i, { ...p, paused: !p.paused }) }];
            yield [
              'uninstall',
              {
                ...s,
                plugins: s.plugins.with(i, { scope: -1, paused: fault === 'pause' && p.paused }),
              },
            ];
          }
        }
      },
      ({ after: s }) => {
        assert.equal(s.quota, s.devices.filter(Boolean).length, 'expired device counted');
        assert.ok(
          s.plugins.every((p) => p.scope >= 0 || !p.paused),
          'dangling pause',
        );
        const installed = s.plugins
          .filter((p) => p.scope >= 0)
          .map((p) => ({ projectId: 'A', scope: scopes[p.scope] }));
        for (const [index, scope] of scopes.entries())
          assert.equal(
            fault === 'scope' ? installed.length : mcpInstallCount(installed, scope),
            s.plugins.filter((p) => p.scope === index).length,
            'scope leaked',
          );
      },
    );
  const { states, edges } = graph();
  t.diagnostic(states + ' reachable quota states, ' + edges.length + ' transitions');
  assert.equal(states, 9 * 9 ** count);
  assert.throws(() => graph('expiry'), /expired device counted/);
  assert.throws(() => graph('scope'), /scope leaked/);
  assert.throws(() => graph('pause'), /dangling pause/);
});

test('delivery: a draft cannot substitute for terminal receipts from both commands', async (t) => {
  type Job = 'running' | 'exited' | 'failed' | 'timed_out' | 'read';
  type State = { jobs: Job[]; reconsider: boolean };
  const graph = (skipLast = false) =>
    explore<State>(
      { jobs: ['running', 'running'], reconsider: false },
      function* (s) {
        for (const [i, job] of s.jobs.entries()) {
          if (job === 'running') {
            for (const status of ['exited', 'failed', 'timed_out'] as const)
              yield [status, { ...s, jobs: s.jobs.with(i, status) }];
          } else if (job !== 'read') yield ['manual read', { ...s, jobs: s.jobs.with(i, 'read') }];
        }
        const jobs = s.jobs.map((v, i) => (v === 'running' || (skipLast && i === 1) ? v : 'read'));
        yield ['stop', { jobs, reconsider: s.jobs.some((v) => v !== 'read') }];
      },
      ({ before, after, event }) => {
        if (event !== 'stop') return;
        assert.equal(
          !after.reconsider,
          before.jobs.every((v) => v === 'read'),
        );
        assert.ok(
          after.jobs.every((v) => v === 'read' || v === 'running'),
          'missed terminal job',
        );
      },
    );
  assert.throws(() => graph(true), /missed terminal job/);
  const { states, edges } = graph();
  const stops = edges.filter((e) => e.event === 'stop');
  const pid = (i: number): UUID => `10000000-0000-4000-8000-00000000000${i}`;
  assert.ok(stops.some((e) => !e.after.reconsider));
  for (const { before, after, path } of stops) {
    // Replay the entire stop boundary using the production recovery logic.
    // Running jobs are waiting for input, so this check needs no real timer.
    const pending = new Map(
      before.jobs.flatMap((status, i) =>
        status === 'read'
          ? []
          : [
              [
                pid(i),
                {
                  process_id: pid(i),
                  status,
                  purpose: 'command' as const,
                  interactive: status === 'running',
                  elapsed_ms: 1,
                  total_chars: 4,
                  exit_code: status === 'exited' ? 0 : status === 'failed' ? 7 : null,
                },
              ] as const,
            ],
      ),
    );
    const recovery = new ActProcessRecovery(
      {
        async waitForSettlement() {
          assert.fail('must not wait on interactive input or already available receipts');
        },
        async acceptance() {
          return { blocked: [...pending.keys()], services: [] };
        },
        pendingReceipts() {
          return [...pending.values()];
        },
      },
      { owner: 'test', project: 'p', session: 's', run: 'r', root: '.' },
    );
    const decision = await recovery.check(new AbortController().signal, async (jobs) =>
      jobs.map((job) => {
        assert.ok(pending.delete(job.process_id));
        return {
          ...job,
          ref: 'r_' + job.process_id,
          failed: job.status !== 'exited',
          has_more: false,
        };
      }),
    );
    assert.equal(decision?.action === 'continue', after.reconsider, path.join(' → '));
    assert.deepEqual(
      [...pending.keys()],
      after.jobs.flatMap((v, i) => (v === 'running' ? [pid(i)] : [])),
    );
  }
  t.diagnostic(
    states +
      ' reachable process states, ' +
      edges.length +
      ' transitions, ' +
      stops.length +
      ' stop replays',
  );
});

test('session workspace: archive, fork, edit, delete and late saves preserve visible snapshots', async (t) => {
  type Status = 'active' | 'archived' | 'deleted';
  type State = { parent: Status; child: 'absent' | Status; version: number; snapshot: number };
  type Action =
    | 'edit'
    | 'fork'
    | 'archive'
    | 'restore'
    | 'archive child'
    | 'restore child'
    | 'delete'
    | 'delete child'
    | 'late save';
  const initial: State = { parent: 'active', child: 'absent', version: 1, snapshot: 0 };
  const hasChild = (s: State) => s.child === 'active' || s.child === 'archived';
  const graph = (fault?: 'future' | 'referenced' | 'resurrection') =>
    explore<State, Action>(
      initial,
      function* (s) {
        if (s.parent === 'active') {
          if (s.version === 1)
            yield [
              'edit',
              { ...s, version: 2, snapshot: fault === 'future' && hasChild(s) ? 2 : s.snapshot },
            ];
          if (s.child === 'absent') yield ['fork', { ...s, child: 'active', snapshot: 1 }];
          yield ['archive', { ...s, parent: 'archived' }];
        }
        if (s.parent === 'archived') {
          yield ['restore', { ...s, parent: 'active' }];
          yield [
            'delete',
            hasChild(s) && fault !== 'referenced' ? s : { ...s, parent: 'deleted', version: 0 },
          ];
        }
        if (s.child === 'active') yield ['archive child', { ...s, child: 'archived' }];
        if (s.child === 'archived') {
          yield ['restore child', { ...s, child: 'active' }];
          yield ['delete child', { ...s, child: 'deleted', snapshot: 0 }];
        }
        if (s.parent !== 'active')
          yield [
            'late save',
            fault === 'resurrection' ? { ...s, parent: 'active', version: 2 } : s,
          ];
      },
      ({ before, after, event }) => {
        if (event === 'late save') assert.deepEqual(after, before, 'obsolete writer');
        if (hasChild(after)) {
          assert.notEqual(after.parent, 'deleted', 'deleted with a dependent');
          assert.equal(after.snapshot, 1, 'future content in historical fork');
        }
        if (event === 'delete' && !hasChild(before))
          assert.equal(after.version, 0, 'exclusive content retained');
        if (event === 'restore' || event === 'archive') assert.equal(after.version, before.version);
      },
    );
  assert.throws(() => graph('future'), /future content in historical fork/);
  assert.throws(() => graph('referenced'), /deleted with a dependent/);
  assert.throws(() => graph('resurrection'), /obsolete writer/);
  const { states, edges } = graph();
  assert(edges.some((e) => e.after.child === 'deleted' && e.after.parent === 'deleted'));
  t.diagnostic(states + ' states, replaying ' + edges.length + ' workspace transitions');

  // Independent database identities let each edge replay its shortest
  // prefix against real storage. No simulated scheduler or model is used.
  const dir = await mkdtemp(join(tmpdir(), 'workspace-model-'));
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const db = store.db;
  const confirmation = { revision: 1, archivedAt: '2026-01-01T00:00:00.000Z' };
  for (const [index, edge] of edges.entries()) {
    const owner = 'owner-' + index;
    const parent = 'parent-' + index,
      child = 'child-' + index,
      project = 'project';
    const workspace = (sessionId: string) =>
      new SessionWorkspace(store, dir, {
        ownerId: owner,
        projectId: project,
        sessionId,
      });
    const change = (id: string, archived: boolean) =>
      store.put('session', owner, {
        id,
        projectId: project,
        ...(id === child && { parentId: parent }),
        ...(archived && confirmation),
      });
    change(parent, false);
    const ws = workspace(parent);
    const item = ws.capture('file', 'work.md', 'v1');
    checkpointWorkspace(db, owner, parent, 'turn');
    const path = edge.path.join(' → ');
    for (const event of edge.path) {
      switch (event) {
        case 'edit':
          ws.capture('file', 'work.md', 'v2', item);
          break;
        case 'fork':
          change(child, false);
          forkWorkspace(db, owner, project, parent, child, new Set(['turn']));
          break;
        case 'archive':
          change(parent, true);
          break;
        case 'restore':
          change(parent, false);
          break;
        case 'archive child':
          change(child, true);
          break;
        case 'restore child':
          change(child, false);
          break;
        case 'late save':
          assert.throws(() => ws.capture('file', 'late.md', 'late'), /封存|删除/, path);
          break;
        case 'delete child':
          deleteArchivedSession(db, owner, child, confirmation);
          break;
        case 'delete': {
          const erase = () => deleteArchivedSession(db, owner, parent, confirmation);
          if (store.get('session', child, owner))
            assert.throws(erase, { code: 'SESSION_IN_USE' }, path);
          else erase();
          break;
        }
      }
    }
    const expected = edge.after;
    assert.equal(!!store.get('session', parent, owner), expected.parent !== 'deleted', path);
    assert.equal(!!store.get('session', child, owner), hasChild(expected), path);
    const version = (id: string) =>
      db
        .prepare('SELECT version FROM workspace_heads WHERE owner=? AND session_id=?')
        .get(owner, id)?.version ?? 0;
    assert.equal(version(parent), expected.version, path);
    assert.equal(version(child), expected.snapshot, path);
    if (expected.version)
      assert.equal(
        ws.text({ id: item.id, version: expected.version }),
        'v' + expected.version,
        path,
      );
    if (expected.snapshot) assert.equal(workspace(child).text(item), 'v1', path);
  }
});

test('workspace delivery: an approval cannot survive a newer file or different requirements', async (t) => {
  type Stage = 'draft' | 'reviewing' | 'accepted' | 'stale' | 'delivered';
  type Action = 'review' | 'accept' | 'deliver' | 'edit' | 'amend' | 'change constraints';
  type State = {
    file: number;
    requirements: number;
    stage: Stage;
    checkedFile: number;
    checkedRequirements: number;
  };
  const initial: State = {
    file: 1,
    requirements: 1,
    stage: 'draft',
    checkedFile: 0,
    checkedRequirements: 0,
  };
  const graph = (fault?: 'file' | 'requirements' | 'late') =>
    explore<State, Action>(
      initial,
      function* (s) {
        if (s.stage === 'delivered' || s.stage === 'stale') return;
        if (s.file === 1) yield ['edit', { ...s, file: 2 }];
        if (s.requirements === 1) {
          yield ['amend', { ...s, requirements: 2 }];
          // The revision can stay the same while constraint extraction is still settling.
          yield ['change constraints', { ...s, requirements: 3 }];
        }
        if (s.stage === 'draft') {
          yield [
            'review',
            { ...s, stage: 'reviewing', checkedFile: s.file, checkedRequirements: s.requirements },
          ];
          return;
        }
        const current =
          (fault === 'file' || s.file === s.checkedFile) &&
          (fault === 'requirements' || s.requirements === s.checkedRequirements);
        if (s.stage === 'reviewing')
          yield ['accept', { ...s, stage: current ? 'accepted' : 'stale' }];
        if (s.stage === 'accepted')
          yield ['deliver', { ...s, stage: current || fault === 'late' ? 'delivered' : 'stale' }];
      },
      ({ after, event }) => {
        if (event !== 'accept' && event !== 'deliver') return;
        const valid =
          after.file === after.checkedFile && after.requirements === after.checkedRequirements;
        assert.equal(after.stage !== 'stale', valid, 'approval for the wrong inputs');
      },
    );
  for (const fault of ['file', 'requirements', 'late'] as const)
    assert.throws(() => graph(fault), /approval for the wrong inputs/);
  const { states, edges } = graph();
  const transitions = edges.filter((e) => e.event === 'accept' || e.event === 'deliver');
  assert(transitions.some((e) => e.after.stage === 'delivered' && e.after.file === 2));
  t.diagnostic(
    states +
      ' review states, ' +
      edges.length +
      ' transitions, ' +
      transitions.length +
      ' acceptance boundary replays',
  );
  const dir = await mkdtemp(join(tmpdir(), 'workspace-review-'));
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  for (const [i, edge] of transitions.entries()) {
    const scope = {
      ownerId: 'owner',
      projectId: 'project',
      sessionId: 'session-' + i,
      runId: 'run-' + i,
    };
    const files = new SessionWorkspace(store, dir, scope);
    const report = new ReportDraft(files);
    const run: Run = {
      id: scope.runId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      mode: 'demo',
      startedAt: new Date().toISOString(),
      status: 'running',
      prompt: 'write a report',
      text: '',
      requirements: { revision: 1, messageIds: ['first'], constraints: [] },
    };
    let head = files.capture('report', 'report.md', 'first');
    const path = edge.path.join(' → ');
    for (const step of edge.path) {
      if (step === 'edit') head = files.capture('report', 'report.md', 'second', head);
      if (step === 'amend')
        run.requirements = { revision: 2, messageIds: ['first', 'second'], constraints: [] };
      if (step === 'change constraints')
        run.requirements!.constraints.push({
          action: 'deliver',
          value: 'require',
          quote: 'write a report',
          messageId: 'first',
        });
      if (step === 'review') {
        report.select(head);
        run.text = report.begin(undefined, run);
      }
      if (step === 'accept' || step === 'deliver') {
        const action = () => {
          if (step === 'accept') return report.review(run, 'accepted', []);
          run.status = 'completed';
          report.deliver(run);
        };
        if (step === edge.event && edge.after.stage === 'stale') assert.throws(action, path);
        else action();
      }
    }
    const receipt = store.db
      .prepare('SELECT version FROM workspace_delivery WHERE owner=? AND session_id=?')
      .get(scope.ownerId, scope.sessionId);
    assert.equal(
      receipt?.version,
      edge.after.stage === 'delivered' ? edge.after.file : undefined,
      path,
    );
    assert.equal(files.text(head), edge.after.file === 1 ? 'first' : 'second', path);
  }
});
