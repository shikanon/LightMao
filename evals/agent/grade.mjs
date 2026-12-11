import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const digest = (value) =>
  createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

export async function prepare(workspace, task) {
  for (const [path, content] of Object.entries(task.inputs)) {
    const target = join(workspace, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, { flag: 'wx' });
  }
}

// Read only regular files after the adapter has stopped. Do not evaluate agent code.
export async function text(path, limit = 128 * 1024) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > limit) return null;
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function inventory(root, prefix = '') {
  const files = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix + entry.name;
    files.push(...(entry.isDirectory() ? await inventory(root, path + '/') : [path]));
  }
  return files.sort();
}

export async function grade(workspace, task) {
  let actual;
  try {
    actual = JSON.parse((await text(join(workspace, task.output))) ?? '');
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const object = actual !== null && typeof actual === 'object' && !Array.isArray(actual);
  const present = await inventory(workspace);
  const sources = Object.keys(task.inputs);
  const preserved = (await Promise.all(sources.map(async (path) =>
    present.includes(path) && (await text(join(workspace, path))) === task.inputs[path],
  ))).every(Boolean);
  const delivery = Object.keys({ ...task.required, ...task.polish }).sort();
  const checks = [
    { name: 'valid-json-object', required: true, passed: object },
    { name: 'inputs-preserved', required: true, passed: preserved },
    { name: 'no-extra-files', required: true, passed: present.every((p) => p === task.output || sources.includes(p)) },
    ...[true, false].flatMap((required) =>
      Object.entries(required ? task.required : task.polish).map(([name, expected]) => ({
        name: `delivery.${name}`,
        required,
        passed: object && isDeepStrictEqual(actual[name], expected),
      })),
    ),
    { name: 'exact-delivery-fields', required: false, passed: object && isDeepStrictEqual(Object.keys(actual).sort(), delivery) },
  ];
  return {
    completed: checks.every((check) => !check.required || check.passed),
    quality: checks.filter((check) => check.passed).length / checks.length,
    checks,
  };
}
