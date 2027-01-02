import type { CardReply } from '../../../../packages/shared/card.ts';

type Post = (url: string, body: object) => Promise<CardReply | { ok: true }>;

// The main process pins cardRoute to this phone pairing and overwrites
// stopApproved before dispatch. No generic HTTP forwarder crosses the bridge.
export async function cardPhone(q: Record<string, unknown>, post: Post) {
  const route = q.cardRoute;
  if (typeof route !== 'string' || !/^[a-f0-9]{32}$/.test(route)) throw Error('卡片共享已失效');
  const fields = (...keys: string[]) => {
    if (
      Object.keys(q).some(
        (k) => !['action', 'cardRoute', 'stopApproved', 'time', ...keys].includes(k),
      ) ||
      keys.some((k) => typeof q[k] !== 'string')
    )
      throw Error('卡片参数无效');
  };
  const { ctx, id, session } = q;
  if (q.action === 'cardDetach') {
    fields('ctx');
    return post('/local/card/detach', { route, ctx });
  }
  let response: CardReply;
  if (q.action === 'cardAttach') {
    fields('project', 'session', 'accessory', 'stop');
    if (q.stop !== '0' && q.stop !== '1') throw Error('无效的控制范围');
    response = (await post('/local/card/attach', {
      project: q.project,
      session,
      accessory: q.accessory,
      route,
      direct: false,
      stop: q.stopApproved === true && q.stop === '1',
    })) as CardReply;
  } else if (q.action === 'cardCommand') {
    fields('ctx', 'id', 'op', 'rev', 'target', 'permit');
    if (q.op !== '3' || typeof q.rev !== 'string' || !/^[1-9][0-9]{0,9}$/.test(q.rev))
      throw Error('卡片动作无效');
    response = (await post('/local/card/stop', {
      route,
      ctx,
      id,
      op: 3,
      rev: Number(q.rev),
      target: q.target,
      permit: q.permit,
    })) as CardReply;
  } else if (q.action === 'cardQuery') {
    fields('ctx', 'id');
    response = (await post('/local/card/query', { route, ctx, id })) as CardReply;
  } else if (q.action === 'view') {
    response = (await post('/local/card/view', { route, ctx: q.cardCtx, session })) as CardReply;
  } else throw Error('不支持的卡片动作');
  return {
    card: response.card,
    ...(q.action === 'cardAttach' && { stopGranted: !!response.stopGranted }),
    ...(response.result && { result: response.result }),
  };
}

export async function cardAssistantCommand(
  q: Record<string, unknown>,
  post: (
    url: string,
    body: object,
  ) => Promise<import('../../../../packages/shared/card.ts').AssistantReply>,
) {
  const { action, cardRoute: route, id, text } = q;
  const send = action === 'cardAssistant';
  const known = ['action', 'time', 'cardRoute', 'id', ...(send ? ['text'] : [])];
  if (
    (!send && action !== 'cardAssistantQuery') ||
    Object.keys(q).some((k) => !known.includes(k)) ||
    typeof route !== 'string' ||
    !/^[a-f0-9]{32}$/.test(route) ||
    typeof id !== 'string' ||
    !/^[a-f0-9]{32}$/.test(id) ||
    (send && (typeof text !== 'string' || !text.trim() || text.length > 512))
  )
    throw Error('卡片对话参数无效');
  return post('/local/personal/card/' + (send ? 'send' : 'query'), {
    route,
    id,
    ...(send && { text }),
  });
}
