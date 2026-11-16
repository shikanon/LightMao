// Trusted evaluator entry. These helpers must use the same frozen release as
// the evaluated Agent, rather than subsequently edited workspace sources.
export { snapshotEngineProject } from './engine-snapshot.ts';
export { hasVisualAssessmentAttempt } from './goal-execution-focus.ts';
