export const PROJECT_DIRECTORY_MISSING = 'PROJECT_DIRECTORY_MISSING';
export const projectPathPartBlocked = (part: string) =>
  part.startsWith('.') ||
  /^(password|secrets?)(\.(md|txt|json|ya?ml|toml|env))?$/i.test(part) ||
  ['node_modules', 'credentials', 'id_rsa', 'id_ed25519'].includes(part.toLowerCase());

export type MissingDirectoryObservation = {
  protocol: 'project-directory-observation-v1';
  path: string;
  status: 'missing';
};
export function observedDirectoryPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 400 ||
      raw.startsWith('/') || /[\\\0]/u.test(raw)) return;
  const parts = raw.split('/').filter(part => part && part !== '.');
  if (!parts.length || parts.some(part => part === '..' || projectPathPartBlocked(part))) return;
  return parts.join('/');
}
export function missingDirectoryObservation(value: unknown, rawPath: unknown):
  MissingDirectoryObservation | undefined {
  const path = observedDirectoryPath(rawPath);
  if (!path || !value || typeof value !== 'object' || Array.isArray(value)) return;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).length !== 3 || v.protocol !== 'project-directory-observation-v1' ||
      v.status !== 'missing' || v.path !== path) return;
  return { protocol: v.protocol, status: v.status, path };
}
