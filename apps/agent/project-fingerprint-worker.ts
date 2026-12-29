import { snapshotEngineProject } from './engine-snapshot.ts';

/** Keep full snapshot authentication in a small, fresh sandbox process. */
async function main() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  try {
    const { root, operation, args } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      root: string;
      operation: string;
      args?: { sourcePaths?: string[]; browserPreview?: boolean };
    };
    if (operation !== 'fingerprint_project') throw new Error('未知文件工具');
    const value = await snapshotEngineProject(root, false, false, args?.sourcePaths, args?.browserPreview);
    process.stdout.write(JSON.stringify({ ok: true, value }));
  } catch (error) {
    const e = error as Error & { code?: string; statusCode?: number };
    process.stdout.write(JSON.stringify({
      ok: false, error: e.message, code: e.code, statusCode: e.statusCode,
    }));
  }
}
void main();
