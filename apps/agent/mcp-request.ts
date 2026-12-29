// One limit for schema guidance, local preflight and the actual wire message.
// The SDK assigns the id and may add protocol metadata after preflight.
export const mcpRequestBytes = 256_000;
export function checkMcpRequest(body: string | Uint8Array, onFailure?: (reason: string) => void) {
  const bytes = Buffer.byteLength(body);
  if (bytes <= mcpRequestBytes) return;
  const reason = `MCP 请求超过 ${mcpRequestBytes} 字节上限（完整 UTF-8 请求 ${bytes} 字节），尚未发送，请分批或改用文件引用。`;
  onFailure?.(reason);
  throw Object.assign(Error(reason), { statusCode: 400, code: 'MCP_INPUT_LIMIT', bytes });
}
