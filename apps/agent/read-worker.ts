import { dirname } from 'node:path';
import { listDirectoryPage } from './project-directory.ts';
import { projectPath, readProjectFile, listFiles } from './project-file-access.ts';
import { readTextPage } from './project-read.ts';
import { searchProjectContents } from './project-search.ts';
import { projectPathPartBlocked } from './missing-directory-observation.ts';

async function main() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  try {
    const { root, operation, args, writable, expectedVersion, reuse } = JSON.parse(
      Buffer.concat(chunks).toString(),
    );
    if (writable || expectedVersion !== undefined) throw Error('只读工具不接受写入参数');
    if (process.platform === 'win32') {
      const p = process.permission;
      if (
        !p?.has('fs.read', root) ||
        p.has('fs.read', dirname(root)) ||
        p.has('fs.write', root) ||
        p.has('fs.write', dirname(root)) ||
        p.has('child') ||
        p.has('worker') ||
        p.has('addons')
      )
        throw Error('项目文件权限自检失败');
    }
    let value;
    switch (operation) {
      // The desktop file browser consumes the original array contract.
      case 'list_project_files':
        value = (await listFiles(root, args.path)).slice(0, 150);
        break;
      case 'list_files':
        value = await listDirectoryPage(root, args);
        break;
      case 'read_file':
        value = await readProjectFile(root, args.path);
        break;
      case 'read_file_page':
        value = await readTextPage(root, args);
        break;
      case 'search_project':
        value = await searchProjectContents(
          root,
          args,
          {
            path: (path) => projectPath(root, path),
            blocked: projectPathPartBlocked,
          },
          undefined,
          reuse,
        );
        break;
      default:
        throw Error('未知只读文件工具');
    }
    process.stdout.write(JSON.stringify({ ok: true, value, reuse }));
  } catch (error) {
    const e = error as Error & {
      code?: string;
      statusCode?: number;
      directoryObservation?: unknown;
    };
    process.stdout.write(
      JSON.stringify({
        ok: false,
        error: e.message,
        code: e.code,
        statusCode: e.statusCode,
        directoryObservation: e.directoryObservation,
      }),
    );
  }
}
void main();
