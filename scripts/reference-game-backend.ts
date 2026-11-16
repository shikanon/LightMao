import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const origin = (value: unknown) => {
  if (typeof value !== 'string') throw Error('Original benchmark backend is unavailable');
  const url = new URL(value);
  if (
    url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
    !url.port || url.username || url.password || url.search || url.hash || url.pathname !== '/'
  ) throw Error('Resume requires the original local benchmark backend');
  return url.origin;
};

/** A restart must serve the original persisted API at its original origin.
 * Model/media receipts intentionally bind this origin; reauthorization at a
 * different port cannot migrate them. Never rewrite their sealed archives.
 * Older benchmark receipts can use the existing owner-scoped device binding,
 * provided every relevant prompt-review intent agrees and is intact. */
export function referenceResumeBackend(
  receipt: { owner: string; project: { id: string }; backendUrl?: string },
  localDb: string,
) {
  const db = new DatabaseSync(localDb, { readOnly: true });
  try {
    const row = db.prepare("SELECT data FROM records WHERE kind='backend-credential' AND id=? AND owner=?")
      .get(receipt.owner, receipt.owner);
    if (typeof row?.data !== 'string') throw Error('Original benchmark device binding is unavailable');
    const credential = JSON.parse(row.data);
    const backend = origin(receipt.backendUrl ?? credential.backend);
    if (origin(credential.backend) !== backend)
      throw Error('Benchmark backend binding changed; original receipts retained');
    const intents = db.prepare(
      "SELECT id,data FROM records WHERE kind='generation-prompt-review-intent' AND owner=?",
    ).all(receipt.owner);
    for (const row of intents) {
      const sealed = JSON.parse(String(row.data));
      if (sealed.value?.projectId !== receipt.project.id) continue;
      if (
        sealed.id !== row.id || sealed.sha256 !== digest(sealed.value) ||
        sealed.value.ownerId !== receipt.owner || origin(sealed.value.backend) !== backend
      ) throw Error('Original benchmark receipt binding cannot be verified');
    }
    const url = new URL(backend);
    return { backendUrl: backend, host: '127.0.0.1', port: Number(url.port) };
  } finally {
    db.close();
  }
}
