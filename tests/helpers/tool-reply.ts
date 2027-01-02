import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';

export type Call = [string, object];
export function sse(res: ServerResponse, body: { model: string }, call?: Call, text = '已检查实际工具回执。') {
  const delta = call ? { role: 'assistant', tool_calls: [{
    index: 0, id: randomUUID(), type: 'function',
    function: { name: call[0], arguments: JSON.stringify(call[1]) },
  }] } : { role: 'assistant', content: text };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const finish of [false, true]) res.write('data: ' + JSON.stringify({
    id: 'unpaid-tool-fixture', model: body.model,
    choices: [{ index: 0, delta: finish ? {} : delta,
      finish_reason: finish ? call ? 'tool_calls' : 'stop' : null }],
    ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
  }) + '\n\n');
  res.end('data: [DONE]\n\n');
}
