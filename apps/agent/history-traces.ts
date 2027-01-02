import { shellCommandNames } from '../../packages/shared/shell-tools.ts';
import type { Store } from '../../packages/shared/store.ts';
import { memoryContentSha } from './memory-evidence.ts';
import { failureCode } from './memory-failure-hints.ts';
import {
  changePath,
  memoryToolReceipt,
  type MemoryToolReceipt,
} from './project-memory-receipts.ts';

// The normal history miner uses only its already-selected, authenticated
// receipts. Do not copy arguments, paths or raw errors into the timeline.
export function historyStep(r: MemoryToolReceipt) {
  const name = r.detail.name;
  if (
    !shellCommandNames.includes(name) &&
    ![
      'read_file',
      'write_file',
      'edit_file',
      'compile',
      'build',
      'test',
      'read_document',
      'write_document',
      'convert_document',
    ].includes(name)
  )
    return;
  // Returning a background handle is not a successful command exit.
  if (shellCommandNames.includes(name) && !r.failed && r.resultDetails?.status !== 'exited') return;
  const mutation = changePath(r);
  if (!r.failed && ['write_file', 'edit_file'].includes(name) && !mutation) return;
  const subject = mutation ?? r.args.path ?? r.args.command ?? r.args.cmd;
  if (typeof subject !== 'string' || !subject || /(^|[\\/])memory([\\/]|$)/iu.test(subject)) return;
  // Same target need not mean same check. Bind check identity to all inputs.
  const scope = memoryContentSha(JSON.stringify([subject, r.args.cwd, r.args.workdir])).slice(
    0,
    16,
  );
  const check = memoryContentSha(JSON.stringify([name, r.args])).slice(0, 16);
  return {
    name,
    scope,
    check,
    outcome: r.failed ? 'failed' : mutation ? 'changed' : 'completed',
    code: r.failed ? failureCode(r.text)?.[0] : undefined,
    receipt: r.detail.id.slice(0, 16),
  };
}

// Rebuild, never cache, a small timeline of authenticated operations. No
// arguments, paths, raw diagnostics or shell commands are copied to the prompt.
export function historyTrace(store: Store, owner: string, project: string, session: string) {
  const rows = store.db
    .prepare(
      "SELECT id, json_extract(data,'$.runId') AS run FROM records WHERE kind='tool-detail' AND owner=? " +
        "AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=? " +
        "AND json_extract(data,'$.state') IN ('failed','completed') AND json_extract(data,'$.payloadChars')<=128000 " +
        "AND (json_extract(data,'$.name') IN ('read_file','write_file','edit_file','compile','build','test','read_document','write_document','convert_document') " +
        "OR json_extract(data,'$.name') IN (SELECT value FROM json_each(?))) " +
        "ORDER BY json_extract(data,'$.at') DESC,rowid DESC LIMIT 32",
    )
    .all(owner, project, session, JSON.stringify(shellCommandNames)) as {
    id: string;
    run: string;
  }[];
  const operations = [];
  const runs = new Map<string, number>();
  for (const row of rows.reverse()) {
    const r = memoryToolReceipt(store, owner, project, session, new Set([row.run]), row.id);
    if (!r) continue;
    const step = historyStep(r);
    if (!step) continue;
    if (!runs.has(row.run)) runs.set(row.run, runs.size);
    operations.push({ run: runs.get(row.run), ...step });
  }
  const failures = operations.filter((o) => o.outcome === 'failed');
  const pivot = failures.length ? operations.lastIndexOf(failures.at(-1)!) : operations.length - 5;
  return {
    session,
    failures: failures.length,
    volume: operations.length,
    // Preserve the last failure and adjacent changes/checks even with a long tail.
    steps:
      operations.length <= 10
        ? operations
        : operations.filter((op, i) => Math.abs(i - pivot) <= 4 || i === operations.length - 1),
  };
}
