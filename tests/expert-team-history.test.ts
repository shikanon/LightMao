import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import { expertTeamHistory } from '../apps/agent/expert-team-history.ts';

for (const section of ['sampleConversation', 'interruptedRun', 'runOutcome']) {
  test('history renders one ' + section + ' without restoring previous declarations', () => {
    const project = expertTeamHistory([], new Set());
    const messages = project([{
      role: 'system',
      timestamp: 1,
      content: 'other scope',
      sections: { [section]: 'original receipt', agentPolicy: 'blocked' },
      toolsAdded: [{ name: 'old_tool', description: 'old tool', parameters: { type: 'object', properties: {} } }],
    }]);
    assert.equal(getCurrentSystemPrompt(messages), 'original receipt');
    assert.deepEqual(getCurrentTools(messages), []);
  });
}
