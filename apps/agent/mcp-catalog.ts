import type { Client } from '@modelcontextprotocol/client';
import type { McpToolInfo } from '../../packages/shared/types.ts';
import { safeMcpSchema } from './mcp-schema.ts';

// listTools() aggregates pages internally. Request pages explicitly so each
// cursor and the combined size can be checked before requesting another page.
export async function discoverMcpTools(client: Client, signal: AbortSignal, redact: (text: string) => string) {
  const byName = new Map<string, McpToolInfo>(), seen = new Set<string>(), cursors = new Set<string>();
  const skipped = new Map<string, string>();
  let cursor: string | undefined, bytes = 0, ordinal = 0;
  do {
    signal.throwIfAborted();
    const response = await client.request({ method: 'tools/list', ...(cursor && { params: { cursor } }) },
      { signal, timeout: 8000 });
    bytes += Buffer.byteLength(JSON.stringify(response));
    if (bytes > 32 * 1024 * 1024) throw Error('MCP 工具目录超过 32 MiB，请按服务拆分。');
    for (const tool of response.tools) {
      ordinal++;
      const name = tool.name;
      if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(name) || redact(name) !== name) {
        skipped.set('#' + ordinal, '工具名不受支持或包含专用凭据');
        continue;
      }
      if (seen.has(name)) {
        byName.delete(name);
        skipped.set(name, '工具名重复，已隔离所有同名定义');
        continue;
      }
      seen.add(name);
      try {
        const inputSchema = safeMcpSchema(tool.inputSchema);
        if (inputSchema.type !== 'object') throw Error('工具参数必须为对象');
        const entry: McpToolInfo = {
          name,
          description: (tool.description || '').slice(0, 2000),
          inputSchema,
          outputSchema: tool.outputSchema ? safeMcpSchema(tool.outputSchema, true) : undefined,
          readOnly: tool.annotations?.readOnlyHint === true,
        };
        const serialized = JSON.stringify(entry);
        if (redact(serialized) !== serialized) throw Error('定义包含专用凭据');
        byName.set(name, entry);
      } catch (error) {
        skipped.set(name, redact((error as Error).message).slice(0, 200));
      }
    }
    cursor = response.nextCursor;
    if (cursor && cursors.has(cursor)) throw Error('插件分页游标重复，未保存不完整目录');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return {
    tools: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    skipped: [...skipped].map(([name, reason]) => ({ name, reason })),
  };
}
