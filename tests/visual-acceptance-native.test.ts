import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { automaticViewports, visualProblem } from '../apps/agent/visual-acceptance.ts';
import {
  VisualArtifacts,
  visualExperimentChangeSchema,
  type VisualArtifact,
} from '../apps/agent/visual-artifacts.ts';
import { Store } from '../packages/shared/store.ts';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const edit = (path: string, oldText: string, newText: string) => ({
  path,
  edits: [{ oldText, newText }],
});

test('combined experiments require two to four unique in-scope text edits', () => {
  const main = edit('index.html', 'Title', 'New title');
  const related = ['a.css', 'b.js', 'c.svg'].map((path) => edit(path, 'red', 'blue'));
  const accepts = (items: typeof related) =>
    visualExperimentChangeSchema.safeParse({ ...main, related: items }).success;
  assert(accepts(related));
  assert(!accepts([]));
  assert(!accepts([main]));
  assert(!accepts([...related, edit('d.js', 'before', 'after')]));
  assert(!accepts([edit('../outside.css', 'a', 'b')]));
  assert(!accepts([edit('photo.png', 'a', 'b')]));
});

test('visible interaction goals require a matching input, full receipts and a changed last frame', () => {
  const input = (
    actionIds: string[],
    lastActionChanged?: boolean,
    actions = actionIds.length,
  ): VisualArtifact => ({
    id: 'sample',
    kind: 'baseline',
    input: { path: 'demo.html', actionIds },
    sourceSha256: digest('demo'),
    baseSha256: digest('demo'),
    createdAt: new Date().toISOString(),
    frames: [
      {
        id: 'frame-1',
        sha256: digest('frame'),
        width: 960,
        height: 600,
        viewport: { width: 960, height: 600 },
        errors: [],
        availableActionIds: [],
        webGL: false,
        browser: { loadMs: 20, actions, lastActionChanged },
      },
    ],
  });
  assert.match(visualProblem(input([]), { maxLoadMs: 10 }) ?? '', /20 毫秒/);
  assert.equal(visualProblem(input([]), { maxLoadMs: 20 }), undefined);
  assert.equal(visualProblem(input([]), {}), undefined);
  assert.match(
    visualProblem(input(['node-1:click'], true), { interaction: 'both' }) ?? '',
    /两种输入/,
  );
  const prompt = { interaction: 'click', visibleChange: true } as const;
  const click = 'node-1:click';
  assert.match(visualProblem(input(['game:start'], true), prompt) ?? '', /点击/);
  assert.match(
    visualProblem(input([click], true), { interaction: 'key', visibleChange: true }) ?? '',
    /按键/,
  );
  assert.match(visualProblem(input([click, 'wait'], true), prompt) ?? '', /settleMs/);
  assert.match(visualProblem(input([click], true, 0), prompt) ?? '', /实际操作回执/);
  assert.match(visualProblem(input([click]), prompt) ?? '', /画面核对回执/);
  assert.match(visualProblem(input([click], false), prompt) ?? '', /未检测到画面变化/);
  assert.equal(visualProblem(input([click], true), prompt), undefined);
  assert.equal(visualProblem(input([click], false), { interaction: 'click' }), undefined);
  assert.equal(visualProblem(input([click], false), { interaction: 'click' }), undefined);
  assert.equal(visualProblem(input([], false), {}), undefined);
});

test(
  'a confirmed inert click fails a visible outcome check until the integrated CSS and JS change produces visible pixels',
  { skip: process.platform !== 'darwin', timeout: 90_000 },
  async () => {
    const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'lm-visual-acceptance-')));
    const root = join(dataDir, 'project');
    const store = new Store(join(dataDir, 'store.db'));
    const executor = new IsolatedExecutor(dataDir);
    const work = new VisualArtifacts({
      store,
      executor,
      root,
      dataDir,
      ownerId: 'test',
      projectId: 'p',
      sessionId: 's',
      authorize: async () => {},
    });
    try {
      await mkdir(root);
      const files: Record<string, string> = {
        'index.html':
          '<!doctype html><link rel="stylesheet" href="app.css"><button>Reserve now</button><div hidden>Confirmed</div><script src="app.js"></script>',
        'app.css':
          'button{appearance:none;outline:none;border:0;color:black;background:white} div{background:lavender}',
        'app.js': 'document.querySelector("button").onclick = () => { /* inert */ };',
        'unused.css': 'body{color:red}',
      };
      for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
      const prompt = { responsive: true, interaction: 'click', visibleChange: true } as const;
      const path = 'index.html';
      const viewports = automaticViewports(prompt, path);
      const base = await work.capture({
        path,
        checks: prompt,
        viewports,
        actionIds: ['node-1:click'],
      });
      assert.equal(base.frames.length, 2);
      assert(base.frames.every((f) => f.browser?.actions === 1 && !f.browser.lastActionChanged));
      assert.match(visualProblem(base) ?? '', /未检测到画面变化/);
      assert.equal(visualProblem(base, { interaction: 'click' }), undefined);

      const css = edit('app.css', 'lavender', 'lightgreen');
      const js = edit('app.js', '/* inert */', 'document.querySelector("div").hidden = false;');
      const preview = await work.experiment(base.id, { ...css, related: [js] });
      assert.equal(preview.frames.length, 2);
      assert(preview.frames.every((f) => f.browser?.lastActionChanged));
      assert.equal(visualProblem(preview, prompt), undefined);
      assert.deepEqual(
        preview.previewEdits,
        [css, js].map(({ path, edits: [change] }) => ({
          path,
          expectedSha256: digest(files[path]),
          candidateSha256: digest(files[path].replace(change.oldText, change.newText)),
        })),
      );
      for (const edit of [css, js]) assert(work.observed(preview.id, edit.path));
      assert.match(
        visualProblem({ ...preview, frames: [preview.frames[0], base.frames[1]] }, prompt) ?? '',
        /未检测到画面变化/,
      );
      assert.match(
        visualProblem({ ...preview, frames: [preview.frames[0]] }, prompt) ?? '',
        /窄屏/,
      );
      assert.match(
        visualProblem({ ...preview, input: { ...preview.input, actionIds: ['wait'] } }, prompt) ??
          '',
        /点击/,
      );
      assert.match(
        visualProblem(
          { ...preview, frames: preview.frames.map((f) => ({ ...f, browser: undefined })) },
          prompt,
        ) ?? '',
        /回执/,
      );
      await assert.rejects(work.promote(preview.id), /多文件/);
      await assert.rejects(work.rollback(preview.id), /多文件/);
      await assert.rejects(
        work.experiment(base.id, { ...css, related: [edit('unused.css', 'red', 'blue')] }),
        /未被受控预览加载/,
      );
      for (const [name, text] of Object.entries(files))
        assert.equal(await readFile(join(root, name), 'utf8'), text);
    } finally {
      await executor.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  },
);
