import { checkMcpRequest } from './mcp-request.ts';
import {
  Client,
  parseJSONRPCMessage,
  serializeMessage,
  type JSONRPCMessage,
  type Transport,
} from '@modelcontextprotocol/client';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { mcpResponseMiB } from '../../packages/shared/types.ts';
import type { IsolatedProcess } from './isolation.ts';

// One decoded RPC message at a time. A long session or several catalog
// pages must not consume the budget for an unrelated subsequent result.
const mcpMessageBytes = mcpResponseMiB.default * 1024 * 1024;
export class SandboxedMcpTransport implements Transport {
  onclose?: Transport['onclose'];
  onerror?: Transport['onerror'];
  onmessage?: Transport['onmessage'];
  private closed = false;
  private closing?: Promise<void>;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private stderrBytes = 0;
  private stderr = Buffer.alloc(0);
  private failure?: string;
  private exit?: { code: number | null; signal: NodeJS.Signals | null };
  constructor(
    private proc: IsolatedProcess,
    private limit = mcpMessageBytes,
  ) {}
  async start() {
    this.proc.child.stdin.on('error', (error) => this.onerror?.(error));
    this.proc.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrBytes += chunk.length;
      this.stderr = Buffer.concat([this.stderr, chunk]).subarray(-64000);
    });
    this.proc.child.stdout.on('data', (chunk: Buffer) => {
      if (this.closed) return;
      let start = 0;
      while (start < chunk.length) {
        const boundary = chunk.indexOf(10, start);
        const piece = chunk.subarray(start, boundary === -1 ? chunk.length : boundary);
        this.pendingBytes += piece.length;
        if (this.pendingBytes > this.limit)
          return this.fail(
            'MCP 单条消息超过 ' + this.limit / 1024 / 1024 + ' MiB，请在连接配置调大上限或分批读取',
          );
        this.pending.push(piece);
        if (boundary === -1) break;
        const line = Buffer.concat(this.pending, this.pendingBytes).toString('utf8');
        this.pending = [];
        this.pendingBytes = 0;
        start = boundary + 1;
        if (!line.trim()) continue;
        try {
          this.onmessage?.(parseJSONRPCMessage(JSON.parse(line)));
        } catch {
          this.fail('MCP 返回了无效的协议消息');
          break;
        }
      }
    });
    void this.proc.done.then(
      (result) => {
        this.exit = result;
        return this.close();
      },
      () => this.fail('MCP 子进程启动失败'),
    );
  }
  diagnostics() {
    return {
      stderr: this.stderr.toString('utf8'),
      stderrBytes: this.stderrBytes,
      stderrTruncated: this.stderrBytes > this.stderr.length,
      ...(this.failure ? { failure: this.failure } : {}),
      ...this.exit,
    };
  }
  private fail(message: string) {
    if (this.closed) return;
    this.failure = message;
    this.onerror?.(new Error(message));
    void this.close();
  }
  async send(message: JSONRPCMessage) {
    if (this.closed) throw new Error('MCP 连接已关闭');
    const line = serializeMessage(message);
    checkMcpRequest(line, reason => { this.failure = reason; });
    await new Promise<void>((resolve, reject) =>
      this.proc.child.stdin.write(line, (error) => (error ? reject(error) : resolve())),
    );
  }
  async close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = Promise.resolve().then(async () => {
      this.onclose?.();
      await this.proc.close();
    });
    return this.closing;
  }
}

const localNames = new Set(['localhost', '127.0.0.1', '[::1]']);
export function mcpEndpoint(value: string, resolveIntranet = false) {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const intranet =
    localNames.has(url.hostname) ||
    (isIP(host)
      ? privateAddress(host)
      : resolveIntranet || !host.includes('.') || /\.(local|internal|lan|corp)$/i.test(host));
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    value.length > 2048 ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && intranet))
  )
    throw new Error('请输入 HTTPS 或内网 HTTP 的 MCP 地址，凭据请填写在请求头中');
  return url;
}
function privateAddress(address: string) {
  if (isIP(address) === 6)
    return address === '::1' || /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i.test(address);
  const [a, b] = address.split('.').map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}
export function mcpRedirectHeaders(headers: Headers, crossOrigin: boolean, read: boolean) {
  const next = new Headers(headers);
  if (crossOrigin) {
    // Never forward credentials or a session ID across origins.
    for (const key of [...next.keys()])
      if (!['accept', 'content-type', 'mcp-protocol-version'].includes(key)) next.delete(key);
  }
  if (read) next.delete('content-type');
  return next;
}
// Only the configured server can initiate redirects. Re-resolve each hop
// and pin the connection to the checked endpoint, including private DNS.
export function mcpFetch(
  endpoint: URL,
  signal: AbortSignal,
  onFailure?: (reason: string) => void,
  limit = mcpMessageBytes,
): typeof fetch {
  return async (input, init = {}) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.href !== endpoint.href) throw new Error('MCP 请求不能转向其他地址');
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    const body =
      init.body ?? (input instanceof Request ? Buffer.from(await input.arrayBuffer()) : undefined);
    if (
      body !== undefined &&
      body !== null &&
      typeof body !== 'string' &&
      !(body instanceof Uint8Array)
    )
      throw new Error('不支持此 MCP 请求体');
    if (body) checkMcpRequest(body as string | Uint8Array, onFailure);
    const combined = AbortSignal.any([
      signal,
      ...(init.signal ? [init.signal] : []),
      AbortSignal.timeout(120000),
      ...(input instanceof Request ? [input.signal] : []),
    ]);
    combined.throwIfAborted();
    const follow = async (
      target: URL,
      method: string,
      body: Uint8Array | string | undefined,
      headers: Headers,
      hops: number,
    ): Promise<Response> => {
      combined.throwIfAborted();
      const host = target.hostname.replace(/^\[|\]$/g, '');
      const addresses = isIP(host)
        ? [{ address: host, family: isIP(host) }]
        : await lookup(host, { all: true });
      if (!addresses.length) throw new Error('无法解析 MCP 服务地址');
      const address = addresses.find((a) => a.family === 4) ?? addresses[0];
      if (target.protocol === 'http:' && !privateAddress(address.address))
        throw new Error('公网 MCP 地址请使用 HTTPS，内网 HTTP 请检查域名解析');
      combined.throwIfAborted();
      return new Promise<Response>((resolve, reject) => {
        const request = (target.protocol === 'https:' ? httpsRequest : httpRequest)(
          target,
          {
            method,
            family: address.family,
            headers: Object.fromEntries(headers),
            signal: combined,
            lookup: (_name, _options, callback) => callback(null, address.address, address.family),
          },
          (response) => {
            // Streamable HTTP can also issue an optional GET or a cleanup DELETE.
            // Neither is evidence that the tool POST failed.
            const status = response.statusCode || 502;
            if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
              response.destroy();
              const next = URL.parse(response.headers.location, target);
              const fail = (reason: string) => {
                if (method === 'POST') onFailure?.(reason);
                reject(new Error(reason));
              };
              if (hops >= 8) return fail('MCP 重定向超过 8 次，请检查服务入口');
              if (
                !next ||
                next.username ||
                next.password ||
                (next.origin !== target.origin && next.protocol !== 'https:')
              )
                return fail('MCP 重定向地址无效或跨站未使用 HTTPS');
              const read = status === 303 && method !== 'HEAD';
              const nextHeaders = mcpRedirectHeaders(headers, next.origin !== target.origin, read);
              // Preserve the RPC body on server canonicalization (e.g. /mcp/).
              resolve(
                follow(next, read ? 'GET' : method, read ? undefined : body, nextHeaders, hops + 1),
              );
              return;
            }
            if (method === 'POST' && status >= 300) onFailure?.('MCP HTTP ' + status);
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(response.headers))
              if (value !== undefined)
                responseHeaders.set(key, Array.isArray(value) ? value.join(', ') : value);
            let bytes = 0;
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                response.on('data', (chunk: Buffer) => {
                  bytes += chunk.length;
                  if (bytes > limit) {
                    if (method === 'POST')
                      onFailure?.(
                        'MCP 单次响应超过 ' +
                          limit / 1024 / 1024 +
                          ' MiB 上限，请在连接配置调大上限或分批读取',
                      );
                    response.destroy(new Error('MCP 响应超过上限'));
                  } else {
                    controller.enqueue(chunk);
                    if ((controller.desiredSize || 0) <= 0) response.pause();
                  }
                });
                response.on('end', () => controller.close());
                response.on('error', (error) => controller.error(error));
              },
              pull() {
                response.resume();
              },
              cancel() {
                response.destroy();
                request.destroy();
              },
            });
            if ([204, 205, 304].includes(status) || method === 'HEAD') {
              response.resume();
              resolve(new Response(null, { status, headers: responseHeaders }));
            } else resolve(new Response(stream, { status, headers: responseHeaders }));
          },
        );
        request.on('error', (error: NodeJS.ErrnoException) => {
          if (
            method === 'POST' &&
            error.code &&
            /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND)$/.test(error.code)
          )
            onFailure?.('MCP 网络错误 ' + error.code);
          reject(error);
        });
        request.end(body || undefined);
      });
    };
    return follow(
      target,
      (init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase(),
      body ?? undefined,
      headers,
      0,
    );
  };
}

export const newMcpClient = (validator: ConstructorParameters<typeof Client>[1]) =>
  new Client({ name: 'LightMao', version: '0.1.0' }, validator);
