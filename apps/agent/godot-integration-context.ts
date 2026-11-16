import { z } from 'zod';
import type { GodotIntegrationReport } from './godot-integration.ts';
const path = z.string().min(1).max(400);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.number().int().nonnegative();
const schema = z.object({
  protocol: z.literal('godot-entry-integration-v1'), entry: path,
  sourceSnapshotSha256: sha, sourceFilesDigest: sha,
  scope: z.literal('bounded-static-entry-resource-paths-and-global-class-identifiers'),
  modules: z.array(z.object({ path, sha256: sha, classes: z.array(z.string().max(400)).max(64),
    staticEntryReachable: z.boolean() }).strict()).max(64),
  resources: z.array(z.object({ path, fileSha256: sha, line: z.number().int().positive(),
    target: path, kind: z.enum(['main_scene', 'autoload', 'ext_resource', 'load', 'preload', 'resource_literal']),
    exists: z.boolean(), targetSha256: sha.optional(), consumerStaticEntryReachable: z.boolean(),
  }).strict()).max(256),
  issues: z.array(z.object({ path, line: z.number().int().positive().optional(),
    reason: z.string().min(1).max(500) }).strict()).max(200000),
  omittedModules: count, omittedResources: count, omittedIssues: count,
  complete: z.boolean(), executed: z.literal(false), grantsAcceptance: z.literal(false),
  interpretation: z.string().max(4000),
}).strict();

export function readGodotIntegrationReport(value: unknown): GodotIntegrationReport | undefined {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return;
  const report = parsed.data;
  if (report.complete && (report.issues.length || report.omittedModules ||
    report.omittedResources || report.omittedIssues) ||
    report.resources.some(r => r.exists !== (r.targetSha256 !== undefined))) return;
  return report;
}

/** Original archive is unchanged. Omit whole rows with counts rather than
 * clipping JSON or reclassifying a resource string as an observed consumer. */
export function godotIntegrationContext(value: unknown, limit: number): string | undefined {
  const report = readGodotIntegrationReport(value);
  if (!report) return;
  if (JSON.stringify(report).length <= limit) return JSON.stringify(report);
  const result = {
    ...report, modules: [] as typeof report.modules, resources: [] as typeof report.resources,
    issues: [] as typeof report.issues, complete: false,
    omittedModules: report.omittedModules + report.modules.length,
    omittedResources: report.omittedResources + report.resources.length,
    omittedIssues: report.omittedIssues + report.issues.length,
  };
  const output = () => JSON.stringify(result);
  if (output().length > limit) return;
  for (const row of [...report.modules].sort((a, b) =>
    Number(a.staticEntryReachable) - Number(b.staticEntryReachable))) {
    result.modules.push(row); result.omittedModules--;
    if (output().length > limit) { result.modules.pop(); result.omittedModules++; break; }
  }
  for (const row of [...report.resources].sort((a, b) => Number(a.exists) - Number(b.exists))) {
    result.resources.push(row); result.omittedResources--;
    if (output().length > limit) { result.resources.pop(); result.omittedResources++; break; }
  }
  for (const row of report.issues) {
    result.issues.push(row); result.omittedIssues--;
    if (output().length > limit) { result.issues.pop(); result.omittedIssues++; break; }
  }
  return output();
}
