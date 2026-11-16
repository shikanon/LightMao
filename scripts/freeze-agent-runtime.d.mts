export interface FrozenAgentRuntime {
  protocol: 'lightmao-frozen-agent-runtime-v1';
  files: { path: string; bytes: number; sha256: string }[];
  sha256: string;
  dataCopied: false;
  dependencies: string;
  nativeSmokeRequired: true;
}
export function freezeAgentRuntime(sourceRoot: string, targetRoot: string): FrozenAgentRuntime;
export const FROZEN_RUNTIME_REQUIRED_FILES: readonly string[];
