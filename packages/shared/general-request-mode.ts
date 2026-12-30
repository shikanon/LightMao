import type { WorkMode } from './types.ts';

// The composer can represent an explicit selection. Promotion from free text
// happens only after the Agent submits a source-bound structured decision.
export function generalRequestWorkMode(input: {
  prompt: string;
  access: 'read' | 'write';
  workMode?: WorkMode;
  continuous?: boolean;
}): WorkMode {
  return input.workMode ?? (input.access === 'write' && input.continuous ? 'goal' : 'act');
}
