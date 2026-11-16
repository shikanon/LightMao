export interface AuthenticatedReferenceRuntime {
  protocol: 'lightmao-frozen-agent-runtime-v1';
  root: string;
  sha256: string;
  fileCount: number;
  dataCopied: false;
  authenticatedAt: string;
  dependencies: string;
}
export function authenticateReferenceRuntime(
  root: string, expectedSha256: string | undefined,
): Promise<AuthenticatedReferenceRuntime>;
export function loadReferenceRuntime(
  root?: string, expectedSha256?: string,
): Promise<
  typeof import('../apps/api/server.ts') &
  typeof import('../apps/agent/server.ts') &
  typeof import('../apps/agent/evaluation-runtime.ts') & {
    identity: { mode: 'working-tree' } |
      ({ mode: 'frozen-release' } & AuthenticatedReferenceRuntime);
  }
>;
