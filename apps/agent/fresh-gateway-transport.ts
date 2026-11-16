import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import { once } from 'node:events';

/** The gateway already imposes this physical HTTP body bound. This is not a
 * Goal budget, token estimate, response limit or permission to truncate data. */
export const MAX_GATEWAY_REQUEST_BYTES = 2 * 1024 * 1024;
type DispatchOptions = {
  origin: string | URL;
  path: string;
  method: string;
  headers?: Record<string, string | readonly string[]> | readonly string[];
  body?: unknown;
};
type DispatchHandler = {
  onConnect: (abort: (error?: Error) => void) => void;
  onResponseStarted?: () => void;
  onHeaders: (
    status: number,
    headers: Buffer[],
    resume: () => void,
    statusText: string,
  ) => boolean | void;
  onData: (chunk: Buffer) => boolean | void;
  onComplete: (trailers: Buffer[]) => void;
  onError: (error: Error) => void;
};
/** Node fetch's documented dispatcher extension. Keeping fetch in charge
 * preserves its Response URL, decoding, clone, stream and cancellation rules.
 * This narrow dispatcher does no pooling, redirection or retry of its own. */
class FreshLocalGatewayDispatcher {
  constructor(private endpoint: URL) {}
  dispatch(options: DispatchOptions, handler: DispatchHandler): boolean {
    let outgoing: ClientRequest | undefined;
    let incoming: IncomingMessage | undefined;
    let settled = false;
    const fail = (cause: unknown) => {
      if (settled) return;
      settled = true;
      const error = cause instanceof Error ? cause : new Error('Gateway transport stopped');
      outgoing?.destroy(error);
      incoming?.destroy(error);
      handler.onError(error);
    };
    try {
      const url = new URL(options.path, options.origin);
      if (url.href !== this.endpoint.href || options.method !== 'POST')
        throw new Error('Fresh gateway dispatcher cannot dispatch a different endpoint');
      const headers: Record<string, string | string[]> = {};
      if (Array.isArray(options.headers)) {
        if (options.headers.length % 2) throw new Error('Invalid gateway header pairs');
        for (let i = 0; i < options.headers.length; i += 2)
          headers[options.headers[i].toLowerCase()] = options.headers[i + 1];
      } else {
        for (const [name, value] of Object.entries(options.headers || {}))
          headers[name.toLowerCase()] = typeof value === 'string' ? value : [...value];
      }
      // agent:false is the freshness guarantee. This header only ensures that
      // the newly allocated connection is also retired after the response.
      headers.connection = 'close';
      const declaredLength = headers['content-length'];
      if (
        declaredLength !== undefined &&
        (typeof declaredLength !== 'string' || !/^\d+$/.test(declaredLength))
      )
        throw new Error('Invalid gateway request content length');
      const expected = declaredLength === undefined ? undefined : Number(declaredLength);
      if (
        expected !== undefined &&
        (!Number.isSafeInteger(expected) || expected > MAX_GATEWAY_REQUEST_BYTES)
      )
        throw new RangeError('Gateway request body exceeds the HTTP envelope');
      outgoing = request(url, { method: 'POST', headers, agent: false }, (response) => {
        incoming = response;
        response.pause();
        response.on('error', fail);
        response.on('aborted', () => fail(new Error('Gateway response ended before completion')));
        response.on('data', (chunk: Buffer) => {
          if (settled) return;
          try {
            if (handler.onData(chunk) === false) response.pause();
          } catch (error) {
            fail(error);
          }
        });
        response.on('end', () => {
          if (settled) return;
          if (!response.complete) return fail(new Error('Incomplete gateway response'));
          settled = true;
          handler.onComplete(response.rawTrailers.map((value) => Buffer.from(value, 'latin1')));
        });
        response.on('close', () => {
          if (!response.complete) fail(new Error('Gateway response connection closed'));
        });
        try {
          handler.onResponseStarted?.();
          const ready = handler.onHeaders(
            response.statusCode!,
            response.rawHeaders.map((value) => Buffer.from(value, 'latin1')),
            () => {
              if (!settled) response.resume();
            },
            response.statusMessage || '',
          );
          if (ready !== false && !settled) response.resume();
        } catch (error) {
          fail(error);
        }
      });
      outgoing.on('error', fail);
      outgoing.on('upgrade', (_response, socket) => {
        socket.destroy();
        fail(new Error('Gateway upgrades are not supported'));
      });
      handler.onConnect((error) =>
        fail(error || new DOMException('The operation was aborted', 'AbortError')),
      );
      const send = async () => {
        let bytes = 0;
        const write = async (value: unknown) => {
          if (settled) return;
          const chunk = typeof value === 'string' ? Buffer.from(value) : value;
          if (!(chunk instanceof Uint8Array)) throw new TypeError('Unsupported gateway body chunk');
          bytes += chunk.byteLength;
          if (bytes > MAX_GATEWAY_REQUEST_BYTES || (expected !== undefined && bytes > expected))
            throw new RangeError(
              'Gateway request body exceeds the HTTP envelope or declared length',
            );
          if (!outgoing!.write(chunk)) await once(outgoing!, 'drain');
        };
        if (options.body !== undefined && options.body !== null) {
          if (typeof options.body === 'string' || options.body instanceof Uint8Array)
            await write(options.body);
          else if (
            typeof (options.body as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function'
          )
            for await (const chunk of options.body as AsyncIterable<unknown>) {
              if (settled) break;
              await write(chunk);
            }
          else throw new TypeError('Unsupported gateway request body');
        }
        if (settled) return;
        if (expected !== undefined && bytes !== expected)
          throw new RangeError('Gateway request body does not match its declared length');
        outgoing!.end();
      };
      void send().catch(fail);
    } catch (error) {
      queueMicrotask(() => fail(error));
    }
    return true;
  }
}
type FetchInit = RequestInit & { dispatcher?: unknown };
function loopback(url: URL) {
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' ||
      url.hostname === '[::1]' ||
      /^127(?:\.\d{1,3}){3}$/.test(url.hostname))
  );
}
/** Only the configured, exact loopback HTTP model POST uses a fresh connection.
 * HTTPS/remote URLs and explicit caller dispatchers retain their original fetch
 * and proxy/TLS behavior. Custom fetch functions are still called by the host;
 * freshness can only be guaranteed when they honor Node's dispatcher extension. */
export function freshGatewayRequestInit(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  endpoint: URL,
): FetchInit | undefined {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  if (
    !loopback(endpoint) ||
    url.href !== endpoint.href ||
    method.toUpperCase() !== 'POST' ||
    (init && Object.hasOwn(init, 'dispatcher'))
  )
    return init;
  const body = init?.body;
  const bytes =
    typeof body === 'string'
      ? Buffer.byteLength(body)
      : body instanceof ArrayBuffer
        ? body.byteLength
        : ArrayBuffer.isView(body)
          ? body.byteLength
          : undefined;
  if (bytes !== undefined && bytes > MAX_GATEWAY_REQUEST_BYTES)
    throw new RangeError('Gateway request body exceeds the HTTP envelope');
  return {
    ...init,
    // Preserve an explicit manual/error policy; automatic redirects could move
    // credentials and cannot reuse this dispatcher for another endpoint.
    redirect: init?.redirect ?? (input instanceof Request ? input.redirect : 'error'),
    dispatcher: new FreshLocalGatewayDispatcher(endpoint),
  } satisfies FetchInit;
}
