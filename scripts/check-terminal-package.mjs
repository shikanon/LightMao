import { constants } from 'node:fs';
import { access, realpath, readdir, rm } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);

// Exercise the same Node-API addon inside Electron's Node runtime before
// sealing the app. The Windows offline installer intentionally skips scripts.
export async function checkTerminalPackage(root, prune = true) {
  const directory = await realpath(root);
  const pty = await realpath(join(directory, 'node_modules', 'node-pty'));
  if (!pty.startsWith(directory + sep)) throw Error('External node-pty dependency');
  const prebuilds = join(pty, 'prebuilds'), target = process.platform + '-' + process.arch;
  const windows = process.platform === 'win32';
  if (windows || process.platform === 'darwin') {
    await access(join(prebuilds, target, windows ? 'conpty.node' : 'pty.node'));
    if (!windows) await access(join(prebuilds, target, 'spawn-helper'), constants.X_OK);
    if (prune) {
      for (const entry of await readdir(prebuilds)) {
        if (entry !== target) await rm(join(prebuilds, entry), { recursive: true, force: true });
      }
    }
  }
  const smoke = `
    const windows = process.platform === 'win32';
    const shell = windows ? process.env.ComSpec : '/bin/bash';
    const args = windows ? ['/d','/c','echo PTY-OK'] : ['-c','test -t 0 && test -t 1 && test -t 2 && echo PTY-OK'];
    const term = require('node-pty').spawn(shell, args, {cols: 80, rows: 25, useConpty: true});
    let text = '';
    term.onData(s => { text += s; });
    term.onExit(({exitCode}) => {
      if (exitCode || !text.includes('PTY-OK')) process.exit(1);
      // ConPTY can keep Electron's event loop alive after the shell has exited.
      // Flush the success marker before ending this isolated probe.
      const marker = ['PTY-OK', process.platform, process.arch, 'electron', process.versions.electron];
      process.stdout.write(marker.join(' ') + '\\n', err => process.exit(err ? 1 : 0));
    });
  `;
  const { stdout } = await promisify(execFile)(require('electron'), ['-e', smoke], {
    cwd: directory, windowsHide: true, timeout: 15000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
  });
  if (!stdout.includes('PTY-OK')) throw Error('Electron terminal self-test failed');
  console.log(stdout.trim());
}
