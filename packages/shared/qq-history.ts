// Read the public ChatLab interchange format only. No QQ client or database access.
export const qqFileLimit = 16 * 1024 * 1024;
export const qqRowLimit = 500;
export type QqRecord = { at: string; text: string; author: string };
export type QqSelection = {
  kind: 'private' | 'group';
  rows: QqRecord[];
  partial: boolean;
};
export type QqStatus = { expires: number; count: number; kind: QqSelection['kind'] };

export function plainMessage(value: unknown) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    /(?:token\b|secret\b|cookie\b|passw(?:or)?d|api[\s_-]*key|bearer\s|\bsk-|验证码|身份证|银行卡|密码|私钥|https?:\/\/|\b\d{9,}\b|[\u0000-\u0008])/i.test(
      value,
    )
  )
    return '';
  return value
    .trim()
    .replace(/[\s\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .slice(0, 200);
}
type Row = Record<string, unknown>;
function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
}
export function readQqFile(raw: string, lines: boolean, now = Date.now()): QqSelection {
  if (raw.length > qqFileLimit) throw Error('文件过大，请缩短导出时段。');
  let header: Row;
  let messages: unknown[];
  try {
    if (lines) {
      const entries = raw
        .trim()
        .split(/\r?\n/)
        .filter((s) => s.trim())
        .map((s) => object(JSON.parse(s)));
      header = entries.shift() ?? {};
      if (
        header._type !== 'header' ||
        entries.some((r) => r._type !== 'member' && r._type !== 'message')
      )
        throw Error();
      messages = entries.filter((r) => r._type === 'message');
    } else {
      header = object(JSON.parse(raw.trim()));
      if (!Array.isArray(header.messages)) throw Error();
      messages = header.messages;
    }
  } catch {
    throw Error('无法解析，请选一个会话的 ChatLab JSON 或 JSONL 文件。');
  }
  const { platform, type } = object(header.meta);
  if (
    platform !== 'qq' ||
    (type !== 'group' && type !== 'private') ||
    typeof object(header.chatlab).version !== 'string'
  )
    throw Error('仅支持标注为 QQ 群聊或私聊的 ChatLab 文件。');
  const rows: QqRecord[] = [];
  const seen = new Set<string>();
  for (const value of messages) {
    const m = object(value);
    const ts = m.timestamp;
    if (
      m.type !== 0 ||
      typeof ts !== 'number' ||
      !Number.isSafeInteger(ts) ||
      ts <= 0 ||
      ts * 1000 > now ||
      m.deleted ||
      m.recalled ||
      !m.sender
    )
      continue;
    const text = plainMessage(m.content);
    if (!text) continue;
    if (typeof m.platformMessageId === 'string' && m.platformMessageId) {
      if (seen.has(m.platformMessageId)) continue;
      seen.add(m.platformMessageId);
    }
    rows.push({
      at: new Date(ts * 1000).toISOString(),
      text,
      author: (plainMessage(m.groupNickname) || plainMessage(m.accountName)).slice(0, 36),
    });
  }
  if (!rows.length) throw Error('没有可用的 QQ 文字记录。已跳过非文本、异常时间和疑似敏感内容。');
  rows.sort((a, b) => b.at.localeCompare(a.at));
  return {
    kind: type,
    rows: rows.slice(0, qqRowLimit),
    partial: messages.length > Math.min(rows.length, qqRowLimit),
  };
}
