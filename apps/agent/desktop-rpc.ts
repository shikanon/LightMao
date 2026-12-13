import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';

export interface ParentPort {
  postMessage(message: unknown): void;
  on(event: 'message', receive: (event: { data: unknown }) => void): void;
}

type AgentRequest = {
  path: string;
  method: string;
  headers: Record<string, string>;
  upload: boolean;
};
type RpcMessage = { jsonrpc: '2.0' } & (
  | { method: 'agent/request'; id: number; params: AgentRequest }
  | { method: 'agent/read' | 'agent/cancel'; params: { id: number } }
  | { method: 'agent/upload'; params: { id: number; data: string | null } }
);
type Call = {
  controller: AbortController;
  upload?: Readable;
  reply?: NodeJS.WritableStream & { destroy(): void };
  body?: AsyncIterator<Buffer>;
};

// The port is private to Electron main. Reuse the same router, validation and
// authentication as the standalone Agent, without binding a network socket.
export function serveDesktopRpc(app: FastifyInstance, port: ParentPort) {
  const calls = new Map<number, Call>();
  const send = (message: object) => port.postMessage({ jsonrpc: '2.0', ...message });
  const notify = (method: string, params: object) => send({ method, params });
  function cancel(id: number) {
    const call = calls.get(id);
    if (!call) return;
    calls.delete(id);
    call.controller.abort();
    call.upload?.destroy();
    call.reply?.destroy();
    void call.body?.return?.().catch(() => {});
  }
  async function dispatch(id: number, params: AgentRequest) {
    const { path, method, headers, upload } = params;
    if (
      !path.startsWith('/local/') ||
      !['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(method)
    ) {
      send({ id, error: { code: -32602, message: 'Invalid Agent request' } });
      return;
    }
    const call: Call = { controller: new AbortController() };
    calls.set(id, call);
    if (upload) {
      headers['transfer-encoding'] = 'chunked';
      call.upload = new Readable({
        read() {
          notify('agent/readUpload', { id });
        },
      });
    }
    try {
      const response = await app.inject({
        method,
        url: path,
        headers,
        payload: call.upload,
        payloadAsStream: true,
        signal: call.controller.signal,
      });
      const stream = response.stream();
      // Early disconnects must close hijacked SSE replies too.
      if (!calls.has(id)) {
        response.raw.res.destroy();
        stream.destroy();
        return;
      }
      call.reply = response.raw.res;
      call.body = stream[Symbol.asyncIterator]();
      stream.on('error', () => {
        if (calls.has(id)) notify('agent/error', { id });
        cancel(id);
      });
      send({ id, result: { status: response.statusCode, headers: response.headers } });
    } catch {
      if (calls.has(id)) send({ id, error: { code: -32603, message: 'Agent request failed' } });
      cancel(id);
    }
  }
  async function read(id: number) {
    const call = calls.get(id);
    if (!call?.body) return;
    try {
      const next = await call.body.next();
      if (!calls.has(id)) return;
      if (next.done) calls.delete(id);
      notify('agent/data', { id, data: next.done ? null : next.value.toString('base64') });
    } catch {
      if (calls.has(id)) notify('agent/error', { id });
      cancel(id);
    }
  }
  port.on('message', ({ data }) => {
    if (!data || typeof data !== 'object' || !('jsonrpc' in data) || data.jsonrpc !== '2.0') return;
    const message = data as RpcMessage;
    const { method, params } = message;
    if (method === 'agent/request' && typeof message.id === 'number') {
      void dispatch(message.id, params);
    } else if (method === 'agent/read') void read(params.id);
    else if (method === 'agent/upload') {
      calls
        .get(params.id)
        ?.upload?.push(params.data === null ? null : Buffer.from(params.data, 'base64'));
    } else if (method === 'agent/cancel') cancel(params.id);
  });
  notify('agent/ready', {});
  return () => {
    for (const id of calls.keys()) cancel(id);
  };
}
