import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { z } from 'zod';
import {
  GOAL_REVIEW_LIMITS,
  GOAL_REVIEW_PROTOCOL,
  boundedReviewText,
  buildGoalReviewPrompt,
  parseGoalReviewInput,
  parseGoalReviewResult,
  reviewHash,
  workerSecuritySchema,
  type GoalReviewInput,
} from './goal-supervisor-protocol.ts';

const nonceSchema = z.string().regex(/^[a-f0-9]{32}$/);
const startSchema = z
  .object({ type: z.literal('start'), nonce: nonceSchema, input: z.unknown() })
  .strict();
const responseSchema = z
  .object({ type: z.literal('model_response'), nonce: nonceSchema, text: z.string() })
  .strict();
let phase: 'start' | 'preparing' | 'response' | 'finished' = 'start',
  nonce = '',
  inputHash = '',
  sourceHash = '';
let pending = Buffer.alloc(0),
  receivedBytes = 0,
  stopped = false;
let snapshot: GoalReviewInput | undefined;
function send(value: unknown) {
  const line = JSON.stringify(value);
  if (Buffer.byteLength(line) > GOAL_REVIEW_LIMITS.frameBytes)
    throw Error('Worker frame exceeded its budget');
  process.stdout.write(line + '\n');
}
function stop(error: unknown) {
  if (stopped) return;
  stopped = true;
  phase = 'finished';
  send({
    type: 'error',
    nonce,
    code: 'GOAL_REVIEW_WORKER_REJECTED',
    message: error instanceof Error ? error.message.slice(0, 400) : 'Review worker rejected input',
  });
  process.exitCode = 2;
  process.stdin.destroy();
}
async function networkDenied() {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: 9 });
    let settled = false;
    const finish = (denied: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(denied);
    };
    socket.once('connect', () => finish(false));
    socket.once('error', (error: NodeJS.ErrnoException) =>
      finish(['EPERM', 'EACCES'].includes(error.code || '')),
    );
    socket.setTimeout(1000, () => finish(false));
  });
}
async function receive(value: unknown) {
  if (phase === 'start') {
    phase = 'preparing';
    const message = startSchema.parse(value);
    nonce = message.nonce;
    const input = parseGoalReviewInput(message.input);
    snapshot = input;
    inputHash = reviewHash(JSON.stringify(input));
    sourceHash = reviewHash(readFileSync(process.argv[1]));
    const permission = process.permission;
    const denied = await networkDenied();
    if (stopped) return;
    const security = workerSecuritySchema.parse({
      nodePermission: !!permission,
      unrestrictedRead: permission?.has('fs.read') ?? true,
      writeAllowed: permission?.has('fs.write') ?? true,
      childAllowed: permission?.has('child') ?? true,
      workerThreadsAllowed: permission?.has('worker') ?? true,
      serverKeysPresent: Object.entries(process.env).some(
        ([name, value]) =>
          !!value &&
          // The SDK's CLOUDSDK_PROXY_PASSWORD is a private deny-all proxy
          // credential, not a backend key. Real server/provider credentials
          // still fail this check; no values are copied into the IPC audit.
          name !== 'CLOUDSDK_PROXY_PASSWORD' &&
          /^(ARK_|OSS_|DOUBAO_|LIGHTMAO_ADMIN_|OPENAI_|ANTHROPIC_)|(?:API[_-]?KEY|ACCESS[_-]?TOKEN|SECRET|PASSWORD)/i.test(
            name,
          ),
      ),
      networkProbeDenied: denied,
    });
    const prompt = buildGoalReviewPrompt(input);
    phase = 'response';
    send({
      type: 'invoke',
      protocol: GOAL_REVIEW_PROTOCOL,
      nonce,
      pid: process.pid,
      sourceHash,
      inputHash,
      promptHash: reviewHash(prompt),
      prompt,
      security,
    });
    return;
  }
  if (phase !== 'response') throw Error('Duplicate or out-of-order worker message');
  phase = 'finished';
  const message = responseSchema.parse(value);
  if (message.nonce !== nonce) throw Error('Worker nonce mismatch');
  boundedReviewText(message.text, GOAL_REVIEW_LIMITS.responseBytes, 'Goal review response');
  if (!snapshot) throw Error('Review input snapshot is missing');
  const result = parseGoalReviewResult(message.text, snapshot);
  send({
    type: 'result',
    protocol: GOAL_REVIEW_PROTOCOL,
    nonce,
    pid: process.pid,
    sourceHash,
    inputHash,
    responseHash: reviewHash(message.text),
    result,
  });
  process.stdin.destroy();
}
process.stdin.on('data', (chunk: Buffer) => {
  receivedBytes += chunk.length;
  if (
    receivedBytes > GOAL_REVIEW_LIMITS.streamBytes ||
    pending.length + chunk.length > GOAL_REVIEW_LIMITS.frameBytes + 1
  ) {
    stop(Error('Worker input exceeded its byte budget'));
    return;
  }
  pending = Buffer.concat([pending, chunk]);
  while (pending.includes(10)) {
    const end = pending.indexOf(10),
      line = pending.subarray(0, end);
    pending = pending.subarray(end + 1);
    if (!line.length) {
      stop(Error('Empty worker frame'));
      return;
    }
    try {
      const message = JSON.parse(line.toString('utf8'));
      void receive(message).catch(stop);
    } catch (error) {
      stop(error);
    }
  }
});
process.stdin.on('end', () => {
  if (phase !== 'finished') stop(Error('Parent disconnected before review completed'));
});
process.stdin.on('error', stop);
