import { bindMemoryDirective, type MemoryDirective } from '../apps/agent/memory-directive.ts';
import { dirname, join } from 'node:path';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ProjectService } from '../apps/agent/projects.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import type { Store } from '../packages/shared/store.ts';

// Callers of the real ProjectService always receive canonical project roots.
// Simulate that contract even on systems where TMPDIR is a directory alias.
export const memoryTempDir = () => realpathSync.native(tmpdir());

export async function grantMemoryProject(
  store: Store,
  owner: string,
  projectId: string,
  root: string,
) {
  const projects = new ProjectService(store, dirname(store.db.location()!));
  store.put('project', owner, {
    id: projectId,
    ...(await projects.identity(root)),
    access: 'write',
    status: 'active',
    revision: 1,
  });
}

export function localMemoryIndex(root: string, owner: string, projectId: string) {
  const scope = memoryContentSha(
    JSON.stringify(['lightmao-memory-v2', owner, projectId, 'readme']),
  ).slice(0, 32);
  return join(dirname(root), 'local.sqlite.memory', 'index', scope, 'README.md');
}

// Simulate a model's structured choice. Scope, quotes, authorship, storage,
// application and revision checks still run through the production code.
export function assignMemory<T extends { id: string; text: string }>(
  message: T,
  sessionId: string,
  fields: Omit<MemoryDirective, 'quote'> & { quote?: string },
) {
  return Object.assign(message, {
    memoryDirective: bindMemoryDirective(
      { id: message.id, text: message.text, role: 'user' },
      sessionId,
      { quote: message.text.trim(), ...fields },
    ),
  });
}
