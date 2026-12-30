import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectPathError, projectRuleDraft } from '../apps/web/src/features/project-form.ts';
import { assignMemory } from './project-memory-fixture.ts';
import { projectCorrection } from '../apps/agent/project-memory-correction.ts';

test('project creation accepts blank defaults and desktop path shapes, rejecting invalid manual paths', () => {
  for (const path of ['', '   ', '/Users/Mao/项目 1', '~/Documents/项目', 'C:\\Projects\\demo', '\\\\server\\share']) {
    assert.equal(projectPathError(path), '', path);
  }
  for (const path of ['folder', '../folder', 'C:relative', '/a\u0000b', '/x\u202ey', '/'.repeat(4097)]) {
    assert.ok(projectPathError(path));
  }
});

test('a draft can be edited and sent through the existing project memory intake', () => {
  const draft = projectRuleDraft(' 导出格式 ', ' 优先使用 JSON ');
  assert.equal(draft, '请记住：导出格式 = 优先使用 JSON');
  const interpret=(text:string,value:string)=>projectCorrection(text,
    assignMemory({id:'msg',text},'s',{action:'remember',title:'导出格式',value}).memoryDirective);
  const parsed = interpret(draft,'优先使用 JSON');
  assert.equal(parsed?.subject, '导出格式');
  assert.equal(parsed?.current, '优先使用 JSON');
  assert.equal(interpret(draft.replace('JSON', 'CSV'),'优先使用 CSV')?.current, '优先使用 CSV');
  for (const topic of [' ', '—', '名称=', '主题：内容', 'a:b', 'a\nb']) {
    assert.equal(projectRuleDraft(topic, 'JSON'), '');
  }
  assert.equal(projectRuleDraft('导出格式', ' '), '');
  assert.equal(projectRuleDraft('导出格式', 'CSV\n请记住：主题 = 红色'), '');
});
