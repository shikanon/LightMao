import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { analyzeGodotIntegration } from '../apps/agent/godot-integration.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const files = [
  { path: 'main.gd', text: 'extends Node2D\nvar image = load("res://asset.png")\n' },
  { path: 'project.godot', text: '[application]\nrun/main_scene="res://Main.tscn"\n' },
  { path: 'Main.tscn', text: '[ext_resource type="Script" path="res://main.gd" id="1"]\n' },
].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const manifest = files.map(f => ({ path: f.path, bytes: Buffer.byteLength(f.text), sha256: sha(f.text) }));
const report = analyzeGodotIntegration('project.godot', { files: manifest,
  sha256: sha(JSON.stringify(manifest)), totalBytes: manifest.reduce((n, f) => n + f.bytes, 0),
  excluded: [], excludedCount: 0 }, files.map(f => ({ ...f, sha256: sha(f.text) })));
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
test('new binary presence, source changes and an archived reread retire the original Godot source diagnostic', async () => {
  const dir = await mkdtemp('/tmp/lm-godot-integration-context-'), store = new Store(join(dir, 'db'));
  try {
    const archive = new ToolContextArchive(store), messages: AgentMessage[] = [];
    const append = (id: string, name: string, args: ToolCall['arguments'], value: unknown, at: number) => {
      const call: ToolCall = { type: 'toolCall', id, name, arguments: args };
      messages.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
        timestamp: at, content: [call], stopReason: 'toolUse', usage } satisfies AssistantMessage);
      const detail = archive.save(scope, call, { content: [{ type: 'text', text: JSON.stringify(value) }],
        details: {} }, false, new Date(at + 1).toISOString());
      messages.push({ role: 'toolResult', toolCallId: id, toolName: name, timestamp: at + 1,
        ...archive.result(detail), isError: false });
      return detail;
    };
    const original = append('diagnostic', 'inspect_godot_integration', {}, report, 1000);
    const ids = (m: AgentMessage[]) => m.flatMap(v => v.role === 'toolResult' ? [v.toolCallId] : []);
    const current = new Map(manifest.map(f => [f.path, f.sha256]));
    assert(ids(archive.normalize(messages, scope, undefined, { purpose: 'main', fileVersions: current })).includes('diagnostic'));
    const changed = new Map(current); changed.set('asset.png', sha('actual binary presence'));
    assert(!ids(archive.normalize(messages, scope, undefined, { purpose: 'main', fileVersions: changed })).includes('diagnostic'));
    const replaced = new Map(current); replaced.set('main.gd', sha('new source'));
    assert(!ids(archive.normalize(messages, scope, undefined, { purpose: 'main', fileVersions: replaced })).includes('diagnostic'));
    append('edit', 'edit_file', { path: 'main.gd', oldText: 'old', newText: 'new' }, {}, 1002);
    append('reread', 'read_tool_result', { ref: original.id }, { historical: true }, 1004);
    const normalized = archive.normalize(messages, scope);
    assert(!ids(normalized).includes('diagnostic')); assert(!ids(normalized).includes('reread'));
    const raw = store.get<{ text: string }>('tool-payload', original.id, scope.ownerId)!;
    assert.equal(sha(raw.text), original.sha256);
    assert.equal(JSON.parse(raw.text).result.content[0].text, JSON.stringify(report));
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
