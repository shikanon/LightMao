import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, link } from 'node:fs/promises';
import { join } from 'node:path';
import { readFrontendEnginePackage } from '../apps/agent/frontend-engine-runtime.ts';
import { inspectProjectModuleLinks } from '../apps/agent/project-module-links.ts';
import { projectPath } from '../apps/agent/sandbox.ts';
import { verifiedModuleLinkReport } from '../apps/agent/module-link-context.ts';

const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
async function fixture() {
  const root = await mkdtemp('/tmp/lm-packaged-surface-');
  const pkg = await readFrontendEnginePackage();
  await mkdir(join(root, 'vendor'));
  for (const file of pkg.files)
    await writeFile(join(root, 'vendor', file.path), Buffer.from(file.base64, 'base64'));
  return { root, pkg };
}
test('ordinary oversized project text still retains the original source budget', async () => {
  const { root } = await fixture();
  try {
    await writeFile(join(root, 'main.js'), 'import { Scene } from "./vendor/three.mjs";');
    const report = await inspectProjectModuleLinks({ path: 'main.js' },
      { path: p => projectPath(root, p) });
    assert.equal(report.status, 'unknown');
    assert(report.issues.some(i => i.reason === 'file_byte_budget'));
    assert.equal(report.complete, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('actual packaged engine exports diagnose missing names against full original dependency SHA', async () => {
  const { root, pkg } = await fixture();
  try {
    const surface = pkg.manifest.surface;
    assert(surface, 'Actual built Three.js distribution must contain its emitted export index');
    assert(surface.names.includes('Scene') && surface.names.includes('OrbitControls'));
    assert.equal(surface.namesSha256, sha(JSON.stringify(surface.names)));
    const main = 'import { Scene, NoSuchLightMaoExport } from "./vendor/three.mjs";';
    await writeFile(join(root, 'main.js'), main);
    const report = await inspectProjectModuleLinks({ path: 'main.js' },
      { path: p => projectPath(root, p), packagedSurfaces: [surface] });
    assert.equal(report.status, 'faults');
    assert.equal(report.complete, true);
    assert.equal(report.checkedBindings, 2);
    assert.equal(report.diagnostics[0].requested, 'NoSuchLightMaoExport');
    assert.equal(report.diagnostics[0].providerSha256, sha(await readFile(join(root, 'vendor/three.mjs'))));
    assert.equal(report.files.find(f => f.path === 'vendor/three.mjs')?.bytes, surface.bytes);
    assert.equal(report.packagedModules?.[0].namesSha256, surface.namesSha256);
    assert(verifiedModuleLinkReport(report));
    assert.deepEqual([report.executed, report.emitted, report.externalReads], [false, false, false]);
    await writeFile(join(root, 'main.js'), main.replace(', NoSuchLightMaoExport', ''));
    const corrected = await inspectProjectModuleLinks({ path: 'main.js' },
      { path: p => projectPath(root, p), packagedSurfaces: [surface] });
    assert.equal(corrected.status, 'no_confirmed_fault');
    assert.equal(corrected.checkedBindings, 1);
    assert.notEqual(corrected.sourceSnapshotSha256, report.sourceSnapshotSha256);
    // Direct inspection of the verified library is a surface check, not a text read.
    const direct = await inspectProjectModuleLinks({ path: 'vendor/three.mjs' },
      { path: p => projectPath(root, p), packagedSurfaces: [surface] });
    assert.equal(direct.complete, true);
    assert.equal(direct.packagedModules?.[0].publicNames.includes('GLTFLoader'), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('different runtime bytes and forged project manifest cannot obtain the packaged surface', async () => {
  const { root, pkg } = await fixture();
  try {
    assert(pkg.manifest.surface);
    await writeFile(join(root, 'main.js'), 'import { Scene } from "./vendor/three.mjs";');
    const changed = await readFile(join(root, 'vendor/three.mjs'));
    changed[changed.length - 1] ^= 1; // Same length still requires the full original SHA.
    await writeFile(join(root, 'vendor/three.mjs'), changed);
    const forged = { ...pkg.manifest, surface: { ...pkg.manifest.surface,
      names: [...pkg.manifest.surface.names, 'injected'] } };
    await writeFile(join(root, 'vendor/manifest.json'), JSON.stringify(forged));
    const report = await inspectProjectModuleLinks({ path: 'main.js' },
      { path: p => projectPath(root, p), packagedSurfaces: [pkg.manifest.surface] });
    assert.equal(report.status, 'unknown');
    assert.equal(report.complete, false);
    assert.equal(report.packagedModules?.length ?? 0, 0);
    assert(report.issues.some(i => i.reason === 'file_byte_budget'));
    assert(report.issues.some(i => i.reason === 'packaged_surface_bytes_mismatch'));
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('replacing an authenticated library before the final path recheck invalidates the report', async () => {
  const { root, pkg } = await fixture();
  try {
    assert(pkg.manifest.surface);
    await writeFile(join(root, 'main.js'), 'import {Scene} from "./vendor/three.mjs";');
    let reads = 0;
    await assert.rejects(inspectProjectModuleLinks({ path: 'main.js' }, {
      packagedSurfaces: [pkg.manifest.surface],
      path: async p => {
        const destination = await projectPath(root, p);
        if (p === 'vendor/three.mjs' && ++reads === 3) {
          const changed = await readFile(destination);
          changed[changed.length - 1] ^= 1;
          await writeFile(destination, changed);
        }
        return destination;
      },
    }), { code: 'PROJECT_MODULE_SOURCE_CHANGED' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('packaged dependencies retain the original symlink and hardlink prohibition', async () => {
  const { root, pkg } = await fixture();
  try {
    assert(pkg.manifest.surface);
    const file = join(root, 'vendor/three.mjs');
    for (const kind of ['symlink', 'hardlink']) {
      const target = join(root, kind + '.mjs');
      if (kind === 'symlink') await symlink(file, target);
      else await link(file, target);
      await writeFile(join(root, 'main.js'), `import {Scene} from "./${kind}.mjs";`);
      await assert.rejects(inspectProjectModuleLinks({ path: 'main.js' },
        { path: p => projectPath(root, p), packagedSurfaces: [pkg.manifest.surface] }));
      await rm(target);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
