export interface SourceMutationScope {
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
}
export interface FileMutationEffect {
  protocol: 'project-file-effects-v1';
  operation: string;
  outcome: 'completed' | 'unknown';
  paths: string[];
  argumentsSha256: string;
  resultSha256: string | null;
}
/** Native mkdir/rmdir effects. These retire directory listings only and never
 * establish file bytes, matching search results, module links or acceptance. */
export interface DirectoryMutationEffect extends Omit<FileMutationEffect, 'protocol'> {
  protocol: 'project-directory-effects-v1';
}
export type SourceMutationEffect = FileMutationEffect | DirectoryMutationEffect;
export interface SourceMutationReceipt extends SourceMutationScope {
  protocol: 'project-source-mutation-v1';
  toolCallId: string;
  toolName: string;
  toolArgumentsSha256: string;
  effects: SourceMutationEffect[];
}
