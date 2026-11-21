import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fingerprintRuntime } from '../apps/agent/runtime-identity.ts';
import { BROWSER_RUNTIME_FILES } from '../packages/shared/browser-runtime-assets.ts';
import { GoalObserver, goalEnvironment } from '../apps/agent/goal-observer.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import {
  attestGoalRecoveryHostSnapshot,
  readGoalFailureRecoveryJournal,
} from '../apps/agent/goal-failure-recovery.ts';
import { sealGoalRecoveryContext } from '../apps/agent/goal-recovery-active-context.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { Store } from '../packages/shared/store.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { CloudBootstrap, Run, Session } from '../packages/shared/types.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const workers = [
  'dist/runtime/file-worker.cjs',
  'dist/runtime/project-fingerprint-worker.cjs',
  'dist/runtime/goal-supervisor-worker.cjs',
  'dist/agent/isolation-broker.js',
  'dist/agent/engine-worker.js',
  'dist/plugins/game-assets.cjs',
  ...Object.values(BROWSER_RUNTIME_FILES),
  'apps/desktop/preload.cjs',
  'dist/runtime/frontend/threejs/three.mjs',
  'dist/runtime/frontend/threejs/manifest.json',
  'dist/runtime/web-guidance/skills/modern-web-guidance/modern-web.mjs',
  'dist/runtime/web-guidance/skills/modern-web-guidance/search.mjs',
  'dist/runtime/web-guidance/provenance.json',
];
async function fixture(
  fn: (root: string, put: (path: string, text: string) => Promise<void>) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'lm-runtime-identity-'));
  const put = async (path: string, text: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  };
  try {
    await put('apps/agent/server.ts', 'export const actualLoadedService = 1;\n');
    await put('apps/agent/runtime.ts', 'export const implementation = 1;\n');
    await put('packages/shared/contracts.ts', 'export const protocol = 1;\n');
    await put('dist/agent/index.js', 'export const loadedBundle = 1;\n');
    await put('host/node.bin', 'known executable bytes');
    for (const path of workers) await put(path, `actual fixed artifact ${path}`);
    await fn(root, put);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const options = (root: string) => ({
  entryFile: join(root, 'apps/agent/server.ts'),
  binaries: { node: join(root, 'host/node.bin') },
});

test('identical startup code and workers have identical content identity; the retained startup digest cannot silently become an edited disk version', () =>
  fixture(async (root, put) => {
    const startup = await fingerprintRuntime(options(root));
    assert.equal(startup.version, (await fingerprintRuntime(options(root))).version);
    assert.match(startup.version, /^[a-f0-9]{64}$/);
    assert.equal(startup.components.entry.status, 'verified');
    assert.equal(startup.components.entry.sha256, sha('export const actualLoadedService = 1;\n'));
    assert(Object.values(startup.components.workers).every((v) => v.status === 'verified'),
      JSON.stringify(startup.components.workers));
    assert.equal(startup.components.binaries.node.sha256, sha('known executable bytes'));
    assert(Object.isFrozen(startup) && Object.isFrozen(startup.components.sources));
    const oldVersion = startup.version;
    await put('apps/agent/runtime.ts', 'export const implementation = 2;\n');
    assert.equal(
      startup.version,
      oldVersion,
      'a running host retains its startup value until restart',
    );
    const restarted = await fingerprintRuntime(options(root));
    assert.notEqual(restarted.version, oldVersion);
    assert.notEqual(
      restarted.components.sources.code0.sha256,
      startup.components.sources.code0.sha256,
    );
    assert(
      !JSON.stringify(startup).includes(root),
      'runtime receipts contain only logical labels, statuses and hashes',
    );
  }));

test('source code, shared contract and actual fixed worker changes independently invalidate the runtime identity', () =>
  fixture(async (root, put) => {
    const baseline = await fingerprintRuntime(options(root));
    await put('packages/shared/contracts.ts', 'export const protocol = 2;\n');
    const shared = await fingerprintRuntime(options(root));
    assert.notEqual(shared.version, baseline.version);
    await put('dist/runtime/file-worker.cjs', 'actual replacement worker bytes');
    const fileWorker = await fingerprintRuntime(options(root));
    assert.notEqual(fileWorker.version, shared.version);
    assert.notEqual(
      fileWorker.components.workers.fileWorker.sha256,
      shared.components.workers.fileWorker.sha256,
    );
    await put('dist/runtime/project-fingerprint-worker.cjs', 'actual replacement fingerprint worker bytes');
    const fingerprintWorker = await fingerprintRuntime(options(root));
    assert.notEqual(fingerprintWorker.version, fileWorker.version);
    assert.notEqual(
      fingerprintWorker.components.workers.projectFingerprintWorker.sha256,
      fileWorker.components.workers.projectFingerprintWorker.sha256,
    );
    await put('dist/runtime/goal-supervisor-worker.cjs', 'actual replacement supervisor bytes');
    assert.notEqual((await fingerprintRuntime(options(root))).version, fingerprintWorker.version);
    const beforeAudio = await fingerprintRuntime(options(root));
    await put(
      BROWSER_RUNTIME_FILES.playtestAudioPage,
      '<script>actual replacement recorder implementation</script>',
    );
    const audio = await fingerprintRuntime(options(root));
    assert.equal(audio.components.workers.playtestAudioPage.status, 'verified');
    assert.notEqual(audio.version, beforeAudio.version);
  }));

test('bundled runs bind the loaded dist entry and desktop playtest/preload artifacts without scanning an unused source tree', () =>
  fixture(async (root, put) => {
    const compiled = { ...options(root), entryFile: join(root, 'dist/agent/index.js') };
    const startup = await fingerprintRuntime(compiled);
    assert.deepEqual(startup.components.sources, {});
    await put('apps/agent/runtime.ts', 'unused source tree edit');
    assert.equal((await fingerprintRuntime(compiled)).version, startup.version);
    await put('dist/agent/index.js', 'actual loaded bundle v2');
    const newBundle = await fingerprintRuntime(compiled);
    assert.notEqual(newBundle.version, startup.version);
    await put('apps/desktop/playtest-worker.cjs', 'actual screenshot worker v2');
    const worker = await fingerprintRuntime(compiled);
    assert.notEqual(worker.version, newBundle.version);
    await put('apps/desktop/playtest-observer-preload.cjs', 'actual input observer v2');
    const preload = await fingerprintRuntime(compiled);
    assert.notEqual(preload.version, worker.version);
    assert.notEqual(
      preload.components.workers.playtestPreload.sha256,
      worker.components.workers.playtestPreload.sha256,
    );
  }));

test('docs, credentials and hidden files never enter the source inventory, and source symlinks cannot escape into a user project', () =>
  fixture(async (root, put) => {
    const secretCanary = 'SECRET_REFERENCE_CANARY_NOT_RUNTIME_CODE';
    await put('apps/agent/docs/plan.ts', secretCanary);
    await put('apps/agent/.env', secretCanary);
    await put('apps/agent/server.key', secretCanary);
    await put('user-project/private.ts', secretCanary);
    const baseline = await fingerprintRuntime(options(root));
    await put('apps/agent/docs/plan.ts', 'different private document');
    await put('apps/agent/.env', 'different credential bytes');
    await put('apps/agent/server.key', 'different private key bytes');
    assert.equal((await fingerprintRuntime(options(root))).version, baseline.version);
    await symlink(join(root, 'user-project'), join(root, 'apps/agent/external-project'));
    const linked = await fingerprintRuntime(options(root));
    assert.equal(linked.components.sources.code0.status, 'symlink');
    await put('user-project/private.ts', 'changed outside authorized runtime roots');
    assert.equal((await fingerprintRuntime(options(root))).version, linked.version);
    await put('apps/agent/runtime.ts', 'known code changes despite an unverified link');
    assert.notEqual((await fingerprintRuntime(options(root))).version, linked.version);
    const receipt = JSON.stringify(linked);
    assert(!receipt.includes(secretCanary));
    assert(!receipt.includes('user-project') && !receipt.includes(root));
  }));

test('missing artifacts and explicit binaries are recorded conservatively; binaries are hashed without running them or reading an env/key path', () =>
  fixture(async (root, put) => {
    await rm(join(root, 'dist/agent/engine-worker.js'));
    await put('host/godot.bin', 'known Godot executable bytes');
    await put('host/.env', 'never-read-env-canary');
    const input = {
      ...options(root),
      binaries: {
        ...options(root).binaries,
        godot: join(root, 'host/godot.bin'),
        electron: join(root, 'host/not-installed'),
        env: join(root, 'host/.env'),
      },
    };
    const startup = await fingerprintRuntime(input);
    assert.deepEqual(startup.components.workers.engineWorker, { status: 'missing' });
    assert.deepEqual(startup.components.binaries.electron, { status: 'missing' });
    assert.deepEqual(startup.components.binaries.env, { status: 'excluded' });
    assert.equal(startup.components.binaries.godot.sha256, sha('known Godot executable bytes'));
    await put('host/godot.bin', 'known Godot executable v2');
    assert.notEqual((await fingerprintRuntime(input)).version, startup.version);
    await assert.rejects(
      fingerprintRuntime({ ...options(root), binaries: { '/private/path': 'ignored' } }),
      /logical names/,
    );
  }));

test('legacy goalEnvironment calls retain the exact old contract while an explicit runtime version binds otherwise identical environments', () => {
  const bootstrap = {
    model: { modelId: 'same-model', enabled: true, revision: 1 },
    permissions: { mode: 'full', revision: 1 },
    plugins: [],
    skills: [],
  } as unknown as CloudBootstrap;
  const old = sha(
    JSON.stringify({
      backend: 'https://backend.example.test',
      projectRevision: 1,
      model: bootstrap.model,
      permissions: bootstrap.permissions,
      plugins: [],
      skills: [],
    }),
  );
  assert.equal(goalEnvironment(bootstrap, 'https://backend.example.test', 1), old);
  assert.equal(goalEnvironment(bootstrap, 'https://backend.example.test', 1, undefined), old);
  const oldRuntime = goalEnvironment(
    bootstrap,
    'https://backend.example.test',
    1,
    sha('old runtime'),
  );
  const upgraded = goalEnvironment(
    bootstrap,
    'https://backend.example.test',
    1,
    sha('new runtime'),
  );
  assert.notEqual(oldRuntime, upgraded);
  assert.notEqual(oldRuntime, old);
  const backend1 = { ...bootstrap, runtimeVersion: sha('actual backend v1') };
  const backend2 = { ...bootstrap, runtimeVersion: sha('actual backend v2') };
  assert.notEqual(
    goalEnvironment(backend1, 'https://backend.example.test', 1, sha('host v1')),
    goalEnvironment(backend2, 'https://backend.example.test', 1, sha('host v1')),
  );
  assert.notEqual(
    goalEnvironment(backend1, 'https://backend.example.test', 1, sha('host v1')),
    goalEnvironment(backend1, 'https://backend.example.test', 1, sha('host v2')),
  );
  assert.equal(
    goalEnvironment(
      { ...bootstrap, runtimeVersion: 'unverified-model-report' },
      'https://backend.example.test',
      1,
    ),
    old,
  );
});

const owner = 'runtime-owner',
  session = 'runtime-session',
  project = 'runtime-project';
const cloud = (): CloudBootstrap => ({
  user: {
    id: owner,
    email: 'fixture@example.test',
    name: 'Fixture',
    role: 'member',
    status: 'active',
    createdAt: '2026-11-03T00:00:00Z',
  },
  model: {
    alias: 'ark',
    label: 'Fixture',
    modelId: 'unchanged-main-model',
    enabled: true,
    revision: 1,
  },
  permissions: { mode: 'full', revision: 1 },
  plugins: [],
  skills: [],
  assets: [],
  arkConfigured: false,
  demoAllowed: false,
});
async function goalFixture(
  root: string,
  fn: (ctx: {
    store: Store;
    workflows: WorkflowService;
    traces: TraceService;
    observer: (service: WorkflowService, runId: string, version: string) => GoalObserver;
    evidence: () => Promise<{ kind: 'file'; ref: string; sha256: string; summary: string }>;
    clock: () => number;
    advance: (ms: number) => void;
    fingerprintProject: () => Promise<EngineSnapshot>;
  }) => Promise<void>,
) {
  const store = new Store(join(root, 'goal.sqlite'));
  let clock = Date.now();
  const workflows = new WorkflowService(store, () => clock),
    traces = new TraceService(store);
  const observers: GoalObserver[] = [];
  const projectRoot = join(root, 'user-project');
  await mkdir(projectRoot, { recursive: true });
  await writeFile(join(projectRoot, 'scene.js'), 'actual unchanged game source');
  const executor = {
    file: async (path: string, writable: boolean, operation: string) => {
      assert.equal(path, projectRoot);
      assert.equal(writable, false);
      assert.equal(operation, 'fingerprint_project');
      const bytes = await readFile(join(projectRoot, 'scene.js'));
      const files = [{ path: 'scene.js', bytes: bytes.length, sha256: sha(bytes.toString()) }];
      return {
        files,
        totalBytes: bytes.length,
        sha256: sha(JSON.stringify(files)),
        excluded: [],
        excludedCount: 0,
      };
    },
  } as unknown as IsolatedExecutor;
  try {
    await fn({
      store,
      workflows,
      traces,
      clock: () => clock,
      advance: (ms) => {
        clock += ms;
      },
      fingerprintProject: () =>
        executor.file<EngineSnapshot>(projectRoot, false, 'fingerprint_project', {}),
      observer: (service, runId, version) => {
        const goal = service.goal(owner, session)!;
        traces.start({ owner, project, session, run: runId }, { goalId: goal.id });
        const observer = new GoalObserver({
          owner,
          session,
          run: runId,
          goal,
          root: projectRoot,
          backend: 'https://backend.example.test',
          projectRevision: 1,
          runtimeVersion: version,
          executor,
          workflows: service,
          traces,
          signal: new AbortController().signal,
          stop: () => {},
          collaboration: () => ({
            unresolvedChildren: 0,
            conflictedLeases: 0,
            contradictedChildren: 0,
          }),
        });
        observers.push(observer);
        return observer;
      },
      evidence: async () => ({
        kind: 'file',
        ref: 'scene.js',
        sha256: sha((await readFile(join(projectRoot, 'scene.js'))).toString()),
        summary: 'actual file read back by a read-only verifier fixture',
      }),
    });
  } finally {
    observers.forEach((observer) => observer.dispose());
    traces.close();
    store.close();
  }
}
const endedRun = (goalId: string, id: string): Run => ({
  id,
  goalId,
  sessionId: session,
  projectId: project,
  mode: 'ark',
  workMode: 'goal',
  status: 'completed',
  prompt: '保存真实产物并核验',
  text: 'fixture has actual file evidence, not a visual quality claim',
  startedAt: new Date().toISOString(),
});

test('a restarted host with changed worker identity clears old proof, reports environment drift and refuses old acceptance even with unchanged game, model and permissions', () =>
  fixture(async (root, put) =>
    goalFixture(
      root,
      async ({ workflows, store, observer, evidence, clock, advance, fingerprintProject }) => {
        const startup = await fingerprintRuntime(options(root));
        const created = workflows.create(owner, session, project, '保存实际文件并验收', 'ark', {
          evidencePolicy: 'artifact',
        });
        const sessions = new SessionService({
          store,
          key: Buffer.alloc(32, 1),
          normalize: (messages) => messages,
          checkRef: () => assert.fail('this fixture has no archived tool references'),
        });
        const originalRun: Run = {
          ...endedRun(created.id, 'old-main'),
          status: 'running',
          startedAt: new Date(clock()).toISOString(),
        };
        const originalSession: Session = {
          id: session,
          projectId: project,
          title: 'Actual runtime recovery fixture',
          messages: [
            {
              id: randomUUID(),
              role: 'user',
              text: originalRun.prompt,
              mode: 'ark',
              runId: originalRun.id,
              at: originalRun.startedAt,
            },
          ],
          transcript: [],
          activeRunId: originalRun.id,
          status: 'running',
          createdAt: originalRun.startedAt,
          updatedAt: originalRun.startedAt,
        };
        sessions.start(owner, originalSession, originalRun, () =>
          workflows.begin(owner, created.id, originalRun.id),
        );
        const old = observer(workflows, 'old-main', startup.version);
        await old.start(cloud());
        const checked = await old.acceptance([await evidence()], cloud());
        assert.equal(workflows.goal(owner, session)?.runtime?.verifiedEvidence.length, 1);
        await put('dist/runtime/file-worker.cjs', 'actually upgraded file worker');
        const upgraded = await fingerprintRuntime(options(root));
        assert.equal((await old.before('read_file', { path: 'scene.js' }, cloud())).allowed, true);
        assert.equal(
          workflows.goal(owner, session)?.runtime?.environmentVersion,
          goalEnvironment(cloud(), 'https://backend.example.test', 1, startup.version),
          'the loaded observer retains its startup identity even if a new disk fingerprint is computed',
        );
        const finishedRun: Run = {
          ...originalRun,
          status: 'completed',
          endedAt: new Date(clock()).toISOString(),
        };
        sessions.finish(
          owner,
          {
            ...originalSession,
            activeRunId: undefined,
            status: 'idle',
            messages: [
              ...originalSession.messages,
              {
                id: randomUUID(),
                role: 'assistant',
                text: finishedRun.text,
                mode: 'ark',
                runId: finishedRun.id,
                at: finishedRun.endedAt!,
              },
            ],
          },
          finishedRun,
          () => workflows.finishRun(owner, finishedRun),
        );
        const originalRunBytes = store.db
          .prepare("SELECT data FROM records WHERE kind='run' AND id=? AND owner=?")
          .get(finishedRun.id, owner)!.data;
        const restarted = new WorkflowService(store, clock);
        let restored = restarted.goal(owner, session)!;
        assert.equal(restored.status, 'interrupted');
        restored = restarted.control(owner, session, 'resume', restored.revision);
        assert.equal(restarted.failureRecovery(owner, session)?.status, 'waiting');
        assert.throws(() => restarted.begin(owner, restored.id, 'new-main'), /宿主核对仍在退避/);
        assert.deepEqual(restarted.due(), []);
        advance(Date.parse(restarted.failureRecovery(owner, session)!.nextCheckAt!) - clock() + 1);
        assert.deepEqual(
          restarted.due(),
          [],
          'elapsed backoff alone cannot start an unchecked Main',
        );
        const due = restarted.failureRecoveryDue().find((item) => item.sessionId === session)!;
        assert(due, 'only the actually due recovery may be claimed');
        const claim = restarted.claimFailureRecovery(owner, session, due.goalRevision, due.eventId);
        assert.throws(() => restarted.begin(owner, restored.id, 'new-main'), /宿主核对仍在退避/);
        assert.deepEqual(restarted.due(), []);
        const currentGoal = restarted.goal(owner, session)!;
        const oldRecovery = readGoalFailureRecoveryJournal(store, owner, currentGoal)!;
        assert.equal(
          oldRecovery.state.environmentVersion,
          goalEnvironment(cloud(), 'https://backend.example.test', 1, startup.version),
        );
        assert(restarted.runtimePolicy(owner, session));
        const sealed = sealGoalRecoveryContext({
          store,
          scope: {
            ownerId: owner,
            projectId: project,
            sessionId: session,
            goalId: currentGoal.id,
            runId: claim.sourceRunId,
            contractHash: currentGoal.contractHash!,
          },
        });
        assert.equal(sealed.verification.status, 'verified', sealed.verification.errorClass);
        assert(sealed.ref);
        const source = await fingerprintProject();
        const host = attestGoalRecoveryHostSnapshot({
          version: 1,
          goalId: currentGoal.id,
          projectId: project,
          sessionId: session,
          contractHash: currentGoal.contractHash!,
          sourceRunId: claim.sourceRunId,
          observedAt: new Date(clock()).toISOString(),
          sourceVersion: source.sha256,
          environmentVersion: goalEnvironment(
            cloud(),
            'https://backend.example.test',
            1,
            upgraded.version,
          ),
          connectivity: 'available',
          permissions: 'authorized',
          canonicalVerified: true,
          citationsVerified: sealed.verification.citationsVerified,
          quarantines: claim.quarantines,
          observationRefs: [sealed.ref],
        });
        restored = restarted.reconcileFailureRecovery(
          owner,
          session,
          currentGoal.revision,
          claim.claimId,
          host,
        );
        assert.equal(restarted.failureRecovery(owner, session)?.status, 'active');
        assert.equal(restarted.failureRecovery(owner, session)?.needsPlanRefresh, true);
        const activated = readGoalFailureRecoveryJournal(store, owner, restored)!;
        assert.equal(
          activated.state.claimUntil,
          undefined,
          'reconciliation releases its claim lease',
        );
        assert(restarted.due().some((item) => item.id === restored.id));
        assert.equal(activated.observation?.sourceVersion, source.sha256);
        assert.equal(activated.observation?.environmentVersion, host.environmentVersion);
        assert.notEqual(
          activated.observation?.environmentVersion,
          oldRecovery.state.environmentVersion,
        );
        assert.equal(
          store.db
            .prepare("SELECT data FROM records WHERE kind='run' AND id=? AND owner=?")
            .get(finishedRun.id, owner)!.data,
          originalRunBytes,
        );
        restarted.begin(owner, restored.id, 'new-main');
        const fresh = observer(restarted, 'new-main', upgraded.version);
        await fresh.start(cloud());
        restored = restarted.goal(owner, session)!;
        assert.equal(
          restored.runtime?.environmentVersion,
          goalEnvironment(cloud(), 'https://backend.example.test', 1, upgraded.version),
        );
        assert.equal(restored.runtime?.action, 'rebase');
        assert.equal(
          restarted.failureRecovery(owner, session)?.needsPlanRefresh,
          true,
          'fresh reconciliation records the environment drift and requires a new plan; observer.start need not duplicate its finding',
        );
        assert.deepEqual(restored.runtime?.verifiedEvidence, []);
        assert.throws(
          () => restarted.complete(owner, session, checked),
          /重新核对|当前源码和执行环境/,
        );
        assert.equal(restored.completion, undefined);
        assert.equal(
          (await fresh.before('write_file', { path: 'scene.js' }, cloud())).allowed,
          false,
        );
      },
    ),
  ));

test('actual local build and backend code fingerprints jointly bind the final candidate and a backend rebuild invalidates it before completion', () =>
  fixture(async (root, put) =>
    goalFixture(root, async ({ workflows, store, observer, evidence }) => {
      await put('apps/api/server.ts', 'actual backend service v1');
      const backendOptions = {
        ...options(root),
        entryFile: join(root, 'apps/api/server.ts'),
        sourceRoots: [join(root, 'apps/api'), join(root, 'packages/shared')],
      };
      const backend1 = await fingerprintRuntime(backendOptions),
        host = await fingerprintRuntime(options(root));
      const currentCloud = { ...cloud(), runtimeVersion: backend1.version };
      const created = workflows.create(owner, session, project, '保存文件并独立验收', 'ark', {
        evidencePolicy: 'artifact',
      });
      workflows.enableSupervision(owner, session);
      workflows.begin(owner, created.id, 'candidate-main');
      const current = observer(workflows, 'candidate-main', host.version);
      await current.start(currentCloud);
      const checked = await current.acceptance([await evidence()], currentCloud);
      const candidateGoal = workflows.complete(owner, session, checked);
      workflows.finishRun(owner, endedRun(created.id, 'candidate-main'));
      const review = workflows.startReview(
        owner,
        session,
        workflows.goal(owner, session)!.revision,
      );
      workflows.recordReview(owner, session, review.intent.id, {
        action: 'completion_candidate',
        candidateId: candidateGoal.supervision!.candidate!.id,
        summary: 'fixture approval still requires current host evidence',
      });
      await put('apps/api/server.ts', 'actual backend service v2');
      const backend2 = await fingerprintRuntime(backendOptions);
      assert.notEqual(backend2.version, backend1.version);
      assert.equal(
        (await fingerprintRuntime(options(root))).version,
        host.version,
        'the local build is unchanged',
      );
      const candidate = workflows.completionCandidate(owner, session)!;
      assert(
        candidate,
        'the independently approved candidate must still exist before host final validation',
      );
      assert.throws(
        () =>
          workflows.finalizeCandidate(owner, session, review.intent.id, {
            contractHash: candidate.contractHash,
            sourceRunId: candidate.sourceRunId,
            sourceVersion: candidate.sourceVersion,
            environmentVersion: goalEnvironment(
              { ...cloud(), runtimeVersion: backend2.version },
              'https://backend.example.test',
              1,
              host.version,
            ),
            evidence: candidate.evidence,
          }),
        /宿主当前源码、环境或实际证据/,
      );
      assert.equal(workflows.goal(owner, session)?.completion, undefined);
      assert.equal(workflows.goal(owner, session)?.status, 'reviewing');
      const restarted = new WorkflowService(store);
      assert.equal(restarted.goal(owner, session)?.status, 'interrupted');
      assert.equal(restarted.completionCandidate(owner, session), undefined);
      assert.deepEqual(restarted.due(), []);
    }),
  ));

test('upgrading runtime identity does not automatically revive a user-paused Goal or dispatch its preserved work', () =>
  fixture(async (root, put) =>
    goalFixture(root, async ({ workflows, store, observer, evidence }) => {
      const identity = await fingerprintRuntime(options(root));
      const created = workflows.create(owner, session, project, '保留暂停目标与真实证据', 'ark', {
        evidencePolicy: 'artifact',
      });
      workflows.begin(owner, created.id, 'paused-main');
      const current = observer(workflows, 'paused-main', identity.version);
      await current.start(cloud());
      await current.acceptance([await evidence()], cloud());
      const active = workflows.goal(owner, session)!;
      workflows.control(owner, session, 'pause', active.revision);
      workflows.finishRun(owner, { ...endedRun(created.id, 'paused-main'), status: 'cancelled' });
      const paused = workflows.goal(owner, session)!;
      await put('apps/desktop/playtest-worker.cjs', 'new actual desktop worker');
      assert.notEqual((await fingerprintRuntime(options(root))).version, identity.version);
      const restarted = new WorkflowService(store);
      assert.equal(restarted.goal(owner, session)?.status, 'paused');
      assert.equal(restarted.goal(owner, session)?.revision, paused.revision);
      assert.deepEqual(restarted.due(), []);
      assert.deepEqual(restarted.reviewDue(), []);
      assert.equal(restarted.goal(owner, session)?.completion, undefined);
    }),
  ));
