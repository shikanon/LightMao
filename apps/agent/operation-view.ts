// Only native drivers expose this symbol. Inspect their current view in memory,
// independently of model-generated arguments and archived (redacted) results.
// The journal hashes the origin/window and control identity before persistence.
export const operationView = Symbol('operationView');
export type OperationView = (ref?: string) =>
  | {
      source: string;
      control?: string;
      call?: string;
      text?: string;
    }
  | undefined;
