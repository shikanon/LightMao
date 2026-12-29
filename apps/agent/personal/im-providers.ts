import { z } from 'zod';
import { plainMessage } from '../../../packages/shared/qq-history.ts';
import type { ChatMode, ImProvider } from '../../../packages/shared/personal-agent.ts';
import { reject } from './account.ts';
import type { Invoke } from './im-native.ts';

export type Identity = { account: string; accountId: string; tenant: string; tenantId: string };
export type Evidence = { at: string; id: string; text: string; author?: string; edited?: boolean };
type Row = Record<string, unknown>;
const obj = (v: unknown): Row =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};
const string = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const identifier = z.string().regex(/^[A-Za-z0-9_@.-]{2,160}$/);
// An oc_ ID alone cannot distinguish a private chat from a group.
const scopes = (mode: ChatMode) => [
  'im:chat:read',
  'im:message:readonly',
  mode === 'p2p' ? 'im:message.p2p_msg:get_as_user' : 'im:message.group_msg:get_as_user',
];
export const larkScope = (mode: ChatMode) => scopes(mode).join(' ');
export function validTarget(provider: ImProvider, target: string, mode: ChatMode = 'group') {
  if (provider === 'dingtalk' && mode === 'p2p')
    return /^[a-zA-Z0-9_][a-zA-Z0-9_@.-]{0,127}$/.test(target) && !target.startsWith('cid');
  return provider === 'feishu'
    ? /^oc_[a-zA-Z0-9_-]{4,100}$/.test(target)
    : /^cid[A-Za-z0-9_+/=-]{4,160}$/.test(target);
}
export function loginLink(result: unknown) {
  const row = obj(result);
  const url = string(row.verification_url) || string(row.verification_uri_complete);
  const code = string(row.device_code);
  if (
    !/^https:\/\/(?:[A-Za-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)\/[^\s]{1,3800}$/.test(url) ||
    !code ||
    code.length > 2048
  )
    return reject(409, '没有拿到有效的飞书授权页面，请核对应用配置。');
  return { url, code };
}
export async function identity(
  provider: ImProvider,
  invoke: Invoke,
  exact?: Pick<Identity, 'accountId' | 'tenantId'>,
  mode: ChatMode = 'group',
): Promise<Identity> {
  const feishu = provider === 'feishu';
  const profile = !feishu && exact ? ['--profile', exact.tenantId + ':' + exact.accountId] : [];
  const response = obj(
    await invoke(
      feishu
        ? ['auth', 'status', '--json', '--verify']
        : [...profile, 'auth', 'status', '--readonly', '--format', 'json'],
    ),
  );
  const data = response.data ? obj(response.data) : response;
  const user = obj(obj(data.identities).user);
  if (
    [response, data].some(
      (r) =>
        r.success === false ||
        r.ok === false ||
        (r.identity !== undefined && r.identity !== 'user') ||
        r.is_bot === true ||
        r.isBot === true,
    )
  )
    reject(409, '只支持本人授权的用户账号，机器人或应用身份不能读取消息。');
  if (feishu) {
    const available = new Set(string(user.scope).split(/[\s,]+/));
    if (
      data.identity !== 'user' ||
      data.verified !== true ||
      user.verified === false ||
      (data.brand && data.brand !== 'feishu') ||
      !scopes(mode).every((scope) => available.has(scope))
    )
      reject(
        409,
        '尚未核验飞书用户身份、会话信息和' +
          (mode === 'p2p' ? '单聊' : '群') +
          '消息只读权限。请登录并完成飞书授权。',
      );
  } else if (data.authenticated !== true || data.token_valid === false)
    reject(409, '钉钉试点只支持已获组织授权的 DWS 用户，请确认当前登录状态。');
  const accountId = string(feishu ? user.openId : data.user_id),
    tenantId = string(feishu ? data.appId : data.corp_id);
  if (
    !identifier.safeParse(accountId).success ||
    !identifier.safeParse(tenantId).success ||
    (exact && (accountId !== exact.accountId || tenantId !== exact.tenantId))
  )
    reject(409, '账号、组织或应用标识不匹配，请重新核对身份。');
  return {
    account: (string(feishu ? user.userName : data.user_name) || accountId).slice(0, 100),
    accountId,
    tenant: (
      string(feishu ? data.appName : data.corp_name) || (feishu ? '飞书应用 ' + tenantId : tenantId)
    ).slice(0, 120),
    tenantId,
  };
}
// Called only by the explicit picker. Return labels and opaque references to
// the current settings page. No group membership is stored on the account.
export async function recentFeishuChats(invoke: Invoke, mode: ChatMode = 'group') {
  const result = obj(
    await invoke([
      'im',
      '+chat-list',
      '--as',
      'user',
      '--types',
      mode,
      '--sort',
      'active_time',
      '--page-size',
      '20',
      '--format',
      'json',
    ]),
  );
  const data = obj(result.data);
  const items = data.items ?? data.chats ?? result.data;
  if (
    result.identity !== 'user' ||
    result.ok !== true ||
    !Array.isArray(items) ||
    items.length > 20
  )
    return reject(409, '没有取得本人可访问的会话列表，请检查飞书授权。');
  const groups = new Map<string, string>();
  for (const item of items) {
    const chat = obj(item);
    const id = string(chat.chat_id);
    if (
      !validTarget('feishu', id) ||
      (mode === 'p2p'
        ? chat.chat_mode !== 'p2p' ||
          chat.p2p_target_type !== 'user' ||
          !identifier.safeParse(chat.p2p_target_id).success
        : !['group', 'topic'].includes(string(chat.chat_mode))) ||
      (chat.chat_status && chat.chat_status !== 'normal')
    )
      continue;
    const name = string(chat.name)
      .replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ')
      .slice(0, 96);
    if (name) groups.set(id, name);
  }
  return [...groups].map(([id, name]) => ({ id, name }));
}
function parseTime(v: unknown) {
  if (typeof v === 'number' || /^\d{10,13}$/.test(string(v)))
    return Number(v) * (Number(v) < 1e11 ? 1000 : 1);
  return Date.parse(string(v));
}
function plain(v: unknown) {
  let text = string(v);
  if (text.startsWith('{')) {
    try {
      text = string(obj(JSON.parse(text)).text);
    } catch {
      return '';
    }
  }
  return plainMessage(text);
}
// Feishu posts carry the displayed text in paragraphs. Only consume one
// translation. Do not follow URLs, resolve user IDs or inspect attachment data.
function postText(raw: unknown) {
  let post: Row;
  try {
    post = obj(typeof raw === 'string' ? JSON.parse(raw) : raw);
  } catch {
    return '';
  }
  const locales = [
    'zh_cn',
    'en_us',
    'ja_jp',
    ...Object.keys(post).filter((k) => /^[a-z]{2}_[a-z]{2}$/i.test(k)),
  ];
  const body = [post, ...locales.map((k) => obj(post[k]))].find(
    (r) => Array.isArray(r.content_v2) || Array.isArray(r.content),
  );
  if (!body) return '';
  const blocks =
    Array.isArray(body.content_v2) && body.content_v2.length ? body.content_v2 : body.content;
  if (!Array.isArray(blocks)) return '';
  const lines = [string(body.title)];
  for (const block of blocks) {
    if (!Array.isArray(block)) continue;
    const chunks: string[] = [];
    for (const part of block) {
      const el = obj(part);
      if (Array.isArray(el.style) && el.style.includes('lineThrough')) continue;
      if (el.tag === 'at') {
        const name = string(el.user_name);
        if (name) chunks.push('@' + name + ' ');
      } else if (
        (el.tag === 'text' || el.tag === 'md' || el.tag === 'a') &&
        typeof el.text === 'string'
      ) {
        if (el.tag === 'a' && (/^https?:\/\//i.test(el.text.trim()) || el.href === el.text))
          continue;
        chunks.push(el.text);
      }
    }
    lines.push(chunks.join(''));
  }
  // Apply the same sensitive-content filter after reassembling styled spans.
  return plainMessage(lines.join('\n'));
}
const pad = (n: number) => String(n).padStart(2, '0');
function local(time: number) {
  const d = new Date(time);
  return (
    [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-') +
    ' ' +
    [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(':')
  );
}
export async function readMessages(
  provider: ImProvider,
  invoke: Invoke,
  who: Identity,
  target: string,
  days: number,
  end: number,
  recheck?: () => void,
  mode: ChatMode = 'group',
  limit: 20 | 100 = 20,
) {
  if (
    ![20, 100].includes(limit) ||
    !validTarget(provider, target, mode) ||
    !Number.isInteger(days) ||
    days < 1 ||
    days > 7
  )
    reject(400, '请选择一个有效会话和最近 1 至 7 天。');
  const start = end - days * 86400000;
  const feishu = provider === 'feishu';
  const direct = mode === 'p2p';
  if (feishu && direct) {
    // Require a fresh person-to-person match. A manually supplied oc_ ID or a
    // previous group authorization never substitutes for the user's current list.
    const choices = await recentFeishuChats(invoke, mode);
    recheck?.();
    if (!choices.some((c) => c.id === target))
      reject(409, '未在本人的近期单聊中确认这个联系人，未读取消息。');
  } else if (feishu) {
    const response = obj(
      await invoke([
        'api',
        'GET',
        '/open-apis/im/v1/chats/' + target,
        '--as',
        'user',
        '--format',
        'json',
      ]),
    );
    recheck?.();
    const chat = response.data ? obj(response.data) : response;
    if (
      (response.identity !== undefined && response.identity !== 'user') ||
      response.ok === false ||
      response.success === false ||
      (response.code && Number(response.code) !== 0) ||
      (chat.chat_id !== undefined && chat.chat_id !== target) ||
      !['group', 'topic'].includes(string(chat.chat_mode))
    )
      reject(409, '无法确认所选会话是群聊，未读取消息。请核对群 ID 和群信息权限。');
  }
  // Fetch only the explicitly granted depth. Keep the same filters and
  // time window across pages and discard all pages on a failed check.
  const records: unknown[] = [];
  const cursors = new Set<string>();
  let cursor = '',
    more = false;
  const pageSize = feishu ? 20 : limit;
  for (let page = 0; page < limit / pageSize; page++) {
    recheck?.();
    const args = feishu
      ? [
          'api',
          'GET',
          '/open-apis/im/v1/messages',
          '--as',
          'user',
          '--format',
          'json',
          '--params',
          JSON.stringify({
            container_id_type: 'chat',
            container_id: target,
            start_time: String(Math.ceil(start / 1000)),
            end_time: String(Math.floor(end / 1000)),
            sort_type: 'ByCreateTimeDesc',
            page_size: pageSize,
            ...(cursor ? { page_token: cursor } : {}),
          }),
        ]
      : [
          '--profile',
          who.tenantId + ':' + who.accountId,
          'chat',
          direct ? '+messages-list-direct' : '+messages-list',
          direct ? '--user' : '--group',
          target,
          '--time',
          local(start),
          '--forward=true',
          '--limit',
          String(pageSize),
          '--no-reactions',
          '--format',
          'json',
        ];
    const result = obj(await invoke(args));
    const data = result.data ? obj(result.data) : result;
    recheck?.();
    const items = feishu ? data.items : data.messages;
    if (
      [result, data].some(
        (r) =>
          (r.identity !== undefined && r.identity !== 'user') ||
          r.is_bot === true ||
          r.isBot === true ||
          r.success === false ||
          r.ok === false ||
          (r.code && Number(r.code) !== 0),
      ) ||
      !Array.isArray(items) ||
      items.length > pageSize ||
      (!feishu &&
        ((data.user_id && data.user_id !== who.accountId) ||
          (data.corp_id && data.corp_id !== who.tenantId)))
    )
      return reject(409, '无法核实这次查询的账号或结果，未使用返回内容。');
    records.push(...items);
    more = !!(
      data.has_more ||
      data.hasMore ||
      data.nextPage ||
      data.nextCursor ||
      data.partial ||
      data.complete === false ||
      data.paginationKnown === false ||
      data.failedCount ||
      (data.has_more === undefined && data.hasMore === undefined && items.length === pageSize)
    );
    cursor = string(data.page_token);
    if (
      !feishu ||
      !data.has_more ||
      !cursor ||
      cursor.length > 4096 ||
      cursors.has(cursor) ||
      !items.length
    )
      break;
    cursors.add(cursor);
  }
  let peerChat = '';
  if (!feishu && direct && records.length) {
    const peer = records.map(obj).find((r) => r.senderId === target);
    peerChat = string(peer?.conversationId);
    if (!peerChat || target === who.accountId)
      reject(409, '钉钉未返回可核对的对方身份和会话标识，未使用本次结果。');
  }
  const rows: Evidence[] = [];
  let ignored = 0;
  const seen = new Set<string>();
  for (const raw of records) {
    const m = obj(raw);
    const chat = string(feishu ? m.chat_id : m.conversationId);
    if (
      chat !== (peerChat || target) ||
      (peerChat &&
        (![target, who.accountId].includes(string(m.senderId)) ||
          /bot|robot|app/i.test(string(m.senderType))))
    )
      reject(
        409,
        direct
          ? '返回内容不属于选中的单聊，本次结果已丢弃。'
          : '返回内容不属于选中的群，本次结果已丢弃。',
      );
    const id = string(feishu ? m.message_id : m.messageId);
    const time = parseTime(feishu ? m.create_time : m.createTime);
    const kind = String(m.msg_type ?? m.messageType ?? m.msgType ?? '').toLowerCase();
    const post = feishu && kind === 'post';
    const text = post
      ? postText(obj(m.body).content)
      : plain(feishu ? obj(m.body).content : m.text);
    if (
      !id ||
      id.length > 256 ||
      !Number.isFinite(time) ||
      time < start ||
      time > end ||
      !text ||
      (!post && !['text', '1'].includes(kind)) ||
      m.deleted ||
      m.recalled ||
      m.isRecalled ||
      m.isEncrypted ||
      m.decryptFailed ||
      seen.has(id)
    ) {
      ignored++;
      continue;
    }
    seen.add(id);
    const sender = obj(m.sender);
    const author = feishu
      ? string(sender.id) === who.accountId
        ? '本人'
        : string(sender.id)
          ? '成员 · ' + string(sender.id).slice(-6)
          : ''
      : m.senderId === who.accountId
        ? '本人'
        : plain(m.sender).slice(0, 36);
    const edited = parseTime(feishu ? m.update_time : m.updateTime) > time;
    rows.push({ id, at: new Date(time).toISOString(), text, author: author || undefined, edited });
  }
  return {
    rows: rows.sort((a, b) => b.at.localeCompare(a.at)),
    ignored,
    more,
  };
}
