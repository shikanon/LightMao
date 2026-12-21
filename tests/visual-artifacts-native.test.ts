import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { zipSync } from 'fflate';
import { decodePng, encodePng } from '../packages/shared/rgba-png.ts';
import { Store } from '../packages/shared/store.ts';
import { VisualArtifacts, type VisualArtifact } from '../apps/agent/visual-artifacts.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';

const native = { skip: process.platform !== 'darwin', timeout: 100_000 };
const viewports = [{ width: 900, height: 500 }];
async function evidence(work: VisualArtifacts, artifact: VisualArtifact, name: string, frame = 0) {
  const folder = process.env.LIGHTMAO_VISUAL_TEST_EVIDENCE;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, name + '.png'),
    await work.readFrame(artifact.id, artifact.frames[frame].id),
  );
}

async function fixture() {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'lm-visual-')));
  const store = new Store(join(dataDir, 'store.db')),
    executor = new IsolatedExecutor(dataDir);
  const root = join(dataDir, 'work');
  await mkdir(root);
  const service = (authorize = async (_write: boolean) => {}) =>
    new VisualArtifacts({
      store,
      executor,
      dataDir,
      root,
      ownerId: 'o',
      sessionId: 's',
      projectId: 'p',
      authorize,
    });
  return {
    dataDir,
    root,
    service,
    store,
    close: async () => {
      await executor.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test(
  'host screenshots replay genuine controls at desktop and mobile sizes, promote once, restore exactly',
  native,
  async () => {
    const { root, store, service, close, dataDir } = await fixture();
    try {
      const index =
        '<link rel="stylesheet" href="app.css"><button onclick="document.body.classList.add(\'clicked\')">Next slide</button>';
      const original = 'body{background:white}body.clicked{background:red}';
      await writeFile(join(root, 'index.html'), index);
      await writeFile(join(root, 'app.css'), original);
      const work = service();
      const before = await work.capture({
        path: 'index.html',
        viewports: [...viewports, { width: 390, height: 844 }],
        actionIds: ['node-1:click'],
      });
      const after = await work.experiment(before.id, {
        path: 'app.css',
        edits: [{ oldText: 'red', newText: 'blue' }],
      });
      assert.equal(before.frames.length, 2);
      assert.equal(before.frames[0].untrustedControlLabels?.['node-1:click'], 'Next slide');
      assert.equal(after.frames.length, 2);
      for (const [i, frame] of before.frames.entries()) {
        const img = decodePng(await work.readFrame(before.id, frame.id));
        assert.equal(frame.width, img.width);
        assert.equal(frame.height, img.height);
        assert.equal(i === 0, img.width > img.height);
        const b = decodePng(await work.readFrame(after.id, frame.id));
        const pixel = (Math.floor(img.height / 2) * img.width + Math.floor(img.width / 2)) * 4;
        assert.ok(img.data[pixel] - img.data[pixel + 2] > 150);
        assert.ok(b.data[pixel + 2] - b.data[pixel] > 150);
        assert.deepEqual(after.frames[i].errors, []);
        assert.equal(after.frames[i].browser?.actions, 1);
        assert.equal(after.frames[i].browser?.lastActionChanged, true);
        assert((after.frames[i].browser?.loadMs ?? -1) >= 0);
      }
      assert.equal(await readFile(join(root, 'app.css'), 'utf8'), original);
      await assert.rejects(
        work.experiment(before.id, {
          path: 'index.html',
          edits: [{ oldText: 'Next slide', newText: 'Different action' }],
        }),
      );
      await assert.rejects(
        work.experiment(before.id, {
          path: 'index.html',
          edits: [{ oldText: '<button', newText: '<button disabled' }],
        }),
      );
      const restarted = service();
      const baseImage = join(dataDir, 'visual-artifact-' + before.id, before.frames[0].sha256);
      const originalImage = await readFile(baseImage);
      await writeFile(baseImage, 'tampered');
      await assert.rejects(restarted.promote(after.id), /校验失败/);
      await writeFile(baseImage, originalImage);
      await assert.rejects(
        restarted.promote(after.id, undefined, () => {
          throw Error('choice changed');
        }),
        /choice changed/,
      );
      let calls = 0;
      await assert.rejects(
        service(async (write) => {
          if (write && ++calls === 2) throw Error('access revoked');
        }).promote(after.id),
        /revoked/,
      );
      await assert.rejects(restarted.promote(after.id, AbortSignal.abort()), /aborted/);
      assert.equal(await readFile(join(root, 'app.css'), 'utf8'), original);
      await writeFile(join(root, 'index.html'), index + '<!-- external change -->');
      await assert.rejects(restarted.promote(after.id), /工程已变化/);
      await writeFile(join(root, 'index.html'), index);
      const commits = await Promise.allSettled([
        restarted.promote(after.id),
        work.promote(after.id),
      ]);
      assert.equal(commits.filter((c) => c.status === 'fulfilled').length, 1);
      assert.equal(await readFile(join(root, 'app.css'), 'utf8'), original.replace('red', 'blue'));
      const saved = () =>
        store.get<{ id: string; state: string }>('visual-artifact', after.id, 'o')!;
      // Simulate a crash between atomic rename and updating the journal.
      store.put('visual-artifact', 'o', { ...saved(), state: 'promoting' });
      await restarted.verifyCurrent(after.id);
      assert.equal(saved().state, 'promoted');
      await assert.rejects(restarted.verifyCurrent(before.id), /工程已变化/);
      await writeFile(join(root, 'app.css'), 'newer local version');
      await assert.rejects(restarted.rollback(after.id), /工程已变化/);
      assert.equal(await readFile(join(root, 'app.css'), 'utf8'), 'newer local version');
      await writeFile(join(root, 'app.css'), original.replace('red', 'blue'));
      await work.rollback(after.id);
      store.put('visual-artifact', 'o', { ...saved(), state: 'reverting' });
      await restarted.verifyCurrent(after.id);
      assert.equal(saved().state, 'reverted');
      await assert.rejects(work.promote(after.id), /拒绝重复/);
      await restarted.verifyCurrent(before.id);
      assert.equal(await readFile(join(root, 'app.css'), 'utf8'), original);
      assert.equal(
        (await readdir(dataDir)).some((n) => n.startsWith('visual-work-')),
        false,
      );
    } finally {
      await close();
    }
  },
);

test(
  'isolated visual checks identify unreadable action labels in the captured state',
  native,
  async () => {
    const { root, service, close } = await fixture();
    try {
      const path = 'index.html';
      const original = `<!doctype html><meta charset="utf-8"><title>ready:123</title><style>
      body { background: #122033; color: white; }
      button { display: block; margin: 6px; font: 16px sans-serif; }
      #book { color: #122033; background: #f4c638; padding: 8px 20px; }
      .lost { display: inline-block; opacity: 0; }
      @media (max-width: 500px) {
        #book { color: #f4c638; }
        #more { overflow: hidden; white-space: nowrap; width: 40px; }
        a { color: #122033 }
      }
    </style><h1>Book your place</h1>
    <button id="book"><span>Reserve now</span></button>
    <button id="more">Check available dates</button>
    <button onclick="this.firstElementChild.className='lost'"><span>Hide label</span></button>
    <a href="#more">Details</a>
    <script>window.getComputedStyle = () => ({}); window.__lightmaoObserved = {}</script>`;
      await writeFile(join(root, path), original);
      const work = service();
      const mobile = { width: 390, height: 844 };
      const base = await work.capture({ path, viewports: [...viewports, mobile] });
      assert.deepEqual(base.frames[0].errors, []);
      assert.equal(base.frames[0].browser?.actions, 0);
      assert.equal(base.frames[0].browser?.lastActionChanged, undefined);
      assert.equal(base.frames[0].pageCount, undefined);
      const errors = base.frames[1].errors;
      assert.equal(errors.length, 3, JSON.stringify(errors));
      assert.match(errors[0], /\[control-contrast\] node-1:click/);
      assert.match(errors[1], /\[control-clipped\] node-2:click/);
      assert.match(errors[2], /\[control-contrast\] node-4:click/);
      assert.doesNotMatch(errors.join(' '), /Reserve now|available dates/);
      await evidence(work, base, 'controls-desktop');
      await evidence(work, base, 'controls-mobile-before', 1);
      const after = await work.capture({ path, viewports, actionIds: ['node-3:click'] });
      assert.match(after.frames[0].errors[0], /\[control-hidden\] node-3:click/);
      assert.equal(after.frames[0].browser?.lastActionChanged, true);
      const candidate = await work.experiment(base.id, {
        path,
        edits: [{ oldText: 'color: #122033;', newText: 'color: #f4c638;' }],
      });
      assert.match(candidate.frames[0].errors[0], /\[control-contrast\]/);
      await assert.rejects(work.promote(candidate.id), /浏览器错误|视觉|控件/);
      const fixed = await work.experiment(base.id, {
        path,
        edits: [
          { oldText: '#book { color: #f4c638; }', newText: '#book { color: black; }' },
          { oldText: 'width: 40px;', newText: 'width: auto;' },
          { oldText: 'a { color: #122033 }', newText: 'a { color: white }' },
        ],
      });
      assert.deepEqual(
        fixed.frames.flatMap((f) => f.errors),
        [],
      );
      await evidence(work, fixed, 'controls-mobile-after', 1);
      assert.equal(await readFile(join(root, path), 'utf8'), original);
    } finally {
      await close();
    }
  },
);

test(
  'decorated, intentionally shortened and icon labels need visual judgement',
  native,
  async () => {
    const { root, service, close } = await fixture();
    try {
      const path = 'index.html';
      await writeFile(
        join(root, path),
        `<style>
      body { background: black; }
      button { color: black; background: black; }
      .icon::before { content: "★"; color: white; }
      a, div { position: absolute; left: 4px; top: 150px; font: 32px sans-serif; }
      div { width: 100%; height: 60px; background: white; pointer-events: none; }
    </style>
    <button hidden>Hidden</button><button disabled>Disabled</button>
    <button class="icon"><span hidden>Star</span></button>
    <button style="color: white; width: 50px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">Long caption</button>
    <button style="background-image: linear-gradient(white, gray)">Gradient</button>
    <button style="text-shadow: 0 0 1px white">Shadow</button>
    <button><span style="color:white">Nested</span></button>
    <button><svg width="24" height="24"><circle cx="12" cy="12" r="10" fill="white"/></svg><span hidden>Play</span></button>
    <button style="color:white">Done<span hidden>!</span></button>
    <div></div><a style="color:black" href="#">Readable on painted sibling</a>`,
      );
      const visual = await service().capture({ path, viewports, actionIds: ['wait'] });
      assert.deepEqual(visual.frames[0].errors, []);
      assert.equal(visual.frames[0].browser?.lastActionChanged, false);
    } finally {
      await close();
    }
  },
);

test('WebGL pixels and renderer loss are independent of an HTML status claim', native, async () => {
  const { root, service, close } = await fixture();
  try {
    await cp('dist/runtime/frontend/threejs', join(root, 'dist/vendor'), { recursive: true });
    const html = `<body style="margin:0"><script type="module">
    import * as T from '/vendor/three.mjs';
    const renderer=new T.WebGLRenderer({antialias:true}); renderer.setSize(innerWidth,innerHeight);
    renderer.shadowMap.enabled=true;
    renderer.shadowMap.type=T.PCFShadowMap;
    renderer.toneMapping=T.ACESFilmicToneMapping;
    document.body.append(renderer.domElement);
    const scene=new T.Scene(),cam=new T.PerspectiveCamera(40,innerWidth/innerHeight,.1,80);
    cam.position.set(0,1.1,6.4);cam.lookAt(0,0,0);
    scene.background=new T.Color(0x122240);scene.fog=new T.FogExp2(0x122240,.072);
    scene.add(new T.HemisphereLight(0xbaaaff,0x9b6b50,.45));
    function light(x,y,z,color,power){
      const source=new T.PointLight(color,power);
      source.position.set(x,y,z);source.castShadow=true;source.shadow.bias=-.003;
      scene.add(source);
    }
    light(3,4,2,0xffddab,100);light(-3,2,-2,0x69acff,120);
    const stone=new T.MeshStandardMaterial({color:0x394970,roughness:.75});
    const floor=new T.Mesh(new T.PlaneGeometry(100,100),stone);
    floor.rotation.x=-Math.PI/2;floor.position.y=-1.8;floor.receiveShadow=true;scene.add(floor);
    const plinth=new T.Mesh(new T.CylinderGeometry(1.68,1.73,.4,64),stone);
    plinth.position.y=-1.6;plinth.receiveShadow=true;plinth.castShadow=true;scene.add(plinth);
    const knot=new T.Mesh(new T.TorusKnotGeometry(.87,.28,160,32),new T.MeshBasicMaterial({color:0x847d9f}));
    knot.rotation.set(.28,.42,-.7);knot.castShadow=true;knot.receiveShadow=true;scene.add(knot);
    renderer.setAnimationLoop(()=>renderer.render(scene,cam));
    </script></body>`;
    const path = 'dist/index.html';
    await writeFile(join(root, path), html);
    const work = service();
    const a = await work.capture({ path, viewports, settleMs: 750 });
    assert(a.frames[0].webGL);
    const b = await work.experiment(a.id, {
      path,
      edits: [
        {
          oldText: 'MeshBasicMaterial({color:0x847d9f})',
          newText: 'MeshStandardMaterial({color:0xffb55a,metalness:.64,roughness:.28})',
        },
      ],
    });
    assert.notEqual(a.frames[0].sha256, b.frames[0].sha256);
    await evidence(work, a, 'three-baseline');
    await evidence(work, b, 'three-candidate');
    const broken = await work.experiment(a.id, {
      path,
      edits: [{ oldText: html, newText: '<b>playing</b>' }],
    });
    await assert.rejects(work.promote(broken.id), /WebGL/);
    await work.promote(b.id);
    await work.rollback(b.id);
    assert.equal(await readFile(join(root, path), 'utf8'), html);
  } finally {
    await close();
  }
});

test(
  'SVG is displayed as a decoded image and corrupt screenshots cannot authorize writes',
  { ...native, skip: !['darwin', 'win32'].includes(process.platform) },
  async () => {
    const { root, service, close, dataDir } = await fixture();
    try {
      const svg =
        '<svg width="220" height="110" xmlns="http://www.w3.org/2000/svg"><rect width="220" height="110" fill="teal"/><script>throw Error(1)</script></svg>';
      await writeFile(join(root, 'logo.svg'), svg);
      const work = service();
      const a = await work.capture({ path: 'logo.svg', viewports });
      assert.deepEqual(a.frames[0].errors, []);
      assert.equal(a.frames[0].pageCount, undefined);
      assert.equal(a.frames[0].browser, undefined);
      const b = await work.experiment(a.id, {
        path: 'logo.svg',
        edits: [{ oldText: 'teal', newText: 'blue' }],
      });
      assert.notEqual(a.frames[0].sha256, b.frames[0].sha256);
      await writeFile(join(dataDir, 'visual-artifact-' + b.id, b.frames[0].sha256), 'substitute');
      await assert.rejects(work.readFrame(b.id, b.frames[0].id));
      await assert.rejects(work.promote(b.id));
      assert.equal(await readFile(join(root, 'logo.svg'), 'utf8'), svg);
    } finally {
      await close();
    }
  },
);

test(
  'three PNG viewports and a same-format candidate use decoded bytes from the snapshot',
  native,
  async () => {
    const { root, service, close } = await fixture();
    try {
      const source = (r: number, b: number) =>
        encodePng({
          width: 2,
          height: 1,
          data: Uint8Array.from([r, 0, b, 255, 255, 255, 255, 255]),
        });
      const a = source(255, 0),
        b = source(0, 255);
      await writeFile(join(root, 'cover.png'), a);
      await writeFile(join(root, 'other.png'), b);
      await writeFile(join(root, 'ignored.css'), 'color:blue');
      const work = service();
      const baseline = await work.capture({
        path: 'cover.png',
        viewports: [...viewports, { width: 390, height: 844 }, { width: 1280, height: 1280 }],
      });
      assert.equal(baseline.frames.length, 3);
      await assert.rejects(
        work.experiment(baseline.id, {
          path: 'ignored.css',
          edits: [{ oldText: 'blue', newText: 'red' }],
        }),
        /未被受控预览加载/,
      );
      const candidate = await work.experiment(baseline.id, {
        path: 'cover.png',
        replacementPath: 'other.png',
      });
      assert.equal(candidate.frames.length, 3);
      for (const [index, frame] of candidate.frames.entries()) {
        assert(frame.width <= 1280 && frame.height <= 1280);
        assert.notEqual(frame.sha256, baseline.frames[index].sha256);
        assert.deepEqual(frame.viewport, baseline.frames[index].viewport);
      }
      await work.promote(candidate.id);
      assert.deepEqual(await readFile(join(root, 'cover.png')), b);
      await work.rollback(candidate.id);
      assert.deepEqual(await readFile(join(root, 'cover.png')), a);
    } finally {
      await close();
    }
  },
);

test(
  'an interrupted rendering leaves no active browser, artifact or modified source',
  native,
  async () => {
    const { root, service, close, dataDir } = await fixture();
    try {
      const index = '<button>Unverified result</button>';
      await writeFile(join(root, 'index.html'), index);
      const controller = new AbortController();
      let grants = 0;
      const work = service(async () => {
        if (++grants === 3) setTimeout(() => controller.abort(), 400);
      });
      await assert.rejects(work.capture({ path: 'index.html', settleMs: 4000 }, controller.signal));
      assert(controller.signal.aborted);
      assert.equal(await readFile(join(root, 'index.html'), 'utf8'), index);
      assert(!(await readdir(dataDir)).some((n) => n.startsWith('visual-')));
    } finally {
      await close();
    }
  },
);

function pdf() {
  const rect = (color: string) => {
    const stream = color + ' rg 0 0 240 180 re f\n';
    return '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream';
  };
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    ...[5, 6].map(
      (n) =>
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 180] /Resources << >> /Contents ' +
        n +
        ' 0 R >>',
    ),
    rect('1 0 0'),
    rect('0 0 1'),
  ];
  let result = '%PDF-1.4\n',
    xref = 'xref\n0 7\n0000000000 65535 f \n';
  objects.forEach((body, i) => {
    xref += result.length.toString().padStart(10, '0') + ' 00000 n \n';
    result += i + 1 + ' 0 obj\n' + body + '\nendobj\n';
  });
  return (
    result + xref + 'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + result.length + '\n%%EOF'
  );
}

test('PDF capture renders the requested page and rejects a non-existent page', native, async () => {
  const { root, service, close } = await fixture();
  try {
    await writeFile(join(root, 'slides.pdf'), pdf());
    const work = service();
    for (const page of [1, 2]) {
      const a = await work.capture({ path: 'slides.pdf', page, viewports });
      assert.equal(a.frames[0].pageCount, 2);
      assert.equal(a.frames[0].browser, undefined);
      const img = decodePng(await work.readFrame(a.id, a.frames[0].id));
      const pixel = (Math.floor(img.height / 2) * img.width + Math.floor(img.width / 2)) * 4;
      const redMinusBlue = img.data[pixel] - img.data[pixel + 2];
      assert.ok(page === 1 ? redMinusBlue > 150 : redMinusBlue < -150);
    }
    await assert.rejects(work.capture({ path: 'slides.pdf', page: 3, viewports }), /指定页/);
  } finally {
    await close();
  }
});

function pptx(color: string) {
  const text = (id: number, value: string, y: number, size: number, fill: string) => `
    <p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Label${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
    <p:spPr><a:xfrm><a:off x="705000" y="${y}"/><a:ext cx="7850000" cy="2330000"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
    <p:txBody><a:bodyPr anchor="t"/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="${size}" b="1">
      <a:solidFill><a:srgbClr val="${fill}"/></a:solidFill><a:latin typeface="Arial"/></a:rPr><a:t>${value}</a:t></a:r></a:p></p:txBody></p:sp>`;

  const ns = 'http://schemas.openxmlformats.org',
    type = 'application/vnd.openxmlformats-officedocument.presentationml.';
  const relationships = (kind: string, target: string) =>
    Buffer.from(
      `<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/${kind}" Target="${target}"/></Relationships>`,
    );
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': Buffer.from(`<Types xmlns="${ns}/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/ppt/presentation.xml" ContentType="${type}presentation.main+xml"/>
      <Override PartName="/ppt/slides/slide1.xml" ContentType="${type}slide+xml"/></Types>`),
      '_rels/.rels': relationships('officeDocument', 'ppt/presentation.xml'),
      'ppt/presentation.xml':
        Buffer.from(`<p:presentation xmlns:p="${ns}/presentationml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships">
      <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`),
      'ppt/_rels/presentation.xml.rels': relationships('slide', 'slides/slide1.xml'),
      'ppt/slides/slide1.xml':
        Buffer.from(`<p:sld xmlns:p="${ns}/presentationml/2006/main" xmlns:a="${ns}/drawingml/2006/main"><p:cSld><p:bg>
      <p:bgPr><a:solidFill><a:srgbClr val="112344"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
      <p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name="root"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      ${text(2, 'Q3     /     PRODUCT UPDATE', 615000, 1850, '9FCAE1')}
      ${text(3, 'Weekly active users', 1710000, 3820, color)}
      ${text(4, '+28%', 2540000, 10500, color)}
      ${text(5, 'July to September    ·    2026', 5440000, 1920, 'A2C2E5')}
      </p:spTree></p:cSld></p:sld>`),
    }),
  );
}

test(
  'sandboxed Impress renders candidate PPTX copies and restores original binary bytes',
  {
    ...native,
    skip: native.skip || !process.env.LIGHTMAO_SOFFICE_PATH,
  },
  async () => {
    const { root, service, close } = await fixture();
    try {
      const a = pptx('315784'),
        b = pptx('F9D977');
      await writeFile(join(root, 'deck.pptx'), a);
      await writeFile(join(root, 'other.pptx'), b);
      const work = service(),
        original = await work.capture({ path: 'deck.pptx', page: 1, viewports });
      const candidate = await work.experiment(original.id, {
        path: 'deck.pptx',
        replacementPath: 'other.pptx',
      });
      assert.equal(original.frames[0].pageCount, 1);
      assert.equal(candidate.frames[0].pageCount, 1);
      assert.notEqual(candidate.frames[0].sha256, original.frames[0].sha256);
      await evidence(work, original, 'pptx-baseline');
      await evidence(work, candidate, 'pptx-candidate');
      assert.deepEqual(await readFile(join(root, 'deck.pptx')), a);
      await work.promote(candidate.id);
      assert.deepEqual(await readFile(join(root, 'deck.pptx')), b);
      await work.rollback(candidate.id);
      assert.deepEqual(await readFile(join(root, 'deck.pptx')), a);
    } finally {
      await close();
    }
  },
);
