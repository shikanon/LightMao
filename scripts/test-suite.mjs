#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);

// Keep this list explicit: desktop state and slash commands exercise conversation
// behavior, while visual checks belong to the opt-in Electron suites.
const unitTests = new Set([
  'tests/lifecycle-model.test.ts',
  'tests/lifecycle-replay.test.ts',
  'tests/lifecycle-upload-replay.test.ts',
  'tests/capability-lifecycle.test.ts',
  'tests/reference-lifecycle.test.ts',
  'tests/terminal-runtime.test.ts',
  'tests/act-recovery.test.ts',
  'tests/task-requirements.test.ts',
  'tests/shell-output.test.ts',
  'tests/full-disk-files-native.test.ts',
  'tests/tool-call-identity.test.ts',
  'tests/tool-information.test.ts',
  // Agent execution, tools, cancellation and memory.
  'tests/act-loop-watchdog.test.ts',
  'tests/agent-runtime.test.ts',
  'tests/general-agent-guidance.test.ts',
  'tests/content-creation.test.ts',
  'tests/video-material-search.test.ts',
  'tests/video-material-peertube.test.ts',
  'tests/video-material-tools.test.ts',
  'tests/video-material-clips.test.ts',
  'tests/bundled-ffmpeg.test.ts',
  'tests/shell-processes.test.ts',
  'tests/shell-output.test.ts',
  'tests/shell-launcher.test.ts',
  'tests/windows-access.test.ts',
  'tests/shell-host.test.ts',
  'tests/subagent-role-skills.test.ts',
  'tests/skill-market.test.ts',
  'tests/skill-recording.test.ts',
  'tests/skill-recording-desktop-browser.test.ts',
  'tests/skill-rehearsal.test.ts',
  'tests/skill-narration.test.ts',
  'tests/music-search.test.ts',
  'tests/official-music.test.ts',
  'tests/capability-state.test.ts',
  'tests/collaboration-team-scope.test.ts',
  'tests/working-memory.test.ts',
  'tests/working-memory-media.test.ts',
  'tests/working-memory-research.test.ts',
  'tests/working-memory-web.test.ts',
  'tests/capability-loader.test.ts',
  'tests/capability-discovery.test.ts',
  'tests/capability-experience.test.ts',
  'tests/capability-experience-native.test.ts',
  'tests/capability-guides.test.ts',
  'tests/guided-tools.test.ts',
  'tests/skill-auto-install.test.ts',
  'tests/builtin-browser.test.ts',
  'tests/browser-download-batches.test.ts',
  'tests/browser-routing.test.ts',
  'tests/private-tool-archive.test.ts',
  'tests/tool-receipt-recovery.test.ts',
  'tests/operation-journal.test.ts',
  'tests/external-operation-evidence.test.ts',
  'tests/report-draft.test.ts',
  'tests/session-workspace.test.ts',
  'tests/workspace-exchange.test.ts',
  'tests/session-workspace-host.test.ts',
  'tests/act-progress.test.ts',
  'tests/archive-retention.test.ts',
  'tests/session-workspace-tools.test.ts',
  'tests/tool-call-identity.test.ts',
  'tests/tool-information.test.ts',
  'tests/page-guidance.test.ts',
  'tests/visual-recovery.test.ts',
  'tests/file-policy.test.ts',
  'tests/project-patch.test.ts',
  'tests/project-search.test.ts',
  'tests/project-search-context.test.ts',
  'tests/project-search-agent-policy.test.ts',
  'tests/trace-diff.test.ts',
  'tests/trace-timeline.test.ts',
  'tests/run-results.test.ts',
  'tests/session-notifications.test.ts',
  'tests/execution-feedback.test.ts',
  'tests/visual-artifacts.test.ts',
  'tests/visual-review.test.ts',
  'tests/general-verification.test.ts',
  'tests/general-acceptance.test.ts',
  'tests/memory-file-repairs.test.ts',
  'tests/game-act-recovery.test.ts',
  'tests/task-board.test.ts',
  'tests/personal-agent.test.ts',
  'tests/personal-goal-lifecycle.test.ts',
  'tests/personal-context.test.ts',
  'tests/personal-im.test.ts',
  'tests/voice-agent.test.ts',
  'tests/voice-control.test.ts',
  'tests/voice-realtime.test.ts',
  'tests/voice-service.test.ts',
  'tests/board-worktree.test.ts',
  'tests/agent-model-selection.test.ts',
  'tests/personal-model.test.ts',
  'tests/official-credentials.test.ts',
  'tests/model-context-policy.test.ts',
  'tests/model-request-budget.test.ts',
  'tests/model-routing.test.ts',
  'tests/model-protocol.test.ts',
  'tests/workflows.test.ts',
  'tests/structured-plan.test.ts',
  'tests/plan-execution.test.ts',
  'tests/main-source-history-selection.test.ts',
  'tests/workflow-tool-contracts.test.ts',
  'tests/progress-notes.test.ts',
  'tests/workflow-agent.test.ts',
  'tests/goal-supervision.test.ts',
  'tests/goal-tracking-alignment.test.ts',
  'tests/goal-evaluation.test.ts',
  'tests/goal-request-intent.test.ts',
  'tests/collaboration-cancellation.test.ts',
  'tests/tool-output-guard.test.ts',
  'tests/tool-working-set.test.ts',
  'tests/memory-execution.test.ts',
  'tests/markdown-tables.test.ts',
  'tests/conversation-paths.test.ts',
  'tests/trace-file.test.ts',
  'tests/memory-dream.test.ts',
  'tests/dream-schedule.test.ts',
  'tests/dream-revisions.test.ts',
  'tests/dream-delivery-review.test.ts',
  'tests/experience-exploration.test.ts',
  'tests/personal-dream.test.ts',
  'tests/project-dream-learning.test.ts',
  'tests/memory-impact.test.ts',
  'tests/project-memory-intent.test.ts',
  'tests/memory-history-hints.test.ts',
  'tests/project-memory-intake.test.ts',
  'tests/project-memory-copy.test.ts',
  'tests/project-skill-files.test.ts',
  'tests/project-memory-search.test.ts',
  'tests/memory-history-dedup.test.ts',
  'tests/desktop-rpc.test.ts',
  'tests/desktop-phone.test.ts',
  'tests/card.test.ts',
  'tests/phone-relay.test.ts',
  'tests/phone-files.test.ts',
  'tests/phone-media.test.ts',
  'tests/computer-use.test.ts',
  'tests/run-steering.test.ts',
  'tests/desktop-update.test.ts',
  'tests/system-permissions.test.ts',
  'tests/instance-switch.test.ts',
  'tests/site-updater.test.ts',
  'tests/portable-update.test.ts',
  'tests/publications.test.ts',
  'tests/resource-boards.test.ts',
  'tests/removed-channels.test.ts',
  // Streaming, drafts, history, compaction and recovery.
  'tests/web-auth.test.ts',
  'tests/desktop-session-state.test.ts',
  'tests/slash-composer.test.ts',
  'tests/session-runtime.test.ts',
  'tests/conversation-attachments.test.ts',
  'tests/local-attachments.test.ts',
  'tests/document-inventory.test.ts',
  'tests/attachment-context.test.ts',
  'tests/conversation-citations.test.ts',
  'tests/conversation-context-budget.test.ts',
  'tests/conversation-summary-policy.test.ts',
  'tests/conversation-summary-recovery.test.ts',
  'tests/conversation-recomposition.test.ts',
]);

// These end-to-end cases execute real project writes in the macOS sandbox.
if (process.platform === 'darwin') {
  unitTests.add('tests/isolation.test.ts');
  unitTests.add('tests/video-material-agent.test.ts');
  unitTests.add('tests/file-changes-native.test.ts');
  unitTests.add('tests/full-disk-files-native.test.ts');
  unitTests.add('tests/project-capability-recovery-native.test.ts');
  unitTests.add('tests/execution-feedback-native.test.ts');
  unitTests.add('tests/general-verification-native.test.ts');
  unitTests.add('tests/general-conversation-native.test.ts');
  unitTests.add('tests/general-verification-host-native.test.ts');
  unitTests.add('tests/project-memory-main-native.test.ts');
  unitTests.add('tests/project-search-agent.test.ts');
  unitTests.add('tests/memory-dream-native.test.ts');
  unitTests.add('tests/dream-delivery-native.test.ts');
  unitTests.add('tests/board-worktree-run.test.ts');
  unitTests.add('tests/sessions.test.ts');
  unitTests.add('tests/conversation-context.test.ts');
  unitTests.add('tests/subagent-intake.test.ts');
}

// Keep the existing backend checks in CI alongside the daily functional suite.
const regressionTests = new Set([
  'tests/model-protocol.test.ts',
  'tests/auth.test.ts',
  'tests/desktop-login.test.ts',
  'tests/account-billing.test.ts',
  'tests/wechat-pay.test.ts',
  'tests/backend-deployment.test.ts',
  'tests/expert-team-scope-agent.test.ts',
  'tests/official-market-disclosure.test.ts',
  'tests/reference-game-benchmark.test.ts',
  'tests/model-http-observation.test.ts',
]);

// Exercise authorization, delivery and recovery independently of the GUI.
// Keep the existing fast/native/media selections intact.
const coreTests = new Set([
  ...unitTests,
  ...regressionTests,
  'tests/card-assistant.test.ts',
  'tests/admin.test.ts',
  'tests/assets.test.ts',
  'tests/device-scheduler.test.ts',
  'tests/mcp.test.ts',
  'tests/projects.test.ts',
  'tests/goal-failure-recovery.test.ts',
  'tests/goal-parent-continuation.test.ts',
  'tests/goal-quality.test.ts',
  'tests/goal-recovery-context.test.ts',
  'tests/goal-review-authority.test.ts',
  'tests/goal-review-budget.test.ts',
]);
if (process.platform === 'darwin') {
  coreTests.add('tests/goal-coordinator.test.ts');
  coreTests.add('tests/task-recovery.test.ts');
  coreTests.add('tests/generations.test.ts');
  coreTests.add('tests/reference-frame-tools.test.ts');
}

const heavyPattern =
  /(?:godot|audio|video|media|browser|playtest|render|three|electron|desktop|asset|reference|perception|capture|image|engine|graphic|pixel|frame|sound|movie|recorder|visual)/i;

function option(name, fallback) {
  const equals = args.find((arg) => arg.startsWith(`${name}=`));
  if (equals) return equals.slice(name.length + 1);
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  return args[index + 1];
}

function hasFlag(name) {
  return args.includes(name);
}

function listTestFiles() {
  return readdirSync(join(root, 'tests'))
    .filter((name) => name.endsWith('.test.ts'))
    .sort()
    .map((name) => `tests/${name}`);
}

function classify(file) {
  const name = file.slice('tests/'.length);
  if (regressionTests.has(file)) return 'core';
  if (name.endsWith('-native.test.ts')) return 'native';
  if (heavyPattern.test(name)) return 'media';
  return 'fast';
}

function selectTier(files, tier) {
  if (tier === 'all') return files;
  if (tier === 'unit' || tier === 'core') {
    const selected = tier === 'unit' ? unitTests : coreTests;
    const missing = [...selected].filter((file) => !files.includes(file));
    if (missing.length) throw new Error('Missing test files: ' + missing.join(', '));
    return files.filter((file) => selected.has(file));
  }
  if (tier === 'fast') return files.filter((file) => classify(file) === 'fast');
  if (tier === 'native') return files.filter((file) => classify(file) === 'native');
  if (tier === 'media') return files.filter((file) => heavyPattern.test(file));
  throw new Error(`Unknown test tier: ${tier}`);
}

function gitLines(...gitArgs) {
  try {
    const output = execFileSync('git', gitArgs, { cwd: root, encoding: 'utf8' });
    return output
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function changedFiles() {
  const files = new Set([
    ...gitLines('diff', '--name-only', '--cached'),
    ...gitLines('diff', '--name-only'),
    ...gitLines('ls-files', '--others', '--exclude-standard'),
  ]);
  return [...files];
}

function relatedTests(paths, allTests) {
  const selected = new Set();
  const testSet = new Set(allTests);

  for (const path of paths) {
    if (path.startsWith('tests/') && path.endsWith('.test.ts') && testSet.has(path)) {
      selected.add(path);
      continue;
    }

    const base = path
      .split('/')
      .pop()
      ?.replace(/\.[^.]+$/, '');
    if (!base) continue;

    if (path.startsWith('apps/') || path.startsWith('packages/')) {
      const exact = `tests/${base}.test.ts`;
      if (testSet.has(exact)) selected.add(exact);
      for (const test of allTests) {
        const testName = test.slice('tests/'.length);
        if (testName.startsWith(`${base}-`) && testName.endsWith('.test.ts')) selected.add(test);
      }
    } else if (path.startsWith('scripts/')) {
      for (const test of allTests) {
        const testName = test.slice('tests/'.length);
        if (testName.includes(base)) selected.add(test);
      }
    }
  }

  return [...selected].sort();
}

function applyShard(files, shard) {
  if (!shard) return files;
  const match = /^(\d+)\/(\d+)$/.exec(shard);
  if (!match) throw new Error(`Invalid --shard value "${shard}", expected index/total`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (index < 1 || index > total || total < 1) throw new Error(`Invalid shard "${shard}"`);
  return files.filter((_, position) => position % total === index - 1);
}

const explicitFiles = args.filter((arg) => arg.startsWith('tests/') && arg.endsWith('.test.ts'));
const tier = option('--tier', explicitFiles.length ? 'all' : 'unit');
const concurrency = option('--concurrency', '4');
const shard = option('--shard', process.env.SHARD || '');
const namePattern = option('--test-name-pattern', '');
const reporter = option('--test-reporter', '');

let files = explicitFiles.length ? explicitFiles : selectTier(listTestFiles(), tier);

if (hasFlag('--changed')) {
  files = relatedTests(changedFiles(), listTestFiles());
}

files = applyShard(files, shard).filter((file) => existsSync(join(root, file)));

if (hasFlag('--list')) {
  console.log(files.join('\n'));
  process.exit(0);
}

if (files.length === 0) {
  console.log('No matching test files; nothing to run.');
  process.exit(0);
}

const testArgs = ['--import', 'tsx', '--test', `--test-concurrency=${concurrency}`];
if (namePattern) testArgs.push(`--test-name-pattern=${namePattern}`);
if (reporter) testArgs.push(`--test-reporter=${reporter}`);
testArgs.push(...files);

console.log(
  `Running ${files.length} test files (tier=${tier}, concurrency=${concurrency}${shard ? `, shard=${shard}` : ''})`,
);
execFileSync(process.execPath, testArgs, { cwd: root, stdio: 'inherit', env: process.env });
