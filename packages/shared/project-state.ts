import type { Project } from './types.ts';

/** Historical records may omit status/access. Read-only projects still own their directory. */
export function isProjectAvailable(project: Pick<Project, 'status' | 'access'>) {
  return project.status !== 'archived' && project.access !== 'revoked';
}
