import { test } from 'node:test';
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
