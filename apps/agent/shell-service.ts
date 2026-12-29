import { createServer } from 'node:net';
import { get } from 'node:http';
import { ShellRequestError } from './shell-log.ts';

export function serviceAddress(value: string, command: string) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || !url.port || Number(url.port) < 1)
    throw new ShellRequestError('SERVICE_URL_INVALID', '服务就绪地址须为明确本机端口的 HTTP 地址，如 http://127.0.0.1:3000/health。');
  // A finite check must produce an exit receipt, even when it starts a server.
  if (/(?:^|[\s;&|])(?:test|tests|test:[\w:-]+|--test|pytest|jest|vitest|verify|typecheck|lint|build)(?:$|[\s;&|])/i.test(command))
    throw new ShellRequestError('SERVICE_COMMAND_INVALID', '测试、检查和构建需要退出结果，不能登记为常驻服务。');
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url.href;
}

// Do not accept a pre-existing listener as proof for a new command. This
// check never makes an HTTP request to a port already in use before launch.
export async function ensureServicePortFree(address: string) {
  const url = new URL(address);
  await new Promise<void>((resolve, reject) => {
    const socket = createServer();
    socket.once('error', () => reject(new ShellRequestError('SERVICE_PORT_BUSY',
      '服务端口已被占用或无法监听。请先核对 process_list 或为服务选用空闲端口。')));
    socket.listen(Number(url.port), url.hostname.replace(/[\[\]]/g, ''), () => socket.close(() => resolve()));
  });
}

export async function serviceHealth(address: string) {
  // Never use ambient credentials, HTTP proxies, response bodies or redirects.
  const code = await new Promise<number | undefined>(resolve => {
    const req = get(address, { agent: false, signal: AbortSignal.timeout(1800) }, response => {
      resolve(response.statusCode);
      response.destroy();
    });
    req.once('error', () => resolve(undefined));
  });
  return {
    checked_at: new Date().toISOString(),
    ready: code !== undefined && code >= 200 && code < 300,
    http_status: code,
  };
}
