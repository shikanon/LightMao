import { mkdir, mkdtemp } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function verificationRoot() {
  const explicit = process.env.LIGHTMAO_VERIFICATION_ROOT;
  if (explicit) {
    if (!isAbsolute(explicit)) throw Error('LIGHTMAO_VERIFICATION_ROOT must be an absolute path');
    return resolve(explicit);
  }
  return process.platform === 'darwin' && process.env.GITHUB_ACTIONS !== 'true'
    ? join(homedir(), 'Downloads', 'LightMao-verification')
    : join(tmpdir(), 'LightMao-verification');
}

export async function newVerificationRun(label) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(label)) throw Error('Invalid verification run label');
  const root = verificationRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  return mkdtemp(join(root, label + '-'));
}

export async function qaArtifactDirectory(label) {
  const explicit = process.env.LIGHTMAO_QA_ARTIFACT_DIR;
  return explicit ? resolve(explicit) : newVerificationRun(label);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await newVerificationRun(process.argv[2] || 'manual'));
}
