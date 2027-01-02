import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApi } from '../apps/api/server.ts';
import { agentRuntime } from '../apps/agent/agent-runtime.ts';
import { capabilityGuides, isGuidedTool } from '../apps/agent/capability-guides.ts';
import { createSkillReader } from '../apps/agent/skill-tools.ts';
import type { LocalSkills } from '../apps/agent/skills.ts';
import { browserNames } from '../packages/shared/builtin-browser.ts';
import { catalog, defaultSkills } from '../packages/shared/catalog.ts';
import { computerNames, computerSkill, previousComputerSkill } from '../packages/shared/computer-use.ts';
import { expertTeamIds, isGameExpertTeam, skillAvailable, workbenchTeams } from '../packages/shared/expert-teams.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';
import { shellToolNames } from '../packages/shared/shell-tools.ts';
import type { CloudBootstrap, Skill } from '../packages/shared/types.ts';
import { digest, parseSkill, skillSummary } from '../packages/skills/format.ts';

const stock = defaultSkills.map(s => skillSummary(s));
const prior = async (): Promise<Skill> => ({
  ...computerSkill, name: previousComputerSkill.name, description: previousComputerSkill.description,
  content: (await readFile(new URL('./fixtures/computer-use-pre-chapters.md', import.meta.url), 'utf8')).trimEnd(),
});

test('every scoped specialist tool belongs to one readable guide and core tools stay direct', () => {
  const direct = new Set([...shellToolNames, 'list_files', 'read_file', 'search_project', 'write_file',
    'edit_file', 'delete_file', 'apply_patch', 'project_memory', 'verify_project', 'mcp_external']);
  for (const name of direct) assert.equal(isGuidedTool(name), false, name);
  for (const team of [null, ...expertTeamIds]) {
    const runtime = agentRuntime(team);
    const backend = runtime.scope({ plugins: catalog, features: {
      contentGeneration: { image: true, audio: true, video: true },
    } } as CloudBootstrap, undefined);
    const tools = [...backend.plugins.flatMap(p => p.tools), 'search_music', 'import_music'];
    const skills = stock.filter(s => skillAvailable(s, 'project', team));
    const guides = capabilityGuides({ team, skills, tools });
    assert.equal(guides.skills.filter(s => s.slug === 'content-creation-orchestration').length,
      team === 'content-creation' ? 1 : 0);
    assert.equal(guides.skills.filter(s => s.slug === 'game-development-orchestration').length,
      isGameExpertTeam(team) ? 1 : 0);
    for (const name of tools) {
      if (direct.has(name)) continue;
      assert(isGuidedTool(name), name);
      const owner = guides.guideForTool(name);
      assert(owner, name);
      assert.deepEqual(guides.skills.filter(s => guides.toolsForSkill(s.id).includes(name)), [owner], name);
      const pages = ['SKILL.md', ...guides.chapters(owner.id)].map(path => guides.read(owner.id, path)).join('\n');
      assert(pages.includes(name) && pages.includes('invoke_capability'), name);
      assert(!pages.includes('load_capabilities'), name);
      assert.equal(guides.read(owner.id, '__proto__'), undefined);
      assert.equal(guides.read(owner.id, '../SKILL.md'), undefined);
    }
    for (const skill of guides.skills.filter(s => s.id.startsWith('builtin:'))) {
      const root = guides.read(skill.id, 'SKILL.md')!;
      assert.equal(parseSkill(root).name, skill.slug);
      assert.equal(skill.totalBytes, Buffer.byteLength(root));
      assert(!root.includes('parameters'));
    }
    const policy = runtime.policy({ references: [], allowed: tools, assetOnly: false,
      audioGeneration: true, engine: 'Web' });
    for (const name of tools.filter(isGuidedTool)) assert(!policy.includes(name), name);
    if (!isGameExpertTeam(team)) {
      assert(!guides.skills.some(s => s.slug?.startsWith('game-')));
      assert.equal(guides.guideForTool('run_browser_playtest'), undefined);
    }
  }
});

test('an authorization change updates the guide and hides obsolete media options in the same run', () => {
  let names: string[] = [];
  const guides = capabilityGuides({ team: 'content-creation', skills: stock, tools: () => names });
  const id = 'builtin:media-generation';
  assert(!guides.skills.some(s => s.id === id));
  names = ['generate_video', 'generate_image', 'get_media_job'];
  assert.equal(guides.guideForTool('generate_image')?.id, id);
  assert.match(guides.read(id, 'SKILL.md')!, /generate_image/);
  names = ['generate_audio', 'get_media_job'];
  assert.equal(guides.guideForTool('generate_image'), undefined);
  assert.deepEqual(guides.toolsForSkill(id), ['generate_audio', 'get_media_job']);
  assert.doesNotMatch(guides.read(id, 'SKILL.md')!, /generate_video|generate_image|图片|视频/);
  names = [];
  assert.equal(guides.read(id, 'SKILL.md'), undefined);
  assert.deepEqual(guides.toolsForSkill(id), []);
});

test('game and creation prompts defer production, timing, playback and music guidance to their own pages', () => {
  const tools = ['analyze_reference', 'inspect_playtest_capture', 'run_browser_playtest',
    'prepare_game_asset', 'edit_game_asset_slot', 'search_music', 'import_music'];
  const game = capabilityGuides({ team: 'game-canvas-2d', skills: stock, tools });
  const reference: ReferenceMedia = {
    id: 'ref', projectId: 'p', name: 'clip.mp4', mime: 'video/mp4', bytes: 10,
    sha256: 'f'.repeat(64), createdAt: '', status: 'ready', hasAudio: true, frames: [], audios: [],
    analyses: [{ purpose: 'audio', status: 'completed', jobId: 'existing-job', summary: 'LONG_AUDIO_REPORT'.repeat(1000) }],
  };
  const policy = agentRuntime('game-canvas-2d').policy({
    references: [reference], allowed: tools, assetOnly: true, audioGeneration: true, engine: 'Web',
  });
  assert.match(policy, /只制作与验证指定素材/);
  assert.match(policy, /existing-job/);
  assert.doesNotMatch(policy, /LONG_AUDIO_REPORT|audioWindow|event-audio|stopEvidence|inspect_playtest_capture/);
  const guide = (tool: string) => {
    const id = game.guideForTool(tool)!.id;
    return game.read(id, game.chapters(id)[0] || 'SKILL.md')!;
  };
  assert.match(guide('analyze_reference'), /audioWindow.*resolution=native/s);
  assert.match(guide('inspect_playtest_capture'), /stopEvidence.*audioClipId.*referenceAudio/s);
  assert.match(guide('prepare_game_asset'), /槽位.*event-audio.*web-audio-runtime/s);
  const creation = capabilityGuides({ team: 'content-creation', skills: [], tools });
  const entry = creation.read('builtin:content-creation-orchestration', 'SKILL.md')!;
  assert.match(entry, /知识观点视频.*视频素材搜索.*代码制作视频.*视频模型直出/s);
  assert.doesNotMatch(entry, /search_music|import_music/);
  assert.match(guide('search_music'), /参考条目没有音频.*available=true.*Music Search.*离线/);
});

test('one computer guide serves targeted browser, desktop, transfer and handoff pages', async () => {
  const old = skillSummary(await prior());
  assert.equal(old.sha256, previousComputerSkill.summarySha256);
  let names = [...browserNames, ...computerNames];
  const guides = capabilityGuides({ team: null, skills: [old], tools: () => names });
  assert.equal(guides.skills.length, 1);
  assert.equal(guides.skills[0].name, '电脑与浏览器操作');
  assert.equal(guides.guideForTool('browser_open')?.id, guides.guideForTool('computer_session')?.id);
  assert.equal(guides.read(old.id, 'SKILL.md'), computerSkill.content);
  assert(computerSkill.content.length < 800);
  assert.doesNotMatch(computerSkill.content, /browser_action|computer_action|load_capabilities/);
  assert.deepEqual(guides.chapters(old.id),
    ['references/browser.md', 'references/desktop.md', 'references/upload.md', 'references/handoff.md']);
  const read = (chapter: string) => guides.read(old.id, 'references/' + chapter + '.md')!;
  assert.doesNotMatch(read('browser'), /computer_/);
  assert.doesNotMatch(read('desktop'), /browser_action/);
  assert.match(read('desktop'), /nativeWindows 为 false 时禁止使用 app 或 windowId/);
  assert.match(read('upload'), /expectedDownloads/);
  assert.match(read('upload'), /verified 为 true/);
  assert.match(read('handoff'), /用户点继续前不要调用其他工具/);
  for (const group of [browserNames, computerNames]) {
    names = group;
    const browser = group === browserNames;
    assert.equal(read(browser ? 'desktop' : 'browser'), undefined);
    for (const path of guides.chapters(old.id)) {
      assert.doesNotMatch(guides.read(old.id, path)!, browser ? /computer_/ : /browser_action|browser_observe/);
    }
  }
  const custom = { ...old, sha256: digest('custom') };
  const edited = capabilityGuides({ team: null, skills: [custom], tools: names });
  assert.equal(edited.read(custom.id, 'SKILL.md'), undefined);
  const paused = capabilityGuides({ team: null, skills: [{ ...old, enabled: false }], tools: browserNames });
  assert(!paused.skills.some(s => s.slug === 'computer-use'));
  assert.equal(paused.guideForTool('computer_action'), undefined);
  assert(paused.guideForTool('browser_open'));
});

test('the transfer chapter guides a first connection without exposing unavailable actions', () => {
  let names = ['browser_open', 'computer_session'];
  const guides = capabilityGuides({ team: null, skills: [skillSummary(computerSkill)], tools: () => names });
  const read = () => guides.read(computerSkill.id, 'references/upload.md')!;
  assert.match(read(), /接入目标/);
  assert.doesNotMatch(read(), /browser_action|computer_action/);
  names = ['browser_open', 'browser_action'];
  assert.match(read(), /browser_action/);
  assert.doesNotMatch(read(), /computer_action/);
  names = [];
  assert.equal(read(), undefined);
});

test('official practices are in the selected workbench skill pages, never the index or general conversation', async () => {
  const examples = {
    'game-canvas-2d': ['browser-game-loop', '脚底抖动'],
    'game-threejs-3d': ['threejs-game-loop', '转动相机'],
    'game-godot': ['godot-game-loop', '攻击判定'],
    'content-creation': ['content-creation-orchestration', '现场证据'],
  };
  const select = (team: (typeof workbenchTeams)[number]['id'] | null) =>
    capabilityGuides({ team, skills: stock.filter(s => skillAvailable(s, 'project', team)), tools: [] });
  const general = select(null);
  for (const team of workbenchTeams) {
    const guides = select(team.id);
    const [slug, example] = examples[team.id];
    const key = (s: (typeof stock)[number]) => s.slug || s.id;
    assert(!general.skills.some(s => key(s) === slug || key(s) === 'game-development-orchestration'));
    assert.doesNotMatch(JSON.stringify(guides.skills), /官方默认经验/);
    const reader = createSkillReader(guides.skills, {} as LocalSkills, 'test',
      async id => defaultSkills.find(s => s.id === id)!, false, { guides, tools: () => [], learned() {} });
    const body = async (name: string) => {
      const skillId = guides.skills.find(s => key(s) === name)!.id;
      const result = await reader.execute('practice', { skillId });
      const page = JSON.parse((result.content[0] as { text: string }).text);
      assert.equal(page.data.nextOffset, null);
      assert.match(page.data.text, /官方默认经验.*用户要求和适用的项目经验优先/s);
      return page.data.text as string;
    };
    assert((await body(slug)).includes(example));
    if (isGameExpertTeam(team.id))
      assert.match(await body('game-development-orchestration'), /复用原画或生成素材.*实时绘制.*几何图形/);
    for (const [other] of Object.values(examples))
      if (other !== slug) assert(!guides.skills.some(s => key(s) === other));
  }
});

test('official practices update only exact old copies, including Markdown with seeded slugs', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lm-workbench-practice-'));
  const api = await createApi({ dataDir, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const originals = api.store.list<Skill>('skill', owner);
    const changed: Skill[] = [], untouched: Skill[] = [];
    for (const slug of ['game-development-orchestration', 'browser-game-loop', 'threejs-game-loop', 'godot-game-loop']) {
      const current = originals.find(s => s.slug === slug)!;
      const content = (await readFile(new URL('./fixtures/' + slug + '-pre-workbench-practice.md', import.meta.url), 'utf8')).trimEnd();
      const old = { ...current, content, enabled: false, revision: 9 };
      api.store.put('skill', owner, old);
      changed.push({ ...old, content: current.content, revision: 10 });
      untouched.push(
        { ...old, id: slug + '-body', content: content + '\n用户编辑' },
        { ...old, id: slug + '-description', description: '仅供本项目使用' },
        { ...old, id: slug + '-slug', slug: 'personal' },
        { ...old, id: slug + '-format', format: old.format === 'agent-skill' ? 'markdown' : 'agent-skill' },
      );
      if (slug === 'godot-game-loop') {
        const missed = { ...old, id: slug + '-missed',
          content: content.split('\n').filter(line => !line.startsWith('已加工动作读prepare_game_asset')).join('\n') };
        api.store.put('skill', owner, missed);
        changed.push({ ...missed, content: current.content, revision: 10 });
      }
    }
    for (const s of untouched) api.store.put('skill', owner, s);
    const marker = owner + ':workbench-practice-v1';
    api.store.remove('skill-upgrade', marker, owner);
    for (let i = 0; i < 2; i++) {
      assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
      for (const s of changed) {
        const current = api.store.get<Skill>('skill', s.id, owner)!;
        assert.deepEqual(current, { ...s, updatedAt: current.updatedAt });
      }
      for (const s of untouched) assert.deepEqual(api.store.get('skill', s.id, owner), s);
    }
  } finally { await api.app.close(); await rm(dataDir, { recursive: true, force: true }); }
});

test('usage descriptions upgrade exact originals once without replacing custom text or re-enabling a skill', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lm-skill-description-'));
  const api = await createApi({ dataDir, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id;
    const headers = { authorization: 'Bearer ' + login.token };
    const previous = [
      ['modern-web-guidance', '离线检索GoogleChrome官方Web指南。前端布局、性能、输入、音频或浏览器兼容问题时使用，不用于游戏质量验收。'],
      ['game-art-production', '为游戏或视频复刻制作统一风格的角色、动作、场景、图标和演出素材，管理参考、资产清单、透明通道与游戏内呈现。'],
      ['game-player-testing', '验证真实输入与同源音画，保留试玩证据。'],
    ];
    const originals = api.store.list<Skill>('skill', owner);
    for (const [slug, description] of previous) {
      const stock = originals.find(s => s.slug === slug)!;
      const old = { ...stock, description, enabled: false, revision: 4,
        content: stock.content.replace(stock.description, description) };
      api.store.put('skill', owner, old);
      api.store.put('skill', owner, { ...old, id: slug + '-custom', description: '个人适用范围' });
      api.store.put('skill', owner, { ...old, id: slug + '-edited', content: old.content + '\n用户补充' });
    }
    api.store.remove('skill-upgrade', owner + ':skill-usage-descriptions-v1', owner);
    for (let i = 0; i < 2; i++) {
      assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
      for (const [slug] of previous) {
        const stock = originals.find(s => s.slug === slug)!;
        const current = api.store.get<Skill>('skill', stock.id, owner)!;
        assert.equal(current.description, stock.description);
        assert.equal(current.content, stock.content);
        assert.equal(current.enabled, false);
        assert.equal(current.revision, 5);
        assert.equal(api.store.get<Skill>('skill', slug + '-custom', owner)?.description, '个人适用范围');
        assert.equal(api.store.get<Skill>('skill', slug + '-edited', owner)?.revision, 4);
      }
    }
  } finally {
    await api.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('computer guide upgrade matches original bytes once while preserving edits and disabled state', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lm-guide-upgrade-'));
  const api = await createApi({ dataDir, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id;
    const original = api.store.list<Skill>('skill', owner).find(s => s.slug === computerSkill.slug)!;
    const old = { ...await prior(), id: original.id, enabled: false, revision: 11 };
    assert.equal(digest(old.content), previousComputerSkill.bodySha256);
    api.store.put('skill', owner, old);
    const edits = [
      { ...old, id: 'edited-body', content: old.content + '\n自定义规则' },
      { ...old, id: 'edited-description', description: '用户自定义说明' },
      { ...old, id: 'edited-name', name: '我的桌面操作' },
    ];
    for (const edit of edits) api.store.put('skill', owner, edit);
    api.store.remove('skill-upgrade', owner + ':computer-browser-chapters-v1', owner);
    for (let i = 0; i < 2; i++) {
      const response = await api.app.inject({ url: '/api/bootstrap', headers: { authorization: 'Bearer ' + login.token } });
      assert.equal(response.statusCode, 200);
      const current = api.store.get<Skill>('skill', old.id, owner)!;
      assert.equal(current.name, computerSkill.name);
      assert.equal(current.description, computerSkill.description);
      assert.equal(current.content, computerSkill.content);
      assert.equal(current.revision, 12);
      assert.equal(current.enabled, false);
      for (const edit of edits) assert.deepEqual(api.store.get('skill', edit.id, owner), edit);
    }
  } finally {
    await api.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
