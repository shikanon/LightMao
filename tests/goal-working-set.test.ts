import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { goalWorkingSet, goalWorkingSetByteLimit } from '../apps/agent/goal-working-set.ts';
import {
  browserReferenceRepairSite,
  claimExecutionFocus,
  executionFocusAllows,
  goalExecutionFocus,
  hasExecutionFocus,
  motionClockRepairSite,
  plannedBrowserPlaytestStep,
  plannedRepairReadPriority,
  type GoalExecutionFocus,
} from '../apps/agent/goal-execution-focus.ts';
import { mainProgressContext } from '../apps/agent/main-progress-context.ts';
import { mainReviewSnapshot } from '../apps/agent/goal-review-host.ts';
import type { AgentGoal, ChatMessage, Run } from '../packages/shared/types.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

test('explicit active browser verification can reuse input without a file edit target', () => {
  const step = {
    id: 'verify',
    status: 'in_progress' as const,
    text: '对当前源码真实浏览器试玩：布阵、战斗、胜利与下一关',
    acceptance: '真实输入及各阶段截图',
  };
  const source = hash('current source');
  assert(plannedBrowserPlaytestStep(step, source));
  assert(plannedBrowserPlaytestStep({ ...step, text: '运行 run_browser_playtest' }, source));
  assert(!plannedBrowserPlaytestStep({ ...step, text: '查看浏览器试玩日志' }, source));
  assert(!plannedBrowserPlaytestStep({ ...step, text: '浏览器试玩日志：确认旧证据' }, source));
  assert(!plannedBrowserPlaytestStep({ ...step, text: '对当前源码真实浏览器试玩：当前源码 deadbeef' }, source));
  assert(!plannedBrowserPlaytestStep({ ...step, status: 'pending' }, source));
  assert(!plannedBrowserPlaytestStep({ ...step, editTarget: { path: 'src/game.js' } }, source));
});

function fixture(t: { after: (fn: () => void) => void }, suppliedText?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'lightmao-working-set-'));
  const store = new Store(join(dir, 'test.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'current' };
  const sourceText = suppliedText ?? 'PREFIX\nfunction drawBattle() { return 42; }\nSUFFIX';
  const fileSha = hash(sourceText),
    path = 'src/render.js';
  const files = [{ path, sha256: fileSha, bytes: Buffer.byteLength(sourceText) }];
  const source = {
    files,
    totalBytes: files[0].bytes,
    sha256: hash(JSON.stringify(files)),
    excluded: [],
    excludedCount: 0,
  };
  const goal = {
    id: 'goal',
    objective: '继续实现并验证实际游戏',
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    currentRunId: scope.runId,
    contractHash: hash('contract'),
  } as AgentGoal;
  const recentMain: ChatMessage[] = [];
  const archive = new ToolContextArchive(store);
  let count = 0;
  const addRun = (id = 'previous', overrides: Partial<Run> = {}) => {
    const run = {
      id,
      goalId: goal.id,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      status: 'completed',
      endedAt: '2026-11-05T01:00:00Z',
      ...overrides,
    } as Run;
    store.put('run', scope.ownerId, run);
    recentMain.push({
      id: 'visible-' + id,
      role: 'assistant',
      text: 'Historical claims require verification',
      runId: id,
      at: run.endedAt!,
      mode: 'ark',
    });
    return run;
  };
  addRun();
  const file = (run = 'previous', offset = 7, limit = 39, firstLine?: number, requested = path) => {
    const end = Math.min(sourceText.length, offset + limit);
    const text = sourceText.slice(offset, end);
    const header = {
      path,
      sha256: fileSha,
      offset,
      totalChars: sourceText.length,
      nextOffset: end < sourceText.length ? end : null,
    };
    return archive.save(
      { ...scope, runId: run },
      { id: 'file-' + count++, name: 'read_file',
        arguments: { path: requested, limit, ...(firstLine === undefined ? { offset } : { line: firstLine }) } },
      {
        content: [
          {
            type: 'text',
            text:
              JSON.stringify(header) +
              '\n<file_contents untrusted="true">\n' +
              text +
              '\n</file_contents>',
          },
        ],
        details: {
          filePage: true,
          inspection: { path, fileSha256: fileSha, offset, end, totalChars: sourceText.length },
        },
      },
      false,
      '2026-11-05T01:00:00Z',
    );
  };
  const search = (query: string, positive = false) => {
    const charOffset = sourceText.indexOf(query),
      snippetOffset = 0;
    const result = {
      protocolVersion: 'project-search-v1',
      scope: { path: '.', textOnly: true, resumed: false, enumerationComplete: true },
      querySha256: hash(JSON.stringify({ protocolVersion: 'project-search-v1', query, path: '.' })),
      offsetEncoding: 'utf16-code-units',
      matches: positive
        ? [
            {
              path,
              fileSha256: fileSha,
              line: 2,
              charOffset,
              matchLength: query.length,
              totalChars: sourceText.length,
              snippetOffset,
              snippetEnd: sourceText.length,
              snippet: sourceText,
            },
          ]
        : [],
      complete: true,
      truncated: false,
      stoppedBy: null,
      next: null,
    };
    return archive.save(
      { ...scope, runId: 'previous' },
      { id: 'search-' + count++, name: 'search_project', arguments: { query } },
      {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        details: { projectSearch: true },
      },
      false,
      '2026-11-05T01:00:00Z',
    );
  };
  const read = () => goalWorkingSet({ store, scope, goal, source, recentMain });
  return {
    store,
    scope,
    goal,
    source,
    sourceText,
    fileSha,
    path,
    recentMain,
    file,
    search,
    addRun,
    read,
  };
}

test('absolute file reads are only reusable under the recorded project root', (t) => {
  const f = fixture(t);
  const root = join(tmpdir(), 'project-a');
  f.addRun('bound', { deliveryRoot: root });
  f.file('previous', 7, 39, undefined, join(root, f.path));
  f.file('bound', 7, 39, undefined, join(tmpdir(), 'project-b', f.path));
  assert.equal(f.read().entries.length, 0);
  f.file('bound', 7, 39, undefined, join(root, f.path));
  assert.equal(f.read().entries.length, 1);
});

test('a same-source browser ReferenceError binds an exact line read even when the declaration is missing', (t) => {
  const prefix = 'const uiScale = 1;\n';
  const body = 'function frame() {\n' + '  drawWorld();\n'.repeat(15) + '  paintSigil();\n}\n';
  const f = fixture(t, prefix + body);
  const target = { path: f.path, symbol: 'paintSigil' };
  const failed = {
    id: 'failed-browser',
    status: 'failed' as const,
    rendering: 'browser-window' as const,
    sourceSha256: f.source.sha256,
    endedAt: '2026-11-05T01:00:00Z',
    error: '浏览器运行错误：Uncaught ReferenceError: paintSigil is not defined at src/render.js:18:3',
  };
  const site = browserReferenceRepairSite(failed, f.source, target);
  assert.deepEqual(site, { ...target, line: 18, fileSha256: f.fileSha, playtestId: failed.id });
  assert.equal(browserReferenceRepairSite({ ...failed, sourceSha256: hash('old') }, f.source, target), undefined);
  assert.equal(browserReferenceRepairSite({ ...failed, status: 'passed' }, f.source, target), undefined);
  assert.equal(browserReferenceRepairSite(failed, f.source, { ...target, symbol: 'unrelated' }), undefined);
  assert.equal(browserReferenceRepairSite(failed, f.source, { ...target, path: 'another.js' }), undefined);
  const config = {
    key: 'verified-reference-failure',
    tools: ['read_file', 'edit_file', 'record_progress'],
    canEdit: (path: string) => path === f.path,
    canReadTarget: () => true,
    plannedRepairs: [{ step: '修复运行时未解析的标识符', editTarget: target, planRevision: 7, runtimeSite: site }],
  };
  f.file('previous', prefix.length, 4000);
  const located = goalExecutionFocus({ ...config, workingSet: f.read() });
  assert(located);
  assert.deepEqual(located.read, { path: f.path, line: 2, limit: 4000 });
  assert.equal(located.runtimeSite?.line, 18);
  assert(!executionFocusAllows(located, 'edit_file', { path: f.path, expectedSha256: f.fileSha, oldText: body }));
  const read = f.file('previous', prefix.length, 4000, 2);
  f.file('previous', prefix.length, 4000);
  const workingSet = f.read();
  const page = workingSet.entries.find(({ ref }) => ref === read.id)!;
  assert.equal(page.firstLine, 2);
  assert.equal(page.contents, body);
  assert.equal(plannedRepairReadPriority(config.plannedRepairs)(page), 4);
  const repair = goalExecutionFocus({ ...config, workingSet });
  assert(repair);
  assert.equal(repair.read, undefined);
  assert.equal(repair.editable[0].ref, read.id);
  assert(executionFocusAllows(repair, 'edit_file', { path: f.path, expectedSha256: f.fileSha, oldText: '  paintSigil();' }));
  assert(!executionFocusAllows(repair, 'edit_file', { path: f.path, expectedSha256: f.fileSha, oldText: prefix }));
  assert(!executionFocusAllows(repair, 'edit_file', { path: f.path, expectedSha256: hash('old'), oldText: '  paintSigil();' }));
  assert.equal(goalExecutionFocus({ ...config, workingSet, canEdit: () => false }), undefined);
});

test('a verified zero-draw motion step reads the actual call before exposing a focused edit', (t) => {
  const first = 'function drawFx(dt) {\n  age += dt;\n  ctx.drawImage(image, 0, 0);\n}\n';
  const middle = '// other rendering code\n'.repeat(20);
  const call = '  drawFx();';
  const f = fixture(t, first + middle + 'function paint() {\n' + call + '\n}\n');
  const manifest = { path: 'assets/effect/manifest.json', sha256: hash('{}'), bytes: 2 };
  f.source.files.push(manifest);
  f.source.sha256 = hash(JSON.stringify(f.source.files));
  const target = { path: f.path, contextPaths: [manifest.path] };
  const job = {
    id: 'observed-zero-draw', status: 'passed' as const, rendering: 'browser-window' as const,
    sourceSha256: f.source.sha256, endedAt: '2026-11-05T01:00:00Z', inputActions: 1,
    motionProbe: { manifestPath: manifest.path, manifestSha256: manifest.sha256 },
    motionTimeline: { status: 'recorded' as const, sha256: hash('sample'), bytes: 6,
      observedCalls: 0, retainedCalls: 0, bindingProtocol: 'playtest-prepared-motion-v2' as const },
  };
  const finding = { path: f.path, fileSha256: f.fileSha, callee: 'drawFx', caller: 'paint',
    parameter: 'dt', parameterPosition: 1, suppliedArguments: 0, declarationLine: 1,
    clockUpdateLine: 2, callLine: 26, callColumn: 3 };
  const observation = {
    reason: 'draw-unobserved' as const, evidenceSha256: job.motionTimeline.sha256, observedCalls: 0,
    distinctFrames: 0, byteMatchedAtlasFiles: 1, byteMatchedFrameFiles: 0, findings: [finding],
  };
  const site = motionClockRepairSite(job, f.source, target, observation);
  assert(site?.motionClock);
  assert.equal(motionClockRepairSite({ ...job, sourceSha256: hash('old') }, f.source, target, observation), undefined);
  assert.equal(motionClockRepairSite(job, f.source, { path: f.path }, observation), undefined);
  assert.equal(motionClockRepairSite(job, f.source, target, {
    ...observation, findings: [finding, { ...finding, callLine: 27 }],
  }), undefined);
  const repeated = { ...job, motionTimeline: { ...job.motionTimeline, observedCalls: 40, retainedCalls: 40 } };
  const single = { ...observation, reason: 'single-frame' as const, observedCalls: 40, distinctFrames: 1, spanMs: 600 };
  assert.equal(motionClockRepairSite(repeated, f.source, target, single)?.motionClock?.reason, 'single-frame');
  assert.equal(motionClockRepairSite(repeated, f.source, target, { ...single, spanMs: 50 }), undefined);
  assert.equal(motionClockRepairSite(repeated, f.source, target, { ...single, evidenceSha256: hash('old') }), undefined);
  const config = {
    key: 'verified-motion-clock', tools: ['read_file', 'edit_file', 'record_progress'],
    canEdit: (path: string) => path === f.path, canReadTarget: () => true,
    plannedRepairs: [{ step: '接入已准备的动画', editTarget: target, runtimeSite: site, planRevision: 1 }],
  };
  f.file('previous', 0, first.length, 1);
  const pending = goalExecutionFocus({ ...config, workingSet: f.read() });
  assert(pending);
  assert.deepEqual(pending.read, { path: f.path, line: 10, limit: 4000 });
  const readOnly = { ...config, tools: ['read_file'], canEdit: () => false,
    plannedRepairs: [{ ...config.plannedRepairs[0], clockReadOnly: true }] };
  const readFocus = goalExecutionFocus({ ...readOnly, workingSet: f.read() });
  assert(readFocus);
  assert.deepEqual(readFocus.read, pending.read);
  assert.deepEqual(readFocus.tools, ['read_file']);
  const offset = f.sourceText.split('\n').slice(0, 9).join('\n').length + 1;
  const archived = f.file('previous', offset, 4000, 10);
  const workingSet = f.read();
  assert.equal(goalExecutionFocus({ ...readOnly, workingSet }), undefined);
  const page = workingSet.entries.find(({ ref }) => ref === archived.id)!;
  assert.equal(plannedRepairReadPriority(config.plannedRepairs)(page), 4);
  workingSet.entries.push({ ...page, path: manifest.path, fileSha256: manifest.sha256,
    contents: '{}', offset: 0, end: 2, totalChars: 2, ref: 'verified-manifest' });
  const repair = goalExecutionFocus({ ...config, workingSet });
  assert.equal(repair?.editable[0].ref, archived.id);
  assert(repair && executionFocusAllows(repair, 'edit_file', { path: f.path, expectedSha256: f.fileSha, oldText: call }));
  assert(!executionFocusAllows(repair, 'edit_file', { path: f.path, expectedSha256: f.fileSha, oldText: '  age += dt;' }));
});

test('a failed wire claim permits one bounded source read retry and leaves effectful claims single-use', (t) => {
  const f = fixture(t);
  const owner = f.scope.ownerId;
  const run = f.addRun('read-first', { status: 'running', endedAt: undefined });
  const read: GoalExecutionFocus = {
    key: 'pinned-read', sourceVersion: f.source.sha256, tools: ['read_file'],
    editable: [], contextPages: [], text: '',
    read: { path: f.path, line: 2, limit: 4000 },
  };
  assert(claimExecutionFocus(f.store, owner, run.id, read));
  assert(hasExecutionFocus(f.store, owner, read.key));
  assert(!claimExecutionFocus(f.store, owner, 'read-next', read));
  f.store.put('run', owner, { ...run, status: 'failed', endedAt: '2026-11-05T01:00:00Z' });
  assert(!hasExecutionFocus(f.store, owner, read.key));
  assert(!claimExecutionFocus(f.store, owner, run.id, read));
  const next = f.addRun('read-next', { status: 'interrupted' });
  assert(claimExecutionFocus(f.store, owner, next.id, read));
  assert(hasExecutionFocus(f.store, owner, read.key));
  assert(!claimExecutionFocus(f.store, owner, 'read-third', read));
  const effect: GoalExecutionFocus = {
    ...read, key: 'pinned-replay', read: undefined, tools: ['run_browser_playtest'],
    replay: { replayOf: 'rules', expectedSourceSha256: f.source.sha256 },
  };
  assert(claimExecutionFocus(f.store, owner, run.id, effect));
  assert(hasExecutionFocus(f.store, owner, effect.key));
  assert(!claimExecutionFocus(f.store, owner, next.id, effect));
});

test('handoff retains exact source-bound code, locations, paging and history refs without a full history scan', (t) => {
  const f = fixture(t),
    page = f.file(),
    found = f.search('drawBattle', true),
    missing = f.search('drawBackground');
  f.search('drawBackground'); // deduplicate identical historical queries
  f.store.list = () => {
    throw Error('A working set must never scan all owner records');
  };
  const result = f.read(),
    entries = result.entries;
  const code = entries.find((entry) => entry.ref === page.id)!;
  assert.equal(code.contents, f.sourceText.slice(7, 46));
  assert.equal(code.offset, 7);
  assert.equal(code.end, 46);
  assert.equal(code.nextOffset, 46);
  assert.equal(code.fileSha256, f.fileSha);
  assert.equal(code.currentFileVerified, true);
  assert(
    entries.some(
      (entry) => entry.ref === found.id && (entry.matches as any[])[0].charOffset === 16,
    ),
  );
  const negative = entries.filter((entry) => entry.query === 'drawBackground');
  assert.equal(negative.length, 1);
  assert.equal(negative[0].provesCurrentAbsence, false);
  assert.equal(negative[0].historicalOnly, true);
  assert.equal(result.grantsProgress, false);
  assert.equal(result.grantsAcceptance, false);
  const { sha256, ...body } = result;
  assert.equal(sha256, hash(JSON.stringify(body)));
  assert.notEqual(
    negative[0].ref,
    missing.id,
    'latest duplicate supplies the retained archive ref',
  );
});

test('a changed file invalidates old code and positive search snippets; empty scans remain historical hints', (t) => {
  const f = fixture(t);
  f.file();
  f.search('drawBattle', true);
  f.search('drawBackground');
  f.source.files[0].sha256 = hash('new source bytes');
  f.source.sha256 = hash(JSON.stringify(f.source.files));
  const result = f.read();
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].historicalOnly, true);
  assert.equal(result.entries[0].provesCurrentAbsence, false);
  assert.equal(result.rejected, 2);
});

test('an older verified declaration named by the repair plan takes priority within the same byte budget', (t) => {
  const f = fixture(t, 'function drawBattle() {}\n' + 'x'.repeat(9000));
  const target = f.file('previous', 0, 1300);
  f.file('previous', 1500, 2300);
  f.file('previous', 4200, 2300);
  f.file('previous', 6700, 2300);
  const options = {
    store: f.store,
    scope: f.scope,
    goal: f.goal,
    source: f.source,
    recentMain: f.recentMain,
    maxBytes: 4096,
  };
  assert(!goalWorkingSet(options).entries.some((entry) => entry.ref === target.id));
  const ranked = goalWorkingSet({
    ...options,
    prioritizeRead: plannedRepairReadPriority(['统一 drawBattle 的卡牌布局']),
  });
  assert.equal(ranked.entries[0].ref, target.id);
  assert.equal(ranked.entries[0].currentFileVerified, true);
  assert.equal(ranked.candidateLimits.bytes, options.maxBytes);
});

test('ordinary small-file reads retain exact content; large originals keep a bounded page with its true cursor', (t) => {
  for (const sourceText of ['function drawBattle() { return 7; }', '角色雪原动画'.repeat(2000)]) {
    const f = fixture(t, sourceText);
    const detail = new ToolContextArchive(f.store).save(
      { ...f.scope, runId: 'previous' },
      { id: 'whole-file', name: 'read_file', arguments: { path: f.path } },
      {
        content: [{ type: 'text', text: JSON.stringify(sourceText) }],
        details: {
          inspection: {
            path: f.path,
            fileSha256: f.fileSha,
            offset: 0,
            end: sourceText.length,
            totalChars: sourceText.length,
          },
        },
      },
      false,
      '2026-11-05T01:00:00Z',
    );
    const entry = f.read().entries[0];
    assert.equal(entry.ref, detail.id);
    assert.equal(entry.contents, sourceText.slice(0, 4000));
    assert.equal(entry.nextOffset, sourceText.length > 4000 ? 4000 : null);
    assert.equal(entry.totalChars, sourceText.length);
    assert.equal(entry.currentFileVerified, true);
  }
});

test('foreign Goal/session, running Main, invisible child, unknown or tampered payloads cannot enter a working set', (t) => {
  const f = fixture(t);
  for (const [id, overrides] of [
    ['foreign-goal', { goalId: 'another-goal' }],
    ['foreign-session', { sessionId: 'another-session' }],
    ['running', { status: 'running' }],
  ] as [string, Partial<Run>][]) {
    f.addRun(id, overrides);
    f.file(id);
  }
  f.file('invisible-child');
  const tampered = f.file();
  f.store.put('tool-payload', f.scope.ownerId, { id: tampered.id, text: 'TAMPERED_PRIVATE_TEXT' });
  const unknown = f.file();
  f.store.put('tool-detail', f.scope.ownerId, { ...unknown, state: 'unknown' });
  assert.deepEqual(f.read().entries, []);
  assert(!JSON.stringify(f.read()).includes('TAMPERED_PRIVATE_TEXT'));
});

test('working set budget bounds entire records, retaining refs instead of slicing source into invalid JSON', (t) => {
  const f = fixture(t, '雪原角色源码🦊'.repeat(2000));
  for (let i = 0; i < 8; i++) f.file('previous', i * 100, 4000);
  const large = f.read();
  assert(large.omitted > 0, 'actual large UTF8 source pages exercise the byte budget');
  assert(Buffer.byteLength(JSON.stringify(large)) <= 32000);
  for (const entry of large.entries)
    assert.equal(entry.contents, f.sourceText.slice(entry.offset as number, entry.end as number));
  for (let i = 0; i < 80; i++) f.search('不存在的函数' + i + '🦊'.repeat(50));
  const result = f.read();
  assert(Buffer.byteLength(JSON.stringify(result)) <= 32000);
  assert(result.entries.length <= 16, 'bounded per-Run indexed candidates');
  for (const entry of result.entries) assert.match(entry.ref, /^[a-f0-9]{64}$/);
  assert.throws(() =>
    goalWorkingSet({
      store: f.store,
      scope: { ...f.scope, projectId: 'wrong' },
      goal: f.goal,
      source: f.source,
      recentMain: f.recentMain,
    }),
  );
});

test('the byte budget charges the actual escaped system section for HTML-heavy code', (t) => {
  const f = fixture(t, '<'.repeat(16000));
  for (let i = 0; i < 12; i++) f.file('previous', i * 100, 4000);
  const result = f.read();
  assert(result.omitted > 0);
  assert(result.entries.some((entry) => entry.contents === '<'.repeat(4000)));
  const actualSection = JSON.stringify(result).replaceAll('<', '\\u003c');
  assert(Buffer.byteLength(actualSection) <= 32000);
});

test('a report can retain the current running Main read without admitting other running or child contexts', (t) => {
  const f = fixture(t);
  f.addRun('current', { status: 'running', endedAt: undefined });
  const page = f.file('current');
  f.addRun('another-running', { status: 'running', endedAt: undefined });
  f.file('another-running');
  f.file('invisible-child');
  assert.equal(f.read().entries.length, 0, 'recovery still excludes running contexts by default');
  const result = goalWorkingSet({ ...f, includeCurrentRun: true, maxBytes: 16000 });
  assert.deepEqual(
    result.entries.map((entry) => entry.ref),
    [page.id],
  );
  assert.equal(result.entries[0].contents, f.sourceText.slice(7, 46));
  assert(Buffer.byteLength(JSON.stringify(result).replaceAll('<', '\\u003c')) <= 16000);
  assert.equal(result.grantsAcceptance, false);
  f.store.put('run', f.scope.ownerId, {
    ...f.store.get<Run>('run', 'current', f.scope.ownerId)!,
    goalId: 'foreign',
  });
  assert.equal(goalWorkingSet({ ...f, includeCurrentRun: true }).entries.length, 0);
});

test('Main reports retain exact current read semantics but stale snapshots and source changes cannot become facts', (t) => {
  const f = fixture(t);
  f.addRun('current', { status: 'running', endedAt: undefined });
  const page = f.file('current');
  f.goal.runtime = { sourceVersion: f.source.sha256 } as AgentGoal['runtime'];
  const report = () => {
    const messages = mainProgressContext(f.store, f.scope, f.goal, undefined, [], {
      source: f.source,
    });
    return JSON.parse(messages[1].content as string).receipt;
  };
  const read = report().currentReadWorkingSet;
  assert.equal(read.entries[0].ref, page.id);
  assert.equal(read.entries[0].contents, f.sourceText.slice(7, 46));
  assert.equal(read.entries[0].fileSha256, f.fileSha);
  assert.equal(read.grantsProgress, false);
  assert.equal(read.grantsAcceptance, false);
  assert(!JSON.stringify(mainReviewSnapshot(f.goal, undefined, [])).includes('drawBattle'));
  f.source.files[0].sha256 = hash('changed source');
  f.source.sha256 = hash(JSON.stringify(f.source.files));
  assert.equal(report().currentReadWorkingSetUnavailable, true);
  assert.equal(report().currentReadWorkingSet, undefined);
  assert.equal(report().operations[0].recordedState, 'completed');
  f.goal.runtime!.sourceVersion = f.source.sha256;
  assert.equal(report().currentReadWorkingSet.entries.length, 0);
  assert.equal(report().currentReadWorkingSet.rejected, 1);
});

test('the report-specific budget counts escaped Unicode pages and refuses invalid limits', (t) => {
  const f = fixture(t, '角色源码<🦊'.repeat(2000));
  f.addRun('current', { status: 'running', endedAt: undefined });
  for (let index = 0; index < 6; index++) f.file('current', index * 200, 2000);
  const result = goalWorkingSet({ ...f, includeCurrentRun: true, maxBytes: 16000 });
  assert(result.entries.length > 0);
  assert(result.omitted > 0);
  assert(Buffer.byteLength(JSON.stringify(result).replaceAll('<', '\\u003c')) <= 16000);
  for (const maxBytes of [0, 1000, 96001, NaN, 16000.5])
    assert.throws(() => goalWorkingSet({ ...f, maxBytes }));
});

test('Main working-set capacity follows the bounded physical model window, not its advertised million tokens', () => {
  for (const modelId of [
    'deepseek-v4-1-flash-261017',
    'kimi-k3-1-pro-261024',
    'doubao-seed-evolving',
  ]) {
    assert.equal(goalWorkingSetByteLimit({ modelId, contextWindowTokens: 1_024_000 }), 63476);
    assert.equal(goalWorkingSetByteLimit({ modelId, contextWindowTokens: 64000 }), 14976);
  }
  assert.equal(
    goalWorkingSetByteLimit({ modelId: 'small-model', contextWindowTokens: 32768 }),
    7168,
  );
  assert.equal(
    goalWorkingSetByteLimit({ modelId: 'small-model', contextWindowTokens: 8192 }),
    4096,
  );
});

test('a long Main handoff retains verified pages that the fixed pool lost; a smaller model evicts only the projection', (t) => {
  const f = fixture(t, 'function step() { return 42; }\n'.repeat(1300));
  const pages = Array.from({ length: 12 }, (_, index) => f.file('previous', index * 3000, 3000));
  const originals = pages.map((page) => f.store.get('tool-payload', page.id, f.scope.ownerId));
  const fixed = f.read();
  assert(fixed.omitted > 0);
  assert(!fixed.entries.some((entry) => entry.ref === pages[0].id));
  const maxBytes = goalWorkingSetByteLimit({
    modelId: 'deepseek-v4-1-flash-261017',
    contextWindowTokens: 1_024_000,
  });
  const expanded = goalWorkingSet({ ...f, maxBytes });
  assert.equal(expanded.omitted, 0);
  assert.equal(expanded.entries.length, 12);
  for (const [index, page] of pages.entries()) {
    const entry = expanded.entries.find((item) => item.ref === page.id)!;
    assert.equal(entry.contents, f.sourceText.slice(index * 3000, (index + 1) * 3000));
    assert.equal(entry.offset, index * 3000);
    assert.equal(entry.end, (index + 1) * 3000);
    assert.equal(entry.fileSha256, f.fileSha);
    assert.equal(entry.payloadSha256, page.sha256);
  }
  assert(Buffer.byteLength(JSON.stringify(expanded).replaceAll('<', '\\u003c')) <= maxBytes);
  const narrowBytes = goalWorkingSetByteLimit({
    modelId: 'small-model',
    contextWindowTokens: 64000,
  });
  const narrowed = goalWorkingSet({ ...f, maxBytes: narrowBytes });
  assert(narrowed.omitted > fixed.omitted);
  assert(Buffer.byteLength(JSON.stringify(narrowed).replaceAll('<', '\\u003c')) <= narrowBytes);
  assert.deepEqual(
    pages.map((page) => f.store.get('tool-payload', page.id, f.scope.ownerId)),
    originals,
  );
  assert.equal(expanded.grantsProgress, false);
  assert.equal(expanded.grantsAcceptance, false);
  f.source.files[0].sha256 = hash('source changed');
  f.source.sha256 = hash(JSON.stringify(f.source.files));
  assert.equal(goalWorkingSet({ ...f, maxBytes }).entries.length, 0);
});
