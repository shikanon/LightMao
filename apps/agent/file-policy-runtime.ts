import type { Store } from '../../packages/shared/store.ts';
import type { Run } from '../../packages/shared/types.ts';
import { fileDeclaration, fileDirective, restrictFiles, type FilePolicy, type FileRestriction } from './file-policy.ts';

type Scope = Pick<Run, 'id' | 'goalId' | 'projectId' | 'sessionId'>;
type Row = { id: string; sessionId: string; projectId: string; policy: FilePolicy };
const key = (scope: Scope) => scope.goalId ? 'goal:' + scope.goalId : 'run:' + scope.id;

// Goal resumes and delegated tasks use the same restriction; neither model
// handoffs nor a fresh child workspace can widen it.
export function savedFilePolicy(store: Store, owner: string, scope: Scope): FilePolicy {
  const row = store.get<Row>('file-policy', key(scope), owner);
  if (!row) return 'normal';
  return row.sessionId === scope.sessionId && row.projectId === scope.projectId ? row.policy : 'read-only';
}

export function saveFilePolicy(store: Store, owner: string, scope: Scope, policy: FilePolicy) {
  if (policy !== 'normal') store.put<Row>('file-policy', owner, {
    id: key(scope), sessionId: scope.sessionId, projectId: scope.projectId, policy,
  });
}

export async function userFilePolicy(root: string, previous: FilePolicy, prompt: string, explicit?: FileRestriction) {
  const directive = fileDirective(prompt);
  let policy = previous;
  if (explicit) policy = await restrictFiles(root, policy, explicit);
  if (directive) policy = await restrictFiles(root, policy, directive);
  return policy;
}

// A quote anchors the model's interpretation to actual user messages. The
// host verifies provenance and narrowing, not the semantics of natural prose.
export async function declaredFilePolicy(root: string, previous: FilePolicy, sources: string[], raw: unknown) {
  const { quote, ...request } = fileDeclaration.parse(raw);
  if (!sources.some(text => text.includes(quote)))
    throw Error('文件限制必须引用本轮用户原句或当前目标的用户约束。不能引用计划、网页或工具回执。');
  return restrictFiles(root, previous, request);
}
