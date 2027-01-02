import { execFileSync } from 'node:child_process';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const output = 'dist/runtime/lightmao-card';
const shared = ['LMCCentral.swift', 'LMCProtocol.swift'];
if (process.argv.includes('--sync-card')) {
  const upstream = process.env.LIGHTMAO_CARD_ROOT || '../LightMao-Card';
  const { syncCardAvatar } = await import('./sync-card-avatar.mjs');
  await syncCardAvatar(upstream);
  for (const name of shared)
    await copyFile(join(upstream, 'shared/Swift', name), join('native/card', name));
}
if (process.platform === 'darwin') {
  await mkdir('dist/runtime', { recursive: true });
  execFileSync(
    '/usr/bin/xcrun',
    [
      'swiftc',
      '-swift-version',
      '6',
      '-parse-as-library',
      '-O',
      '-target',
      (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macos13.0',
      ...[...shared, 'Main.swift'].map((name) => join('native/card', name)),
      '-Xlinker',
      '-sectcreate',
      '-Xlinker',
      '__TEXT',
      '-Xlinker',
      '__info_plist',
      '-Xlinker',
      'native/card/Info.plist',
      '-o',
      output,
    ],
    { stdio: 'inherit' },
  );
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', output]);
}
