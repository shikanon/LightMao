import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { EngineJob, ToolDetail } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { engineDiagnostics, engineRunSchema } from './engine-runner.ts';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => hash(JSON.stringify(v));
export interface SubagentGodotSourceCheck {
  protocol: 'subagent-godot-source-check-v1';
  path: string;
  sourceSha256: string;
  status: 'passed' | 'faults';
  jobId: string;
  toolDetailRef: string;
  toolDetailSha256: string;
  logSha256: string;
  scope: 'native-compiler-only';
  interfaceSemantics: 'unverified';
  grantsAcceptance: false;
}
const covers = (scope: string, path: string) =>
  scope === path || scope.endsWith('/') && path.startsWith(scope);

/** Authenticate an original child tool, not requested arguments or model prose.
 * sourceSha256 is the whole snapshot, so a changed dependency invalidates it.
 * Reading a historical seal proves compiler provenance only, never gameplay. */
export function readSubagentGodotSourceCheck(
  store: Pick<Store, 'get'>, owner: string, task: SubAgentTask, ref: string,
  sourceSha256?: string,
): SubagentGodotSourceCheck | undefined {
  try {
    const detail = store.get<ToolDetail>('tool-detail', ref, owner);
    const payload = store.get<{ id: string; text: string }>('tool-payload', ref, owner);
    if (!detail || detail.id !== ref || detail.ownerId !== owner ||
      detail.projectId !== task.id || detail.sessionId !== task.id ||
      detail.runId !== task.runtimeAttempt?.id || detail.name !== 'run_godot' ||
      !['completed', 'failed'].includes(detail.state) ||
      ref !== hash(`${task.id}\0${detail.runId}\0${detail.toolCallId}`) ||
      payload?.id !== ref || hash(payload.text) !== detail.sha256) return;
    const original = JSON.parse(payload.text);
    const input = engineRunSchema.parse({
      ...original.arguments, requestId: `${detail.runId}:${detail.toolCallId}`,
    });
    if (input.action !== 'check_script' || !input.script ||
      !task.writePaths.some(p => covers(p, input.script!)) ||
      original.isError !== detail.isError) return;
    const output = JSON.parse(original.result.content.filter((p: any) => p.type === 'text')
      .map((p: any) => p.text ?? '').join('\n'));
    const { source, logRef, ...publicResult } = output;
    const job = store.get<EngineJob & { inputHash: string; connectionRevision: number;
      workerPid?: number; enginePid?: number }>('engine-job', output.id, owner);
    if (!job || job.id !== output.id || job.projectId !== task.id ||
      job.runId !== detail.runId || job.action !== 'check_script' ||
      job.requestId !== input.requestId || job.script !== input.script ||
      job.stage !== 'finished' || !job.endedAt || source !== 'godot-engine' ||
      logRef !== job.id || (original.result.details?.failed === true) !== detail.isError ||
      detail.isError !== (job.status !== 'completed')) return;
    const { inputHash, connectionRevision, workerPid, enginePid, ...publicJob } = job;
    if (digest(publicResult) !== digest(publicJob) || inputHash !== digest(input) ||
      !Number.isSafeInteger(connectionRevision) || connectionRevision < 1 ||
      workerPid !== undefined || enginePid !== undefined) return;
    const requestKey = hash(`${task.id}\0${detail.runId}\0${input.requestId}`);
    const request = store.get<{ id: string; jobId: string; inputHash: string }>(
      'engine-request', requestKey, owner);
    if (request?.id !== requestKey || request.jobId !== job.id || request.inputHash !== inputHash) return;
    const snapshot = store.get<EngineSnapshot & { id: string }>('engine-input', job.id, owner);
    if (!snapshot || snapshot.id !== job.id || digest(snapshot.files) !== snapshot.sha256 ||
      snapshot.sha256 !== job.snapshot?.sha256 ||
      sourceSha256 !== undefined && sourceSha256 !== snapshot.sha256 ||
      snapshot.files.length !== job.snapshot.fileCount ||
      snapshot.totalBytes !== job.snapshot.totalBytes ||
      snapshot.excludedCount !== job.snapshot.excludedCount ||
      snapshot.files.reduce((n, f) => n + f.bytes, 0) !== snapshot.totalBytes ||
      snapshot.files.some((f, i, files) => i > 0 && files[i - 1].path >= f.path) ||
      !snapshot.files.some(f => f.path === input.script) ||
      snapshot.files.find(f => f.path === task.sourceBinding?.contractPath)?.sha256 !==
        task.sourceBinding?.contractSha256) return;
    const log = store.get<{ id: string; text: string }>('engine-log', job.id, owner);
    const match = log?.id === job.id &&
      /^\n\[check_script \/ stdout\]\n([\s\S]*)\n\[check_script \/ stderr\]\n([\s\S]*)\n$/u.exec(log.text);
    if (!match || job.phases.length !== 1 || job.phases[0].name !== 'check_script' ||
      job.phases[0].signal !== null || job.artifacts.length ||
      !/^[a-f0-9]{64}$/u.test(job.executableSha256)) return;
    const diagnostics = engineDiagnostics(match[1], match[2]), phase = job.phases[0];
    if (diagnostics.errorCount !== phase.errorCount || diagnostics.warningCount !== phase.warningCount ||
      digest(diagnostics.diagnostics) !== digest(job.diagnostics)) return;
    const passed = job.status === 'completed' && job.verification === 'process_only' &&
      phase.code === 0 && phase.errorCount === 0 && !job.error && !job.code;
    const faults = job.status === 'failed' && job.code === 'engine_failed' &&
      (phase.errorCount > 0 || phase.code !== null && phase.code !== 0);
    if (!passed && !faults) return;
    return {
      protocol: 'subagent-godot-source-check-v1', path: input.script,
      sourceSha256: snapshot.sha256, status: passed ? 'passed' : 'faults',
      jobId: job.id, toolDetailRef: ref, toolDetailSha256: detail.sha256,
      logSha256: hash(log!.text), scope: 'native-compiler-only',
      interfaceSemantics: 'unverified', grantsAcceptance: false,
    };
  } catch { /* Unavailable, corrupt or foreign original evidence remains unknown. */ }
}

/** The host records only original archived tool results. A later failed check
 * supersedes an earlier success for that path; recovery reuses the same attempt
 * archives without executing any tool or granting another checkpoint. */
export class SubagentGodotSourceChecks {
  private checks = new Map<string, SubagentGodotSourceCheck>();
  constructor(private store: Pick<Store, 'get'>, private owner: string,
    private task: SubAgentTask, prior: readonly ToolDetail[] = []) {
    for (const detail of prior) this.record(detail);
  }
  record(detail: ToolDetail) {
    const check = readSubagentGodotSourceCheck(this.store, this.owner, this.task, detail.id);
    if (check) this.checks.set(check.path, check);
  }
  current(path: string, source: EngineSnapshot) {
    if (digest(source.files) !== source.sha256) return;
    const saved = this.checks.get(path);
    if (!saved) return;
    const current = readSubagentGodotSourceCheck(this.store, this.owner, this.task,
      saved.toolDetailRef, source.sha256);
    if (current && digest(current) === digest(saved)) return current;
  }
}
