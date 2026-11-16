import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import type { FastifyInstance } from 'fastify';

export interface NativeGatewayBody {
  path: string;
  body: string;
  bytes: number;
  sha256: string;
}

/** Loopback fixtures only. Retain the received body, never authorization
 * headers. An auditor can match original same-span fetch digests without
 * reconstructing intentionally sanitized model.request reasoning fields. */
export function captureNativeGatewayBodies(app: FastifyInstance): NativeGatewayBody[] {
  const bodies: NativeGatewayBody[] = [];
  app.addHook('preParsing', async (request, _reply, payload) => {
    if (request.url !== '/api/v1/chat/completions') return payload;
    const chunks: Buffer[] = [];
    const tap = Object.assign(new Transform({
      transform(chunk, _encoding, callback) {
        const bytes = Buffer.from(chunk);
        chunks.push(bytes);
        tap.receivedEncodedLength += bytes.length;
        callback(null, chunk);
      },
      flush(callback) {
        const body = Buffer.concat(chunks).toString();
        bodies.push({ path: request.url, body, bytes: Buffer.byteLength(body),
          sha256: createHash('sha256').update(body).digest('hex') });
        callback();
      },
    }), { receivedEncodedLength: 0 });
    return payload.pipe(tap);
  });
  return bodies;
}
