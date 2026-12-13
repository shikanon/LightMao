// One private JSON-RPC connection per utility process. Only send another chunk
// when the consumer asks for it, including multipart uploads and live events.
function connectAgent(child) {
  const pending = new Map();
  let sequence = 0,
    closed = false;
  const ready = Promise.withResolvers();
  const timeout = setTimeout(() => {
    ready.reject(new Error('本地 Agent 启动超时'));
    child.kill();
  }, 30000);
  const send = (message) => child.postMessage({ jsonrpc: '2.0', ...message });
  const notify = (method, params) => send({ method, params });
  child.once('exit', () => {
    closed = true;
    clearTimeout(timeout);
    const error = new Error('本地 Agent 已退出');
    ready.reject(error);
    for (const call of pending.values()) call.finish(error);
  });
  child.on('message', (message) => {
    if (message?.jsonrpc !== '2.0' || closed) return;
    const { id, result, error, method, params } = message;
    if (method === 'agent/ready') {
      clearTimeout(timeout);
      ready.resolve();
      return;
    }
    const call = pending.get(id ?? params?.id);
    if (!call) return;
    if (error || method === 'agent/error') return call.finish(new Error('本地 Agent 请求失败'));
    if (result) call.respond(result);
    else if (method === 'agent/readUpload') void call.upload();
    else if (method === 'agent/data') call.receive(params.data);
  });
  function request(path, options = {}) {
    if (closed) return Promise.reject(new Error('本地 Agent 已退出'));
    const { method = 'GET', headers, body, signal } = options;
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const requestHeaders = Object.fromEntries(new Headers(headers));
      const reader = body?.getReader();
      let controller, pull;
      function finish(error) {
        if (!pending.delete(id)) return;
        signal?.removeEventListener('abort', abort);
        reader?.cancel().catch(() => {});
        pull?.resolve();
        if (error) {
          reject(error);
          controller?.error(error);
        } else controller?.close();
      }
      function abort() {
        if (!pending.has(id)) return;
        finish(new Error('Agent request cancelled'));
        if (!closed) notify('agent/cancel', { id });
      }
      pending.set(id, {
        finish,
        async upload() {
          try {
            const { done, value } = await reader.read();
            if (pending.has(id))
              notify('agent/upload', {
                id,
                data: done ? null : Buffer.from(value).toString('base64'),
              });
          } catch {
            abort();
          }
        },
        respond({ status, headers }) {
          for (const key of ['connection', 'transfer-encoding', 'keep-alive', 'set-cookie'])
            delete headers[key];
          if (method === 'HEAD' || [204, 205, 304].includes(status)) {
            resolve(new Response(null, { status, headers }));
            abort();
            return;
          }
          const stream = new ReadableStream({
            start(c) {
              controller = c;
            },
            pull() {
              pull = Promise.withResolvers();
              notify('agent/read', { id });
              return pull.promise;
            },
            cancel: abort,
          });
          resolve(new Response(stream, { status, headers }));
        },
        receive(data) {
          if (data === null) return finish();
          controller.enqueue(Buffer.from(data, 'base64'));
          pull.resolve();
        },
      });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        send({
          id,
          method: 'agent/request',
          params: {
            path,
            method,
            headers: requestHeaders,
            upload: !!reader,
          },
        });
      } catch (error) {
        finish(error);
      }
    });
  }
  return { ready: ready.promise, request };
}
module.exports = { connectAgent };
