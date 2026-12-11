import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { IsolatedExecutor } from '../../apps/agent/isolation.ts';

// Trusted upstream Python can spawn this adapter. Only the real Godot child
// executes a candidate; it runs with LightMao's no-network, no-fork policy.
const [gradingRoot, executable, ...args] = process.argv.slice(2);
const root = await realpath(gradingRoot);
const godot = await realpath(executable);
const state = join(root, 'isolation');
await mkdir(state, { recursive: true, mode: 0o700 });
const executor = new IsolatedExecutor(state);
let proc;
try {
  const status = await executor.ready();
  if (!status.available) throw Error(status.error);
  const bundle = resolve(dirname(godot), '../..');
  const pathIndex = args.indexOf('--path');
  const project = pathIndex === -1 ? join(root, 'project') : await realpath(args[pathIndex + 1]);
  if (project !== join(root, 'project') && project !== join(root, 'native/project'))
    throw Error('Candidate path escaped the grading workspace');
  proc = await executor.spawn(godot, args, {
    root: project,
    writable: true,
    graphics: !args.includes('--headless'),
    readPaths: [bundle, join(root, 'judge'), join(root, 'capture.gd')],
    writePaths: [join(root, 'native/evidence/native'), join(root, 'captures')],
    sensitive: false,
  });
  proc.child.stdout.pipe(process.stdout);
  proc.child.stderr.pipe(process.stderr);
  const stop = () => proc.terminate();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const result = await proc.done;
  process.exitCode = result.code ?? 1;
} finally {
  await proc?.close();
  await executor.close();
}
