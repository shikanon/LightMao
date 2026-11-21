export interface FunctionalSliceSourceVersion {
  expectedSourceSha256: string;
  observedSourceSha256: string;
  coverage: 'complete-native-source-index';
}

/** Created only at the host's native source fence, never from model metadata. */
export class GameFunctionalSliceSourceError extends Error {
  readonly code = 'GAME_FUNCTIONAL_SLICE_SOURCE_CHANGED';
  readonly statusCode = 409;
  readonly grantsAcceptance = false;
  readonly sourceVersion?: Readonly<FunctionalSliceSourceVersion>;

  constructor(message: string, versions?: Omit<FunctionalSliceSourceVersion, 'coverage'>) {
    super(message);
    this.name = 'GameFunctionalSliceSourceError';
    if (versions) {
      const valid = /^[a-f0-9]{64}$(?![\s\S])/u;
      if (!valid.test(versions.expectedSourceSha256) ||
          !valid.test(versions.observedSourceSha256) ||
          versions.expectedSourceSha256 === versions.observedSourceSha256)
        throw Error('Invalid native source-version mismatch');
      this.sourceVersion = Object.freeze({
        expectedSourceSha256: versions.expectedSourceSha256,
        observedSourceSha256: versions.observedSourceSha256,
        coverage: 'complete-native-source-index',
      });
    }
  }
}

/** Preserve public host diagnostics without reflecting arbitrary error fields. */
export function functionalSliceReaderFailure(error: unknown) {
  const message = error instanceof Error ? error.message : '轨迹读取失败';
  if (!(error instanceof GameFunctionalSliceSourceError)) return { error: message };
  return {
    error: message,
    code: error.code,
    status: 'unknown' as const,
    sourceApplicability: 'refused' as const,
    ...(error.sourceVersion ? { sourceVersion: error.sourceVersion } : {}),
    wholeGameVerified: false as const,
    grantsAcceptance: false as const,
    grantsPermissions: false as const,
    semanticInterfaceCompatibility: 'unverified' as const,
    semanticSynchronization: 'unverified' as const,
    nextAction: error.sourceVersion ? 'revalidate_source_and_bindings' : 'retry_source_boundary',
    ...(error.sourceVersion ? { nextSteps: [
      '按当前实际源码重新核对原契约、职责交付和依赖。',
      '完成核验与集成后，采集当前版本的全新试玩证据。',
    ] } : {}),
  };
}
