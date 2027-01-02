// Loopback-only upstream for isolated QA servers. No production route or client switch.
import { createServer, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApi, type ApiOptions } from '../apps/api/server.ts';

type Completion = {
  model: string;
  messages: { role: string; content?: string | { type: string; text?: string }[] }[];
  tools?: { function: { name: string } }[];
};

function selectedSkill(messages: Completion['messages']) {
  for (const message of messages.toReversed()) {
    const text =
      typeof message.content === 'string'
        ? message.content
        : message.content?.map((part) => part.text).join('\n');
    const list = text?.match(/<available_skills [^>]*>\s*(.*?)\s*<\/available_skills>/s)?.[1];
    if (!list) continue;
    try {
      const skills: unknown = JSON.parse(list);
      if (Array.isArray(skills))
        return skills.find((row) => Array.isArray(row) && row[3] === true)?.[0];
    } catch {
      /* Truncated metadata has no usable selection. */
    }
  }
}

type ToolFixture = ({ path: string; content: string } | { question: string; options: string[] }
  | { requirements: (last: string) => object[] | undefined }) & {
  personalReply?: (message: string) => object;
  personalDelivery?: () => string;
};
export function mockCompletion(body: Completion, res: ServerResponse, output?: ToolFixture) {
  const id = randomUUID();
  const available = new Set(body.tools?.map((tool) => tool.function.name));
  const last = body.messages.findLastIndex((message) => message.role === 'user');
  const results = body.messages.slice(last + 1).filter((message) => message.role === 'tool');
  const names = ['list_files', 'inspect_project'].filter((name) => available.has(name));
  if (output && 'path' in output && available.has('write_file') && JSON.stringify(body.messages[last]?.content ?? '').includes(output.path))
    names.splice(0, names.length, 'write_file');
  const skillId = selectedSkill(body.messages);
  if (skillId && available.has('read_skill_resource')) names.push('read_skill_resource');
  if (output && 'question' in output && available.has('request_user_choice'))
    names.splice(0, names.length, 'request_user_choice');
  const requirements = output && 'requirements' in output && available.has('load_capabilities') && !results.length
    ? output.requirements(JSON.stringify(body.messages[last]?.content ?? '')) : undefined;
  if (requirements) names.splice(0, names.length, 'load_capabilities');
  const calls = results.length
    ? []
    : names.map((name, index) => ({
        index,
        id: randomUUID(),
        type: 'function',
        function: {
          name,
          arguments: JSON.stringify(
            name === 'load_capabilities' ? { requirements } :
            name === 'write_file' || name === 'request_user_choice' ? output : name === 'read_skill_resource'
              ? { skillId, path: 'SKILL.md' }
              : name === 'list_files'
                ? { path: '.' }
                : {},
          ),
        },
      }));
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  function frame(delta: unknown, finish_reason: string | null = null) {
    const chunk = {
      id,
      model: body.model,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      choices: [{ index: 0, delta, finish_reason }],
      ...(finish_reason && {
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      }),
    };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
  }
  const lastText = JSON.stringify(body.messages[last]?.content ?? '');
  if (output?.personalReply && lastText.includes('personalGoalReview')) {
    frame({ role:'assistant', content:JSON.stringify({verdict:'complete',reason:'已核对本次文件交付。',refs:['file-0']}) });
    frame({}, 'stop');
    res.end('data: [DONE]\n\n');
    return;
  }
  if (output?.personalReply && lastText.includes('currentUser')) {
    frame({ role:'assistant', content: JSON.stringify(output.personalReply(lastText)) });
    frame({}, 'stop');
    res.end('data: [DONE]\n\n');
    return;
  }
  if (calls.length) frame({ role: 'assistant', tool_calls: calls });
  else if (output?.personalDelivery && results.length && 'path' in output && lastText.includes(output.path))
    frame({ role: 'assistant', content: output.personalDelivery() });
  else {
    frame({
      role: 'assistant',
      content: results.length ? '### 项目上下文已就绪\n\n' : '### 检查完成\n\n',
    });
    frame({ content: '收到 ' + results.length + ' 条工具结果。请在执行记录中查看详情。' });
  }
  frame({}, calls.length ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
}

export async function startMockModel(output?: ToolFixture) {
  const arkKey = randomUUID();
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/chat/completions') return res.writeHead(404).end();
    if (req.headers.authorization !== 'Bearer ' + arkKey) return res.writeHead(401).end();
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.stream !== true || !Array.isArray(body.messages)) return res.writeHead(400).end();
      mockCompletion(body, res, output);
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Mock server failed to bind');
  return {
    arkKey,
    arkBase: 'http://127.0.0.1:' + address.port,
    close: async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

export async function createMockApi(
  options: Omit<ApiOptions, 'arkBase' | 'arkKey'>,
  factory = createApi,
  output?: ToolFixture,
) {
  const { close, ...upstream } = await startMockModel(output);
  try {
    const api = await factory({ ...options, ...upstream });
    api.app.addHook('onClose', close);
    return api;
  } catch (error) {
    await close();
    throw error;
  }
}
