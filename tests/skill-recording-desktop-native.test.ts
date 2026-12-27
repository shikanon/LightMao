import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

for (const [label, file] of [
  [
    'Electron records only an explicitly selected source and tears down its controls',
    'skill-recording-desktop-fixture.cjs',
  ],
  [
    'Electron browser demonstration records trusted actions in one visible tab, never input data',
    'skill-recording-desktop-browser-fixture.cjs',
  ],
])
  test(
    label,
    {
      skip: process.platform !== 'darwin' && process.platform !== 'win32',
      timeout: 35_000,
    },
    async () => {
      const profile = await mkdtemp(join(tmpdir(), 'lm-skill-recording-'));
      try {
        const electron = createRequire(import.meta.url)('electron') as string;
        await promisify(execFile)(electron, [join(import.meta.dirname, file), profile], {
          timeout: 30_000,
          env: {
            HOME: process.env.HOME,
            TMPDIR: process.env.TMPDIR,
            SystemRoot: process.env.SystemRoot,
            LOCALAPPDATA: process.env.LOCALAPPDATA,
            PATH: process.env.PATH,
          },
        });
      } finally {
        await rm(profile, { recursive: true, force: true, maxRetries: 3 });
      }
    },
  );
