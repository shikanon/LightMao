import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import {
  referenceProviderKind, referenceRelayTimeout,
  type ProviderKind, type ReferenceLimit,
} from './reference-game-benchmark.ts';

type RelayRequest = {
  kind: ProviderKind; model?: string; method?: string; at: string;
  requestSha256: string; status?: number;
};
export type ReferenceRelayState = {
  counts: Record<string, number>; caps: Record<string, number>;
  requests: RelayRequest[]; limitReached?: ReferenceLimit; transportErrors?: number;
};

/** The evaluator forwards original effects once; the native services own job
 * identity, retry/reconciliation and input/output validation. Public receipts
 * contain hashes and status only, never provider keys or multimodal bodies. */
export function createReferenceGameRelay(options: {
  state: ReferenceRelayState;
  save: () => Promise<unknown>;
  allowProvider: () => boolean;
  deadline: () => number;
  arkBase?: URL;
  arkKey?: string;
  audioEndpoint?: URL;
  audioKey?: string;
}) {
  const { state, save } = options;
  return createServer((req, res) => {
    void (async () => {
      if (!options.allowProvider()) {
        res.writeHead(409).end('{"error":"reference_game_preflight_pending"}');
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const body = raw.length ? JSON.parse(raw.toString()) : {};
      const kind = referenceProviderKind(req.method || '', req.url || '', body);
      if (!kind) {
        res.writeHead(400).end('{"error":"unrecognized_verification_route"}');
        return;
      }
      const audioGeneration = kind === 'audioGeneration';
      const upstream = audioGeneration ? options.audioEndpoint : options.arkBase;
      const key = audioGeneration ? options.audioKey : options.arkKey;
      if (!upstream || !key) {
        res.writeHead(503).end('{"error":"verification_provider_unavailable"}');
        return;
      }
      const originalId = req.headers['x-api-request-id'];
      if (audioGeneration && (typeof originalId !== 'string' || !/^[\w.:-]{1,128}$/u.test(originalId))) {
        res.writeHead(400).end('{"error":"original_audio_request_id_required"}');
        return;
      }
      const deadline = options.deadline();
      if (Date.now() >= deadline || state.counts[kind] >= state.caps[kind]) {
        state.limitReached ||= { kind, reason: Date.now() >= deadline ? 'wall-time' : 'request-cap' };
        await save();
        res.writeHead(429).end('{"error":"bounded_verification_request_cap"}');
        return;
      }
      state.counts[kind]++;
      const request: RelayRequest = {
        kind, model: body.model, method: req.method, at: new Date().toISOString(),
        requestSha256: createHash('sha256').update(raw).digest('hex'),
      };
      state.requests.push(request);
      await save();
      const path = new URL(req.url || '', 'http://localhost').pathname;
      const url = audioGeneration ? upstream
        : kind === 'decision' ? new URL('/api/v1/systemone', upstream)
          : new URL(upstream.href.replace(/\/$/, '') + '/' + path.slice('/api/v3/'.length));
      const controller = new AbortController();
      res.once('close', () => { if (!res.writableFinished) controller.abort(); });
      const response = await fetch(url, {
        method: req.method,
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          ...(audioGeneration ? { 'x-api-key': key, 'x-api-request-id': originalId as string }
            : { authorization: 'Bearer ' + key }),
          ...(kind === 'decision' ? { 'ark-beta-systemone-api': 'true' } : {}),
        },
        ...(req.method === 'GET' ? {} : { body: raw }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(referenceRelayTimeout(deadline))]),
      });
      request.status = response.status;
      await save();
      res.writeHead(response.status, {
        'content-type': response.headers.get('content-type') || 'application/json',
        ...(response.headers.get('x-tt-logid') ? { 'x-tt-logid': response.headers.get('x-tt-logid')! } : {}),
      });
      if (response.body) {
        const reader = response.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (res.destroyed) { await reader.cancel(); break; }
            res.write(value);
          }
        } finally { reader.releaseLock(); }
      }
      res.end();
    })().catch(() => {
      state.transportErrors = (state.transportErrors || 0) + 1;
      void save();
      if (!res.headersSent) res.writeHead(502);
      res.end('{"error":"live_transport_incomplete"}');
    });
  });
}
